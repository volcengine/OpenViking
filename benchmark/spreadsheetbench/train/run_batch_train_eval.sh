#!/usr/bin/env bash
set -euo pipefail

# SpreadsheetBench convenience launcher for the generic OpenViking session/train batch pipeline.
# Start the SpreadsheetBench service first:
#   bash benchmark/spreadsheetbench/train/run_service.sh --host 127.0.0.1 --port 1964

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../.." && pwd)"

exec bash "${REPO_ROOT}/openviking/session/train/run_batch_train_eval.sh" \
  --dataset spreadsheetbench \
  --domain verified_400 \
  --eval-each-epoch \
  --concurrency 40 \
  --commit-concurrency 40 \
  --benchmark-service-url "${BENCHMARK_SERVICE_URL:-http://127.0.0.1:1964}" \
  "$@"
