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
#     a terminal, it prints the same list and proceeds. With default settings
#     nothing is written outside $HOME except temporary files and the CLI, which
#     npm puts in its global directory (~/.local when that needs sudo).
#   - No sudo, with one exception: installing a missing dependency (below) on
#     Linux, or on a Mac without Homebrew, needs administrator rights. That
#     happens only when you answer yes to it or pass --with-dependencies.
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
# Missing dependencies: when Node.js is missing or older than 18, or on Linux
# unzip is missing and the core has to be downloaded, it shows the commands that
# install them and asks once. --with-dependencies (or
# OPENVIKING_WITH_DEPENDENCIES=1) runs them without asking. With --yes or
# without a terminal, and without --with-dependencies, it installs nothing,
# prints what is missing and exits 1. The commands:
#   macOS   brew install node; without Homebrew, the newest LTS .pkg from
#           nodejs.org, checked against its SHASUMS256.txt and installed with
#           /usr/sbin/installer through sudo, or through the macOS password
#           dialog when there is no terminal
#   Linux   apt-get, dnf, pacman or apk, the first one found: nodejs, npm and
#           unzip, as root or through sudo (sudo -n without a terminal)
# Uninstalling the plugin does not remove them.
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
#   Only to install a missing dependency: Homebrew's or the system package
#       manager's own repositories; on a Mac without Homebrew nodejs.org, or the
#       mirror of its /dist named by OPENVIKING_NODE_DIST (also asked for the
#       version to offer, before anything is installed).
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
#   dependencies  only when agreed to or asked for: Node.js, npm and unzip, where
#              the package manager puts them; the nodejs.org .pkg uses /usr/local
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
# examples/agent-hook-plugin/lib/atomic-write.mjs, cli-launch.mjs and
# managed-services.mjs (tests left out) under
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
  local lang="" prev="" arg locale node self="" entry="" base url bases
  local yes="" help="" with_dependencies="" missing="" need_node="" need_unzip=""
  work=""
  # The --install-node names are the earlier ones.
  case "${OPENVIKING_WITH_DEPENDENCIES:-${OPENVIKING_INSTALL_NODE:-}}" in ''|0) ;; *) with_dependencies=1 ;; esac
  for arg in "$@"; do
    # A value is not a flag. These flags take one: keep in step with FLAGS in installer/catalog.mjs.
    case "$prev" in
      --harness|--claude-bin|--claude-bins|--codex-bin|--codex-bins|--dsh-profile|--dist|--lang|--source|--url|--api-key|--account|--user)
        [ "$prev" != "--lang" ] || lang="$arg"
        prev=""
        continue
        ;;
    esac
    case "$arg" in
      --yes|-y) yes=1 ;;
      --help|-h) help=1 ;;
      --with-dependencies|--install-node) with_dependencies=1 ;;
    esac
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

  # Unset when bash reads the script from stdin (`curl ... | bash`).
  if [ -n "${BASH_SOURCE[0]:-}" ]; then
    self="$(cd "$(dirname "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd -P)" || self=""
  fi
  if [ -n "$self" ] && [ -f "$self/installer/install.mjs" ]; then
    entry="$self/installer/install.mjs"
  fi

  openviking_check_dependencies
  if [ -n "$missing" ] && [ -n "$help" ] && [ -z "$with_dependencies" ]; then
    printf '%s\n' "$(t 'OpenViking context plugin installer for macOS and Linux.' 'OpenViking 上下文插件安装脚本，用于 macOS 和 Linux。')" \
      "$(t "The full option list comes from the installer, which needs what is missing here: $missing." "完整的选项列表由安装脚本给出，运行它还缺少：${missing}。")" \
      "$(t 'Run the same command with --with-dependencies added to install that first, or install it yourself (Node.js: https://nodejs.org/en/download).' '在同一条命令后加上 --with-dependencies 可先安装缺少的依赖；也可以自行安装（Node.js：https://nodejs.org/en/download）。')"
    return 0
  fi
  [ -n "$entry" ] || command -v curl >/dev/null 2>&1 || { err 'curl not found; required to download the installer.'; return 1; }
  [ -z "$missing" ] || openviking_install_dependencies || return 1

  if [ -z "$entry" ]; then
    openviking_make_workdir || return 1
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

# The functions below use the variables and the t, info and err of openviking_install.

# A temp directory in $work, removed when the script ends.
openviking_make_workdir() {
  [ -z "$work" ] || return 0
  # Global, not local: the EXIT trap runs after openviking_install has returned.
  work="$(mktemp -d "${TMPDIR:-/tmp}/ov-install.XXXXXX")" || { err 'mktemp failed'; return 1; }
  trap 'rm -rf "$work"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
}

# Sets $node, and $missing to what has to be installed before the core can run.
openviking_check_dependencies() {
  local version
  need_node="" need_unzip=""
  if ! node="$(command -v node 2>/dev/null)"; then
    need_node="$(t 'Node.js 18+ (node not found)' 'Node.js 18+（未找到 node）')"
  else
    version="$("$node" -p 'process.versions.node' 2>/dev/null)"
    [ "${version%%.*}" -ge 18 ] 2>/dev/null \
      || need_node="$(t "Node.js 18+ (found ${version:-an unknown version} at $node)" "Node.js 18+（当前为 ${node}，版本 ${version:-未知}）")"
  fi
  [ -n "$entry" ] || command -v unzip >/dev/null 2>&1 || need_unzip="unzip"
  missing="$need_node${need_node:+${need_unzip:+, }}$need_unzip"
}

# Shows the commands that install $missing, asks unless told not to, and runs them.
openviking_install_dependencies() {
  local terminal="" commands="" rights="" reason="" pkg_url="" sudo="" answer="" installs_node="$need_node"
  # Where the core reads its answers too (terminalIo in installer/install.mjs).
  if [ -t 0 ]; then terminal="stdin"; elif { : </dev/tty; } 2>/dev/null; then terminal="/dev/tty"; fi

  openviking_plan_dependencies || { openviking_dependencies_failed; return 1; }
  if [ -n "$with_dependencies" ]; then
    info "$(t "Missing: $missing. Installing with:" "缺少：${missing}。将运行以下命令安装：")" >&2
    openviking_show_commands
  elif [ -n "$yes" ] || [ -z "$terminal" ]; then
    err "$(t "Missing: $missing. Nothing was installed." "缺少：${missing}。未安装任何内容。")"
    err "$(t 'To install it, run the same command again with --with-dependencies added. That runs:' '如需安装，请在同一条命令后加上 --with-dependencies 重新运行，它会运行：')"
    openviking_show_commands
    openviking_manual_install
    return 1
  else
    info "$(t "Missing: $missing. This installs it:" "缺少：${missing}。以下命令会安装它：")" >&2
    openviking_show_commands
    printf '%s ' "$(t 'Install now? [Y/n]' '现在安装？[Y/n]')" >&2
    # Never from a piped stdin: that is the script itself.
    if [ "$terminal" = "stdin" ]; then read -r answer; else read -r answer </dev/tty; fi || answer="n"
    case "$answer" in
      [nN]|[nN][oO])
        err "$(t 'Nothing was installed.' '未安装任何内容。')"
        openviking_manual_install
        return 1
        ;;
    esac
  fi

  if [ -n "$pkg_url" ]; then openviking_install_node_pkg; else openviking_run_commands; fi \
    || { openviking_dependencies_failed; return 1; }
  hash -r
  openviking_check_dependencies
  if [ -z "$missing" ]; then
    # Cancelling in the core then says that Node.js stays installed.
    [ -z "$installs_node" ] || export OPENVIKING_NODE_SOURCE=package
    return 0
  fi
  reason="$(t 'The install finished, but this is still missing: the package manager may only have an older Node.js, or another Node.js comes first on PATH.' '安装已完成，但仍缺少上述依赖：可能是包管理器提供的 Node.js 版本过低，或 PATH 中有另一个 Node.js 排在前面。')"
  openviking_dependencies_failed
  return 1
}

# Sets $commands (one per line; $pkg_url as well for the nodejs.org package) and $rights, or fails with $reason.
openviking_plan_dependencies() {
  local tool version packages dist="${OPENVIKING_NODE_DIST:-https://nodejs.org/dist}"
  # macOS ships unzip; only Node.js is installed there.
  if [ "$(uname -s)" = "Darwin" ] && [ -z "$need_node" ]; then return 1; fi
  if [ "$(uname -s)" = "Darwin" ] && command -v brew >/dev/null 2>&1; then
    commands="brew install node"
    return 0
  fi

  if [ "$(id -u)" != "0" ]; then
    if [ -n "$terminal" ]; then
      sudo="sudo"
      rights="$(t 'This needs administrator rights; sudo may ask for your password.' '这需要管理员权限，sudo 可能会要求输入密码。')"
    elif [ "$(uname -s)" = "Darwin" ]; then
      rights="$(t 'This needs administrator rights; macOS asks for an administrator password in a dialog.' '这需要管理员权限，macOS 会弹窗要求输入管理员密码。')"
    else
      sudo="sudo -n"
      rights="$(t 'This needs administrator rights; without a terminal, sudo has to work without a password.' '这需要管理员权限；没有终端时，sudo 必须无需密码即可使用。')"
    fi
  fi

  if [ "$(uname -s)" = "Darwin" ]; then
    # index.tab lists the newest version first; column 3 is the files, column 10 the LTS name.
    version="$(curl -fsSL --connect-timeout 10 -m 60 "${dist%/}/index.tab" \
      | awk -F '\t' '!found && $3 ~ /osx-x64-pkg/ && $10 != "-" { print $1; found = 1 }')"
    if [ -z "$version" ]; then
      reason="$(t "Could not find a Node.js LTS package for macOS at $dist." "未能在 $dist 找到适用于 macOS 的 Node.js LTS 安装包。")"
      return 1
    fi
    pkg_url="${dist%/}/$version/node-$version.pkg"
    commands="curl -fsSLO $pkg_url
${sudo:+$sudo }/usr/sbin/installer -pkg node-$version.pkg -target /"
    return 0
  fi

  packages="${need_node:+ nodejs npm}${need_unzip:+ unzip}"
  for tool in apt-get dnf pacman apk ''; do
    [ -n "$tool" ] && command -v "$tool" >/dev/null 2>&1 && break
  done
  case "$tool" in
    apt-get)
      openviking_apt_offers_node || return 1
      # Without recommends: npm's are a compiler toolchain, several hundred packages.
      commands="${sudo:+$sudo }apt-get update
${sudo:+$sudo }apt-get install -y --no-install-recommends$packages"
      ;;
    dnf) commands="${sudo:+$sudo }dnf install -y$packages" ;;
    pacman) commands="${sudo:+$sudo }pacman -S --needed --noconfirm$packages" ;;
    apk) commands="${sudo:+$sudo }apk add --no-cache$packages" ;;
    *)
      reason="$(t 'No supported package manager was found (apt-get, dnf, pacman or apk).' '未找到支持的包管理器（apt-get、dnf、pacman 或 apk）。')"
      return 1
      ;;
  esac
  if [ -n "$sudo" ] && ! command -v sudo >/dev/null 2>&1; then
    reason="$(t "Installing it with $tool needs administrator rights, and sudo was not found." "用 $tool 安装需要管理员权限，但未找到 sudo。")"
    return 1
  fi
}

# False when apt is known to have a Node.js that is too old, such as 12 on Ubuntu 22.04.
openviking_apt_offers_node() {
  local major
  [ -n "$need_node" ] || return 0
  major="$(LC_ALL=C apt-cache policy nodejs 2>/dev/null | sed -n 's/^ *Candidate: \([0-9]*:\)\{0,1\}\([0-9][0-9]*\).*/\2/p')"
  [ -n "$major" ] && [ "$major" -lt 18 ] || return 0
  reason="$(t "apt-get would install Node.js $major, which is too old." "apt-get 提供的 Node.js 版本是 ${major}，版本过低。")"
  return 1
}

openviking_show_commands() {
  printf '%s\n' "$commands" | sed 's/^/      /' >&2
  [ -z "$rights" ] || printf '    %s\n' "$rights" >&2
}

openviking_run_commands() {
  local command
  while IFS= read -r command; do
    # A new system knows its candidate only after apt-get update.
    case "$command" in *"apt-get install"*) openviking_apt_offers_node || return 1 ;; esac
    # Plain words, split on purpose. Not our stdin, which can be the script; sudo asks on the terminal itself.
    # shellcheck disable=SC2086
    $command </dev/null && continue
    reason="$(t "This command failed: $command" "命令执行失败：$command")"
    [ "$sudo" != "sudo -n" ] || reason="$reason
    $(t 'If sudo needs a password, run the commands above in a terminal, without -n.' '如果 sudo 需要密码，请在终端中运行上述命令，并去掉 -n。')"
    return 1
  done <<EOF
$commands
EOF
}

# The official package: it puts node and npm in /usr/local/bin.
openviking_install_node_pkg() {
  local file want got output
  openviking_make_workdir || return 1
  file="$work/${pkg_url##*/}"
  if ! curl -fsSL --connect-timeout 10 -o "$file" "$pkg_url"; then
    reason="$(t "Could not download $pkg_url" "无法下载 $pkg_url")"
    return 1
  fi
  want="$(curl -fsSL --connect-timeout 10 -m 60 "${pkg_url%/*}/SHASUMS256.txt" | awk -v name="${pkg_url##*/}" '$2 == name { print $1 }')"
  got="$(shasum -a 256 "$file" | awk '{ print $1 }')"
  if [ -z "$want" ] || [ "$want" != "$got" ]; then
    reason="$(t "$pkg_url could not be verified against its SHASUMS256.txt; it was not installed." "$pkg_url 未能通过 SHASUMS256.txt 校验，未安装。")"
    return 1
  fi
  if [ -n "$terminal" ] || [ "$(id -u)" = "0" ]; then
    # shellcheck disable=SC2086
    $sudo /usr/sbin/installer -pkg "$file" -target / </dev/null && return 0
    reason="$(t 'The Node.js package was not installed.' 'Node.js 安装包未能安装。')"
    return 1
  fi
  # No terminal for sudo: macOS asks in a dialog, after one that says what for.
  output="$(osascript -e 'on run argv' \
    -e "display dialog \"$(t 'OpenViking installer needs to install Node.js (the official package from nodejs.org). macOS will ask for an administrator password next.' 'OpenViking 安装脚本需要安装 Node.js（来自 nodejs.org 的官方安装包）。接下来 macOS 会要求输入管理员密码。')\" with title \"OpenViking\" buttons {\"$(t Cancel 取消)\", \"$(t Continue 继续)\"} default button \"$(t Continue 继续)\" cancel button \"$(t Cancel 取消)\" with icon note" \
    -e 'do shell script "/usr/sbin/installer -pkg " & quoted form of (item 1 of argv) & " -target /" with administrator privileges' \
    -e 'end run' "$file" 2>&1)" && return 0
  case "$output" in
    *"(-128)"*) reason="$(t 'Cancelled; Node.js was not installed.' '已取消，未安装 Node.js。')" ;;
    *) reason="$(t "macOS could not ask for an administrator password or install the package: $output" "macOS 无法弹窗请求管理员密码，或安装失败：$output")" ;;
  esac
  return 1
}

# Never names --with-dependencies: after a failure, an agent would run it again and again.
openviking_dependencies_failed() {
  err "$(t "Missing: $missing." "缺少：${missing}。")"
  [ -z "$reason" ] || err "$reason"
  openviking_manual_install
}

openviking_manual_install() {
  if [ -n "$need_node" ]; then
    err "$(t 'To install Node.js yourself, get version 18 or newer from https://nodejs.org/en/download, then run this command again.' '自行安装 Node.js：从 https://nodejs.org/en/download 获取 18 或更高版本，然后重新运行本命令。')"
  fi
  if [ -n "$need_unzip" ]; then
    err "$(t "To install unzip yourself, use your system's package manager, then run this command again." '自行安装 unzip：使用系统的包管理器安装，然后重新运行本命令。')"
  fi
  # Desktop brings its own runtime, so a Mac with only Desktop has no Node.js.
  if [ -n "$need_node" ] && openviking_has_dsh_desktop; then
    info "$(t 'Install it from DeepSeek Harness Desktop instead: Plugins → Add plugin → enter' '也可以在 DeepSeek Harness Desktop 中安装：插件 → 添加插件 → 输入') @openviking/dsh-memory-plugin → $(t 'Install, then turn it on if its switch is off' '安装，开关未打开时再打开')"
    info "$(t 'Then write the server to' '再把服务写入') ${OPENVIKING_CLI_CONFIG_FILE:-${OPENVIKING_HOME:-$HOME/.openviking}/ovcli.conf}: {\"url\": \"<server-url>\", \"api_key\": \"<api-key>\"}"
  fi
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
