# OpenViking context plugin installer for Windows (bootstrap). Served at https://openviking.ai/install.ps1 and
# https://openviking.net/install.ps1 (the PowerShell twin of /install); built from https://github.com/volcengine/OpenViking.
#
# Run it from PowerShell (Windows PowerShell 5.1 or PowerShell 7); --help lists every option:
#   irm https://openviking.ai/install.ps1 | iex
#   & ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --yes --url <server-url> --api-key <key>
# From cmd or CI, end with `exit $LASTEXITCODE` so the process exit code is the installer's:
#   powershell -NoProfile -Command "irm https://openviking.ai/install.ps1 | iex; exit $LASTEXITCODE"
#
# It downloads memory-plugin-shared/install.ps1 from https://docs.openviking.net/dl, else https://docs.openviking.ai/dl
# (OPENVIKING_DOWNLOAD_BASE names others), one after the other, 15 seconds each: the file is small, and racing in 5.1
# needs the task code install.ps1 has for its zip. A copy whose first line is not install.ps1's is refused. It runs in
# this session with your arguments and OPENVIKING_DOWNLOAD_BASE set to the location that served it, so the installer
# zip comes from the same place; install.ps1's header lists what that changes. ASCII and 5.1 syntax, like install.ps1.
& {
  $ProgressPreference = 'SilentlyContinue'
  $raw = $env:OPENVIKING_DOWNLOAD_BASE
  # OPENVIKING_TOS_BASE is the name earlier installers read.
  if (-not $raw) { $raw = $env:OPENVIKING_TOS_BASE }
  if (-not $raw) { $raw = 'https://docs.openviking.net/dl https://docs.openviking.ai/dl' }
  $bases = @($raw -split '\s+' | Where-Object { $_ } | ForEach-Object { $_.TrimEnd('/') })
  $failed = @()
  foreach ($base in $bases) {
    $url = "$base/memory-plugin-shared/install.ps1"
    try {
      $text = [string](Invoke-RestMethod -Uri $url -UseBasicParsing -TimeoutSec 15 -ErrorAction Stop)
    } catch {
      $failed += "${url}: $($_.Exception.Message)"
      continue
    }
    if (-not $text.StartsWith('# OpenViking context plugin installer for Windows. ', [StringComparison]::Ordinal)) {
      $failed += "$url is not the OpenViking installer."
      continue
    }
    # install.ps1 sets $LASTEXITCODE and, run from text, does not exit.
    $saved = $env:OPENVIKING_DOWNLOAD_BASE
    $env:OPENVIKING_DOWNLOAD_BASE = $base
    try { & ([scriptblock]::Create($text)) @args } finally { $env:OPENVIKING_DOWNLOAD_BASE = $saved }
    return
  }
  foreach ($line in $failed) { $Host.UI.WriteErrorLine("xx  $line") }
  # OPENVIKING_LANG first, then the display language, as install.ps1 picks (en unless it starts with zh).
  $message = 'Could not download the OpenViking installer from: {0}'
  if ("$env:OPENVIKING_LANG$([Globalization.CultureInfo]::CurrentUICulture.Name)" -like 'zh*') {
    $message = [regex]::Unescape('\u65e0\u6cd5\u4ece\u4ee5\u4e0b\u5730\u5740\u4e0b\u8f7d OpenViking \u5b89\u88c5\u811a\u672c\uff1a{0}')
  }
  $Host.UI.WriteErrorLine('xx  ' + ($message -f ($bases -join ' ')))
  $global:LASTEXITCODE = 1
} @args

# As install.ps1 does: `exit` only when this text was read from a file, so an `irm | iex` window stays open.
if (({ }).File) { exit $LASTEXITCODE }
