#!/bin/sh
# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd. and the OpenViking contributors.
# SPDX-License-Identifier: AGPL-3.0

# OpenViking SuperAgent installer.
#
#   curl -fsSL <download base>/install.sh | sh
#   sh scripts/install.sh --file dist/superagent-<version>-<platform>.tar.gz   # a local build
#
# Installs the release for this machine under ~/.ov-superagent (releases/<version>,
# the `current` link, bin/ovsa + bin/ov-superagent) and then runs `ovsa setup` when the machine
# has no instance yet. Needs only sh, curl, tar and sha256sum or shasum: the
# desktop release brings its own Node, pm2 and lark-cli. Native Termux arm64
# reuses the linux-arm64 archive with Node >=22.19 and lark-cli from PATH;
# the installer does not install or change Termux packages.
#
# Options: --version <v> (default: latest), --file <archive>, --no-setup,
# --lang <zh|en>.
# Downloads: every release is published to two places, the TOS bucket in Beijing
# and GitHub Releases. Without --version, both are asked for `latest` at once and
# the first to answer names the version. Either way both then download the
# first 8 MB of that version's archive at once, for at most 5 seconds, and the
# faster one serves the install. The checksum and the archive always come from
# one place, and when either fails (missing, network, SHA-256 mismatch, or
# slower than half of what the other place measured, for 10 seconds) the same
# version is fetched from the other place instead.
# Environment: OV_SUPERAGENT_DOWNLOAD_BASE overrides where releases are downloaded from
# (that location only, unless OV_SUPERAGENT_GITHUB_BASE is set as well);
# OV_SUPERAGENT_GITHUB_BASE overrides the GitHub Releases location (empty skips it);
# OV_SUPERAGENT_SOURCE (tos or github, set by the bootstrap) names the place to
# ask for `latest` first, without a race, and to prefer when both are equally fast;
# OV_SUPERAGENT_LANG picks the language; NO_COLOR turns the colours off;
# OV_SUPERAGENT_RESOLVE_URL overrides the version query that counts the install
# (empty skips it); DO_NOT_TRACK (any value but empty or 0) skips it too.
# Native Termux: LARK_CLI_BIN may select an absolute executable instead of PATH.
set -eu
# Always ${NAME} before non-ASCII text: macOS /bin/sh (bash 3.2) counts
# UTF-8 lead bytes as name characters, so "$VERSION（" names another variable.

BASE="${OV_SUPERAGENT_DOWNLOAD_BASE:-__OV_SUPERAGENT_DOWNLOAD_BASE__}"
# A copy that was not published (one run from a checkout) uses the TOS bucket.
case "$BASE" in __OV_SUPERAGENT_*) BASE=https://ovrelease.tos-cn-beijing.volces.com/superagent ;; esac
# GitHub Releases: <base>/openviking-superagent-latest/latest and
# <base>/openviking-superagent@<version>/<file>.
if [ "${OV_SUPERAGENT_GITHUB_BASE+set}" = set ]; then GITHUB_BASE=$OV_SUPERAGENT_GITHUB_BASE
elif [ -n "${OV_SUPERAGENT_DOWNLOAD_BASE:-}" ]; then GITHUB_BASE=""
else GITHUB_BASE=https://github.com/volcengine/OpenViking/releases/download; fi
GITHUB_BASE=${GITHUB_BASE%/}
RESOLVE_URL="${OV_SUPERAGENT_RESOLVE_URL-https://openviking.net/install/v1/superagent.json}"
OV_SUPERAGENT_HOME="$HOME/.ov-superagent"
VERSION="${OV_SUPERAGENT_VERSION:-}"
FILE=""
RUN_SETUP=1
LANG_FLAG=""

# Chinese or English, as the ov-superagent command picks it (packages/cli/src/i18n.mjs):
# OV_SUPERAGENT_LANG or --lang, else what setup saved, else Chinese.
# m <Chinese> <English> prints the one in use.
UI_LANG=${OV_SUPERAGENT_LANG:-}
case "$UI_LANG" in zh|en) ;; *) UI_LANG=$(cat "$OV_SUPERAGENT_HOME/language" 2>/dev/null || true) ;; esac
case "$UI_LANG" in zh|en) ;; *) UI_LANG=zh ;; esac
m() { if [ "$UI_LANG" = en ]; then printf '%s' "$2"; else printf '%s' "$1"; fi; }

# Colour and motion only on a terminal; piped output stays plain lines.
if [ -t 2 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-dumb}" != dumb ]; then FANCY=1; else FANCY=0; fi
ESC=$(printf '\033')
if [ "$FANCY" = 1 ]; then
  RESET="${ESC}[0m"; BOLD="${ESC}[1m"; DIM="${ESC}[2m"
  PINK="${ESC}[38;5;213m"; VIOLET="${ESC}[38;5;177m"; LILAC="${ESC}[38;5;141m"; SKY="${ESC}[38;5;117m"
  SEA="${ESC}[38;5;39m"; HULL="${ESC}[38;5;216m"; SKIN="${ESC}[38;5;223m"; GRAY="${ESC}[38;5;244m"
  GREEN="${ESC}[38;5;114m"; YELLOW="${ESC}[38;5;221m"; RED="${ESC}[38;5;203m"
else
  RESET=""; BOLD=""; DIM=""; PINK=""; VIOLET=""; LILAC=""; SKY=""; SEA=""; HULL=""; SKIN=""; GRAY=""
  GREEN=""; YELLOW=""; RED=""
fi

say() { printf '%s\n' "$*" >&2; }
ok() { if [ "$FANCY" = 1 ]; then say "  ${GREEN}✔${RESET} $*"; else say "$*"; fi; }
note() { if [ "$FANCY" = 1 ]; then say "  ${GRAY}›${RESET} $*"; else say "$*"; fi; }
warn() { if [ "$FANCY" = 1 ]; then say "  ${YELLOW}⚠${RESET} $*"; else say "$*"; fi; }
die() {
  failed=$(m 'OpenViking SuperAgent 安装失败：' 'OpenViking SuperAgent install failed: ')
  if [ "$FANCY" = 1 ]; then say "  ${RED}✖${RESET} ${failed}$*"; else say "${failed}$*"; fi
  exit 1
}
# ~ for the home directory, so paths stay short.
short() { case "$1" in "$HOME"/*) printf '~%s' "${1#"$HOME"}" ;; *) printf '%s' "$1" ;; esac; }

while [ $# -gt 0 ]; do
  case "$1" in
    --version) [ $# -ge 2 ] || die "$(m '--version 需要一个值' '--version needs a value')"; VERSION="$2"; shift 2 ;;
    --file) [ $# -ge 2 ] || die "$(m '--file 需要一个文件' '--file needs a file')"; FILE="$2"; shift 2 ;;
    --no-setup) RUN_SETUP=0; shift ;;
    --lang)
      case "${2:-}" in zh|en) UI_LANG="$2"; LANG_FLAG="$2" ;; *) die "$(m '--lang 只能是 zh 或 en' '--lang takes zh or en')" ;; esac
      shift 2
      ;;
    *) die "$(m "不认识的参数 $1" "unknown option $1")" ;;
  esac
done

# Android and PRoot guests share a kernel and may inherit Termux variables.
# Identify this shell's libc instead; guest glibc/musl takes precedence even
# when host Bionic loader mappings are still present.
NATIVE_TERMUX=0
NATIVE_NODE=""
LAUNCHER_SH=/bin/sh
case "$(uname -s)" in
  Linux)
    os=linux
    [ -r "/proc/$$/maps" ] || die 'Cannot identify Linux/Android userspace: /proc must be available'
    if ! grep -Eq '/(libc[.]so[.][0-9]+|libc-[0-9.]+[.]so|(ld-|libc[.])musl-[^ /]+[.]so[.]1)([[:space:]]|$)' "/proc/$$/maps" \
      && grep -Eq '/libc[.]so([[:space:]]|$)' "/proc/$$/maps"; then
      [ -n "${TERMUX_VERSION:-}" ] || { [ -n "${PREFIX:-}" ] && [ -x "${PREFIX}/bin/termux-info" ]; } \
        || die 'Native Android requires Termux'
      NATIVE_TERMUX=1
    fi
    ;;
  Darwin) os=darwin ;;
  *) die "$(m "不支持 $(uname -s)；Windows 请用 install-preview.ps1（预览包），或在 WSL2 里安装" "$(uname -s) is not supported; on Windows, use install-preview.ps1 (the preview package), or install inside WSL2")" ;;
esac
case "$(uname -m)" in
  x86_64|amd64) arch=x64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) die "$(m "不支持 CPU 架构 $(uname -m)" "the $(uname -m) CPU architecture is not supported")" ;;
esac
if [ "$NATIVE_TERMUX" = 1 ]; then
  [ "$arch" = arm64 ] || die 'Only native Termux arm64 is supported'
  NATIVE_NODE=$(command -v node 2>/dev/null || true)
  case "$NATIVE_NODE" in /*) ;; *) die 'Native Termux Node >=22.19.0 must be installed on PATH' ;; esac
  "$NATIVE_NODE" -e 'const [a,b]=process.versions.node.split(".").map(Number); if(process.platform!=="android"||process.arch!=="arm64"||a<22||(a===22&&b<19))process.exit(1); new(require("node:sqlite").DatabaseSync)(":memory:").close()' >/dev/null 2>&1 \
    || die 'Native Termux Node >=22.19.0 (process.platform android, process.arch arm64) with node:sqlite is required; Linux/glibc Node is unsupported'
  LAUNCHER_SH=$(command -v sh 2>/dev/null || true)
  case "$LAUNCHER_SH" in /*) [ -x "$LAUNCHER_SH" ] || die 'Native Termux sh must be executable' ;; *) die 'Native Termux sh must be an absolute path on PATH' ;; esac
  NATIVE_LARK=${LARK_CLI_BIN:-$(command -v lark-cli 2>/dev/null || true)}
  [ -n "$NATIVE_LARK" ] || die 'Native Termux lark-cli must be installed on PATH (or set LARK_CLI_BIN)'
  case "$NATIVE_LARK" in /*) [ -f "$NATIVE_LARK" ] && [ -x "$NATIVE_LARK" ] || die 'Native Termux LARK_CLI_BIN must be an executable file' ;; *) die 'Native Termux LARK_CLI_BIN must be an absolute path' ;; esac
  # Match the runtime: explicit override wins; otherwise use PATH, never the
  # archive's desktop CLI. This export also reaches checks and immediate setup.
  LARK_CLI_BIN=$NATIVE_LARK
  export LARK_CLI_BIN
  LARK_VERSION=$("$NATIVE_LARK" --version 2>/dev/null) \
    && printf '%s\n' "$LARK_VERSION" | grep -Eq '(^|[[:space:]])v?[0-9]+[.][0-9]+[.][0-9]+([[:space:]+-]|$)' \
    || die 'Native Termux lark-cli --version failed or returned an invalid version'
fi
if [ "$os" = linux ] && [ "$NATIVE_TERMUX" = 0 ]; then
  # The release's Node is linked against glibc; it does not start on musl (Alpine).
  if (ldd --version 2>&1 || true) | grep -qi musl; then die "$(m '不支持 musl（Alpine 等）系统' 'musl systems (Alpine and others) are not supported')"; fi
fi
PLATFORM="$os-$arch"

command -v tar >/dev/null 2>&1 || die "$(m '需要 tar' 'tar is needed')"
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  else die "$(m '需要 sha256sum 或 shasum' 'sha256sum or shasum is needed')"; fi
}
fetch() { curl -fsSL --retry 3 -o "$2" "$1"; }
# The archive's size, for the progress bar; 0 when the server does not say.
size_of() {
  curl -fsSIL "$1" 2>/dev/null | tr -d '\r' | awk 'tolower($1) == "content-length:" { size = $2 } END { print size + 0 }'
}

TMP=$(mktemp -d)
LOCK=""
LEASE=""
BUSY=""
PENDING=""
RESOLVE_JOB=""
TOS_JOB=""
GITHUB_JOB=""
cleanup() {
  [ -z "$BUSY" ] || kill "$BUSY" 2>/dev/null || true
  [ -z "$RESOLVE_JOB" ] || { kill "$RESOLVE_JOB" 2>/dev/null; wait "$RESOLVE_JOB" 2>/dev/null; } || true
  for job in $TOS_JOB $GITHUB_JOB; do kill "$job" 2>/dev/null || true; wait "$job" 2>/dev/null || true; done
  [ "$FANCY" = 0 ] || printf '%s[?25h' "$ESC" >&2
  rm -rf "$TMP"
  [ -z "$PENDING" ] || rm -rf "$PENDING"
  [ -z "$LEASE" ] || kill "$LEASE" 2>/dev/null || true
  [ -z "$LOCK" ] || rmdir "$LOCK" 2>/dev/null || true
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT TERM

mb() { printf '%d.%d' $(($1 / 1048576)) $(($1 % 1048576 * 10 / 1048576)); }

# A run of sea, moving with the tick: the water the boat has crossed.
waves() {
  n=0
  run=""
  while [ "$n" -lt "$1" ]; do
    case $(((n + $2) % 5)) in 1) run="$run-" ;; 3) run="$run." ;; *) run="$run~" ;; esac
    n=$((n + 1))
  done
  printf '%s' "$run"
}
gap() { printf "%$1s" ''; }
dots() {
  n=0
  run=""
  while [ "$n" -lt "$1" ]; do run="${run}·"; n=$((n + 1)); done
  printf '%s' "$run"
}

# The download as a boat crossing the sea: three lines redrawn in place.
LANE=36
sail() { # bytes total tick first
  if [ "$2" -gt 0 ]; then
    at=$(($1 * LANE / $2))
    [ "$at" -le "$LANE" ] || at=$LANE
    pct=$(($1 * 100 / $2))
    [ "$pct" -le 100 ] || pct=100
    status="${BOLD}${pct}%${RESET}  ${GRAY}$(mb "$1") / $(mb "$2") MB${RESET}"
  else
    at=$(($3 % LANE))
    status="${GRAY}$(mb "$1") MB${RESET}"
  fi
  if [ $(($3 / 3 % 2)) = 0 ]; then arm='o'; else arm='\o'; fi
  [ "$4" = 1 ] || printf '%s[3A' "$ESC" >&2
  printf '\r%s[2K  %s%s|\\%s\n' "$ESC" "$(gap $((at + 2)))" "$PINK" "$RESET" >&2
  printf '\r%s[2K  %s%s%s%s|%s_\\%s\n' "$ESC" "$(gap $((at + 2 - ${#arm})))" "$SKIN" "$arm" "$VIOLET" "$LILAC" "$RESET" >&2
  printf '\r%s[2K  %s%s%s\\____/%s%s%s  %s\n' "$ESC" "$SEA" "$(waves "$at" "$3")" "$HULL" "$GRAY" "$(dots $((LANE - at)))" "$RESET" "$status" >&2
}

# Downloads $1 to $2, drawing the boat while it runs. With $3, a speed in
# bytes per second, the download is given up when any SLOW_SECONDS of it
# bring fewer than that many bytes a second; SLOW says so.
SLOW_SECONDS=10
download() { # url file [minimum speed]
  floor=${3:-0}
  SLOW=0
  if [ "$FANCY" = 0 ] && [ "$floor" = 0 ]; then fetch "$1" "$2"; return; fi
  total=0
  [ "$FANCY" = 0 ] || total=$(size_of "$1")
  # curl itself, not a subshell around it, so that giving up stops it.
  curl -fsSL --retry 3 -o "$2" "$1" &
  BUSY=$!
  tick=0
  mark=0
  since=$(date +%s)
  if [ "$FANCY" = 1 ]; then printf '%s[?25l' "$ESC" >&2; sail 0 "$total" 0 1; fi
  while kill -0 "$BUSY" 2>/dev/null; do
    sleep 0.1
    tick=$((tick + 1))
    got=0
    [ ! -f "$2" ] || got=$(wc -c < "$2" | tr -d ' ')
    [ "$FANCY" = 0 ] || sail "$got" "$total" "$tick" 0
    [ "$floor" -gt 0 ] && [ $((tick % 10)) = 0 ] || continue
    now=$(date +%s)
    # A retry starts the file again, and the measured stretch with it.
    if [ "$got" -lt "$mark" ]; then mark=$got; since=$now; continue; fi
    [ $((now - since)) -ge "$SLOW_SECONDS" ] || continue
    if [ $((got - mark)) -lt $((floor * (now - since))) ]; then
      SLOW=1
      kill "$BUSY" 2>/dev/null || true
      break
    fi
    mark=$got
    since=$now
  done
  status=0
  wait "$BUSY" || status=$?
  BUSY=""
  [ "$FANCY" = 0 ] || printf '%s[3A\r%s[J%s[?25h' "$ESC" "$ESC" "$ESC" >&2
  [ "$SLOW" = 0 ] || status=1
  return "$status"
}

# Runs a command in the background with a spinner; its status is returned.
spin() { # label command...
  label=$1
  shift
  if [ "$FANCY" = 0 ]; then "$@"; return; fi
  "$@" &
  BUSY=$!
  i=0
  printf '%s[?25l' "$ESC" >&2
  while kill -0 "$BUSY" 2>/dev/null; do
    case $((i % 10)) in
      0) f='⠋' ;; 1) f='⠙' ;; 2) f='⠹' ;; 3) f='⠸' ;; 4) f='⠼' ;;
      5) f='⠴' ;; 6) f='⠦' ;; 7) f='⠧' ;; 8) f='⠇' ;; *) f='⠏' ;;
    esac
    printf '\r%s[2K  %s%s%s %s' "$ESC" "$VIOLET" "$f" "$RESET" "$label" >&2
    i=$((i + 1))
    sleep 0.1
  done
  status=0
  wait "$BUSY" || status=$?
  BUSY=""
  printf '\r%s[2K%s[?25h' "$ESC" "$ESC" >&2
  return "$status"
}

# The version query's answer, once it has finished: its "version" if valid.
wait_resolver() { [ -z "$RESOLVE_JOB" ] || wait "$RESOLVE_JOB" || true; RESOLVE_JOB=""; }
resolved_version() {
  [ -f "$TMP/resolve.json" ] || return 1
  resolved=$(tr -d '\r\n' < "$TMP/resolve.json" | sed -n 's/.*"version" *: *"\([^"]*\)".*/\1/p')
  case "$resolved" in ''|*[!0-9A-Za-z._-]*) return 1 ;; esac
  printf '%s' "$resolved"
}

# The places releases are downloaded from, in the order they are tried.
SOURCES=""
[ -z "$BASE" ] || SOURCES="tos"
[ -z "$GITHUB_BASE" ] || SOURCES="$SOURCES github"
latest_url() { if [ "$1" = github ]; then printf '%s/openviking-superagent-latest/latest' "$GITHUB_BASE"; else printf '%s/latest' "$BASE"; fi; }
release_url() { if [ "$1" = github ]; then printf '%s/openviking-superagent@%s' "$GITHUB_BASE" "$2"; else printf '%s/releases/%s' "$BASE" "$2"; fi; }
host_of() { hostpath=${1#*://}; printf '%s' "${hostpath%%/*}"; }
# Puts $1 first in SOURCES.
prefer() {
  rest=""
  for other in $SOURCES; do [ "$other" = "$1" ] || rest="$rest $other"; done
  SOURCES="$1$rest"
}
job_of() { if [ "$1" = github ]; then printf '%s' "$GITHUB_JOB"; else printf '%s' "$TOS_JOB"; fi; }
set_job() { if [ "$1" = github ]; then GITHUB_JOB=$2; else TOS_JOB=$2; fi; }
stop_latest() {
  for job in $TOS_JOB $GITHUB_JOB; do kill "$job" 2>/dev/null || true; wait "$job" 2>/dev/null || true; done
  TOS_JOB=""
  GITHUB_JOB=""
}
# Asks the given sources for `latest` at once. The first valid answer sets
# VERSION and puts its source first in SOURCES; the others are stopped. An
# answer that is not a version is kept in INVALID_LATEST.
INVALID_LATEST=""
race_latest() {
  for src in "$@"; do
    rm -f "$TMP/latest.$src"
    curl -fsSL --retry 3 -o "$TMP/latest.$src" "$(latest_url "$src")" 2>/dev/null &
    set_job "$src" $!
  done
  while [ -n "$TOS_JOB$GITHUB_JOB" ]; do
    for src in "$@"; do
      job=$(job_of "$src")
      if [ -z "$job" ] || kill -0 "$job" 2>/dev/null; then continue; fi
      set_job "$src" ""
      wait "$job" || continue
      latest=$(tr -d ' \r\n' < "$TMP/latest.$src")
      case "$latest" in ''|*[!0-9A-Za-z._-]*) INVALID_LATEST=$latest; continue ;; esac
      VERSION=$latest
      prefer "$src"
      stop_latest
      return 0
    done
    [ -z "$TOS_JOB$GITHUB_JOB" ] || sleep 0.1
  done
  return 1
}
# Fetches the checksum and the archive of $VERSION from one source and checks
# one against the other; $2, when set, is the slowest speed accepted for the
# archive (download). On failure FAILED says what went wrong.
VERIFIED=0
from_source() {
  dir=$(release_url "$1" "$VERSION")
  rm -f "$TMP/sha256" "$TMP/$NAME"
  if ! fetch "$dir/$NAME.sha256" "$TMP/sha256"; then
    FAILED=$(m "这个版本没有 ${PLATFORM} 的安装包" "this version has no package for ${PLATFORM}")
    return 1
  fi
  EXPECTED=$(cut -d' ' -f1 < "$TMP/sha256")
  STARTED=$(date +%s)
  if ! download "$dir/$NAME" "$TMP/$NAME" "${2:-0}"; then
    if [ "$SLOW" = 1 ]; then
      FAILED=$(m "下载太慢：${SLOW_SECONDS} 秒里不到 $(per_second "$2")" "download too slow: under $(per_second "$2") for ${SLOW_SECONDS}s")
    else
      FAILED=$(m "下载失败：${NAME}" "download failed: ${NAME}")
    fi
    return 1
  fi
  ok "$(m '下载' 'Download')  ${GRAY}$(mb "$(wc -c < "$TMP/$NAME" | tr -d ' ')") MB · $(($(date +%s) - STARTED))s · $(host_of "$dir")${RESET}"
  if [ "$(sha256 "$TMP/$NAME")" != "$EXPECTED" ]; then
    FAILED=$(m '安装包校验失败（SHA-256 不一致）' 'the package failed verification (SHA-256 mismatch)')
    return 1
  fi
  VERIFIED=1
}

# Which source serves this archive fastest, measured on the archive itself.
# `latest` is a few bytes, so the source that answers it first is only the
# one with the shortest round trip, which may still deliver 100 MB slowly.
# Every source downloads the first PROBE_BYTES of the archive at once, for at
# most PROBE_SECONDS, into $TMP/probe.<source>: HTTP status, bytes, seconds to
# the first byte, seconds in all.
PROBE_BYTES=8388608
PROBE_SECONDS=5
probe_sources() {
  for src in $SOURCES; do
    curl -sL -r "0-$((PROBE_BYTES - 1))" -m "$PROBE_SECONDS" -o /dev/null \
      -w '%{http_code} %{size_download} %{time_starttransfer} %{time_total}' \
      "$(release_url "$src" "$VERSION")/$NAME" >"$TMP/probe.$src" 2>/dev/null &
    set_job "$src" $!
  done
  for src in $SOURCES; do
    wait "$(job_of "$src")" 2>/dev/null || true
    set_job "$src" ""
  done
}
# A speed in bytes per second, as people read it.
per_second() { if [ "$1" -ge 104858 ]; then printf '%s MB/s' "$(mb "$1")"; else printf '%d KB/s' $(($1 / 1024)); fi; }
# Orders SOURCES by the speed measured after the first byte, fastest first,
# and keeps the speeds in $TMP/ranked. A source that served nothing goes last
# but stays a fallback, and equal speeds keep the order SOURCES had.
rank_sources() {
  ranked=$(for src in $SOURCES; do printf '%s %s\n' "$src" "$(cat "$TMP/probe.$src" 2>/dev/null || true)"; done | awk '
    {
      got = $3 + 0; secs = $5 - $4
      rate = ($2 == "200" || $2 == "206") && got > 0 ? int(got / (secs > 0.001 ? secs : 0.001)) : -1
      n++; name[n] = $1; speed[n] = rate
      for (i = n; i > 1 && speed[i] > speed[i - 1]; i--) {
        s = name[i]; name[i] = name[i - 1]; name[i - 1] = s
        s = speed[i]; speed[i] = speed[i - 1]; speed[i - 1] = s
      }
    }
    END { for (i = 1; i <= n; i++) printf "%s %d\n", name[i], speed[i] }')
  printf '%s\n' "$ranked" > "$TMP/ranked"
  SOURCES=""
  measured=""
  while read -r src rate; do
    SOURCES="${SOURCES:+$SOURCES }$src"
    if [ "$rate" -ge 0 ]; then speed=$(per_second "$rate"); else speed=$(m '测速失败' 'failed'); fi
    measured="${measured:+$measured · }$(host_of "$(release_url "$src" "$VERSION")") ${speed}"
  done <<EOF
$ranked
EOF
  ok "$(m '测速' 'Speed   ')  ${GRAY}${measured}${RESET}"
}
# The slowest the archive may come from $1 before the next source takes over:
# half of what the next source measured. 0 (no limit) for the last source,
# when the next one measured nothing, or without a speed test.
floor_after() {
  [ -f "$TMP/ranked" ] || { echo 0; return; }
  awk -v src="$1" 'found { limit = ($2 > 0) ? int($2 / 2) : 0; print limit; done = 1; exit } $1 == src { found = 1 } END { if (!done) print 0 }' "$TMP/ranked"
}

header() {
  if [ "$FANCY" = 1 ]; then
    say ""
    say "  ${BOLD}${PINK}Open${VIOLET}Viking ${LILAC}Super${SKY}Agent${RESET}  ${GRAY}$(m '安装' 'Installing') ${1} · ${PLATFORM}${RESET}"
    say ""
  else
    say "$(m "安装 OpenViking SuperAgent ${1}（${PLATFORM}）" "Installing OpenViking SuperAgent ${1} (${PLATFORM})")"
  fi
}

if [ -n "$FILE" ]; then
  [ -f "$FILE" ] || die "$(m "找不到 $FILE" "$FILE is not there")"
  ARCHIVE="$FILE"
  header "$(basename "$FILE")"
  if [ -f "$FILE.sha256" ]; then EXPECTED=$(cut -d' ' -f1 < "$FILE.sha256"); else EXPECTED=""; fi
else
  command -v curl >/dev/null 2>&1 || die "$(m '需要 curl' 'curl is needed')"
  case "$BASE" in http://*|https://*) ;; *) die "$(m '没有下载地址：设置 OV_SUPERAGENT_DOWNLOAD_BASE' 'no download address: set OV_SUPERAGENT_DOWNLOAD_BASE')" ;; esac
  case "$GITHUB_BASE" in ''|http://*|https://*) ;; *) die "$(m "下载地址无效：OV_SUPERAGENT_GITHUB_BASE=${GITHUB_BASE}" "invalid download address: OV_SUPERAGENT_GITHUB_BASE=${GITHUB_BASE}")" ;; esac
  # The bootstrap names the source its copy of this script came from: it
  # answered first, so it is tried first, and the other one still backs it up.
  PREFERRED=""
  case "${OV_SUPERAGENT_SOURCE:-}" in tos|github) case " $SOURCES " in *" $OV_SUPERAGENT_SOURCE "*) PREFERRED=$OV_SUPERAGENT_SOURCE; prefer "$PREFERRED" ;; esac ;; esac
  # The OpenViking install resolver counts the install from this query, as for
  # the OpenViking installer. It runs beside the `latest` reads; any source's
  # `latest` is authoritative, and its version is used only when they all fail.
  case "${DO_NOT_TRACK:-0}" in 0) ;; *) RESOLVE_URL="" ;; esac
  if [ -n "$RESOLVE_URL" ]; then
    curl -fsS -m 3 -o "$TMP/resolve.json" -A "superagent-installer/${VERSION:-latest} (${os}; $(uname -m))" "$RESOLVE_URL" >/dev/null 2>&1 &
    RESOLVE_JOB=$!
  fi
  if [ -z "$VERSION" ]; then
    # shellcheck disable=SC2086 # SOURCES is a list of words
    if [ -n "$PREFERRED" ]; then set -- $SOURCES; else set -- "" $SOURCES; fi
    # A preferred source is asked alone first; the rest are raced.
    if { [ -n "$1" ] && race_latest "$1"; } || { shift; [ $# -gt 0 ] && race_latest "$@"; }; then
      :
    elif [ -n "$INVALID_LATEST" ]; then
      # A source answered, but not with a version: refused below, as before.
      VERSION=$INVALID_LATEST
    else
      wait_resolver
      urls=""
      for src in $SOURCES; do urls="${urls:+$urls, }$(latest_url "$src")"; done
      VERSION=$(resolved_version) || die "$(m "读不到最新版本：${urls}" "cannot read the latest version: ${urls}")"
    fi
  fi
  wait_resolver
  case "$VERSION" in ''|*[!0-9A-Za-z._-]*) die "$(m "版本号无效：${VERSION}" "invalid version: ${VERSION}")" ;; esac
  NAME="superagent-$VERSION-$PLATFORM.tar.gz"
  header "$VERSION"
  case "$SOURCES" in
    *" "*)
      spin "$(m '测速' 'Measuring download speed')" probe_sources
      rank_sources
      ;;
  esac
  FAILED=""
  for src in $SOURCES; do
    FAILED=""
    from_source "$src" "$(floor_after "$src")" && break
    [ "$src" = "${SOURCES##* }" ] || note "$(m "$(host_of "$(release_url "$src" "$VERSION")")：${FAILED}；改从另一个下载源获取" "$(host_of "$(release_url "$src" "$VERSION")"): ${FAILED}; trying the other download source")"
  done
  [ -z "$FAILED" ] || die "$FAILED"
  ARCHIVE="$TMP/$NAME"
fi
if [ -n "$EXPECTED" ]; then
  [ "$VERIFIED" = 1 ] || [ "$(sha256 "$ARCHIVE")" = "$EXPECTED" ] || die "$(m '安装包校验失败（SHA-256 不一致）' 'the package failed verification (SHA-256 mismatch)')"
  ok "$(m '校验' 'Verify  ')  ${GRAY}$(m 'SHA-256 一致' 'SHA-256 matches')${RESET}"
else
  note "$(m "注意：${FILE} 旁边没有 .sha256，跳过校验" "note: there is no .sha256 next to ${FILE}, so it is not verified")"
fi

# Safety net for machines that ran a pre-release build (~/.vika, ~/.ovsa or
# ~/.superagent). Nothing is migrated and no legacy data is deleted: this only
# stops the old processes and turns off their autostart so they do not run next
# to the new install. Best effort; it never fails the install, and does nothing
# when no legacy install is found.
stop_legacy_instances() {
  for legacy_name in vika ovsa superagent; do
    legacy_home="$HOME/.$legacy_name"
    [ -d "$legacy_home" ] || continue
    note "$(m "发现旧版安装 ~/.${legacy_name}：停止它的进程和开机自启（数据保留，不迁移）" "found a legacy install at ~/.${legacy_name}: stopping its processes and autostart (its data is kept, not migrated)")"
    # Autostart first, so nothing restarts what is stopped below.
    legacy_unit="$HOME/.config/systemd/user/${legacy_name}.service"
    if [ -f "$legacy_unit" ] && { [ "$legacy_name" != superagent ] || grep -q "/\.superagent/" "$legacy_unit" 2>/dev/null; }; then
      if command -v systemctl >/dev/null 2>&1; then
        systemctl --user disable --now "${legacy_name}.service" >/dev/null 2>&1 || true
      fi
    fi
    legacy_plist="$HOME/Library/LaunchAgents/com.${legacy_name}.agent.plist"
    if [ -f "$legacy_plist" ] && { [ "$legacy_name" != superagent ] || grep -q "/\.superagent/" "$legacy_plist" 2>/dev/null; }; then
      if command -v launchctl >/dev/null 2>&1; then
        launchctl bootout "gui/$(id -u)" "$legacy_plist" >/dev/null 2>&1 || true
      fi
      mv -f "$legacy_plist" "$legacy_plist.disabled" 2>/dev/null || true
    fi
    # Native Termux only: disable narrowly named legacy runit services whose
    # run script refers to this legacy home. Never inspect/stop ov-superagent
    # or follow service/run/down symlinks into unrelated paths.
    if [ "$NATIVE_TERMUX" = 1 ]; then
      legacy_service_root=${SVDIR:-${PREFIX:-}/var/service}
      case "$legacy_service_root" in
        /*)
          legacy_service="$legacy_service_root/$legacy_name"
          legacy_run="$legacy_service/run"
          if [ -d "$legacy_service" ] && [ ! -L "$legacy_service" ] \
            && [ -f "$legacy_run" ] && [ ! -L "$legacy_run" ] && [ ! -L "$legacy_service/down" ] \
            && grep -Fq "$legacy_home/" "$legacy_run" \
            && ! grep -Fq "$OV_SUPERAGENT_HOME/" "$legacy_run"; then
            # The down marker persists across supervisor restarts. Only ask sv
            # when already supervised, avoiding a wait on inactive services.
            if { : > "$legacy_service/down"; } 2>/dev/null; then
              if [ -e "$legacy_service/supervise/ok" ] && command -v sv >/dev/null 2>&1; then
                sv -w 5 down "$legacy_service" >/dev/null 2>&1 || true
              fi
            fi
          fi
          ;;
      esac
    fi
    # The legacy release's own pm2, else one on PATH, against the legacy PM2_HOME.
    [ -d "$legacy_home/pm2" ] || continue
    legacy_pm2=""
    for candidate in "$legacy_home/current/bin/pm2" "$legacy_home"/releases/*/bin/pm2; do
      if [ -x "$candidate" ]; then legacy_pm2="$candidate"; break; fi
    done
    [ -n "$legacy_pm2" ] || legacy_pm2=$(command -v pm2 2>/dev/null || true)
    [ -n "$legacy_pm2" ] || continue
    legacy_apps=$(PM2_HOME="$legacy_home/pm2" "$legacy_pm2" jlist 2>/dev/null \
      | grep -oE '"name":"(vika|ovsa|superagent)-[A-Za-z0-9._-]*"' | sed 's/^"name":"//; s/"$//' | sort -u || true)
    for app in $legacy_apps; do
      PM2_HOME="$legacy_home/pm2" "$legacy_pm2" delete "$app" >/dev/null 2>&1 || true
    done
  done
}

mkdir -p "$OV_SUPERAGENT_HOME/releases"
# The console takes the same lock while it upgrades.
# A lock not renewed for 5 minutes was left by a deploy that died: take it over.
# It is moved aside and checked again before it goes, so a lock another deploy
# took in its place meanwhile is put back, never removed (deploy-lock.mjs does
# the same). A plain file left there by an older installer's lease goes too.
stale_lock() { [ -n "$(find "$1" -maxdepth 0 -mmin +5 2>/dev/null)" ]; }
if stale_lock "$OV_SUPERAGENT_HOME/deploy.lock"; then
  STALE="$OV_SUPERAGENT_HOME/deploy.lock.stale-$$"
  rm -rf "$STALE"
  if mv "$OV_SUPERAGENT_HOME/deploy.lock" "$STALE" 2>/dev/null; then
    if stale_lock "$STALE" || [ -e "$OV_SUPERAGENT_HOME/deploy.lock" ]; then
      rm -rf "$STALE"
    else
      mv "$STALE" "$OV_SUPERAGENT_HOME/deploy.lock" 2>/dev/null || rm -rf "$STALE"
    fi
  fi
fi
mkdir "$OV_SUPERAGENT_HOME/deploy.lock" 2>/dev/null || die "$(m "另一个安装或升级正在进行（${OV_SUPERAGENT_HOME}/deploy.lock）" "another install or upgrade is running (${OV_SUPERAGENT_HOME}/deploy.lock)")"
LOCK="$OV_SUPERAGENT_HOME/deploy.lock"
# Renew the 5 minute lease while this installer runs. `touch -c` never creates
# a lock that is gone, and the loop ends with the installer even when it is
# killed before its cleanup can stop the loop.
( while sleep 60 && kill -0 $$ 2>/dev/null; do touch -c "$LOCK" 2>/dev/null || exit 0; done ) </dev/null >/dev/null 2>&1 &
LEASE=$!

PENDING="$OV_SUPERAGENT_HOME/releases/.pending-$$"
rm -rf "$PENDING"
mkdir "$PENDING"
spin "$(m '解压' 'Unpacking')" tar -xzf "$ARCHIVE" -C "$PENDING" || { rm -rf "$PENDING"; die "$(m '解压失败' 'unpacking failed')"; }
DIR=$(ls "$PENDING")
case "$DIR" in
  superagent-*-"$PLATFORM") ;;
  *) rm -rf "$PENDING"; die "$(m "安装包不是给 ${PLATFORM} 的：${DIR}" "the package is not for ${PLATFORM}: ${DIR}")" ;;
esac
VERSION=${DIR#superagent-}
VERSION=${VERSION%-"$PLATFORM"}
if [ "$NATIVE_TERMUX" = 1 ]; then
  # Never execute the archive's glibc Node on Bionic, including self-checks.
  if ! rm -f "$PENDING/$DIR/node/bin/node" || ! ln -s "$NATIVE_NODE" "$PENDING/$DIR/node/bin/node"; then
    rm -rf "$PENDING"
    die 'Cannot replace the release Node with native Termux Node'
  fi
  # pm2 is a shell wrapper too. Keep its body (which uses node/bin/node),
  # replacing only the desktop shebang before the release can be activated.
  if ! { printf '#!%s\n' "$LAUNCHER_SH"; tail -n +2 "$PENDING/$DIR/bin/pm2"; } > "$TMP/pm2"; then
    rm -rf "$PENDING"
    die 'Cannot adapt the release pm2 launcher for Termux'
  fi
  if ! cp "$TMP/pm2" "$PENDING/$DIR/bin/pm2" || ! chmod 755 "$PENDING/$DIR/bin/pm2"; then
    rm -rf "$PENDING"
    die 'Cannot replace the release pm2 launcher for Termux'
  fi
fi
# Run the selected Node before anything points at it: runtime failures leave
# the existing install untouched (Termux uses only the validated PATH Node).
if ! "$PENDING/$DIR/node/bin/node" "$PENDING/$DIR/packages/cli/bin/ov-superagent.mjs" --version >/dev/null 2>&1; then
  rm -rf "$PENDING"
  die "$(m '这台机器运行不了这个版本（系统库太旧或 CPU 不匹配）' 'this machine cannot run this release (its system libraries are too old, or the CPU differs)')"
fi
if [ "$NATIVE_TERMUX" = 1 ]; then
  # Exercise the actual pinned runtimes on Bionic before current/rollback or
  # launchers change. Missing check scripts also fail closed. No npm or package
  # download hooks are run; the archive must already contain the dependencies.
  for check in check-pi.mjs; do
    if ! (cd "$PENDING/$DIR" && "$NATIVE_NODE" "packages/daemon/scripts/$check"); then
      die "Native Termux $check failed; the installed release was not changed"
    fi
  done
  ok "$(m '自检' 'Check   ')  ${GRAY}$(m '原生 Termux Node 能运行此版本' 'native Termux Node runs this release')${RESET}"
else
  ok "$(m '自检' 'Check   ')  ${GRAY}$(m '自带的 Node 能在这台机器上运行' 'the bundled Node runs on this machine')${RESET}"
fi

CONFIG_FILE="${OV_SUPERAGENT_CONFIG:-$OV_SUPERAGENT_HOME/config.json}"
if [ ! -f "$CONFIG_FILE" ] && [ "$RUN_SETUP" = 1 ] && [ -t 1 ] && { : </dev/tty; } 2>/dev/null; then SETUP_NEXT=1; else SETUP_NEXT=0; fi
# Setup, when it runs next, asks for OpenViking itself. Otherwise each
# instance's own connection, or for a first install the default one, is
# checked. A release installs and starts without OpenViking, and an instance's
# connection is changed in setup, so one that fails does not stop the install:
# it is reported at the end with how to change it.
OV_PROBLEM=""
if [ "$SETUP_NEXT" = 0 ]; then
  if OV_SUPERAGENT_LANG="$UI_LANG" "$PENDING/$DIR/node/bin/node" "$PENDING/$DIR/packages/cli/src/check-ov.mjs" 2>"$TMP/ov-check"; then
    ok "$(m 'OpenViking 已就绪' 'OpenViking is ready')"
  else
    OV_PROBLEM=$(cat "$TMP/ov-check")
    [ -n "$OV_PROBLEM" ] || OV_PROBLEM=$(m 'OpenViking 检查没有完成' 'the OpenViking check did not finish')
  fi
fi

# Do not disable a working legacy service until all staged checks succeeded
# and we own the deployment lock. A refused install must leave it running.
stop_legacy_instances

# Physical paths: /home may be a symlink, and the console links real paths.
physical() { (cd "$1" 2>/dev/null && pwd -P) || true; }
TARGET="$OV_SUPERAGENT_HOME/releases/$VERSION"
PREVIOUS=$(physical "$OV_SUPERAGENT_HOME/current")
if [ -n "$PREVIOUS" ] && [ "$PREVIOUS" = "$(physical "$TARGET")" ]; then
  rm -rf "$PENDING"
  ok "$(m "已经是 OpenViking SuperAgent ${VERSION}" "OpenViking SuperAgent ${VERSION} is installed already")"
  CHANGED=0
else
  rm -rf "$TARGET"
  mv "$PENDING/$DIR" "$TARGET"
  rmdir "$PENDING"
  [ -z "$PREVIOUS" ] || ln -sfn "$PREVIOUS" "$OV_SUPERAGENT_HOME/rollback"
  ln -sfn "$(physical "$TARGET")" "$OV_SUPERAGENT_HOME/current"
  ok "$(m '安装' 'Install ')  ${GRAY}OpenViking SuperAgent $VERSION → $(short "$TARGET")${RESET}"
  CHANGED=1
fi

# --lang is kept, as `ovsa --lang` keeps it.
if [ -n "$LANG_FLAG" ]; then printf '%s\n' "$LANG_FLAG" > "$OV_SUPERAGENT_HOME/language"; fi

mkdir -p "$OV_SUPERAGENT_HOME/bin"
printf '#!%s\n' "$LAUNCHER_SH" > "$OV_SUPERAGENT_HOME/bin/ov-superagent"
if [ "$NATIVE_TERMUX" = 1 ]; then
  # Persist the selected system dependency for fresh sessions, not only this
  # installer's child environment. Rewritten on every successful install;
  # rollback changes the release, not this system-owned dependency default.
  quoted_lark=$(printf '%s' "$NATIVE_LARK" | sed "s/'/'\\\\''/g")
  printf 'if [ -z "${LARK_CLI_BIN:-}" ]; then LARK_CLI_BIN=\047%s\047; fi\nexport LARK_CLI_BIN\n' "$quoted_lark" >> "$OV_SUPERAGENT_HOME/bin/ov-superagent"
fi
cat >> "$OV_SUPERAGENT_HOME/bin/ov-superagent" <<'LAUNCHER'
# Always the installed release: `current` moves on upgrade, this file does not.
exec "$HOME/.ov-superagent/current/node/bin/node" "$HOME/.ov-superagent/current/packages/cli/bin/ov-superagent.mjs" "$@"
LAUNCHER
chmod 755 "$OV_SUPERAGENT_HOME/bin/ov-superagent"
# `ovsa` is the short name users type; `ov-superagent` stays as an alias.
cp -f "$OV_SUPERAGENT_HOME/bin/ov-superagent" "$OV_SUPERAGENT_HOME/bin/ovsa"
chmod 755 "$OV_SUPERAGENT_HOME/bin/ovsa"

case ":$PATH:" in
  *":$OV_SUPERAGENT_HOME/bin:"*) ;;
  *)
    case "$(basename "${SHELL:-sh}")" in
      zsh) RC="$HOME/.zshrc" ;;
      bash) if [ "$os" = darwin ]; then RC="$HOME/.bash_profile"; else RC="$HOME/.bashrc"; fi ;;
      *) RC="$HOME/.profile" ;;
    esac
    if ! grep -q '/.ov-superagent/bin' "$RC" 2>/dev/null; then
      if { printf '\n# ov-superagent\nexport PATH="$HOME/.ov-superagent/bin:$PATH"\n' >> "$RC"; } 2>/dev/null; then
        ok "$(m '命令' 'Command ')  ${GRAY}$(m "~/.ov-superagent/bin 已加进 $(short "$RC")，新开的终端里可以直接用 ovsa" "~/.ov-superagent/bin is added to $(short "$RC"); new terminals know ovsa")${RESET}"
      else
        warn "$(m "写不了 $(short "$RC")；OpenViking SuperAgent 已安装完成。新终端要直接用 ovsa，请手动加入：export PATH=\"\$HOME/.ov-superagent/bin:\$PATH\"" "Could not write $(short "$RC"); OpenViking SuperAgent is installed. To use ovsa directly in new terminals, add this yourself: export PATH=\"\$HOME/.ov-superagent/bin:\$PATH\"")"
      fi
    fi
    ;;
esac

kill "$LEASE" 2>/dev/null || true
LEASE=""
rmdir "$LOCK" 2>/dev/null || true
LOCK=""
# What the OpenViking check found, line by line, under one warning.
report_ov() {
  [ -n "$OV_PROBLEM" ] || return 0
  warn "$(m 'OpenViking 检查未通过（不影响安装）：' 'the OpenViking check failed (the install is not affected):')"
  printf '%s\n' "$OV_PROBLEM" | while IFS= read -r line; do [ -z "$line" ] || note "$line"; done
}
# Instances live in the config; without one this machine still needs setup,
# however often the installer has run.
if [ -f "$CONFIG_FILE" ]; then
  if [ "$CHANGED" = 1 ] && [ -n "$PREVIOUS" ]; then
    note "$(m "运行中的实例还在旧版本上：执行 ${BOLD}ovsa restart${RESET} 换到 ${VERSION}" "running instances are on the old release: ${BOLD}ovsa restart${RESET} moves them to ${VERSION}")"
  fi
  report_ov
elif [ "$SETUP_NEXT" = 1 ]; then
  cleanup
  trap - EXIT INT TERM
  if [ -n "$LANG_FLAG" ]; then exec "$OV_SUPERAGENT_HOME/bin/ov-superagent" setup --lang "$LANG_FLAG" </dev/tty; fi
  exec "$OV_SUPERAGENT_HOME/bin/ov-superagent" setup </dev/tty
else
  report_ov
  note "$(m '下一步：运行' 'next: run') $(short "$OV_SUPERAGENT_HOME/bin/ovsa") setup"
fi
