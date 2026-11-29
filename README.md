# GitDiff

**English** · [简体中文](README.zh-CN.md)

[![build](https://github.com/hodgekou/gitdiff/actions/workflows/build.yml/badge.svg?branch=main)](https://github.com/hodgekou/gitdiff/actions/workflows/build.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Platforms: macOS | Windows](https://img.shields.io/badge/platform-macOS%20%7C%20Windows-lightgrey.svg)

GitDiff is a lightweight desktop git client for **macOS** and **Windows**. It shows your history as a clean commit graph drawn with straight lines only, and lets you review changes in hunk, inline or split view and stage them by hunk or by line. A sidebar lists local and remote branches, stashes and tags, and each repository has a built-in terminal. The interface is in Simplified Chinese.

## Install

GitDiff uses the `git` installed on your computer, so install [git](https://git-scm.com/downloads) first.

### macOS

Requires macOS 11 or later (Apple silicon or Intel).

1. Download `GitDiff_<version>_universal.dmg` from the [latest release](https://github.com/hodgekou/gitdiff/releases/latest).
2. Open it and drag **GitDiff** into **Applications**.
3. The first time, macOS blocks the app because it isn't notarized. Run this once in Terminal, then open GitDiff:

   ```sh
   xattr -dr com.apple.quarantine /Applications/GitDiff.app
   ```

   Or open GitDiff, click **Done**, then go to **System Settings → Privacy & Security** and click **Open Anyway**.

### Windows

Runs on Windows 10 and 11 (x64).

1. Download `GitDiff_<version>_x64-setup.exe` from the [latest release](https://github.com/hodgekou/gitdiff/releases/latest).
2. Run it. No administrator rights are needed. If SmartScreen appears, choose **More info → Run anyway**.

### The `gd` command (optional)

Open any folder in GitDiff from a terminal:

```sh
gd                 # open the current folder
gd ~/code/my-repo  # open another folder
```

On macOS, click **安装 gd 命令行** in Settings. On Windows, the installer adds `gd` to your `PATH`.

## License

[MIT](LICENSE)
