#!/usr/bin/env bash
# Prints the release notes for one version: its section of CHANGELOG.md, then how to
# install. The release workflow uses it as the body of the draft release.
#
# Usage: scripts/release-notes.sh <version>     e.g. scripts/release-notes.sh 0.1.0
set -euo pipefail

version="${1:?usage: $0 <version>}"
version="${version#v}"
cd "$(dirname "$0")/.."

# The lines between this version's heading and the next heading, or the link
# definitions at the end of the file.
section=$(awk -v heading="## [$version]" '
  index($0, heading) == 1 { printing = 1; next }
  printing && (/^## \[/ || /^\[.*\]: /) { exit }
  printing { print }
' CHANGELOG.md)

if [ -z "$(printf '%s' "$section" | tr -d '[:space:]')" ]; then
  echo "CHANGELOG.md has no section for $version" >&2
  exit 1
fi

# Trim leading and trailing blank lines.
printf '%s\n' "$section" | awk 'NF { found = 1 } found' | awk '
  { lines[NR] = $0 } NF { last = NR }
  END { for (i = 1; i <= last; i++) print lines[i] }'

cat <<NOTES

## Install

**macOS** (Apple silicon), in Terminal:

\`\`\`sh
curl -fsSL https://raw.githubusercontent.com/hodgekou/gitdiff/main/scripts/install.sh | bash
\`\`\`

**Windows** (x64), in PowerShell:

\`\`\`powershell
irm https://raw.githubusercontent.com/hodgekou/gitdiff/main/scripts/install.ps1 | iex
\`\`\`

Both scripts download the installer from this release, check it against \`SHA256SUMS.txt\` and install it. On macOS the script also links the \`gd\` command; on Windows the installer adds it to the user \`PATH\`. Set \`GITDIFF_VERSION=v$version\` to install this version rather than the latest one.

### Manual download

- **macOS** (Apple silicon): \`GitDiff_${version}_aarch64.dmg\`. Open it and drag GitDiff to Applications. The app is not signed with an Apple Developer ID, so macOS blocks the first launch: open it once, then choose **Open Anyway** in **System Settings > Privacy & Security**. \`xattr -dr com.apple.quarantine /Applications/GitDiff.app\` in Terminal does the same. To get the \`gd\` command, use **Settings > Install gd command** in the app.
- **Windows**: \`GitDiff_${version}_x64-setup.exe\` (per-user install, no administrator rights; adds \`gd\` to \`PATH\`) or \`GitDiff_${version}_x64_en-US.msi\`. The installers are not code-signed, so SmartScreen may warn: choose **More info > Run anyway**.

Check a download with \`shasum -a 256 -c SHA256SUMS.txt --ignore-missing\` (macOS) or \`Get-FileHash <file>\` (PowerShell) against \`SHA256SUMS.txt\`.
NOTES
