#!/usr/bin/env bash
#
# OpenViking Memory Plugin shared installer for Claude Code, Codex, Cursor,
# TRAE / TRAE CN, TraeCode CLI 2.0, ZCode, Kimi Code, CodeBuddy Code,
# Qoder CLI, GitHub Copilot CLI, MiniMax Code, OpenCode, pi, DeepSeek Harness (dsh)
# and DeepSeek Harness Desktop.
#
# In short:
#   - Open source. This script and every OpenViking file it installs are
#     built from https://github.com/volcengine/OpenViking (AGPL-3.0, 38,930
#     GitHub stars on 2026-09-29) by its GitHub Actions workflows.
#   - This script is a launcher: it finds Node.js, gets the installer core and
#     runs it. The core is Node.js code, in the repository at
#     examples/memory-plugin-shared/installer/; install.ps1 runs the same core
#     on Windows.
#   - It installs the OpenViking context plugin into the agents you pick and
#     points it at your OpenViking server, and installs the OpenViking CLI (ov)
#     from npm unless you uncheck it.
#   - It lists every change and asks before making any. With --yes, or without
#     a terminal, it prints the same list and proceeds. No sudo. With default
#     settings nothing is written outside $HOME except temporary files and the
#     CLI, which npm puts in its global directory (~/.local when that needs
#     sudo).
#
# Install without prompts:
#   curl -fsSL https://openviking.ai/install | bash -s -- --yes --url <server-url> --api-key <api-key>
# (https://openviking.ai/install is a short script that downloads this one and
# runs it; https://openviking.net/install serves the same.)
# The server URL and API key come from the user; without them it uses an
# existing ~/.openviking/ovcli.conf, then http://127.0.0.1:1933 without a key.
# It installs into the agents it detects (claude,codex when it detects none)
# and installs the CLI; --harness claude,codex,cli picks them, and --help lists
# every option and environment variable.
#
# Needs macOS or Linux, bash 3.2+, Node.js 18+ and curl; unzip to unpack the
# downloaded core and the plugin bundle, npm for the CLI.
#
# Where the core comes from: run from a repository checkout, the checkout's
# own (which installs the checkout's plugins; --source archive installs the
# release instead). Run any other way, such as piped from curl, it downloads
# memory-plugin-shared/installer.zip into a new temp directory from the first
# download location that serves it, checks that its marker file names the
# OpenViking installer, runs it and deletes the directory. A core that is
# neither a published build nor part of a checkout runs the published one.
#
# Hosts it contacts:
#   docs.openviking.net, docs.openviking.ai  The documentation site, which
#       serves the downloads under /dl from both hosts: this script, the
#       installer core (installer.zip), the plugin bundle
#       (memory-plugin-marketplace.zip), the Claude Code URL marketplace and
#       the Codex git marketplace. For everything but the core it asks both
#       for one small file and uses the host that answers first. Claude Code
#       and Codex fetch their marketplace from that host themselves, at
#       install and on their own update checks.
#   openviking.ai  The version check described below.
#   The OpenViking server given: GET /health, and /api/v1/system/status with
#       the API key.
#   The npm registry npm is configured with: the CLI (@openviking/cli and its
#       binary for this platform), pi's dependencies (npm ci) and the dsh
#       package (dsh plugin add, for DeepSeek Harness Desktop too).
# docs.openviking.ai is hosted on GitHub Pages. The installer itself never
# contacts github.com and never runs git.
#
# What it writes:
#   every run  ~/.openviking/ovcli.conf (the previous one kept as .bak.<time>)
#   claude     claude plugin marketplace add + plugin install; ~/.claude/settings.json
#              (marketplace auto-update, statusline)
#   codex      codex plugin marketplace add + plugin add; ~/.codex/config.toml
#              (plugin enabled, plugin hooks on)
#   trae-cli   the same through the TraeCode CLI, then removes the hooks an older
#              installer added to ~/.trae/cli/hooks.json and ~/.trae/traecli.toml
#   cursor     ~/.cursor/hooks.json, ~/.cursor/mcp.json, ~/.cursor/rules, ~/.cursor/skills
#   trae       ~/.trae/hooks.json, TRAE's mcp.json, ~/.trae/skills (trae-cn: ~/.trae-cn, TRAE CN)
#   zcode      ~/.zcode/cli/config.json, ~/.zcode/hooks.json, ~/.zcode/mcp.json, ~/.zcode/skills
#   kimicode   ~/.kimi-code/plugins
#   codebuddy  a local marketplace registered with codebuddy, installed from ~/.codebuddy/plugins
#   qoder      a local marketplace registered with qodercli (or qoderclicn), installed from ~/.qoder/plugins (or ~/.qoder-cn/plugins)
#   antigravity ~/.gemini/config/plugins/openviking-memory (the Antigravity app and agy)
#   copilot    $COPILOT_HOME (default ~/.copilot): hooks/openviking-copilot.json,
#              mcp-config.json, skills
#   mcode      $MINIMAX_DATA_DIR (default ~/.minimax): hooks.json, mcp.json, skills
#   opencode   ~/.config/opencode/plugins/openviking, openviking.js, opencode.json(c)
#   pi         ~/.pi/agent/extensions/openviking
#   dsh        dsh plugin add into the chosen profile
#   dsh-desktop (macOS) dsh plugin add into Desktop's profile, with the dsh
#              command inside DeepSeek Harness.app, while Desktop is quit
#   cli        npm install -g @openviking/cli: ov in npm's global bin directory,
#              or in ~/.local/bin when that needs sudo
# Cursor, TRAE, TRAE CN, ZCode, Antigravity, GitHub Copilot and MiniMax Code run their hooks from
# ~/.openviking/agent-integrations, where Kimi Code keeps its install helper and
# CodeBuddy Code and Qoder CLI their managed marketplaces.
# The plugin bundle is unpacked to ~/.openviking/memory-plugin-marketplace when
# a harness installs from it.
#
# Version check: after the confirmation, when installing from the release, it
# asks https://openviking.ai/install/v1/<harness>.json which release to
# install, once per selected harness. OPENVIKING_SKIP_VERSION_CHECK=1 skips the
# check and installs the latest release, which is also what happens when the
# check fails. The docs site holds the latest release only, so there the answer
# names it.
#
# Uninstall: every harness above, with
#   curl -fsSL https://openviking.ai/install | bash -s -- --uninstall --yes --harness <list>
# Without --yes and --harness it asks, with the harnesses that have OpenViking
# preselected. It lists what it removes before removing it. The CLI is removed
# only when selected (cli). A harness it cannot finish, such as one whose own
# CLI is missing, does not stop the others: the command to finish it is printed
# and the exit status is 1. Once no agent has the plugin, the installer's and the
# plugins' own files under ~/.openviking go too; ovcli.conf, data and logs stay.
#
# Optional check (needs github.com; the install does not): the docs site
# publishes this script and the core on every change to the main branch as
# <date>-<commit>. A published copy of this script is the repository's
# examples/memory-plugin-shared/install.sh at that commit, with only the
# INSTALLER_VERSION line changed; installer.zip holds that commit's
# examples/memory-plugin-shared/installer/ and lib/install/ and
# examples/agent-hook-plugin/lib/atomic-write.mjs and cli-launch.mjs (tests left out) under
# openviking-installer/, plus the marker file and installer/version.mjs, both
# naming the version. For the commit at the end of INSTALLER_VERSION:
#   diff <(curl -fsSL https://docs.openviking.net/dl/memory-plugin-shared/install.sh) \
#     <(curl -fsSL https://raw.githubusercontent.com/volcengine/OpenViking/<commit>/examples/memory-plugin-shared/install.sh)
#   curl -fsSLO https://docs.openviking.net/dl/memory-plugin-shared/installer.zip && unzip -q installer.zip
#   git -C <checkout at <commit>> diff --no-index --stat examples "$PWD/openviking-installer"
# Star count today: gh api repos/volcengine/OpenViking --jq .stargazers_count
# Documentation: https://docs.openviking.net or https://docs.openviking.ai

# Replaced with the published version when a pipeline publishes this file;
# names the commit to compare a published copy with.
# shellcheck disable=SC2034
INSTALLER_VERSION="dev"

# The whole launcher is one function, called on the last line: piped into
# bash, the script is read in full before anything runs.
openviking_install() {
  local lang="" prev="" arg locale node major self="" entry="" base url bases
  for arg in "$@"; do
    [ "$prev" != "--lang" ] || lang="$arg"
    prev="$arg"
  done
  # Before the core runs, it speaks the language the core will default to.
  if [ -z "$lang" ]; then
    locale="${OPENVIKING_LANG:-${LC_ALL:-${LANG:-}}}"
    case "$locale" in
      ''|C|C.*|POSIX) [ "$(uname -s)" != "Darwin" ] || locale="$(defaults read -g AppleLocale 2>/dev/null || true)" ;;
    esac
    case "$locale" in zh*|*zh_CN*|*zh_TW*|*zh_HK*) lang="zh" ;; esac
  fi
  t() { if [ "$lang" = "zh" ]; then printf '%s' "$2"; else printf '%s' "$1"; fi; }
  if [ -t 1 ]; then
    info() { printf '\033[0;32m==>\033[0m %s\n' "$*"; }
  else
    info() { printf '==> %s\n' "$*"; }
  fi
  err() { if [ -t 2 ]; then printf '\033[0;31mxx\033[0m  %s\n' "$*" >&2; else printf 'xx  %s\n' "$*" >&2; fi; }

  case "$(uname -s)" in
    # Git Bash, MSYS2 and Cygwin on Windows: the Windows installer is install.ps1.
    MINGW*|MSYS*|CYGWIN*)
      err "$(t 'This installer is for macOS and Linux. On Windows, run this in PowerShell:' '此安装器用于 macOS 和 Linux。在 Windows 上，请在 PowerShell 中运行：')"
      err "  irm https://openviking.ai/install.ps1 | iex"
      return 1
      ;;
  esac

  if ! node="$(command -v node 2>/dev/null)"; then
    err "$(t 'node not found. Install Node.js 18+.' '未找到 node，请先安装 Node.js 18+。')"
    # Desktop brings its own runtime, so a Mac with only Desktop has no Node.js.
    if openviking_has_dsh_desktop; then
      info "$(t 'Install it from DeepSeek Harness Desktop instead: Plugins → Add plugin → enter' '也可以在 DeepSeek Harness Desktop 中安装：插件 → 添加插件 → 输入') @openviking/dsh-memory-plugin → $(t 'Install, then turn it on if its switch is off' '安装，开关未打开时再打开')"
      info "$(t 'Then write the server to' '再把服务写入') ${OPENVIKING_CLI_CONFIG_FILE:-${OPENVIKING_HOME:-$HOME/.openviking}/ovcli.conf}: {\"url\": \"<server-url>\", \"api_key\": \"<api-key>\"}"
    fi
    return 1
  fi
  major="$("$node" -p 'process.versions.node.split(".")[0]' 2>/dev/null)" || major=0
  [ "${major:-0}" -ge 18 ] 2>/dev/null || { err "Node.js 18+ required; found $("$node" --version)."; return 1; }

  # Unset when bash reads the script from stdin (`curl ... | bash`).
  if [ -n "${BASH_SOURCE[0]:-}" ]; then
    self="$(cd "$(dirname "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd -P)" || self=""
  fi
  if [ -n "$self" ] && [ -f "$self/installer/install.mjs" ]; then
    entry="$self/installer/install.mjs"
  else
    command -v curl >/dev/null 2>&1 || { err 'curl not found; required to download the installer.'; return 1; }
    command -v unzip >/dev/null 2>&1 || { err 'unzip not found; required to unpack the installer.'; return 1; }
    # Global, not local: the EXIT trap runs after this function has returned.
    work="$(mktemp -d "${TMPDIR:-/tmp}/ov-install.XXXXXX")" || { err 'mktemp failed'; return 1; }
    trap 'rm -rf "$work"' EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    # OPENVIKING_TOS_BASE is the name earlier installers read.
    bases="${OPENVIKING_DOWNLOAD_BASE:-${OPENVIKING_TOS_BASE:-https://docs.openviking.net/dl https://docs.openviking.ai/dl}}"
    for base in $bases; do
      url="${base%/}/memory-plugin-shared/installer.zip"
      rm -rf "$work/core" "$work/installer.zip"
      curl -fsSL --connect-timeout 10 -m 120 -o "$work/installer.zip" "$url" 2>>"$work/errors" || continue
      if unzip -q "$work/installer.zip" -d "$work/core" >/dev/null 2>&1 \
        && grep -qF '"name":"openviking-installer"' "$work/core/openviking-installer/.openviking-installer" 2>/dev/null \
        && [ -f "$work/core/openviking-installer/memory-plugin-shared/installer/install.mjs" ]; then
        entry="$work/core/openviking-installer/memory-plugin-shared/installer/install.mjs"
        break
      fi
      err "$(t "$url is not the OpenViking installer." "$url 不是 OpenViking 安装脚本。")"
    done
    if [ -z "$entry" ]; then
      cat "$work/errors" >&2 2>/dev/null
      err "$(t 'Could not download the installer from:' '无法从以下地址下载安装脚本：') $bases"
      return 1
    fi
    # The published core runs as it is, without looking for another.
    export OPENVIKING_INSTALLER_REEXEC=0
  fi

  "$node" "$entry" "$@"
}

# DeepSeek Harness Desktop is on this Mac: its dsh command, or the profile it keeps.
openviking_has_dsh_desktop() {
  local launcher="Contents/Resources/runtime/cli/bin/dsh" path dir hops=0
  [ "$(uname -s)" = "Darwin" ] || return 1
  for path in "${OPENVIKING_DSH_DESKTOP_CLI:-}" "/Applications/DeepSeek Harness.app/$launcher" \
    "$HOME/Applications/DeepSeek Harness.app/$launcher"; do
    [ -z "$path" ] || [ ! -x "$path" ] || return 0
  done
  [ ! -d "${DSH_HOME:-$HOME/.dsh}/profiles/desktop" ] || return 0
  # Desktop's "Manage dsh Command…" links /usr/local/bin/dsh to its launcher.
  path="$(command -v dsh 2>/dev/null)" || return 1
  while [ -L "$path" ] && [ "$hops" -lt 40 ]; do
    dir="$(cd "$(dirname "$path")" && pwd -P)" || return 1
    path="$(readlink "$path")" || return 1
    case "$path" in /*) ;; *) path="$dir/$path" ;; esac
    hops=$((hops + 1))
  done
  case "$path" in *.app/"$launcher") return 0 ;; esac
  return 1
}

openviking_install "$@"
exit $?
