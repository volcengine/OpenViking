#!/usr/bin/env bash
set -euo pipefail

# Restart an isolated OpenViking server and the SpreadsheetBench service, wait until both are
# healthy, then start batch train/eval.
#
# Every slot, including 0, has its own ports, OpenViking config/data and result directory, so a
# run never touches ~/.openviking.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../.." && pwd)"

PYTHON_BIN="${PYTHON_BIN:-python}"
BASE_CONFIG="${OPENVIKING_CONFIG_FILE:-${HOME}/.openviking/ov.conf}"
WAIT_TIMEOUT_SECONDS="${WAIT_TIMEOUT_SECONDS:-180}"
SLOT="0"
KEEP_DATA=0
EXPERIENCE_MODE="push"
MAX_ROLLOUT_CONCURRENCY="40"
declare -a TRAIN_ARGS=()

usage() {
  cat <<'USAGE'
Usage:
  bash benchmark/spreadsheetbench/train/restart_vikingbot_train_eval.sh [launcher options] [train/eval args...]

Launcher options:
  --slot N           Isolated experiment slot (default 0):
                       OpenViking port  = 2033 + N
                       SSB service port = 1964 + N
                       OpenViking root  = ~/.openviking_ssb_N
                       result dir       = result/spreadsheetbench/train_N
  --keep-data        Keep the slot's OpenViking data from the previous run. By default the old
                     data is moved to data.<timestamp> and the run starts with an empty library.
  --experience-mode push|none
                     push: show recalled experiences to the agent (default)
                     none: never use memory
  --concurrency N    Maximum concurrent rollouts (default 40)

All remaining args are passed to benchmark/spreadsheetbench/train/run_batch_train_eval.sh.
Models and keys come from $OPENVIKING_CONFIG_FILE (default ~/.openviking/ov.conf).
USAGE
}

log() {
  printf '[restart-ssb-train] %s\n' "$*"
}

fail() {
  printf '[restart-ssb-train] ERROR: %s\n' "$*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --slot) SLOT="${2:-}"; shift 2 ;;
    --keep-data) KEEP_DATA=1; shift ;;
    --experience-mode) EXPERIENCE_MODE="${2:-}"; shift 2 ;;
    --concurrency) MAX_ROLLOUT_CONCURRENCY="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) TRAIN_ARGS+=("$1"); shift ;;
  esac
done

[[ "${SLOT}" =~ ^[0-9]+$ ]] || fail "--slot must be a non-negative integer, got: ${SLOT}"
[[ "${EXPERIENCE_MODE}" == "push" || "${EXPERIENCE_MODE}" == "none" ]] ||
  fail "--experience-mode must be push or none, got: ${EXPERIENCE_MODE}"
[[ "${MAX_ROLLOUT_CONCURRENCY}" =~ ^[1-9][0-9]*$ ]] ||
  fail "--concurrency must be a positive integer, got: ${MAX_ROLLOUT_CONCURRENCY}"
[[ -f "${BASE_CONFIG}" ]] || fail "OpenViking config not found: ${BASE_CONFIG}"
if [[ ${#TRAIN_ARGS[@]} -eq 0 ]]; then
  TRAIN_ARGS=(--epochs 5 --trials 8 --train-trials 1 --skip-final-eval)
fi

OPENVIKING_PORT="$((2033 + SLOT))"
SERVICE_PORT="$((1964 + SLOT))"
OPENVIKING_URL="http://127.0.0.1:${OPENVIKING_PORT}"
SERVICE_URL="http://127.0.0.1:${SERVICE_PORT}"
SLOT_ROOT="${HOME}/.openviking_ssb_${SLOT}"
SLOT_CONFIG="${SLOT_ROOT}/ov.conf"
SLOT_DATA="${SLOT_ROOT}/data"
RESULT_DIR_NAME="train_${SLOT}"
RESULT_DIR="${REPO_ROOT}/result/spreadsheetbench/${RESULT_DIR_NAME}"
LOG_DIR="${RESULT_DIR}/service_logs"
export PYTHONPATH="${REPO_ROOT}:${REPO_ROOT}/bot:${PYTHONPATH:-}"

port_in_use() {
  (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null
}

# Stop the process a previous run of this slot started. Other processes are left alone.
stop_previous() {
  local name="$1" port="$2"
  local pid_file="${SLOT_ROOT}/${name}.pid"
  local pid=""
  if [[ -f "${pid_file}" ]]; then
    pid="$(cat "${pid_file}")"
    if [[ "$(ps -p "${pid}" -o command= 2>/dev/null || true)" == *"--port ${port}"* ]]; then
      log "stopping previous ${name} (pid ${pid})"
      kill "${pid}" 2>/dev/null || true
      for _ in {1..50}; do
        kill -0 "${pid}" 2>/dev/null || break
        sleep 0.2
      done
      kill -9 "${pid}" 2>/dev/null || true
      sleep 0.5
    fi
    rm -f "${pid_file}"
  fi
  if port_in_use "${port}"; then
    fail "port ${port} is used by another process; stop it or pick another --slot"
  fi
}

write_slot_config() {
  (
    umask 077
    "${PYTHON_BIN}" - "${BASE_CONFIG}" "${SLOT_CONFIG}" "${SLOT_DATA}" "${OPENVIKING_PORT}" <<'PY'
import json
import sys
from pathlib import Path

base, target, workspace, port = sys.argv[1:]
config = json.loads(Path(base).expanduser().read_text(encoding="utf-8-sig"))
# Replace storage and server entirely: the base config may point at shared data.
config["storage"] = {"workspace": workspace}
config["server"] = {
    "host": "127.0.0.1",
    "port": int(port),
    "agent_evolution": {"enabled": True},
}
config.setdefault("bot", {})["ov_server"] = {"server_url": f"http://127.0.0.1:{port}"}
Path(target).write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PY
  )
}

wait_for_health() {
  local name="$1" url="$2" pid="$3" log_file="$4"
  local deadline=$((SECONDS + WAIT_TIMEOUT_SECONDS))
  log "waiting for ${name}: ${url}"
  while ((SECONDS < deadline)); do
    if curl -fsS --noproxy '*' --max-time 5 "${url}" >/dev/null 2>&1; then
      log "${name} is ready"
      return 0
    fi
    kill -0 "${pid}" 2>/dev/null || break
    sleep 1
  done
  tail -40 "${log_file}" >&2 || true
  fail "${name} did not become ready; see ${log_file}"
}

mkdir -p "${SLOT_ROOT}" "${LOG_DIR}"
stop_previous ssb-service "${SERVICE_PORT}"
stop_previous openviking-server "${OPENVIKING_PORT}"

if [[ "${KEEP_DATA}" == "0" && -d "${SLOT_DATA}" ]]; then
  backup="${SLOT_DATA}.$(date +%Y%m%d_%H%M%S)"
  mv "${SLOT_DATA}" "${backup}"
  log "moved old OpenViking data to ${backup}"
fi
write_slot_config
export OPENVIKING_CONFIG_FILE="${SLOT_CONFIG}"
log "slot=${SLOT} openviking=${OPENVIKING_URL} service=${SERVICE_URL} data=${SLOT_DATA} logs=${LOG_DIR}"

cd "${REPO_ROOT}"
nohup "${PYTHON_BIN}" -m openviking_cli.server_bootstrap \
  --config "${SLOT_CONFIG}" --port "${OPENVIKING_PORT}" >"${LOG_DIR}/openviking-server.log" 2>&1 &
echo "$!" >"${SLOT_ROOT}/openviking-server.pid"
wait_for_health "OpenViking server" "${OPENVIKING_URL}/health" "$!" "${LOG_DIR}/openviking-server.log"

nohup bash "${SCRIPT_DIR}/run_service.sh" \
  --port "${SERVICE_PORT}" \
  --config "${SLOT_CONFIG}" \
  --work-root "${RESULT_DIR}/work" \
  --experience-mode "${EXPERIENCE_MODE}" \
  --max-rollout-concurrency "${MAX_ROLLOUT_CONCURRENCY}" >"${LOG_DIR}/ssb-service.log" 2>&1 &
echo "$!" >"${SLOT_ROOT}/ssb-service.pid"
wait_for_health "SpreadsheetBench service" "${SERVICE_URL}/health" "$!" "${LOG_DIR}/ssb-service.log"

export BENCHMARK_SERVICE_URL="${SERVICE_URL}"
log "starting batch train/eval: ${TRAIN_ARGS[*]}"
exec bash "${SCRIPT_DIR}/run_batch_train_eval.sh" \
  --config "${SLOT_CONFIG}" \
  --server-url "${OPENVIKING_URL}" \
  --result-dir-name "${RESULT_DIR_NAME}" \
  --concurrency "${MAX_ROLLOUT_CONCURRENCY}" \
  "${TRAIN_ARGS[@]}"
