// Compact 1-line PR header bar above DiffView + on-demand PR Info overlay drawer.
import { useEffect, useMemo, useRef } from "react";
import { ChevronDown, ExternalLink, FolderGit2, GitBranch, Info, LoaderCircle, RefreshCw, X } from "lucide-react";
import { openLink } from "../../api/links";
import { analyzePrFiles, FILE_ROLES, isPrDiffOutdated, type FileRole } from "../../lib/prFilter";
import { relativeTime, shortSha } from "../../lib/format";
import { activePrFilterConfig, usePrStore } from "../../store/pr";
import { showMenu, type MenuItem } from "../ui";
import { PrStateIcon } from "../sidebar/PullRequests";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/pr";
import "../../styles/pr.css";

const ROLE_COLORS: Record<FileRole, string> = {
  source: "#4f46e5",
  test: "#15803d",
  mock: "#db2777",
  generated: "#64748b",
  config: "#b45309",
  docs: "#0891b2",
};

const ROLE_LABELS: Record<FileRole, "roleSource" | "roleTest" | "roleMock" | "roleGenerated" | "roleConfig" | "roleDocs"> = {
  source: "roleSource",
  test: "roleTest",
  mock: "roleMock",
  generated: "roleGenerated",
  config: "roleConfig",
  docs: "roleDocs",
};

export default function PrHeaderBar({ root, number }: { root: string; number: number }) {
  const t = useT(m);
  const repoPr = usePrStore((s) => s.byRepo[root]);
  const setInfoOpen = usePrStore((s) => s.setInfoOpen);
  const setCommitScope = usePrStore((s) => s.setCommitScope);
  const setFilter = usePrStore((s) => s.setFilter);
  const fetchPr = usePrStore((s) => s.fetchPr);
  const checkoutWorktree = usePrStore((s) => s.checkoutPrWorktree);
  const checkoutBranch = usePrStore((s) => s.checkoutPrBranch);

  const pr = repoPr?.prs.find((p) => p.number === number) ?? null;
  const diff = repoPr?.diffs[number] ?? null;
  const fetchedBaseRef = repoPr?.fetchedBaseRef[number];
  const fetching = !!repoPr?.fetching[number];
  const infoOpen = !!repoPr?.infoOpen;
  const commitScope = repoPr?.commitScope[number] ?? null;
  const hasRemoteUpdate = !!pr && !!diff && !fetching && isPrDiffOutdated(pr, diff, fetchedBaseRef);
  const drawerRef = useRef<HTMLDivElement>(null);
  const infoBtnRef = useRef<HTMLButtonElement>(null);

  // Close PR Info drawer when clicking anywhere outside it (except the PR Info toggle button itself).
  useEffect(() => {
    if (!infoOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (drawerRef.current?.contains(target) || infoBtnRef.current?.contains(target)) return;
      setInfoOpen(root, false);
    };
    window.addEventListener("mousedown", onDown, true);
    return () => window.removeEventListener("mousedown", onDown, true);
  }, [infoOpen, root, setInfoOpen]);

  // Keyboard shortcut: `I` toggles PR Info drawer; `Escape` closes it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        return;
      }
      if (e.key === "i" || e.key === "I") {
        setInfoOpen(root, !usePrStore.getState().byRepo[root]?.infoOpen);
      } else if (e.key === "Escape" && usePrStore.getState().byRepo[root]?.infoOpen) {
        e.stopPropagation();
        setInfoOpen(root, false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [root, setInfoOpen]);

  const { config } = activePrFilterConfig(root);
  const summary = useMemo(() => {
    const paths = (diff?.files ?? []).map((f) => f.path);
    return analyzePrFiles(paths, config.rules);
  }, [diff, config.rules]);

  if (!pr) return null;

  const totalFiles = diff?.files.length ?? pr.changedFiles;
  const totalAdd = diff ? diff.files.reduce((a, f) => a + f.additions, 0) : pr.additions;
  const totalDel = diff ? diff.files.reduce((a, f) => a + f.deletions, 0) : pr.deletions;

  const checkoutMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const items: MenuItem[] = [
      { label: t("checkoutWorktree"), icon: <FolderGit2 size={15} />, onClick: () => void checkoutWorktree(root, pr) },
      { label: t("checkoutBranch"), icon: <GitBranch size={15} />, onClick: () => void checkoutBranch(root, pr) },
      "sep",
      { label: t("fetchLatest"), icon: <RefreshCw size={15} />, onClick: () => void fetchPr(root, pr) },
    ];
    showMenu({ clientX: r.left, clientY: r.bottom + 4, preventDefault: () => e.preventDefault(), stopPropagation: () => e.stopPropagation() }, items);
  };

  const reviewLabel =
    pr.review === "approved" ? t("reviewApproved") : pr.review === "changes" ? t("reviewChanges") : t("reviewPending");
  const reviewCls = pr.review === "approved" ? "ok" : pr.review === "changes" ? "warn" : "";
  const ciLabel = pr.ci === "pass" ? t("ciPass") : pr.ci === "fail" ? t("ciFail") : pr.ci === "pending" ? t("ciPending") : null;
  const ciCls = pr.ci === "pass" ? "ok" : pr.ci === "fail" ? "fail" : "warn";

  const presentRoles = FILE_ROLES.filter((r) => (summary.roleCounts[r] ?? 0) > 0);

  return (
    <>
      <div className="pr-bar">
        <span className={`pr-pill ${pr.state}`}>
          <PrStateIcon state={pr.state} size={12} />
          {pr.state[0].toUpperCase() + pr.state.slice(1)}
        </span>
        <span className="pr-bar-num">#{pr.number}</span>
        <span className="pr-bar-title" title={pr.title}>
          {pr.title}
        </span>
        <span className={`pr-meta-pill ${reviewCls}`}>{reviewLabel}</span>
        {ciLabel && <span className={`pr-meta-pill ${ciCls}`}>{ciLabel}</span>}
        {fetching && (
          <span className="pr-meta-pill pr-fetching-pill">
            <LoaderCircle size={11} className="spin" />
            <span>{t("fetchingShort")}</span>
          </span>
        )}
        {hasRemoteUpdate && (
          <button
            className="pr-bar-btn pr-update-btn"
            title={t("remoteUpdatedTip")}
            onClick={() => void fetchPr(root, pr)}
          >
            <RefreshCw size={12} />
            <span>{t("remoteUpdatedAction")}</span>
          </button>
        )}
        <span className="spacer" />
        <button
          ref={infoBtnRef}
          className={`pr-bar-btn${infoOpen ? " active" : ""}`}
          aria-expanded={infoOpen}
          title={t("prInfoTip")}
          onClick={() => setInfoOpen(root, !infoOpen)}
        >
          <Info size={13} />
          <span>{t("prInfo")}</span>
        </button>
        {diff && diff.commits.length > 0 && (
          <select
            className="pr-commit-sel"
            value={commitScope ?? "all"}
            onChange={(e) => void setCommitScope(root, number, e.target.value === "all" ? null : e.target.value)}
          >
            <option value="all">{t("allCommits", { n: diff.commits.length })}</option>
            {diff.commits.map((c) => (
              <option key={c.sha} value={c.sha}>
                {shortSha(c.sha)} · {c.subject}
              </option>
            ))}
          </select>
        )}
        <button className="pr-bar-btn" onClick={checkoutMenu}>
          <FolderGit2 size={13} />
          <span>{t("checkout")}</span>
          <ChevronDown size={12} />
        </button>
        <button className="pr-bar-btn" title={t("openOnGithub")} onClick={() => void openLink(pr.url)}>
          <ExternalLink size={13} />
        </button>
      </div>

      {infoOpen && (
        <div ref={drawerRef} className="pr-drawer">
          <div className="pr-drawer-top">
            <b style={{ color: "var(--fg)" }}>@{pr.author}</b>
            <span>{t("wantsToMerge", { n: diff?.commits.length ?? 0 })}</span>
            <span className="pr-ref-chip">{pr.baseRef}</span>
            <span>{t("fromBranch")}</span>
            <span className="pr-ref-chip">{pr.headRef}</span>
            <span>·</span>
            <span className="pr-add">+{totalAdd}</span>
            <span className="pr-del">−{totalDel}</span>
            <span>· {t("filesChanged", { n: totalFiles })}</span>
            <span className="spacer" />
            <button className="icon-btn" onClick={() => setInfoOpen(root, false)}>
              <X size={15} />
            </button>
          </div>

          <div className="pr-drawer-grid">
            <div>
              <div className="pr-card">
                <div className="pr-card-h">{t("description")}</div>
                <div className="pr-card-b">
                  <pre className="pr-desc">{pr.body.trim() || t("noDescription")}</pre>
                </div>
              </div>
              {diff && diff.commits.length > 0 && (
                <div className="pr-card">
                  <div className="pr-card-h">
                    <span>{t("commits", { n: diff.commits.length })}</span>
                    <span style={{ fontWeight: 400, textTransform: "none", color: "var(--fg-faint)" }}>
                      · {t("commitsHint")}
                    </span>
                  </div>
                  <div className="pr-card-b">
                    {diff.commits.map((c) => (
                      <div
                        key={c.sha}
                        className="pr-list-row clickable"
                        onClick={() => void setCommitScope(root, number, c.sha)}
                      >
                        <span className="pr-sha">{shortSha(c.sha)}</span>
                        <span className="ellipsis">{c.subject}</span>
                        <span className="spacer" />
                        <span style={{ color: "var(--fg-faint)", flex: "none" }}>{relativeTime(c.time)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div>
              {presentRoles.length > 0 && totalFiles > 0 && (
                <div className="pr-card">
                  <div className="pr-card-h">
                    <span>{t("fileTypes")}</span>
                    <span style={{ fontWeight: 400, textTransform: "none", color: "var(--fg-faint)" }}>
                      · {t("fileTypesHint")}
                    </span>
                  </div>
                  <div className="pr-card-b">
                    <div className="pr-stack">
                      {presentRoles.map((role) => {
                        const cnt = summary.roleCounts[role] ?? 0;
                        return (
                          <div
                            key={role}
                            style={{ width: `${(cnt / totalFiles) * 100}%`, background: ROLE_COLORS[role] }}
                            title={`${t(ROLE_LABELS[role])}: ${cnt}`}
                            onClick={() => {
                              setFilter(root, number, { role: { [role]: 1 }, ext: {}, glob: "" });
                              setInfoOpen(root, false);
                            }}
                          />
                        );
                      })}
                    </div>
                    <div className="pr-legend">
                      {presentRoles.map((role) => (
                        <span
                          key={role}
                          className="pr-legend-item"
                          onClick={() => {
                            setFilter(root, number, { role: { [role]: 1 }, ext: {}, glob: "" });
                            setInfoOpen(root, false);
                          }}
                        >
                          <i className="pr-legend-dot" style={{ background: ROLE_COLORS[role] }} />
                          {t(ROLE_LABELS[role])}{" "}
                          <span style={{ color: "var(--fg-faint)" }}>{summary.roleCounts[role]}</span>
                        </span>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              <div className="pr-card">
                <div className="pr-card-h">{t("reviewersAndChecks")}</div>
                <div className="pr-card-b">
                  {pr.reviewers.length === 0 && pr.checks.length === 0 ? (
                    <span style={{ color: "var(--fg-faint)" }}>{t("noReviewers")}</span>
                  ) : (
                    <>
                      {pr.reviewers.map((r) => (
                        <div key={r.login} className="pr-list-row">
                          <span>@{r.login}</span>
                          <span className="spacer" />
                          <span style={{ color: r.state === "approved" ? "var(--ok)" : "var(--warn)" }}>{r.state}</span>
                        </div>
                      ))}
                      {pr.checks.map((c, idx) => (
                        <div key={`${c.name}-${idx}`} className="pr-list-row">
                          <span
                            style={{
                              color:
                                c.status === "pass" ? "var(--ok)" : c.status === "fail" ? "var(--danger)" : "var(--warn)",
                            }}
                          >
                            ●
                          </span>
                          <span className="ellipsis">{c.name}</span>
                          <span className="spacer" />
                          <span style={{ color: "var(--fg-faint)" }}>{c.status}</span>
                        </div>
                      ))}
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
