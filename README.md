# GitDiff

**English** · [简体中文](README.zh-CN.md)

[![build](https://github.com/hodgekou/gitdiff/actions/workflows/build.yml/badge.svg?branch=main)](https://github.com/hodgekou/gitdiff/actions/workflows/build.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Platforms: macOS | Windows](https://img.shields.io/badge/platform-macOS%20%7C%20Windows-lightgrey.svg)

> **A lightweight git client with a commit graph you can actually follow.**

GitDiff is a fast desktop git client for **macOS** and **Windows**. It draws your history as a clean, orthogonal commit graph, shows diffs side by side or unified, and lets you stage a whole file, a hunk or just the lines you select. Branches, remotes, tags and stashes sit in the sidebar, every repository gets its own terminal, and the interface comes in English and Simplified Chinese.

[Install on macOS](#macos) · [Install on Windows](#windows)

![GitDiff in dark mode: sidebar with branches, remotes, stashes and tags, an orthogonal commit graph with many branches and merges, and the details of a merge commit](docs/screenshots/graph-dark.png)

## Highlights

### A commit graph made of straight lines

Lanes run only horizontally and vertically, with rounded corners where they turn, so branches and merges stay easy to trace even when many of them run side by side, including octopus and criss-cross merges. Branch and tag pills show whether a branch is local, on the remote or both, the sidebar shows how far each branch is ahead of or behind its upstream, and stashes appear right where they were made.

### Diffs that are pleasant to read

Switch between **side by side** and **unified**, and between **changes only** and the **full file**, with syntax highlighting and word-level highlights. Stage, unstage or discard a whole file, one hunk, or only the lines you select. Blame and file history are one click away.

| Side by side, changes only, with selected lines | Unified, full file |
| --- | --- |
| ![Side-by-side diff of a Go file with "Stage hunk" buttons and five selected lines ready to stage](docs/screenshots/diff-split.png) | ![Unified full-file diff with Go syntax highlighting](docs/screenshots/diff-unified.png) |

### Open in your editor or IDE

GitDiff detects the editors you have installed (VS Code, Cursor, Zed, Sublime Text, JetBrains IDEs such as GoLand, IntelliJ IDEA and WebStorm, Xcode, …), suggests one that fits the project, remembers your choice per repository, and opens a file at the line you are looking at.

![Toolbar editor menu listing Visual Studio Code, Cursor, Zed, GoLand, WebStorm and Sublime Text](docs/screenshots/open-in-editor.png)

### GitHub accounts per repository

Use more than one GitHub account on the same computer? GitDiff finds the accounts behind the host aliases in your `~/.ssh/config`, binds a repository to one of them, sets its commit name and email, and refuses a commit made with the wrong identity. The badge in the toolbar always shows which account a repository uses.

| Bind a repository | Accounts in Settings |
| --- | --- |
| ![Dialog for binding a repository to a GitHub account, with SSH alias, commit name and noreply email](docs/screenshots/accounts.png) | ![Settings dialog open at GitHub accounts, listing two detected accounts](docs/screenshots/settings.png) |

### Built-in terminal and the `gd` command

Every repository has a terminal panel that opens in its folder. From any terminal, run `gd` to open the current folder in GitDiff.

![Terminal panel below the commit graph showing a passing go test run and the gd command](docs/screenshots/terminal.png)

### Light and dark, English and 简体中文

Follow the system theme or pick one, and switch the language in Settings without restarting.

| Light theme | English |
| --- | --- |
| ![The commit graph in the light theme](docs/screenshots/graph-light.png) | ![The main window with the interface in English](docs/screenshots/english.png) |

## Install

GitDiff uses the `git` installed on your computer, so install [git](https://git-scm.com/downloads) first.

### macOS

Requires macOS 11 or later (Apple silicon or Intel).

**One command (recommended)**

Paste this into Terminal and press Return:

```sh
curl -fsSL https://raw.githubusercontent.com/hodgekou/gitdiff/main/scripts/install.sh | bash
```

The installer downloads the latest release, checks its SHA-256 checksum, installs GitDiff in **Applications** and clears the quarantine flag, so macOS opens it without a warning (the app is ad-hoc signed, not notarized). It also installs the `gd` command. To update, run the same command again.

**Direct download**

1. Download `GitDiff_<version>_universal.dmg` from the [latest release](https://github.com/hodgekou/gitdiff/releases/latest).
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
