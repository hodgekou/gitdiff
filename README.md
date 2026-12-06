# GitDiff

**English** · [简体中文](README.zh-CN.md)

[![build](https://github.com/hodgekou/gitdiff/actions/workflows/build.yml/badge.svg?branch=main)](https://github.com/hodgekou/gitdiff/actions/workflows/build.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Platforms: macOS | Windows](https://img.shields.io/badge/platform-macOS%20%7C%20Windows-lightgrey.svg)

> **Review every diff clearly. AI is powerful, but when something goes wrong, it’s you the company fires, not the AI.**

GitDiff is a fast desktop git client for **macOS** and **Windows**. It draws your history as a clean, orthogonal commit graph, shows diffs side by side or unified, and lets you stage a whole file, a hunk or just the lines you select. Open worktrees in separate tabs to work on several branches at once, review GitHub pull requests file by file, and compare two tags. Each tab has a terminal, and the interface comes in English and Simplified Chinese.

[Project website](https://hodgekou.github.io/gitdiff/) · [Install on macOS](#macos) · [Install on Windows](#windows)

![GitDiff in dark mode with three worktree tabs, a commit graph and the selected merge commit](docs/screenshots/en/graph-dark.png)

## Highlights

### A commit graph made of straight lines

Lanes run only horizontally and vertically, with rounded corners where they turn, so branches and merges stay easy to trace even when many of them run side by side, including octopus and criss-cross merges. Branch and tag pills show whether a branch is local, on the remote or both, the sidebar shows how far each branch is ahead of or behind its upstream, and stashes appear right where they were made.

### A tab for each worktree

Keep a feature branch open while you review a release in another tab. Each repository has a color-coded tab group. Click the repository name to collapse or expand it. A count on a tab shows how many files have uncommitted changes, and a dot marks changes since your last visit.

- Click **+** beside **Worktrees** in the sidebar to create a worktree, or right-click a branch or commit to start there.
- Click a worktree in the sidebar or in the graph’s **Worktree** column to open its tab. If you try to check out a branch that’s already open in another worktree, GitDiff offers to take you there.
- Right-click a linked worktree to lock, unlock or remove it. Closing its tab keeps the worktree on disk. If its folder is missing, you can clean up the stale entry.

![Worktree tabs for atlas, search and release, with the context menu open on the search worktree](docs/screenshots/en/worktrees.png)

### Diffs that are pleasant to read

Switch between **side by side** and **unified**, and between **changes only** and the **full file**, with syntax highlighting and word-level highlights. Stage, unstage or discard a whole file, one hunk, or only the lines you select. Blame and file history are one click away.

| Side by side, changes only, with selected lines | Unified, full file |
| --- | --- |
| ![Side-by-side diff of a Go file with "Stage hunk" buttons and selected lines ready to stage](docs/screenshots/en/diff-split.png) | ![Unified full-file diff with Go syntax highlighting](docs/screenshots/en/diff-unified.png) |

### Review pull requests locally

The **Pull Requests** section of the sidebar lists the repository’s GitHub pull requests through `gh`, as the repository’s own gh account (see below). Without `gh`, public repositories are listed through the public GitHub API. Open one and GitDiff fetches it, so you review it with diff, full file, blame and file history, offline too.

- Filter files by type (source, test, mock, generated, config, docs), by extension or by glob. Rules can be set globally or per project.
- Mark files as viewed; the panel shows how far you are.
- Press `I` for the PR info: description, file types, commits, reviewers and checks.
- Check the PR out as a new worktree or local branch. When the PR gets new commits or is rebased on the remote, the header shows **Remote updated**.

### One gh account per repository

GitDiff reads pull requests through the accounts you signed in to with `gh auth login`, and each repository gets its own. By default the account is picked automatically: the account behind the repository’s SSH connection, an account named like the repository’s owner, gh’s active account, then the others, keeping the first that can read the pull requests. GitDiff never switches gh’s active account and stores no token; the chosen account’s token goes to that single `gh` command only. The account button in the Pull Requests section shows which accounts can access the repository and lets you pin one.

When `origin` is a fork, switch between the parent’s pull requests (the default) and the fork’s own. If no remote points at the parent yet, one click adds it.

![Pull Requests of the parent nimbus-dev/nimbus-api read as ada-nimbus; the account menu shows that ada-park, gh’s default account, has no access](docs/screenshots/en/pr-accounts.png)

Settings → GitHub CLI shows whether gh is installed and every signed-in account: whether its sign-in still works, which one is gh’s default, where its token is stored and its scopes. The page is read-only. When gh is missing or signed out, it and the Pull Requests section show the command to copy.

![Settings → GitHub CLI with gh 2.83.0 and the signed-in accounts ada-park and ada-nimbus](docs/screenshots/en/gh-cli.png)

### Zen mode

Keep only the diff and the file list on screen while you review. Switch files in the list, and press Esc to bring the rest back.

![Zen mode: the diff of limiter.go on the left, the uncommitted files on the right](docs/screenshots/en/zen.png)

### Compare two tags

Right-click a tag in the sidebar or in the graph, choose **Compare with another tag…** and pick the other tag (the next older one is preselected). GitDiff fetches both tags from the remote, then lists the commits and changed files between them; a file opens read-only in the diff view, with Zen mode. A local tag of the same name that points elsewhere is never overwritten: the fetch fails, the local tags are compared, and the panel says so.

### Clean up branches

**Clean up branches**, at the bottom of the sidebar, fetches and then lists the branches that are merged into `main` / `master` (squash and rebase merges included), have had no commits for a while (3 days to 3 months), or whose upstream was deleted. `main`, `master`, `develop`, the current branch and branches checked out in other worktrees are never offered. Delete them along with their worktrees and same-named remote branches; deleted local branches come back with one undo.

![Clean up branches dialog listing merged, upstream-deleted and 4-month-old branches, with develop and main kept](docs/screenshots/en/branch-cleanup.png)

### Stage by file type

Filter uncommitted changes by source, test, mock, generated, config or docs, and **Stage filtered files** stages only the files the filter shows, leaving the rest as they are, so each commit does one thing. The file type rules live in Settings → **File types**, are shared with pull request review, and can be set per project.

![Uncommitted changes filtered to source and test files, with Stage filtered files (2)](docs/screenshots/en/stage-by-type.png)

### Undo and redo

Undo and redo branch, merge, rebase, cherry-pick, revert, reset, tag, stash and more. If the repository has changed since, the undo is refused instead of overwriting the new changes.

### And more

- **Conflict view**: resolve merge, rebase and cherry-pick conflicts. Resolutions that delete files or overwrite several at once ask first.
- **Delete the remote branch too**: when you delete a local branch, its remote branch can go with it (on by default when both point at the same commit).
- **Clone progress**: cloning shows the current phase, percentage, downloaded size and speed.
- **Updates**: new versions download in the background and are verified with the project’s signing key, then installed when you confirm.

### Open in your editor or IDE

GitDiff detects the editors you have installed (VS Code, Cursor, Zed, Sublime Text, JetBrains IDEs such as GoLand, IntelliJ IDEA and WebStorm, Xcode, …), suggests one that fits the project, remembers your choice per repository, and opens a file at the line you are looking at.

![Toolbar editor menu listing Visual Studio Code, Cursor, Zed, GoLand, WebStorm and Sublime Text](docs/screenshots/en/open-in-editor.png)

### SSH connections to GitHub

Settings → SSH connections lists the `Host` entries of your `~/.ssh/config` that reach GitHub and the account each one signs in as. Add a connection without leaving the app: GitDiff generates a key (or uses one you already have), appends the `Host` block you previewed to the config file you choose, and opens GitHub's "New SSH key" page so you can paste the public key. A broken connection offers one fix: tighten the key's permissions, switch to port 443, or check GitHub's host key fingerprints. Choose which account’s connection to clone with, and switch a repository’s connection at any time with **Push account** in the toolbar. When GitHub refuses a push, pick the connection of the right account and GitDiff points the remote at it and pushes again. GitDiff stores nothing about your accounts and creates no files of its own.

![Settings → SSH connections with github-personal and github-work and the account each signs in as](docs/screenshots/en/ssh-accounts.png)

### Built-in terminal and the `gd` command

Every repository has a terminal panel that opens in its folder. From any terminal, run `gd` to open the current folder in GitDiff.

![Terminal panel showing git worktree list with the paths and branches of three worktrees](docs/screenshots/en/terminal.png)

### Light and dark, English and 简体中文

Follow the system theme or pick one, and switch the language in Settings without restarting.

![The commit graph and worktree tabs in the light theme](docs/screenshots/en/graph-light.png)

## Install

GitDiff uses the `git` installed on your computer, so install [git](https://git-scm.com/downloads) first.

### macOS

Requires macOS 11 or later on Apple silicon. GitDiff 0.3.1 is the last version for Intel Macs: install it with `curl -fsSL https://raw.githubusercontent.com/hodgekou/gitdiff/main/scripts/install.sh | GITDIFF_VERSION=v0.3.1 bash`. It does not update itself to later versions.

**One command (recommended)**

Paste this into Terminal and press Return:

```sh
curl -fsSL https://raw.githubusercontent.com/hodgekou/gitdiff/main/scripts/install.sh | bash
```

The installer downloads the latest release, checks its SHA-256 checksum, installs GitDiff in **Applications** and clears the quarantine flag, so macOS opens it without a warning (the app is ad-hoc signed, not notarized). It also installs the `gd` command. To update, run the same command again.

**Direct download**

1. Download `GitDiff_<version>_aarch64.dmg` from the [latest release](https://github.com/hodgekou/gitdiff/releases/latest).
2. Open it and drag **GitDiff** into **Applications**.
3. The first time, macOS blocks the app because it isn't notarized. Run this once in Terminal, then open GitDiff:

   ```sh
   xattr -dr com.apple.quarantine /Applications/GitDiff.app
   ```

   Or open GitDiff, click **Done**, then go to **System Settings → Privacy & Security** and click **Open Anyway**.

### Windows

Runs on Windows 10 and 11 (x64).

**One command (recommended)**

In PowerShell:

```powershell
irm https://raw.githubusercontent.com/hodgekou/gitdiff/main/scripts/install.ps1 | iex
```

Or in Git Bash, use the same command as on macOS. The installer downloads the latest release, checks its SHA-256 checksum, installs GitDiff for the current user without administrator rights, and adds `gd` to your `PATH`.

**Direct download**

1. Download `GitDiff_<version>_x64-setup.exe` from the [latest release](https://github.com/hodgekou/gitdiff/releases/latest).
2. Run it. No administrator rights are needed. If SmartScreen appears, choose **More info → Run anyway**.

### Installer options

Set these environment variables before running a one-command installer:

| Variable | Effect |
| --- | --- |
| `GITDIFF_VERSION=v0.1.0` | Install that release instead of the latest one. |
| `GITDIFF_NO_CLI=1` | macOS: don't install the `gd` command. |

```sh
curl -fsSL https://raw.githubusercontent.com/hodgekou/gitdiff/main/scripts/install.sh | GITDIFF_VERSION=v0.1.0 bash
```

```powershell
$env:GITDIFF_VERSION = 'v0.1.0'; irm https://raw.githubusercontent.com/hodgekou/gitdiff/main/scripts/install.ps1 | iex
```

### The `gd` command

Open any folder in GitDiff from a terminal:

```sh
gd                 # open the current folder
gd ~/code/my-repo  # open another folder
```

The one-command installers set it up. Otherwise, on macOS click **Install gd command** in **Settings → Command Line**; on Windows the setup program adds `gd` to your `PATH`.

## More from hodgekou

- [Doorman](https://github.com/hodgekou/doorman): Walk away, and your Mac locks itself.
- [Keyfari](https://github.com/hodgekou/keyfari): Keyboard-driven navigation: click anything by typing a label.
- [weread2notion-AI](https://github.com/hodgekou/weread2notion-AI): Sync WeRead bookshelf, highlights and notes to Notion.

[All projects by hodgekou](https://github.com/hodgekou)

## License

[MIT](LICENSE)
