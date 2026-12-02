// Sidebar "Pull Requests" section content: state tabs, PR rows, and right-click context menu.
import { memo, useMemo, useState } from "react";
import {
  Check,
  Clock,
  Copy,
  ExternalLink,
  Eye,
  FolderGit2,
  GitBranch,
  GitMerge,
  GitPullRequest,
  GitPullRequestDraft,
  LoaderCircle,
  RefreshCw,
} from "lucide-react";
import type { PullRequest } from "../../api/pr";
import { openLink } from "../../api/links";
import {
  countPrsByState,
  matchesPrQuery,
} from "../../lib/prFilter";
import { useSettings } from "../../store/settings";
import { useRepos } from "../../store/repo";
import { usePrStore } from "../../store/pr";
import * as ops from "../../store/ops";
import { showMenu, type MenuItem } from "../ui";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/pr";

export type PrTab = "open" | "draft" | "merged";

export function prContextMenu(root: string, pr: PullRequest): MenuItem[] {
  const store = usePrStore.getState();
  return [
    { label: m.t("reviewInApp"), icon: <Eye size={16} />, onClick: () => void store.openPr(root, pr) },
    { label: m.t("checkoutWorktree"), icon: <FolderGit2 size={16} />, onClick: () => void store.checkoutPrWorktree(root, pr) },
    { label: m.t("checkoutBranch"), icon: <GitBranch size={16} />, onClick: () => void store.checkoutPrBranch(root, pr) },
    "sep",
    { label: m.t("fetchLatest"), icon: <RefreshCw size={16} />, onClick: () => void store.fetchPr(root, pr) },
    { label: m.t("copyBranch"), icon: <Copy size={16} />, onClick: () => void ops.copy(pr.headRef, "branch") },
    { label: m.t("openOnGithub"), icon: <ExternalLink size={16} />, onClick: () => void openLink(pr.url) },
  ];
}

export function PrStateIcon({ state, size = 14 }: { state: PullRequest["state"]; size?: number }) {
  if (state === "draft") return <GitPullRequestDraft size={size} className="pr-st-draft" />;
  if (state === "merged") return <GitMerge size={size} className="pr-st-merged" />;
  if (state === "closed") return <GitPullRequest size={size} className="pr-st-closed" />;
  return <GitPullRequest size={size} className="pr-st-open" />;
}

export const PullRequestsSection = memo(function PullRequestsSection({
  root,
  needle,
}: {
  root: string;
  needle: string;
}) {
  const t = useT(m);
  const [tab, setTab] = useState<PrTab>("open");
  const repoPr = usePrStore((s) => s.byRepo[root]);
  const autoFetch = useSettings((s) => s.autoFetchMinutes);
  const openPr = usePrStore((s) => s.openPr);
  const sel = useRepos((s) => s.repos[root]?.selection ?? null);
  const repoStateReady = useRepos((s) => s.repos[root]?.state != null);
  const hasRemotes = useRepos((s) => (s.repos[root]?.state?.remotes.length ?? 0) > 0);
  const selectedPr = sel?.kind === "pr" ? sel.number : null;

  const prs = repoPr?.prs ?? [];
  const counts = useMemo(() => countPrsByState(prs), [prs]);

  const visible = useMemo(() => {
    const q = needle.trim();
    return prs.filter((p) => (q ? matchesPrQuery(p, q) : p.state === tab));
  }, [prs, tab, needle]);

  if (prs.length === 0 && repoStateReady && !hasRemotes) {
    return <div className="pr-hint">{t("noRemote")}</div>;
  }

  if (!autoFetch && !repoPr?.loaded && !repoPr?.loading && !repoPr?.refreshing) {
    return <div className="pr-hint">{t("manualRefreshHint")}</div>;
  }

  if (prs.length === 0 && (repoPr?.loading || repoPr?.refreshing || !repoPr?.loaded)) {
    return (
      <div className="pr-hint" style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <LoaderCircle size={13} className="spin" />
        <span>{t("loadingList")}</span>
      </div>
    );
  }

  // No GitHub remote (e.g. GitLab-only): pr_list returns `remote: null` together with an
  // error, so this must win over the generic "install / sign in to gh" hint below.
  if (repoPr?.loaded && !repoPr.remote) {
    return <div className="pr-hint">{t("noRemote")}</div>;
  }

  if (repoPr?.loaded && prs.length === 0 && repoPr.error) {
    return (
      <div className="pr-hint" title={repoPr.error}>
        {t("ghHint")}
      </div>
    );
  }

  return (
    <>
      {!needle && (
        <div className="pr-states">
          {(["open", "draft", "merged"] as const).map((k) => (
            <button key={k} className={tab === k ? "active" : ""} onClick={() => setTab(k)}>
              {t(k === "open" ? "stateOpen" : k === "draft" ? "stateDraft" : "stateMerged")} {counts[k]}
            </button>
          ))}
        </div>
      )}
      {visible.length === 0 ? (
        <div className="sb-empty">{needle ? t("emptyNoMatch") : t("empty")}</div>
      ) : (
        visible.map((p) => (
          <div
            key={p.number}
            className={`pr-row${selectedPr === p.number ? " selected" : ""}`}
            title={`#${p.number} ${p.title}\n${p.headRef} → ${p.baseRef} · @${p.author}`}
            onClick={() => void openPr(root, p)}
            onContextMenu={(e) => showMenu(e, prContextMenu(root, p))}
          >
            <div className="pr-row-l1">
              {repoPr?.fetching[p.number] ? (
                <LoaderCircle size={14} className="spin pr-row-spin" />
              ) : (
                <PrStateIcon state={p.state} />
              )}
              <span className="pr-row-title">{p.title}</span>
            </div>
            <div className="pr-row-l2">
              <span>#{p.number}</span>
              <span>{p.author}</span>
              <span className="pr-row-branch">{p.headRef}</span>
              <span className="spacer" />
              {p.review === "approved" && <Check size={12} style={{ color: "var(--ok)", flex: "none" }} />}
              {p.review === "pending" && <Clock size={11} style={{ color: "var(--fg-faint)", flex: "none" }} />}
              {p.ci !== "none" && (
                <span
                  style={{
                    color: p.ci === "pass" ? "var(--ok)" : p.ci === "fail" ? "var(--danger)" : "var(--warn)",
                    flex: "none",
                  }}
                >
                  ●
                </span>
              )}
            </div>
          </div>
        ))
      )}
    </>
  );
});
