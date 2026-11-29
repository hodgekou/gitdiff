// Which editor "open in editor / IDE" uses for a repo (pure: no React / Tauri, unit-tested).
// Order: (a) the editor last used for this repo, (b) the first recommended editor (project markers) that is
// installed, (c) the global default, (d) the first installed editor (then the first custom one).
// An id that is no longer available (uninstalled editor, deleted custom editor) is skipped, never chosen.
import type { CustomEditor, EditorInfo } from "../api/editors";

export interface EditorOption {
  id: string;
  name: string;
  /** can jump to a line (catalog: reported by the backend; custom: some arg uses {line}) */
  supportsLine: boolean;
  custom: CustomEditor | null;
}

export type ChoiceSource = "repo" | "recommended" | "default" | "first";

export interface EditorChoice {
  editor: EditorOption;
  source: ChoiceSource;
}

export interface ChoiceInput {
  installed: readonly Pick<EditorInfo, "id" | "name" | "supportsLine">[];
  custom: readonly CustomEditor[];
  /** editor id remembered for this repo */
  repoEditor?: string | null;
  /** catalog ids recommended for this repo, best first (may contain ids that aren't installed) */
  recommended?: readonly string[];
  defaultEditor?: string | null;
}

/** Detected editors (catalog order) followed by the custom ones. */
export function editorOptions(
  installed: ChoiceInput["installed"],
  custom: ChoiceInput["custom"],
): EditorOption[] {
  const out: EditorOption[] = installed.map((e) => ({ id: e.id, name: e.name, supportsLine: e.supportsLine, custom: null }));
  for (const c of custom) {
    if (out.some((o) => o.id === c.id)) continue;
    out.push({ id: c.id, name: c.name, supportsLine: c.args.some((a) => a.includes("{line}")), custom: c });
  }
  return out;
}

export function chooseEditor(input: ChoiceInput): EditorChoice | null {
  const options = editorOptions(input.installed, input.custom);
  const byId = (id: string | null | undefined) => (id ? options.find((o) => o.id === id) : undefined);

  const repo = byId(input.repoEditor);
  if (repo) return { editor: repo, source: "repo" };
  for (const id of input.recommended ?? []) {
    // recommendations name catalog editors only
    const hit = options.find((o) => o.id === id && !o.custom);
    if (hit) return { editor: hit, source: "recommended" };
  }
  const def = byId(input.defaultEditor);
  if (def) return { editor: def, source: "default" };
  return options[0] ? { editor: options[0], source: "first" } : null;
}

/** Compact label for the toolbar ("Visual Studio Code" → "VS Code"); falls back to the full name. */
export function shortEditorName(o: Pick<EditorOption, "id" | "name">): string {
  return SHORT_NAMES[o.id] ?? o.name;
}
const SHORT_NAMES: Record<string, string> = {
  vscode: "VS Code",
  "vscode-insiders": "VS Code Insiders",
  "idea-ce": "IDEA CE",
  idea: "IntelliJ IDEA",
  "pycharm-ce": "PyCharm CE",
  "visual-studio": "Visual Studio",
};
