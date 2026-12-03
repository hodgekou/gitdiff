// "Open in editor / IDE": typed wrappers around src-tauri/src/editors.rs.
//
// Contract (shared with the backend — change only together):
//  - Installed editors come from a built-in backend catalog and are launched WITHOUT a shell (argv only).
//  - Custom editors live in frontend settings and are passed in full on every call; the backend validates
//    them (absolute path to an existing executable / .app) before launching.
//  - The backend resolves paths inside the repo (no traversal, no symlink escape).
import { invoke } from "@tauri-apps/api/core";

export type EditorKind = "vscode" | "jetbrains" | "zed" | "sublime" | "xcode" | "other";

export interface EditorInfo {
  /** stable catalog id, e.g. "vscode", "cursor", "goland", "idea", "pycharm", "zed" */
  id: string;
  name: string;
  kind: EditorKind;
  /** where it was found (.app bundle on macOS, .exe / launcher script on Windows) */
  path: string;
  /** can open a file at a given line */
  supportsLine: boolean;
}

/** A user-defined editor (Settings). `args` are templates: {path} = repo root, {file} = absolute
 *  file path (falls back to {path} when opening the repo), {line} = 1-based line (an arg containing
 *  {line} is dropped entirely when there is no line). */
export interface CustomEditor {
  id: string; // "custom:<uuid>"
  name: string;
  /** absolute path to the executable (or a macOS .app bundle) */
  command: string;
  args: string[];
}

export interface OpenTarget {
  /** repo-relative file path; omitted = open the repository folder */
  path?: string;
  /** 1-based line, only used when `path` is set and the editor supports it */
  line?: number;
}

export const editors = {
  /** Installed editors from the catalog, in catalog order. Cached by the backend; `refresh` rescans. */
  list: (refresh = false) => invoke<EditorInfo[]>("editors_list", { refresh }),
  /** Catalog ids recommended by project markers (go.mod → goland, Cargo.toml → rustrover, …), best first.
   *  May contain ids that aren't installed; the frontend intersects with `list()`. */
  recommend: (repo: string) => invoke<string[]>("editors_recommend", { repo }),
  open: (repo: string, editor: string, target: OpenTarget = {}) =>
    invoke<void>("editors_open", { repo, editor, path: target.path ?? null, line: target.line ?? null }),
  openCustom: (repo: string, custom: CustomEditor, target: OpenTarget = {}) =>
    invoke<void>("editors_open_custom", { repo, custom, path: target.path ?? null, line: target.line ?? null }),
};
