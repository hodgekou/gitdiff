# GitDiff

[English](README.md) · **简体中文**

[![build](https://github.com/hodgekou/gitdiff/actions/workflows/build.yml/badge.svg?branch=main)](https://github.com/hodgekou/gitdiff/actions/workflows/build.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Platforms: macOS | Windows](https://img.shields.io/badge/platform-macOS%20%7C%20Windows-lightgrey.svg)

> **看清每一行代码 Diff。AI 很强大，但出了事故，公司会让你滚蛋，而不是 AI。**

GitDiff 是一个快速的桌面 Git 客户端，支持 **macOS** 和 **Windows**。提交历史以只有横线和竖线的提交图展示；改动可以并排或单栏查看，并按整个文件、按块或只按选中的行暂存。同一仓库的多个工作树（worktree）可以分别在标签页中打开，方便同时处理不同分支。GitHub PR 可以拉到本地逐个文件审查，两个标签之间的差异也能直接比较。每个标签页都带一个内置终端，界面支持简体中文和英文。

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

### 在本地审查 PR

侧边栏的 **Pull Requests** 通过 `gh` 列出仓库的 GitHub PR，使用这个仓库自己的 gh 账号（见下一节）。没装 `gh` 时，公开仓库用 GitHub 公开 API 列出。点开一个 PR，GitDiff 把它拉取到本地，用 diff、全文、追溯和文件历史审查，离线也能看。

- 按类型筛选文件（源码、测试、Mock、生成文件、配置、文档），也可以按扩展名或 glob 筛选。规则可以全局设置，也可以按项目设置。
- 逐个文件标记已看，面板上显示审查进度。
- 按 `I` 打开 **PR 详情**：描述、文件类型分布、提交、审查人和 CI 检查。
- 把 PR 检出为新的工作树或本地分支。PR 在远端有新提交或被变基时，顶栏会提示**远端有新提交**。

### 每个仓库一个 gh 账号

GitDiff 通过你用 `gh auth login` 登录的账号读取 PR，每个仓库用自己的账号。默认自动选择：依次尝试仓库 SSH 连接对应的账号、和仓库 owner 同名的账号、gh 的默认账号、其余账号，用第一个能读取 PR 的。GitDiff 不切换 gh 的默认账号，也不保存令牌；选中账号的令牌只交给那一次 `gh` 命令。Pull Requests 里的账号按钮会显示哪些账号能访问这个仓库，也可以手动固定一个。

`origin` 是 fork 时，可以在主项目的 PR（默认）和 fork 自己的 PR 之间切换。本地还没有指向主项目的 remote 时，点一下就能添加。

![主项目 nimbus-dev/nimbus-api 的 PR，用 ada-nimbus 读取；账号菜单显示 gh 默认账号 ada-park 无权访问](docs/screenshots/pr-accounts.png)

设置 → GitHub CLI 显示 gh 是否已安装，以及每个已登录账号：登录是否有效、哪个是 gh 默认账号、令牌存在哪里、有哪些权限。这个页面只读。没装 gh 或没登录时，这里和 Pull Requests 都会给出可复制的命令。

![设置 → GitHub CLI：gh 2.83.0，已登录 ada-park 和 ada-nimbus](docs/screenshots/gh-cli.png)

### Zen 模式

审查时只留下 diff 和文件列表。在列表里切换文件，按 Esc 恢复原来的布局。

![Zen 模式：左边是 limiter.go 的 diff，右边是未提交文件列表](docs/screenshots/zen.png)

### 比较两个标签

在侧边栏或提交图上右键一个标签，选择**与其他标签比较…**，再选另一个标签（默认是紧挨着的上一个）。GitDiff 先从远端拉取这两个标签，再在本地列出它们之间的提交和改动文件，点文件就在 diff 视图里只读查看，同样支持 Zen 模式。本地同名标签指向别处时不会被覆盖：拉取失败，比较的是本地标签，面板上会说明。

### 一键清理分支

侧边栏底部的**清理分支**会先拉取远端，再列出这些分支：已合并进 `main` / `master` 的（包括 Squash 和 Rebase 合并）、超过一段时间没有提交的（3 天到 3 个月可选）、上游已被删除的。`main`、`master`、`develop`、当前分支和其他工作树检出的分支不会出现在列表里。可以连同所在的工作树和远端同名分支一起删除；删掉的本地分支一步就能撤销。

![清理分支对话框：列出已合并、上游已删除和 4 个月未更新的分支，develop 和 main 被跳过](docs/screenshots/branch-cleanup.png)

### 按文件类型暂存

未提交的改动可以按源码、测试、Mock、生成文件、配置、文档筛选，点**暂存筛选文件**只暂存筛选出的文件，其他文件保持原样，让一次提交只解决一件事。文件类型规则在设置 → **文件类型**里修改，和 PR 审查共用，也可以按项目单独设置。

![未提交改动按源码和测试筛选，「暂存筛选文件 (2)」按钮](docs/screenshots/stage-by-type.png)

### 撤销和重做

分支、合并、变基、拣选、还原、重置、标签、贮藏等操作都能撤销和重做。如果仓库在那之后又有变化，撤销会被拒绝，不会覆盖新的改动。

### 更多

- **冲突视图**：在冲突视图里解决合并、变基、拣选的冲突。会删除文件或一次覆盖多个文件的操作，执行前会先确认。
- **删除分支时同时删除远程分支**：远程分支和本地指向同一个提交时，这个选项默认打开。
- **克隆进度**：克隆仓库时显示当前阶段、进度、已下载大小和速度。
- **自动更新**：在后台检查并下载新版本，用项目的签名密钥校验后，经你确认才安装。

### 在编辑器 / IDE 中打开

GitDiff 会检测电脑上安装的编辑器（VS Code、Cursor、Zed、Sublime Text，GoLand、IntelliJ IDEA、WebStorm 等 JetBrains IDE，以及 Xcode……），按项目类型推荐合适的一个，按仓库记住你的选择，并能直接跳到你正在看的那一行。

![工具栏的编辑器菜单，列出 Visual Studio Code、Cursor、Zed、GoLand、WebStorm 和 Sublime Text](docs/screenshots/open-in-editor.png)

### 连接 GitHub 的 SSH

设置 → SSH 连接列出 `~/.ssh/config` 里通往 GitHub 的 Host，以及每个 Host 登录的是哪个账号。不用离开软件就能新增连接：GitDiff 生成密钥（或使用你已有的密钥），把预览过的 Host 块追加到你选的配置文件，再打开 GitHub 的“New SSH key”页面让你粘贴公钥。连接有问题时，会给出对应的修复：收紧私钥权限、改用 443 端口，或核对 GitHub 公布的主机指纹。克隆仓库时可以选用哪个账号的连接，工具栏的**推送账号**随时切换仓库使用的连接；推送被 GitHub 拒绝时，选一个有权限的账号的连接，GitDiff 会把 remote 改过去并重新推送。GitDiff 不保存任何账号信息，也不创建属于自己的文件。

![设置 → SSH 连接：github-personal 和 github-work 两个连接及各自登录的账号](docs/screenshots/ssh-accounts.png)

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
