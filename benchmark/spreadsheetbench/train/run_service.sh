#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../.." && pwd)"

PYTHON_BIN="${PYTHON_BIN:-python}"
HOST="127.0.0.1"
PORT="1964"
DATA_ROOT="${SSB_DATA_ROOT:-}"
WORK_ROOT="${REPO_ROOT}/result/spreadsheetbench/train/work"
CONFIG="${OPENVIKING_CONFIG_FILE:-${HOME}/.openviking/ov.conf}"
EXPERIENCE_MODE="push"
MAX_ROLLOUT_CONCURRENCY="40"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host) HOST="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --data-root) DATA_ROOT="$2"; shift 2 ;;
    --work-root) WORK_ROOT="$2"; shift 2 ;;
    --config) CONFIG="$2"; shift 2 ;;
    --experience-mode) EXPERIENCE_MODE="$2"; shift 2 ;;
    --max-rollout-concurrency) MAX_ROLLOUT_CONCURRENCY="$2"; shift 2 ;;
    -h|--help)
      cat <<'EOF'
Usage:
  bash benchmark/spreadsheetbench/train/run_service.sh [--host 127.0.0.1] [--port 1964]

Options:
  --data-root PATH   Verified-400 dataset root. Default: $SSB_DATA_ROOT, then the directory
                     created by setup_env.sh
  --work-root PATH   Agent work files. Default: result/spreadsheetbench/train/work
  --config PATH      ov.conf for VikingBot/OpenViking access. Default: ~/.openviking/ov.conf
  --experience-mode push|none
                     push: show recalled experiences to the agent (default)
                     none: never use memory
  --max-rollout-concurrency N
                     Maximum concurrent rollouts. Default: 40
EOF
      exit 0 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

PYTHON_PATH="$(command -v "${PYTHON_BIN}")" || {
  echo "[ssb-service] python not found: ${PYTHON_BIN}" >&2
  exit 1
}
# The agent runs `python solution.py` through its shell tool; give it this interpreter.
PATH="$(cd "$(dirname "${PYTHON_PATH}")" && pwd):${PATH}"
export PATH
python -c "import openpyxl, pandas" || {
  echo "[ssb-service] 'python' needs openpyxl and pandas. Run benchmark/spreadsheetbench/setup_env.sh" >&2
  exit 1
}

export PYTHONPATH="${REPO_ROOT}:${REPO_ROOT}/bot:${PYTHONPATH:-}"
export OPENVIKING_CONFIG_FILE="${CONFIG}"

cd "${REPO_ROOT}"
echo "[ssb-service] host=${HOST} port=${PORT} config=${CONFIG} work_root=${WORK_ROOT} experience_mode=${EXPERIENCE_MODE} max_rollout_concurrency=${MAX_ROLLOUT_CONCURRENCY}"
exec "${PYTHON_PATH}" "${SCRIPT_DIR}/service_app.py" \
  --host "${HOST}" \
  --port "${PORT}" \
  --data-root "${DATA_ROOT}" \
  --work-root "${WORK_ROOT}" \
  --config "${CONFIG}" \
  --experience-mode "${EXPERIENCE_MODE}" \
  --max-rollout-concurrency "${MAX_ROLLOUT_CONCURRENCY}"
