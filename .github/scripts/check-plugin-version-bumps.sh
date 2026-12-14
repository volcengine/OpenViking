#!/usr/bin/env bash
# Fail when a distributed plugin changed without its version string.
#
# Claude Code resolves an installed plugin by the `version` in its manifest
# rather than by the commit the marketplace ref points at, so a frozen version
# string means users keep running the build they already have no matter how
# many fixes land on main. Other entries use their package or installer manifest;
# pi is copied wholesale and reports its manifest version on the wire.
#
# Usage: check-plugin-version-bumps.sh <base-ref>
set -euo pipefail

BASE_REF="${1:-}"
if [ -z "$BASE_REF" ]; then
  echo "usage: $0 <base-ref>" >&2
  exit 2
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

# <plugin directory>:<manifest holding the version>
# Magpie versions are set when preparing an explicit npm release. Shared
# changes still run Magpie's tests without forcing a bump in every PR.
PLUGINS=(
  "examples/agent-hook-plugin:examples/agent-hook-plugin/.claude-plugin/plugin.json"
  "examples/agent-hook-plugin:examples/agent-hook-plugin/.codex-plugin/plugin.json"
  "examples/agent-hook-plugin:examples/agent-hook-plugin/plugin.json"
  "examples/opencode-plugin:examples/opencode-plugin/package.json"
  "examples/dsh-memory-plugin:examples/dsh-memory-plugin/package.json"
  "examples/pi-coding-agent-extension:examples/pi-coding-agent-extension/package.json"
  "examples/hermes-plugin/node:examples/hermes-plugin/node/package.json"
)

# For the plugins listed above, treat shared library changes as plugin changes.
# Packaged plugins build their vendored copies at pack time.
SHARED_LIB=("examples/agent-hook-plugin/lib" "examples/memory-plugin-shared/lib")

read_version() { # read_version <ref-or-empty> <path>
  local ref="$1" path="$2" json
  if [ -n "$ref" ]; then
    json="$(git show "$ref:$path" 2>/dev/null)" || return 1
  else
    json="$(cat "$path")"
  fi
  printf '%s' "$json" | node -e '
let raw = "";
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  try { process.stdout.write(String(JSON.parse(raw).version || "")); }
  catch { process.exit(1); }
});
'
}

# Each host-facing manifest must report the distributed agent-hook version.
# Kimi also exposes kimi.plugin.json to the host and its marketplace, and
# CodeBuddy and Qoder resolve an installed plugin by the manifest version, so
# keep them aligned with the integration and root manifests.
PAIRED=(
  "examples/agent-hook-plugin/plugin.json:examples/agent-hook-plugin/.claude-plugin/plugin.json"
  "examples/agent-hook-plugin/plugin.json:examples/agent-hook-plugin/.codex-plugin/plugin.json"
  "examples/agent-hook-plugin/plugin.json:examples/agent-hook-plugin/hosts/cursor/openviking.integration.json"
  "examples/agent-hook-plugin/plugin.json:examples/agent-hook-plugin/hosts/trae/openviking.integration.json"
  "examples/agent-hook-plugin/plugin.json:examples/agent-hook-plugin/hosts/zcode/openviking.integration.json"
  "examples/agent-hook-plugin/plugin.json:examples/agent-hook-plugin/hosts/copilot/openviking.integration.json"
  "examples/agent-hook-plugin/plugin.json:examples/agent-hook-plugin/hosts/kimicode/openviking.integration.json"
  "examples/agent-hook-plugin/plugin.json:examples/agent-hook-plugin/hosts/kimicode/kimi.plugin.json"
  "examples/agent-hook-plugin/plugin.json:examples/agent-hook-plugin/hosts/codebuddy/plugin.json"
  "examples/agent-hook-plugin/plugin.json:examples/agent-hook-plugin/hosts/qoder/plugin.json"
)

failed=0
for entry in "${PAIRED[@]}"; do
  host="${entry%%:*}"
  integration="${entry#*:}"
  [ -f "$host" ] && [ -f "$integration" ] || continue
  host_version="$(read_version "" "$host")"
  integration_version="$(read_version "" "$integration")"
  if [ "$host_version" != "$integration_version" ]; then
    echo "::error file=$host::$host says $host_version and $integration says $integration_version."
    failed=1
  fi
done

# Hermes installs its Node bridge from npm at the exact version the plugin's
# package.json pins, and the release publishes the bridge at its own version,
# so one Hermes plugin version names all four.
hermes="$(node -e '
const { readFileSync } = require("node:fs");
const read = (path) => readFileSync("examples/hermes-plugin/" + path, "utf8");
const lock = JSON.parse(read("package-lock.json"));
const versions = {
  "plugin.yaml": read("plugin.yaml").match(/^version:\s*"?([^"\s]+)/m)?.[1],
  "pyproject.toml": read("pyproject.toml").match(/^version\s*=\s*"([^"]+)"/m)?.[1],
  "package.json dependency": JSON.parse(read("package.json")).dependencies?.["@openviking/hermes-plugin"],
  "node/package.json": JSON.parse(read("node/package.json")).version,
  "package-lock.json dependency": lock.packages?.[""]?.dependencies?.["@openviking/hermes-plugin"],
  "package-lock.json resolved version": lock.packages?.["node_modules/@openviking/hermes-plugin"]?.version,
};
if (new Set(Object.values(versions)).size !== 1) console.log(JSON.stringify(versions));
')"
if [ -n "$hermes" ]; then
  echo "::error file=examples/hermes-plugin/plugin.yaml::Hermes plugin versions differ: $hermes"
  failed=1
fi

for entry in "${PLUGINS[@]}"; do
  dir="${entry%%:*}"
  manifest="${entry#*:}"

  # Tests and type declarations do not change the distributed plugin runtime.
  changed="$(git diff --name-only "$BASE_REF...HEAD" -- "$dir" "${SHARED_LIB[@]}" \
    ':(exclude)**/*.test.mjs' ':(exclude)**/tests/**' ':(exclude)**/*.d.mts' | grep -v '/node_modules/' || true)"
  [ -n "$changed" ] || continue

  # A plugin added in this branch has no baseline version to compare against.
  before="$(read_version "$BASE_REF" "$manifest")" || continue
  after="$(read_version "" "$manifest")"

  if [ "$before" = "$after" ]; then
    echo "::error file=$manifest::$dir changed but its version is still $after."
    echo "  Hosts install by this string, so users receive nothing until it moves."
    echo "  Files changed:"
    printf '    %s\n' $changed
    failed=1
  else
    echo "ok: $dir  $before -> $after"
  fi
done

exit "$failed"
