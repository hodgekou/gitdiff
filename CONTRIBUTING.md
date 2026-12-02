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
npm test                   # frontend unit tests (src/lib/*.test.ts, src/i18n/*.test.ts)
cd src-tauri
cargo fmt --all --check    # formatting
cargo clippy --all-targets -- -D warnings
cargo clippy --all-targets --features bridge -- -D warnings
cargo test                 # Rust unit and integration tests (they create throwaway repositories and need git)
```

### Checks before you commit and push

`.pre-commit-config.yaml` runs most of CI's checks locally, so a mistake is caught before it reaches a pull request. The hooks need bash; on Windows, commit and push from Git Bash.

```sh
brew install pre-commit shellcheck actionlint
pre-commit install         # installs the pre-commit and pre-push hooks
```

- **Before a commit**, when the commit touches what they cover: `cargo fmt --check` (Rust files), `npm run typecheck` (TypeScript and JSON under `src/`, `tsconfig.json`, the package files), ShellCheck on `scripts/*.sh` and `bin/gd`, and actionlint on the workflows. Housekeeping that CI does not check also runs: trailing whitespace and missing final newlines (fixed in place; `git add` the fix and commit again), JSON/TOML/YAML syntax, merge conflict markers, large files and private keys.
- **Before a push**: `npm test` and `npm run build` when the pushed commits change the frontend, and both `cargo clippy` runs and `cargo test` when they change `src-tauri/`, `package.json`, or the two JSON files the Rust code embeds (`src/lib/products.json`, `src/i18n/locales/menu.json`). Clippy needs the frontend build in `dist/`, so the hook runs `npm run build` first if it is missing.

The `install.ps1` parse check runs only in CI. A commit that only deletes files triggers none of the path-based checks. `pre-commit run --all-files` runs the commit checks by hand, and adding `--hook-stage pre-push` runs the push checks. `--no-verify` skips them for one commit or push; CI still runs everything.

### Packaging locally

```sh
npm run tauri build                          # installers in src-tauri/target/release/bundle/
npm run tauri build -- --bundles app         # macOS: only the .app, faster
npm run tauri build -- --target aarch64-apple-darwin     # macOS, as CI builds it
codesign --verify --deep --strict --verbose=2 src-tauri/target/release/bundle/macos/GitDiff.app
```

Local and CI builds are signed ad hoc (`bundle.macOS.signingIdentity: "-"`). An app with a broken signature is reported as "damaged" on Apple silicon, so check it with `codesign` after changing anything in the bundle. Windows installers have to be built on Windows; Tauri cannot cross-build NSIS or MSI packages from macOS. CI builds both for a release tag, and on manual dispatch.

## Project layout

| Path | Contents |
| --- | --- |
| `src/api/git.ts` | Typed wrappers for every Rust command and the shared types. Changes to the backend API start here. |
| `src/store/` | zustand stores: `repo` (tabs, commits, status, selection, refresh), `ops` (every git operation, the operation queue, undo and redo), `settings` (persisted preferences). |
| `src/components/` | The UI: commit graph (`CommitGraph`, `graph/`), diff view (`DiffView`, `diff/`), sidebar, right panel (`panel/`), terminal, dialogs and menus (`ui.tsx`), shortcuts. |
| `src/lib/` | Pure logic with unit tests: diff parsing and patch building for hunk and line staging, graph lane layout, syntax highlighting, settings migration. |
| `src/lib/products.json` | The catalog of the author's projects (names, repository links, taglines), the one source for Settings → About, the macOS app menu (`src-tauri/src/menu.rs`) and the in-app menu on Windows (`src/components/appMenu.tsx`). `src-tauri/src/links.rs` embeds it and opens the links. The menu labels are `src/i18n/locales/menu.json`, shared the same way. |
| `src/i18n/` | The locale store and one message table per module in `locales/`, each with Simplified Chinese and English. |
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
| `scripts/` | The one-line installers (`install.sh`, `install.ps1`), `install-cli.sh` for the `gd` link, and `release-notes.sh`, which the release workflow uses. |

## Before you open a pull request

- `npm run typecheck`, `npm test`, `cargo fmt --all --check`, both `cargo clippy` runs and `cargo test` pass. CI runs all of them on macOS and Windows.
- New logic comes with tests: pure frontend logic in `src/lib/*.test.ts`, git behaviour in `src-tauri/src/integration_tests.rs`.
- Patch building for hunk and line staging is easy to get subtly wrong. Changes to `src/lib/diff.ts` need tests that apply the generated patch with real `git apply`.
- UI changes are tried in the running app (`npm run tauri dev`). Say in the pull request what you tried, and on which platform.

## What CI checks

`.github/workflows/build.yml` runs on pushes to `main`, on `v*` tags, on pull requests and on manual dispatch.

- **check** (macOS and Windows): typecheck, frontend tests, `cargo fmt --check` (macOS only), both clippy runs with warnings as errors, and `cargo test`.
- **check (scripts)**: ShellCheck on `scripts/*.sh` and `bin/gd`, and a parse check of `scripts/install.ps1`.
- **build** (manual dispatch on a branch only): builds the macOS Apple silicon and Windows x64 installers, verifies the macOS signature and the bundled `gd`, and uploads the installers as workflow artifacts. Read-only permissions. Pull requests and pushes to `main` do not build installers, so run it by hand (`gh workflow run build.yml --ref <branch>`) before a release when a change touches the bundle, the installer or signing.
- **release cache** (pushes to `main` only): compiles the release binaries for both platforms the way the **release** job does, without bundling, so that their Rust cache is saved on `main`. A tag can only restore caches saved on its own ref or on `main`, so this is what keeps a release from compiling every dependency from scratch. Nothing waits on it.
- **create-release**, **release** and **checksums** (only `v*` tags): check that the tag matches the version in `package.json` and has a section in `CHANGELOG.md`, create or reuse a **draft** GitHub Release with that section and the install instructions as its notes, upload both platforms' installers to it, and finally add `latest.json` and `SHA256SUMS.txt` for all of its assets. The installers build while the checks run; **checksums** waits for the checks as well, so a draft whose checks failed has no `latest.json` or `SHA256SUMS.txt`: delete it, fix `main`, and tag again. These are the only jobs with write permission.
- **rerun starved jobs** (`rerun-starved.yml`, after a failed **build** run): GitHub-hosted macOS arm64 runners are sometimes short of capacity, and a job that gets no runner for about 15 minutes is cancelled ("The job was not acquired by Runner of type hosted"). When that is the only reason a run failed, this re-runs its failed jobs, up to three times. A real failure, or a cancel for another reason, is left alone.

`main` only takes changes through pull requests, merged by squashing, and only once the required checks pass: **check (macos-latest)** and **check (windows-latest)**. The branch has to be up to date with `main` first.

All actions are pinned to full commit SHAs, with the version in a comment. Dependabot proposes updates.

## Releasing

The version lives only in `package.json`; `tauri.conf.json` reads it with `"version": "../package.json"`.

1. In a pull request, set the new version in `package.json` (and `package-lock.json`, with `npm version 0.2.0 --no-git-tag-version`) and move the entries under `[Unreleased]` in [CHANGELOG.md](CHANGELOG.md) to a new section `## [0.2.0] - <date>`, with its link at the bottom. Merge it once the checks pass.
2. Tag the merge commit on `main` and push the tag:

   ```sh
   git switch main && git pull
   git tag v0.2.0 && git push origin v0.2.0
   ```

3. The workflow checks that the tag, `package.json` and `CHANGELOG.md` agree, creates a **draft** release whose notes are the changelog section plus the install instructions (`scripts/release-notes.sh 0.2.0` prints them), uploads the installers from both platforms, then `latest.json` for the in-app updater and `SHA256SUMS.txt`.
4. Check the draft: the assets are `GitDiff_<version>_aarch64.dmg`, `GitDiff_<version>_aarch64.app.tar.gz`, `GitDiff_<version>_x64-setup.exe`, `GitDiff_<version>_x64_en-US.msi`, a `.sig` for each update bundle, `latest.json` and `SHA256SUMS.txt`. Then publish it.

The install scripts only see published releases (`/releases/latest`, or `/releases/tags/<tag>` with `GITDIFF_VERSION`), pick the installer by its name pattern (`*_aarch64.dmg`, falling back to `*_universal.dmg` for releases up to 0.3.1, and `*_x64-setup.exe`) and refuse to install without a matching line in `SHA256SUMS.txt`. Keep those names when changing the bundle configuration; the **checksums** job fails when the `.dmg` or the setup program is missing.

If a platform fails, re-run the failed jobs: the draft is reused, tauri-action replaces assets with the same name, and **checksums** runs again once both platforms have uploaded.

The bundle identifier is `dev.gitdiff.desktop`. The webview's local storage (tabs, settings) and the single-instance channel are keyed by it, and `scripts/install.sh` checks it before replacing an installed app, so do not change it after a release.

### Testing the install scripts

The scripts have two test hooks that are not part of their public interface: `GITDIFF_TEST_RELEASE_JSON` reads the release from a file instead of the GitHub API, and `GITDIFF_TEST_DOWNLOAD_BASE` downloads the assets from another base URL (`file://` allowed). To try `install.sh` on a Mac without touching `/Applications` or your `PATH`, build a small `GitDiff.app` (an executable, an `Info.plist` with `CFBundleIdentifier` `dev.gitdiff.desktop`, `Contents/Resources/bin/gd`, signed with `codesign -s -`), pack it into `GitDiff_0.0.1_aarch64.dmg`, write `SHA256SUMS.txt` with `shasum -a 256`, and run:

```sh
env -i HOME="$tmp/home" PATH=/usr/bin:/bin:/usr/sbin:/sbin \
  GITDIFF_TEST_RELEASE_JSON="$tmp/release.json" GITDIFF_TEST_DOWNLOAD_BASE="file://$tmp/assets" \
  GITDIFF_INSTALL_DIR="$tmp/apps" GITDIFF_BIN_DIR="$tmp/bin" bash scripts/install.sh
```

`release.json` needs a `tag_name` and `assets` whose `browser_download_url` start with `https://github.com/hodgekou/gitdiff/releases/download/`.

### In-app updates

Settings → General → **Check for updates** reads `latest.json` from the latest published release (`plugins.updater.endpoints` in `src-tauri/tauri.conf.json`), downloads the macOS `.app.tar.gz` or the Windows setup program it names, and installs it only if its signature matches `plugins.updater.pubkey`.

The release job builds with `--config src-tauri/tauri.release.conf.json`, which makes the Tauri CLI write the update bundle and a `.sig` next to each bundle. That needs the private half of the update key in these repository secrets; the release build fails without it:

| Secret | Contents |
| --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY` | The private key written by `npm run tauri signer generate` |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Its password; leave unset for a key without one |

Keep the key: an app can only install updates signed with the key whose public half it was built with, so after losing it every user has to reinstall by hand. Other builds (`npm run tauri build`, the manual CI build job) make no update artifacts and need no key.

The **checksums** job writes `latest.json` with `scripts/updater-manifest.sh` once both platforms have uploaded, and fails when an update bundle or its `.sig` is missing. The updater only sees a release after it is published, because the endpoint is `/releases/latest/download/latest.json`.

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

**macOS and Linux.** `scripts/install.sh` links it as part of the install. In the app, Settings → **Install gd command** (安装 gd 命令行) symlinks the bundled `gd` into `/usr/local/bin` when it is writable, otherwise into `~/.local/bin`, and says if that folder is not on your `PATH`. It only replaces an existing `gd` that is a symlink to a GitDiff launcher or a broken symlink. Move GitDiff.app into Applications first. From a checkout you can also use the script:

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
- **Interface text** comes in Simplified Chinese and English. Add every new string to the module's table in `src/i18n/locales/` in both languages; the English table must have exactly the keys of the Chinese one, which the type checker enforces.
