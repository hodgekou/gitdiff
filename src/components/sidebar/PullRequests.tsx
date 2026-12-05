// Sidebar "Pull Requests" section content: state tabs, PR rows, and right-click context menu.
import { memo, useMemo, useState } from "react";
import {
  Check,
  ChevronDown,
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
  Settings2,
  UserRound,
  X,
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
import { accessKey, useGh, type AccessCheck } from "../../store/gh";
import { targetKey, usableAccounts } from "../../lib/ghAccount";
import { openSettings } from "../shortcuts";
import { GhCommand, installCommand, LOGIN_COMMAND } from "../GhCommand";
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

/** A check older than this shows as "not checked": access can be granted or revoked meanwhile. */
const ACCESS_TTL_MS = 30 * 60_000;

function accessLabel(check: AccessCheck | undefined): string {
  if (!check || Date.now() - check.at > ACCESS_TTL_MS) return m.t("accessUnknown");
  if (check.error === null) return m.t("accessOk");
  return check.error.kind === "noAccess" ? m.t("accessNo") : m.t("accessFailed");
}

/** The account menu: automatic choice, every usable gh account (with its last known access), recheck. */
export function showAccountMenu(e: { clientX: number; clientY: number; preventDefault?: () => void; stopPropagation?: () => void }, root: string) {
  const store = usePrStore.getState();
  const r = store.byRepo[root];
  const status = useGh.getState().status;
  const access = useGh.getState().access;
  const tk = r?.target ? targetKey(r.target) : "";
  const items: MenuItem[] = [];
  if (status?.multiAccount) {
    items.push({
      label: r?.account && !r.accountManual ? m.t("accountAutoNow", { login: r.account }) : m.t("accountAuto"),
      icon: r?.accountManual ? <span className="pr-menu-check" /> : <Check size={15} />,
      onClick: () => store.setAccount(root, null),
    });
    items.push("sep");
    for (const a of usableAccounts(status.accounts)) {
      const mine = !!r?.accountManual && r.account?.toLowerCase() === a.login.toLowerCase();
      items.push({
        label: a.active ? `${a.login} · ${m.t("activeMark")}` : a.login,
        icon: mine ? <Check size={15} /> : <span className="pr-menu-check" />,
        hint: tk ? accessLabel(access[accessKey(a.login, tk)]) : undefined,
        onClick: () => store.setAccount(root, a.login),
      });
    }
  } else {
    items.push({ label: m.t("accountMenuOld"), disabled: true });
  }
  items.push("sep");
  items.push({ label: m.t("recheck"), icon: <RefreshCw size={15} />, onClick: () => void store.recheck(root) });
  items.push({ label: m.t("viewGhSettings"), icon: <Settings2 size={15} />, onClick: () => openSettings("github") });
  showMenu(e, items);
}

const atButton = (el: HTMLElement) => {
  const b = el.getBoundingClientRect();
  return { clientX: b.left, clientY: b.bottom + 4 };
};

/** Which repository (parent / fork) and which gh account. */
function PrContextBar({ root }: { root: string }) {
  const t = useT(m);
  const r = usePrStore((s) => s.byRepo[root]);
  const setTarget = usePrStore((s) => s.setTarget);
  const gh = useGh((s) => s.status);
  if (!r?.target) return null;
  const pair = r.targets.length > 1;
  const full = `${r.target.owner}/${r.target.repo}`;
  const showAccount = r.source !== "api" && !!gh?.installed && usableAccounts(gh.accounts).length > 0;
  const login = r.account ?? t("accountGhDefault");
  return (
    <div className="pr-ctx">
      <div className="pr-ctx-row">
        {pair ? (
          <div className="pr-seg" role="radiogroup" aria-label={t("targetGroup")}>
            {r.targets.map((tg) => (
              <button
                key={tg.role}
                role="radio"
                aria-checked={tg.role === r.target!.role}
                className={tg.role === r.target!.role ? "on" : ""}
                title={t("targetTip", { repo: `${tg.owner}/${tg.repo}` })}
                onClick={() => setTarget(root, tg.role === "fork" ? "fork" : "parent")}
              >
                {tg.role === "fork" ? t("targetFork") : t("targetParent")}
              </button>
            ))}
          </div>
        ) : (
          <span className="pr-ctx-repo" title={full}>{full}</span>
        )}
        {showAccount && (
          <button
            className={`pr-acct${r.errorKind && r.source === "none" ? " warn" : ""}`}
            title={t("accountTip", { login, mode: r.accountManual ? t("modeManual") : t("modeAuto") })}
            aria-haspopup="menu"
            onClick={(e) => {
              e.stopPropagation();
              showAccountMenu(atButton(e.currentTarget), root);
            }}
          >
            <UserRound size={13} aria-hidden />
            <span className="pr-acct-name">{login}</span>
            <ChevronDown size={12} aria-hidden />
          </button>
        )}
      </div>
      {pair && (
        <div className="pr-ctx-repo sub" title={full}>
          {full}
        </div>
      )}
    </div>
  );
}

/** One-line notices above the list: automatic account switch, anonymous mode, missing remote, merged failure. */
function PrBanners({ root }: { root: string }) {
  const t = useT(m);
  const r = usePrStore((s) => s.byRepo[root]);
  const dismiss = usePrStore((s) => s.dismissSwitched);
  const addRemote = usePrStore((s) => s.addTargetRemote);
  const envTokens = useGh((s) => s.status?.envTokens.length ?? 0);
  const [adding, setAdding] = useState(false);
  if (!r?.target) return null;
  const full = `${r.target.owner}/${r.target.repo}`;
  const reason =
    r.errorKind === "ghMissing" || r.errorKind === "notLoggedIn" || r.errorKind === "tokenInvalid"
      ? t(`anonReason_${r.errorKind}`)
      : null;
  return (
    <>
      {r.switchedFrom && r.account && (
        <div className="pr-banner info" role="status">
          <span>{t("switchedNotice", { from: r.switchedFrom, repo: full, to: r.account })}</span>
          <button className="pr-banner-x" title={t("dismiss")} aria-label={t("dismiss")} onClick={() => dismiss(root)}>
            <X size={13} />
          </button>
        </div>
      )}
      {r.source === "api" && (
        <div className="pr-banner muted" role="status">
          <span>
            {t("anonBanner")}
            {reason ? ` · ${reason}` : ""}
            {envTokens > 0 && r.errorKind === "notLoggedIn" ? ` · ${t("anonEnvToken")}` : ""}
          </span>
          <button className="pr-banner-link" onClick={() => openSettings("github")}>{t("openGhSettings")}</button>
        </div>
      )}
      {!r.target.remote && (
        <div className="pr-banner warn" role="status">
          <span>{t("needRemoteBanner", { repo: full })}</span>
          <button
            className="btn btn-sm"
            disabled={adding}
            onClick={async () => {
              setAdding(true);
              await addRemote(root);
              setAdding(false);
            }}
          >
            {adding && <LoaderCircle size={13} className="spin" aria-hidden />}
            {t("addRemote")}
          </button>
        </div>
      )}
      {r.mergedError && (
        <div className="pr-banner muted" title={r.mergedError.message}>
          <span>{t("mergedFailed", { error: r.mergedError.message })}</span>
        </div>
      )}
    </>
  );
}

/** Why nothing could be listed, and the one thing to do about it. */
function GhHint({ root }: { root: string }) {
  const t = useT(m);
  const r = usePrStore((s) => s.byRepo[root]);
  const recheck = usePrStore((s) => s.recheck);
  const loadPrs = usePrStore((s) => s.loadPrs);
  const [busy, setBusy] = useState(false);
  if (!r) return null;
  const full = r.target ? `${r.target.owner}/${r.target.repo}` : "";
  const login = r.account ?? "";
  const again = async () => {
    setBusy(true);
    await recheck(root);
    setBusy(false);
  };
  const recheckBtn = (
    <button className="btn btn-sm" disabled={busy} onClick={() => void again()}>
      {busy && <LoaderCircle size={13} className="spin" aria-hidden />}
      {t("recheck")}
    </button>
  );
  const accountBtn = (
    <button className="btn btn-sm" onClick={(e) => showAccountMenu(atButton(e.currentTarget), root)}>
      {t("changeAccount")}
    </button>
  );
  let title: string;
  let body: React.ReactNode = null;
  let actions: React.ReactNode = recheckBtn;
  switch (r.errorKind) {
    case "ghMissing": {
      const cmd = installCommand();
      title = t("hintGhMissingTitle");
      body = cmd ? (
        <>
          {t("hintGhMissing")}
          <GhCommand text={cmd} />
        </>
      ) : (
        t("hintGhMissingLinux")
      );
      break;
    }
    case "notLoggedIn":
      title = t("hintNotLoggedInTitle");
      body = (
        <>
          {t("hintNotLoggedIn")}
          <GhCommand text={LOGIN_COMMAND} />
        </>
      );
      break;
    case "tokenInvalid":
      title = t("hintTokenInvalidTitle");
      body = (
        <>
          {t("hintTokenInvalid")}
          <GhCommand text={LOGIN_COMMAND} />
        </>
      );
      actions = (
        <>
          {recheckBtn}
          {accountBtn}
        </>
      );
      break;
    case "accountMissing":
      title = t("hintAccountMissingTitle");
      body = (
        <>
          {t("hintAccountMissing", { login })}
          <GhCommand text={LOGIN_COMMAND} />
        </>
      );
      actions = (
        <>
          {recheckBtn}
          {accountBtn}
        </>
      );
      break;
    case "noAccess":
      title = t("hintNoAccessTitle");
      body = (
        <>
          {t("hintNoAccess", { repo: full })}
          <GhCommand text={LOGIN_COMMAND} />
        </>
      );
      actions = (
        <>
          {recheckBtn}
          {accountBtn}
        </>
      );
      break;
    case "sso":
      title = t("hintSsoTitle");
      body = (
        <>
          {t("hintSso", { login })}
          <GhCommand text={LOGIN_COMMAND} />
        </>
      );
      actions = (
        <>
          {recheckBtn}
          {accountBtn}
        </>
      );
      break;
    case "rateLimited":
      title = t("hintRateTitle");
      body = t("hintRate");
      actions = (
        <button className="btn btn-sm" onClick={() => void loadPrs(root, { force: true })}>
          {t("retry")}
        </button>
      );
      break;
    case "network":
      title = t("hintNetworkTitle");
      body = t("hintNetwork");
      actions = (
        <button className="btn btn-sm" onClick={() => void loadPrs(root, { force: true })}>
          {t("retry")}
        </button>
      );
      break;
    default:
      title = t("hintOtherTitle");
      body = <span className="pr-gh-hint-msg">{r.error}</span>;
      actions = (
        <>
          <button className="btn btn-sm" onClick={() => void loadPrs(root, { force: true })}>
            {t("retry")}
          </button>
          {accountBtn}
        </>
      );
  }
  return (
    <div className="pr-gh-hint" role="status" title={r.error ?? undefined}>
      <div className="pr-gh-hint-title">{title}</div>
      <div className="pr-gh-hint-body">{body}</div>
      <div className="pr-gh-hint-actions">{actions}</div>
    </div>
  );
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

  // No GitHub remote (e.g. GitLab-only).
  if (repoPr?.loaded && !repoPr.loading && repoPr.errorKind === "noRemote") {
    return <div className="pr-hint">{t("noRemote")}</div>;
  }

  const bar = repoPr?.target ? <PrContextBar root={root} /> : null;

  if (prs.length === 0 && (repoPr?.loading || repoPr?.refreshing || !repoPr?.loaded)) {
    return (
      <>
        {bar}
        <div className="pr-hint" style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <LoaderCircle size={13} className="spin" />
          <span>{t("loadingList")}</span>
        </div>
      </>
    );
  }

  if (repoPr?.loaded && prs.length === 0 && repoPr.source === "none" && repoPr.errorKind) {
    return (
      <>
        {bar}
        <GhHint root={root} />
      </>
    );
  }

  return (
    <>
      {bar}
      <PrBanners root={root} />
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
