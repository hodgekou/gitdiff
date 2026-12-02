// "Blame": every line with the commit that last touched it. One gutter entry per group of consecutive
// lines from the same commit; an age bar colors newer commits more strongly.
import { useEffect, useMemo, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { git, errMsg, type BlameResult } from "../../api/git";
import type { DiffTarget } from "../../store/repo";
import { avatarUrl } from "../../lib/avatar";
import { formatDate, relativeTime, shortSha } from "../../lib/format";
import { visualWidth } from "../../lib/diff";
import { Code, MAX_DISPLAY_CHARS, charWidth, lineHeight, useHighlighted } from "./Code";
import { VirtualScroller, prefixOffsets } from "./Virtual";
import { useCodeSelectAll } from "../selectAll";
import { blameRev, contentPath } from "./FileView";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/diff";

const GUTTER_W = 250;
const isUncommitted = (sha: string) => /^0+$/.test(sha);

export default function BlameView({ root, target, showWs, refreshKey }: { root: string; target: DiffTarget; showWs: boolean; refreshKey?: unknown }) {
  const t = useT(m);
  const rev = blameRev(target);
  const path = contentPath(target);
  const key = `${rev}\u0000${path}`;
  const [state, setState] = useState<{ key: string; res: BlameResult | null; error: string | null } | null>(null);

  useEffect(() => {
    let alive = true;
    git
      .blame(root, rev, path)
      .then((res) => alive && setState({ key, res, error: null }))
      .catch((e) => alive && setState({ key, res: null, error: errMsg(e) }));
    return () => {
      alive = false;
    };
  }, [root, key, refreshKey]);

  const cur = state && state.key === key ? state : null;
  if (!cur) {
    return (
      <div className="empty">
        <LoaderCircle size={18} className="spin" />
        &nbsp;{t("loading")}
      </div>
    );
  }
  if (cur.error || !cur.res) return <div className="dv-message dv-error">{t("blameFailed", { error: cur.error ?? "" })}</div>;
  if (cur.res.lines.length === 0) return <div className="dv-message">{t("emptyFile")}</div>;
  return <BlameLines res={cur.res} path={path} showWs={showWs} />;
}

function BlameLines({ res, path, showWs }: { res: BlameResult; path: string; showWs: boolean }) {
  const t = useT(m);
  const lineH = lineHeight();
  const chW = charWidth();
  const lines = useMemo(() => res.lines.map((l) => l.text), [res]);
  const tokens = useHighlighted(lines, path);
  const offsets = useMemo(() => prefixOffsets(lines.length, () => lineH), [lines, lineH]);
  const [allSel, paneRef] = useCodeSelectAll<HTMLDivElement>(() => lines.join("\n"));

  const meta = useMemo(() => {
    // group start index for every line + age (0 oldest .. 1 newest)
    const groupStart = new Int32Array(res.lines.length);
    let minT = Infinity;
    let maxT = -Infinity;
    for (const sha of Object.keys(res.commits)) {
      if (isUncommitted(sha)) continue;
      const t = res.commits[sha].time;
      if (t < minT) minT = t;
      if (t > maxT) maxT = t;
    }
    res.lines.forEach((l, i) => {
      groupStart[i] = i > 0 && res.lines[i - 1].sha === l.sha ? groupStart[i - 1] : i;
    });
    const age = (sha: string) => {
      if (isUncommitted(sha)) return 1;
      const c = res.commits[sha];
      if (!c || maxT <= minT) return 1;
      return (c.time - minT) / (maxT - minT);
    };
    let cols = 0;
    for (const t of lines) cols = Math.max(cols, visualWidth(t.length > MAX_DISPLAY_CHARS ? t.slice(0, MAX_DISPLAY_CHARS) : t));
    const lnW = Math.max(String(lines.length).length, 2) * chW + 18;
    return { groupStart, age, lnW, width: GUTTER_W + lnW + cols * chW + 40 };
  }, [res, lines, chW]);

  return (
    <VirtualScroller offsets={offsets} count={lines.length} className={`dv-body dv-blame${showWs ? " dv-showws" : ""}`}>
      {({ first, last, offsetY }) => {
        const firstVisible = Math.min(lines.length - 1, first + Math.max(0, Math.floor(-offsetY / lineH)));
        return (
          <div className={`dv-pane${allSel ? " dv-allsel" : ""}`} ref={paneRef}>
            <div className="dv-pane-inner" style={{ minWidth: meta.width, marginTop: offsetY }}>
              {res.lines.slice(first, last).map((l, k) => {
                const i = first + k;
                const start = meta.groupStart[i] === i;
                const showInfo = start || i === firstVisible;
                const c = res.commits[l.sha];
                const unc = isUncommitted(l.sha);
                const tip = unc
                  ? t("uncommitted")
                  : c
                    ? `${shortSha(l.sha)} ${c.summary}\n${c.author} <${c.email}>\n${formatDate(c.time)}`
                    : shortSha(l.sha);
                return (
                  <div key={i} className={`dv-row dv-ctx${start && i > 0 ? " dv-blame-start" : ""}`} style={{ height: lineH }}>
                    <div className="dv-gutter">
                      <div className="dv-blame-cell" title={tip} style={{ width: GUTTER_W }}>
                        <span className="dv-age" style={{ opacity: 0.15 + 0.85 * meta.age(l.sha) }} />
                        {showInfo &&
                          (unc ? (
                            <span className="dv-blame-info faint">{t("uncommitted")}</span>
                          ) : (
                            <span className="dv-blame-info">
                              <img className="dv-avatar" src={avatarUrl(c?.email || c?.author || l.sha)} alt="" />
                              <span className="dv-blame-author ellipsis">{c?.author ?? ""}</span>
                              <span className="dv-blame-date">{c ? relativeTime(c.time) : ""}</span>
                              <span className="dv-blame-sha mono">{shortSha(l.sha)}</span>
                            </span>
                          ))}
                      </div>
                      <span className="dv-ln" style={{ width: meta.lnW }}>{i + 1}</span>
                    </div>
                    <div className="dv-code">
                      <Code text={l.text} tokens={tokens?.[i]} ws={showWs} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        );
      }}
    </VirtualScroller>
  );
}
