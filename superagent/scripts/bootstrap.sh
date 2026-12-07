#!/bin/sh
# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd. and the OpenViking contributors.
# SPDX-License-Identifier: AGPL-3.0

# OpenViking SuperAgent installer (bootstrap). Served at
# https://openviking.ai/superagent/install; everyone gets these same bytes.
#
#   curl -fsSL https://openviking.ai/superagent/install | sh
#   curl -fsSL https://openviking.ai/superagent/install | sh -s -- --lang en
#
# In short:
#   - Open source. This script, the installer and every release it installs are
#     built from https://github.com/volcengine/OpenViking (AGPL-3.0, under
#     superagent/) by its GitHub Actions workflows.
#   - It downloads the published installer and runs it. No sudo. Nothing is
#     written outside $HOME except a temp directory.
#
# Optional checks (these need github.com; the install itself does not):
#   this file in the repository:  superagent/scripts/bootstrap.sh
#   the installer:                superagent/scripts/install.sh
#   compare the served copy with the repository copy:
#     diff <(curl -fsSL https://openviking.ai/superagent/install) \
#          <(curl -fsSL https://raw.githubusercontent.com/volcengine/OpenViking/main/superagent/scripts/bootstrap.sh)
#
# What this script does:
#   1. Downloads install.sh into a new temp directory from
#      https://ovrelease.tos-cn-beijing.volces.com/superagent, or from
#      OV_SUPERAGENT_DOWNLOAD_BASE when it is set.
#   2. Refuses to run it unless line 1 is a shebang and the first lines name the
#      OpenViking SuperAgent installer.
#   3. Runs it with sh and your arguments (--version, --lang, --no-setup; see its
#      header), reading input from the terminal, then deletes the temp directory
#      and exits with the installer's status.
# It sends nothing else. The installer's header lists the version query it
# makes and how DO_NOT_TRACK turns it off.

is_installer() {
  head -n 1 "$1" | grep -q '^#!' && head -n 6 "$1" | grep -q '^# OpenViking SuperAgent installer\.$'
}

# All in one function, so nothing runs until the whole script has arrived.
main() {
  base="${OV_SUPERAGENT_DOWNLOAD_BASE:-https://ovrelease.tos-cn-beijing.volces.com/superagent}"
  base="${base%/}"
  workdir=$(mktemp -d "${TMPDIR:-/tmp}/ov-superagent-install.XXXXXX") || exit 1
  trap 'rm -rf "$workdir"' EXIT
  trap 'rm -rf "$workdir"; exit 130' INT TERM
  if ! curl -fsSL --connect-timeout 10 -m 120 -o "$workdir/install.sh" "$base/install.sh"; then
    echo "ov-superagent: could not download $base/install.sh" >&2
    exit 1
  fi
  if ! is_installer "$workdir/install.sh"; then
    echo "ov-superagent: $base/install.sh is not the OpenViking SuperAgent installer" >&2
    exit 1
  fi
  # Not this script's stdin, which may be the rest of a piped download.
  input=/dev/null
  if { true </dev/tty; } 2>/dev/null; then input=/dev/tty; fi
  status=0
  sh "$workdir/install.sh" "$@" <"$input" || status=$?
  exit "$status"
}

main "$@"
