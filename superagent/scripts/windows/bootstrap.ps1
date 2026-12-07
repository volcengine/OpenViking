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
# Optional checks (these need github.com; the install itself does not):
#   this file in the repository:  superagent/scripts/windows/bootstrap.ps1
#   the installer:                superagent/scripts/windows/install-preview.ps1
#   compare the served copy with the repository copy:
#     (irm https://openviking.ai/superagent/install.ps1) -eq (irm https://raw.githubusercontent.com/volcengine/OpenViking/main/superagent/scripts/windows/bootstrap.ps1)
#
# What this script does:
#   1. Downloads install.ps1 from https://ovrelease.tos-cn-beijing.volces.com/superagent,
#      or from OV_SUPERAGENT_DOWNLOAD_BASE when it is set. It is kept in memory,
#      as `irm ... | iex` keeps it.
#   2. Refuses to run it unless its first lines name the OpenViking SuperAgent
#      installer for Windows.
#   3. Runs it with your arguments (-Version, -Lang, -NoSetup, ...; see its header).
# It sends nothing else. The installer's header lists the version query it
# makes and how DO_NOT_TRACK turns it off.
# ASCII only and no BOM: through irm | iex a BOM would become a token.

& {
    $ErrorActionPreference = 'Stop'
    $base = if ($env:OV_SUPERAGENT_DOWNLOAD_BASE) { $env:OV_SUPERAGENT_DOWNLOAD_BASE } else { 'https://ovrelease.tos-cn-beijing.volces.com/superagent' }
    $url = $base.TrimEnd('/') + '/install.ps1'
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $text = Invoke-RestMethod -UseBasicParsing -Uri $url
    if ($text -isnot [string]) { throw "ov-superagent: $url is not the OpenViking SuperAgent installer" }
    $text = $text.TrimStart([char]0xFEFF)
    $head = @($text -split "`n" | Select-Object -First 6)
    if (-not ($head | Where-Object { $_ -match '^# OpenViking SuperAgent installer for Windows' })) {
        throw "ov-superagent: $url is not the OpenViking SuperAgent installer"
    }
    $installer = [scriptblock]::Create($text)
    & $installer @args
} @args
