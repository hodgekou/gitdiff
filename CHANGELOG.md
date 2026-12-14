# Changelog

All notable changes to GitDiff are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.0.0] - 2026-12-14

### Fixed

- The toolbar shows only the active repository's branch picker when switching between open repositories.

## [0.11.1] - 2026-12-06

### Changed

- The active worktree refreshes immediately when the file watcher reports a save.
- Pull requests and remote Git refs refresh every minute by default. Existing 10-minute settings move to one minute. Other custom intervals and the off setting are preserved.

### Fixed

- Preserve Unicode characters in Git diff paths and hunk headers.

## [0.11.0] - 2026-12-06

### Added

- **All files in one scroll.** The diff toolbar switches between One file and All files. All files shows every file of the list on the right (working tree, commit, stash, pull request or tag comparison, in the list's order and filter) one after another, each with a sticky header: status, path, +/− counts, comment count, Stage / Unstage whole file, Viewed for pull requests, and a button to open it on its own. Files load as they scroll near, the file list follows the scroll, `]` / `[` move between files and ⌥↓ / ⌥↑ between changes across files. Viewed and generated files start folded. The choice is remembered.
- **Line comments to copy for an AI.** Hover a line and click the + on its left (drag for several lines) to write a comment, in unified or split view, on new, deleted or old lines. Comments are kept on this computer per worktree and scope (unstaged, staged, a commit / pull request / comparison), follow their lines when the code above them changes, and say so when their code changed or isn't shown. The Comments drawer lists them, jumps to each, and copies them as Markdown for Claude Code, Codex or another AI tool, with the code each comment is about (never for sensitive files such as `.env` or `*.pem`). Esc keeps an unsaved comment as a draft. Removing a worktree removes its comments.

### Changed

- The README and project website feature pull requests per gh account (with the parent / fork switch) and Settings › GitHub CLI, with screenshots in both languages.

## [0.10.0] - 2026-12-05

### Added

- **One gh account per repository.** Pull Requests are read through `gh` as the account bound to the repository, without switching gh's own active account (GitDiff hands that account's token to the single `gh` command and stores none). By default the account is chosen automatically: the SSH alias's account, an account named like the repository's owner, gh's active account, then the others, keeping the first that can read the pull requests and switching only when the current one has no access. The account menu in the Pull Requests section shows which signed-in accounts can access the repository and lets you pin one.
- **Parent or fork pull requests.** When a repository's `origin` is a fork, the Pull Requests section switches between the parent's (the default) and the fork's own pull requests; the choice is remembered per repository. When no local remote points at the parent, a button adds one (`upstream`, same transport as the fork; over SSH it uses the alias of the repository's gh account when Settings › SSH knows one, else the fork's alias).
- **Settings › GitHub CLI** shows whether gh is installed, its version and path, and each signed-in account with its sign-in state, gh's default account, where the token is stored and its scopes. It is read-only: accounts are added or removed with `gh auth login` / `gh auth logout`, which it offers to copy.

### Changed

- When gh is missing, signed out or has no account with access, the Pull Requests section says which, with the command to copy and a Check again button. Public repositories are still listed without gh, now with a note that CI and review status need gh. When gh's account list can't be read (offline, keychain prompt), the list is read as gh's active account and its real error is shown.
- Pull requests of a parent and its fork are fetched to separate local refs, so the same number in both never shows the other's changes; a fork's pull request is checked out as `pr/<owner>-<number>`.
- A failed merged-PR query is reported instead of silently leaving the Merged tab short.

## [0.9.1] - 2026-12-05

### Added

- **Clean up branches and worktrees** (renamed from Clean up branches) also cleans up worktrees. A new Worktrees tab lists worktrees whose branch is being deleted, detached worktrees whose commit is merged or old, and worktrees whose folder is gone (only git's record is cleared). Before anything is deleted, each worktree is checked for uncommitted or untracked files, changes hidden from `git status` (assume-unchanged / skip-worktree), an operation in progress (rebase, merge, bisect…), submodules and locks; worktrees that fail a check are kept, and bulk cleanup never forces a removal. A worktree that changed after the check is not removed. Files ignored by `.gitignore` (such as `node_modules`) go with the folder, as with `git worktree remove`.
- Each branch has a **Skip** button. Skipped names are remembered per repository, apply to local and remote branches of that name, and can be unskipped from the Kept group. `develop` is skipped by default and can now be unskipped.

### Changed

- The cleanup dialog groups its options under Filters and When deleting a branch. "Merged into the base branch" now compares against one base branch, chosen from a list that says whether each is local or remote. By default it is the default branch (else master/main) of the remote `gh` resolves to, then `upstream`, `github`, `origin`, else the local one (other remotes only when chosen); a fork's read-only `upstream` is fetched for this even though its branches are never cleaned up. The choice is remembered per repository, and the "last commit older than" period is remembered too.
- **New worktree** has a Choose… button that opens the system folder picker for the worktree's folder.
- The README and project website now feature six screenshots (Zen mode, branch cleanup, GitHub accounts over SSH, staging by file type, the commit graph and opening files in an editor), with the other features listed in one line each.

## [0.9.0] - 2026-12-05

### Added

- **Compare with another tag** (right-click a tag in the sidebar or in the graph) fetches both tags from the remote, then lists the commits and changed files between them. Files open in the regular diff view, read-only and with Zen mode. When the fetch fails, the local tags are compared and the panel says so.
- **Delete branch** offers to delete the branch's remote branch too. The option is on by default when the remote branch points at the same commit as the local branch; when the remote branch has other commits, it stays off and says those commits would be lost. Deleting the remote branch can't be undone.

## [0.8.0] - 2026-12-04

### Changed

- Updated the English and Simplified Chinese README and project website taglines to a single localized tagline.
- Enforced an owner-only CI submission policy verifying push actors and commit authorship before merging.

## [0.7.0] - 2026-12-04

### Added

- **Zen mode** keeps the file diff and file list visible while reviewing changes. Switch files in the list and press Esc to restore the workspace.
- **Clone Repository** shows a progress bar while cloning, with the current phase (receiving objects, resolving deltas, checking out files), its percentage, and the downloaded size and speed.
- **Add remote** and **Edit remote** show both a **Pull URL** and a **Push URL**. The push URL fills in from the pull URL as you type, and is saved as a separate `pushurl` only when you change it.
- The remote dialogs suggest the SSH host alias that the repository's other remotes use (for example `git@github-work`). One click switches the URL to it.

### Changed

- Sidebar sections start collapsed in every newly opened repository. Each repository remembers which sections are open while its tab stays open.

## [0.6.1] - 2026-12-04

### Added

- The Welcome page lists your GitHub SSH accounts, with **Add SSH** and **Manage SSH** buttons and one-click refresh; when no SSH connection is configured or authenticated, the list stays empty.
- **Clone Repository** lets you choose which authenticated GitHub SSH account to clone through (matching the repository owner automatically when possible), rewriting `https://github.com/owner/repo`, `git@github.com:owner/repo.git` or `owner/repo` to `git@<alias>:owner/repo.git` so separate projects on one machine use separate GitHub accounts.
- Toolbar **Push account** picker, tab menu and remote context menu let you view and switch a repository's GitHub SSH connection at any time, not only after a refused push.
- Guided GitHub sign-in and SSH key verification dialog: quick-fill host alias presets (`github-personal`, `github-work`), browser account sign-in/switch link, automatic verification when returning to the app window, one-click trusting of GitHub's official SSH host keys on first connection, and removing `Host` blocks from **Settings → SSH connections**.

### Fixed

- Without `~/.ssh/config` or `known_hosts`, **Settings → SSH connections** and the Welcome page no longer show a spurious host-key mismatch error for the unconfigured `github.com` entry.
- Background SSH list refreshes no longer overwrite a newer single-host verification result.

## [0.6.0] - 2026-12-03

### Added

- Uncommitted changes can be filtered by file type (Source, Test, Mock, Generated, Config, Docs), with the same chips as the PR file filter. **Stage filtered files** stages (`git add`) the files the filter shows and leaves every other file as it is; with no type selected it picks test and mock files.
- Settings → **File types** edits the file-name rules that decide each file's type, shared by PR review and uncommitted changes, and lists the repositories that use their own rules.
- **Clean up branches** has a new rule, **Upstream branch was deleted** (on by default): local branches whose tracked remote branch no longer exists (`[gone]`), usually deleted after their PR was merged. They start selected.
- The divider between Unstaged and Staged can be dragged; double-click resets it.
- The commit message box can be collapsed, and its description field resized by dragging (double-click resets).

### Changed

- Pull requests are looked up on the same remote `gh` uses: the one chosen with `gh repo set-default`, then `upstream`, `github`, `origin`. In a fork, pull requests now come from `upstream`.

### Fixed

- The line joining a commit's branch labels to the graph no longer shows a half-pixel step on Retina displays.

## [0.5.0] - 2026-12-03

### Added

- **Clean up branches** also finds branches whose changes reached `main` / `master` through a squash or rebase merge, and marks them **Merged** like the others. A branch counts only when every one of its changes matches a commit made on the base after the branch was created. Branches that were merged only in part, merged and then reverted, or never changed anything stay unselected. It compares against your own remotes only and writes nothing to the repository.
- A branch checked out in another worktree can now be deleted together with that worktree (on by default). The current worktree, the main one and locked ones are kept. A worktree with uncommitted changes is not forced away, and its branch is kept.
- **Also delete their remote branches** (on by default): deleting a local branch also deletes the branch of the same name it tracks on your own remote, only when both point at the same commit and the local branch was deleted.
- The "no commits for" rule offers 3 months, 1 month, 1 week or 3 days, from a drop-down.

### Changed

- Opening **Clean up branches** fetches only your own remotes: the one you push to, and those owned by the account one of your SSH connections signs in as. Every remote is fetched the first time you open the Remote tab.

### Fixed

- The PR Info drawer closes when you click outside it.

## [0.4.0] - 2026-12-03

### Added

- Settings → SSH connections lists the `Host` entries of `~/.ssh/config` (and the files it includes) that reach GitHub, and the GitHub account each one signs in as. **Add SSH connection** generates an Ed25519 key, or uses a key pair you already have, appends the `Host` block it previews to the config file you choose, and opens GitHub's "New SSH key" page for the public key. Nothing existing is overwritten.
- A connection that fails offers one fix: tighten a private key that SSH refuses because others can read it, switch to port 443 when port 22 times out (the `github.com` host keys you already trust are copied for it), check GitHub's published fingerprints when the host key does not match, or, on Windows, start the ssh-agent service.
- When GitHub refuses a push over SSH, GitDiff offers the connections of your other accounts, points the remote at the one you pick and pushes again. It works from the URL the push actually goes to, and changes nothing if the remote changed in the meantime.
- **Clean up branches**, at the bottom of the sidebar and in the Local / Remote section menus, fetches with prune and lists the local and remote branches that are merged into `main` / `master` or have had no commit for 3 months. `main`, `master`, `develop`, the current branch, its upstream and branches checked out in other worktrees are never offered. Only the remote you push to starts selected, and a remote branch someone pushed to after the scan is kept. Deleted local branches can be restored with one undo.
- An Appearance setting, **Show counts in the sidebar**.
- When a pull request you are viewing gets new commits or is rebased on the remote, its header shows **Remote updated**; click it to load the latest changes. New commits on the base branch alone no longer count.

### Changed

- Background updates of the git state and the pull request list follow the auto-fetch interval in Settings. Refresh still updates at once.
- The sidebar no longer shows item counts unless the new setting is on. The "Viewing n/m" label is gone; its explanation is now the tooltip of **Show all**.

### Removed

- GitHub account binding: binding a repository to an account, the default account, the commit identity check, the account badge in the toolbar and Settings → GitHub accounts. SSH connections replace them, and GitDiff no longer keeps any account settings. Repositories bound by an earlier version keep their `gitdiff.*` settings and the `url.<alias>.insteadOf` rules in their git config. They are plain git configuration and keep working; GitDiff no longer reads or removes them. To remove them, run `git config --remove-section gitdiff` and `git config --remove-section url.git@<alias>:` in the repository.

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

[Unreleased]: https://github.com/hodgekou/gitdiff/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/hodgekou/gitdiff/compare/v0.11.1...v1.0.0
[0.11.1]: https://github.com/hodgekou/gitdiff/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/hodgekou/gitdiff/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/hodgekou/gitdiff/compare/v0.9.1...v0.10.0
[0.9.1]: https://github.com/hodgekou/gitdiff/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/hodgekou/gitdiff/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/hodgekou/gitdiff/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/hodgekou/gitdiff/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/hodgekou/gitdiff/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/hodgekou/gitdiff/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/hodgekou/gitdiff/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/hodgekou/gitdiff/compare/v0.3.4...v0.4.0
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
