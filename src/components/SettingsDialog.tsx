// Settings modal (left nav + scrolling right pane) + keyboard-shortcut help modal.
// Mounted once (by TabBar) via <Overlays />. Strings: src/i18n/locales/settings.ts.
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  Code, Download, FileType, KeyRound, ExternalLink, FolderGit2, FolderOpen, Info, Keyboard, LoaderCircle, Monitor, Moon, Palette, Pencil, Plus, RefreshCw,
  RotateCcw, Settings2, ShieldCheck, SquareTerminal, Star, Sun, Terminal, Trash2, Users, X, type LucideIcon,
} from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { useShallow } from "zustand/react/shallow";
import { useSettings, type PullMode, type Theme } from "../store/settings";
import { isImeKey } from "../lib/keys";
import { SHORTCUTS, ZOOM_MAX, ZOOM_MIN, formatKeys, isMac, setZoom, useOverlay } from "./shortcuts";
import { confirmDialog, toast, trapTab } from "./ui";
import { installCli } from "../store/ops";
import { detectEditors, useEditors } from "../store/editors";
import {
  checkForUpdates,
  clearUpdateCache,
  downloadUpdate,
  installUpdate,
  isUpdateBusy,
  loadAppVersion,
  useUpdates,
} from "../store/updates";
import { editorOptions } from "../lib/editorChoice";
import { CUSTOM_PREFIX, DEFAULT_EDITOR_ARGS, customEditorProblem } from "../lib/settingsSchema";
import { SETTINGS_PAGES, pageForSection, parseBoundedInt, tabKeyTarget, type SettingsPage } from "../lib/settingsNav";
import { basename } from "../lib/format";
import { PROFILE_LINK, PROFILE_URL, SELF, SIBLINGS, displayUrl } from "../lib/products";
import { errMsg } from "../api/git";
import { clonePrFilterConfig, DEFAULT_PR_FILTER_CONFIG } from "../lib/prFilter";
import PrFilterRulesEditor from "./panel/PrFilterRulesEditor";
import type { CustomEditor, EditorInfo } from "../api/editors";
import { LOCALES, LOCALE_NAMES, resolveLocale, useLocale, useT, type LanguageSetting } from "../i18n";
import { m } from "../i18n/locales/settings";
import SshSection from "./SshSection";
import GhSection from "./GhSection";
import { openCatalogLink, starSelf, useStarring } from "./appMenu";
import "../styles/toolbar.css";
import "../styles/settings.css";

type MsgKey = keyof (typeof m.tables)["zh-CN"] & string;

export function Overlays() {
  const overlay = useOverlay((s) => s.overlay);
  const close = () => useOverlay.getState().set(null);
  if (overlay === "settings") return <SettingsDialog onClose={close} />;
  if (overlay === "shortcuts") return <ShortcutHelp onClose={close} />;
  return null;
}

/**
 * Shared modal behaviour: takes focus from the graph / terminal behind the backdrop (and gives it
 * back on close), traps Tab inside `box`, closes on Esc — unless a prompt / confirm dialog opened
 * on top owns the keyboard.
 */
function useModalBehavior(box: RefObject<HTMLElement | null>, onClose: () => void, initialFocus?: () => HTMLElement | null | undefined) {
  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    (initialFocus?.() ?? box.current)?.focus({ preventScroll: true });
    return () => {
      if (prev?.isConnected) prev.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isImeKey(e)) return;
      if (document.querySelector(".dialog-backdrop .dialog:not(.gd-modal)")) return;
      // two modals stacked (an SSH dialog over Settings): only the top one, last in the DOM, reacts
      const modals = document.querySelectorAll(".dialog-backdrop .gd-modal");
      if (box.current && modals[modals.length - 1] !== box.current) return;
      if (e.key === "Tab") trapTab(e, box.current);
      else if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [box, onClose]);
}

export function Modal({ title, onClose, children, width = 520 }: { title: string; onClose: () => void; children: ReactNode; width?: number }) {
  const t = useT(m);
  const box = useRef<HTMLDivElement>(null);
  useModalBehavior(box, onClose);
  return (
    <div className="dialog-backdrop" onMouseDown={onClose}>
      <div
        ref={box}
        className="dialog gd-modal"
        style={{ width, outline: "none" }}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="gd-modal-head">
          <div className="dialog-title">{title}</div>
          <button className="icon-btn" onClick={onClose} title={t("close")} aria-label={t("close")}>
            <X size={18} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- layout primitives
/** A titled group: heading (+ optional description and right-side actions) over a card of rows. */
function Group({ title, desc, aside, children }: { title?: string; desc?: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="set-group">
      {(title || desc || aside) && (
        <div className="set-group-head">
          <div className="set-group-text">
            {title && <h3 className="set-group-title">{title}</h3>}
            {desc && <p className="set-group-desc">{desc}</p>}
          </div>
          {aside && <div className="set-group-aside">{aside}</div>}
        </div>
      )}
      <div className="set-card">{children}</div>
    </section>
  );
}

/** One setting: label (+ short description) on the left, control right-aligned. */
function Row({ label, desc, htmlFor, children }: { label: string; desc?: string; htmlFor?: string; children: ReactNode }) {
  return (
    <div className="set-row">
      <div className="set-row-text">
        {htmlFor ? (
          <label className="set-row-label" htmlFor={htmlFor}>{label}</label>
        ) : (
          <div className="set-row-label">{label}</div>
        )}
        {desc && <div className="set-row-desc">{desc}</div>}
      </div>
      <div className="set-row-ctl">{children}</div>
    </div>
  );
}

/** A list entry inside a card: icon, title + muted subtitle, trailing meta / actions. */
function Item({ icon, title, sub, tip, mono, children }: { icon?: ReactNode; title: ReactNode; sub?: ReactNode; tip?: string; mono?: boolean; children?: ReactNode }) {
  return (
    <div className="set-item">
      {icon && <span className="set-item-icon" aria-hidden>{icon}</span>}
      <div className="set-item-text" title={tip}>
        <div className="set-item-title">{title}</div>
        {sub && <div className={`set-item-sub ellipsis${mono ? " mono" : ""}`}>{sub}</div>}
      </div>
      {children && <div className="set-item-actions">{children}</div>}
    </div>
  );
}

function Empty({ icon, title, hint }: { icon: ReactNode; title: string; hint?: string }) {
  return (
    <div className="set-empty">
      {icon}
      <div className="set-empty-title">{title}</div>
      {hint && <div className="set-empty-hint">{hint}</div>}
    </div>
  );
}

/** Number input that only commits whole numbers within [min, max]; also commits when unmounted (dialog closed). */
function NumberField({ id, value, min, max, onCommit, unit }: { id: string; value: number; min: number; max: number; onCommit: (n: number) => void; unit?: string }) {
  const t = useT(m);
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const latest = useRef({ text, value, onCommit });
  latest.current = { text, value, onCommit };
  useEffect(
    () => () => {
      const { text: tx, value: v, onCommit: commitFn } = latest.current;
      const n = parseBoundedInt(tx, min, max);
      if (n !== null && n !== v) commitFn(n);
    },
    [],
  );
  const commit = () => {
    const n = parseBoundedInt(text, min, max);
    if (n !== null && n !== value) onCommit(n);
    setText(String(n ?? value));
  };
  return (
    <span className="set-num">
      <input
        id={id}
        className="input"
        inputMode="numeric"
        value={text}
        title={t("rangeHint", { min, max })}
        onChange={(e) => setText(e.target.value.replace(/[^\d]/g, "").slice(0, 7))}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && !isImeKey(e) && commit()}
      />
      {unit && <span className="set-num-unit">{unit}</span>}
    </span>
  );
}

// ---------------------------------------------------------------- dialog
const NAV_META: Record<SettingsPage, { icon: LucideIcon; label: MsgKey }> = {
  general: { icon: Settings2, label: "navGeneral" },
  appearance: { icon: Palette, label: "navAppearance" },
  terminal: { icon: SquareTerminal, label: "navTerminal" },
  editors: { icon: Code, label: "navEditors" },
  fileTypes: { icon: FileType, label: "navFileTypes" },
  ssh: { icon: KeyRound, label: "navSsh" },
  github: { icon: Users, label: "navGithub" },
  security: { icon: ShieldCheck, label: "navSecurity" },
  cli: { icon: Terminal, label: "navCli" },
  shortcuts: { icon: Keyboard, label: "navShortcuts" },
  about: { icon: Info, label: "navAbout" },
};
const NAV = SETTINGS_PAGES.map((id) => ({ id, ...NAV_META[id] }));

export default function SettingsDialog({ onClose }: { onClose: () => void }) {
  const t = useT(m);
  // A request while open switches page; `request` makes asking for the same page again count too.
  const section = useOverlay((s) => s.section);
  const request = useOverlay((s) => s.request);
  const [page, setPage] = useState<SettingsPage>(() => pageForSection(section));
  useEffect(() => {
    if (section) setPage(pageForSection(section));
  }, [section, request]);

  const box = useRef<HTMLDivElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const tabs = useRef<Partial<Record<SettingsPage, HTMLButtonElement | null>>>({});
  useModalBehavior(box, onClose, () => tabs.current[page]);
  useEffect(() => {
    pane.current?.scrollTo({ top: 0 });
  }, [page]);

  const onNavKey = (e: React.KeyboardEvent, i: number) => {
    if (isImeKey(e)) return;
    const j = tabKeyTarget(i, e.key, NAV.length);
    if (j === null) return;
    e.preventDefault();
    setPage(NAV[j].id);
    tabs.current[NAV[j].id]?.focus();
  };
  const current = NAV.find((n) => n.id === page) ?? NAV[0];

  return (
    <div className="dialog-backdrop set-backdrop" onMouseDown={onClose}>
      <div
        ref={box}
        className="dialog gd-modal set-dialog"
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="set-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <nav className="set-nav">
          <div className="set-nav-title" id="set-title">{t("title")}</div>
          <div className="set-nav-list" role="tablist" aria-orientation="vertical" aria-label={t("navLabel")}>
            {NAV.map((n, i) => {
              const Icon = n.icon;
              const active = n.id === page;
              return (
                <button
                  key={n.id}
                  ref={(el) => {
                    tabs.current[n.id] = el;
                  }}
                  id={`set-tab-${n.id}`}
                  role="tab"
                  aria-selected={active}
                  aria-controls="set-panel"
                  tabIndex={active ? 0 : -1}
                  className={`set-nav-item${active ? " active" : ""}`}
                  title={t(n.label)}
                  onClick={() => setPage(n.id)}
                  onKeyDown={(e) => onNavKey(e, i)}
                >
                  <Icon size={16} aria-hidden />
                  <span className="set-nav-label">{t(n.label)}</span>
                </button>
              );
            })}
          </div>
        </nav>
        <section className="set-main">
          <header className="set-main-head">
            <h2 className="set-main-title">{t(current.label)}</h2>
            <button className="icon-btn" onClick={onClose} title={t("close")} aria-label={t("close")}>
              <X size={18} />
            </button>
          </header>
          <div ref={pane} className="set-pane" id="set-panel" role="tabpanel" aria-labelledby={`set-tab-${page}`} tabIndex={0}>
            {page === "general" && <GeneralPage />}
            {page === "appearance" && <AppearancePage />}
            {page === "terminal" && <TerminalPage />}
            {page === "editors" && <EditorSettings />}
            {page === "fileTypes" && <FileTypesPage />}
            {page === "ssh" && <SshSection />}
            {page === "github" && <GhSection />}
            {page === "security" && <SecurityPage />}
            {page === "cli" && <CliPage />}
            {page === "shortcuts" && <ShortcutsPage />}
            {page === "about" && <AboutPage />}
          </div>
        </section>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- 通用
const PULL_MODES: { value: PullMode; label: MsgKey; desc: MsgKey }[] = [
  { value: "ff-only", label: "pullFf", desc: "pullFfDesc" },
  { value: "merge", label: "pullMerge", desc: "pullMergeDesc" },
  { value: "rebase", label: "pullRebase", desc: "pullRebaseDesc" },
];

function GeneralPage() {
  const t = useT(m);
  const { language, pullMode, autoFetchMinutes, logLimit, set } = useSettings(
    useShallow((s) => ({ language: s.language, pullMode: s.pullMode, autoFetchMinutes: s.autoFetchMinutes, logLimit: s.logLimit, set: s.set })),
  );
  const systemName = LOCALE_NAMES[resolveLocale("system")];
  const pull = PULL_MODES.find((p) => p.value === pullMode) ?? PULL_MODES[0];
  return (
    <>
      <Group>
        <Row label={t("language")} desc={t("languageDesc")} htmlFor="set-language">
          <select id="set-language" className="set-select" value={language} onChange={(e) => set({ language: e.target.value as LanguageSetting })}>
            <option value="system">{t("langSystem", { name: systemName })}</option>
            {LOCALES.map((l) => (
              <option key={l} value={l} lang={l}>{LOCALE_NAMES[l]}</option>
            ))}
          </select>
        </Row>
      </Group>
      <Group title={t("groupGit")}>
        <Row label={t("pullMode")} desc={t(pull.desc)} htmlFor="set-pull">
          <select id="set-pull" className="set-select" value={pullMode} onChange={(e) => set({ pullMode: e.target.value as PullMode })}>
            {PULL_MODES.map((p) => (
              <option key={p.value} value={p.value}>{t(p.label)}</option>
            ))}
          </select>
        </Row>
        <Row label={t("autoFetch")} desc={t("autoFetchDesc")} htmlFor="set-autofetch">
          <NumberField id="set-autofetch" value={autoFetchMinutes} min={0} max={1440} unit={t("unitMinutes")} onCommit={(n) => set({ autoFetchMinutes: n })} />
        </Row>
        <Row label={t("logLimit")} desc={t("logLimitDesc")} htmlFor="set-loglimit">
          <NumberField id="set-loglimit" value={logLimit} min={100} max={100000} unit={t("unitCommits")} onCommit={(n) => set({ logLimit: n })} />
        </Row>
      </Group>
      <UpdateGroup />
    </>
  );
}

/** Auto-update preference, current version, separated download & user-confirmed install. */
function UpdateGroup() {
  const t = useT(m);
  const { current, phase, update, percent, error, notice } = useUpdates();
  const autoUpdate = useSettings((s) => s.autoUpdate);
  const set = useSettings((s) => s.set);
  useEffect(() => {
    void loadAppVersion();
  }, []);

  const noticeText =
    notice?.kind === "offlineRetained" ? t("updateOfflineRetained", { version: notice.version })
    : notice?.kind === "stalePreparing" ? t("updateStalePreparing", { version: notice.version })
    : notice?.kind === "cacheInvalidRecovering" ? t("updateCacheInvalidRecovering", { version: notice.version })
    : notice?.kind === "signatureInvalid" ? t("updateSignatureInvalid", { error: notice.error })
    : notice?.kind === "gitBusy" ? (
      notice.labels.length > 0
        ? t("updateGitBusy", { ops: [...new Set(notice.labels)].join(t("listSep")) })
        : t("updateGitBusyGeneric")
    )
    : notice?.kind === "upToDate" ? t("updateLatest")
    : null;

  const status =
    phase === "checking" ? t("updateChecking")
    : phase === "downloading" ? (percent === null ? t("updateDownloading") : t("updateDownloadingPct", { percent }))
    : phase === "verifying" ? t("updateVerifying")
    : phase === "installing" ? t("updateInstalling")
    : phase === "ready" ? (error ? t("updateFailed", { error }) : (noticeText ?? t("updateReady", { version: update?.version ?? "" })))
    : phase === "available" ? (noticeText ?? t("updateAvailable", { version: update?.version ?? "" }))
    : phase === "latest" ? t("updateLatest")
    : phase === "error" ? (noticeText ?? t("updateFailed", { error: error ?? "" }))
    : (noticeText ?? t("updateDesc"));

  const working = isUpdateBusy(phase);
  return (
    <Group title={t("groupUpdates")}>
      <Row label={t("autoUpdate")} desc={t("autoUpdateDesc")} htmlFor="set-autoupdate">
        <input
          id="set-autoupdate"
          type="checkbox"
          className="set-check"
          checked={autoUpdate}
          onChange={(e) => set({ autoUpdate: e.target.checked })}
        />
      </Row>
      <Row label={current ? t("updateVersion", { version: current }) : t("updateVersionUnknown")} desc={status}>
        <div className="set-update-actions">
          {phase === "ready" || phase === "verifying" || phase === "installing" ? (
            <>
              <button className="btn btn-sm btn-primary" disabled={working} onClick={() => void installUpdate()}>
                {working ? <LoaderCircle size={15} className="spin" aria-hidden /> : <Download size={15} aria-hidden />}
                {t("updateInstall")}
              </button>
              <button className="btn btn-sm" disabled={working} onClick={() => void clearUpdateCache()}>
                <Trash2 size={14} aria-hidden />
                {t("updateClearCache")}
              </button>
            </>
          ) : phase === "available" || phase === "downloading" ? (
            <button className="btn btn-sm btn-primary" disabled={working} onClick={() => void downloadUpdate()}>
              {working ? <LoaderCircle size={15} className="spin" aria-hidden /> : <Download size={15} aria-hidden />}
              {t("updateDownload")}
            </button>
          ) : (
            <button className="btn btn-sm" disabled={working} onClick={() => void checkForUpdates({ manual: true })}>
              {working ? <LoaderCircle size={15} className="spin" aria-hidden /> : <RefreshCw size={15} aria-hidden />}
              {t("updateCheck")}
            </button>
          )}
        </div>
      </Row>
    </Group>
  );
}

// ---------------------------------------------------------------- 外观
const THEMES: { value: Theme; label: MsgKey; icon: ReactNode }[] = [
  { value: "system", label: "themeSystem", icon: <Monitor size={15} aria-hidden /> },
  { value: "light", label: "themeLight", icon: <Sun size={15} aria-hidden /> },
  { value: "dark", label: "themeDark", icon: <Moon size={15} aria-hidden /> },
];

function AppearancePage() {
  const t = useT(m);
  const { theme, zoom, sidebarCounts, set } = useSettings(
    useShallow((s) => ({ theme: s.theme, zoom: s.zoom, sidebarCounts: s.sidebarCounts, set: s.set })),
  );
  return (
    <Group>
      <Row label={t("theme")}>
        <div className="seg set-seg" role="group" aria-label={t("theme")}>
          {THEMES.map((x) => (
            <button key={x.value} className={theme === x.value ? "active" : ""} aria-pressed={theme === x.value} onClick={() => set({ theme: x.value })}>
              {x.icon}
              {t(x.label)}
            </button>
          ))}
        </div>
      </Row>
      <Row
        label={t("zoom")}
        desc={t("zoomDesc", { in: formatKeys(["mod", "="]), out: formatKeys(["mod", "-"]), reset: formatKeys(["mod", "0"]) })}
        htmlFor="set-zoom"
      >
        <span className="set-zoom">
          <input id="set-zoom" type="range" min={ZOOM_MIN} max={ZOOM_MAX} step={0.1} value={zoom} onChange={(e) => setZoom(Number(e.target.value))} />
          <span className="set-zoom-val">{Math.round(zoom * 100)}%</span>
          <button className="btn btn-sm" onClick={() => setZoom(1)} disabled={zoom === 1}>
            <RotateCcw size={14} aria-hidden />
            {t("zoomReset")}
          </button>
        </span>
      </Row>
      <Row label={t("sidebarCounts")} desc={t("sidebarCountsDesc")} htmlFor="set-sidebar-counts">
        <input
          id="set-sidebar-counts"
          type="checkbox"
          className="set-check"
          checked={sidebarCounts}
          onChange={(e) => set({ sidebarCounts: e.target.checked })}
        />
      </Row>
    </Group>
  );
}

// ---------------------------------------------------------------- 终端
function TerminalPage() {
  const t = useT(m);
  return (
    <Group>
      <Row label={t("shell")} desc={t("shellDesc")} htmlFor="set-shell">
        <ShellField id="set-shell" />
      </Row>
    </Group>
  );
}

/** Commits on blur / Enter, and when unmounted (dialog closed with Esc while typing). */
function ShellField({ id }: { id: string }) {
  const [text, setText] = useState(() => useSettings.getState().terminalShell);
  const latest = useRef(text);
  latest.current = text;
  const commit = (v: string) => {
    const next = v.trim().slice(0, 1024);
    if (next !== useSettings.getState().terminalShell) useSettings.getState().set({ terminalShell: next });
  };
  useEffect(() => () => commit(latest.current), []);
  return (
    <input
      id={id}
      className="input set-input mono"
      value={text}
      spellCheck={false}
      autoCapitalize="off"
      autoCorrect="off"
      placeholder={isMac ? "/bin/zsh" : "powershell.exe"}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => commit(text)}
      onKeyDown={(e) => e.key === "Enter" && !isImeKey(e) && commit(text)}
    />
  );
}

// ---------------------------------------------------------------- 文件类型
/** Global file type rules (edited in place) + the repositories that override them. */
function FileTypesPage() {
  const t = useT(m);
  const { global, projects, setGlobal, setProject } = useSettings(
    useShallow((s) => ({ global: s.prFilterGlobal, projects: s.prFilterProjects, setGlobal: s.setPrFilterGlobal, setProject: s.setPrFilterProject })),
  );
  const reset = async () => {
    const ok = await confirmDialog({ title: t("resetFileRules"), message: t("resetFileRulesConfirm"), okText: t("resetFileRules") });
    if (ok) setGlobal(clonePrFilterConfig(DEFAULT_PR_FILTER_CONFIG));
  };
  const roots = Object.keys(projects).sort((a, b) => basename(a).localeCompare(basename(b)));
  return (
    <>
      <Group
        title={t("groupFileRules")}
        desc={t("fileRulesDesc")}
        aside={
          <button className="btn btn-sm" onClick={() => void reset()}>
            <RotateCcw size={14} />
            {t("resetFileRules")}
          </button>
        }
      >
        <div className="set-form">
          <PrFilterRulesEditor value={global} onChange={setGlobal} />
        </div>
      </Group>
      <Group title={t("groupProjectRules")} desc={t("projectRulesDesc")}>
        {roots.length === 0 ? (
          <Empty icon={<FileType size={22} aria-hidden />} title={t("noProjectRules")} />
        ) : (
          roots.map((r) => (
            <Item key={r} icon={<FolderGit2 size={15} />} title={<span className="ellipsis">{basename(r) || r}</span>} sub={r} tip={r}>
              <button className="btn btn-sm" title={t("useGlobalRules")} aria-label={t("useGlobalRulesAria", { path: r })} onClick={() => setProject(r, null)}>
                {t("useGlobalRules")}
              </button>
            </Item>
          ))
        )}
      </Group>
    </>
  );
}

// ---------------------------------------------------------------- 安全
function SecurityPage() {
  const t = useT(m);
  const { trustedRepos, trustRepo } = useSettings(useShallow((s) => ({ trustedRepos: s.trustedRepos, trustRepo: s.trustRepo })));
  return (
    <Group title={t("groupTrusted")} desc={t("trustedDesc")}>
      {trustedRepos.length === 0 ? (
        <Empty icon={<ShieldCheck size={22} aria-hidden />} title={t("noTrusted")} hint={t("noTrustedHint")} />
      ) : (
        trustedRepos.map((r) => (
          <Item key={r} icon={<FolderGit2 size={15} />} title={<span className="ellipsis">{basename(r) || r}</span>} sub={r} tip={r}>
            <button className="icon-btn" title={t("untrust")} aria-label={t("untrustAria", { path: r })} onClick={() => trustRepo(r, false)}>
              <X size={15} />
            </button>
          </Item>
        ))
      )}
    </Group>
  );
}

// ---------------------------------------------------------------- 命令行工具
function CliPage() {
  const t = useT(m);
  return (
    <>
      <Group>
        <Row label={t("cliLabel")} desc={t("cliDesc")}>
          <button className="btn btn-sm" onClick={() => void installCli()}>
            <Terminal size={15} aria-hidden />
            {t("cliInstall")}
          </button>
        </Row>
      </Group>
      <Group title={t("groupUsage")} desc={t("usageRunning")}>
        <div className="set-usage">
          <code className="set-code">gd</code>
          <span>{t("usageCwd")}</span>
          <code className="set-code">gd ~/code/my-repo</code>
          <span>{t("usagePath")}</span>
        </div>
      </Group>
    </>
  );
}

// ---------------------------------------------------------------- 快捷键
function ShortcutList() {
  const groups = [...new Set(SHORTCUTS.map((x) => x.group))];
  return (
    <>
      {groups.map((g) => (
        <Group key={g} title={g}>
          {SHORTCUTS.filter((x) => x.group === g).map((x) => (
            <div key={x.desc + x.keys.join()} className="set-keys-row">
              <span>{x.desc}</span>
              <kbd className="set-kbd">{formatKeys(x.keys)}</kbd>
            </div>
          ))}
        </Group>
      ))}
    </>
  );
}

function ShortcutsPage() {
  const t = useT(m);
  return (
    <>
      <p className="set-intro">{t("shortcutsHint", { keys: formatKeys(["mod", "/"]) })}</p>
      <ShortcutList />
    </>
  );
}

// ---------------------------------------------------------------- 关于
/** A button that opens a catalog link (src/lib/products.ts) in the default browser. */
function LinkButton({ id, url, label }: { id: string; url: string; label: string }) {
  const t = useT(m);
  const address = displayUrl(url);
  // The accessible name starts with the visible label, so voice control finds the button by what
  // it shows; the address after it tells the "Open" buttons of the list apart.
  return (
    <button
      className="btn btn-sm"
      title={t("aboutOpenTitle", { url: address })}
      aria-label={t("aboutLinkAria", { label, url: address })}
      onClick={() => openCatalogLink(id)}
    >
      <ExternalLink size={15} aria-hidden />
      {label}
    </button>
  );
}

/** This app (version, Star / repository actions) and the author's other projects. */
function AboutPage() {
  const t = useT(m);
  const locale = useLocale((s) => s.locale);
  const version = useUpdates((s) => s.current);
  const starredSelf = useSettings((s) => s.starredSelf);
  const starring = useStarring();
  useEffect(() => {
    void loadAppVersion();
  }, []);
  const starLabel = starring ? t("aboutStarring") : starredSelf ? t("aboutStarred") : t("aboutStar");
  return (
    <>
      <Group>
        <Row label={SELF.name} desc={SELF.tagline[locale]}>
          {version && <span className="set-about-version">{t("aboutVersion", { version })}</span>}
        </Row>
        <Row label={t("aboutSupport")} desc={t("aboutSupportDesc")}>
          <span className="set-star-actions">
            <button
              className={`btn btn-sm set-star-btn${starredSelf ? " is-starred" : ""}`}
              disabled={starring}
              aria-busy={starring || undefined}
              title={starredSelf ? t("aboutOpenRepoBrowser") : undefined}
              onClick={() => void starSelf()}
            >
              {starring ? (
                <LoaderCircle size={15} className="spin" aria-hidden />
              ) : (
                <Star size={15} className="set-star-icon" aria-hidden />
              )}
              {starLabel}
            </button>
            <button
              className="btn btn-sm set-star-link"
              title={t("aboutOpenRepoBrowser")}
              aria-label={t("aboutOpenRepoBrowser")}
              onClick={() => openCatalogLink(SELF.id)}
            >
              <ExternalLink size={15} aria-hidden />
            </button>
          </span>
        </Row>
      </Group>
      <Group title={t("aboutMore")} desc={t("aboutMoreDesc")}>
        {SIBLINGS.map((p) => (
          <Row key={p.id} label={p.name} desc={p.tagline[locale]}>
            <LinkButton id={p.id} url={p.url} label={t("aboutOpen")} />
          </Row>
        ))}
        <Row label={t("aboutAllProjects")} desc={displayUrl(PROFILE_URL)}>
          <LinkButton id={PROFILE_LINK} url={PROFILE_URL} label={t("aboutOpen")} />
        </Row>
      </Group>
    </>
  );
}

function ShortcutHelp({ onClose }: { onClose: () => void }) {
  const t = useT(m);
  return (
    <Modal title={t("shortcutsTitle")} onClose={onClose} width={520}>
      <div className="set-keys-modal">
        <ShortcutList />
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- 编辑器 / IDE
const NO_EDITORS: EditorInfo[] = [];

function newCustomId(): string {
  const rnd =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : Date.now().toString(36) + Math.random().toString(36).slice(2);
  return CUSTOM_PREFIX + rnd;
}

function EditorSettings() {
  const t = useT(m);
  const installed = useEditors((s) => s.installed);
  const detecting = useEditors((s) => s.detecting);
  const error = useEditors((s) => s.error);
  const { defaultEditor, repoEditors, customEditors, set, setRepoEditor, saveCustomEditor, removeCustomEditor } = useSettings(
    useShallow((s) => ({
      defaultEditor: s.defaultEditor,
      repoEditors: s.repoEditors,
      customEditors: s.customEditors,
      set: s.set,
      setRepoEditor: s.setRepoEditor,
      saveCustomEditor: s.saveCustomEditor,
      removeCustomEditor: s.removeCustomEditor,
    })),
  );
  /** custom editor being added / edited */
  const [draft, setDraft] = useState<CustomEditor | null>(null);

  useEffect(() => {
    void detectEditors();
  }, []);

  const detected = installed ?? NO_EDITORS;
  const options = useMemo(() => editorOptions(detected, customEditors), [detected, customEditors]);
  const nameOf = (id: string) => options.find((o) => o.id === id)?.name ?? t("editorUnavailable", { name: id });
  const overrides = Object.entries(repoEditors).sort((a, b) => a[0].localeCompare(b[0]));

  const remove = async (c: CustomEditor) => {
    const ok = await confirmDialog({ title: t("deleteTitle"), message: t("deleteMsg", { name: c.name }), okText: t("remove"), danger: true });
    if (!ok) return;
    removeCustomEditor(c.id);
    if (draft?.id === c.id) setDraft(null);
  };

  return (
    <>
      <Group>
        <Row label={t("defaultEditor")} desc={t("defaultEditorDesc")} htmlFor="set-default-editor">
          <select
            id="set-default-editor"
            className="set-select set-select-wide"
            value={defaultEditor ?? ""}
            onChange={(e) => set({ defaultEditor: e.target.value || null })}
          >
            <option value="">{t("editorAuto")}</option>
            {defaultEditor && !options.some((o) => o.id === defaultEditor) && <option value={defaultEditor}>{nameOf(defaultEditor)}</option>}
            {detected.length > 0 && (
              <optgroup label={t("optDetected")}>
                {detected.map((e) => (
                  <option key={e.id} value={e.id}>{e.name}</option>
                ))}
              </optgroup>
            )}
            {customEditors.length > 0 && (
              <optgroup label={t("optCustom")}>
                {customEditors.map((e) => (
                  <option key={e.id} value={e.id}>{e.name}</option>
                ))}
              </optgroup>
            )}
          </select>
        </Row>
      </Group>

      <Group
        title={t("groupDetected")}
        aside={
          <>
            {installed !== null && !error && <span className="set-count">{t("detectedCount", { n: detected.length })}</span>}
            <button className="btn btn-sm" disabled={detecting} onClick={() => void detectEditors(true)} aria-busy={detecting}>
              <RefreshCw size={14} className={detecting ? "spin" : undefined} aria-hidden />
              {t("rescan")}
            </button>
          </>
        }
      >
        {error ? (
          <div className="set-msg error" role="alert">{t("detectFailed", { error })}</div>
        ) : installed === null ? (
          <div className="set-msg" role="status">
            <LoaderCircle size={14} className="spin" aria-hidden />
            {t("detecting")}
          </div>
        ) : detected.length === 0 ? (
          <Empty icon={<Code size={22} aria-hidden />} title={t("noneDetected")} hint={t("noneDetectedHint")} />
        ) : (
          detected.map((e) => <Item key={e.id} icon={<Code size={15} />} title={e.name} sub={e.path} tip={e.path} mono />)
        )}
      </Group>

      <Group title={t("groupOverrides")} desc={t("overridesDesc")}>
        {overrides.length === 0 ? (
          <Empty icon={<FolderGit2 size={22} aria-hidden />} title={t("noOverrides")} />
        ) : (
          overrides.map(([root, id]) => (
            <Item key={root} icon={<FolderGit2 size={15} />} title={<span className="ellipsis">{basename(root) || root}</span>} sub={root} tip={root}>
              <span className="set-item-meta ellipsis" title={nameOf(id)}>{nameOf(id)}</span>
              <button className="icon-btn" title={t("removeOverride")} aria-label={t("removeOverrideAria", { path: root })} onClick={() => setRepoEditor(root, null)}>
                <X size={15} />
              </button>
            </Item>
          ))
        )}
      </Group>

      <Group
        title={t("groupCustom")}
        desc={t("customDesc")}
        aside={
          !draft && (
            <button className="btn btn-sm" onClick={() => setDraft({ id: newCustomId(), name: "", command: "", args: [...DEFAULT_EDITOR_ARGS] })}>
              <Plus size={14} aria-hidden />
              {t("addCustom")}
            </button>
          )
        }
      >
        {customEditors.length === 0 && !draft && <Empty icon={<Pencil size={20} aria-hidden />} title={t("noCustom")} />}
        {customEditors.map((c) => (
          <Item key={c.id} icon={<Code size={15} />} title={<span className="ellipsis">{c.name}</span>} sub={[c.command, ...c.args].join(" ")} tip={[c.command, ...c.args].join(" ")} mono>
            <button className="icon-btn" title={t("edit")} aria-label={t("editAria", { name: c.name })} onClick={() => setDraft(c)}>
              <Pencil size={15} />
            </button>
            <button className="icon-btn" title={t("remove")} aria-label={t("removeAria", { name: c.name })} onClick={() => void remove(c)}>
              <Trash2 size={15} />
            </button>
          </Item>
        ))}
        {draft && (
          <CustomEditorForm
            key={draft.id}
            initial={draft}
            isNew={!customEditors.some((c) => c.id === draft.id)}
            onCancel={() => setDraft(null)}
            onSave={(e) => {
              saveCustomEditor(e);
              setDraft(null);
            }}
          />
        )}
      </Group>
    </>
  );
}

function CustomEditorForm({
  initial, isNew, onSave, onCancel,
}: {
  initial: CustomEditor; isNew: boolean; onSave: (e: CustomEditor) => void; onCancel: () => void;
}) {
  const t = useT(m);
  const [name, setName] = useState(initial.name);
  const [command, setCommand] = useState(initial.command);
  const [args, setArgs] = useState<string[]>(initial.args);
  const [problem, setProblem] = useState<string | null>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    nameInput.current?.focus();
    nameInput.current?.scrollIntoView({ block: "nearest" });
  }, []);

  const save = () => {
    const e: CustomEditor = { id: initial.id, name: name.trim(), command: command.trim(), args: args.filter((a) => a !== "") };
    const p = customEditorProblem(e);
    if (p) return setProblem(p);
    onSave(e);
  };
  const pick = async () => {
    try {
      const r = await open({
        multiple: false,
        directory: false,
        title: t("pickProgram"),
        filters: isMac ? undefined : [{ name: t("filterPrograms"), extensions: ["exe", "cmd", "bat"] }, { name: t("filterAll"), extensions: ["*"] }],
      });
      if (typeof r === "string") {
        setCommand(r);
        if (!name.trim()) setName(basename(r).replace(/\.(app|exe|cmd|bat)$/i, ""));
      }
    } catch (e) {
      toast.error(errMsg(e));
    }
  };
  // Enter saves, Esc cancels this form only (not the whole settings dialog)
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (isImeKey(e)) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    } else if (e.key === "Enter" && e.target instanceof HTMLInputElement) {
      e.preventDefault();
      save();
    }
  };

  return (
    <div className="set-form" role="group" aria-label={isNew ? t("formAdd") : t("formEdit")} onKeyDown={onKeyDown}>
      <div className="set-form-heading">{isNew ? t("formAdd") : t("formEdit")}</div>
      <label className="set-form-label" htmlFor="set-ce-name">{t("fieldName")}</label>
      <input
        id="set-ce-name"
        ref={nameInput}
        className="input set-form-input"
        value={name}
        maxLength={100}
        spellCheck={false}
        placeholder={t("namePlaceholder")}
        onChange={(e) => setName(e.target.value)}
      />
      <label className="set-form-label" htmlFor="set-ce-cmd">{t("fieldCommand")}</label>
      <div className="set-path-row">
        <input
          id="set-ce-cmd"
          className="input mono"
          value={command}
          spellCheck={false}
          placeholder={isMac ? t("commandPlaceholderMac") : "C:\\Program Files\\MyEditor\\editor.exe"}
          onChange={(e) => setCommand(e.target.value)}
        />
        <button className="btn btn-sm" onClick={() => void pick()}>
          <FolderOpen size={14} aria-hidden />
          {t("browse")}
        </button>
      </div>
      <div className="set-form-label" id="set-ce-args">{t("fieldArgs")}</div>
      <div className="set-args" role="group" aria-labelledby="set-ce-args">
        {args.map((a, i) => (
          <div key={i} className="set-path-row">
            <input
              className="input mono"
              value={a}
              spellCheck={false}
              aria-label={t("argAria", { n: i + 1 })}
              onChange={(e) => setArgs(args.map((x, k) => (k === i ? e.target.value : x)))}
            />
            <button className="icon-btn" title={t("removeArg")} aria-label={t("removeArgAria", { n: i + 1 })} onClick={() => setArgs(args.filter((_, k) => k !== i))}>
              <X size={15} />
            </button>
          </div>
        ))}
        <div className="set-arg-actions">
          <button className="btn btn-sm" onClick={() => setArgs([...args, ""])}>
            <Plus size={14} aria-hidden />
            {t("addArg")}
          </button>
          <button className="btn btn-sm" onClick={() => setArgs([...DEFAULT_EDITOR_ARGS])}>{t("resetArgs")}</button>
        </div>
        <div className="set-help">
          <div>{t("argsHelp")}</div>
          <dl className="set-ph">
            <dt><code>{"{path}"}</code></dt>
            <dd>{t("phPath")}</dd>
            <dt><code>{"{file}"}</code></dt>
            <dd>{t("phFile")}</dd>
            <dt><code>{"{line}"}</code></dt>
            <dd>{t("phLine")}</dd>
          </dl>
          <div>
            {t("argsExample")} <code>--goto</code> <code>{"{file}:{line}"}</code>
          </div>
        </div>
      </div>
      {problem && <div className="dialog-error set-form-full" role="alert">{problem}</div>}
      <div className="set-form-buttons">
        <button className="btn btn-sm" onClick={onCancel}>{t("cancel")}</button>
        <button className="btn btn-sm btn-primary" onClick={save}>{isNew ? t("add") : t("save")}</button>
      </div>
    </div>
  );
}
