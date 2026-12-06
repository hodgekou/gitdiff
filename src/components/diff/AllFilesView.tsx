// "All files": every file of the right panel's list (store/diffList.ts) in one scroll, each under a sticky
// header. Files are fetched and rendered only near the viewport (each DiffBody virtualizes its rows
// against the shared scroller); a file far away keeps its last height, and growth above the viewport is
// compensated so reading never jumps. The file at the top is reported as the current one.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { ChevronDown, ChevronRight, MessageSquare, SquareArrowOutUpRight } from "lucide-react";
import type { WorkStatus } from "../../api/git";
import type { DiffMode } from "../../store/settings";
import { useSettings } from "../../store/settings";
import type { DiffTarget } from "../../store/repo";
import { usePrStore } from "../../store/pr";
import { stageFiles, unstageFiles } from "../../store/ops";
import { scopeOfTarget, useReview, useRootComments } from "../../store/review";
import type { DiffList, DiffListEntry } from "../../store/diffList";
import { findEntry } from "../../store/diffList";
import { scopeKey } from "../../lib/review";
import { classifyFile } from "../../lib/prFilter";
import { withOldPaths } from "../../lib/paths";
import { splitPath } from "../../lib/format";
import { toast } from "../ui";
import DiffBody, { targetKey, type DiffNav, type ReviewTarget } from "./DiffBody";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/review";
import { m as dm } from "../../i18n/locales/diff";

/** Height of a file header (sticky; the rows of the file scroll below it). */
const HEAD_H = 36;
/** a file within this distance of the viewport is fetched / rendered … */
const NEAR = "150% 0px";
/** … and released again (keeping its height) beyond this one */
const FAR = "400% 0px";
const PLACEHOLDER_H = 96;
/** the view re-renders while scrolling from file to file: files whose props didn't change skip it */
const FileDiffBody = memo(DiffBody);

export interface FileNav {
  next: () => void;
  prev: () => void;
  /** index of the current file in the list */
  index: () => number;
}

export default function AllFilesView({
  root,
  list,
  current,
  status,
  mode,
  showWs,
  ignoreWs,
  refreshKey,
  navRef,
  fileNavRef,
  onCurrent,
}: {
  root: string;
  list: DiffList;
  /** the open file (center target) */
  current: DiffTarget;
  status: WorkStatus | null;
  mode: DiffMode;
  showWs: boolean;
  ignoreWs: boolean;
  refreshKey: unknown;
  /** previous / next change across files */
  navRef: RefObject<DiffNav | null>;
  fileNavRef: RefObject<FileNav | null>;
  /** the file at the top of the view changed (scrolling) */
  onCurrent: (e: DiffListEntry) => void;
}) {
  const t = useT(m);
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const entries = list.entries;
  const [mounted, setMounted] = useState<ReadonlySet<string>>(() => new Set());
  /** folded / unfolded by the user (else: viewed and generated files start folded) */
  const [folded, setFolded] = useState<Record<string, boolean>>({});
  const [stats, setStats] = useState<Record<string, { add: number; del: number } | null>>({});
  const [curKey, setCurKey] = useState<string | null>(null);
  const sections = useRef(new Map<string, HTMLElement>());
  const heights = useRef(new Map<string, number>());
  const navs = useRef(new Map<string, RefObject<DiffNav | null>>());
  const statsCbs = useRef(new Map<string, (s: { add: number; del: number } | null) => void>());
  /** targetKey of the file this view reported as current (so the change it causes doesn't scroll back) */
  const reported = useRef<string | null>(null);
  /**
   * File scrolled to by a jump: it stays at the top while the files around it load and change height (the
   * view may even have been too short to scroll there yet), until the user scrolls or a moment passed.
   */
  const pin = useRef<{ key: string; until: number } | null>(null);

  const rules = useSettings((s) => (s.prFilterProjects[root] ?? s.prFilterGlobal).rules);
  const toggleViewed = usePrStore((s) => s.toggleViewed);
  /** generated files (by the PR filter rules), classified once per list / rules, not on every render */
  const generatedFiles = useMemo(() => {
    const out = new Set<string>();
    for (const e of entries) if (classifyFile(e.target.path, rules).role === "generated") out.add(e.key);
    return out;
  }, [entries, rules]);
  const isFolded = useCallback(
    (e: DiffListEntry) => folded[e.key] ?? (!!e.viewed || generatedFiles.has(e.key)),
    [folded, generatedFiles],
  );

  // comments: per file, and the scope each file's comments belong to
  const comments = useRootComments(root);
  const reviews = useMemo(() => {
    const map = new Map<string, ReviewTarget>();
    for (const e of entries) map.set(e.key, { root, scope: scopeOfTarget(root, e.target) });
    return map;
  }, [entries, root]);
  const commentCount = useMemo(() => {
    const n = new Map<string, number>();
    for (const c of comments) {
      const k = scopeKey(c.scope) + "\0" + c.path;
      n.set(k, (n.get(k) ?? 0) + 1);
    }
    return n;
  }, [comments]);
  // a comment jump into a folded file unfolds it (the folded file has no rows to scroll to)
  const focus = useReview((s) => s.focus);
  useEffect(() => {
    if (!focus) return;
    const c = comments.find((x) => x.id === focus.id);
    if (!c) return;
    const k = scopeKey(c.scope);
    const e = entries.find((x) => x.target.path === c.path && scopeKey(reviews.get(x.key)!.scope) === k);
    if (e && isFolded(e)) setFolded((f) => ({ ...f, [e.key]: false }));
    // the comment, not the file header, is scrolled to: the file's pin must not pull the view back
    pin.current = null;
  }, [focus, comments, entries, reviews, isFolded]);

  const navFor = (key: string) => {
    let r = navs.current.get(key);
    if (!r) navs.current.set(key, (r = { current: null }));
    return r;
  };
  const statsFor = (key: string) => {
    let f = statsCbs.current.get(key);
    if (!f) statsCbs.current.set(key, (f = (s) => setStats((p) => (p[key] === s ? p : { ...p, [key]: s }))));
    return f;
  };
  const submoduleOf = (e: DiffListEntry) => {
    if (!status || e.target.source === "commit") return null;
    const l = e.target.source === "staged" ? status.staged : status.unstaged;
    return l.find((f) => f.path === e.target.path)?.submodule ?? null;
  };

  // ---- fetch / render near the viewport only
  useEffect(() => {
    if (!el) return;
    const near = new IntersectionObserver(
      (records) => {
        const add = records.filter((r) => r.isIntersecting).map((r) => (r.target as HTMLElement).dataset.key!);
        if (add.length) setMounted((s) => (add.every((k) => s.has(k)) ? s : new Set([...s, ...add])));
      },
      { root: el, rootMargin: NEAR },
    );
    const far = new IntersectionObserver(
      (records) => {
        const drop = new Set(records.filter((r) => !r.isIntersecting).map((r) => (r.target as HTMLElement).dataset.key!));
        if (drop.size) setMounted((s) => ([...s].some((k) => drop.has(k)) ? new Set([...s].filter((k) => !drop.has(k))) : s));
      },
      { root: el, rootMargin: FAR },
    );
    for (const sec of sections.current.values()) {
      near.observe(sec);
      far.observe(sec);
    }
    return () => {
      near.disconnect();
      far.disconnect();
    };
  }, [el, entries]);

  // ---- keep the reading position when files above the viewport change height (loaded, folded …), and
  // remember the height of a file's rows for its placeholder once it is released
  const mountedRef = useRef(mounted);
  mountedRef.current = mounted;
  // a layout effect, before the one that scrolls to the open file: the heights must be known before any
  // file starts loading
  useLayoutEffect(() => {
    if (!el) return;
    for (const [key, sec] of sections.current) heights.current.set(`s:${key}`, sec.offsetHeight);
    const ro = new ResizeObserver((records) => {
      let delta = 0;
      for (const r of records) {
        const sec = r.target as HTMLElement;
        const key = sec.dataset.key!;
        const h = sec.offsetHeight;
        const body = sec.querySelector<HTMLElement>(":scope > .af-body");
        if (body && mountedRef.current.has(key) && !body.querySelector(":scope > .af-placeholder, :scope > .empty"))
          heights.current.set(`b:${key}`, body.offsetHeight);
        const old = heights.current.get(`s:${key}`);
        heights.current.set(`s:${key}`, h);
        if (old !== undefined && h !== old && sec.offsetTop + old <= el.scrollTop) delta += h - old;
      }
      const p = pin.current;
      if (p && Date.now() < p.until) {
        const sec = sections.current.get(p.key);
        if (sec) el.scrollTop = sec.offsetTop;
      } else if (delta) el.scrollTop += delta;
    });
    for (const sec of sections.current.values()) ro.observe(sec);
    return () => ro.disconnect();
  }, [el, entries]);


  // ---- the current file: the one under the sticky header line
  const entryAtTop = useCallback((): DiffListEntry | null => {
    if (!el || !entries.length) return null;
    const y = el.scrollTop + 1;
    let lo = 0;
    let hi = entries.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      const sec = sections.current.get(entries[mid].key);
      if (sec && sec.offsetTop <= y) lo = mid;
      else hi = mid - 1;
    }
    return entries[lo];
  }, [el, entries]);
  const onCurrentRef = useRef(onCurrent);
  onCurrentRef.current = onCurrent;
  useEffect(() => {
    if (!el) return;
    let raf = 0;
    const check = () => {
      // while a jump is pinned, the file jumped to is the current one (also when the view can't scroll
      // far enough to bring it to the top: the last files)
      const p = pin.current && Date.now() < pin.current.until ? entries.find((x) => x.key === pin.current!.key) : undefined;
      const e = p ?? entryAtTop();
      if (!e) return;
      setCurKey(e.key);
      const k = targetKey(e.target);
      if (reported.current === k) return;
      reported.current = k;
      onCurrentRef.current(e);
    };
    const onScroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(check);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(raf);
    };
  }, [el, entryAtTop, entries]);

  const scrollToEntry = useCallback(
    (e: DiffListEntry) => {
      const sec = sections.current.get(e.key);
      if (!el || !sec) return;
      el.scrollTop = sec.offsetTop;
      pin.current = { key: e.key, until: Date.now() + 2000 };
      setCurKey(e.key);
      // the open file follows also when the view couldn't scroll (short list, last files): no scroll event
      const k = targetKey(e.target);
      if (reported.current !== k) {
        reported.current = k;
        onCurrentRef.current(e);
      }
    },
    [el],
  );
  // the user takes over: no more pinning
  useEffect(() => {
    if (!el) return;
    const unpin = () => (pin.current = null);
    el.addEventListener("wheel", unpin, { passive: true });
    el.addEventListener("mousedown", unpin);
    el.addEventListener("keydown", unpin);
    el.addEventListener("touchstart", unpin, { passive: true });
    return () => {
      el.removeEventListener("wheel", unpin);
      el.removeEventListener("mousedown", unpin);
      el.removeEventListener("keydown", unpin);
      el.removeEventListener("touchstart", unpin);
    };
  }, [el]);

  // the open file changed elsewhere (clicked in the list, a comment jump): scroll to it
  const curTargetKey = targetKey(current);
  useLayoutEffect(() => {
    if (!el) return;
    const e = findEntry(list, current);
    if (!e) {
      // the open file isn't listed (filtered out, staged away …), also when it was the one reported: the
      // file shown at the top becomes the open one, so the toolbar (open in editor, blame …) acts on a file
      // that is on screen
      const top = entryAtTop() ?? entries[0];
      const k = top && targetKey(top.target);
      if (top && k !== curTargetKey && reported.current !== k) {
        reported.current = k;
        onCurrentRef.current(top);
      }
      return;
    }
    if (reported.current === curTargetKey) return;
    reported.current = curTargetKey;
    scrollToEntry(e);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [el, curTargetKey, list]);

  // ---- navigation: files (] / [) and changes (⌥↑↓ / F7) across files
  const indexOfCurrent = useCallback(() => {
    const k = curKey ?? entryAtTop()?.key;
    return Math.max(0, entries.findIndex((e) => e.key === k));
  }, [curKey, entryAtTop, entries]);
  useEffect(() => {
    fileNavRef.current = {
      index: indexOfCurrent,
      next: () => {
        const i = indexOfCurrent();
        if (i < entries.length - 1) scrollToEntry(entries[i + 1]);
      },
      prev: () => {
        const i = indexOfCurrent();
        // the header of the current file is not at the top yet: go there first
        const sec = sections.current.get(entries[i]?.key ?? "");
        if (el && sec && el.scrollTop > sec.offsetTop + 1) scrollToEntry(entries[i]);
        else if (i > 0) scrollToEntry(entries[i - 1]);
      },
    };
    const stops = (): number[] => {
      const ys: number[] = [];
      for (const e of entries) {
        if (isFolded(e)) continue;
        const sec = sections.current.get(e.key);
        const ch = mounted.has(e.key) ? navs.current.get(e.key)?.current?.changes?.() : undefined;
        if (ch && ch.length) ys.push(...ch.map((y) => y - HEAD_H));
        else if (sec) ys.push(sec.offsetTop);
      }
      return ys;
    };
    navRef.current = {
      next: () => {
        if (!el) return;
        const top = el.scrollTop;
        const quarter = (el.clientHeight - HEAD_H) / 4;
        const y = stops().find((s) => Math.max(0, s - quarter) > top + 1);
        if (y === undefined) toast.info(t("lastChange"));
        else el.scrollTop = Math.max(0, y - quarter);
      },
      prev: () => {
        if (!el) return;
        const top = el.scrollTop;
        const quarter = (el.clientHeight - HEAD_H) / 4;
        let found: number | undefined;
        for (const s of stops()) if (Math.max(0, s - quarter) < top - 1) found = s;
        if (found === undefined) toast.info(t("firstChange"));
        else el.scrollTop = Math.max(0, found - quarter);
      },
      line: () => {
        const k = curKey ?? entryAtTop()?.key;
        return k ? (navs.current.get(k)?.current?.line?.() ?? null) : null;
      },
    };
  });
  useEffect(
    () => () => {
      navRef.current = null;
      fileNavRef.current = null;
    },
    [navRef, fileNavRef],
  );

  if (!entries.length) return <div className="empty">{t("noFiles")}</div>;

  const groupLabel = (g: DiffListEntry["group"]) =>
    g === "unstaged" ? t("scopeUnstaged") : g === "staged" ? t("scopeStaged") : g === "untracked" ? t("groupUntracked") : null;
  const groups = new Set(entries.map((e) => e.group)).size > 1;
  const embed = useMemo(() => (el ? { el, stickyTop: HEAD_H } : null), [el]);

  let lastGroup: string | null = null;
  return (
    <div className="af-scroll" ref={setEl}>
      {entries.map((e) => {
        const tg = e.target;
        const groupHead = groups && e.group !== lastGroup ? groupLabel(e.group) : null;
        lastGroup = e.group;
        const fold = isFolded(e);
        const st = stats[e.key];
        const review = reviews.get(e.key)!;
        const nComments = commentCount.get(scopeKey(review.scope) + "\0" + tg.path) ?? 0;
        const [dir, name] = splitPath(tg.path);
        const renamed = !!tg.oldPath && tg.oldPath !== tg.path;
        const generated = generatedFiles.has(e.key);
        const open = () => {
          reported.current = null;
          onCurrentRef.current(e);
        };
        return (
          <div key={e.key} className="af-item">
            {groupHead && (
              <div className="af-group">
                {groupHead} <span className="muted">({entries.filter((x) => x.group === e.group).length})</span>
              </div>
            )}
            <section
              className="af-sec"
              data-key={e.key}
              ref={(node) => {
                if (node) sections.current.set(e.key, node);
                else sections.current.delete(e.key);
              }}
            >
              <div className={`af-head${curKey === e.key ? " af-cur" : ""}`} style={{ height: HEAD_H }}>
                <button
                  className="icon-btn af-chev"
                  aria-expanded={!fold}
                  title={fold ? t("expand") : t("collapse")}
                  onClick={() => setFolded((f) => ({ ...f, [e.key]: !fold }))}
                >
                  {fold ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
                </button>
                <span className={`st st-${tg.status}`}>{tg.status}</span>
                <span className="af-path ellipsis" title={renamed ? `${tg.oldPath} → ${tg.path}` : tg.path} onDoubleClick={open}>
                  {renamed && <span className="muted">{tg.oldPath} → </span>}
                  <span className="muted">{dir}</span>
                  <span className="dv-name">{name}</span>
                </span>
                {(e.group === "unstaged" || e.group === "staged") && (
                  <span className={`dv-src dv-src-${e.group}`}>{dm.t(e.group === "staged" ? "badgeStaged" : "badgeUnstaged")}</span>
                )}
                {generated && <span className="dv-src">{t("generated")}</span>}
                {st && (
                  <span className="af-stats">
                    <span className="af-add">+{st.add}</span>
                    {st.del > 0 && <span className="af-del">−{st.del}</span>}
                  </span>
                )}
                {nComments > 0 && (
                  <span className="af-ccount" title={t("commentsBtn")}>
                    <MessageSquare size={12} />
                    {nComments}
                  </span>
                )}
                <span className="spacer" />
                {e.group === "unstaged" && (
                  <button className="btn btn-sm btn-ok" onClick={() => void stageFiles(root, withOldPaths([tg]))}>
                    {t("stageWhole")}
                  </button>
                )}
                {e.group === "staged" && (
                  <button className="btn btn-sm btn-danger-soft" onClick={() => void unstageFiles(root, withOldPaths([tg]))}>
                    {t("unstageWhole")}
                  </button>
                )}
                {e.pr !== undefined && (
                  <label className="af-viewed" title={t("viewedTip")}>
                    <input
                      type="checkbox"
                      checked={!!e.viewed}
                      onChange={() => {
                        setFolded((f) => ({ ...f, [e.key]: !e.viewed }));
                        toggleViewed(root, e.pr!, tg.path);
                      }}
                    />
                    {t("viewed")}
                  </label>
                )}
                <button className="icon-btn af-open" title={t("openSingle")} aria-label={t("openSingle")} onClick={() => {
                  useSettings.getState().set({ diffScope: "file" });
                  open();
                }}>
                  <SquareArrowOutUpRight size={14} />
                </button>
              </div>
              {!fold && (
                <div className="af-body">
                  {mounted.has(e.key) && embed ? (
                    <FileDiffBody
                      key={targetKey(tg)}
                      root={root}
                      target={tg}
                      mode={mode}
                      showWs={showWs}
                      ignoreWs={ignoreWs}
                      staging={tg.source !== "commit"}
                      submodule={submoduleOf(e)}
                      refreshKey={tg.source !== "commit" ? refreshKey : null}
                      navRef={navFor(e.key)}
                      embed={embed}
                      review={review}
                      onStats={statsFor(e.key)}
                    />
                  ) : (
                    <div className="af-placeholder" style={{ height: heights.current.get(`b:${e.key}`) ?? PLACEHOLDER_H }}>
                      {t("loadingFile")}
                    </div>
                  )}
                </div>
              )}
            </section>
          </div>
        );
      })}
    </div>
  );
}
