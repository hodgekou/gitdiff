# Contributing to GitDiff

Bug reports, fixes and improvements are welcome. Open an issue first for anything larger than a small fix, so the approach can be agreed before you spend time on it.

## Getting started

You need:

- **Node.js 22.12 or later.** `npm test` uses `--experimental-strip-types` (22.6+), and the locked Vite needs `^20.19.0 || >=22.12.0`.
- **Rust stable** (`rustup default stable`).
- **Git 2.30 or later** on your `PATH`.
- The Tauri prerequisites for your platform: <https://v2.tauri.app/start/prerequisites/>. On macOS the Xcode Command Line Tools are enough (`xcode-select --install`); on Windows you need the Microsoft C++ Build Tools and WebView2.

```sh
npm ci                     # install the frontend dependencies
npm run tauri dev          # run the app: the frontend hot-reloads, Rust changes rebuild
npm run tauri dev -- -- ~/code/some-repo   # open a repository at launch

npm run typecheck          # TypeScript
npm test                   # frontend unit tests (src/lib/*.test.ts)
cd src-tauri
cargo fmt --all --check    # formatting
cargo clippy --all-targets -- -D warnings
cargo clippy --all-targets --features bridge -- -D warnings
cargo test                 # Rust unit and integration tests (they create throwaway repositories and need git)
```

### Packaging locally

```sh
npm run tauri build                          # installers in src-tauri/target/release/bundle/
npm run tauri build -- --bundles app         # macOS: only the .app, faster
rustup target add aarch64-apple-darwin x86_64-apple-darwin
npm run tauri build -- --target universal-apple-darwin   # macOS universal binary
codesign --verify --deep --strict --verbose=2 src-tauri/target/release/bundle/macos/GitDiff.app
```

Local and CI builds are signed ad hoc (`bundle.macOS.signingIdentity: "-"`). An app with a broken signature is reported as "damaged" on Apple silicon, so check it with `codesign` after changing anything in the bundle. Windows installers have to be built on Windows; Tauri cannot cross-build NSIS or MSI packages from macOS. CI builds both.

## Project layout

| Path | Contents |
| --- | --- |
| `src/api/git.ts` | Typed wrappers for every Rust command and the shared types. Changes to the backend API start here. |
| `src/store/` | zustand stores: `repo` (tabs, commits, status, selection, refresh), `ops` (every git operation, the operation queue, undo and redo), `settings` (persisted preferences). |
| `src/components/` | The UI: commit graph (`CommitGraph`, `graph/`), diff view (`DiffView`, `diff/`), sidebar, right panel (`panel/`), terminal, dialogs and menus (`ui.tsx`), shortcuts. |
| `src/lib/` | Pure logic with unit tests: diff parsing and patch building for hunk and line staging, graph lane layout, syntax highlighting, settings migration. |
| `src-tauri/src/git.rs` | Runs the system `git`: argv arrays only, sanitised environment, network timeouts and cancellation. |
| `src-tauri/src/commands.rs` | The Tauri commands: repository state, log, diff, stage, commit and all ref-changing actions. |
| `src-tauri/src/validate.rs` | Validation of every value that reaches a git command line. |
| `src-tauri/src/pty.rs` | Terminal sessions (pty on macOS, ConPTY on Windows). |
| `src-tauri/src/watcher.rs` | Watches the working tree and `.git`, and tells the frontend what to refresh. |
| `src-tauri/src/env.rs` | Imports the login-shell environment on macOS (PATH, proxies, SSH agent). |
| `src-tauri/src/integration_tests.rs` | Integration tests against real throwaway repositories. |
| `src-tauri/src/bin/gitdiff-bridge.rs` | Development-only HTTP bridge (cargo feature `bridge`) for driving the backend from a browser. Never shipped. |
| `bin/` | The `gd` launcher scripts, bundled into the app. |
| `src-tauri/windows/hooks.nsh` | NSIS hooks that add and remove the launcher directory on the user `PATH`. |

## Before you open a pull request

- `npm run typecheck`, `npm test`, `cargo fmt --all --check`, both `cargo clippy` runs and `cargo test` pass. CI runs all of them on macOS and Windows.
- New logic comes with tests: pure frontend logic in `src/lib/*.test.ts`, git behaviour in `src-tauri/src/integration_tests.rs`.
- Patch building for hunk and line staging is easy to get subtly wrong. Changes to `src/lib/diff.ts` need tests that apply the generated patch with real `git apply`.
- UI changes are tried in the running app (`npm run tauri dev`). Say in the pull request what you tried, and on which platform.

## What CI checks

`.github/workflows/build.yml` runs on pushes to `main`, on `v*` tags, on pull requests and on manual dispatch.

- **check** (macOS and Windows): typecheck, frontend tests, `cargo fmt --check` (macOS only), both clippy runs with warnings as errors, and `cargo test`.
- **build** (everything except tags): builds the macOS universal and Windows x64 installers, verifies the macOS signature and the bundled `gd`, and uploads the installers as workflow artifacts. Read-only permissions.
- **create-release** and **release** (only `v*` tags): checks that the tag matches the version in `package.json`, creates or reuses a **draft** GitHub Release, and uploads both platforms' installers to it. These are the only jobs with write permission.

All actions are pinned to full commit SHAs, with the version in a comment. Dependabot proposes updates.

## Releasing

The version lives only in `package.json`; `tauri.conf.json` reads it with `"version": "../package.json"`. Record the changes in [CHANGELOG.md](CHANGELOG.md), bump the version, merge, then tag:

```sh
git tag v0.2.0 && git push origin v0.2.0
```

Check the draft release and publish it by hand.

The bundle identifier is `dev.gitdiff.desktop`. The webview's local storage (tabs, settings) and the single-instance channel are keyed by it, so do not change it after a release.

### Apple signing and notarization (optional)

With these repository secrets set, the release job signs the macOS app with a Developer ID and notarizes it (see <https://v2.tauri.app/distribute/sign/macos/>). Without them the build stays ad hoc signed.

| Secret | Contents |
| --- | --- |
| `APPLE_CERTIFICATE` | The exported Developer ID Application certificate (`.p12`), base64-encoded |
| `APPLE_CERTIFICATE_PASSWORD` | The password set when exporting the `.p12` |
| `APPLE_SIGNING_IDENTITY` | The certificate name, such as `Developer ID Application: Your Name (TEAMID)` |
| `APPLE_ID` / `APPLE_PASSWORD` / `APPLE_TEAM_ID` | Apple ID, app-specific password and team ID for notarization |

## The `gd` launcher

GitDiff takes a folder as its first argument. If it is already running, `tauri-plugin-single-instance` forwards the path to the open window, which opens it in a new tab. The launcher scripts are bundled with the app: `GitDiff.app/Contents/Resources/bin/gd` on macOS, `bin\gd.cmd` (and `bin\gd` for Git Bash) in the install folder on Windows.

**macOS and Linux.** Settings → **安装 gd 命令行** symlinks the bundled `gd` into `/usr/local/bin` when it is writable, otherwise into `~/.local/bin`, and says if that folder is not on your `PATH`. It only replaces an existing `gd` that is a symlink to a GitDiff launcher or a broken symlink. Move GitDiff.app into Applications first. From a checkout you can also use the script:

```sh
scripts/install-cli.sh            # link the gd inside the installed GitDiff.app
scripts/install-cli.sh --user     # only into ~/.local/bin
scripts/install-cli.sh --name gdf # use another command name
scripts/install-cli.sh --repo     # link the repository's bin/gd (for development)
scripts/install-cli.sh --uninstall
```

`gd` finds the app it lives in by resolving its own path; otherwise it tries `/Applications/GitDiff.app`, `~/Applications/GitDiff.app` and finally `open -b dev.gitdiff.desktop`. Set `GITDIFF_APP` (macOS) or `GITDIFF_BIN` (Linux) to override.

**Windows.** The NSIS installer adds `<install folder>\bin` to the user `PATH` and removes it on uninstall. Open a new terminal afterwards. The `.msi` does not change `PATH`; use the in-app action or add it by hand. `gd.cmd` prefers the `gitdiff.exe` in its own install folder; set `GITDIFF_EXE` to override. cmd.exe cannot use a UNC path such as `\\wsl.localhost\...` as its current folder, so pass the path explicitly there: `gd \\wsl.localhost\Ubuntu\home\me\repo`.

## Conventions

- **Never through a shell.** Git runs from `git.rs` with argv arrays; every user-supplied value goes through `validate.rs` first, paths after `--` with literal pathspecs. Do not add `sh -c` or string-built command lines.
- **Untrusted repositories.** Assume a repository's own config, attributes and hooks may be hostile. Read-only commands that run automatically must not start programs from repository config (`--no-textconv`, `--no-ext-diff`, `core.fsmonitor=false`); see the trust check in `commands.rs`.
- **Undo must be safe.** An undo entry records what it expects (HEAD, branch, ref values) and the backend refuses when the repository has moved on.
- **Formatting**: `cargo fmt` for Rust, the existing style for TypeScript (two spaces). `.editorconfig` sets the basics.
- **Comments say why**, not what.
- **Commit messages** follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `chore:` …).
- **New dependencies**: prefer none. Raise an issue first, and only use well-known packages from the official npm and crates.io registries.
- **Interface text** is Simplified Chinese.
