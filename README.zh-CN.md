# GitDiff

[English](README.md) · **简体中文**

[![build](https://github.com/hodgekou/gitdiff/actions/workflows/build.yml/badge.svg?branch=main)](https://github.com/hodgekou/gitdiff/actions/workflows/build.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Platforms: macOS | Windows](https://img.shields.io/badge/platform-macOS%20%7C%20Windows-lightgrey.svg)

GitDiff 是一个轻量的桌面 Git 客户端，支持 **macOS** 和 **Windows**。提交历史以只有横线和竖线的提交图展示，清楚易读；改动可以用 hunk、inline、split 三种方式查看，并按 hunk 或按行暂存。侧边栏列出本地和远程分支、stash 和标签，每个仓库都带一个内置终端。

## 安装

GitDiff 使用电脑上已安装的 `git`，请先安装 [git](https://git-scm.com/downloads)。

### macOS

需要 macOS 11 或更高版本（Apple 芯片或 Intel）。

1. 从[最新版本](https://github.com/hodgekou/gitdiff/releases/latest)下载 `GitDiff_<版本号>_universal.dmg`。
2. 打开后把 **GitDiff** 拖进「应用程序」。
3. 应用没有经过 Apple 公证，第一次打开会被系统拦截。在终端执行一次下面的命令，再打开 GitDiff：

   ```sh
   xattr -dr com.apple.quarantine /Applications/GitDiff.app
   ```

   也可以先打开 GitDiff，点「完成」，再到「系统设置 → 隐私与安全性」里点「仍要打开」。

### Windows

支持 Windows 10 和 11（x64）。

1. 从[最新版本](https://github.com/hodgekou/gitdiff/releases/latest)下载 `GitDiff_<版本号>_x64-setup.exe`。
2. 运行安装程序，不需要管理员权限。如果出现 SmartScreen 提示，点「更多信息 → 仍要运行」。

### `gd` 命令（可选）

在终端里用 GitDiff 打开任意目录：

```sh
gd                 # 打开当前目录
gd ~/code/my-repo  # 打开其他目录
```

macOS 在设置里点「安装 gd 命令行」；Windows 安装程序会自动把 `gd` 加到 `PATH`。

## 许可证

[MIT](LICENSE)
