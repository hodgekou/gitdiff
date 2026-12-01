#!/usr/bin/env bash
# Installs or updates GitDiff from its GitHub releases.
#
#   curl -fsSL https://raw.githubusercontent.com/hodgekou/gitdiff/main/scripts/install.sh | bash
#
# macOS: downloads the Apple silicon disk image (universal before 0.3.3), checks it
# against the release's SHA256SUMS.txt, copies GitDiff.app into /Applications and links
# the `gd` command. Intel Macs can install up to 0.3.1, the last published universal release.
# Windows (Git Bash, MSYS2, Cygwin): downloads the x64 setup program, checks it and runs
# it silently for the current user. Run `bash scripts/install.sh --help` for the options.
#
# The script works with the bash 3.2 that ships with macOS: no associative arrays, no
# `${var,,}`, and no empty arrays under `set -u`.
set -euo pipefail

REPO=hodgekou/gitdiff
BUNDLE_ID=dev.gitdiff.desktop
APP_NAME=GitDiff.app

usage() {
  cat <<'EOF'
Install or update GitDiff from https://github.com/hodgekou/gitdiff/releases

Usage:
  curl -fsSL https://raw.githubusercontent.com/hodgekou/gitdiff/main/scripts/install.sh | bash
  curl -fsSL https://raw.githubusercontent.com/hodgekou/gitdiff/main/scripts/install.sh | bash -s -- --help

Environment variables:
  GITDIFF_VERSION      Release to install, such as v0.1.0 (default: the latest release).
  GITDIFF_INSTALL_DIR  macOS: folder for GitDiff.app (default: /Applications). When the
                       folder is not writable the script uses sudo; when the default
                       folder is not writable and sudo cannot ask for a password, it
                       installs into ~/Applications instead.
  GITDIFF_BIN_DIR      macOS: folder for the `gd` link (default: /usr/local/bin when it
                       is writable, otherwise ~/.local/bin).
  GITDIFF_NO_CLI=1     macOS: do not link the `gd` command. (On Windows the installer
                       always adds `gd` to the user PATH.)
  GITDIFF_SKIP_VERIFY=1  Skip the SHA-256 check against SHA256SUMS.txt. Not recommended.
  GITHUB_TOKEN         Sent to the GitHub API only, to avoid its rate limit for
                       anonymous requests.

Windows: run this from Git Bash, or use the PowerShell installer:
  irm https://raw.githubusercontent.com/hodgekou/gitdiff/main/scripts/install.ps1 | iex
EOF
}

# --- output ---------------------------------------------------------------------------

if [ -t 1 ] && [ -z "${NO_COLOR-}" ] && [ "${TERM-}" != dumb ]; then
  c_bold=$(printf '\033[1m') c_dim=$(printf '\033[2m') c_red=$(printf '\033[31m')
  c_green=$(printf '\033[32m') c_yellow=$(printf '\033[33m') c_blue=$(printf '\033[34m')
  c_reset=$(printf '\033[0m')
else
  c_bold='' c_dim='' c_red='' c_green='' c_yellow='' c_blue='' c_reset=''
fi

step() { printf '%s==>%s %s%s%s\n' "$c_blue" "$c_reset" "$c_bold" "$*" "$c_reset"; }
info() { printf '    %s\n' "$*"; }
note() { printf '    %s%s%s\n' "$c_dim" "$*" "$c_reset"; }
warn() { printf '%swarning:%s %s\n' "$c_yellow" "$c_reset" "$*" >&2; }
ok() { printf '%s==>%s %s%s%s\n' "$c_green" "$c_reset" "$c_bold" "$*" "$c_reset"; }
die() {
  printf '%serror:%s %s\n' "$c_red" "$c_reset" "$*" >&2
  exit 1
}

have() { command -v "$1" >/dev/null 2>&1; }

# --- temporary files and cleanup ------------------------------------------------------

tmp_dir=''
mount_point=''
stage_dir=''
stage_sudo=''
dest_app=''

cleanup() {
  local status=$?
  set +e
  if [ -n "$mount_point" ]; then
    hdiutil detach "$mount_point" -quiet >/dev/null 2>&1 ||
      hdiutil detach "$mount_point" -force -quiet >/dev/null 2>&1
  fi
  if [ -n "$stage_dir" ]; then
    # The previous app is moved into the staging folder just before the new one takes
    # its place. If that second move did not happen, put the previous app back.
    if [ -n "$dest_app" ] && [ ! -e "$dest_app" ] && [ -d "$stage_dir/previous.app" ]; then
      run_maybe_sudo "$stage_sudo" mv "$stage_dir/previous.app" "$dest_app" &&
        warn "Restored the previous $dest_app."
    fi
    run_maybe_sudo "$stage_sudo" rm -rf "$stage_dir"
  fi
  if [ -n "$tmp_dir" ]; then
    rm -rf "$tmp_dir"
  fi
  return "$status"
}

# run_maybe_sudo <"sudo" or ""> <command...>
run_maybe_sudo() {
  local use_sudo=$1
  shift
  if [ -n "$use_sudo" ]; then
    sudo "$@"
  else
    "$@"
  fi
}

# --- downloads ------------------------------------------------------------------------

# Test hooks (not a public interface): read the release JSON from a file and fetch
# assets from another base URL, so the script can be exercised without a release.
release_json_file=${GITDIFF_TEST_RELEASE_JSON-}
download_base=${GITDIFF_TEST_DOWNLOAD_BASE-}

curl_protocols='=https'
if [ -n "$download_base" ]; then
  curl_protocols='=https,file'
fi

download() {
  # download <url> <file>
  curl --proto "$curl_protocols" --fail --silent --show-error --location \
    --retry 3 --connect-timeout 20 --output "$2" "$1" </dev/null
}

fetch_release_json() {
  # fetch_release_json <file>: the release object from the GitHub API.
  local out=$1 url code
  if [ -n "$release_json_file" ]; then
    cp "$release_json_file" "$out"
    return
  fi
  if [ -n "${GITDIFF_VERSION-}" ]; then
    url="https://api.github.com/repos/$REPO/releases/tags/$GITDIFF_VERSION"
  else
    url="https://api.github.com/repos/$REPO/releases/latest"
  fi
  # The token goes to curl on stdin, not on its command line, where other users could
  # see it in the process list.
  if [ -n "${GITHUB_TOKEN-}" ]; then
    code=$(printf 'Authorization: Bearer %s\n' "$GITHUB_TOKEN" |
      curl --proto '=https' --silent --show-error --location --retry 3 --connect-timeout 20 \
        -H 'Accept: application/vnd.github+json' -H @- \
        --output "$out" --write-out '%{http_code}' "$url") || code=000
  else
    code=$(curl --proto '=https' --silent --show-error --location --retry 3 --connect-timeout 20 \
      -H 'Accept: application/vnd.github+json' \
      --output "$out" --write-out '%{http_code}' "$url" </dev/null) || code=000
  fi
  case "$code" in
    200) ;;
    404)
      if [ -n "${GITDIFF_VERSION-}" ]; then
        die "No published release named $GITDIFF_VERSION. See https://github.com/$REPO/releases"
      fi
      die "GitDiff has no published release yet. See https://github.com/$REPO/releases"
      ;;
    403 | 429) die "The GitHub API refused the request (HTTP $code), probably its rate limit. Try again later, or set GITHUB_TOKEN." ;;
    000) die "Could not reach api.github.com. Check your network connection." ;;
    *) die "The GitHub API answered HTTP $code for $url" ;;
  esac
}

# All browser_download_url values of a release, one per line. The JSON may be pretty
# printed or on one line; grep -o finds every match either way. Quotes inside string
# values (the release notes) are escaped as \", so they cannot fake a match.
asset_urls() {
  grep -Eo '"browser_download_url"[[:space:]]*:[[:space:]]*"[^"]+"' "$1" |
    sed -E 's/^"browser_download_url"[[:space:]]*:[[:space:]]*"([^"]+)"$/\1/' |
    grep -E "^https://github\\.com/$REPO/releases/download/[^/]+/[A-Za-z0-9._+-]+\$" || true
}

release_tag() {
  grep -Eo '"tag_name"[[:space:]]*:[[:space:]]*"[^"]+"' "$1" | head -n 1 |
    sed -E 's/^"tag_name"[[:space:]]*:[[:space:]]*"([^"]+)"$/\1/'
}

# pick_asset <urls file> <glob>: the first URL whose file name matches <glob>. Assets
# are matched by pattern, not by version, e.g. GitDiff_0.3.3_aarch64.dmg.
pick_asset() {
  local url
  while IFS= read -r url; do
    # shellcheck disable=SC2254 # $2 is a glob on purpose (always a constant here).
    case "${url##*/}" in
      $2) printf '%s\n' "$url" && return 0 ;;
    esac
  done <"$1"
  return 1
}

# The URL to download from: the release URL, or the same file name under the test base.
source_url() {
  if [ -n "$download_base" ]; then
    printf '%s/%s\n' "${download_base%/}" "${1##*/}"
  else
    printf '%s\n' "$1"
  fi
}

sha256_of() {
  if have sha256sum; then
    sha256sum "$1" | awk '{print $1}'
  elif have shasum; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif have openssl; then
    openssl dgst -sha256 -r "$1" | awk '{print $1}'
  else
    die "No SHA-256 tool found (sha256sum, shasum or openssl)."
  fi
}

# download_verified <urls file> <asset url> <file>: downloads the asset and checks it
# against SHA256SUMS.txt from the same release.
download_verified() {
  local urls=$1 url=$2 file=$3 name sums_url expected actual
  name=${url##*/}
  info "Downloading $name"
  download "$(source_url "$url")" "$file" || die "Download failed: $url"

  if [ "${GITDIFF_SKIP_VERIFY-}" = 1 ]; then
    warn "GITDIFF_SKIP_VERIFY=1: not checking the SHA-256 checksum of $name."
    return
  fi
  sums_url=$(pick_asset "$urls" SHA256SUMS.txt) ||
    die "The release has no SHA256SUMS.txt, so $name cannot be verified. (GITDIFF_SKIP_VERIFY=1 skips the check; not recommended.)"
  download "$(source_url "$sums_url")" "$tmp_dir/SHA256SUMS.txt" || die "Download failed: $sums_url"
  # Lines are "<sha256>  <file name>" (sha256sum format; "*" marks binary mode).
  expected=$(awk -v f="$name" '$2 == f || $2 == "*" f { print tolower($1); exit }' "$tmp_dir/SHA256SUMS.txt")
  printf '%s' "$expected" | grep -Eq '^[0-9a-f]{64}$' ||
    die "SHA256SUMS.txt has no valid checksum for $name."
  actual=$(sha256_of "$file" | tr 'A-F' 'a-f')
  if [ "$actual" != "$expected" ]; then
    die "Checksum mismatch for $name: expected $expected, got $actual. The download is corrupt or was tampered with; nothing was installed."
  fi
  info "SHA-256 verified: $actual"
}

# --- macOS ----------------------------------------------------------------------------

bundle_id_of() {
  /usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$1/Contents/Info.plist" 2>/dev/null || true
}

bundle_version_of() {
  /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$1/Contents/Info.plist" 2>/dev/null || true
}

# PIDs of processes whose executable lives inside the given app bundle. Compared as a
# literal prefix, so a GitDiff started from another location is left alone.
pids_in_bundle() {
  ps -axo pid=,comm= | awk -v prefix="$1/Contents/MacOS/" '
    { pid = $1; sub(/^[[:space:]]*[0-9]+[[:space:]]+/, ""); if (index($0, prefix) == 1) print pid }'
}

# Asks the running GitDiff to quit, the same way as choosing Quit, and waits for it.
# Returns 0 when it was running (and has quit), 1 when it was not running.
quit_running_app() {
  local app=$1 pids i
  pids=$(pids_in_bundle "$app")
  [ -n "$pids" ] || return 1
  step "Quitting the running GitDiff"
  osascript -e "tell application id \"$BUNDLE_ID\" to quit" >/dev/null 2>&1 </dev/null || true
  i=0
  while [ -n "$(pids_in_bundle "$app")" ]; do
    i=$((i + 1))
    [ "$i" -le 20 ] || die "GitDiff is still running. Quit it, then run this installer again."
    sleep 0.5
  done
  return 0
}

can_sudo() {
  have sudo || return 1
  sudo -n true 2>/dev/null && return 0
  # sudo reads the password from the terminal, which works even when this script
  # arrives through a pipe, as long as there is a terminal.
  (: </dev/tty) 2>/dev/null
}

# Sets install_dir and install_sudo.
choose_install_dir() {
  install_sudo=''
  if [ -n "${GITDIFF_INSTALL_DIR-}" ]; then
    install_dir=${GITDIFF_INSTALL_DIR%/}
    [ -n "$install_dir" ] || install_dir=/
    case "$install_dir" in
      /*) ;;
      *) die "GITDIFF_INSTALL_DIR must be an absolute path: $GITDIFF_INSTALL_DIR" ;;
    esac
    if [ ! -d "$install_dir" ]; then
      mkdir -p "$install_dir" 2>/dev/null || die "Cannot create $install_dir."
    fi
    if [ ! -w "$install_dir" ]; then
      can_sudo || die "$install_dir is not writable and sudo is not available."
      install_sudo=sudo
    fi
    return
  fi

  install_dir=/Applications
  if [ -w "$install_dir" ]; then
    return
  fi
  if can_sudo; then
    install_sudo=sudo
    return
  fi
  install_dir=$HOME/Applications
  warn "/Applications is not writable and sudo cannot ask for a password here; installing into $install_dir instead."
  mkdir -p "$install_dir" || die "Cannot create $install_dir."
}

# The last published release with a universal (Apple silicon and Intel) macOS build. Later
# releases ship an Apple silicon disk image only (*_aarch64.dmg).
LAST_INTEL_RELEASE=v0.3.1

# hw.optional.arm64 is 1 on Apple silicon, also when this shell runs under Rosetta
# (where `uname -m` says x86_64).
apple_silicon() {
  [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ]
}

install_macos() {
  local urls=$1 tag=$2 dmg_url dmg app_src new_id install_dir install_sudo was_running=0

  have hdiutil || die "hdiutil not found; this does not look like macOS."
  if apple_silicon; then
    dmg_url=$(pick_asset "$urls" "*_aarch64.dmg") ||
      dmg_url=$(pick_asset "$urls" "*_universal.dmg") ||
      die "Release $tag has no macOS disk image (*_aarch64.dmg or *_universal.dmg)."
  else
    dmg_url=$(pick_asset "$urls" "*_universal.dmg") ||
      die "GitDiff $tag needs a Mac with Apple silicon. The last release for Intel Macs is $LAST_INTEL_RELEASE:
  curl -fsSL https://raw.githubusercontent.com/$REPO/main/scripts/install.sh | GITDIFF_VERSION=$LAST_INTEL_RELEASE bash"
  fi

  step "Downloading GitDiff $tag for macOS"
  dmg=$tmp_dir/${dmg_url##*/}
  download_verified "$urls" "$dmg_url" "$dmg"

  step "Opening the disk image"
  mount_point=$tmp_dir/volume
  mkdir "$mount_point"
  # Output is kept out of the way (newer macOS prints a deprecation notice for hdiutil)
  # and shown only when attaching fails. The image was already checked, so -noverify.
  # The image carries the license as a click-through agreement (MIT). hdiutil declines it
  # under -quiet or with no answer on stdin and cancels the attach, so no -quiet and answer
  # "Y" from a file (a pipe from `yes` would end with SIGPIPE and fail under pipefail).
  printf 'Y\n' >"$tmp_dir/agree"
  if ! hdiutil attach "$dmg" -nobrowse -readonly -noautoopen -noverify -mountpoint "$mount_point" \
    <"$tmp_dir/agree" >"$tmp_dir/hdiutil.log" 2>&1; then
    sed 's/^/    /' "$tmp_dir/hdiutil.log" >&2
    die "Could not open the disk image. (If macOS says \"Resource busy\", unlock the screen and try again.)"
  fi
  app_src=$mount_point/$APP_NAME
  [ -d "$app_src" ] || die "The disk image does not contain $APP_NAME."
  new_id=$(bundle_id_of "$app_src")
  [ "$new_id" = "$BUNDLE_ID" ] || die "The app in the disk image has an unexpected bundle identifier: ${new_id:-none}."
  # Releases are signed ad hoc. A broken signature makes macOS call the app "damaged".
  codesign --verify --deep --strict "$app_src" 2>/dev/null ||
    die "The code signature of the app in the disk image is not valid."

  choose_install_dir
  dest_app=$install_dir/$APP_NAME
  step "Installing into $install_dir"
  if [ -n "$install_sudo" ]; then
    note "$install_dir is not writable by you, so sudo will ask for your password."
  fi

  if [ -e "$dest_app" ] || [ -L "$dest_app" ]; then
    if [ -L "$dest_app" ] || [ ! -d "$dest_app" ] || [ "$(bundle_id_of "$dest_app")" != "$BUNDLE_ID" ]; then
      dest_app=''
      die "$install_dir/$APP_NAME exists but is not GitDiff. Move it away, or set GITDIFF_INSTALL_DIR."
    fi
    info "Replacing GitDiff $(bundle_version_of "$dest_app")"
    if quit_running_app "$dest_app"; then
      was_running=1
    fi
  fi

  # Copy next to the destination first, so the switch is two renames on one volume.
  stage_sudo=$install_sudo
  stage_dir=$(run_maybe_sudo "$install_sudo" mktemp -d "$install_dir/.gitdiff-install.XXXXXX") ||
    die "Cannot write to $install_dir."
  run_maybe_sudo "$install_sudo" ditto "$app_src" "$stage_dir/$APP_NAME" ||
    die "Copying $APP_NAME failed."
  # The app is signed ad hoc, not notarized: without this, Gatekeeper blocks the first
  # launch of an app that carries the quarantine flag.
  run_maybe_sudo "$install_sudo" xattr -dr com.apple.quarantine "$stage_dir/$APP_NAME" 2>/dev/null || true

  if [ -d "$dest_app" ]; then
    run_maybe_sudo "$install_sudo" mv "$dest_app" "$stage_dir/previous.app" ||
      die "Could not move the previous $dest_app aside."
  fi
  run_maybe_sudo "$install_sudo" mv "$stage_dir/$APP_NAME" "$dest_app" ||
    die "Could not move GitDiff into $install_dir."
  info "Installed $dest_app ($(bundle_version_of "$dest_app"))"

  hdiutil detach "$mount_point" -quiet >/dev/null 2>&1 && mount_point=''

  if [ "${GITDIFF_NO_CLI-}" = 1 ]; then
    note "GITDIFF_NO_CLI=1: not linking the gd command."
  else
    link_cli "$dest_app/Contents/Resources/bin/gd"
  fi

  if [ "$was_running" = 1 ]; then
    open "$dest_app" </dev/null || true
  fi
  ok "GitDiff $tag is installed."
  if [ "$was_running" = 0 ]; then
    info "Open it from $install_dir, or run: open \"$dest_app\""
  fi
}

path_has() {
  case ":$PATH:" in
    *":$1:"*) return 0 ;;
    *) return 1 ;;
  esac
}

# A `gd` may only be replaced when it is a symlink to a GitDiff launcher (its script
# mentions GITDIFF_APP) or a dangling symlink; the app's own installer follows the same
# rule. A regular file or another program's link is never touched.
replaceable_gd() {
  [ -L "$1" ] || return 1
  [ -e "$1" ] || return 0
  head -c 4096 "$1" 2>/dev/null | grep -q GITDIFF_APP
}

link_cli() {
  local src=$1 bin_dir link
  step "Linking the gd command"
  if [ ! -x "$src" ]; then
    warn "The app has no gd launcher at $src; skipping the command."
    return
  fi
  if [ -n "${GITDIFF_BIN_DIR-}" ]; then
    bin_dir=${GITDIFF_BIN_DIR%/}
  elif [ -d /usr/local/bin ] && [ -w /usr/local/bin ]; then
    bin_dir=/usr/local/bin
  else
    bin_dir=$HOME/.local/bin
  fi
  mkdir -p "$bin_dir" 2>/dev/null || {
    warn "Cannot create $bin_dir; skipping the gd command."
    return
  }
  link=$bin_dir/gd
  if [ -L "$link" ] && [ "$(readlink "$link")" = "$src" ]; then
    info "Already linked: $link -> $src"
  elif [ -e "$link" ] || [ -L "$link" ]; then
    if replaceable_gd "$link"; then
      ln -sfn "$src" "$link" || {
        warn "Could not update $link."
        return
      }
      info "Updated $link -> $src"
    else
      warn "$link already exists and is not GitDiff's launcher; leaving it alone."
      note "Link it under another name instead, for example:"
      note "  ln -s \"$src\" \"$bin_dir/gdf\""
      return
    fi
  else
    ln -s "$src" "$link" || {
      warn "Could not create $link."
      return
    }
    info "Linked $link -> $src"
  fi
  if ! path_has "$bin_dir"; then
    warn "$bin_dir is not on your PATH. Add this line to ~/.zshrc or ~/.bash_profile:"
    note "  export PATH=\"$bin_dir:\$PATH\""
  fi
  # oh-my-zsh's git plugin defines `alias gd='git diff'`, which hides the command.
  note "Run 'gd' in a repository to open it in GitDiff. (If oh-my-zsh's git plugin aliases gd to 'git diff', add 'unalias gd 2>/dev/null' to the end of ~/.zshrc.)"
}

# --- Windows (Git Bash / MSYS2 / Cygwin) ----------------------------------------------

win_gitdiff_running() {
  have tasklist || return 1
  MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' tasklist /FI "IMAGENAME eq gitdiff.exe" /NH 2>/dev/null </dev/null |
    grep -qi '^gitdiff\.exe'
}

install_windows() {
  local urls=$1 tag=$2 exe_url exe arch status
  arch=${PROCESSOR_ARCHITEW6432:-${PROCESSOR_ARCHITECTURE:-}}
  case "$arch" in
    AMD64 | x86_64 | "") ;;
    ARM64) warn "There is no ARM64 build yet; installing the x64 build, which Windows on ARM runs emulated." ;;
    *) die "GitDiff needs 64-bit Windows (this is $arch)." ;;
  esac
  exe_url=$(pick_asset "$urls" "*_x64-setup.exe") ||
    die "Release $tag has no Windows installer (*_x64-setup.exe)."

  step "Downloading GitDiff $tag for Windows"
  exe=$tmp_dir/${exe_url##*/}
  download_verified "$urls" "$exe_url" "$exe"
  chmod +x "$exe" 2>/dev/null || true

  if [ -n "${GITDIFF_INSTALL_DIR-}" ]; then
    warn "GITDIFF_INSTALL_DIR only applies on macOS; the Windows installer uses its default folder."
  fi
  if [ "${GITDIFF_NO_CLI-}" = 1 ]; then
    warn "GITDIFF_NO_CLI only applies on macOS; the Windows installer always adds gd to the user PATH."
  fi

  # MSYS would rewrite arguments such as "/S" or "/IM" as paths, hence the two variables
  # that switch argument conversion off (Git for Windows and MSYS2) on every call below.
  if win_gitdiff_running; then
    # taskkill without /F asks the window to close, as its close button would. The
    # installer would end the process otherwise.
    step "Closing the running GitDiff"
    MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' taskkill /IM gitdiff.exe >/dev/null 2>&1 </dev/null || true
    local i=0
    while win_gitdiff_running && [ "$i" -lt 20 ]; do
      i=$((i + 1))
      sleep 0.5
    done
  fi

  step "Running the installer"
  note "Silent install for the current user (no administrator rights needed)."
  # /S is NSIS's silent switch.
  status=0
  MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' "$exe" /S </dev/null || status=$?
  [ "$status" = 0 ] || die "The installer failed (exit code $status)."

  ok "GitDiff $tag is installed."
  info "Start it from the Start menu. The installer added the gd command to your user PATH;"
  info "open a new terminal, then run 'gd' in a repository to open it in GitDiff."
}

# --- main -----------------------------------------------------------------------------

main() {
  local os json urls tag
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -h | --help)
        usage
        return 0
        ;;
      *) die "Unknown option: $1 (see --help)" ;;
    esac
  done

  if [ -n "${GITDIFF_VERSION-}" ]; then
    case "$GITDIFF_VERSION" in
      v*) ;;
      *) GITDIFF_VERSION=v$GITDIFF_VERSION ;;
    esac
    printf '%s' "$GITDIFF_VERSION" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' ||
      die "GITDIFF_VERSION should look like v0.1.0, not '$GITDIFF_VERSION'."
  fi

  os=$(uname -s)
  case "$os" in
    Darwin | MINGW* | MSYS* | CYGWIN*) ;;
    Linux)
      die "GitDiff does not have a Linux build yet. It is available for macOS and Windows: https://github.com/$REPO/releases"
      ;;
    *) die "GitDiff is not available for $os yet. It is available for macOS and Windows: https://github.com/$REPO/releases" ;;
  esac

  have curl || die "curl is required."
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' HUP TERM
  tmp_dir=$(mktemp -d 2>/dev/null || mktemp -d -t gitdiff-install) || die "Cannot create a temporary folder."

  step "Looking up the ${GITDIFF_VERSION:-latest} GitDiff release"
  json=$tmp_dir/release.json
  fetch_release_json "$json"
  tag=$(release_tag "$json")
  [ -n "$tag" ] || die "Could not read the release information from GitHub."
  urls=$tmp_dir/assets.txt
  asset_urls "$json" >"$urls"
  info "Release $tag"

  case "$os" in
    Darwin) install_macos "$urls" "$tag" ;;
    *) install_windows "$urls" "$tag" ;;
  esac
}

# Called on the last line, so a download that breaks off midway runs nothing.
main "$@"
