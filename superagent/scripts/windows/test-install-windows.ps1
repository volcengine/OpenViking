# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
# Installer tests for install-windows.ps1. Each case runs the installer as a
# child process, so the exit code, the text and the file system are all checked
# the way a user meets them. OV_SUPERAGENT_HOME keeps the default layout in a temp
# directory and off the real profile and PATH.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$installer = Join-Path $PSScriptRoot 'install-windows.ps1'
$hostExe = (Get-Process -Id $PID).Path
if (-not $hostExe) { $hostExe = (Get-Command -Name $(if ($PSVersionTable.PSEdition -eq 'Core') { 'pwsh' } else { 'powershell' })).Source }
$work = Join-Path ([IO.Path]::GetTempPath()) ('superagent-installer-test-' + [guid]::NewGuid().ToString('N'))
$testHome = Join-Path $work 'home'
[IO.Directory]::CreateDirectory($testHome) | Out-Null

# A package laid out like build-windows-package.mjs makes one: metadata, the
# preview script the installer runs as its self-check, a bundled node and the
# CLI entry point, plus its .sha256.
function New-Fixture {
    param(
        [string]$Name,
        [string]$Version = '0.4.0-windows-test',
        [string]$FixturePlatform = 'win32-x64',
        [string]$Check = 'param($Action)',
        [switch]$Traversal,
        [switch]$NoChecksum,
        [switch]$OvCheck,
        [string]$ChecksumName
    )
    $file = Join-Path $work "$Name.zip"
    $entries = [ordered]@{
        'release.json' = (@{version=$Version; platform=$FixturePlatform} | ConvertTo-Json -Compress)
        'superagent.ps1' = $Check
        'runtime/node.exe' = ''
        'packages/cli/bin/ov-superagent.mjs' = ''
    }
    if ($OvCheck) { $entries['packages/cli/src/check-ov.mjs'] = '' }
    if ($Traversal) { $entries['../escaped.txt'] = 'must not escape' }
    $zip = [IO.Compression.ZipFile]::Open($file, [IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($name in $entries.Keys) {
            $writer = New-Object IO.StreamWriter($zip.CreateEntry($name).Open())
            try { $writer.Write($entries[$name]) } finally { $writer.Dispose() }
        }
    } finally { $zip.Dispose() }
    if (-not $NoChecksum) {
        $hash = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash
        $named = if ($ChecksumName) { $ChecksumName } else { [IO.Path]::GetFileName($file) }
        Set-Content -LiteralPath "$file.sha256" -Value "$hash  $named" -Encoding ascii
    }
    return $file
}

# Redirect process handles, not PowerShell 5.1 error records (which wrap lines).
function Invoke-TestProcess {
    param([string[]]$Arguments)
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $hostExe
    $info.UseShellExecute = $false
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.CreateNoWindow = $true
    # These controlled fixture arguments contain no quotes or trailing slashes.
    $info.Arguments = (($Arguments | ForEach-Object {
        if ($_ -match '"' -or $_.EndsWith('\')) { throw 'unsupported fixture argument' }
        '"' + $_ + '"'
    }) -join ' ')
    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $info
    try {
        [void]$process.Start()
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        $process.WaitForExit()
        return [pscustomobject]@{ Code = $process.ExitCode; Output = $stdout.Result + "`n" + $stderr.Result }
    } finally { $process.Dispose() }
}

# Runs the installer and returns its exit code and its output (stderr included).
function Invoke-Installer {
    param([string[]]$Arguments, [string]$Root = $testHome)
    $previous = $env:OV_SUPERAGENT_HOME
    $previousColour = $env:NO_COLOR
    $previousAction = $ErrorActionPreference
    $env:OV_SUPERAGENT_HOME = $Root
    $env:NO_COLOR = '1'
    $ErrorActionPreference = 'Continue'
    try {
        $result = Invoke-TestProcess -Arguments (@("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $installer) + $Arguments)
        $output = $result.Output
        $code = $result.Code
    } finally {
        $ErrorActionPreference = $previousAction
        $env:OV_SUPERAGENT_HOME = $previous
        $env:NO_COLOR = $previousColour
    }
    return [pscustomobject]@{ Code = $code; Output = $output }
}

function Expect-Failure {
    param([string]$Name, [string[]]$Arguments, [string]$Pattern)
    $run = Invoke-Installer -Arguments $Arguments
    if ($run.Code -eq 0) { throw "${Name}: the installer succeeded" }
    if ($run.Code -ne 1) { throw "${Name}: exit code $($run.Code)`n$($run.Output)" }
    if ($run.Output -notmatch $Pattern) { throw "${Name}: no '$Pattern' in:`n$($run.Output)" }
    return $run
}

function Resolve-LinkOrFile([string]$path) {
    if (-not (Test-Path -LiteralPath $path)) { throw "nothing at $path" }
    $item = Get-Item -LiteralPath $path -Force
    if ($item.LinkType) { return [IO.Path]::GetFullPath(@($item.Target)[0]) }
    if ($item.PSIsContainer) { return $item.FullName }
    return (Get-Content -LiteralPath $path -Raw).Trim()
}

try {
    # ---- an isolated copy: exactly one new directory, nothing else ----------
    $valid = New-Fixture 'valid'
    $destination = Join-Path $work 'relocated package'
    $run = Invoke-Installer -Arguments @('-File', $valid, '-Destination', $destination, '-Lang', 'en')
    if ($run.Code -ne 0) { throw "isolated install failed:`n$($run.Output)" }
    if (-not (Test-Path -LiteralPath (Join-Path $destination 'release.json'))) { throw 'isolated install did not finish' }
    if ($run.Output -notmatch 'OpenViking SuperAgent 0\.4\.0-windows-test') { throw "the install line does not name the version:`n$($run.Output)" }
    if (Test-Path -LiteralPath (Join-Path $testHome 'releases')) { throw 'an isolated install wrote into OV_SUPERAGENT_HOME' }
    if (Test-Path -LiteralPath (Join-Path $testHome 'bin')) { throw 'an isolated install created a launcher' }
    Expect-Failure 'existing destination' @('-File', $valid, '-Destination', $destination, '-Lang', 'en') 'Destination already exists' | Out-Null

    # ---- the same refusals as before, now in the installer's words ----------
    $bad = New-Fixture 'bad-hash'
    Add-Content -LiteralPath $bad -Value 'corruption'
    $failed = Expect-Failure 'checksum' @('-File', $bad, '-Destination', (Join-Path $work 'bad'), '-Lang', 'en') 'failed verification \(SHA-256 mismatch\)'
    if ($failed.Output -notmatch 'OpenViking SuperAgent install failed: ') { throw "the failure has no prefix:`n$($failed.Output)" }

    $misnamed = New-Fixture 'misnamed' -ChecksumName 'another-package.zip'
    Expect-Failure 'checksum name' @('-File', $misnamed, '-Destination', (Join-Path $work 'misnamed'), '-Lang', 'en') 'the checksum file names another-package\.zip' | Out-Null

    $escape = New-Fixture 'traversal' -Traversal
    Expect-Failure 'traversal' @('-File', $escape, '-Destination', (Join-Path $work 'escape'), '-Lang', 'en') 'ZIP path escapes destination' | Out-Null
    if (Test-Path -LiteralPath (Join-Path $work 'escaped.txt')) { throw 'the ZIP escaped the staging directory' }

    $wrong = New-Fixture 'wrong-platform' -FixturePlatform 'linux-x64'
    Expect-Failure 'platform' @('-File', $wrong, '-Destination', (Join-Path $work 'wrong'), '-Lang', 'en') 'the package is not for win32-x64: linux-x64' | Out-Null

    $broken = New-Fixture 'broken-runtime' -Check "throw 'runtime check failed'"
    $failed = Expect-Failure 'runtime' @('-File', $broken, '-Destination', (Join-Path $work 'broken'), '-Lang', 'en') 'this machine cannot run this release'
    if ($failed.Output -notmatch 'runtime check failed') { throw "the self-check detail is missing:`n$($failed.Output)" }

    foreach ($name in @('bad', 'misnamed', 'escape', 'wrong', 'broken')) {
        if (Test-Path -LiteralPath (Join-Path $work $name)) { throw "a failed install created $name" }
    }
    if (Get-ChildItem -LiteralPath $work -Filter '.ov-superagent-pending-*' -Force) { throw 'staging directories were left behind' }

    # Reject version traversal before running package code or changing releases.
    $sentinel = Join-Path $testHome 'outside.txt'
    Set-Content -LiteralPath $sentinel -Value 'keep-me'
    $badVersions = @('..', '.', '../outside', '..\outside', 'C:\outside', 'v1:ads', 'CON', 'v1.')
    for ($i = 0; $i -lt $badVersions.Count; $i++) {
        $badVersion = New-Fixture "bad-version-$i" -Version $badVersions[$i] -Check "throw 'must not run'"
        Expect-Failure 'version' @('-File', $badVersion, '-NoSetup', '-Lang', 'en') 'Invalid release version' | Out-Null
        if ((Get-Content -LiteralPath $sentinel -Raw).Trim() -ne 'keep-me') { throw 'version validation changed outside data' }
    }

    # ---- a package without a checksum installs, and says so -----------------
    $loose = New-Fixture 'no-checksum' -NoChecksum
    $run = Invoke-Installer -Arguments @('-File', $loose, '-Destination', (Join-Path $work 'loose'), '-Lang', 'en')
    if ($run.Code -ne 0) { throw "a package without a checksum failed:`n$($run.Output)" }
    if ($run.Output -notmatch 'is not verified') { throw "the missing checksum is not reported:`n$($run.Output)" }

    # ---- the default layout: releases, current, rollback, launcher, lock ----
    $releases = Join-Path $testHome 'releases'
    $first = New-Fixture 'first' -Version '0.5.0-windows-test'
    $run = Invoke-Installer -Arguments @('-File', $first, '-Lang', 'en')
    if ($run.Code -ne 0) { throw "the default install failed:`n$($run.Output)" }
    $one = [IO.Path]::GetFullPath((Join-Path $releases '0.5.0-windows-test'))
    if ((Resolve-LinkOrFile (Join-Path $testHome 'current')) -ne $one) { throw 'current does not point at the release' }
    $launcher = [IO.Path]::Combine($testHome, 'bin', 'ov-superagent.cmd')
    $short = [IO.Path]::Combine($testHome, 'bin', 'ovsa.cmd')
    if (-not (Test-Path -LiteralPath $short)) { throw 'no bin\ovsa.cmd was written' }
    if ((Get-Content -LiteralPath $short -Raw) -ne (Get-Content -LiteralPath $launcher -Raw)) { throw 'bin\ovsa.cmd differs from bin\ov-superagent.cmd' }
    foreach ($gone in @('vika.cmd')) { if (Test-Path -LiteralPath ([IO.Path]::Combine($testHome, 'bin', $gone))) { throw "a removed compatibility launcher was written: $gone" } }
    if (-not (Test-Path -LiteralPath $launcher)) { throw 'no bin\ov-superagent.cmd was written' }
    $launcherText = Get-Content -LiteralPath $launcher -Raw
    if ($launcherText -notmatch 'current') { throw 'the launcher does not go through current' }
    if ($launcherText -notmatch 'ov-superagent\.mjs') { throw 'the launcher does not run the CLI' }
    if ($launcherText -notmatch '(?m)^exit /b %ERRORLEVEL%\r?$') { throw 'the launcher does not exit with the CLI status after Ctrl+C' }
    # The home may be HOME or the profile, so the launcher reads neither: it finds
    # the .ov-superagent directory it was written into.
    if ($launcherText -match 'USERPROFILE|%HOME%') { throw "the launcher guesses the home directory:`n$launcherText" }
    if ($launcherText -notmatch '%~dp0') { throw "the launcher does not resolve its own location:`n$launcherText" }
    # Redirected output uses the console code page, which can turn the arrow into ?/^Z.
    if ($run.Output -notmatch 'OpenViking SuperAgent 0\.5\.0-windows-test \S+ ') { throw "the install line is missing:`n$($run.Output)" }
    if ($run.Output -notmatch 'next: run .*ovsa(?:\.cmd)? setup') { throw "no next step is named:`n$($run.Output)" }
    if (Test-Path -LiteralPath (Join-Path $testHome 'deploy.lock')) { throw 'the lock was not released' }
    if (-not (Test-Path -LiteralPath (Join-Path $testHome 'language'))) { throw '-Lang was not saved for later commands' }
    if ((Get-Content -LiteralPath (Join-Path $testHome 'language') -Raw).Trim() -ne 'en') { throw 'the saved language is not the one asked for' }

    # The shell that ran the installer already knows ovsa: a .ps1 run with &
    # shares its environment, which is why setup can be started from here.
    $probe = Join-Path $work 'session.ps1'
    Set-Content -LiteralPath $probe -Encoding ascii -Value @"
`$env:OV_SUPERAGENT_HOME = '$testHome'
`$env:NO_COLOR = '1'
& '$installer' -File '$first' -Lang en -NoSetup
if ((`$env:PATH -split [IO.Path]::PathSeparator) -contains (Join-Path `$env:OV_SUPERAGENT_HOME 'bin')) { 'SESSION-PATH-OK' } else { "MISSING: `$env:PATH" }
`$command = Get-Command ovsa -ErrorAction Stop
if (`$command.CommandType -eq 'Alias' -and `$command.Definition -eq (Join-Path `$env:OV_SUPERAGENT_HOME 'bin\ovsa.cmd')) { 'SESSION-COMMAND-OK' } else { "MISSING COMMAND: `$(`$command | Out-String)" }
"@
    $sessionResult = Invoke-TestProcess -Arguments @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $probe)
    $session = $sessionResult.Output
    if ($sessionResult.Code -ne 0) { throw "session probe failed: $session" }
    if ($session -notmatch 'SESSION-PATH-OK') { throw "the current terminal was not given ovsa:`n$session" }
    if ($session -notmatch 'SESSION-COMMAND-OK') { throw "the current terminal cannot resolve ovsa after setup exits:`n$session" }

    # A second run of the same package is a no-op that still names the version.
    # English output: redirected streams use the console code page, which turns CJK into ?.
    $again = Invoke-Installer -Arguments @('-File', $first, '-Lang', 'en')
    if ($again.Code -ne 0) { throw "the repeated install failed:`n$($again.Output)" }
    if ($again.Output -notmatch 'OpenViking SuperAgent 0\.5\.0-windows-test is installed already') { throw "the repeated install is not idempotent:`n$($again.Output)" }

    # Same version but different bytes must not overwrite an existing release.
    $conflict = New-Fixture 'same-version-different-content' -Version '0.5.0-windows-test' -Check 'param($Action) # different'
    $beforeHash = (Get-FileHash -LiteralPath (Join-Path $one 'superagent.ps1')).Hash
    Expect-Failure 'release conflict' @('-File', $conflict, '-NoSetup', '-Lang', 'en') 'Release conflict' | Out-Null
    if ((Get-FileHash -LiteralPath (Join-Path $one 'superagent.ps1')).Hash -ne $beforeHash) { throw 'existing release was overwritten' }
    if ((Resolve-LinkOrFile (Join-Path $testHome 'current')) -ne $one) { throw 'conflict changed current' }

    # A byte change that keeps the same length must still be a conflict: the
    # identity and shape checks alone would call this "already installed".
    $equal = New-Fixture 'same-version-same-length' -Version '0.5.0-windows-test' -Check 'param($ActioN)'
    Expect-Failure 'release conflict with equal length' @('-File', $equal, '-NoSetup', '-Lang', 'en') 'Release conflict' | Out-Null
    if ((Get-FileHash -LiteralPath (Join-Path $one 'superagent.ps1')).Hash -ne $beforeHash) { throw 'existing release was overwritten by an equal-length package' }
    # A new package moves current and keeps the old release as rollback.
    $second = New-Fixture 'second' -Version '0.6.0-windows-test'
    $run = Invoke-Installer -Arguments @('-File', $second, '-Lang', 'en')
    if ($run.Code -ne 0) { throw "the upgrade failed:`n$($run.Output)" }
    $two = [IO.Path]::GetFullPath((Join-Path $releases '0.6.0-windows-test'))
    if ((Resolve-LinkOrFile (Join-Path $testHome 'current')) -ne $two) { throw 'current did not move to the new release' }
    if ((Resolve-LinkOrFile (Join-Path $testHome 'rollback')) -ne $one) { throw 'rollback does not point at the previous release' }
    if (-not (Test-Path -LiteralPath $one)) { throw 'the previous release was removed' }

    # With an instance installed the next step is the restart, as install.sh says.
    Set-Content -LiteralPath (Join-Path $testHome 'config.json') -Value '{}' -Encoding ascii
    $third = New-Fixture 'third' -Version '0.7.0-windows-test'
    $run = Invoke-Installer -Arguments @('-File', $third, '-Lang', 'en')
    if ($run.Code -ne 0) { throw "installing over an instance failed:`n$($run.Output)" }
    if ($run.Output -notmatch 'ovsa restart') { throw "the running instance is not mentioned:`n$($run.Output)" }
    if ($run.Output -match 'next: ') { throw "a configured machine is told to set up again:`n$($run.Output)" }

    # -NoSetup never enters setup, and the next step is still named (as install.sh
    # does for --no-setup), so a scripted run ends with a usable command.
    $quietHome = Join-Path $work 'quiet-home'
    [IO.Directory]::CreateDirectory($quietHome) | Out-Null
    $quiet = New-Fixture 'quiet' -Version '0.8.0-windows-test'
    $run = Invoke-Installer -Arguments @('-File', $quiet, '-Lang', 'en', '-NoSetup') -Root $quietHome
    if ($run.Code -ne 0) { throw "-NoSetup failed:`n$($run.Output)" }
    if ($run.Output -notmatch 'next: run .*ovsa(?:\.cmd)? setup') { throw "-NoSetup did not name the next step:`n$($run.Output)" }

    # ---- the home is HOME when it is set, not %USERPROFILE% -----------------
    # OpenViking SuperAgent explicitly prefers HOME; Windows Node os.homedir() does not.
    # Clear OS only in this test child to suppress persistent user PATH writes.
    $homeWins = Join-Path $work 'home-wins'
    $profileIgnored = Join-Path $work 'profile-ignored'
    [IO.Directory]::CreateDirectory($homeWins) | Out-Null
    [IO.Directory]::CreateDirectory($profileIgnored) | Out-Null
    $saved = @{ OV_SUPERAGENT_HOME = $env:OV_SUPERAGENT_HOME; HOME = $env:HOME; USERPROFILE = $env:USERPROFILE; OS = $env:OS }
    $env:OV_SUPERAGENT_HOME = $null
    $env:OS = ''
    $env:HOME = $homeWins
    $env:USERPROFILE = $profileIgnored
    try {
        $result = Invoke-TestProcess -Arguments @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $installer, "-File", $first, "-NoSetup", "-Lang", "en")
        $output = $result.Output
        $code = $result.Code
    } finally {
        foreach ($key in $saved.Keys) { Set-Item -LiteralPath "Env:$key" -Value $saved[$key] }
    }
    if ($code -ne 0) { throw "installing with HOME set failed:`n$output" }
    if (-not (Test-Path -LiteralPath (Join-Path $homeWins '.ov-superagent\releases'))) { throw "HOME was not used:`n$output" }
    if (Test-Path -LiteralPath (Join-Path $profileIgnored '.ov-superagent')) { throw 'USERPROFILE won over HOME' }

    # ---- a legacy pre-release install is stopped, never migrated --------------
    # The legacy pm2 is a batch fake that records its calls; its data must stay.
    $legacyRoot = Join-Path $work 'legacy-root'
    $legacyHome = Join-Path $legacyRoot '.vika'
    $legacyBin = [IO.Path]::Combine($legacyHome, 'releases', '0.4.0', 'bin')
    [IO.Directory]::CreateDirectory($legacyBin) | Out-Null
    [IO.Directory]::CreateDirectory((Join-Path $legacyHome 'pm2')) | Out-Null
    Set-Content -LiteralPath (Join-Path $legacyHome 'config.json') -Value 'keep-me' -Encoding ascii
    $legacyCalls = Join-Path $work 'legacy-calls.txt'
    Set-Content -LiteralPath (Join-Path $legacyBin 'pm2.cmd') -Encoding ascii -Value @(
        '@echo off',
        "echo %PM2_HOME% %*>>`"$legacyCalls`"",
        'if "%1"=="jlist" echo [{"name":"vika-primary","pm2_env":{"name":"vika-primary"}},{"name":"vika-web"},{"name":"vika-updater"},{"name":"other"}]',
        'exit /b 0'
    )
    $appData = Join-Path $work 'appdata'
    $startup = [IO.Path]::Combine($appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
    [IO.Directory]::CreateDirectory($startup) | Out-Null
    Set-Content -LiteralPath (Join-Path $startup 'vika-autostart.vbs') -Value 'legacy' -Encoding ascii
    $legacyInstallHome = Join-Path $work 'legacy-install-home'
    $saved = @{ OV_SUPERAGENT_LEGACY_ROOT = $env:OV_SUPERAGENT_LEGACY_ROOT; APPDATA = $env:APPDATA }
    $env:OV_SUPERAGENT_LEGACY_ROOT = $legacyRoot
    $env:APPDATA = $appData
    try { $run = Invoke-Installer -Arguments @('-File', $first, '-NoSetup', '-Lang', 'en') -Root $legacyInstallHome }
    finally { foreach ($key in $saved.Keys) { Set-Item -LiteralPath "Env:$key" -Value $saved[$key] } }
    if ($run.Code -ne 0) { throw "a legacy install blocked the install:`n$($run.Output)" }
    if ($run.Output -notmatch 'found a legacy install') { throw "the legacy install is not reported:`n$($run.Output)" }
    $recorded = Get-Content -LiteralPath $legacyCalls -Raw
    foreach ($app in @('vika-primary', 'vika-web', 'vika-updater')) {
        if ($recorded -notmatch "delete $app") { throw "legacy app $app was not deleted:`n$recorded" }
    }
    if ($recorded -match 'delete other') { throw "an unrelated pm2 app was deleted:`n$recorded" }
    if ($recorded -notmatch [regex]::Escape((Join-Path $legacyHome 'pm2'))) { throw "the legacy PM2_HOME was not used:`n$recorded" }
    if (Test-Path -LiteralPath (Join-Path $startup 'vika-autostart.vbs')) { throw 'the legacy Startup entry is still active' }
    if (-not (Test-Path -LiteralPath (Join-Path $startup 'vika-autostart.vbs.disabled'))) { throw 'the legacy Startup entry was not kept as .disabled' }
    if ((Get-Content -LiteralPath (Join-Path $legacyHome 'config.json') -Raw).Trim() -ne 'keep-me') { throw 'legacy data was changed' }
    if (Test-Path -LiteralPath (Join-Path $legacyInstallHome 'config.json')) { throw 'legacy config was migrated' }

    # ---- a preview-channel install is migrated, and its leftovers removed ----
    # Machines installed from the preview channel name their release metadata
    # windows-preview.json and may have left a staging directory behind. A
    # rerun of the installer renames the metadata in every kept release and
    # removes what an interrupted install staged, so current, rollback and the
    # version they report keep working.
    $migrateHome = Join-Path $work 'migrate-home'
    $oldRelease = Join-Path $migrateHome 'releases/0.4.0-windows-test'
    [IO.Directory]::CreateDirectory($oldRelease) | Out-Null
    Set-Content -LiteralPath (Join-Path $oldRelease 'windows-preview.json') -Encoding ascii `
        -Value '{"version":"0.4.0-windows-test","platform":"win32-x64","channel":"windows-preview"}'
    Set-Content -LiteralPath (Join-Path $oldRelease 'old-release.txt') -Value 'keep-me' -Encoding ascii
    Set-Content -LiteralPath (Join-Path $migrateHome 'current') -Value $oldRelease -Encoding ascii
    $orphan = Join-Path $migrateHome 'releases/.pending-4242'
    [IO.Directory]::CreateDirectory($orphan) | Out-Null
    Set-Content -LiteralPath (Join-Path $orphan 'half-unpacked.txt') -Value 'left behind' -Encoding ascii
    $migrating = New-Fixture 'migrating' -Version '0.10.0-windows-test'
    $run = Invoke-Installer -Arguments @('-File', $migrating, '-NoSetup', '-Lang', 'en') -Root $migrateHome
    if ($run.Code -ne 0) { throw "the install over a preview-channel release failed:`n$($run.Output)" }
    if ($run.Output -notmatch 'preview channel now use[s]? release\.json') { throw "the migration is not reported:`n$($run.Output)" }
    if (Test-Path -LiteralPath (Join-Path $oldRelease 'windows-preview.json')) { throw 'the old metadata name is still there' }
    $migratedMetadata = Join-Path $oldRelease 'release.json'
    if (-not (Test-Path -LiteralPath $migratedMetadata)) { throw 'the old metadata was not renamed' }
    if ((Get-Content -LiteralPath $migratedMetadata -Raw) -notmatch '0\.4\.0-windows-test') { throw 'the migrated metadata lost its version' }
    if ((Get-Content -LiteralPath (Join-Path $oldRelease 'old-release.txt') -Raw).Trim() -ne 'keep-me') { throw 'the migration changed the release tree' }
    if (Test-Path -LiteralPath $orphan) { throw 'a staging directory from an interrupted install was left behind' }
    if ((Resolve-LinkOrFile (Join-Path $migrateHome 'current')) -ne [IO.Path]::GetFullPath((Join-Path $migrateHome 'releases/0.10.0-windows-test'))) { throw 'current did not move to the new release' }
    if ((Resolve-LinkOrFile (Join-Path $migrateHome 'rollback')) -ne [IO.Path]::GetFullPath($oldRelease)) { throw 'rollback does not point at the migrated release' }

    # ---- OpenViking is reported, not required -------------------------------
    $ov = New-Fixture 'ov' -Version '0.9.0-windows-test' -OvCheck
    $run = Invoke-Installer -Arguments @('-File', $ov, '-Lang', 'en')
    if ($run.Code -ne 0) { throw "an unavailable OpenViking stopped the install:`n$($run.Output)" }
    if ($run.Output -notmatch 'OpenViking check failed') { throw "the OpenViking result is not reported:`n$($run.Output)" }

    if (Get-ChildItem -LiteralPath $releases -Filter '.pending-*' -Force) { throw 'a staging directory was left in releases' }
    Write-Host 'Installer tests passed: isolated and default layouts, legacy stop, preview-channel migration, idempotency, rollback, launcher, lock, checksum, traversal, platform, runtime, OpenViking.'
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
