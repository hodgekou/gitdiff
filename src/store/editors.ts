// "Open in editor / IDE": detected editors, per-repo recommendations and the open action.
// Opening an editor is not a git op: it never goes through the per-repo op queue in ops.ts (it must work
// while a fetch / push is running) and never touches `busy`.
import { create } from "zustand";
import { useEffect, useMemo } from "react";
import { editors, type EditorInfo, type OpenTarget } from "../api/editors";
import { errMsg } from "../api/git";
import { chooseEditor, editorOptions, type EditorChoice, type EditorOption } from "../lib/editorChoice";
import { useSettings, settings } from "./settings";
import { toast } from "../components/ui";
import { m } from "../i18n/locales/ops";

interface EditorStore {
  /** null until the first detection finished */
  installed: EditorInfo[] | null;
  detecting: boolean;
  /** last detection error (backend unavailable…) */
  error: string | null;
  /** repo root -> recommended catalog ids (best first) */
  recommended: Record<string, string[]>;
}

export const useEditors = create<EditorStore>(() => ({
  installed: null,
  detecting: false,
  error: null,
  recommended: {},
}));

let detection: Promise<void> | null = null;
/** Detect installed editors once (cached); `refresh` rescans (Settings "重新检测", menu "刷新列表"). */
export function detectEditors(refresh = false): Promise<void> {
  if (detection && !refresh) return detection;
  useEditors.setState({ detecting: true });
  const p = editors
    .list(refresh)
    .then((installed) => useEditors.setState({ installed, error: null }))
    .catch((e) => {
      // keep a previous list on a failed rescan; the menu / Settings show the error
      useEditors.setState((s) => ({ installed: s.installed ?? [], error: errMsg(e) }));
    })
    .finally(() => {
      if (detection === p) useEditors.setState({ detecting: false });
    });
  detection = p;
  return p;
}

const recommending = new Map<string, Promise<void>>();
/** Recommendations of one repo (project markers), fetched once per repo per session. */
export function loadRecommendations(root: string): Promise<void> {
  let p = recommending.get(root);
  if (!p) {
    p = editors
      .recommend(root)
      .then((ids) => useEditors.setState((s) => ({ recommended: { ...s.recommended, [root]: ids } })))
      .catch(() => useEditors.setState((s) => ({ recommended: { ...s.recommended, [root]: [] } })));
    recommending.set(root, p);
  }
  return p;
}

const NO_IDS: string[] = [];
const NO_EDITORS: EditorInfo[] = [];

/** The editor this repo opens with right now (non-reactive; for menus built on demand). */
export function chosenEditor(root: string): EditorChoice | null {
  const s = settings();
  const e = useEditors.getState();
  return chooseEditor({
    installed: e.installed ?? NO_EDITORS,
    custom: s.customEditors,
    repoEditor: s.repoEditors[root],
    recommended: e.recommended[root] ?? NO_IDS,
    defaultEditor: s.defaultEditor,
  });
}

/** All editors offered in menus: detected (catalog order) + custom. */
export function allEditorOptions(): EditorOption[] {
  return editorOptions(useEditors.getState().installed ?? NO_EDITORS, settings().customEditors);
}

/** Reactive version of chosenEditor (each input is a narrow selector). Triggers detection lazily. */
export function useChosenEditor(root: string): { choice: EditorChoice | null; ready: boolean } {
  const installed = useEditors((s) => s.installed);
  const recommended = useEditors((s) => s.recommended[root] ?? NO_IDS);
  const custom = useSettings((s) => s.customEditors);
  const repoEditor = useSettings((s) => s.repoEditors[root] ?? null);
  const defaultEditor = useSettings((s) => s.defaultEditor);
  useEffect(() => {
    void detectEditors();
    void loadRecommendations(root);
  }, [root]);
  const choice = useMemo(
    () => chooseEditor({ installed: installed ?? NO_EDITORS, custom, repoEditor, recommended, defaultEditor }),
    [installed, custom, repoEditor, recommended, defaultEditor],
  );
  return { choice, ready: installed !== null };
}

export interface OpenOpts extends OpenTarget {
  /** use this editor instead of the chosen one, and remember it for the repo */
  editorId?: string;
}

/**
 * Open the repo (or a repo-relative file, optionally at a 1-based line) in an editor.
 * Errors are toasted; resolves to whether the editor was launched.
 */
export async function openInEditor(root: string, opts: OpenOpts = {}): Promise<boolean> {
  await detectEditors();
  let editor: EditorOption | undefined;
  if (opts.editorId) {
    editor = allEditorOptions().find((o) => o.id === opts.editorId);
    if (!editor) {
      toast.error(m.t("editorUnavailable"));
      return false;
    }
  } else {
    await loadRecommendations(root);
    editor = chosenEditor(root)?.editor;
    if (!editor) {
      toast.error(m.t("noEditor"));
      return false;
    }
  }
  const target: OpenTarget = {};
  if (opts.path) {
    target.path = opts.path;
    if (opts.line && Number.isInteger(opts.line) && opts.line > 0 && editor.supportsLine) target.line = opts.line;
  }
  try {
    if (editor.custom) await editors.openCustom(root, editor.custom, target);
    else await editors.open(root, editor.id, target);
  } catch (e) {
    toast.error(m.t("openInEditorFailed", { editor: editor.name, error: errMsg(e) }));
    return false;
  }
  // remember an explicit pick only once it worked
  if (opts.editorId) settings().setRepoEditor(root, editor.id);
  return true;
}
