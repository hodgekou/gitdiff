# Installs or updates GitDiff on Windows from its GitHub releases.
#
#   irm https://raw.githubusercontent.com/hodgekou/gitdiff/main/scripts/install.ps1 | iex
#
# Downloads the x64 setup program of the latest release (or of $env:GITDIFF_VERSION,
# such as v0.1.0), checks it against the release's SHA256SUMS.txt and runs it silently.
# The installer installs for the current user, needs no administrator rights and adds
# the `gd` command to the user PATH.
#
# Environment variables:
#   GITDIFF_VERSION        Release to install, such as v0.1.0 (default: the latest).
#   GITDIFF_SKIP_VERIFY=1  Skip the SHA-256 check. Not recommended.
#   GITHUB_TOKEN           Sent to the GitHub API only, to avoid its rate limit.
#
# Works with Windows PowerShell 5.1 and PowerShell 7. Everything runs inside a function
# that is called on the last line, so a download that breaks off midway runs nothing,
# and settings such as $ErrorActionPreference stay local to it.

function Install-GitDiff {
    [CmdletBinding()]
    param()

    $ErrorActionPreference = 'Stop'
    # Invoke-WebRequest's progress bar slows downloads down a lot in Windows PowerShell.
    $ProgressPreference = 'SilentlyContinue'

    $repo = 'hodgekou/gitdiff'
    $releasesPage = "https://github.com/$repo/releases"
    $downloadPrefix = "https://github.com/$repo/releases/download/"

    function Write-Step([string]$Text) { Write-Host '==> ' -ForegroundColor Blue -NoNewline; Write-Host $Text }
    function Write-Info([string]$Text) { Write-Host "    $Text" }
    function Write-Warn([string]$Text) { Write-Host "warning: $Text" -ForegroundColor Yellow }

    # PowerShell 7 on macOS or Linux: $IsWindows exists and is false. Windows PowerShell
    # 5.1 has no $IsWindows, but $env:OS is Windows_NT there.
    if ($env:OS -ne 'Windows_NT') {
        throw "This installer is for Windows. On macOS run: curl -fsSL https://raw.githubusercontent.com/$repo/main/scripts/install.sh | bash"
    }
    if (-not [Environment]::Is64BitOperatingSystem) {
        throw 'GitDiff needs 64-bit Windows.'
    }
    $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    if ($arch -eq 'ARM64') {
        Write-Warn 'There is no ARM64 build yet; installing the x64 build, which Windows on ARM runs emulated.'
    }

    # GitHub accepts TLS 1.2 and later only; Windows PowerShell 5.1 may default to older.
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    $version = $env:GITDIFF_VERSION
    if ($version) {
        if (-not $version.StartsWith('v')) { $version = "v$version" }
        if ($version -notmatch '^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$') {
            throw "GITDIFF_VERSION should look like v0.1.0, not '$($env:GITDIFF_VERSION)'."
        }
    }

    # Test hooks (not a public interface): read the release from a JSON file and fetch the
    # assets from another base URL, so the script can be tried without a release.
    $testReleaseJson = $env:GITDIFF_TEST_RELEASE_JSON
    $testDownloadBase = $env:GITDIFF_TEST_DOWNLOAD_BASE

    $label = if ($version) { $version } else { 'latest' }
    Write-Step "Looking up the $label GitDiff release"
    if ($testReleaseJson) {
        $release = Get-Content -Raw -LiteralPath $testReleaseJson | ConvertFrom-Json
    } else {
        $apiUrl = if ($version) { "https://api.github.com/repos/$repo/releases/tags/$version" } else { "https://api.github.com/repos/$repo/releases/latest" }
        $headers = @{ 'Accept' = 'application/vnd.github+json'; 'User-Agent' = 'gitdiff-installer' }
        if ($env:GITHUB_TOKEN) { $headers['Authorization'] = "Bearer $($env:GITHUB_TOKEN)" }
        try {
            $release = Invoke-RestMethod -Uri $apiUrl -Headers $headers -UseBasicParsing
        } catch {
            $status = $null
            if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
            if ($status -eq 404) {
                if ($version) { throw "No published release named $version. See $releasesPage" }
                throw "GitDiff has no published release yet. See $releasesPage"
            }
            if ($status -eq 403 -or $status -eq 429) {
                throw "The GitHub API refused the request (HTTP $status), probably its rate limit. Try again later, or set `$env:GITHUB_TOKEN."
            }
            throw "Could not get the release information from GitHub: $($_.Exception.Message)"
        }
    }
    $tag = [string]$release.tag_name
    if (-not $tag) { throw 'Could not read the release information from GitHub.' }
    Write-Info "Release $tag"

    # Only assets of this repository's releases are used, matched by name pattern rather
    # than by version (GitDiff_0.1.0_x64-setup.exe).
    $assets = @($release.assets | Where-Object {
            ([string]$_.browser_download_url).StartsWith($downloadPrefix) -and ([string]$_.name) -match '^[A-Za-z0-9._+-]+$'
        })
    $installerAsset = $assets | Where-Object { $_.name -like '*_x64-setup.exe' } | Select-Object -First 1
    if (-not $installerAsset) { throw "Release $tag has no Windows installer (*_x64-setup.exe)." }
    $sumsAsset = $assets | Where-Object { $_.name -eq 'SHA256SUMS.txt' } | Select-Object -First 1

    function Get-SourceUrl($Asset) {
        if ($testDownloadBase) { return $testDownloadBase.TrimEnd('/') + '/' + $Asset.name }
        return [string]$Asset.browser_download_url
    }

    $tmp = Join-Path ([IO.Path]::GetTempPath()) ('gitdiff-install-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tmp | Out-Null
    try {
        $name = [string]$installerAsset.name
        $exe = Join-Path $tmp $name
        Write-Step "Downloading GitDiff $tag for Windows"
        Write-Info "Downloading $name"
        Invoke-WebRequest -Uri (Get-SourceUrl $installerAsset) -OutFile $exe -UseBasicParsing

        if ($env:GITDIFF_SKIP_VERIFY -eq '1') {
            Write-Warn "GITDIFF_SKIP_VERIFY=1: not checking the SHA-256 checksum of $name."
        } else {
            if (-not $sumsAsset) {
                throw "The release has no SHA256SUMS.txt, so $name cannot be verified. (`$env:GITDIFF_SKIP_VERIFY='1' skips the check; not recommended.)"
            }
            $sumsFile = Join-Path $tmp 'SHA256SUMS.txt'
            Invoke-WebRequest -Uri (Get-SourceUrl $sumsAsset) -OutFile $sumsFile -UseBasicParsing
            # Lines are "<sha256>  <file name>" (sha256sum format; "*" marks binary mode).
            $expected = $null
            foreach ($line in Get-Content -LiteralPath $sumsFile) {
                if ($line -match '^([0-9A-Fa-f]{64}) [ *](.+)$' -and $Matches[2].Trim() -ceq $name) {
                    $expected = $Matches[1].ToLowerInvariant()
                    break
                }
            }
            if (-not $expected) { throw "SHA256SUMS.txt has no valid checksum for $name." }
            $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $exe).Hash.ToLowerInvariant()
            if ($actual -ne $expected) {
                throw "Checksum mismatch for ${name}: expected $expected, got $actual. The download is corrupt or was tampered with; nothing was installed."
            }
            Write-Info "SHA-256 verified: $actual"
        }

        # Ask a running GitDiff to close its window, as clicking the close button would.
        # The installer itself would end it otherwise.
        $running = @(Get-Process -Name 'gitdiff' -ErrorAction SilentlyContinue)
        if ($running.Count -gt 0) {
            Write-Step 'Closing the running GitDiff'
            foreach ($p in $running) { [void]$p.CloseMainWindow() }
            foreach ($p in $running) { [void]$p.WaitForExit(10000) }
        }

        Write-Step 'Running the installer'
        Write-Info 'Silent install for the current user (no administrator rights needed).'
        # /S is the NSIS switch for a silent install.
        $proc = Start-Process -FilePath $exe -ArgumentList '/S' -Wait -PassThru
        if ($proc.ExitCode -ne 0) { throw "The installer failed (exit code $($proc.ExitCode))." }
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }

    # The installer added <install folder>\bin to the user PATH. Pick it up in this
    # session too, so `gd` works here without opening a new terminal. Only entries this
    # session lacks are appended; nothing already in $env:Path changes.
    $current = @($env:Path -split ';' | Where-Object { $_ } | ForEach-Object { $_.TrimEnd('\') })
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if ($userPath) {
        foreach ($entry in ($userPath -split ';' | Where-Object { $_ })) {
            if ($current -notcontains $entry.TrimEnd('\')) {
                $env:Path = $env:Path.TrimEnd(';') + ';' + $entry
            }
        }
    }

    Write-Host '==> ' -ForegroundColor Green -NoNewline
    Write-Host "GitDiff $tag is installed."
    Write-Info 'Start it from the Start menu, or run gd in a repository to open it in GitDiff.'
    Write-Info 'Other terminals that were already open need to be restarted to find gd.'
}

Install-GitDiff
