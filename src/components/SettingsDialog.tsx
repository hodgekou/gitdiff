// Settings modal + keyboard-shortcut help modal. Mounted once (by TabBar) via <Overlays />.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { FolderOpen, Monitor, Moon, Pencil, Plus, RefreshCw, Sun, Terminal, Trash2, X } from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { useShallow } from "zustand/react/shallow";
import { useSettings, type PullMode, type Theme } from "../store/settings";
import { isImeKey } from "../lib/keys";
import { SHORTCUTS, ZOOM_MAX, ZOOM_MIN, formatKeys, isMac, setZoom, useOverlay } from "./shortcuts";
import { confirmDialog, toast, trapTab } from "./ui";
import { installCli } from "../store/ops";
import { detectEditors, useEditors } from "../store/editors";
import { editorOptions } from "../lib/editorChoice";
import { CUSTOM_PREFIX, DEFAULT_EDITOR_ARGS, customEditorProblem } from "../lib/settingsSchema";
import { basename } from "../lib/format";
import { errMsg } from "../api/git";
import type { CustomEditor, EditorInfo } from "../api/editors";
import AccountsSection from "./AccountsSection";
import "../styles/toolbar.css";

export function Overlays() {
  const overlay = useOverlay((s) => s.overlay);
  const close = () => useOverlay.getState().set(null);
  if (overlay === "settings") return <SettingsDialog onClose={close} />;
  if (overlay === "shortcuts") return <ShortcutHelp onClose={close} />;
  return null;
}

export function Modal({ title, onClose, children, width = 520 }: { title: string; onClose: () => void; children: ReactNode; width?: number }) {
  const box = useRef<HTMLDivElement>(null);
  // Take focus away from the graph / terminal behind the backdrop; give it back on close.
  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    box.current?.focus({ preventScroll: true });
    return () => {
      if (prev?.isConnected) prev.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isImeKey(e)) return;
      // a prompt / confirm dialog opened on top owns the keyboard
      if (document.querySelector(".dialog-backdrop .dialog:not(.gd-modal)")) return;
      if (e.key === "Tab") trapTab(e, box.current);
      else if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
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
          <button className="icon-btn" onClick={onClose} title="关闭">
            <X size={16} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

/** Number input that only commits valid, in-range integers. */
function NumberField({ value, min, max, onCommit, suffix }: { value: number; min: number; max: number; onCommit: (n: number) => void; suffix?: string }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Number(text.trim());
    if (Number.isInteger(n) && n >= min && n <= max) onCommit(n);
    else setText(String(value));
  };
  return (
    <span className="gd-num">
      <input
        className="input"
        inputMode="numeric"
        value={text}
        onChange={(e) => setText(e.target.value.replace(/[^\d]/g, "").slice(0, 7))}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && !isImeKey(e) && commit()}
      />
      {suffix && <span className="muted">{suffix}</span>}
    </span>
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="gd-set-row">
      <div className="gd-set-label">
        <div>{label}</div>
        {hint && <div className="faint small">{hint}</div>}
      </div>
      <div className="gd-set-ctl">{children}</div>
    </div>
  );
}

const THEMES: { value: Theme; label: string; icon: ReactNode }[] = [
  { value: "system", label: "跟随系统", icon: <Monitor size={13} /> },
  { value: "light", label: "浅色", icon: <Sun size={13} /> },
  { value: "dark", label: "深色", icon: <Moon size={13} /> },
];
const PULL_MODES: { value: PullMode; label: string }[] = [
  { value: "ff-only", label: "Fast-forward only（不能快进时不合并）" },
  { value: "merge", label: "Merge" },
  { value: "rebase", label: "Rebase" },
];

export default function SettingsDialog({ onClose }: { onClose: () => void }) {
  const s = useSettings();
  const [shell, setShell] = useState(s.terminalShell);
  const commitShell = () => {
    const v = shell.trim().slice(0, 1024);
    if (v !== s.terminalShell) s.set({ terminalShell: v });
  };
  return (
    <Modal title="设置" width={600} onClose={() => { commitShell(); onClose(); }}>
      <div className="gd-settings">
        <Row label="主题">
          <div className="seg">
            {THEMES.map((t) => (
              <button key={t.value} className={s.theme === t.value ? "active" : ""} onClick={() => s.set({ theme: t.value })}>
                {t.icon}
                {t.label}
              </button>
            ))}
          </div>
        </Row>
        <Row label="默认 Pull 方式" hint="工具栏 Pull 按钮与 Pull 快捷键使用">
          <select className="gd-select" value={s.pullMode} onChange={(e) => s.set({ pullMode: e.target.value as PullMode })}>
            {PULL_MODES.map((m) => (
              <option key={m.value} value={m.value}>{m.label}</option>
            ))}
          </select>
        </Row>
        <Row label="自动 Fetch 间隔" hint="0 = 关闭">
          <NumberField value={s.autoFetchMinutes} min={0} max={1440} suffix="分钟" onCommit={(n) => s.set({ autoFetchMinutes: n })} />
        </Row>
        <Row label="终端 Shell" hint="留空使用系统默认 shell，新开终端生效">
          <input
            className="input"
            value={shell}
            spellCheck={false}
            placeholder={isMac ? "/bin/zsh" : "powershell.exe"}
            onChange={(e) => setShell(e.target.value)}
            onBlur={commitShell}
            onKeyDown={(e) => e.key === "Enter" && !isImeKey(e) && commitShell()}
          />
        </Row>
        <Row label="每页加载提交数" hint="提交图每次加载的提交数量">
          <NumberField value={s.logLimit} min={100} max={100000} onCommit={(n) => s.set({ logLimit: n })} />
        </Row>
        <Row label="界面缩放" hint={`${formatKeys(["mod", "="])} / ${formatKeys(["mod", "-"])} / ${formatKeys(["mod", "0"])}`}>
          <span className="gd-zoom">
            <input
              type="range"
              min={ZOOM_MIN}
              max={ZOOM_MAX}
              step={0.1}
              value={s.zoom}
              onChange={(e) => setZoom(Number(e.target.value))}
            />
            <span className="gd-zoom-val">{Math.round(s.zoom * 100)}%</span>
            <button className="btn btn-sm" onClick={() => setZoom(1)} disabled={s.zoom === 1}>重置</button>
          </span>
        </Row>
        <Row label="命令行工具" hint="安装后可在任意仓库目录运行 gd . 打开">
          <button className="btn btn-sm" onClick={() => void installCli()}>
            <Terminal size={13} />
            安装 gd 命令行
          </button>
        </Row>
        <Row label="受信任的仓库" hint="这些仓库自身的配置会让 git 运行外部程序（hook、fsmonitor 等），你已允许打开">
          {s.trustedRepos.length === 0 ? (
            <span className="faint small">无</span>
          ) : (
            <div className="gd-trusted">
              {s.trustedRepos.map((r) => (
                <div key={r} className="gd-trusted-item" title={r}>
                  <span className="ellipsis">{r}</span>
                  <button className="icon-btn" title="取消信任（下次打开时会再次询问）" aria-label={`取消信任 ${r}`} onClick={() => s.trustRepo(r, false)}>
                    <X size={13} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </Row>
        <EditorSettings />
        <AccountsSection />
      </div>
      <div className="dialog-buttons">
        <button className="btn btn-primary" onClick={() => { commitShell(); onClose(); }}>完成</button>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- editor / IDE
const NO_EDITORS: EditorInfo[] = [];

function newCustomId(): string {
  const rnd =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : Date.now().toString(36) + Math.random().toString(36).slice(2);
  return CUSTOM_PREFIX + rnd;
}

function EditorSettings() {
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
  const head = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void detectEditors();
    // opened from the toolbar's editor menu: show this section
    if (useOverlay.getState().section === "editors") head.current?.scrollIntoView({ block: "start" });
  }, []);

  const detected = installed ?? NO_EDITORS;
  const options = useMemo(() => editorOptions(detected, customEditors), [detected, customEditors]);
  const nameOf = (id: string) => options.find((o) => o.id === id)?.name ?? `${id}（不可用）`;
  const overrides = Object.entries(repoEditors).sort((a, b) => a[0].localeCompare(b[0]));

  const remove = async (c: CustomEditor) => {
    const ok = await confirmDialog({ title: "删除自定义编辑器", message: `删除「${c.name}」？用到它的仓库会恢复自动选择。`, okText: "删除", danger: true });
    if (!ok) return;
    removeCustomEditor(c.id);
    if (draft?.id === c.id) setDraft(null);
  };

  return (
    <>
      <div className="gd-set-section" ref={head}>编辑器 / IDE</div>
      <Row label="默认编辑器" hint="仓库没有记住的编辑器，且没有匹配项目类型的已安装 IDE 时使用">
        <select
          className="gd-select gd-grow"
          value={defaultEditor ?? ""}
          onChange={(e) => set({ defaultEditor: e.target.value || null })}
          aria-label="默认编辑器"
        >
          <option value="">自动（第一个检测到的）</option>
          {defaultEditor && !options.some((o) => o.id === defaultEditor) && <option value={defaultEditor}>{nameOf(defaultEditor)}</option>}
          {detected.length > 0 && (
            <optgroup label="检测到的">
              {detected.map((e) => (
                <option key={e.id} value={e.id}>{e.name}</option>
              ))}
            </optgroup>
          )}
          {customEditors.length > 0 && (
            <optgroup label="自定义">
              {customEditors.map((e) => (
                <option key={e.id} value={e.id}>{e.name}</option>
              ))}
            </optgroup>
          )}
        </select>
      </Row>
      <Row label="检测到的编辑器" hint={installed === null ? "检测中…" : `${detected.length} 个`}>
        <div className="gd-editor-detected">
          <span className={error ? "gd-editor-error small" : "muted small"} title={error ?? detected.map((e) => e.path).join("\n")}>
            {error ? `检测失败：${error}` : detected.length ? detected.map((e) => e.name).join("、") : installed === null ? "…" : "没有检测到，可添加自定义编辑器"}
          </span>
          <button className="btn btn-sm" disabled={detecting} onClick={() => void detectEditors(true)}>
            <RefreshCw size={13} className={detecting ? "spin" : undefined} />
            重新检测
          </button>
        </div>
      </Row>
      <Row label="仓库专用编辑器" hint="在工具栏 ▾ 里选过的编辑器会记在这里；移除后恢复自动选择">
        {overrides.length === 0 ? (
          <span className="faint small">无</span>
        ) : (
          <div className="gd-trusted">
            {overrides.map(([root, id]) => (
              <div key={root} className="gd-trusted-item" title={root}>
                <span className="ellipsis">
                  {basename(root)} <span className="faint">→ {nameOf(id)}</span>
                </span>
                <button className="icon-btn" title="移除（恢复自动选择）" aria-label={`移除 ${root} 的编辑器设置`} onClick={() => setRepoEditor(root, null)}>
                  <X size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
      </Row>
      <Row label="自定义编辑器" hint="没被自动检测到的编辑器，或想用自己的启动参数">
        <div className="gd-editor-custom">
          {customEditors.map((c) => (
            <div key={c.id} className="gd-trusted-item" title={[c.command, ...c.args].join(" ")}>
              <span className="ellipsis">
                {c.name} <span className="faint">{c.command}</span>
              </span>
              <button className="icon-btn" title="编辑" aria-label={`编辑 ${c.name}`} onClick={() => setDraft(c)}>
                <Pencil size={13} />
              </button>
              <button className="icon-btn" title="删除" aria-label={`删除 ${c.name}`} onClick={() => void remove(c)}>
                <Trash2 size={13} />
              </button>
            </div>
          ))}
          {!draft && (
            <button className="btn btn-sm gd-editor-add" onClick={() => setDraft({ id: newCustomId(), name: "", command: "", args: [...DEFAULT_EDITOR_ARGS] })}>
              <Plus size={13} />
              添加自定义编辑器…
            </button>
          )}
        </div>
      </Row>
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
    </>
  );
}

function CustomEditorForm({
  initial, isNew, onSave, onCancel,
}: {
  initial: CustomEditor; isNew: boolean; onSave: (e: CustomEditor) => void; onCancel: () => void;
}) {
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
        title: "选择编辑器程序",
        filters: isMac ? undefined : [{ name: "程序", extensions: ["exe", "cmd", "bat"] }, { name: "所有文件", extensions: ["*"] }],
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
    <div className="gd-editor-form" role="group" aria-label={isNew ? "添加自定义编辑器" : "编辑自定义编辑器"} onKeyDown={onKeyDown}>
      <label className="gd-editor-field">
        <span>名称</span>
        <input ref={nameInput} className="input" value={name} maxLength={100} spellCheck={false} placeholder="例如 Neovim" onChange={(e) => setName(e.target.value)} />
      </label>
      <div className="gd-editor-field">
        <span id="gd-editor-cmd">命令</span>
        <div className="gd-path-row">
          <input
            className="input"
            aria-labelledby="gd-editor-cmd"
            value={command}
            spellCheck={false}
            placeholder={isMac ? "/Applications/MyEditor.app 或 /usr/local/bin/myeditor" : "C:\\Program Files\\MyEditor\\editor.exe"}
            onChange={(e) => setCommand(e.target.value)}
          />
          <button className="btn btn-sm" onClick={() => void pick()}>
            <FolderOpen size={13} />
            选择…
          </button>
        </div>
      </div>
      <div className="gd-editor-field">
        <span>参数</span>
        <div className="gd-editor-args">
          {args.map((a, i) => (
            <div key={i} className="gd-path-row">
              <input
                className="input"
                value={a}
                spellCheck={false}
                aria-label={`参数 ${i + 1}`}
                onChange={(e) => setArgs(args.map((x, k) => (k === i ? e.target.value : x)))}
              />
              <button className="icon-btn" title="删除参数" aria-label={`删除参数 ${i + 1}`} onClick={() => setArgs(args.filter((_, k) => k !== i))}>
                <X size={13} />
              </button>
            </div>
          ))}
          <div className="gd-editor-arg-actions">
            <button className="btn btn-sm" onClick={() => setArgs([...args, ""])}>
              <Plus size={13} />
              添加参数
            </button>
            <button className="btn btn-sm" onClick={() => setArgs([...DEFAULT_EDITOR_ARGS])}>恢复默认</button>
          </div>
          <div className="faint small">
            每项是一个独立参数（不经过 shell）。占位符：<code>{"{path}"}</code> 仓库目录，<code>{"{file}"}</code> 文件的绝对路径（打开仓库时同
            <code>{"{path}"}</code>），<code>{"{line}"}</code> 行号（没有行号时，含 <code>{"{line}"}</code> 的参数整项省略）。例如
            <code>--goto</code> <code>{"{file}:{line}"}</code>
          </div>
        </div>
      </div>
      {problem && <div className="dialog-error">{problem}</div>}
      <div className="gd-editor-form-buttons">
        <button className="btn btn-sm" onClick={onCancel}>取消</button>
        <button className="btn btn-sm btn-primary" onClick={save}>{isNew ? "添加" : "保存"}</button>
      </div>
    </div>
  );
}

function ShortcutHelp({ onClose }: { onClose: () => void }) {
  const groups = [...new Set(SHORTCUTS.map((x) => x.group))];
  return (
    <Modal title="键盘快捷键" onClose={onClose} width={480}>
      <div className="gd-keys">
        {groups.map((g) => (
          <div key={g} className="gd-keys-group">
            <div className="gd-keys-title">{g}</div>
            {SHORTCUTS.filter((x) => x.group === g).map((x) => (
              <div key={x.desc} className="gd-keys-row">
                <span>{x.desc}</span>
                <kbd>{formatKeys(x.keys)}</kbd>
              </div>
            ))}
          </div>
        ))}
      </div>
    </Modal>
  );
}
