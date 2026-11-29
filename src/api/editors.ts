// "Open in editor / IDE": typed wrappers around src-tauri/src/editors.rs.
//
// Contract (shared by the backend and frontend agents — change only together):
//  - The backend detects installed editors from a built-in catalog (VS Code family, Zed, Sublime,
//    JetBrains IDEs, Android Studio, Xcode on macOS, …) and launches them WITHOUT a shell (argv only).
//  - Custom editors live in frontend settings and are passed in full on every call; the backend
//    validates them (absolute path to an existing executable / .app) before launching.
//  - Paths are always resolved inside the repo (no traversal, no symlink escape) by the backend.
import { invoke } from "@tauri-apps/api/core";

export type EditorKind = "vscode" | "jetbrains" | "zed" | "sublime" | "xcode" | "other";

export interface EditorInfo {
  /** stable catalog id, e.g. "vscode", "cursor", "goland", "idea", "pycharm", "zed" */
  id: string;
  /** display name, e.g. "Visual Studio Code", "GoLand" */
  name: string;
  kind: EditorKind;
  /** where it was found (.app bundle on macOS, .exe / launcher script on Windows) */
  path: string;
  /** can open a file at a given line */
  supportsLine: boolean;
}

/** A user-defined editor (Settings). `args` are templates: {path} = repo root, {file} = absolute
 *  file path (falls back to {path} when opening the repo), {line} = 1-based line (omitted arg if
 *  no line: an arg containing {line} is dropped entirely when there is no line). */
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
  /** Catalog ids recommended for this repo by project markers only, best first (empty when no marker matches)
   *  (go.mod → goland, Cargo.toml → rustrover, pyproject.toml/requirements.txt → pycharm,
   *  pom.xml/build.gradle(.kts) → idea, package.json → webstorm, *.xcodeproj → xcode, …).
   *  May contain ids that aren't installed; the frontend intersects with `list()`. */
  recommend: (repo: string) => invoke<string[]>("editors_recommend", { repo }),
  /** Open the repo (or a file in it, optionally at a line) in a detected editor. */
  open: (repo: string, editor: string, target: OpenTarget = {}) =>
    invoke<void>("editors_open", { repo, editor, path: target.path ?? null, line: target.line ?? null }),
  /** Same with a user-defined editor. */
  openCustom: (repo: string, custom: CustomEditor, target: OpenTarget = {}) =>
    invoke<void>("editors_open_custom", { repo, custom, path: target.path ?? null, line: target.line ?? null }),
};
