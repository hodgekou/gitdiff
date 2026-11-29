#!/bin/sh
# Install the `gd` command-line launcher by symlinking it onto your PATH.
#
#   scripts/install-cli.sh               install to /usr/local/bin (asks before sudo) or ~/.local/bin
#   scripts/install-cli.sh --user        install to ~/.local/bin
#   scripts/install-cli.sh --name gdf    install under another name (e.g. if `gd` is taken)
#   scripts/install-cli.sh --repo        link this checkout's bin/gd instead of the installed app's
#   scripts/install-cli.sh --uninstall   remove the symlink again
#
# By default the launcher bundled in an installed GitDiff.app is linked
# (GitDiff.app/Contents/Resources/bin/gd, same as the in-app "install command line
# tool" action); without an installed app, this checkout's bin/gd is used.

set -eu

name=gd
mode=auto
uninstall=0
from_repo=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --user) mode=user ;;
    --system) mode=system ;;
    --uninstall) uninstall=1 ;;
    --repo) from_repo=1 ;;
    --name)
      [ "$#" -ge 2 ] || { echo "--name 需要一个参数" >&2; exit 2; }
      name=$2
      shift
      ;;
    -h | --help)
      sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "未知参数：$1" >&2
      exit 2
      ;;
  esac
  shift
done

case "$name" in
  "" | */* | .* | -*)
    echo "非法的命令名：$name" >&2
    exit 2
    ;;
esac

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
repo_src=$(CDPATH='' cd -- "$script_dir/../bin" && pwd -P)/gd

# Launchers bundled in installed apps (macOS).
bundled_1=/Applications/GitDiff.app/Contents/Resources/bin/gd
bundled_2=$HOME/Applications/GitDiff.app/Contents/Resources/bin/gd

src=
if [ "$from_repo" -eq 0 ] && [ "$(uname -s)" = Darwin ]; then
  for candidate in "$bundled_1" "$bundled_2"; do
    if [ -x "$candidate" ]; then
      src=$candidate
      break
    fi
  done
fi
if [ -z "$src" ]; then
  src=$repo_src
  [ -f "$src" ] || { echo "找不到 $src" >&2; exit 1; }
  chmod +x "$src"
fi

system_dir=/usr/local/bin
user_dir=$HOME/.local/bin

ask() {
  # ask "question" -> 0 for yes
  printf '%s [y/N] ' "$1"
  read -r answer </dev/tty || answer=
  case "$answer" in
    y | Y | yes | YES) return 0 ;;
    *) return 1 ;;
  esac
}

in_path() {
  case ":$PATH:" in
    *":$1:"*) return 0 ;;
    *) return 1 ;;
  esac
}

link_into() {
  # link_into <dir> [sudo]
  dest=$1/$name
  if [ -e "$dest" ] || [ -L "$dest" ]; then
    if [ -L "$dest" ] && [ "$(readlink "$dest")" = "$src" ]; then
      echo "已安装：$dest -> $src"
      return 0
    fi
    if ! ask "$dest 已存在，是否覆盖？"; then
      echo "已取消。可以用 --name 指定其他命令名。"
      exit 1
    fi
  fi
  if [ "${2-}" = sudo ]; then
    sudo mkdir -p "$1"
    sudo ln -sfn "$src" "$dest"
  else
    mkdir -p "$1"
    ln -sfn "$src" "$dest"
  fi
  echo "已安装：$dest -> $src"
}

is_ours() {
  # is_ours <symlink target>: one of the launchers this script could have linked.
  for candidate in "$repo_src" "$bundled_1" "$bundled_2"; do
    [ "$1" = "$candidate" ] && return 0
  done
  return 1
}

remove_from() {
  dest=$1/$name
  if [ -L "$dest" ] && is_ours "$(readlink "$dest")"; then
    if [ -w "$1" ]; then rm -f "$dest"; else sudo rm -f "$dest"; fi
    echo "已删除：$dest"
  fi
}

if [ "$uninstall" -eq 1 ]; then
  remove_from "$system_dir"
  remove_from "$user_dir"
  exit 0
fi

installed_dir=
if [ "$mode" != user ]; then
  if [ -d "$system_dir" ] && [ -w "$system_dir" ]; then
    link_into "$system_dir"
    installed_dir=$system_dir
  elif [ "$mode" = system ] || ask "安装到 $system_dir 需要管理员权限（sudo），是否继续？（选 N 则安装到 $user_dir）"; then
    link_into "$system_dir" sudo
    installed_dir=$system_dir
  fi
fi
if [ -z "$installed_dir" ]; then
  link_into "$user_dir"
  installed_dir=$user_dir
fi

if ! in_path "$installed_dir"; then
  echo
  echo "提示：$installed_dir 不在 PATH 中。请把下面这行加入 ~/.zshrc 或 ~/.bashrc："
  echo "  export PATH=\"$installed_dir:\$PATH\""
fi

# oh-my-zsh's git plugin defines `alias gd='git diff'`, which shadows the command.
if [ "$name" = gd ]; then
  echo
  echo "注意：如果你使用 oh-my-zsh 的 git 插件，它定义了 alias gd='git diff'，会遮住这个命令。"
  echo "  可以在 ~/.zshrc 末尾加上 'unalias gd 2>/dev/null'，或用 --name 安装成其他名字。"
fi

echo
echo "用法：在任意目录执行 '$name' 或 '$name <路径>' 即可用 GitDiff 打开。"
