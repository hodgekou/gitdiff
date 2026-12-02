# Changelog

All notable changes to GitDiff are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.3.4] - 2026-12-02

### Fixed

- In the split diff, scrolling sideways now moves both sides together, as scrolling up and down already did. Both sides share one width, so their columns stay aligned.
- ⌘A / Ctrl+A no longer selects the whole window. It selects within what you last clicked: the text of a text field, every file of a file list (unstaged, staged or conflicted), all the code of a diff, file, blame or conflict pane (⌘C copies all of it, not only the visible lines), or the terminal on macOS. Anywhere else it does nothing.

## [0.3.3] - 2026-12-01

0.3.2 was tagged but never published; its changes ship in this release.

### Added

- Updates now download in the background: GitDiff checks for the newest compatible release at startup and every 4 hours, downloads and verifies it ahead of time, and installs and restarts only after you confirm from the update banner, the status bar badge, or Settings.
- **Auto-check and pre-download updates** setting in Settings → General → Updates (on by default). Turning it off stops automatic checks and background downloads; **Check for Updates…** still works by hand.
- **Check for Updates…** in the Windows in-app menu, matching macOS.

### Changed

- The macOS build is now for Apple silicon only (`GitDiff_<version>_aarch64.dmg`) instead of a universal app. GitDiff 0.3.1 is the last version for Intel Macs: they keep running it but are no longer offered updates, and `install.sh` installs it there with `GITDIFF_VERSION=v0.3.1`.
- Before installing, GitDiff checks for updates once more: if a newer release has appeared it prepares that one and asks again, and if you are offline it keeps the downloaded update and asks you to retry later. A corrupted or tampered download is discarded and fetched again.
- Installing an update waits for running Git operations to finish, and Git commands that change the repository or use the network are held back while an update is being installed.

## [0.3.2] - 2026-12-01 [YANKED]

Tagged but never published. Its changes are listed under 0.3.3.

## [0.3.1] - 2026-12-01

### Added

- Animated loading transition when opening an unfetched Pull Request, replacing stale diffs immediately with a top indeterminate progress bar, a centered fetching card showing the remote and `head → base` branch chips, a shimmer diff skeleton, sidebar row spinner, retry button on failure, and non-disruptive refresh feedback for already loaded PRs.
- **Star on GitHub** action in Settings → About, the macOS app menu, and the Windows in-app menu: stars `hodgekou/gitdiff` directly via `gh` when available with a persisted starred state and silent fallback to opening the repository in the default browser, alongside a dedicated open-in-browser icon button.

### Fixed

- Avoid leaving a duplicate GitDiff icon in the macOS Dock after relaunching from an in-app update by waiting for the exiting process to finish and reopening the `.app` bundle cleanly via `/usr/bin/open`.

## [0.3.0] - 2026-12-01

### Added

- Pull Requests section in the sidebar to list, fetch, and review GitHub pull requests locally without leaving GitDiff (via `gh`, with a public GitHub REST API fallback when `gh` is unavailable).
- Code-first pull request review with a compact header bar, an on-demand PR Info drawer (`I`) showing the description, file-type breakdown, commits, reviewers, and checks, full support for Diff / File / Blame / History views (`F` toggles Changes and Full file), and checking out a PR as a new worktree or local branch.
- Dynamic file type filter for pull requests by role (`Source`, `Test`, `Mock`, `Generated`, `Config`, `Docs`), extension chips (include / exclude), presets, and glob patterns, with global defaults and per-project overrides.

### Fixed

- Remember each GitHub account's API-verified noreply address across sessions so the account binding dialog can reuse it when offline or when a lookup times out, while keeping separate per-account email drafts so in-flight lookups never overwrite edits.

## [0.2.1] - 2026-11-30

### Fixed

- Harden repository trust checks to fail closed when config cannot be read, tighten credential redaction in error messages, and cap blob reads to prevent loading oversized blobs into memory.
- Serialize GitHub account config updates per repository family, remove only app-managed `insteadOf` rules (including owner-scoped GitHub prefixes) during cleanup, and roll back via `git config --local` if binding verification fails.
- Guard discard-all stash snapshots with a per-repository-family lock and nonce matching so concurrent worktree tabs or external writers never drop an unrelated stash.
- Ask for confirmation before conflict resolutions that delete files or overwrite multiple files at once, and when a conflicted file cannot be read to verify remaining conflict markers.

## [0.2.0] - 2026-11-30

### Added

- Worktrees. Every worktree of a repository opens in its own tab, and the tabs of one repository form a group with its own color that can be collapsed. The sidebar lists the repository's worktrees: click one to go to its tab or open it in a new one.
- Create a worktree from the sidebar, from a branch or from a commit. Remove, lock and unlock worktrees, and clean up the entries of worktrees whose folder is gone. Removing a worktree asks a second time before discarding uncommitted changes.
- A Worktree column in the graph shows which worktree has each commit checked out. Click a name to go to that worktree.
- A tab shows how many files are uncommitted, and a dot when its files changed since you last looked at it.
- Choose which graph columns are shown: right-click the graph header.
- Settings → About shows the version, a link to GitDiff's GitHub repository and **More from hodgekou**, the author's other open-source projects. Every link opens in your default browser.
- The macOS app menu has **GitHub Repository** and a **More from hodgekou** submenu. On Windows, a new button beside Settings in the tab bar opens a menu with **About GitDiff**, **GitHub Repository** and **More from hodgekou**.

### Changed

- Checking out a branch that another worktree has checked out offers to go to that worktree.
- **About GitDiff** in the macOS app menu opens Settings → About instead of the system About panel.
- The macOS app menu follows the interface language.

## [0.1.2] - 2026-11-30

### Added

- Check for updates inside the app: Settings → General shows the current version and a **Check for updates** button, and the macOS app menu has **Check for Updates…**. When a newer release exists, **Download and restart** installs it. Downloads are verified with the project's update signing key before they are installed. Versions up to 0.1.1 have no updater, so install this version once with the install script.

## [0.1.1] - 2026-11-29

### Added

- A default GitHub account. GitHub repositories without a binding of their own are bound to it when opened, and "Apply to all repositories" in Settings binds every open and recent repository in one step. A repository is left for you to decide when its remote belongs to another of your accounts, when it has a commit name or email of its own, or when its fetch and push would not run as the default account.
- Add, edit and remove remotes from the sidebar.
- Click the colored markers beside the diff scrollbar to jump to changes in unified and split views.

### Changed

- The account badge and the binding suggestion in the toolbar appear only when two or more GitHub accounts are detected, or when the repository is already bound.
- Sidebar tags appear newest first. Lightweight tags use the timestamp of the commit they point to.
- Hover over the zoom percentage to see the keyboard shortcuts for zooming in and out.

### Fixed

- The Pull menu's "Set as Default" submenu opens next to its parent item.
- Push uses the upstream branch on the remote when a custom fetch refspec changes its local tracking name.
- Undoing a mixed reset restores the previous staged content and protects staging changes made since the reset.
- Discarding an unstaged rename restores the original path and removes the rename destination.
- File watcher events received during an app refresh trigger a follow-up refresh.
- Remote editing masks URL credentials and guards against partially renaming or removing a remote defined across Git configuration files.

## [0.1.0] - 2026-11-29

The first release, for macOS (universal, Apple silicon and Intel) and Windows (x64).

### Added

- Commit graph drawn with horizontal and vertical lines only, showing local and remote branches, tags, stashes and uncommitted work, with resizable columns.
- Diff view with two independent choices: unified or split layout, and only the changes or the full file. Syntax highlighting, staging and unstaging by hunk or by single line, blame and file history.
- Sidebar with local branches, remotes, stashes, tags and submodules. It folds into an icon rail.
- Conflict view for resolving merge, rebase and cherry-pick conflicts.
- Branch, merge, rebase, cherry-pick, revert, reset, tag, stash, fetch, pull and push, with undo and redo. An undo is refused when the repository has changed since.
- Integrated terminal for each repository, and the `gd` command, which opens a folder in GitDiff from any terminal.
- Open the repository or a file in an installed editor or IDE, remembered for each repository.
- GitHub accounts, detected from the host aliases in `~/.ssh/config`. Each repository can be bound to one account, with the commit name and email to use for it.
- Interface in Simplified Chinese and English.
- Light and dark themes, or follow the system.
- A trust prompt before running git in a repository whose own configuration would start programs.
- One-line install scripts for macOS (`scripts/install.sh`) and Windows (`scripts/install.ps1`) that check each download against the release's `SHA256SUMS.txt`.

[Unreleased]: https://github.com/hodgekou/gitdiff/compare/v0.3.4...HEAD
[0.3.4]: https://github.com/hodgekou/gitdiff/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/hodgekou/gitdiff/compare/v0.3.1...v0.3.3
[0.3.2]: https://github.com/hodgekou/gitdiff/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/hodgekou/gitdiff/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/hodgekou/gitdiff/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/hodgekou/gitdiff/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/hodgekou/gitdiff/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/hodgekou/gitdiff/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/hodgekou/gitdiff/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/hodgekou/gitdiff/releases/tag/v0.1.0
