#!/usr/bin/env bash
# Print a JSON object mapping each channels.json harness name to its plugin
# manifest version under <repo-root>/examples.

set -euo pipefail

ROOT="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)}"
EXAMPLES="${ROOT}/examples"

read_version() {
  local manifest="$1"
  local path="${EXAMPLES}/${manifest}"
  if [ ! -f "${path}" ]; then
    echo "read-plugin-versions.sh: missing manifest ${path}" >&2
    return 1
  fi
  local ver
  ver="$(jq -er '.version | strings | select(length > 0)' "${path}")" || {
    echo "read-plugin-versions.sh: invalid or missing .version in ${path}" >&2
    return 1
  }
  printf '%s' "${ver}"
}

CODEX_VERSION="$(read_version 'agent-hook-plugin/.codex-plugin/plugin.json')"
CLAUDE_VERSION="$(read_version 'agent-hook-plugin/.claude-plugin/plugin.json')"
CURSOR_VERSION="$(read_version 'agent-hook-plugin/hosts/cursor/openviking.integration.json')"
TRAE_VERSION="$(read_version 'agent-hook-plugin/hosts/trae/openviking.integration.json')"
TRAE_CN_VERSION="$(read_version 'agent-hook-plugin/hosts/trae/openviking.integration.json')"
TRAE_CLI_VERSION="$(read_version 'agent-hook-plugin/.codex-plugin/plugin.json')"
ZCODE_VERSION="$(read_version 'agent-hook-plugin/hosts/zcode/openviking.integration.json')"
KIMICODE_VERSION="$(read_version 'agent-hook-plugin/hosts/kimicode/kimi.plugin.json')"
CODEBUDDY_VERSION="$(read_version 'agent-hook-plugin/hosts/codebuddy/plugin.json')"
QODER_VERSION="$(read_version 'agent-hook-plugin/hosts/qoder/plugin.json')"
ANTIGRAVITY_VERSION="$(read_version 'agent-hook-plugin/plugin.json')"
COPILOT_VERSION="$(read_version 'agent-hook-plugin/hosts/copilot/openviking.integration.json')"
MCODE_VERSION="$(read_version 'agent-hook-plugin/hosts/mcode/openviking.integration.json')"
KILO_VERSION="$(read_version 'agent-hook-plugin/plugin.json')"
OPENCODE_VERSION="$(read_version 'opencode-plugin/package.json')"
PI_VERSION="$(read_version 'pi-coding-agent-extension/package.json')"
DSH_VERSION="$(read_version 'dsh-memory-plugin/package.json')"

jq -n \
  --arg codex "${CODEX_VERSION}" \
  --arg claude "${CLAUDE_VERSION}" \
  --arg cursor "${CURSOR_VERSION}" \
  --arg trae "${TRAE_VERSION}" \
  --arg trae_cn "${TRAE_CN_VERSION}" \
  --arg trae_cli "${TRAE_CLI_VERSION}" \
  --arg zcode "${ZCODE_VERSION}" \
  --arg kimicode "${KIMICODE_VERSION}" \
  --arg codebuddy "${CODEBUDDY_VERSION}" \
  --arg qoder "${QODER_VERSION}" \
  --arg antigravity "${ANTIGRAVITY_VERSION}" \
  --arg copilot "${COPILOT_VERSION}" \
  --arg mcode "${MCODE_VERSION}" \
  --arg kilo "${KILO_VERSION}" \
  --arg opencode "${OPENCODE_VERSION}" \
  --arg pi "${PI_VERSION}" \
  --arg dsh "${DSH_VERSION}" \
  '{
    codex: $codex,
    claude: $claude,
    cursor: $cursor,
    trae: $trae,
    "trae-cn": $trae_cn,
    "trae-cli": $trae_cli,
    zcode: $zcode,
    kimicode: $kimicode,
    codebuddy: $codebuddy,
    qoder: $qoder,
    antigravity: $antigravity,
    copilot: $copilot,
    mcode: $mcode,
    kilo: $kilo,
    opencode: $opencode,
    pi: $pi,
    dsh: $dsh
  }'
