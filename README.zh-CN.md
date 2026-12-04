# GitDiff

[English](README.md) · **简体中文**

[![build](https://github.com/hodgekou/gitdiff/actions/workflows/build.yml/badge.svg?branch=main)](https://github.com/hodgekou/gitdiff/actions/workflows/build.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Platforms: macOS | Windows](https://img.shields.io/badge/platform-macOS%20%7C%20Windows-lightgrey.svg)

> **一个轻量的 Git 客户端，提交图一眼就能看懂。**

GitDiff 是一个快速的桌面 Git 客户端，支持 **macOS** 和 **Windows**。提交历史以只有横线和竖线的提交图展示；改动可以并排或单栏查看，并按整个文件、按块或只按选中的行暂存。同一仓库的多个工作树（worktree）可以分别在标签页中打开，方便同时处理不同分支。每个标签页都带一个内置终端，界面支持简体中文和英文。

> AI 很强大，但是出现事故，公司会让你滚蛋，而不是 AI。
>
> AI is powerful, but when something goes wrong, it’s you the company fires, not the AI.
>
> AI は強力だ。でも事故が起きたとき、会社がクビにするのは AI ではなく、あなただ。

[项目主页](https://hodgekou.github.io/gitdiff/zh-CN.html) · [在 macOS 上安装](#macos) · [在 Windows 上安装](#windows)

![深色主题下的 GitDiff：侧边栏列出分支、远程、贮藏和标签，中间是包含多条分支与合并的正交提交图，右侧是一个合并提交的详情](docs/screenshots/graph-dark.png)

## 亮点

### 只用横线和竖线的提交图

连线只走水平和竖直方向，拐弯处是圆角，即使很多分支并行、出现章鱼合并或交叉合并，也能顺着线一路看清。分支和标签标签条会标明分支在本地、在远程还是两边都有，侧边栏显示每个分支领先或落后上游多少个提交，贮藏就显示在创建它的位置。

### 每个工作树一个标签页

开发新功能时，可以保留当前工作树，再开一个标签页检查发布分支。同一仓库的工作树标签会按颜色分组，点击组名即可收起或展开。标签上的数字表示有多少个文件尚未提交，圆点表示上次查看后有新改动。

- 点击侧边栏 **Worktree** 旁的 **+** 创建工作树，也可以右键点击分支或提交，从那里创建。
- 点击侧边栏或提交图 **Worktree** 列中的工作树名称，即可打开对应标签页。如果要检出的分支已经在另一个工作树中打开，GitDiff 会提示你跳转过去。
- 右键点击关联工作树，可以锁定、解锁或移除。关闭标签页会保留磁盘上的工作树。如果目录已经丢失，可以清理失效的登记。

![atlas、search 和 release 工作树的标签页，以及 search 工作树的右键菜单](docs/screenshots/worktrees-zh.png)

### 好读的 diff

在**并排**和**单栏**之间切换，在**仅改动**和**全文**之间切换，带语法高亮和词级高亮。可以暂存、取消暂存或丢弃整个文件、单个块，或者只处理选中的行。追溯（blame）和文件历史一键可达。

| 并排、仅改动，选中了几行 | 单栏、全文 |
| --- | --- |
| ![Go 文件的并排 diff，带「暂存此块」按钮，选中了 5 行待暂存](docs/screenshots/diff-split.png) | ![带 Go 语法高亮的单栏全文 diff](docs/screenshots/diff-unified.png) |

### 在编辑器 / IDE 中打开

GitDiff 会检测电脑上安装的编辑器（VS Code、Cursor、Zed、Sublime Text，GoLand、IntelliJ IDEA、WebStorm 等 JetBrains IDE，以及 Xcode……），按项目类型推荐合适的一个，按仓库记住你的选择，并能直接跳到你正在看的那一行。

![工具栏的编辑器菜单，列出 Visual Studio Code、Cursor、Zed、GoLand、WebStorm 和 Sublime Text](docs/screenshots/open-in-editor.png)

### 连接 GitHub 的 SSH

设置 → SSH 连接列出 `~/.ssh/config` 里通往 GitHub 的 Host，以及每个 Host 登录的是哪个账号。不用离开软件就能新增连接：GitDiff 生成密钥（或使用你已有的密钥），把预览过的 Host 块追加到你选的配置文件，再打开 GitHub 的“New SSH key”页面让你粘贴公钥。连接有问题时，会给出对应的修复：收紧私钥权限、改用 443 端口，或核对 GitHub 公布的主机指纹。推送被 GitHub 拒绝时，选一个有权限的账号的连接，GitDiff 会把 remote 改过去并重新推送。GitDiff 不保存任何账号信息，也不创建属于自己的文件。

### 内置终端和 `gd` 命令

每个仓库都有一个在仓库目录打开的终端面板。在任意终端里运行 `gd`，就能用 GitDiff 打开当前目录。

![提交图下方的终端面板，显示一次通过的 go test 和 gd 命令](docs/screenshots/terminal.png)

### 浅色、深色，简体中文、English

可以跟随系统主题，也可以手动选择；在设置里切换语言，立即生效，无需重启。

| 浅色主题 | 英文界面 |
| --- | --- |
| ![浅色主题下的提交图](docs/screenshots/graph-light.png) | ![界面语言为英文的主窗口](docs/screenshots/english.png) |

## 安装

GitDiff 使用电脑上已安装的 `git`，请先安装 [git](https://git-scm.com/downloads)。

### macOS

需要 macOS 11 或更高版本，且为 Apple 芯片的 Mac。Intel Mac 最后支持的版本是 GitDiff 0.3.1，可以用 `curl -fsSL https://raw.githubusercontent.com/hodgekou/gitdiff/main/scripts/install.sh | GITDIFF_VERSION=v0.3.1 bash` 安装，之后不会再自动更新到新版本。

**一条命令（推荐）**

把下面的命令粘贴到「终端」里回车：

```sh
curl -fsSL https://raw.githubusercontent.com/hodgekou/gitdiff/main/scripts/install.sh | bash
```

安装脚本会下载最新版本、校验 SHA-256，把 GitDiff 装进「应用程序」并清除隔离标记，因此 macOS 打开时不会再拦截（应用是 ad-hoc 签名，没有经过 Apple 公证）。脚本也会一并安装 `gd` 命令。以后要更新，再运行一次同样的命令即可。

**直接下载**

1. 从[最新版本](https://github.com/hodgekou/gitdiff/releases/latest)下载 `GitDiff_<版本号>_aarch64.dmg`。
2. 打开后把 **GitDiff** 拖进「应用程序」。
3. 应用没有经过 Apple 公证，第一次打开会被系统拦截。在终端执行一次下面的命令，再打开 GitDiff：

   ```sh
   xattr -dr com.apple.quarantine /Applications/GitDiff.app
   ```

   也可以先打开 GitDiff，点「完成」，再到「系统设置 → 隐私与安全性」里点「仍要打开」。

### Windows

支持 Windows 10 和 11（x64）。

**一条命令（推荐）**

在 PowerShell 中运行：

```powershell
irm https://raw.githubusercontent.com/hodgekou/gitdiff/main/scripts/install.ps1 | iex
```

在 Git Bash 中也可以使用和 macOS 相同的命令。安装脚本会下载最新版本、校验 SHA-256，为当前用户安装 GitDiff（不需要管理员权限），并把 `gd` 加到 `PATH`。

**直接下载**

1. 从[最新版本](https://github.com/hodgekou/gitdiff/releases/latest)下载 `GitDiff_<版本号>_x64-setup.exe`。
2. 运行安装程序，不需要管理员权限。如果出现 SmartScreen 提示，点「更多信息 → 仍要运行」。

### 安装选项

运行一条命令安装前，可以设置这些环境变量：

| 变量 | 作用 |
| --- | --- |
| `GITDIFF_VERSION=v0.1.0` | 安装指定版本，而不是最新版本。 |
| `GITDIFF_NO_CLI=1` | 仅 macOS：不安装 `gd` 命令。 |

```sh
curl -fsSL https://raw.githubusercontent.com/hodgekou/gitdiff/main/scripts/install.sh | GITDIFF_VERSION=v0.1.0 bash
```

```powershell
$env:GITDIFF_VERSION = 'v0.1.0'; irm https://raw.githubusercontent.com/hodgekou/gitdiff/main/scripts/install.ps1 | iex
```

### `gd` 命令

在终端里用 GitDiff 打开任意目录：

```sh
gd                 # 打开当前目录
gd ~/code/my-repo  # 打开其他目录
```

一条命令安装时会自动装好。否则，macOS 在「设置 → 命令行工具」里点「安装 gd 命令行」；Windows 安装程序会自动把 `gd` 加到 `PATH`。

## hodgekou 的更多作品

- [Doorman](https://github.com/hodgekou/doorman)：人一走，Mac 自动锁屏。
- [Keyfari](https://github.com/hodgekou/keyfari)：键盘驱动导航：敲标签即可点击任何元素。
- [weread2notion-AI](https://github.com/hodgekou/weread2notion-AI)：微信读书 → Notion 自动同步书架、划线与笔记。

[hodgekou 的全部项目](https://github.com/hodgekou)

## 许可证

[MIT](LICENSE)
