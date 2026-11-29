// Details of a commit or stash: message, author/committer, parents, changed files.
import { useEffect, useMemo, useState, type MouseEvent } from "react";
import { Pencil, Play, Download, Trash2, GitBranch, Copy } from "lucide-react";
import { git, errMsg, type Commit, type CommitDetail as Detail, type FileChange } from "../../api/git";
import { useRepos, type DiffTarget } from "../../store/repo";
import * as ops from "../../store/ops";
import { avatarUrl } from "../../lib/avatar";
import { formatDate, shortSha } from "../../lib/format";
import { showMenu, type MenuItem } from "../ui";
import FileList, { PathTreeToggle } from "./FileList";
import { fileItems } from "./fileMenu";
import { changeCount } from "../graph/model";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/panel";

// ---------------------------------------------------------------- cache
const cache = new Map<string, Detail>();
const MAX_CACHE = 300;
const keyOf = (root: string, sha: string) => root + "\0" + sha;

function remember(root: string, d: Detail) {
  const k = keyOf(root, d.sha);
  cache.delete(k);
  cache.set(k, d);
  while (cache.size > MAX_CACHE) {
    const first = cache.keys().next().value;
    if (first === undefined) break;
    cache.delete(first);
  }
}

function useCommitDetail(root: string, sha: string) {
  const [state, setState] = useState<{ sha: string; detail: Detail | null; error: string | null }>(() => ({
    sha,
    detail: cache.get(keyOf(root, sha)) ?? null,
    error: null,
  }));
  useEffect(() => {
    const hit = cache.get(keyOf(root, sha));
    if (hit) {
      setState({ sha, detail: hit, error: null });
      return;
    }
    setState({ sha, detail: null, error: null });
    let cancelled = false;
    git
      .commitDetail(root, sha)
      .then((d) => {
        remember(root, d);
        if (!cancelled) setState({ sha, detail: d, error: null });
      })
      .catch((e) => {
        if (!cancelled) setState({ sha, detail: null, error: errMsg(e) });
      });
    return () => {
      cancelled = true;
    };
  }, [root, sha]);
  // Never show stale data for a different sha while the new one loads.
  return state.sha === sha ? state : { sha, detail: null, error: null };
}

// ---------------------------------------------------------------- helpers
/** sha set per commits array (the store keeps the array reference while the log is unchanged) */
const shaSets = new WeakMap<Commit[], Set<string>>();
function shaSet(commits: Commit[]): Set<string> {
  let set = shaSets.get(commits);
  if (!set) {
    set = new Set(commits.map((c) => c.sha));
    shaSets.set(commits, set);
  }
  return set;
}

function splitMessage(msg: string): [string, string] {
  const m = msg.replace(/\r\n/g, "\n").replace(/\s+$/, "");
  const i = m.indexOf("\n");
  if (i < 0) return [m, ""];
  return [m.slice(0, i), m.slice(i + 1).replace(/^\n+/, "")];
}

type CountKey = "countModified" | "countAdded" | "countDeleted" | "countRenamed" | "countCopied" | "countChanged";

function summarize(files: FileChange[]) {
  const c = { modified: 0, added: 0, deleted: 0, renamed: 0, copied: 0, other: 0 };
  for (const f of files) {
    switch (f.status) {
      case "M":
      case "T":
        c.modified++;
        break;
      case "A":
      case "?":
        c.added++;
        break;
      case "D":
        c.deleted++;
        break;
      case "R":
        c.renamed++;
        break;
      case "C":
        c.copied++;
        break;
      default:
        c.other++;
    }
  }
  const parts: [number, CountKey][] = [
    [c.modified, "countModified"],
    [c.added, "countAdded"],
    [c.deleted, "countDeleted"],
    [c.renamed, "countRenamed"],
    [c.copied, "countCopied"],
    [c.other, "countChanged"],
  ];
  return parts.filter(([n]) => n > 0);
}

function Person({ name, email, verb, time }: { name: string; email: string; verb: "authoredAt" | "committedAt"; time: number }) {
  const t = useT(m);
  return (
    <div className="cd-person">
      <img className="cd-avatar" src={avatarUrl(email || name)} alt="" draggable={false} />
      <div style={{ minWidth: 0 }}>
        <div className="cd-person-name selectable" title={email ? `${name} <${email}>` : name}>
          {name}
        </div>
        <div className="cd-person-meta">
          {t(verb, { time: formatDate(time) })}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- component
export default function CommitDetail({ root, sha, isStash }: { root: string; sha: string; isStash: boolean }) {
  const t = useT(m);
  const { detail, error } = useCommitDetail(root, sha);
  const center = useRepos((s) => s.repos[root]?.center);
  const wipCount = useRepos((s) => changeCount(s.repos[root]?.status ?? null));
  const commitInGraph = useRepos((s) => {
    const commits = s.repos[root]?.commits;
    return commits ? shaSet(commits).has(sha) : false;
  });
  // Current position of this stash in the live list: null = state not loaded yet, -1 = no longer exists.
  const stashIndex = useRepos((s) => {
    if (!isStash) return null;
    const st = s.repos[root]?.state;
    if (!st) return null;
    return st.stashes.find((x) => x.sha === sha)?.index ?? -1;
  });
  const stashBusy = useRepos((s) => s.repos[root]?.busy != null);
  const select = useRepos((s) => s.select);
  const openDiff = useRepos((s) => s.openDiff);

  const stashGone = isStash && stashIndex === -1;
  const stashActionsDisabled = stashBusy || stashGone;
  const activeTarget = center?.kind === "diff" ? center.target : null;

  const [subject, body] = useMemo(() => (detail ? splitMessage(detail.message) : ["", ""]), [detail]);
  const counts = useMemo(() => summarize([...(detail?.files ?? []), ...(detail?.untracked ?? [])]), [detail]);

  const header = (
    <div className="rp-header">
      <div className="rp-header-title">
        {!isStash ? (
          <span className="muted">{t("commitPrefix")}</span>
        ) : stashIndex !== null && stashIndex >= 0 ? (
          <span className="muted">stash@{"{" + stashIndex + "}"}: </span>
        ) : (
          <span className="muted">stash: </span>
        )}
        <span className="rp-sha" title={t("clickToCopySha")} onClick={() => ops.copy(sha, "SHA")}>
          {shortSha(sha)}
        </span>
      </div>
    </div>
  );

  const banner =
    wipCount > 0 ? (
      <div className="rp-banner">
        <span className="spacer ellipsis">{t(wipCount === 1 ? "wipBannerOne" : "wipBannerMany", { n: wipCount })}</span>
        <button className="btn btn-sm" onClick={() => select(root, { kind: "wip" }, true)}>
          {t("viewChanges")}
        </button>
      </div>
    ) : null;

  const goneNotice = stashGone ? (
    <div className="rp-notice">
      <span className="rp-notice-text">{t("stashGone")}</span>
      <button className="btn btn-sm" onClick={() => select(root, { kind: "wip" }, true)}>
        {t("backToWip")}
      </button>
    </div>
  ) : null;

  if (error) {
    return (
      <div className="rp">
        {banner}
        {header}
        {goneNotice}
        <div className="rp-error">{error}</div>
      </div>
    );
  }
  if (!detail) {
    return (
      <div className="rp">
        {banner}
        {header}
        {goneNotice}
        <div className="rp-loading">{t("loading")}</div>
      </div>
    );
  }

  const parent = detail.parents[0] ?? null;
  const committerDiffers = detail.committer !== detail.author || detail.committerEmail !== detail.email;

  const isActive = (source: "main" | "untracked") => (f: FileChange) => {
    if (!activeTarget || activeTarget.source !== "commit" || activeTarget.path !== f.path) return false;
    return source === "untracked"
      ? activeTarget.sha === detail.parents[2] && activeTarget.parent === "EMPTY"
      : activeTarget.sha === detail.sha;
  };

  const openFile = (f: FileChange) =>
    openDiff(root, { source: "commit", sha: detail.sha, parent, path: f.path, oldPath: f.oldPath, status: f.status });
  const openUntracked = (f: FileChange) => {
    const u = detail.parents[2];
    if (!u) return;
    const t: DiffTarget = { source: "commit", sha: u, parent: "EMPTY", path: f.path, oldPath: null, status: f.status === "?" ? "A" : f.status };
    openDiff(root, t);
  };

  const menu = (open: (f: FileChange) => void) => (e: MouseEvent, f: FileChange) => {
    const items: MenuItem[] = [
      { label: t("viewDiff"), onClick: () => open(f) },
      "sep",
      ...fileItems(root, f.path, { existsOnDisk: f.status !== "D" }),
    ];
    showMenu(e, items);
  };

  return (
    <div className="rp">
      {banner}
      {header}
      {goneNotice}
      <div className="rp-scroll" style={{ display: "flex", flexDirection: "column" }}>
        <div className="cd-message selectable">
          <div className="cd-subject">{subject || <span className="faint">{t("noMessage")}</span>}</div>
          {body && <pre className="cd-body">{body}</pre>}
        </div>

        {isStash && (
          <div className="cd-stash-actions" style={{ paddingTop: 0, paddingBottom: 10 }}>
            <button className="btn btn-sm" disabled={stashActionsDisabled} onClick={() => ops.stashApply(root, sha)} title={t("stashApplyTitle")}>
              <Play size={15} /> {t("stashApply")}
            </button>
            <button
              className="btn btn-sm"
              disabled={stashActionsDisabled}
              title={t("stashPopTitle")}
              onClick={async () => {
                if (await ops.stashPop(root, sha)) select(root, { kind: "wip" });
              }}
            >
              <Download size={15} /> {t("stashPop")}
            </button>
            <button
              className="btn btn-sm btn-danger-soft"
              disabled={stashActionsDisabled}
              onClick={async () => {
                if (await ops.stashDrop(root, sha)) select(root, { kind: "wip" });
              }}
            >
              <Trash2 size={15} /> {t("stashDrop")}
            </button>
            <span className="spacer" />
            <button className="btn btn-sm" title={t("newBranchFromStashTitle")} onClick={() => parent && ops.createBranch(root, parent)} disabled={!parent}>
              <GitBranch size={15} /> {t("newBranch")}
            </button>
          </div>
        )}

        <div className="cd-people">
          <div className="cd-people-list">
            <Person name={detail.author} email={detail.email} verb="authoredAt" time={detail.time} />
            {committerDiffers && <Person name={detail.committer} email={detail.committerEmail} verb="committedAt" time={detail.commitTime} />}
          </div>
          <div className="cd-parents">
            {isStash ? (
              parent && (
                <div>
                  {t("basedOn")}{" "}
                  <span className="cd-parent" onClick={() => select(root, { kind: "commit", sha: parent }, true)} title={parent}>
                    {shortSha(parent)}
                  </span>
                </div>
              )
            ) : detail.parents.length > 0 ? (
              <div>
                {t(detail.parents.length > 1 ? "parentMany" : "parentOne")}{" "}
                {detail.parents.map((p, i) => (
                  <span key={p}>
                    {i > 0 && ", "}
                    <span className="cd-parent" title={p} onClick={() => select(root, { kind: "commit", sha: p }, true)}>
                      {shortSha(p)}
                    </span>
                  </span>
                ))}
              </div>
            ) : (
              <div className="faint">{t("rootCommit")}</div>
            )}
            {!isStash && !commitInGraph && (
              <div className="faint" title={t("notInGraphTitle")}>
                {t("notInGraph")}
              </div>
            )}
            <div>
              <span className="cd-parent" title={t("copyMessageTitle")} onClick={() => ops.copy(detail.message, t("copiedMessage"))}>
                <Copy size={12} /> {t("copyMessage")}
              </span>
            </div>
          </div>
        </div>

        <div className="cd-summary">
          <Pencil size={15} />
          {counts.length === 0 ? (
            <span>{t("noFileChanges")}</span>
          ) : (
            counts.map(([n, label], i) => (
              <span key={label}>
                {i > 0 && <span className="faint"> · </span>}
                <b>{n}</b> {t(label)}
              </span>
            ))
          )}
          <span className="spacer" />
          <PathTreeToggle />
        </div>

        <div className="cd-files">
          <FileList files={detail.files} isActive={isActive("main")} onOpen={openFile} onContextMenu={menu(openFile)} empty={t("noFileChanges")} />
          {isStash && detail.untracked.length > 0 && (
            <>
              <div className="cd-section-title">{t("untrackedFiles", { n: detail.untracked.length })}</div>
              <FileList files={detail.untracked} isActive={isActive("untracked")} onOpen={openUntracked} onContextMenu={menu(openUntracked)} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}
