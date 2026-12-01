#!/usr/bin/env bash
# Prints latest.json, the manifest the in-app updater reads from the latest release
# (plugins.updater.endpoints in src-tauri/tauri.conf.json). The release workflow runs it
# once both platforms have uploaded, so the two build jobs never write the same file.
#
# Usage: scripts/updater-manifest.sh <version> <assets dir> <download base url>
#   e.g. scripts/updater-manifest.sh 0.1.2 ./assets \
#          https://github.com/hodgekou/gitdiff/releases/download/v0.1.2
#
# The assets dir must hold exactly one macOS update bundle (*.app.tar.gz) and one Windows
# setup program (*-setup.exe), each with the .sig the Tauri CLI wrote next to it.
set -euo pipefail

version="${1:?usage: $0 <version> <assets dir> <download base url>}"
dir="${2:?usage: $0 <version> <assets dir> <download base url>}"
base="${3:?usage: $0 <version> <assets dir> <download base url>}"
version="${version#v}"
base="${base%/}"

# The one file in $dir matching a glob, by name; fails when there is none or several.
only() {
  local pattern=$1 matches=()
  shopt -s nullglob
  # shellcheck disable=SC2206 # $pattern is a glob on purpose
  matches=("$dir"/$pattern)
  shopt -u nullglob
  if [ "${#matches[@]}" -ne 1 ]; then
    echo "expected exactly one $pattern in $dir, found ${#matches[@]}" >&2
    exit 1
  fi
  basename "${matches[0]}"
}

signature() {
  local sig="$dir/$1.sig"
  if [ ! -s "$sig" ]; then
    echo "missing signature $1.sig: was the release built with TAURI_SIGNING_PRIVATE_KEY?" >&2
    exit 1
  fi
  cat "$sig"
}

mac=$(only '*.app.tar.gz')
win=$(only '*-setup.exe')
mac_sig=$(signature "$mac")
win_sig=$(signature "$win")

# The macOS bundle is Apple silicon only (since 0.3.3). No darwin-x86_64 entry: Intel Macs
# stay on 0.3.1, the last published universal release; their background checks find no update for
# their platform and stay quiet.
jq -n \
  --arg version "$version" \
  --arg date "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --arg notes "Release notes: ${base/\/download\///tag/}" \
  --arg mac_url "$base/$mac" --arg mac_sig "$mac_sig" \
  --arg win_url "$base/$win" --arg win_sig "$win_sig" \
  '{
    version: $version,
    notes: $notes,
    pub_date: $date,
    platforms: {
      "darwin-aarch64": { signature: $mac_sig, url: $mac_url },
      "windows-x86_64": { signature: $win_sig, url: $win_url }
    }
  }'
