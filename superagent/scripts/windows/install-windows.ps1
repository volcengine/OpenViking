# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

# OpenViking SuperAgent installer for Windows x64. The steps and the words are scripts/install.sh's:
# verify, unpack, self-check, install, then say what comes next.
#
#   .\install-windows.ps1 -File superagent-<version>-win32-x64.zip
#   .\install-windows.ps1 -File <zip> -Destination D:\superagent-test   # isolated copy
#
# The default install uses the POSIX layout under ~\.ov-superagent: releases\<version>,
# the `current` link, the `rollback` link, bin\ov-superagent.cmd, and ~\.ov-superagent\bin on the
# user PATH. -Destination instead installs exactly into that new directory and
# changes nothing else, which is what side-by-side testing and CI use.
#
# With no -File, download from the Windows channel (checksum required).
#   irm https://openviking.ai/superagent/install.ps1 | iex
#   irm https://ovrelease.tos-cn-beijing.volces.com/superagent/install.ps1 | iex
# The channel is published to the TOS bucket and to GitHub Releases: both are
# asked for the latest version at once and the first to answer names it, both
# start downloading that package for a few seconds and the faster one serves
# it, and the other serves the same version when that download fails.
# Options: -File <zip>, -Version <version>, -DownloadBase <url>,
# -Destination <dir>, -Lang <zh|en>, -NoSetup.
# OV_SUPERAGENT_VERSION and OV_SUPERAGENT_DOWNLOAD_BASE also work with irm | iex.
# OpenViking SuperAgent's home is HOME when it is set, otherwise the profile, as ov-superagent itself
# resolves it; bin\ov-superagent.cmd finds its .ov-superagent directory instead of guessing one.
# Environment: OV_SUPERAGENT_LANG picks the language, NO_COLOR turns the colours off,
# OV_SUPERAGENT_HOME overrides the installer destination for tests only,
# OV_SUPERAGENT_GITHUB_BASE overrides the GitHub Releases location,
# OV_SUPERAGENT_SOURCE (tos or github) names the source to ask first for the
# latest version and to prefer when both are equally fast,
# OV_SUPERAGENT_RESOLVE_URL overrides the version query that counts the install
# (empty skips it); DO_NOT_TRACK (any value but empty or 0) skips it too.
[CmdletBinding()]
param(
    [string]$File,
    [string]$Version = $env:OV_SUPERAGENT_VERSION,
    [string]$DownloadBase = $env:OV_SUPERAGENT_DOWNLOAD_BASE,
    [string]$Destination,
    [ValidateSet('', 'zh', 'en')][string]$Lang,
    [switch]$NoSetup
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$Platform = 'win32-x64'
$Isolated = [bool]$Destination

# ---- Home, language, colour ------------------------------------------------
# Match OpenViking SuperAgent's platform homeDir(): HOME first, then USERPROFILE on Windows.
# Node's os.homedir() itself uses USERPROFILE on Windows, not HOME.
# OV_SUPERAGENT_HOME is an installer fixture override; it is not a runtime home setting.
$HomeBase = if ($env:HOME) { $env:HOME } elseif ($env:USERPROFILE) { $env:USERPROFILE } else { [Environment]::GetFolderPath('UserProfile') }
$HomeBase = [IO.Path]::GetFullPath($HomeBase)
$SuperAgentHome = if ($env:OV_SUPERAGENT_HOME) { $env:OV_SUPERAGENT_HOME } else { Join-Path $HomeBase '.ov-superagent' }
$SuperAgentHome = [IO.Path]::GetFullPath($SuperAgentHome)

# A .ps1 run with & shares this process's environment, so the terminal that runs
# the installer can use ov-superagent as soon as it returns. OV_SUPERAGENT_HOME keeps the tests off
# the real profile's PATH; the persistent write is Windows-only.
$SessionPath = -not $Isolated
$PersistPath = -not $Isolated -and -not $env:OV_SUPERAGENT_HOME -and $env:OS -eq 'Windows_NT'

# Chinese or English, as the ov-superagent command picks it (packages/cli/src/i18n.mjs):
# -Lang or OV_SUPERAGENT_LANG, else what setup saved, else Chinese.
$UI = $Lang
if (-not $UI) { $UI = $env:OV_SUPERAGENT_LANG }
if ($UI -notin @('zh', 'en')) { $UI = '' }
if (-not $UI) {
    $saved = Join-Path $SuperAgentHome 'language'
    if (Test-Path -LiteralPath $saved) {
        $text = Get-Content -LiteralPath $saved -Raw -ErrorAction SilentlyContinue
        if ($text) { $text = $text.Trim() }
        if ($text -in @('zh', 'en')) { $UI = $text }
    }
}
if (-not $UI) { $UI = 'zh' }
# M <Chinese> <English> prints the one in use.
function M([string]$zh, [string]$en) { if ($UI -eq 'en') { return $en } return $zh }

$ESC = [char]27
$Check = [char]0x2714
$Cross = [char]0x2716
$Arrow = [char]0x203A
$Bang = [char]0x26A0

# Colour and motion only on a terminal; piped output stays plain lines.
$Fancy = 0
if (-not $env:NO_COLOR -and -not [Console]::IsOutputRedirected -and -not [Console]::IsErrorRedirected) {
    try {
        if (-not ('SuperAgentConsole.Api' -as [type])) {
            Add-Type -Namespace SuperAgentConsole -Name Api -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError = true)]
public static extern IntPtr GetStdHandle(int handle);
[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool GetConsoleMode(IntPtr handle, out uint mode);
[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool SetConsoleMode(IntPtr handle, uint mode);
'@
        }
        $handle = [SuperAgentConsole.Api]::GetStdHandle(-11)
        $mode = [uint32]0
        if ([SuperAgentConsole.Api]::GetConsoleMode($handle, [ref]$mode)) {
            # ENABLE_VIRTUAL_TERMINAL_PROCESSING: the colours install.sh uses too.
            $virtual = $mode -bor 0x0004
            if ([SuperAgentConsole.Api]::SetConsoleMode($handle, $virtual)) { $Fancy = 1 }
        }
    } catch { $Fancy = 0 }
}
if ($Fancy) {
    $RESET = "$ESC[0m"; $BOLD = "$ESC[1m"; $DIM = "$ESC[2m"
    $PINK = "$ESC[38;5;213m"; $VIOLET = "$ESC[38;5;177m"; $LILAC = "$ESC[38;5;141m"; $SKY = "$ESC[38;5;117m"
    $GRAY = "$ESC[38;5;244m"; $GREEN = "$ESC[38;5;114m"; $YELLOW = "$ESC[38;5;221m"; $RED = "$ESC[38;5;203m"
} else {
    $RESET = ''; $BOLD = ''; $DIM = ''; $PINK = ''; $VIOLET = ''; $LILAC = ''; $SKY = ''
    $GRAY = ''; $GREEN = ''; $YELLOW = ''; $RED = ''
}
$PreviousEncoding = $null
if ($Fancy) {
    try { $PreviousEncoding = [Console]::OutputEncoding; [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { $PreviousEncoding = $null }
}

# ---- Output ---------------------------------------------------------------
# Everything goes to stderr, as install.sh does, so stdout stays free.
# Get-FileHash is missing when Windows PowerShell 5.1 starts from pwsh with
# PowerShell 7's PSModulePath, so hash through .NET.
function Get-Sha256([string]$path) {
    $stream = [IO.File]::OpenRead($path)
    try { return ([BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($stream))).Replace('-', '') }
    finally { $stream.Dispose() }
}
function Say([string]$text) { [Console]::Error.WriteLine($text) }
function Ok([string]$text) { if ($Fancy) { Say "  ${GREEN}$Check${RESET} $text" } else { Say $text } }
function Note([string]$text) { if ($Fancy) { Say "  ${GRAY}$Arrow${RESET} $text" } else { Say $text } }
function Warn([string]$text) { if ($Fancy) { Say "  ${YELLOW}$Bang${RESET} $text" } else { Say $text } }

# Mutable state also works when invoked as a scriptblock (irm with options).
$InstallerState = @{}
$InstallerState.DownloadDir = ''
$InstallerState.Stage = ''
$InstallerState.Lock = ''
$InstallerState.Lease = $null
$InstallerState.Finished = $false
function Cleanup {
    if ($InstallerState.Finished) { return }
    $InstallerState.Finished = $true
    if ($Fancy) { [Console]::Error.Write("$ESC[?25h") }
    if ($PreviousEncoding) { try { [Console]::OutputEncoding = $PreviousEncoding } catch { } }
    if ($InstallerState.DownloadDir -and (Test-Path -LiteralPath $InstallerState.DownloadDir)) { Remove-Item -LiteralPath $InstallerState.DownloadDir -Recurse -Force -ErrorAction SilentlyContinue }
    if ($InstallerState.Stage -and (Test-Path -LiteralPath $InstallerState.Stage)) { Remove-Item -LiteralPath $InstallerState.Stage -Recurse -Force -ErrorAction SilentlyContinue }
    if ($InstallerState.Lease) { try { Stop-Job -Job $InstallerState.Lease; Remove-Job -Job $InstallerState.Lease -Force } catch { } }
    if ($InstallerState.Lock -and [IO.Directory]::Exists($InstallerState.Lock)) { try { [IO.Directory]::Delete($InstallerState.Lock) } catch { } }
}
function Die([string]$message) {
    $failed = M 'OpenViking SuperAgent 安装失败：' 'OpenViking SuperAgent install failed: '
    if ($Fancy) { Say "  ${RED}$Cross${RESET} $failed$message" } else { Say "$failed$message" }
    Cleanup
    throw "$failed$message"
}

# ~ for the home directory, so paths stay short.
function Short([string]$path) {
    if ($path -and $path.StartsWith($HomeBase, [StringComparison]::OrdinalIgnoreCase)) { return '~' + $path.Substring($HomeBase.Length) }
    return $path
}

# Safety net for machines that ran a pre-release build (.vika, .ovsa or
# .superagent under the home). Nothing is migrated and no legacy data is
# deleted: this only deletes the old pm2 apps and disables the old Startup
# entry so they do not run next to the new install. Best effort; it never fails
# the install, and does nothing when no legacy install is found.
# OV_SUPERAGENT_LEGACY_ROOT points the search at a test fixture.
function Stop-LegacyInstances([string]$root, [string]$startupDir) {
    foreach ($legacyName in @('vika', 'ovsa', 'superagent')) {
        try {
            $legacyHome = Join-Path $root ".$legacyName"
            if (-not (Test-Path -LiteralPath $legacyHome -PathType Container)) { continue }
            Note (M "发现旧版安装 $(Short $legacyHome)：停止它的进程和开机自启（数据保留，不迁移）" "found a legacy install at $(Short $legacyHome): stopping its processes and autostart (its data is kept, not migrated)")
            if ($startupDir) {
                $entry = Join-Path $startupDir "$legacyName-autostart.vbs"
                if ((Test-Path -LiteralPath $entry) -and ($legacyName -ne 'superagent' -or (Get-Content -LiteralPath $entry -Raw) -match '\\\.superagent\\')) {
                    Move-Item -LiteralPath $entry -Destination "$entry.disabled" -Force -ErrorAction SilentlyContinue
                }
            }
            $pm2Home = Join-Path $legacyHome 'pm2'
            if (-not (Test-Path -LiteralPath $pm2Home -PathType Container)) { continue }
            $pm2 = $null
            $candidates = @(Join-Path (Join-Path $legacyHome 'current') 'bin\pm2.cmd')
            $releases = Join-Path $legacyHome 'releases'
            if (Test-Path -LiteralPath $releases) {
                $candidates += @(Get-ChildItem -LiteralPath $releases -Directory -ErrorAction SilentlyContinue | ForEach-Object { Join-Path $_.FullName 'bin\pm2.cmd' })
            }
            foreach ($candidate in $candidates) { if (Test-Path -LiteralPath $candidate -PathType Leaf) { $pm2 = $candidate; break } }
            if (-not $pm2) { $found = Get-Command pm2 -ErrorAction SilentlyContinue | Select-Object -First 1; if ($found) { $pm2 = $found.Source } }
            if (-not $pm2) { continue }
            $savedPm2Home = $env:PM2_HOME
            $env:PM2_HOME = $pm2Home
            try {
                $listed = (& $pm2 jlist 2>$null) -join ''
                $apps = @([regex]::Matches([string]$listed, '"name":"((?:vika|ovsa|superagent)-[A-Za-z0-9._-]*)"') | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique)
                foreach ($app in $apps) { & $pm2 delete $app 2>$null | Out-Null }
            } finally { $env:PM2_HOME = $savedPm2Home }
        } catch { }
    }
}

function Header([string]$what) {
    if ($Fancy) {
        Say ''
        Say "  ${BOLD}${PINK}Open${VIOLET}Viking ${LILAC}Super${SKY}Agent${RESET}  ${GRAY}$(M '安装' 'Installing') $what · $Platform${RESET}"
        Say ''
    } else {
        Say (M "安装 OpenViking SuperAgent $what（$Platform）" "Installing OpenViking SuperAgent $what ($Platform)")
    }
}

# ---- Spinner --------------------------------------------------------------
$SpinFrames = @([char]0x280B, [char]0x2819, [char]0x2839, [char]0x2838, [char]0x283C, [char]0x2834, [char]0x2826, [char]0x2827, [char]0x2807, [char]0x280F)
$InstallerState.SpinShown = $false
function Spin([string]$label, [int]$step = 1) {
    if (-not $Fancy) { return }
    if (-not $InstallerState.SpinShown) { [Console]::Error.Write("$ESC[?25l"); $InstallerState.SpinShown = $true }
    $frame = $SpinFrames[$step % $SpinFrames.Count]
    [Console]::Error.Write("`r$ESC[2K  $VIOLET$frame$RESET $label")
}
function SpinDone {
    if (-not $Fancy -or -not $InstallerState.SpinShown) { return }
    [Console]::Error.Write("`r$ESC[2K$ESC[?25h")
    $InstallerState.SpinShown = $false
}

# ---- Files ----------------------------------------------------------------
# Runs a command without letting its stderr become a terminating error.
function Invoke-Native([string]$exe, [string[]]$arguments) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $out = & $exe @arguments 2>&1
        return [pscustomobject]@{ Code = $LASTEXITCODE; Output = @($out) }
    } catch {
        return [pscustomobject]@{ Code = 1; Output = @($_.Exception.Message) }
    } finally { $ErrorActionPreference = $previous }
}

# The release runs its own Node: runtime\node.exe in a Windows package,
# node/bin/node in a POSIX-shaped one.
function Get-BundledNode([string]$root) {
    foreach ($relative in @(@('runtime', 'node.exe'), @('node', 'bin', 'node.exe'), @('node', 'bin', 'node'), @('runtime', 'node'))) {
        $candidate = [IO.Path]::Combine([string[]](@($root) + $relative))
        if (Test-Path -LiteralPath $candidate) { return $candidate }
    }
    return $null
}

# What the package declares about itself. A release installed from the preview
# channel named this file windows-preview.json; Update-PreviousReleases renames
# it, so this fallback only covers a directory the rename could not reach.
function Get-MetadataPath([string]$root) {
    foreach ($name in @('release.json', 'windows-preview.json')) {
        $candidate = Join-Path $root $name
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
    }
    return $null
}
function Read-Metadata([string]$root) {
    $file = Get-MetadataPath $root
    if (-not $file) { return $null }
    try { return Get-Content -LiteralPath $file -Raw | ConvertFrom-Json } catch { return $null }
}

# Directory.Move refuses an existing destination, including one created
# concurrently. Freshly extracted executables can stay briefly locked (antivirus
# scan, the check process exiting), so retry before giving up.
function Move-Into([string]$from, [string]$to) {
    for ($attempt = 1; ; $attempt++) {
        try { [IO.Directory]::Move($from, $to); return }
        catch [System.UnauthorizedAccessException], [System.IO.IOException] {
            if ((Test-Path -LiteralPath $to) -or $attempt -ge 20) { throw }
            Start-Sleep -Milliseconds 500
        }
    }
}

# A directory link, or a file holding the path when links are not available.
# New-Item can report success without creating anything on a volume that has no
# junctions, so the link is checked before it is trusted.
function New-Link([string]$path, [string]$value, [switch]$AsFile) {
    if (Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue) { throw "Link already exists: $path" }
    if (-not $AsFile) {
        try {
            New-Item -ItemType Junction -Path $path -Value $value -ErrorAction Stop | Out-Null
            if ((Get-Link $path) -eq [IO.Path]::GetFullPath($value)) { return }
        } catch { }
        # Remove only our partially created link, never a real directory.
        Remove-Link $path
    }
    Set-Content -LiteralPath $path -Value $value
    if ((Get-Link $path) -ne [IO.Path]::GetFullPath($value)) { throw "Cannot verify link: $path" }
}
function Move-Link([string]$from, [string]$to) {
    $item = Get-Item -LiteralPath $from -Force -ErrorAction Stop
    if ($item.PSIsContainer) { [IO.Directory]::Move($from, $to) }
    else { [IO.File]::Move($from, $to) }
}
# Prepare all links before changing either public name. Renames are individually
# atomic, not the whole transaction. Preserve backups if recovery itself fails.
function Switch-ReleaseLinks([string]$current, [string]$rollback, [string]$value, [string]$previous, [switch]$AsFile) {
    $id = [guid]::NewGuid().ToString('N')
    $changes = @([pscustomobject]@{ Path=$current; Value=$value; New="$current.new-$id"; Backup="$current.old-$id"; Saved=$false; Installed=$false })
    if ($previous) {
        $changes += [pscustomobject]@{ Path=$rollback; Value=$previous; New="$rollback.new-$id"; Backup="$rollback.old-$id"; Saved=$false; Installed=$false }
    }
    try {
        foreach ($change in $changes) {
            $existing = Get-Item -LiteralPath $change.Path -Force -ErrorAction SilentlyContinue
            if ($existing -and $existing.PSIsContainer -and -not $existing.LinkType) {
                throw "Refusing to replace a real directory: $($change.Path)"
            }
            New-Link $change.New $change.Value -AsFile:$AsFile
        }
        foreach ($change in $changes) {
            if (Get-Item -LiteralPath $change.Path -Force -ErrorAction SilentlyContinue) {
                Move-Link $change.Path $change.Backup
                $change.Saved = $true
            }
            Move-Link $change.New $change.Path
            $change.Installed = $true
        }
    } catch {
        $failure = $_.Exception.Message
        $recovery = @()
        for ($i = $changes.Count - 1; $i -ge 0; $i--) {
            $change = $changes[$i]
            try {
                if ($change.Installed) { Remove-Link $change.Path }
                if ($change.Saved) { Move-Link $change.Backup $change.Path }
            } catch { $recovery += "Restore $($change.Backup) to $($change.Path): $($_.Exception.Message)" }
        }
        if ($recovery.Count) { throw "$failure; recovery incomplete; preserve backups: $($recovery -join '; ')" }
        throw $failure
    } finally {
        foreach ($change in $changes) {
            try { Remove-Link $change.New } catch { Warn "Temporary link retained: $($change.New)" }
        }
    }
    foreach ($change in $changes) {
        try { Remove-Link $change.Backup } catch { Warn "Previous link retained: $($change.Backup)" }
    }
}
function Get-Link([string]$path) {
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    $item = Get-Item -LiteralPath $path -Force
    if ($item.LinkType) {
        $value = @($item.Target)[0]
        if ($value) { return [IO.Path]::GetFullPath($value) }
    }
    if ($item.PSIsContainer) { return $item.FullName }
    $text = Get-Content -LiteralPath $path -Raw
    if ($text) { return $text.Trim() }
    return $null
}
# Remove-Item -Recurse follows a directory link and deletes its target, so a
# link goes through Directory::Delete; real directories are never removed here.
function Remove-Link([string]$path) {
    $item = Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
    if (-not $item) { return }
    if ($item.LinkType) {
        if ($item.PSIsContainer) { [IO.Directory]::Delete($path) }
        else { [IO.File]::Delete($path) }
        return
    }
    if ($item.PSIsContainer) { throw "Refusing to remove a real directory: $path" }
    [IO.File]::Delete($path)
}

function Assert-Version([string]$version) {
    if ($version -notmatch '^[0-9A-Za-z][0-9A-Za-z._-]*$' -or $version.EndsWith('.') -or
        $version -match '^(?i:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)') {
        throw "Invalid release version: $version"
    }
}
function Release-Path([string]$root, [string]$version) {
    Assert-Version $version
    $root = [IO.Path]::GetFullPath($root)
    $candidate = [IO.Path]::GetFullPath((Join-Path $root $version))
    if (-not [string]::Equals([IO.Path]::GetDirectoryName($candidate), $root, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Release escapes releases directory: $version"
    }
    $existing = Get-Item -LiteralPath $candidate -Force -ErrorAction SilentlyContinue
    if ($existing -and (($existing.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)) {
        throw "Refusing a linked release directory: $candidate"
    }
    return $candidate
}

# Extracts the whole package, rejecting traversal, ADS, absolute paths and
# symlinks before anything is written.
function Expand-Package([string]$archivePath, [string]$stageDir) {
    $label = M '解压' 'Unpacking'
    $zip = [IO.Compression.ZipFile]::OpenRead($archivePath)
    try {
        $prefix = $stageDir + [IO.Path]::DirectorySeparatorChar
        $entries = $zip.Entries
        $total = $entries.Count
        $index = 0
        foreach ($entry in $entries) {
            $index++
            if ($entry.FullName.Contains(':') -or [IO.Path]::IsPathRooted($entry.FullName) -or
                (($entry.ExternalAttributes -shr 16) -band 0xF000) -eq 0xA000) {
                throw (M '安装包里有不安全的条目' 'Unsafe ZIP entry')
            }
            $entryPath = [IO.Path]::GetFullPath((Join-Path $stageDir $entry.FullName))
            if (-not $entryPath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
                throw (M '安装包里的路径跑到了目标目录外面' 'ZIP path escapes destination')
            }
            if ($entry.FullName.EndsWith('/') -or $entry.FullName.EndsWith('\') -or -not $entry.Name) {
                [void][IO.Directory]::CreateDirectory($entryPath)
            } else {
                [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($entryPath))
                $source = $entry.Open()
                try {
                    $target = [IO.File]::Create($entryPath)
                    try { $source.CopyTo($target) } finally { $target.Dispose() }
                } finally { $source.Dispose() }
            }
            if (($index % 20) -eq 0 -or $index -eq $total) { Spin "$label  $index / $total" $index }
        }
    } finally { $zip.Dispose() }
    SpinDone
}

# The package's own runtime must start before anything points at it: a CPU or
# system-library mismatch surfaces here and an existing install is untouched.
function Test-Release([string]$root) {
    $check = Join-Path $root 'superagent.ps1'
    if (Test-Path -LiteralPath $check) {
        $global:LASTEXITCODE = 0
        # irm | iex works under the default Windows execution policy too.
        # Keep PSScriptRoot intact in the package check, without changing the
        # caller's policy or requiring a globally installed PowerShell 7.
        $hostExe = (Get-Process -Id $PID).Path
        & $hostExe -NoProfile -ExecutionPolicy Bypass -File $check -Action check
        if ($LASTEXITCODE -ne 0) {
            throw "superagent.ps1 -Action check exited $LASTEXITCODE"
        }
        return
    }
    $node = Get-BundledNode $root
    if (-not $node) { throw (M '安装包里没有自带的 Node' 'the package has no bundled Node') }
    $ran = Invoke-Native $node @('--version')
    if ($ran.Code -ne 0) { throw ([string]::Join(' ', @($ran.Output))) }
    $ran = Invoke-Native $node @([IO.Path]::Combine($root, 'packages', 'cli', 'bin', 'ov-superagent.mjs'), '--version')
    if ($ran.Code -ne 0) { throw ([string]::Join(' ', @($ran.Output))) }
}

# When setup is skipped, check the existing OpenViking connection. This package
# does not carry OpenViking, so report a failure without aborting installation.
function Test-OpenViking([string]$root) {
    $node = Get-BundledNode $root
    $script = [IO.Path]::Combine($root, 'packages', 'cli', 'src', 'check-ov.mjs')
    if (-not $node -or -not (Test-Path -LiteralPath $script)) { return }
    $previousLang = $env:OV_SUPERAGENT_LANG
    $env:OV_SUPERAGENT_LANG = $UI
    try { $result = Invoke-Native $node @($script) }
    finally {
        if ($previousLang) { $env:OV_SUPERAGENT_LANG = $previousLang } else { Remove-Item Env:\OV_SUPERAGENT_LANG -ErrorAction SilentlyContinue }
    }
    if ($result.Code -eq 0) {
        Ok (M 'OpenViking 已就绪' 'OpenViking is ready')
        return
    }
    Warn (M 'OpenViking 检查未通过：装完按 docs\windows-package.md 配置连接' 'OpenViking check failed: connect a service as docs\windows-package.md describes')
    $detail = [string]::Join(' ', @($result.Output | Where-Object { $_ }))
    if ($detail) { Note $detail }
}

# Never traverse reparse points when comparing an already installed release.
function Release-Files([string]$root) {
    $rootItem = Get-Item -LiteralPath $root -Force -ErrorAction Stop
    if (-not $rootItem.PSIsContainer -or ($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Not a plain release directory: $root"
    }
    $stack = New-Object 'System.Collections.Generic.Stack[string]'
    $stack.Push($root)
    while ($stack.Count) {
        $directory = $stack.Pop()
        foreach ($item in Get-ChildItem -LiteralPath $directory -Force) {
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Linked release entry: $($item.FullName)" }
            if ($item.PSIsContainer) { $stack.Push($item.FullName) }
            else { $item.FullName }
        }
    }
}
function Assert-SameRelease([string]$stageDir, [string]$existing) {
    $expected = @(Release-Files $stageDir)
    $actual = @(Release-Files $existing)
    if ($expected.Count -ne $actual.Count) { throw "Release conflict; existing directory retained: $existing" }
    foreach ($file in $expected) {
        $relative = $file.Substring($stageDir.Length).TrimStart([IO.Path]::DirectorySeparatorChar)
        $other = Join-Path $existing $relative
        if (-not (Test-Path -LiteralPath $other -PathType Leaf) -or
            (Get-Sha256 $file) -ne (Get-Sha256 $other)) {
            throw "Release conflict; existing directory retained: $existing"
        }
    }
}

# Reinstalling the same build must not look hung. The build writes the exact
# commit into release.json, and extracting it twice produces the same
# file count and byte size, so those two cheap checks identify the same release.
# Hashing all 24k files twice (Assert-SameRelease) took minutes and printed
# nothing; keep it for a tree whose metadata or shape differs.
function Release-Identity([string]$dir) {
    $meta = Get-MetadataPath $dir
    if (-not $meta) { return $null }
    try {
        $json = Get-Content -LiteralPath $meta -Raw | ConvertFrom-Json
        return "$($json.version)|$($json.commit)|$($json.node)"
    } catch { return $null }
}
function Release-Shape([string]$root) {
    $rootItem = Get-Item -LiteralPath $root -Force -ErrorAction Stop
    if (-not $rootItem.PSIsContainer -or ($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Not a plain release directory: $root"
    }
    $count = 0
    $bytes = 0L
    $stack = New-Object 'System.Collections.Generic.Stack[string]'
    $stack.Push($root)
    while ($stack.Count) {
        $directory = $stack.Pop()
        foreach ($item in Get-ChildItem -LiteralPath $directory -Force) {
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Linked release entry: $($item.FullName)" }
            if ($item.PSIsContainer) { $stack.Push($item.FullName) }
            else { $count++; $bytes += $item.Length }
        }
    }
    return "$count|$bytes"
}
function Get-ReleaseTreeDigest([string]$dir, [string]$node) {
    $script = @'
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
const root = process.argv[1];
const hash = createHash("sha256");
const walk = (directory) => {
  const entries = fs.readdirSync(directory, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    const relative = path.relative(root, full).split(path.sep).join("/");
    if (relative === "release.json" || relative === "windows-preview.json") continue;
    if (entry.isDirectory()) { walk(full); continue; }
    const data = fs.readFileSync(full);
    hash.update(relative); hash.update("\0"); hash.update(String(data.length)); hash.update("\0"); hash.update(data);
  }
};
walk(root);
process.stdout.write(hash.digest("hex"));
'@
    $out = & $node --input-type=module -e $script $dir
    if ($LASTEXITCODE -ne 0 -or -not $out) { return $null }
    return ($out | Out-String).Trim()
}
function Test-SameRelease([string]$stageDir, [string]$existing) {
    if (-not (Release-Identity $stageDir) -or (Release-Identity $stageDir) -ne (Release-Identity $existing)) { return $false }
    if ((Release-Shape $stageDir) -ne (Release-Shape $existing)) { return $false }
    # Same version and same shape still is not proof: a byte-edited file keeps
    # both. Compare the digest the build recorded for this tree.
    $meta = $null
    try { $meta = Get-Content -LiteralPath (Get-MetadataPath $stageDir) -Raw | ConvertFrom-Json } catch { return $false }
    if (-not $meta.treeSha256) { return $false }
    $node = Join-Path $stageDir 'runtime\node.exe'
    if (-not (Test-Path -LiteralPath $node -PathType Leaf)) { return $false }
    $digest = Get-ReleaseTreeDigest $existing $node
    return [bool]$digest -and $digest -eq $meta.treeSha256
}

# ---- Coming from the preview channel ---------------------------------------
# Machines installed from the preview channel keep releases that name their
# metadata windows-preview.json, while the console reports a release's version,
# platform and commit from release.json. Rename it in every release kept under
# releases/, so `current`, `rollback` and the version they report survive the
# move to this channel. Best effort: a directory the account cannot write is
# still readable under its old name (publisher.mjs knows that name).
function Update-PreviousReleases([string]$releasesRoot) {
    if (-not (Test-Path -LiteralPath $releasesRoot -PathType Container)) { return 0 }
    $migrated = 0
    foreach ($dir in @(Get-ChildItem -LiteralPath $releasesRoot -Directory -Force -ErrorAction SilentlyContinue)) {
        if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
        $old = Join-Path $dir.FullName 'windows-preview.json'
        if (-not (Test-Path -LiteralPath $old -PathType Leaf)) { continue }
        $new = Join-Path $dir.FullName 'release.json'
        try {
            if (Test-Path -LiteralPath $new -PathType Leaf) {
                # This build wrote the new name already; the old one is stale.
                Remove-Item -LiteralPath $old -Force
            } else {
                Move-Item -LiteralPath $old -Destination $new
                $migrated++
            }
        } catch {
            Warn (M "旧版本目录 $(Short $dir.FullName) 的元数据改名失败，版本信息仍按旧文件名读取" "could not rename the metadata of $(Short $dir.FullName); its version is still read under the old name")
        }
    }
    return $migrated
}

# An install killed before its cleanup leaves its staging directory under
# releases/. The deploy lock is held here, so none of these belongs to a running
# install and all of them can go.
function Remove-StaleStaging([string]$releasesRoot) {
    if (-not (Test-Path -LiteralPath $releasesRoot -PathType Container)) { return 0 }
    $removed = 0
    foreach ($dir in @(Get-ChildItem -LiteralPath $releasesRoot -Directory -Force -ErrorAction SilentlyContinue)) {
        if ($dir.Name -notlike '.pending-*') { continue }
        if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
        try { Remove-Item -LiteralPath $dir.FullName -Recurse -Force; $removed++ } catch { }
    }
    return $removed
}

# ---- Install --------------------------------------------------------------
function Install-Release([string]$stageDir, [string]$version) {
    $releasesRoot = Join-Path $SuperAgentHome 'releases'
    [void][IO.Directory]::CreateDirectory($releasesRoot)
    $place = Release-Path $releasesRoot $version
    $current = Join-Path $SuperAgentHome 'current'
    $previous = Get-Link $current
    if (Test-Path -LiteralPath $place) {
        # A same-version reinstall used to hash both 24k-file trees without
        # printing anything, which looked like a hang. The identity and shape
        # check below is quick; name it so the wait is visible.
        Note (M "核对已安装的 $version" "Checking the installed $version")
        # Compare complete file contents, not merely an untrusted version string.
        # Refuse any links in an existing tree before descending into it.
        if (-not (Test-SameRelease $stageDir $place)) { Assert-SameRelease $stageDir $place }
        Remove-Item -LiteralPath $stageDir -Recurse -Force
        $InstallerState.Stage = ''
        if ($previous -and ([IO.Path]::GetFullPath($previous) -eq $place)) {
            Ok (M "已经是 OpenViking SuperAgent $version" "OpenViking SuperAgent $version is installed already")
            return [pscustomobject]@{ Changed = $false; Previous = $previous }
        }
    } else {
        Move-Into $stageDir $place
        $InstallerState.Stage = ''
    }
    Switch-ReleaseLinks $current (Join-Path $SuperAgentHome 'rollback') $place $previous
    Ok ("$(M '安装' 'Install ')  ${GRAY}OpenViking SuperAgent $version → $(Short $place)${RESET}")
    return [pscustomobject]@{ Changed = $true; Previous = $previous }
}

# `current` moves on upgrade; bin\ov-superagent.cmd does not. The batch file finds the
# .ov-superagent directory from its own location, so no HOME or USERPROFILE is guessed
# (a machine may have HOME pointing somewhere else) and the file stays ASCII
# whatever the account is called.
function Write-Launcher([string]$nodeRelative, [string]$mjsRelative) {
    $binDir = Join-Path $SuperAgentHome 'bin'
    [void][IO.Directory]::CreateDirectory($binDir)
    $text = @(
        '@echo off',
        'rem Always the installed release: `current` moves on upgrade, this file does not.',
        'setlocal',
        'pushd "%~dp0.." || exit /b 1',
        'set "OV_SUPERAGENT_HOME=%CD%"',
        'popd',
        'set "RELEASE=%OV_SUPERAGENT_HOME%\current"',
        'if not exist "%RELEASE%\" if exist "%OV_SUPERAGENT_HOME%\current" set /p RELEASE=<"%OV_SUPERAGENT_HOME%\current"',
        '"%RELEASE%\__NODE__" "%RELEASE%\__MJS__" %*',
        'exit /b %ERRORLEVEL%'
    ) -join "`r`n"
    $text = $text.Replace('__NODE__', $nodeRelative).Replace('__MJS__', $mjsRelative)
    [IO.File]::WriteAllText((Join-Path $binDir 'ov-superagent.cmd'), $text + "`r`n")
    # `ovsa` is the short name users type; `ov-superagent` stays as an alias.
    [IO.File]::WriteAllText((Join-Path $binDir 'ovsa.cmd'), $text + "`r`n")
    return $binDir
}

function Add-ToPath([string]$binDir) {
    $separator = [IO.Path]::PathSeparator
    # This terminal first when the installer runs with & (same process): setup
    # starts from here. A `pwsh -File` run is a child process, so its parent only
    # sees the user PATH from a new terminal; the messages below name the full
    # command for that case.
    $parts = @($env:PATH -split [regex]::Escape($separator) | Where-Object { $_ })
    if ($parts -notcontains $binDir) { $env:PATH = (@($binDir) + $parts) -join $separator }
    Set-Alias -Name 'ov-superagent' -Value (Join-Path $binDir 'ov-superagent.cmd') -Scope Global -Force -ErrorAction Stop
    Set-Alias -Name 'ovsa' -Value (Join-Path $binDir 'ovsa.cmd') -Scope Global -Force -ErrorAction Stop
    if (-not $PersistPath) { return }
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $persistent = @($userPath -split [regex]::Escape($separator) | Where-Object { $_ })
    if ($persistent -contains $binDir) { return }
    try {
        [Environment]::SetEnvironmentVariable('Path', (@($binDir) + $persistent) -join $separator, 'User')
        Ok ("$(M '命令' 'Command ')  ${GRAY}$(M "$(Short $binDir) 已写入用户 PATH：新开的终端可以直接用 ovsa；当前终端请用 $(Short (Join-Path $binDir 'ovsa.cmd'))" "$(Short $binDir) is saved in the user PATH: new terminals know ovsa; in this terminal use $(Short (Join-Path $binDir 'ovsa.cmd'))")${RESET}")
    } catch {
        Warn (M "写不了用户 PATH；OpenViking SuperAgent 已安装完成，请直接用 $(Join-Path $binDir 'ovsa.cmd')" "Could not write the user PATH; OpenViking SuperAgent is installed: run $(Join-Path $binDir 'ovsa.cmd') directly")
    }
}

# The OpenViking install resolver counts the install from this query, as for
# the OpenViking installer. It runs beside the latest-version reads; any source's
# answer is authoritative, and its windows_version is used only when they all fail.
function Start-VersionQuery([string]$requested) {
    $url = if (Test-Path Env:OV_SUPERAGENT_RESOLVE_URL) { $env:OV_SUPERAGENT_RESOLVE_URL } else { 'https://openviking.net/install/v1/superagent.json' }
    if (-not $url -or ($env:DO_NOT_TRACK -and $env:DO_NOT_TRACK -ne '0')) { return $null }
    try {
        Add-Type -AssemblyName System.Net.Http
        # What uname -m says, as the POSIX installers report it.
        $cpu = switch ("$env:PROCESSOR_ARCHITECTURE") { 'AMD64' { 'x86_64' } 'ARM64' { 'aarch64' } default { "$env:PROCESSOR_ARCHITECTURE".ToLowerInvariant() } }
        $label = if ($requested) { $requested } else { 'latest' }
        $client = New-Object System.Net.Http.HttpClient
        $client.Timeout = [TimeSpan]::FromSeconds(3)
        [void]$client.DefaultRequestHeaders.TryAddWithoutValidation('User-Agent', "superagent-installer/$label (windows; $cpu)")
        return @{ Client = $client; Task = $client.GetStringAsync($url) }
    } catch { return $null }
}
# Waits for the query; its valid windows_version, else ''.
function Complete-VersionQuery($query) {
    if (-not $query) { return '' }
    try {
        $answer = [string](ConvertFrom-Json $query.Task.GetAwaiter().GetResult()).windows_version
        Assert-Version $answer
        return $answer
    } catch { return '' } finally { $query.Client.Dispose() }
}

# Where packages are published: the TOS bucket (<base>/windows/latest/version,
# <base>/windows/<version>/<file>) and GitHub Releases
# (<github>/openviking-superagent-latest/windows-version,
# <github>/openviking-superagent-windows@<version>/<file>). -DownloadBase or
# OV_SUPERAGENT_DOWNLOAD_BASE replaces the bucket and then is the only source,
# unless OV_SUPERAGENT_GITHUB_BASE names GitHub as well. OV_SUPERAGENT_SOURCE
# (tos or github, set by the bootstrap) names the source to try first.
function Assert-DownloadBase([string]$value, [string]$what) {
    $uri = [uri]$value
    if (-not $uri.IsAbsoluteUri -or ($uri.Scheme -ne 'https' -and -not ($uri.Scheme -eq 'http' -and $uri.IsLoopback))) {
        throw "$what must use HTTPS (HTTP is allowed only for loopback tests)"
    }
}
function Get-DownloadSources {
    $tos = $DownloadBase
    $explicit = [bool]$tos
    if (-not $tos) { $tos = '__OV_SUPERAGENT_DOWNLOAD_BASE__' }
    if ($tos.StartsWith('__OV_SUPERAGENT_')) { $tos = 'https://ovrelease.tos-cn-beijing.volces.com/superagent' }
    $tos = $tos.TrimEnd('/')
    Assert-DownloadBase $tos 'DownloadBase'
    $github = if (Test-Path Env:OV_SUPERAGENT_GITHUB_BASE) { $env:OV_SUPERAGENT_GITHUB_BASE } elseif ($explicit) { '' } else { 'https://github.com/volcengine/OpenViking/releases/download' }
    $sources = @(@{ Name = 'tos'; Latest = "$tos/windows/latest/version"; Prefix = "$tos/windows/" })
    if ($github) {
        $github = $github.TrimEnd('/')
        Assert-DownloadBase $github 'OV_SUPERAGENT_GITHUB_BASE'
        $entry = @{ Name = 'github'; Latest = "$github/openviking-superagent-latest/windows-version"; Prefix = "$github/openviking-superagent-windows@" }
        $sources = if ($env:OV_SUPERAGENT_SOURCE -eq 'github') { @($entry) + $sources } else { $sources + @($entry) }
    }
    return ,$sources
}
# Asks the sources for the latest version at once. The first valid answer wins
# and the others are cancelled; returns @{ Version; Source }, or the errors and
# an invalid answer if one came.
function Read-LatestVersion($sources) {
    Add-Type -AssemblyName System.Net.Http
    $client = New-Object System.Net.Http.HttpClient
    $client.Timeout = [TimeSpan]::FromSeconds(60)
    $tasks = New-Object System.Collections.Generic.List[System.Threading.Tasks.Task]
    $owners = New-Object System.Collections.Generic.List[object]
    $errors = @()
    $invalid = $null
    try {
        foreach ($source in $sources) {
            try { $tasks.Add($client.GetStringAsync($source.Latest)); $owners.Add($source) }
            catch { $errors += "$($source.Latest): $($_.Exception.Message)" }
        }
        while ($tasks.Count -gt 0) {
            # Short waits, so Ctrl+C is not held up behind a slow source.
            $index = [System.Threading.Tasks.Task]::WaitAny($tasks.ToArray(), 250)
            if ($index -lt 0) { continue }
            $task = $tasks[$index]
            $source = $owners[$index]
            $tasks.RemoveAt($index)
            $owners.RemoveAt($index)
            try {
                if ($task.Status -ne [System.Threading.Tasks.TaskStatus]::RanToCompletion) { throw $task.Exception.GetBaseException() }
                $answer = ([string]$task.Result).Trim()
            } catch { $errors += "$($source.Latest): $($_.Exception.Message)"; continue }
            try { Assert-Version $answer } catch { $invalid = $answer; continue }
            return @{ Version = $answer; Source = $source }
        }
    } finally { $client.Dispose() }
    return @{ Errors = $errors; Invalid = $invalid }
}
# The package's checksum file is readable, names it, and matches it.
function Test-Checksum([string]$archive) {
    $line = (Get-Content -LiteralPath "$archive.sha256" -Raw).Trim()
    if ($line -notmatch '^([a-fA-F0-9]{64})(\s+(\S+))?$') { return $false }
    $expected = $Matches[1]
    $named = $Matches[3]
    if ($named -and ($named -cne [IO.Path]::GetFileName($archive))) { return $false }
    return ((Get-Sha256 $archive) -ieq $expected)
}

# Which source serves this package fastest, measured on the package itself.
# The latest version is a few bytes, so the source that answers it first is
# only the one with the shortest round trip, which may still deliver 100 MB
# slowly. Every source downloads the first $ProbeBytes of the package at once,
# for at most $ProbeSeconds; the speed counts from the first byte. Returns the
# sources fastest first, each with its speed in bytes per second (-1: it
# served nothing; it stays a fallback), equal speeds in the order given. Any
# trouble measuring leaves the order as it was.
$ProbeBytes = 8MB
$ProbeSeconds = 5
function Measure-Sources($sources, [string]$version, [string]$name) {
    $measure = {
        param([string]$url, [int]$bytes, [int]$seconds)
        $clock = [Diagnostics.Stopwatch]::StartNew()
        $result = @{ Got = 0; First = $null; Total = 0.0 }
        try {
            $request = [Net.HttpWebRequest]::Create($url)
            $request.AddRange(0, $bytes - 1)
            $request.Timeout = $seconds * 1000
            $request.ReadWriteTimeout = $seconds * 1000
            $response = $request.GetResponse()
            try {
                $stream = $response.GetResponseStream()
                $buffer = New-Object byte[] 65536
                while ($result.Got -lt $bytes -and $clock.Elapsed.TotalSeconds -lt $seconds) {
                    $read = $stream.Read($buffer, 0, $buffer.Length)
                    if ($read -le 0) { break }
                    if ($null -eq $result.First) { $result.First = $clock.Elapsed.TotalSeconds }
                    $result.Got += $read
                }
            } finally { $response.Close() }
        } catch {}
        $result.Total = $clock.Elapsed.TotalSeconds
        return $result
    }
    $runs = @()
    $ranked = @()
    try {
        foreach ($source in $sources) {
            $shell = [PowerShell]::Create()
            [void]$shell.AddScript($measure).AddArgument("$($source.Prefix)$version/$name").AddArgument($ProbeBytes).AddArgument($ProbeSeconds)
            $runs += @{ Source = $source; Shell = $shell; Handle = $shell.BeginInvoke() }
        }
        # Short waits, so Ctrl+C is not held up; a read the time-outs did not
        # end is left behind.
        $deadline = [DateTime]::UtcNow.AddSeconds(2 * $ProbeSeconds + 2)
        foreach ($run in $runs) {
            while (-not $run.Handle.IsCompleted -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 100 }
            $speed = -1
            if ($run.Handle.IsCompleted) {
                $result = @($run.Shell.EndInvoke($run.Handle))[0]
                if ($result -and $result.Got -gt 0 -and $null -ne $result.First) {
                    $speed = [long]($result.Got / [Math]::Max($result.Total - $result.First, 0.001))
                }
            }
            # Stable: a source moves ahead only of slower ones.
            $at = $ranked.Count
            while ($at -gt 0 -and $ranked[$at - 1].Speed -lt $speed) { $at-- }
            $entry = @{ Source = $run.Source; Speed = $speed }
            $ranked = @($ranked | Select-Object -First $at) + @($entry) + @($ranked | Select-Object -Skip $at)
        }
    } catch {
        return ,@($sources | ForEach-Object { @{ Source = $_; Speed = -1 } })
    } finally {
        foreach ($run in $runs) { if ($run.Handle.IsCompleted) { $run.Shell.Dispose() } else { [void]$run.Shell.BeginStop($null, $null) } }
    }
    return ,$ranked
}
# A speed in bytes per second, as people read it.
function Format-Speed([long]$speed) {
    if ($speed -lt 0) { return (M '测速失败' 'failed') }
    if ($speed -ge 104858) { return ('{0:0.0} MB/s' -f ($speed / 1MB)) }
    return ('{0} KB/s' -f [long]($speed / 1KB))
}

# Resolve a version once, then use its versioned objects, never the mutable ZIP
# alias. A missing checksum is fatal for downloads, optional only for local files.
# The checksum and the package always come from one source; when either fails
# (missing, network, mismatch) the same version is fetched from the next source.
function Download-Package {
    $sources = Get-DownloadSources
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $query = Start-VersionQuery $Version
    if (-not $Version) {
        # A source the bootstrap named is asked alone first; otherwise all race.
        $failures = @()
        $invalid = $null
        if ($sources.Count -gt 1 -and $sources[0].Name -eq $env:OV_SUPERAGENT_SOURCE) {
            $latest = Read-LatestVersion @($sources[0])
            if (-not $latest.Version) {
                $failures += $latest.Errors
                $invalid = $latest.Invalid
                $latest = Read-LatestVersion @($sources | Select-Object -Skip 1)
            }
        } else {
            $latest = Read-LatestVersion $sources
        }
        if ($latest.Version) {
            $Version = $latest.Version
            # The source that answered first leads, until the speed test.
            $sources = @($latest.Source) + @($sources | Where-Object { $_.Name -ne $latest.Source.Name })
        } elseif ($latest.Invalid -or $invalid) {
            # A source answered, but not with a version: refused, as before.
            $Version = if ($latest.Invalid) { $latest.Invalid } else { $invalid }
        } else {
            # No source answered: the version query's answer, if it has one.
            $failures += $latest.Errors
            $Version = Complete-VersionQuery $query
            $query = $null
            if (-not $Version) { throw ((M '读不到最新版本：' 'cannot read the latest version: ') + ($failures -join '; ')) }
        }
    }
    [void](Complete-VersionQuery $query)
    Assert-Version $Version
    $InstallerState.RequestedVersion = $Version
    $name = "superagent-$Version-win32-x64.zip"
    $InstallerState.DownloadDir = Join-Path ([IO.Path]::GetTempPath()) ('superagent-download-' + [guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($InstallerState.DownloadDir)
    $target = Join-Path $InstallerState.DownloadDir $name
    if ($sources.Count -gt 1) {
        # The faster source serves the package, not the first to answer.
        $measured = Measure-Sources $sources $Version $name
        $sources = @($measured | ForEach-Object { $_.Source })
        $speeds = @($measured | ForEach-Object { "$(([uri]$_.Source.Prefix).Authority) $(Format-Speed $_.Speed)" })
        Ok ((M '测速  ' 'Speed   ') + ($speeds -join ' · '))
    }
    Note (M "下载 OpenViking SuperAgent $Version" "Downloading OpenViking SuperAgent $Version")
    for ($i = 0; $i -lt $sources.Count; $i++) {
        $base = $sources[$i].Prefix + $Version
        $last = $i -eq $sources.Count - 1
        $sourceHost = ([uri]$base).Authority
        foreach ($stale in @($target, "$target.sha256")) { if (Test-Path -LiteralPath $stale) { Remove-Item -LiteralPath $stale -Force } }
        try {
            Invoke-WebRequest -UseBasicParsing -Uri "$base/$name.sha256" -OutFile "$target.sha256"
            Invoke-WebRequest -UseBasicParsing -Uri "$base/$name" -OutFile $target
        } catch {
            if ($last) { throw }
            Note (M "${sourceHost}：$($_.Exception.Message)；改从另一个下载源获取" "${sourceHost}: $($_.Exception.Message); trying the other download source")
            continue
        }
        # The last source's package goes on to the usual verification, which
        # names the problem; an earlier one that fails it gives way to the next.
        if ($last -or (Test-Checksum $target)) { return $target }
        Note (M "${sourceHost}：安装包校验失败（SHA-256 不一致）；改从另一个下载源获取" "${sourceHost}: the package failed verification (SHA-256 mismatch); trying the other download source")
    }
}

# ---- Main ----------------------------------------------------------------
try {
if (-not (Test-Path -LiteralPath $HomeBase -PathType Container)) {
    Die (M "家目录不存在：$HomeBase（HOME 和 USERPROFILE 都不是一个目录）" "the home directory does not exist: $HomeBase (HOME and USERPROFILE point nowhere)")
}
$InstallerState.RequestedVersion = $null
if ($File -and $Version) { Die 'Use either -File or -Version, not both' }
if (-not $File) { $File = Download-Package }
if (-not (Test-Path -LiteralPath $File -PathType Leaf)) { Die (M "找不到 $File" "$File is not there") }
$archive = (Resolve-Path -LiteralPath $File).Path
$archiveName = [IO.Path]::GetFileName($archive)

$Arch = $env:PROCESSOR_ARCHITECTURE
if ($Arch -and $Arch -ne 'AMD64') {
    Die (M "不支持 CPU 架构 $Arch；Windows 包只有 x64" "the $Arch CPU architecture is not supported; the Windows package is x64 only")
}

$Place = $null
if ($Isolated) {
    if (-not [IO.Path]::IsPathRooted($Destination)) { Die (M 'Destination 需要绝对路径' 'Destination must be an absolute path') }
    $Place = [IO.Path]::GetFullPath($Destination)
    if (Test-Path -LiteralPath $Place) { Die (M "目标目录已存在：$Place" "Destination already exists: $Place") }
}

Header $archiveName

# The checksum is optional next to a local package, as it is for install.sh.
$checksumFile = "$archive.sha256"
if (Test-Path -LiteralPath $checksumFile) {
    $line = (Get-Content -LiteralPath $checksumFile -Raw).Trim()
    if ($line -match '^([a-fA-F0-9]{64})(\s+(\S+))?$') {
        $expected = $Matches[1]
        $named = $Matches[3]
        if ($named -and ($named -cne $archiveName)) {
            Die (M "校验文件对不上：写的是 $named，不是 $archiveName" "the checksum file names $named, not $archiveName")
        }
        if ((Get-Sha256 $archive) -ine $expected) {
            Die (M '安装包校验失败（SHA-256 不一致）' 'the package failed verification (SHA-256 mismatch)')
        }
        Ok ("$(M '校验' 'Verify  ')  ${GRAY}$(M 'SHA-256 一致' 'SHA-256 matches')${RESET}")
    } else {
        Die (M "校验文件看不懂：$archiveName.sha256" "the checksum file cannot be read: $archiveName.sha256")
    }
} else {
    Note (M "注意：$archiveName 旁边没有 .sha256，跳过校验" "note: there is no .sha256 next to $archiveName, so it is not verified")
}

# Legacy pre-release installs are stopped, never migrated (see Stop-LegacyInstances).
# A test home (OV_SUPERAGENT_HOME) never reaches the real profile's processes.
$legacyRoot = if ($env:OV_SUPERAGENT_LEGACY_ROOT) { $env:OV_SUPERAGENT_LEGACY_ROOT } elseif (-not $env:OV_SUPERAGENT_HOME) { $HomeBase } else { $null }
if (-not $Isolated -and $legacyRoot) {
    $startupDir = if ($env:APPDATA) { [IO.Path]::Combine($env:APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup') } else { $null }
    Stop-LegacyInstances $legacyRoot $startupDir
}

if ($Isolated) {
    try {
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Place))
        $InstallerState.Stage = Join-Path ([IO.Path]::GetDirectoryName($Place)) ('.ov-superagent-pending-' + [guid]::NewGuid().ToString('N'))
        [void][IO.Directory]::CreateDirectory($InstallerState.Stage)
    } catch { Die (M "写不了 $Place：$($_.Exception.Message)" "cannot write $Place`: $($_.Exception.Message)") }
} else {
    # The console takes the same lock while it upgrades.
    $deadlock = Join-Path $SuperAgentHome 'deploy.lock'
    try {
        [void][IO.Directory]::CreateDirectory($SuperAgentHome)
        [void][IO.Directory]::CreateDirectory((Join-Path $SuperAgentHome 'releases'))
        # A lock not renewed for 5 minutes was left by a deploy that died: take it over.
        # It is moved aside and checked again before it goes, so a lock another
        # deploy took in its place meanwhile is put back, never removed
        # (deploy-lock.mjs and install.sh do the same).
        $staleBefore = [DateTime]::UtcNow.AddMinutes(-5)
        if ((Test-Path -LiteralPath $deadlock) -and ((Get-Item -LiteralPath $deadlock -Force).LastWriteTimeUtc -lt $staleBefore)) {
            $aside = "$deadlock.stale-$PID"
            try {
                if (Test-Path -LiteralPath $aside) { Remove-Item -LiteralPath $aside -Recurse -Force }
                [IO.Directory]::Move($deadlock, $aside)
                if (((Get-Item -LiteralPath $aside -Force).LastWriteTimeUtc -lt $staleBefore) -or (Test-Path -LiteralPath $deadlock)) {
                    Remove-Item -LiteralPath $aside -Recurse -Force
                } else {
                    [IO.Directory]::Move($aside, $deadlock)
                }
            } catch { }
        }
        New-Item -ItemType Directory -Path $deadlock -ErrorAction Stop | Out-Null
        $InstallerState.Lock = $deadlock
    } catch { Die (M "另一个安装或升级正在进行（$(Short $deadlock)）" "another install or upgrade is running ($(Short $deadlock))") }
    # Renew the 5 minute lease every minute while this installer holds the
    # lock: unpacking a release (some 24k entries) can take longer than that.
    # A job runs in its own process, so a long step here never holds it up; it
    # stops when this installer exits, even one killed before Cleanup, and it
    # never recreates a lock that is gone.
    try {
        $InstallerState.Lease = Start-Job -ArgumentList $deadlock, $PID -ScriptBlock {
            param($lock, $owner)
            while ($true) {
                Start-Sleep -Seconds 60
                if (-not (Get-Process -Id $owner -ErrorAction SilentlyContinue)) { break }
                if (-not [IO.Directory]::Exists($lock)) { break }
                try { [IO.Directory]::SetLastWriteTimeUtc($lock, [DateTime]::UtcNow) } catch { break }
            }
        }
    } catch { $InstallerState.Lease = $null }
    # The lock is held: anything staged under releases/ is from an install that
    # died, and releases from the preview channel still carry its metadata name.
    $releasesRoot = Join-Path $SuperAgentHome 'releases'
    $staged = Remove-StaleStaging $releasesRoot
    if ($staged) {
        $what = if ($staged -eq 1) { 'a staging directory an interrupted install left behind' } else { "$staged staging directories an interrupted install left behind" }
        Note (M "清掉 $staged 个上次中断留下的安装目录" "removed $what")
    }
    $migrated = Update-PreviousReleases $releasesRoot
    if ($migrated) {
        $what = if ($migrated -eq 1) { '1 release installed from the preview channel now uses release.json' } else { "$migrated releases installed from the preview channel now use release.json" }
        Ok ("$(M '迁移' 'Migrate ')  ${GRAY}" + (M "$migrated 个预览通道装的版本目录改用 release.json" $what) + "${RESET}")
    }
    try {
        $InstallerState.Stage = Join-Path $SuperAgentHome 'releases' ".pending-$PID"
        [void][IO.Directory]::CreateDirectory($InstallerState.Stage)
    } catch { Die (M "写不了 $(Short $SuperAgentHome)：$($_.Exception.Message)" "cannot write $(Short $SuperAgentHome)`: $($_.Exception.Message)") }
}

Note (M '解压安装包' 'Unpacking the package')
try { Expand-Package $archive $InstallerState.Stage }
catch { $detail = $_.Exception.Message; Die ((M '解压失败：' 'unpacking failed: ') + $detail) }

# What the package says about itself, then the name it arrived under.
$metadata = Read-Metadata $InstallerState.Stage
$version = $null
if ($metadata) {
    if ($metadata.platform -and $metadata.platform -ne $Platform) {
        $found = $metadata.platform
        Die (M "安装包不是给 $Platform 的：$found" "the package is not for $Platform`: $found")
    }
    $version = $metadata.version
}
if (-not $version -and ($archiveName -match '^superagent-(.+)-win32-x64\.zip$')) { $version = $Matches[1] }
if (-not $version) { Die (M "认不出这个包的版本：$archiveName" "cannot tell which version this package is: $archiveName") }
try { Assert-Version $version } catch { Die $_.Exception.Message }
if ($InstallerState.RequestedVersion -and $version -cne $InstallerState.RequestedVersion) { Die "Package version $version does not match requested version $($InstallerState.RequestedVersion)" }

try { Test-Release $InstallerState.Stage }
catch {
    $reason = M '这台机器运行不了这个版本（系统库太旧或 CPU 不匹配）' 'this machine cannot run this release (its system libraries are too old, or the CPU differs)'
    $detail = $_.Exception.Message
    if ($detail) { $reason = $reason + ' ' + (M "（$detail）" "($detail)") }
    Die $reason
}
Ok ("$(M '自检' 'Check   ')  ${GRAY}$(M '自带的 Node 能在这台机器上运行' 'the bundled Node runs on this machine')${RESET}")

# Setup runs next only for a first install at a terminal, as install.sh decides
# it, and it asks for the OpenViking connection itself; otherwise nobody asks, so
# the check runs here (a failure is reported, not fatal: this package ships no
# OpenViking and the manifest is written afterwards).
$configFile = if ($env:OV_SUPERAGENT_CONFIG) { $env:OV_SUPERAGENT_CONFIG } else { Join-Path $SuperAgentHome 'config.json' }
$interactive = -not [Console]::IsInputRedirected -and -not [Console]::IsOutputRedirected
$setupNext = -not $Isolated -and -not $NoSetup -and $interactive -and -not (Test-Path -LiteralPath $configFile)
if (-not $Isolated -and -not $setupNext) { Test-OpenViking $InstallerState.Stage }

$node = Get-BundledNode $InstallerState.Stage
$nodeRelative = $null
if ($node) { $nodeRelative = $node.Substring($InstallerState.Stage.Length).TrimStart(@([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)) }

if ($Isolated) {
    try { Move-Into $InstallerState.Stage $Place }
    catch { $detail = $_.Exception.Message; Die (M "装不到 $Place：$detail" "cannot install to $Place`: $detail") }
    $InstallerState.Stage = ''
    Ok ("$(M '安装' 'Install ')  ${GRAY}OpenViking SuperAgent $version → $(Short $Place)${RESET}")
    $changed = $true
    $previous = $null
} else {
    try { $result = Install-Release $InstallerState.Stage $version }
    catch { $detail = $_.Exception.Message; Die (M "装不到 $(Short $SuperAgentHome)：$detail" "cannot install to $(Short $SuperAgentHome)`: $detail") }
    $changed = $result.Changed
    $previous = $result.Previous
    # -Lang is kept, as `ovsa --lang` keeps it.
    if ($Lang) { Set-Content -LiteralPath (Join-Path $SuperAgentHome 'language') -Value $Lang -Encoding ascii }
    if ($nodeRelative) {
        $binDir = Write-Launcher $nodeRelative ([IO.Path]::Combine('packages', 'cli', 'bin', 'ov-superagent.mjs'))
        if ($SessionPath) { Add-ToPath $binDir }
    }
}

Cleanup

$configFile = if ($env:OV_SUPERAGENT_CONFIG) { $env:OV_SUPERAGENT_CONFIG } else { Join-Path $SuperAgentHome 'config.json' }
# Only the next step differs from install.sh: an isolated copy is not reachable by
# `ov-superagent`, so it names its own start command. A default install is managed
# by `ov-superagent`, whose console runs this same installer with -NoSetup.
if ($Isolated) {
    $isolatedStart = Short (Join-Path $Place 'superagent.ps1')
    Note (M "下一步：按 docs\windows-package.md 写好 manifest，然后运行 $isolatedStart -Action start" "next: write the manifest as docs\windows-package.md describes, then run $isolatedStart -Action start")
} elseif (Test-Path -LiteralPath $configFile) {
    if ($changed -and $previous) {
        Note (M "运行中的实例还在旧版本上：执行 ovsa restart 换到 $version" "running instances are on the old release: ovsa restart moves them to $version")
    }
} elseif ($setupNext) {
    # As install.sh does: the first install goes straight into setup, in the
    # terminal that ran the installer, which now knows ovsa.
    & (Join-Path (Join-Path $SuperAgentHome 'bin') 'ov-superagent.cmd') setup
    # The release is installed by now. A setup the owner cancelled, or one that
    # did not get through, is not an install failure: name what is left to do
    # instead of throwing a stack trace over the advice.
    if ($LASTEXITCODE) {
        Note (M "安装已完成，setup 没有跑完（退出码 $LASTEXITCODE）：之后运行 $(Join-Path (Join-Path $SuperAgentHome 'bin') 'ovsa.cmd') setup 继续；新开的终端里可以直接用 ovsa setup" "Installed; setup did not finish (exit $LASTEXITCODE). Run $(Join-Path (Join-Path $SuperAgentHome 'bin') 'ovsa.cmd') setup later to continue; a new terminal can use ovsa setup")
    }
} else {
    Note (M "下一步：运行 $(Join-Path (Join-Path $SuperAgentHome 'bin') 'ovsa.cmd') setup（新开的终端里可以简写为 ovsa setup）" "next: run $(Join-Path (Join-Path $SuperAgentHome 'bin') 'ovsa.cmd') setup (a new terminal can use ovsa setup)")
}
} finally { Cleanup }
