# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

# OpenViking SuperAgent installer for Windows (bootstrap). Served at
# https://openviking.ai/superagent/install.ps1; everyone gets these same bytes.
#
#   irm https://openviking.ai/superagent/install.ps1 | iex
#   & ([scriptblock]::Create((irm https://openviking.ai/superagent/install.ps1))) -Version <version> -Lang en
#
# In short:
#   - Open source. This script, the installer and every release it installs are
#     built from https://github.com/volcengine/OpenViking (AGPL-3.0, under
#     superagent/) by its GitHub Actions workflows.
#   - It downloads the published installer and runs it. No administrator rights.
#
# Optional checks:
#   this file in the repository:  superagent/scripts/windows/bootstrap.ps1
#   the installer:                superagent/scripts/windows/install-preview.ps1
#   compare the served copy with the repository copy:
#     (irm https://openviking.ai/superagent/install.ps1) -eq (irm https://raw.githubusercontent.com/volcengine/OpenViking/feat/vika/superagent/scripts/windows/bootstrap.ps1)
#   the same file is attached to the openviking-superagent-latest GitHub release:
#     https://github.com/volcengine/OpenViking/releases/download/openviking-superagent-latest/bootstrap.ps1
#
# What this script does:
#   1. Downloads install.ps1 from two places at once: the TOS bucket
#      https://ovrelease.tos-cn-beijing.volces.com/superagent and the
#      openviking-superagent-latest release on GitHub
#      (https://github.com/volcengine/OpenViking/releases). Both publish the same
#      installer; the first copy that arrives and passes step 2 is used. It is
#      kept in memory, as `irm ... | iex` keeps it. OV_SUPERAGENT_DOWNLOAD_BASE
#      replaces the TOS bucket and then is the only place asked, unless
#      OV_SUPERAGENT_GITHUB_BASE is set as well.
#   2. Refuses to run a copy unless its first lines name the OpenViking
#      SuperAgent installer for Windows.
#   3. Runs it with your arguments (-Version, -Lang, -NoSetup, ...; see its
#      header), with OV_SUPERAGENT_SOURCE=tos or github naming where the copy
#      came from: the installer asks that place for the latest version first,
#      then downloads from whichever place it measures faster and falls back to
#      the other. The variable is restored afterwards.
# It sends nothing else. The installer's header lists the version query it
# makes and how DO_NOT_TRACK turns it off.
# ASCII only and no BOM: through irm | iex a BOM would become a token.

& {
    $ErrorActionPreference = 'Stop'
    $base = if ($env:OV_SUPERAGENT_DOWNLOAD_BASE) { $env:OV_SUPERAGENT_DOWNLOAD_BASE } else { 'https://ovrelease.tos-cn-beijing.volces.com/superagent' }
    $github = if (Test-Path Env:OV_SUPERAGENT_GITHUB_BASE) { $env:OV_SUPERAGENT_GITHUB_BASE } elseif ($env:OV_SUPERAGENT_DOWNLOAD_BASE) { '' } else { 'https://github.com/volcengine/OpenViking/releases/download' }
    $sources = @(@{ Name = 'tos'; Url = $base.TrimEnd('/') + '/install.ps1' })
    if ($github) { $sources += @{ Name = 'github'; Url = $github.TrimEnd('/') + '/openviking-superagent-latest/install.ps1' } }
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    Add-Type -AssemblyName System.Net.Http
    # HttpClient decodes UTF-8 when the server names no charset, as GitHub does not.
    $client = New-Object System.Net.Http.HttpClient
    $client.Timeout = [TimeSpan]::FromSeconds(120)
    $tasks = New-Object System.Collections.Generic.List[System.Threading.Tasks.Task]
    $owners = New-Object System.Collections.Generic.List[object]
    $text = $null
    $winner = $null
    try {
        foreach ($source in $sources) { $tasks.Add($client.GetStringAsync($source.Url)); $owners.Add($source) }
        while ($tasks.Count -gt 0 -and -not $winner) {
            $index = [System.Threading.Tasks.Task]::WaitAny($tasks.ToArray(), 250)
            if ($index -lt 0) { continue }
            $task = $tasks[$index]
            $source = $owners[$index]
            $tasks.RemoveAt($index)
            $owners.RemoveAt($index)
            if ($task.Status -ne [System.Threading.Tasks.TaskStatus]::RanToCompletion) {
                Write-Warning "ov-superagent: could not download $($source.Url): $($task.Exception.GetBaseException().Message)"
                continue
            }
            $candidate = ([string]$task.Result).TrimStart([char]0xFEFF)
            $head = @($candidate -split "`n" | Select-Object -First 6)
            if ($head | Where-Object { $_ -match '^# OpenViking SuperAgent installer for Windows' }) {
                $text = $candidate
                $winner = $source.Name
            } else {
                Write-Warning "ov-superagent: $($source.Url) is not the OpenViking SuperAgent installer"
            }
        }
    } finally { $client.Dispose() }
    if (-not $winner) { throw "ov-superagent: could not download the OpenViking SuperAgent installer from $(($sources | ForEach-Object { $_.Url }) -join ' or ')" }
    $installer = [scriptblock]::Create($text)
    $previous = $env:OV_SUPERAGENT_SOURCE
    $env:OV_SUPERAGENT_SOURCE = $winner
    try { & $installer @args } finally { $env:OV_SUPERAGENT_SOURCE = $previous }
} @args
