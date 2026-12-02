import { useEffect, useState } from "react";
import { Download } from "lucide-react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { UiLayer, Splitter } from "./components/ui";
import { backgroundLimit, useRepos, scheduleRefresh, setBootOrder, startTabSweep } from "./store/repo";
import { useSettings } from "./store/settings";
import { git } from "./api/git";
import { fetchAll, isBackgroundFetching, isBusy } from "./store/ops";
import { lastGitSync, remoteCheckDue } from "./lib/autoFetch";
import { usePrStore } from "./store/pr";
import { remotesConfigSignature } from "./lib/prFilter";
import { gitInstallHint, loadSystemInfo, useSystem } from "./store/system";
import { toast } from "./components/ui";
import { killOrphanTerminals } from "./components/TerminalPanel";
import { MIN_GIT } from "./lib/version";
import TabBar from "./components/TabBar";
import Toolbar from "./components/Toolbar";
import Sidebar from "./components/Sidebar";
import CommitGraph from "./components/CommitGraph";
import RightPanel from "./components/RightPanel";
import DiffView from "./components/DiffView";
import PrHeaderBar from "./components/pr/PrHeaderBar";
import PrCenterBody from "./components/pr/PrCenterBody";
import TerminalPanel from "./components/TerminalPanel";
import StatusBar from "./components/StatusBar";
import Welcome from "./components/Welcome";
import BindDialogHost from "./components/BindDialog";
import BranchCleanupHost from "./components/BranchCleanupDialog";
import { loadAccounts } from "./store/accounts";
import { starSelf } from "./components/appMenu";
import { isMac, openSettings, routeSelectAll, routeUndo, useShortcuts } from "./components/shortcuts";
import { checkForUpdates, dismissUpdatePrompt, installUpdate, startupUpdateCheck, useUpdates } from "./store/updates";
import { resolveLocale, setLocale, useT } from "./i18n";
import { setMenuLocale } from "./api/menu";
import { m } from "./i18n/locales/chrome";

/** Apply the language setting; "system" follows the OS language and its changes. */
function useLanguage() {
  const language = useSettings((s) => s.language);
  useEffect(() => {
    const apply = () => {
      const locale = resolveLocale(language);
      setLocale(locale);
      // the native app menu (macOS) is labelled by the backend
      if (isMac) void setMenuLocale(locale).catch(() => {});
    };
    apply();
    if (language !== "system") return;
    window.addEventListener("languagechange", apply);
    return () => window.removeEventListener("languagechange", apply);
  }, [language]);
}

function useTheme() {
  const theme = useSettings((s) => s.theme);
  const zoom = useSettings((s) => s.zoom);
  useEffect(() => {
    const el = document.documentElement;
    if (theme === "system") el.removeAttribute("data-theme");
    else el.setAttribute("data-theme", theme);
  }, [theme]);
  // Native webview zoom (CSS `zoom` on <html> breaks mouse coordinates: splitters, menus, xterm selection).
  useEffect(() => {
    try {
      getCurrentWebview()
        .setZoom(zoom)
        .catch(() => {
          /* permission missing: stay at 100% */
        });
    } catch {
      /* not running inside Tauri (e.g. plain browser preview) */
    }
  }, [zoom]);
}

/** Boot (restore tabs) exactly once per page load — StrictMode mounts effects twice in dev. */
let booted = false;
async function boot() {
  if (booted) return;
  booted = true;
  // Shells of a previous page load (webview reload) are unreachable now: kill them.
  void killOrphanTerminals();
  void checkGit();
  const s = useSettings.getState();
  const saved = s.openTabs;
  const cli = await git.initialPath().catch(() => null);
  const wantActive = cli ? null : s.activeTab;
  const { openRepoDetailed, setActive } = useRepos.getState();
  // Restore all tabs in their saved order, without flipping the active tab through each. Only the active
  // tab is loaded (right away); the others are resolved, trust-checked and watched, at most a few at a time
  // (backgroundLimit), and load their commits / status on first activation.
  // Until a saved tab resolves it counts as "missing", so a persist meanwhile keeps it; tabs that fail
  // (path gone / drive not mounted, check failed) stay saved for the next start. Declined = dropped.
  setBootOrder(saved);
  useRepos.setState({ missing: [...saved] });
  const results = await Promise.all(
    saved.map(async (p) => {
      const open = () => openRepoDetailed(p, { activate: p === wantActive, boot: true });
      const r = await (p === wantActive ? open() : backgroundLimit.run(open));
      if ("error" in r && r.error === "declined") useRepos.getState().forgetMissing(p);
      return r;
    }),
  );
  setBootOrder([]);
  const failed = saved.filter((_, i) => {
    const r = results[i];
    return "error" in r && r.error === "resolve";
  });
  if (failed.length)
    toast.info(m.t(failed.length === 1 ? "appRestoreFailedOne" : "appRestoreFailedMany", { n: failed.length, paths: failed.join("\n") }));
  if (cli) await useRepos.getState().openRepo(cli);
  else {
    const st = useRepos.getState();
    if (!st.active && st.tabs.length) setActive(st.tabs.includes(wantActive ?? "") ? wantActive : st.tabs[0]);
  }
  // Low priority, after the repos: detect GitHub accounts (ssh probes, a few seconds) so the toolbar's
  // account menu and the "bind this repo to @x?" suggestion have data.
  window.setTimeout(() => void loadAccounts(), 1500);
  // Low priority, after startup repo restoration & account probes settle: hydrate any cached update
  // and (when autoUpdate is enabled) check & pre-download in the background without interrupting Git.
  window.setTimeout(() => void startupUpdateCheck(), 3000);
}

/** Warn when git is missing or too old (once per page load). */
async function checkGit() {
  const info = await loadSystemInfo();
  if (!info) return; // system_info unavailable: claim nothing
  if (!info.gitVersion) {
    toast.error(`${m.t("gitMissing")}\n${gitInstallHint(info.os)}`, { sticky: true });
  } else {
    if (useSystem.getState().git?.kind === "old") {
      toast.info(`${m.t("gitTooOldToast", { version: info.gitVersion, min: MIN_GIT.join(".") })}\n${gitInstallHint(info.os)}`, { sticky: true });
    }
  }
}

/** Subscribe to a Tauri event; the returned disposer works even if called before `listen()` resolves. */
function subscribe<T>(event: string, handler: (payload: T) => void): () => void {
  let disposed = false;
  const p: Promise<UnlistenFn> = listen<T>(event, (e) => {
    if (!disposed) handler(e.payload);
  });
  p.catch(() => {});
  return () => {
    disposed = true;
    p.then((unlisten) => unlisten()).catch(() => {});
  };
}

function useBoot() {
  useEffect(() => {
    void boot();
    const subs = [
      subscribe<string>("open-path", (path) => void useRepos.getState().openRepo(path)),
      // `files`: a real (unignored) file changed, as opposed to only the index (see store/unread.ts)
      subscribe<{ repo: string; refs: boolean; worktree: boolean; files?: boolean }>("repo-changed", (p) =>
        scheduleRefresh(p.repo, p.refs, p.worktree, p.files),
      ),
      // macOS Edit menu (⌘Z / ⌘⇧Z / ⌘A are taken by the native menu, the page never sees the keydown).
      subscribe<string>("menu-action", (action) => {
        if (action === "undo" || action === "redo") routeUndo(action, true);
        else if (action === "select-all") routeSelectAll(true);
        // "Check for Updates…" in the app menu: show the result where the install button is
        else if (action === "check-update") {
          // (asked for by name: Settings may already be open on another page)
          openSettings("general");
          void checkForUpdates();
        }
        // "About GitDiff" in the app menu: the About page has the version and the Star / repo row
        else if (action === "about") openSettings("about");
        // "Star GitDiff on GitHub" in the app menu: shared one-click gh star with browser fallback
        else if (action === "star-repo") void starSelf();
      }),
      // unload the heavy data of tabs left inactive for long (one interval for all tabs)
      startTabSweep(),
    ];
    return () => subs.forEach((dispose) => dispose());
  }, []);

  const minutes = useSettings((s) => s.autoFetchMinutes);
  const root = useRepos((s) => s.active);
  const hasRemotes = useRepos((s) => !!(s.active && s.repos[s.active]?.state?.remotes.length));

  useEffect(() => {
    if (!root || !hasRemotes || minutes <= 0) return;
    const check = () => {
      const { active, repos } = useRepos.getState();
      const repo = repos[root];
      if (active !== root || document.hidden || !repo?.state?.remotes.length || repo.busy || isBusy(root)) return;
      const prStore = usePrStore.getState();
      const pr = prStore.byRepo[root];
      // `remote: null` means "no GitHub remote" (that result also carries an error), so only
      // re-check such a repo when its remotes change, not on every interval.
      const checkPr = !pr?.loaded || pr.remote || pr.checkedRemotesSig !== remotesConfigSignature(repo.state.remotes);
      if (checkPr && !pr?.loading && !pr?.refreshing && remoteCheckDue(pr?.lastLoadedAt, minutes)) {
        void prStore.loadPrs(root, { force: true, silent: true });
      }
      if (!isBackgroundFetching(root) && remoteCheckDue(lastGitSync.get(root), minutes)) void fetchAll(root, true);
    };
    const initial = window.setTimeout(check, 2500);
    const timer = window.setInterval(check, 30_000);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [root, hasRemotes, minutes]);

  // Periodic background update check & pre-download (every 4 hours while autoUpdate is enabled).
  const autoUpdate = useSettings((s) => s.autoUpdate);
  useEffect(() => {
    if (!autoUpdate) return;
    const id = window.setInterval(() => {
      void checkForUpdates({ manual: false });
    }, 4 * 60 * 60_000);
    return () => window.clearInterval(id);
  }, [autoUpdate]);
}

/** Non-blocking prompt shown once a verified update is cached and waiting for user confirmation. */
function UpdateReadyBanner() {
  const phase = useUpdates((s) => s.phase);
  const update = useUpdates((s) => s.update);
  const dismissedVersion = useUpdates((s) => s.dismissedVersion);
  const t = useT(m);
  if (phase !== "ready" || !update || dismissedVersion === update.version) return null;
  return (
    <div className="op-banner acc-banner update-banner" role="status">
      <Download size={16} aria-hidden />
      <span>{t("updateBannerReady", { version: update.version })}</span>
      <span className="spacer" />
      <button className="btn btn-sm btn-primary" onClick={() => void installUpdate()}>
        {t("updateBannerInstall")}
      </button>
      <button className="btn btn-sm" onClick={dismissUpdatePrompt}>
        {t("updateBannerLater")}
      </button>
    </div>
  );
}

export default function App() {
  useLanguage();
  useTheme();
  useBoot();
  useShortcuts();
  const active = useRepos((s) => s.active);
  const tabs = useRepos((s) => s.tabs);
  const center = useRepos((s) => (s.active ? s.repos[s.active]?.center.kind : undefined));
  const prNumber = useRepos((s) => {
    const sel = s.active ? s.repos[s.active]?.selection : null;
    return sel?.kind === "pr" ? sel.number : null;
  });
  const terminalOpen = useRepos((s) => (s.active ? s.repos[s.active]?.terminalOpen : false));
  const sidebarWidth = useSettings((s) => s.sidebarWidth);
  const collapsed = useSettings((s) => s.sidebarCollapsed);
  const rightWidth = useSettings((s) => s.rightWidth);
  const terminalHeight = useSettings((s) => s.terminalHeight);
  const set = useSettings((s) => s.set);

  // The repo view and the welcome / new tab page share one tree: `.app-main` (and the terminals inside
  // it) stays mounted, only hidden, while no repo is active, so opening a new tab (⌘T / +) never
  // unmounts a terminal (that would kill its shell). Each `{cond && …}` keeps its slot, so the
  // terminals' position in the tree never changes.
  return (
    <div className="app">
      <TabBar />
      <UpdateReadyBanner />
      {active && <Toolbar />}
      <div className="app-main" style={active ? undefined : { display: "none" }}>
        {active && (
          <div className="app-left" style={{ width: collapsed ? 48 : sidebarWidth }}>
            <Sidebar />
          </div>
        )}
        {active && !collapsed && (
          <Splitter dir="x" onDrag={(d) => set({ sidebarWidth: Math.max(180, Math.min(520, sidebarWidthAtDrag + d)) })} onEnd={() => (sidebarWidthAtDrag = useSettings.getState().sidebarWidth)} />
        )}
        <div className="app-center">
          {active && (
            <div className="app-center-body">
              {prNumber !== null ? (
                <div className="pr-center-wrap">
                  <PrHeaderBar root={active} number={prNumber} />
                  <PrCenterBody root={active} number={prNumber} center={center} />
                </div>
              ) : center === "diff" ? (
                <DiffView />
              ) : (
                <CommitGraph />
              )}
            </div>
          )}
          {/* Keep one terminal per open repo mounted so sessions survive tab switches (unmounted = shell killed, on tab close). */}
          {tabs.map((root) => (
            <TerminalHost key={root} root={root} visible={root === active && !!terminalOpen} height={terminalHeight} />
          ))}
        </div>
        {active && (
          <Splitter dir="x" onDrag={(d) => set({ rightWidth: Math.max(280, Math.min(720, rightWidthAtDrag - d)) })} onEnd={() => (rightWidthAtDrag = useSettings.getState().rightWidth)} />
        )}
        {active && (
          <div className="app-right" style={{ width: rightWidth }}>
            <RightPanel />
          </div>
        )}
      </div>
      {!active && <Welcome />}
      <StatusBar />
      <BindDialogHost />
      <BranchCleanupHost />
      <UiLayer />
    </div>
  );
}

let sidebarWidthAtDrag = useSettings.getState().sidebarWidth;
let rightWidthAtDrag = useSettings.getState().rightWidth;
let terminalHeightAtDrag = useSettings.getState().terminalHeight;

function TerminalHost({ root, visible, height }: { root: string; visible: boolean; height: number }) {
  const opened = useRepos((s) => s.repos[root]?.terminalOpen);
  const set = useSettings((s) => s.set);
  // Mount lazily on first open, then keep alive (hidden) until the tab closes.
  const [everOpened, setEverOpened] = useState(false);
  useEffect(() => {
    if (opened) setEverOpened(true);
  }, [opened]);
  if (!everOpened) return null;
  return (
    <div style={{ display: visible ? "flex" : "none", flexDirection: "column", flex: "none" }}>
      <Splitter dir="y" onDrag={(d) => set({ terminalHeight: Math.max(120, Math.min(800, terminalHeightAtDrag - d)) })} onEnd={() => (terminalHeightAtDrag = useSettings.getState().terminalHeight)} />
      <div style={{ height, display: "flex", flexDirection: "column" }}>
        <TerminalPanel root={root} visible={visible} />
      </div>
    </div>
  );
}
