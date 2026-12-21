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
# Optional checks:
#   this file in the repository:  superagent/scripts/bootstrap.sh
#   the installer:                superagent/scripts/install.sh
#   compare the served copy with the repository copy:
#     diff <(curl -fsSL https://openviking.ai/superagent/install) \
#          <(curl -fsSL https://raw.githubusercontent.com/volcengine/OpenViking/feat/vika/superagent/scripts/bootstrap.sh)
#   the same file is attached to the openviking-superagent-latest GitHub release:
#     https://github.com/volcengine/OpenViking/releases/download/openviking-superagent-latest/bootstrap.sh
#
# What this script does:
#   1. Downloads install.sh into a new temp directory from two places at once:
#      the TOS bucket https://ovrelease.tos-cn-beijing.volces.com/superagent and
#      the openviking-superagent-latest release on GitHub
#      (https://github.com/volcengine/OpenViking/releases). Both publish the same
#      installer; the first copy that arrives and passes step 2 is used.
#      OV_SUPERAGENT_DOWNLOAD_BASE replaces the TOS bucket and then is the only
#      place asked, unless OV_SUPERAGENT_GITHUB_BASE is set as well (an empty
#      OV_SUPERAGENT_GITHUB_BASE skips GitHub).
#   2. Refuses to run a copy unless line 1 is a shebang and the first lines name
#      the OpenViking SuperAgent installer.
#   3. Runs it with sh and your arguments (--version, --lang, --no-setup; see its
#      header), reading input from the terminal, with OV_SUPERAGENT_SOURCE=tos
#      or github naming where the copy came from: the installer asks that place
#      for the latest version first, then downloads from whichever place it
#      measures faster and falls back to the other. Then it deletes the temp
#      directory and exits with the installer's status.
# It sends nothing else. The installer's header lists the version query it
# makes and how DO_NOT_TRACK turns it off.

is_installer() {
  head -n 1 "$1" | grep -q '^#!' && head -n 6 "$1" | grep -q '^# OpenViking SuperAgent installer\.$'
}

installer_url() {
  if [ "$1" = github ]; then printf '%s/openviking-superagent-latest/install.sh' "$github"; else printf '%s/install.sh' "$base"; fi
}

# Leaves the first good copy in $workdir/install.sh and its place in $winner.
# Each download is a curl of its own, so a slower one is stopped, not orphaned.
fetch_installer() {
  tos_job=""
  github_job=""
  sources="tos"
  [ -z "$github" ] || sources="tos github"
  for src in $sources; do
    curl -fsSL --connect-timeout 10 -m 120 -o "$workdir/$src.sh" "$(installer_url "$src")" 2>"$workdir/$src.err" &
    if [ "$src" = github ]; then github_job=$!; else tos_job=$!; fi
  done
  while [ -n "$tos_job$github_job" ]; do
    for src in $sources; do
      if [ "$src" = github ]; then job=$github_job; else job=$tos_job; fi
      if [ -z "$job" ] || kill -0 "$job" 2>/dev/null; then continue; fi
      if [ "$src" = github ]; then github_job=""; else tos_job=""; fi
      # A failure is reported only if the other source fails too.
      if ! wait "$job"; then
        echo "ov-superagent: could not download $(installer_url "$src")" >>"$workdir/$src.err"
      elif ! is_installer "$workdir/$src.sh"; then
        echo "ov-superagent: $(installer_url "$src") is not the OpenViking SuperAgent installer" >>"$workdir/$src.err"
      else
        winner=$src
        mv "$workdir/$src.sh" "$workdir/install.sh"
        stop_downloads
        return 0
      fi
    done
    [ -z "$tos_job$github_job" ] || sleep 0.1
  done
  for src in $sources; do cat "$workdir/$src.err" >&2; done
  return 1
}

stop_downloads() {
  for job in $tos_job $github_job; do kill "$job" 2>/dev/null || true; wait "$job" 2>/dev/null || true; done
  tos_job=""
  github_job=""
}

# All in one function, so nothing runs until the whole script has arrived.
main() {
  base="${OV_SUPERAGENT_DOWNLOAD_BASE:-https://ovrelease.tos-cn-beijing.volces.com/superagent}"
  base="${base%/}"
  if [ "${OV_SUPERAGENT_GITHUB_BASE+set}" = set ]; then github=$OV_SUPERAGENT_GITHUB_BASE
  elif [ -n "${OV_SUPERAGENT_DOWNLOAD_BASE:-}" ]; then github=""
  else github=https://github.com/volcengine/OpenViking/releases/download; fi
  github="${github%/}"
  tos_job=""
  github_job=""
  workdir=$(mktemp -d "${TMPDIR:-/tmp}/ov-superagent-install.XXXXXX") || exit 1
  trap 'stop_downloads; rm -rf "$workdir"' EXIT
  trap 'stop_downloads; rm -rf "$workdir"; exit 130' INT TERM
  fetch_installer || exit 1
  # Not this script's stdin, which may be the rest of a piped download.
  input=/dev/null
  if { true </dev/tty; } 2>/dev/null; then input=/dev/tty; fi
  status=0
  OV_SUPERAGENT_SOURCE=$winner sh "$workdir/install.sh" "$@" <"$input" || status=$?
  exit "$status"
}

main "$@"
