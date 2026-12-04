# GitDiff

**English** · [简体中文](README.zh-CN.md)

[![build](https://github.com/hodgekou/gitdiff/actions/workflows/build.yml/badge.svg?branch=main)](https://github.com/hodgekou/gitdiff/actions/workflows/build.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Platforms: macOS | Windows](https://img.shields.io/badge/platform-macOS%20%7C%20Windows-lightgrey.svg)

> **A lightweight git client with a commit graph you can actually follow.**

GitDiff is a fast desktop git client for **macOS** and **Windows**. It draws your history as a clean, orthogonal commit graph, shows diffs side by side or unified, and lets you stage a whole file, a hunk or just the lines you select. Open worktrees in separate tabs to work on several branches at once. Each tab has a terminal, and the interface comes in English and Simplified Chinese.

> AI is powerful, but when something goes wrong, it’s you the company fires, not the AI.
>
> AI 很强大，但是出现事故，公司会让你滚蛋，而不是 AI。
>
> AI は強力だ。でも事故が起きたとき、会社がクビにするのは AI ではなく、あなただ。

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

### Open in your editor or IDE

GitDiff detects the editors you have installed (VS Code, Cursor, Zed, Sublime Text, JetBrains IDEs such as GoLand, IntelliJ IDEA and WebStorm, Xcode, …), suggests one that fits the project, remembers your choice per repository, and opens a file at the line you are looking at.

![Toolbar editor menu listing Visual Studio Code, Cursor, Zed, GoLand, WebStorm and Sublime Text](docs/screenshots/en/open-in-editor.png)

### SSH connections to GitHub

Settings → SSH connections lists the `Host` entries of your `~/.ssh/config` that reach GitHub and the account each one signs in as. Add a connection without leaving the app: GitDiff generates a key (or uses one you already have), appends the `Host` block you previewed to the config file you choose, and opens GitHub's "New SSH key" page so you can paste the public key. A broken connection offers one fix: tighten the key's permissions, switch to port 443, or check GitHub's host key fingerprints. When GitHub refuses a push, pick the connection of the right account and GitDiff points the remote at it and pushes again. GitDiff stores nothing about your accounts and creates no files of its own.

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
