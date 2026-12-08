#!/usr/bin/env bash
set -euo pipefail

# Prepare SpreadsheetBench: check LibreOffice, install openpyxl/pandas and download the
# Verified-400 dataset. Safe to run repeatedly.
#
# Install OpenViking and VikingBot first, from the repository root:
#   uv pip install -e '.[bot]'
#
# Override the interpreter with PYTHON_BIN (default: python).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PYTHON_BIN="${PYTHON_BIN:-python}"
DATA_PARENT="${SCRIPT_DIR}/.generated"
DATA_ROOT="${DATA_PARENT}/spreadsheetbench_verified_400"
ARCHIVE_URL="https://github.com/RUCKBReasoning/SpreadsheetBench/raw/49b73a94775fb489063f60ca1865e3a650079a79/data/spreadsheetbench_verified_400.tar.gz"
ARCHIVE_SHA256="10ef893dd29cb13ab97143ea787e68cdc9574a13873ab9a54e50b31dc03fc949"

fail() {
  echo "[ssb-setup] ERROR: $*" >&2
  exit 1
}

command -v soffice >/dev/null || command -v libreoffice >/dev/null ||
  [[ -x /Applications/LibreOffice.app/Contents/MacOS/soffice ]] || [[ -n "${SSB_SOFFICE_BIN:-}" ]] ||
  fail "LibreOffice not found. Install it with: apt-get install libreoffice-calc (macOS: brew install --cask libreoffice)"

"${PYTHON_BIN}" -c "import openviking, vikingbot" ||
  fail "OpenViking/VikingBot not installed. Run from the repository root: uv pip install -e '.[bot]'"

if ! "${PYTHON_BIN}" -c "import openpyxl, pandas" 2>/dev/null; then
  echo "[ssb-setup] installing openpyxl and pandas"
  if command -v uv >/dev/null; then
    uv pip install --python "$(command -v "${PYTHON_BIN}")" openpyxl pandas
  else
    "${PYTHON_BIN}" -m pip install openpyxl pandas
  fi
fi

if [[ ! -f "${DATA_ROOT}/dataset.json" ]]; then
  mkdir -p "${DATA_PARENT}"
  archive="${DATA_PARENT}/spreadsheetbench_verified_400.tar.gz"
  if [[ ! -f "${archive}" ]]; then
    echo "[ssb-setup] downloading SpreadsheetBench Verified-400 (15 MB)"
    curl -fL --retry 3 -o "${archive}.part" "${ARCHIVE_URL}"
    mv "${archive}.part" "${archive}"
  fi
  actual="$("${PYTHON_BIN}" -c 'import hashlib, sys; print(hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest())' "${archive}")"
  [[ "${actual}" == "${ARCHIVE_SHA256}" ]] ||
    fail "checksum mismatch: ${archive}. Delete it and run this script again."
  # Extract next to the target, so an interrupted run never leaves a partial dataset behind.
  staging="$(mktemp -d "${DATA_PARENT}/extract.XXXXXX")"
  tar -xzf "${archive}" -C "${staging}"
  rm -rf "${DATA_ROOT}"
  mv "${staging}/spreadsheetbench_verified_400" "${DATA_ROOT}"
  rmdir "${staging}"
fi

echo "[ssb-setup] ready: ${DATA_ROOT}"
