# OpenViking context plugin installer for Windows (bootstrap). Served at https://openviking.ai/install.ps1 and
# https://openviking.net/install.ps1 (the PowerShell twin of /install); built from https://github.com/volcengine/OpenViking.
#
# Run it from PowerShell (Windows PowerShell 5.1 or PowerShell 7); --help lists every option:
#   irm https://openviking.ai/install.ps1 | iex
#   & ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --yes --url <server-url> --api-key <key>
# From cmd or CI, end with `exit $LASTEXITCODE` so the process exit code is the installer's:
#   powershell -NoProfile -Command "irm https://openviking.ai/install.ps1 | iex; exit $LASTEXITCODE"
#
# It asks https://docs.openviking.net/dl and https://docs.openviking.ai/dl (OPENVIKING_DOWNLOAD_BASE names others) for
# memory-plugin-shared/install.ps1 at once and takes the first copy whose first line is install.ps1's, so a location
# that never answers delays nothing. It runs in this session with your arguments and OPENVIKING_DOWNLOAD_BASE set to
# the location that served it, so the installer zip comes from the same place; install.ps1's header lists what that
# changes. ASCII and 5.1 syntax, like install.ps1.
& {
  # As install.ps1 does: an explicit protocol list (old .NET defaults) may lack TLS 1.2; SystemDefault (0) is left alone.
  if ([int][Net.ServicePointManager]::SecurityProtocol -ne 0) { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 }
  $raw = $env:OPENVIKING_DOWNLOAD_BASE
  # OPENVIKING_TOS_BASE is the name earlier installers read.
  if (-not $raw) { $raw = $env:OPENVIKING_TOS_BASE }
  if (-not $raw) { $raw = 'https://docs.openviking.net/dl https://docs.openviking.ai/dl' }
  $bases = @($raw -split '\s+' | Where-Object { $_ } | ForEach-Object { $_.TrimEnd('/') })
  $pending = New-Object System.Collections.ArrayList
  $failed = New-Object System.Collections.Generic.List[string]
  # As install.ps1 fetches its zip: WebClient (the system proxy), every location at once, a deadline.
  foreach ($base in $bases) {
    $url = "$base/memory-plugin-shared/install.ps1"
    try {
      $client = New-Object System.Net.WebClient
      $client.Headers['User-Agent'] = 'openviking-install-ps1'
      $client.Encoding = [Text.Encoding]::UTF8
      [void]$pending.Add(@{ Base = $base; Url = $url; Client = $client; Task = $client.DownloadStringTaskAsync([Uri]$url) })
    } catch { $failed.Add("${url}: $($_.Exception.Message)") }
  }
  $deadline = (Get-Date).AddSeconds(120)
  $chosen = $null
  try {
    while ($pending.Count -and -not $chosen -and ((Get-Date) -lt $deadline)) {
      # Short waits keep Ctrl+C responsive.
      $index = [Threading.Tasks.Task]::WaitAny([Threading.Tasks.Task[]]@($pending | ForEach-Object { $_.Task }), 200)
      if ($index -lt 0) { continue }
      $item = $pending[$index]
      $pending.RemoveAt($index)
      $item.Client.Dispose()
      if ($item.Task.Status -ne 'RanToCompletion') { $failed.Add("$($item.Url): $($item.Task.Exception.GetBaseException().Message)") }
      elseif ($item.Task.Result.StartsWith('# OpenViking context plugin installer for Windows. ', [StringComparison]::Ordinal)) { $chosen = $item }
      else { $failed.Add("$($item.Url) is not the OpenViking installer.") }
    }
  } finally {
    foreach ($item in $pending) {
      try { $item.Client.CancelAsync(); $item.Client.Dispose() } catch { }
      $failed.Add("$($item.Url): timed out")
    }
  }
  if ($chosen) {
    # install.ps1 sets $LASTEXITCODE and, run from text, does not exit.
    $saved = $env:OPENVIKING_DOWNLOAD_BASE
    $env:OPENVIKING_DOWNLOAD_BASE = $chosen.Base
    try { & ([scriptblock]::Create($chosen.Task.Result)) @args } finally { $env:OPENVIKING_DOWNLOAD_BASE = $saved }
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
