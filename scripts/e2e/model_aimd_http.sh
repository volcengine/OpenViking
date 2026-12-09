#!/usr/bin/env bash
# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/e2e/model_aimd_http.sh calibrate|smoke|semantic|embedding|all

Runs the offline-model AIMD end-to-end checks against real Volcengine Ark
models. OpenViking business operations, task polling, fault restart, reads,
searches, observations, and cleanup all use HTTP.

Required environment:
  AIMD_E2E_CONFIRM_REAL_MODEL=1   Confirm real requests and billable model use.
  ARK_VLM_API_KEY                 Dedicated low-quota Ark VLM credential.
  ARK_EMBEDDING_API_KEY           Dedicated low-quota Ark Embedding credential.

Optional environment:
  ARK_VLM_MODEL                   Default: doubao-seed-1-6-flash-250828
  ARK_EMBEDDING_MODEL             Default: doubao-embedding-vision-250615
  ARK_EMBEDDING_DIMENSION         Default: 1024
  AIMD_E2E_ALLOW_SHARED_CREDENTIAL=1
                                      Allow one Ark key for both roles (weaker evidence).
  AIMD_E2E_SUSTAINED_PRELOAD=1    Preload provider RPM before model-work cases.
  AIMD_E2E_SKIP_CALIBRATION=1     Use explicitly supplied safe concurrency values.
  AIMD_E2E_MAX_CEILING            Allowed ceiling when skipping calibration.
  AIMD_E2E_FULL_ZH_CORPUS=1       Use all real docs/zh Markdown files recursively.
  VLM_SAFE_CONCURRENCY            Pin calibrated safe concurrency (1, 2, or 4).
  EMBEDDING_SAFE_CONCURRENCY      Pin calibrated safe concurrency (1, 2, or 4).
  OV_URL                          Isolated local URL; default: http://127.0.0.1:19339
  OV_ROOT_KEY                     Root key for the isolated server (not printed).
  OPENVIKING_SERVER_BIN           openviking-server executable to launch.
  OPENVIKING_SOURCE_ROOT          Source tree imported by the isolated server.
  AIMD_E2E_HTTP_RESTART=0         Disable fault-injected HTTP restart for A/B timing.
  AIMD_E2E_EXPECT_AIMD=0          Record a pre-AIMD baseline without AIMD assertions.
  AIMD_E2E_SKIP_PROVIDER_PROBES=1 Use only OpenViking traffic after a quiet wait.
  CALIBRATION_ROUNDS              Bursts per level; default: 3.
  TASK_TIMEOUT_SECONDS            Per-task timeout; default: 3600.
  AIMD_E2E_MODEL_MAX_RETRIES      VLM/Embedding retry budget; default: 3.

Artifacts are written under /tmp/openviking-aimd-e2e/<run-id>/. The runnable
ov.conf is mode 0600 and removed on exit; config.sanitized.json is retained.
EOF
}

die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

note() {
  printf '[aimd-e2e] %s\n' "$*" >&2
}

sanitize_json() {
  local input="$1" output="$2"
  jq '
    del(.result.content?)
    | walk(
        if type == "object" then
          with_entries(
            if (.key | test("(^|_)(api[_-]?key|password|access[_-]?token|refresh[_-]?token|secret|secret[_-]?key|secret[_-]?access[_-]?key|authorization)$"; "i"))
            then .value = "[REDACTED]"
            else .
            end
          )
        else .
        end
      )
  ' "$input" >"$output"
}

MODE="${1:-}"
if [[ "$MODE" == "--help" || "$MODE" == "-h" ]]; then
  usage
  exit 0
fi
case "$MODE" in
  calibrate|smoke|semantic|embedding|all) ;;
  *) usage >&2; exit 2 ;;
esac

[[ "${AIMD_E2E_CONFIRM_REAL_MODEL:-}" == "1" ]] || \
  die "set AIMD_E2E_CONFIRM_REAL_MODEL=1 before making real model requests"
[[ -n "${ARK_VLM_API_KEY:-}" ]] || die "ARK_VLM_API_KEY is required"
[[ -n "${ARK_EMBEDDING_API_KEY:-}" ]] || die "ARK_EMBEDDING_API_KEY is required"
SHARED_CREDENTIAL=0
if [[ "$ARK_VLM_API_KEY" == "$ARK_EMBEDDING_API_KEY" ]]; then
  [[ "${AIMD_E2E_ALLOW_SHARED_CREDENTIAL:-}" == "1" ]] || \
    die "use two distinct Ark credentials, or explicitly allow one shared credential"
  note "using one shared Ark credential; role-level rate-limit evidence may overlap"
  SHARED_CREDENTIAL=1
fi

for tool in curl jq zip awk sed grep find wc python3; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is required"
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
SERVER_SOURCE_ROOT="${OPENVIKING_SOURCE_ROOT:-$REPO_ROOT}"
[[ -d "$SERVER_SOURCE_ROOT/openviking" ]] || die "OPENVIKING_SOURCE_ROOT is not an OpenViking tree"
RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
RUN_ROOT="/tmp/openviking-aimd-e2e/$RUN_ID"
ARTIFACTS="$RUN_ROOT/artifacts"
PRIVATE_DIR="$RUN_ROOT/private"
mkdir -p "$ARTIFACTS" "$PRIVATE_DIR"
chmod 700 "$RUN_ROOT" "$ARTIFACTS" "$PRIVATE_DIR"
umask 077

SERVER_PID=""
cleanup() {
  set +e
  if [[ -n "${SERVER_PID:-}" ]]; then
    kill "$SERVER_PID" >/dev/null 2>&1 || true
    wait "$SERVER_PID" >/dev/null 2>&1 || true
  fi
  if [[ -f "${SERVER_LOG:-}" && -f "$SCRIPT_DIR/model_aimd_audit.py" ]]; then
    python3 "$SCRIPT_DIR/model_aimd_audit.py" "$SERVER_LOG" \
      --output-prefix "$ARTIFACTS/window-audit-all" >/dev/null || true
  fi
  rm -rf -- "$PRIVATE_DIR"
}
trap cleanup EXIT INT TERM

ARK_VLM_MODEL="${ARK_VLM_MODEL:-doubao-seed-1-6-flash-250828}"
ARK_EMBEDDING_MODEL="${ARK_EMBEDDING_MODEL:-doubao-embedding-vision-250615}"
ARK_EMBEDDING_DIMENSION="${ARK_EMBEDDING_DIMENSION:-1024}"
ARK_VLM_URL="${ARK_VLM_URL:-https://ark.cn-beijing.volces.com/api/v3/chat/completions}"
ARK_EMBEDDING_URL="${ARK_EMBEDDING_URL:-https://ark.cn-beijing.volces.com/api/v3/embeddings/multimodal}"
ARK_API_BASE="${ARK_API_BASE:-https://ark.cn-beijing.volces.com/api/v3}"
CALIBRATION_ROUNDS="${CALIBRATION_ROUNDS:-3}"
CALIBRATION_PAUSE_SECONDS="${CALIBRATION_PAUSE_SECONDS:-2}"
TASK_TIMEOUT_SECONDS="${TASK_TIMEOUT_SECONDS:-3600}"
MODEL_RETRY_TIMEOUT_SECONDS="${MODEL_RETRY_TIMEOUT_SECONDS:-1200}"
SUSTAINED_PRELOAD="${AIMD_E2E_SUSTAINED_PRELOAD:-0}"
SKIP_CALIBRATION="${AIMD_E2E_SKIP_CALIBRATION:-0}"
MAX_CEILING="${AIMD_E2E_MAX_CEILING:-8}"
RECOVERY_SECONDS="${AIMD_E2E_RECOVERY_SECONDS:-0}"
HTTP_RESTART="${AIMD_E2E_HTTP_RESTART:-0}"
EXPECT_AIMD="${AIMD_E2E_EXPECT_AIMD:-1}"
SKIP_PROVIDER_PROBES="${AIMD_E2E_SKIP_PROVIDER_PROBES:-0}"
MODEL_MAX_RETRIES="${AIMD_E2E_MODEL_MAX_RETRIES:-3}"

case "$CALIBRATION_ROUNDS" in *[!0-9]*|'') die "CALIBRATION_ROUNDS must be an integer";; esac
[[ "$CALIBRATION_ROUNDS" -ge 2 ]] || die "CALIBRATION_ROUNDS must be at least 2"
case "$ARK_EMBEDDING_DIMENSION" in *[!0-9]*|'') die "ARK_EMBEDDING_DIMENSION must be an integer";; esac
case "$MODEL_MAX_RETRIES" in *[!0-9]*|'') die "AIMD_E2E_MODEL_MAX_RETRIES must be an integer";; esac

CONCEPT_COUNT="$(find "$REPO_ROOT/docs/zh/concepts" -maxdepth 1 -type f -name '*.md' | wc -l | tr -d ' ')"
GUIDE_COUNT="$(find "$REPO_ROOT/docs/zh/guides" -maxdepth 1 -type f -name '*.md' | wc -l | tr -d ' ')"
[[ "$CONCEPT_COUNT" == "19" && "$GUIDE_COUNT" == "34" ]] || \
  die "expected the pinned real corpus (19 concepts + 34 guides), got $CONCEPT_COUNT + $GUIDE_COUNT"
if [[ "${AIMD_E2E_FULL_ZH_CORPUS:-0}" == "1" ]]; then
  CORPUS_FILE_COUNT="$(find "$REPO_ROOT/docs/zh" -type f -name '*.md' | wc -l | tr -d ' ')"
else
  CORPUS_FILE_COUNT=$((CONCEPT_COUNT + GUIDE_COUNT))
fi

VLM_PAYLOAD="$PRIVATE_DIR/vlm-calibration.json"
EMBEDDING_PAYLOAD="$PRIVATE_DIR/embedding-calibration.json"
jq -n --arg model "$ARK_VLM_MODEL" \
  '{model:$model,messages:[{role:"user",content:"Reply with exactly OK."}],max_tokens:4,temperature:0}' \
  >"$VLM_PAYLOAD"
jq -n --arg model "$ARK_EMBEDDING_MODEL" \
  '{model:$model,input:[{type:"text",text:"OpenViking AIMD calibration"}]}' \
  >"$EMBEDDING_PAYLOAD"

CALIBRATION_TSV="$ARTIFACTS/provider-calibration.tsv"
printf 'role\tconcurrency\tround\tsuccess\trate_limited\tother\ttotal\n' >"$CALIBRATION_TSV"

provider_request() {
  local role="$1" status_file="$2" headers_file="$3"
  local url key payload code
  if [[ "$role" == "vlm" ]]; then
    url="$ARK_VLM_URL"; key="$ARK_VLM_API_KEY"; payload="$VLM_PAYLOAD"
  else
    url="$ARK_EMBEDDING_URL"; key="$ARK_EMBEDDING_API_KEY"; payload="$EMBEDDING_PAYLOAD"
  fi
  code="$(curl -sS --connect-timeout 10 --max-time 90 \
    -D "$headers_file" -o /dev/null -w '%{http_code}' \
    -H "Authorization: Bearer $key" -H 'Content-Type: application/json' \
    --data-binary "@$payload" "$url" || true)"
  [[ "$code" =~ ^[0-9][0-9][0-9]$ ]] || code="000"
  printf '%s\n' "$code" >"$status_file"
}

run_calibration_level() {
  local role="$1" concurrency="$2" round index pid success limited other code
  round=1
  while [[ "$round" -le "$CALIBRATION_ROUNDS" ]]; do
    pid=""
    index=1
    while [[ "$index" -le "$concurrency" ]]; do
      provider_request "$role" \
        "$PRIVATE_DIR/$role-$concurrency-$round-$index.status" \
        "$ARTIFACTS/$role-$concurrency-$round-$index.headers" &
      pid="$pid $!"
      index=$((index + 1))
    done
    for index in $pid; do wait "$index" || true; done
    success=0; limited=0; other=0; index=1
    while [[ "$index" -le "$concurrency" ]]; do
      code="$(tr -d '\r\n' <"$PRIVATE_DIR/$role-$concurrency-$round-$index.status")"
      case "$code" in
        2??) success=$((success + 1));;
        429) limited=$((limited + 1));;
        *) other=$((other + 1));;
      esac
      index=$((index + 1))
    done
    printf '%s\t%d\t%d\t%d\t%d\t%d\t%d\n' \
      "$role" "$concurrency" "$round" "$success" "$limited" "$other" "$concurrency" \
      >>"$CALIBRATION_TSV"
    round=$((round + 1))
    sleep "$CALIBRATION_PAUSE_SECONDS"
  done
}

level_is_stable() {
  local role="$1" concurrency="$2"
  awk -F '\t' -v r="$role" -v c="$concurrency" -v rounds="$CALIBRATION_ROUNDS" '
    $1==r && $2==c {seen++; if ($4!=$7 || $5!=0 || $6!=0) bad=1}
    END {exit !(seen==rounds && !bad)}' "$CALIBRATION_TSV"
}

level_is_repeatably_limited() {
  local role="$1" concurrency="$2"
  awk -F '\t' -v r="$role" -v c="$concurrency" -v rounds="$CALIBRATION_ROUNDS" '
    $1==r && $2==c {seen++; if ($5<1 || $6!=0) bad=1}
    END {exit !(seen==rounds && !bad)}' "$CALIBRATION_TSV"
}

calibrate_role() {
  local role="$1" override="$2" concurrency safe candidate overload
  note "calibrating $role at concurrency 1,2,4,8"
  for concurrency in 1 2 4 8; do run_calibration_level "$role" "$concurrency"; done
  safe=""
  if [[ -n "$override" ]]; then
    case "$override" in 1|2|4) ;; *) die "$role safe concurrency must be 1, 2, or 4";; esac
    overload=$((override * 2))
    level_is_stable "$role" "$override" || \
      die "$role override $override was not all-success in every calibration round"
    level_is_repeatably_limited "$role" "$overload" || \
      die "$role overload $overload did not produce a native 429 in every round"
    safe="$override"
  else
    for candidate in 1 2 4; do
      overload=$((candidate * 2))
      if level_is_stable "$role" "$candidate" && \
         level_is_repeatably_limited "$role" "$overload"; then
        safe="$candidate"
      fi
    done
  fi
  [[ -n "$safe" ]] || \
    die "$role has no repeatable native 429 boundary; this environment is unsuitable"
  printf '%s\n' "$safe"
}

if [[ "$SKIP_CALIBRATION" == "1" ]]; then
  VLM_SAFE="${VLM_SAFE_CONCURRENCY:-}"
  EMBEDDING_SAFE="${EMBEDDING_SAFE_CONCURRENCY:-}"
  case "$VLM_SAFE" in *[!0-9]*|'') die "VLM_SAFE_CONCURRENCY is required when skipping calibration";; esac
  case "$EMBEDDING_SAFE" in *[!0-9]*|'') die "EMBEDDING_SAFE_CONCURRENCY is required when skipping calibration";; esac
  [[ "$VLM_SAFE" -ge 1 && "$EMBEDDING_SAFE" -ge 1 ]] || die "safe concurrency must be positive"
else
  VLM_SAFE="$(calibrate_role vlm "${VLM_SAFE_CONCURRENCY:-}")"
  EMBEDDING_SAFE="$(calibrate_role embedding "${EMBEDDING_SAFE_CONCURRENCY:-}")"
fi
VLM_CEILING=$((VLM_SAFE * 2)); EMBEDDING_CEILING=$((EMBEDDING_SAFE * 2))
[[ "$VLM_CEILING" -le "$MAX_CEILING" && "$EMBEDDING_CEILING" -le "$MAX_CEILING" ]] || \
  die "test ceiling exceeds AIMD_E2E_MAX_CEILING=$MAX_CEILING"
jq -n --arg run_id "$RUN_ID" --argjson vlm_safe "$VLM_SAFE" \
  --argjson embedding_safe "$EMBEDDING_SAFE" --argjson vlm_ceiling "$VLM_CEILING" \
  --argjson embedding_ceiling "$EMBEDDING_CEILING" --argjson skipped "$SKIP_CALIBRATION" \
  --argjson shared "$SHARED_CREDENTIAL" \
  '{run_id:$run_id,calibration_skipped:($skipped==1),shared_credential:($shared==1),vlm:{safe:$vlm_safe,ceiling:$vlm_ceiling},embedding:{safe:$embedding_safe,ceiling:$embedding_ceiling}}' \
  >"$ARTIFACTS/calibration-summary.json"
note "calibration complete: VLM safe=$VLM_SAFE ceiling=$VLM_CEILING; Embedding safe=$EMBEDDING_SAFE ceiling=$EMBEDDING_CEILING"

if [[ "$MODE" == "calibrate" ]]; then
  rm -rf -- "$PRIVATE_DIR"
  note "artifacts: $ARTIFACTS"
  exit 0
fi

wait_provider_recovered() {
  local role="$1" deadline=$(( $(date +%s) + 180 )) consecutive=0 code attempt=0
  while [[ "$(date +%s)" -lt "$deadline" ]]; do
    attempt=$((attempt + 1))
    provider_request "$role" "$PRIVATE_DIR/$role-recovery.status" \
      "$ARTIFACTS/$role-recovery-$attempt.headers"
    code="$(tr -d '\r\n' <"$PRIVATE_DIR/$role-recovery.status")"
    if [[ "$code" == 2?? ]]; then consecutive=$((consecutive + 1)); else consecutive=0; fi
    [[ "$consecutive" -ge 2 ]] && return 0
    sleep 5
  done
  die "$role credential did not recover after overload calibration"
}

# The last calibration level intentionally overloads the provider. Do not let
# its quota window leak into the no-429 smoke case.
if [[ "$SKIP_PROVIDER_PROBES" != "1" ]]; then
  wait_provider_recovered vlm
  wait_provider_recovered embedding
fi
if [[ "$RECOVERY_SECONDS" -gt 0 ]]; then
  note "waiting ${RECOVERY_SECONDS}s for provider RPM windows to clear"
  sleep "$RECOVERY_SECONDS"
fi

OV_URL="${OV_URL:-http://127.0.0.1:19339}"
OV_URL="${OV_URL%/}"
case "$OV_URL" in http://127.0.0.1:*|http://localhost:*) ;; *) die "OV_URL must be an isolated local HTTP URL";; esac
OV_PORT="${OV_URL##*:}"; OV_PORT="${OV_PORT%%/*}"
case "$OV_PORT" in *[!0-9]*|'') die "OV_URL must contain an explicit numeric port";; esac
[[ "$OV_PORT" -ge 1 && "$OV_PORT" -le 65535 ]] || die "OV_URL port must be between 1 and 65535"
[[ "$OV_URL" == "http://127.0.0.1:$OV_PORT" || "$OV_URL" == "http://localhost:$OV_PORT" ]] || \
  die "OV_URL must not contain a path"
OV_ROOT_KEY="${OV_ROOT_KEY:-aimd-e2e-$RUN_ID}"
OV_ACCOUNT="${OV_ACCOUNT:-default}"
OV_USER="${OV_USER:-default}"
OV_AUTH_HEADERS=(
  -H "X-API-Key: $OV_ROOT_KEY"
  -H "X-OpenViking-Account: $OV_ACCOUNT"
  -H "X-OpenViking-User: $OV_USER"
)
CONFIG_FILE="$PRIVATE_DIR/ov.conf"
WORKSPACE="$RUN_ROOT/workspace"
SERVER_LOG="$ARTIFACTS/openviking-server.log"
mkdir -p "$WORKSPACE"

jq -n \
  --arg workspace "$WORKSPACE" --arg root_key "$OV_ROOT_KEY" \
  --arg vlm_key "$ARK_VLM_API_KEY" --arg embedding_key "$ARK_EMBEDDING_API_KEY" \
  --arg vlm_model "$ARK_VLM_MODEL" --arg embedding_model "$ARK_EMBEDDING_MODEL" \
  --arg api_base "$ARK_API_BASE" --argjson port "$OV_PORT" \
  --argjson vlm_ceiling "$VLM_CEILING" --argjson embedding_ceiling "$EMBEDDING_CEILING" \
  --argjson model_max_retries "$MODEL_MAX_RETRIES" \
  --argjson dimension "$ARK_EMBEDDING_DIMENSION" '
  {
    storage:{workspace:$workspace,agfs:{backend:"local"},vectordb:{backend:"local"}},
    server:{host:"127.0.0.1",port:$port,workers:1,auth_mode:"trusted",root_api_key:$root_key,
            observability:{metrics:{enabled:true}}},
    log:{level:"INFO"},
    vlm:{provider:"volcengine",model:$vlm_model,api_base:$api_base,api_key:$vlm_key,
         temperature:0,thinking:false,max_retries:$model_max_retries,max_concurrent:$vlm_ceiling},
    embedding:{max_retries:$model_max_retries,max_concurrent:$embedding_ceiling,text_source:"content_only",
      dense:{provider:"volcengine",model:$embedding_model,api_base:$api_base,
             api_key:$embedding_key,dimension:$dimension,input:"multimodal"}},
    semantic:{max_overview_prompt_chars:1000000,overview_batch_size:100,overview_sample_limit:100}
  }' >"$CONFIG_FILE"
chmod 600 "$CONFIG_FILE"
sanitize_json "$CONFIG_FILE" "$ARTIFACTS/config.sanitized.json"

SERVER_BIN="${OPENVIKING_SERVER_BIN:-}"
if [[ -z "$SERVER_BIN" && -x "$REPO_ROOT/.venv/bin/openviking-server" ]]; then
  SERVER_BIN="$REPO_ROOT/.venv/bin/openviking-server"
fi
if [[ -z "$SERVER_BIN" ]]; then SERVER_BIN="$(command -v openviking-server || true)"; fi
[[ -n "$SERVER_BIN" && -x "$SERVER_BIN" ]] || die "openviking-server executable not found"
if curl -fsS --max-time 2 "$OV_URL/health" >/dev/null 2>&1; then
  die "OV_URL already has a server; refusing to mutate a non-isolated environment"
fi

note "starting isolated OpenViking server at $OV_URL"
cd "$SERVER_SOURCE_ROOT"
PYTHONPATH="$SERVER_SOURCE_ROOT${PYTHONPATH:+:$PYTHONPATH}" \
  "$SERVER_BIN" --config "$CONFIG_FILE" --host 127.0.0.1 --port "$OV_PORT" --workers 1 \
  >>"$SERVER_LOG" 2>&1 &
SERVER_PID=$!

wait_for_health() {
  local deadline=$(( $(date +%s) + 180 ))
  while [[ "$(date +%s)" -lt "$deadline" ]]; do
    if curl -fsS --max-time 3 "$OV_URL/health" >/dev/null 2>&1; then return 0; fi
    kill -0 "$SERVER_PID" >/dev/null 2>&1 || die "server exited; inspect $SERVER_LOG"
    sleep 1
  done
  die "server did not become healthy; inspect $SERVER_LOG"
}
wait_for_health

api_get() {
  local path="$1" output="$2"
  curl -fsS --max-time 30 "${OV_AUTH_HEADERS[@]}" "$OV_URL$path" -o "$output"
}

api_post_json() {
  local path="$1" payload="$2" output="$3"
  curl -fsS --max-time 120 "${OV_AUTH_HEADERS[@]}" \
    -H 'Content-Type: application/json' --data-binary "@$payload" \
    "$OV_URL$path" -o "$output"
}

capture_metrics() {
  local output="$1"
  curl -fsS --max-time 30 "${OV_AUTH_HEADERS[@]}" "$OV_URL/metrics" -o "$output"
}

capture_queue() {
  local output="$1"
  api_get '/api/v1/observer/queue?format=json&scope=account' "$output"
}

export_window_audit() {
  local phase="$1" start_line="$2" task="$3"
  python3 "$SCRIPT_DIR/model_aimd_audit.py" "$SERVER_LOG" \
    --start-line "$start_line" --task "$task" \
    --output-prefix "$ARTIFACTS/window-audit-$phase"
}

wait_initial_queue_idle() {
  local deadline=$(( $(date +%s) + 60 ))
  while [[ "$(date +%s)" -lt "$deadline" ]]; do
    capture_queue "$ARTIFACTS/queue-before-embedding.json"
    if jq -e '.result.status.summary | .pending == 0 and .in_progress == 0' \
      "$ARTIFACTS/queue-before-embedding.json" >/dev/null; then return; fi
    sleep 0.2
  done
  die "server initialization queues did not become idle"
}

preload_provider() {
  local role="$1" target="$2" key url model artifact batch_size
  if [[ "$role" == "vlm" ]]; then
    key="$ARK_VLM_API_KEY"; url="$ARK_VLM_URL"; model="$ARK_VLM_MODEL"
    batch_size="${AIMD_E2E_VLM_PRELOAD_BATCH_SIZE:-256}"
  else
    key="$ARK_EMBEDDING_API_KEY"; url="$ARK_EMBEDDING_URL"; model="$ARK_EMBEDDING_MODEL"
    batch_size="${AIMD_E2E_EMBEDDING_PRELOAD_BATCH_SIZE:-256}"
  fi
  artifact="$ARTIFACTS/$role-sustained-preload.json"
  note "preloading $role provider window with $target successful requests"
  PRELOAD_ROLE="$role" PRELOAD_KEY="$key" PRELOAD_URL="$url" PRELOAD_MODEL="$model" \
    PRELOAD_TARGET="$target" PRELOAD_BATCH_SIZE="$batch_size" \
    PRELOAD_ARTIFACT="$artifact" python3 - <<'PY'
import asyncio
import json
import os
import sys
import time

import httpx

role = os.environ["PRELOAD_ROLE"]
target = int(os.environ["PRELOAD_TARGET"])
batch_size = int(os.environ["PRELOAD_BATCH_SIZE"])
url = os.environ["PRELOAD_URL"]
model = os.environ["PRELOAD_MODEL"]
headers = {"Authorization": "Bearer " + os.environ["PRELOAD_KEY"]}
payload = (
    {
        "model": model,
        "messages": [{"role": "user", "content": "Reply OK."}],
        "max_tokens": 4,
        "temperature": 0,
    }
    if role == "vlm"
    else {
        "model": model,
        "input": [{"type": "text", "text": "OpenViking AIMD preload"}],
    }
)


async def main():
    ok = limited = other = 0
    started = time.monotonic()
    timeout = httpx.Timeout(120, connect=20)
    limits = httpx.Limits(max_connections=384, max_keepalive_connections=256)
    async with httpx.AsyncClient(timeout=timeout, limits=limits, follow_redirects=False) as client:
        while ok < target:
            batch = min(batch_size, target - ok)
            responses = await asyncio.gather(
                *[client.post(url, headers=headers, json=payload) for _ in range(batch)],
                return_exceptions=True,
            )
            statuses = [
                response.status_code if isinstance(response, httpx.Response) else 0
                for response in responses
            ]
            ok += sum(200 <= status < 300 for status in statuses)
            limited += statuses.count(429)
            other += batch - sum(
                200 <= status < 300 or status == 429 for status in statuses
            )
            if limited or other:
                break
    result = {
        "role": role,
        "target": target,
        "ok": ok,
        "rate_limited": limited,
        "other": other,
        "elapsed_seconds": time.monotonic() - started,
    }
    with open(os.environ["PRELOAD_ARTIFACT"], "w", encoding="utf-8") as stream:
        json.dump(result, stream, indent=2)
    print(
        f"[aimd-e2e] preload role={role} target={target} "
        f"ok={ok} 429={limited} other={other}",
        file=sys.stderr,
        flush=True,
    )
    if ok != target or limited or other:
        raise SystemExit(1)


asyncio.run(main())
PY
}

upload_and_submit() {
  local archive="$1" target="$2" mode="$3" label="$4"
  local upload="$ARTIFACTS/$label-upload.json" request="$PRIVATE_DIR/$label-request.json"
  curl -fsS --max-time 180 "${OV_AUTH_HEADERS[@]}" \
    -F "file=@$archive" "$OV_URL/api/v1/resources/temp_upload" -o "$upload"
  local temp_id
  temp_id="$(jq -er '.result.temp_file_id' "$upload")"
  jq -n --arg temp_id "$temp_id" --arg target "$target" --arg mode "$mode" \
    '{temp_file_id:$temp_id,to:$target,source_name:"openviking-zh-docs.zip",wait:false,
      preserve_structure:true,args:{parse_mode:"no_split"},processing_mode:$mode}' >"$request"
  if [[ "$SUSTAINED_PRELOAD" == "1" && "$label" == "semantic" ]]; then
    preload_provider vlm "${AIMD_E2E_VLM_PRELOAD_SUCCESSES:-950}" || return $?
  elif [[ "$SUSTAINED_PRELOAD" == "1" && "$label" == "embedding" ]]; then
    preload_provider embedding "${AIMD_E2E_EMBEDDING_PRELOAD_SUCCESSES:-2000}" || return $?
  fi
  api_post_json '/api/v1/resources' "$request" "$ARTIFACTS/$label-submit.json"
  jq -er '.result.task_id' "$ARTIFACTS/$label-submit.json"
}

poll_task() {
  local task_id="$1" label="$2" deadline=$(( $(date +%s) + TASK_TIMEOUT_SECONDS ))
  local response="$ARTIFACTS/$label-task.json" timeline="$ARTIFACTS/$label-task-timeline.ndjson" status
  while [[ "$(date +%s)" -lt "$deadline" ]]; do
    if api_get "/api/v1/tasks/$task_id?include_events=true" "$response.tmp" 2>/dev/null; then
      mv "$response.tmp" "$response"
      jq -c --arg at "$(date -u +%FT%TZ)" \
        '{at:$at,task_id:.result.task_id,status:.result.status,stage:.result.stage,error:.result.error}' \
        "$response" >>"$timeline"
      capture_queue "$ARTIFACTS/$label-queue.json" || true
      status="$(jq -r '.result.status // empty' "$response")"
      case "$status" in
        completed) return 0;;
        failed|cancelled) die "$label task $task_id ended as $status; inspect $response";;
      esac
    fi
    sleep 1
  done
  die "$label task $task_id timed out"
}

tree_snapshot() {
  local target="$1" output="$2"
  curl -fsS --max-time 60 -G "${OV_AUTH_HEADERS[@]}" \
    --data-urlencode "uri=$target" --data-urlencode 'output=original' \
    --data-urlencode 'level_limit=20' --data-urlencode 'node_limit=1000' \
    "$OV_URL/api/v1/fs/tree" -o "$output"
  [[ "$(jq -r '.has_more' "$output")" == "false" ]] || die "tree snapshot was truncated"
}

metric_ok_sum() {
  local file="$1" metric="$2"
  awk -v metric="$metric" '
    index($1, metric "{")==1 && index($1, "error_code=\"OK\"") {sum += $2}
    END {printf "%.0f\n", sum+0}' "$file"
}

assert_no_new_decrease() {
  local start_line="$1" role="$2"
  if tail -n "+$((start_line + 1))" "$SERVER_LOG" | \
     grep -E "model_aimd event=decrease role=$role" >/dev/null; then
    die "smoke unexpectedly triggered $role AIMD decrease"
  fi
}

restart_after_first_model_retry() {
  local task_id="$1" start_line="$2"
  local deadline=$(( $(date +%s) + MODEL_RETRY_TIMEOUT_SECONDS )) status private_status
  while [[ "$(date +%s)" -lt "$deadline" ]]; do
    if tail -n "+$((start_line + 1))" "$SERVER_LOG" | \
       grep 'model_job event=requeue .*completed_before=[1-9]' >/dev/null; then
      break
    fi
    if api_get "/api/v1/tasks/$task_id?include_events=true" "$ARTIFACTS/semantic-task-before-restart.json" 2>/dev/null; then
      status="$(jq -r '.result.status // empty' "$ARTIFACTS/semantic-task-before-restart.json")"
      [[ "$status" != "completed" && "$status" != "failed" && "$status" != "cancelled" ]] || \
        die "semantic task became terminal before a partial model retry"
    fi
    sleep 1
  done
  tail -n "+$((start_line + 1))" "$SERVER_LOG" | \
    grep 'model_job event=requeue .*completed_before=[1-9]' >/dev/null || \
    die "no model retry after prior successful calls observed"

  capture_metrics "$ARTIFACTS/metrics-semantic-pre-restart.prom"
  private_status="$PRIVATE_DIR/admin-before-restart.json"
  api_get '/api/v1/admin/configuration?source=file' "$private_status"
  local revision old_instance request code
  revision="$(jq -er '.result.revision' "$private_status")"
  old_instance="$(jq -er '.result.restart.instance_id' "$private_status")"
  [[ "$(jq -r '.result.restart.supported' "$private_status")" == "true" ]] || \
    die "HTTP restart is not supported by this server launch"
  request="$PRIVATE_DIR/restart-request.json"
  jq -n --arg revision "$revision" '{revision:$revision}' >"$request"
  code="$(curl -sS --max-time 30 -o "$ARTIFACTS/restart-accepted.json" -w '%{http_code}' \
    "${OV_AUTH_HEADERS[@]}" -H 'Content-Type: application/json' \
    --data-binary "@$request" "$OV_URL/api/v1/admin/restart")"
  [[ "$code" == "202" ]] || die "restart returned HTTP $code instead of 202"
  cp "$ARTIFACTS/metrics-semantic-pre-restart.prom" \
    "$ARTIFACTS/metrics-semantic-draining.prom"

  deadline=$(( $(date +%s) + 180 ))
  while [[ "$(date +%s)" -lt "$deadline" ]]; do
    if api_get '/api/v1/admin/configuration?source=file' "$private_status" 2>/dev/null; then
      if [[ "$(jq -r '.result.restart.instance_id' "$private_status")" == "$old_instance" ]]; then
        if capture_metrics "$ARTIFACTS/metrics-semantic-draining.prom.tmp" 2>/dev/null; then
          mv "$ARTIFACTS/metrics-semantic-draining.prom.tmp" \
            "$ARTIFACTS/metrics-semantic-draining.prom"
        fi
      elif [[ "$(jq -r '.result.restart.instance_id' "$private_status")" != "$old_instance" && \
            "$(jq -r '.result.restart.restarting' "$private_status")" == "false" ]]; then
        sanitize_json "$private_status" "$ARTIFACTS/admin-after-restart.sanitized.json"
        capture_metrics "$ARTIFACTS/metrics-semantic-restarted.prom"
        return 0
      fi
    fi
    sleep 1
  done
  die "server did not recover with a new instance_id after HTTP restart"
}

CORPUS_ZIP="$PRIVATE_DIR/openviking-zh-docs.zip"
SMOKE_ZIP="$PRIVATE_DIR/openviking-queue-lifecycle.zip"
(
  cd "$REPO_ROOT"
  if [[ "${AIMD_E2E_FULL_ZH_CORPUS:-0}" == "1" ]]; then
    find docs/zh -type f -name '*.md' -print | sort | zip -q "$CORPUS_ZIP" -@
  else
    zip -q "$CORPUS_ZIP" docs/zh/concepts/*.md docs/zh/guides/*.md
  fi
  zip -q "$SMOKE_ZIP" docs/zh/concepts/16-queue-lifecycle.md
)

SMOKE_TARGET="viking://resources/aimd-e2e-$RUN_ID-smoke"
SEMANTIC_TARGET="viking://resources/aimd-e2e-$RUN_ID-semantic"
EMBEDDING_TARGET="viking://resources/aimd-e2e-$RUN_ID-embedding"
RAN_SMOKE=0; RAN_SEMANTIC=0; RAN_EMBEDDING=0

run_smoke() {
  local start_line task_id
  start_line="$(wc -l <"$SERVER_LOG" | tr -d ' ')"
  task_id="$(upload_and_submit "$SMOKE_ZIP" "$SMOKE_TARGET" semantic_and_vectors smoke)"
  poll_task "$task_id" smoke
  assert_no_new_decrease "$start_line" '[0-9a-f]{12}\b'
  assert_no_new_decrease "$start_line" Embedding
  tree_snapshot "$SMOKE_TARGET" "$ARTIFACTS/smoke-tree.json"
  curl -fsS --max-time 30 -G "${OV_AUTH_HEADERS[@]}" \
    --data-urlencode "uri=$SMOKE_TARGET/docs/zh/concepts/16-queue-lifecycle.md" \
    "$OV_URL/api/v1/content/read" -o "$ARTIFACTS/smoke-content.json"
  grep -q 'Queue' "$ARTIFACTS/smoke-content.json" || die "smoke content read is unexpected"
  RAN_SMOKE=1
}

run_semantic() {
  local start_line task_id files directories expected before pre after total
  if [[ "$SUSTAINED_PRELOAD" == "1" && "$RAN_SMOKE" == "1" ]]; then
    note "waiting ${RECOVERY_SECONDS}s after smoke before VLM preload"
    sleep "$RECOVERY_SECONDS"
  fi
  start_line="$(wc -l <"$SERVER_LOG" | tr -d ' ')"
  capture_metrics "$ARTIFACTS/metrics-semantic-before.prom"
  task_id="$(upload_and_submit "$CORPUS_ZIP" "$SEMANTIC_TARGET" semantic_and_vectors semantic)"
  if [[ "$HTTP_RESTART" == "1" ]]; then
    restart_after_first_model_retry "$task_id" "$start_line"
  fi
  poll_task "$task_id" semantic
  capture_metrics "$ARTIFACTS/metrics-semantic-after.prom"
  export_window_audit semantic "$start_line" "$ARTIFACTS/semantic-task.json"
  tree_snapshot "$SEMANTIC_TARGET" "$ARTIFACTS/semantic-tree.json"
  files="$(jq '[.result[] | select(.isDir == false)] | length' "$ARTIFACTS/semantic-tree.json")"
  directories="$(jq '[.result[] | select(.isDir == true)] | length' "$ARTIFACTS/semantic-tree.json")"
  [[ "$files" == "$CORPUS_FILE_COUNT" ]] || \
    die "semantic tree has $files files instead of $CORPUS_FILE_COUNT"
  expected=$((files + directories + 1))
  if [[ "$EXPECT_AIMD" == "1" ]]; then
    local expected_vectors=$((files + 2 * (directories + 1)))
    [[ "$(jq '.result.result.queue_status.Embedding.processed' "$ARTIFACTS/semantic-task.json")" == "$expected_vectors" ]] || \
      die "Semantic Task did not complete all $expected_vectors planned vector Work"
    [[ "$(jq '.result.result.queue_status.Embedding.error_count' "$ARTIFACTS/semantic-task.json")" == "0" ]] || \
      die "Semantic Task has failed vector Work"
    [[ "$(jq '.result.result.queue_status.Semantic.requeue_count' "$ARTIFACTS/semantic-task.json")" == "0" ]] || \
      die "new VLM recovery still requeues the Semantic Plan"
  fi
  before="$(metric_ok_sum "$ARTIFACTS/metrics-semantic-before.prom" openviking_vlm_calls_total)"
  after="$(metric_ok_sum "$ARTIFACTS/metrics-semantic-after.prom" openviking_vlm_calls_total)"
  if [[ "$HTTP_RESTART" == "1" ]]; then
    pre="$(metric_ok_sum "$ARTIFACTS/metrics-semantic-draining.prom" openviking_vlm_calls_total)"
    # Restart resets event counters. `after` is the complete new process epoch.
    total=$((pre - before + after))
  else
    total=$((after - before))
  fi
  if [[ "$EXPECT_AIMD" == "1" ]]; then
    if [[ "$HTTP_RESTART" == "1" ]]; then
      [[ "$total" -ge "$expected" ]] || die "Semantic restart missed model calls: $total < $expected"
    else
      [[ "$total" -eq "$expected" ]] || die "Semantic successful calls=$total, expected=$expected"
    fi
  fi

  if [[ "$EXPECT_AIMD" == "1" ]]; then
    python3 - "$SERVER_LOG" "$start_line" <<'PY'
import re, sys
lines = open(sys.argv[1], encoding="utf-8", errors="replace").read().splitlines()[int(sys.argv[2]):]
decreases = [line for line in lines if re.search(r"model_aimd event=decrease role=[0-9a-f]{12}\b", line)]
retries = [line for line in lines if "model_job event=requeue" in line]
partial = [line for line in retries if re.search(r"completed_before=[1-9]\d*", line)]
if not decreases or not retries or not partial:
    raise SystemExit(f"insufficient partial retry evidence: decreases={len(decreases)} retries={len(retries)} partial={len(partial)}")
if any("semantic_checkpoint event=" in line for line in lines):
    raise SystemExit("new Semantic model path still uses Task checkpoints")

PY
  fi

  local queries=(
    'QueueFS 消息从入队、dequeue、ack 到 requeue 的生命周期如何变化？'
    'OpenViking 的 Context L0、L1、L2 分别表示什么？'
    'trusted 鉴权模式需要哪些 X-OpenViking 请求头？'
    'pgvector 为什么需要处理零向量与 HNSW 索引的兼容问题？'
  )
  local index=0 query request response
  for query in "${queries[@]}"; do
    index=$((index + 1)); request="$PRIVATE_DIR/search-$index.json"; response="$ARTIFACTS/search-$index.json"
    jq -n --arg query "$query" --arg target "$SEMANTIC_TARGET" \
      '{query:$query,target_uri:$target,context_type:["resource"],limit:10}' >"$request"
    api_post_json '/api/v1/search/find' "$request" "$response"
    [[ "$(jq '.result.resources | length' "$response")" -gt 0 ]] || die "search $index returned no resource"
  done
  RAN_SEMANTIC=1
}

run_embedding() {
  local start_line task_id target label files before after successes
  local copies="${AIMD_E2E_EMBEDDING_COPIES:-1}" index total_files=0
  local task_ids=() targets=() labels=()
  case "$copies" in *[!0-9]*|'') die "AIMD_E2E_EMBEDDING_COPIES must be an integer";; esac
  [[ "$copies" -ge 1 ]] || die "AIMD_E2E_EMBEDDING_COPIES must be positive"
  if [[ "$SUSTAINED_PRELOAD" == "1" && "$RAN_SEMANTIC" == "1" ]]; then
    note "waiting ${RECOVERY_SECONDS}s after Semantic before Embedding preload"
    sleep "$RECOVERY_SECONDS"
  fi
  wait_initial_queue_idle
  start_line="$(wc -l <"$SERVER_LOG" | tr -d ' ')"
  capture_metrics "$ARTIFACTS/metrics-embedding-before.prom"
  index=1
  while [[ "$index" -le "$copies" ]]; do
    if [[ "$index" -eq 1 ]]; then
      target="$EMBEDDING_TARGET"; label="embedding"
    else
      target="$EMBEDDING_TARGET-$index"; label="embedding-$index"
    fi
    task_id="$(upload_and_submit "$CORPUS_ZIP" "$target" vectors_only "$label")"
    task_ids+=("$task_id"); targets+=("$target"); labels+=("$label")
    index=$((index + 1))
  done
  index=0
  while [[ "$index" -lt "$copies" ]]; do
    poll_task "${task_ids[$index]}" "${labels[$index]}"
    index=$((index + 1))
  done
  capture_metrics "$ARTIFACTS/metrics-embedding-after.prom"
  export_window_audit embedding "$start_line" "$ARTIFACTS/embedding-task.json"
  index=0
  while [[ "$index" -lt "$copies" ]]; do
    tree_snapshot "${targets[$index]}" "$ARTIFACTS/${labels[$index]}-tree.json"
    files="$(jq '[.result[] | select(.isDir == false)] | length' \
      "$ARTIFACTS/${labels[$index]}-tree.json")"
    [[ "$files" == "$CORPUS_FILE_COUNT" ]] || \
      die "${labels[$index]} tree has $files files instead of $CORPUS_FILE_COUNT"
    total_files=$((total_files + files))
    index=$((index + 1))
  done
  before="$(metric_ok_sum "$ARTIFACTS/metrics-embedding-before.prom" openviking_embedding_calls_total)"
  after="$(metric_ok_sum "$ARTIFACTS/metrics-embedding-after.prom" openviking_embedding_calls_total)"
  successes=$((after - before))
  [[ "$successes" -eq "$total_files" ]] || \
    die "Embedding successful provider calls=$successes, unique Work count=$total_files"
  if [[ "$EXPECT_AIMD" == "1" ]]; then
    tail -n "+$((start_line + 1))" "$SERVER_LOG" | \
      grep 'model_aimd event=decrease role=Embedding' >/dev/null || \
      die "Embedding case did not exercise native-429 AIMD decrease"
  fi
  RAN_EMBEDDING=1
}

case "$MODE" in
  smoke) run_smoke;;
  semantic) run_semantic;;
  embedding) run_embedding;;
  all) run_smoke; run_semantic; run_embedding;;
esac

capture_queue "$ARTIFACTS/queue-final.json"
jq -n --arg run_id "$RUN_ID" --arg mode "$MODE" --argjson smoke "$RAN_SMOKE" \
  --argjson semantic "$RAN_SEMANTIC" --argjson embedding "$RAN_EMBEDDING" \
  '{run_id:$run_id,mode:$mode,smoke_completed:($smoke==1),semantic_completed:($semantic==1),embedding_completed:($embedding==1)}' \
  >"$ARTIFACTS/result.json"

for target in "$SMOKE_TARGET" "$SEMANTIC_TARGET" "$EMBEDDING_TARGET"; do
  curl -fsS --max-time 180 -G -X DELETE "${OV_AUTH_HEADERS[@]}" \
    --data-urlencode "uri=$target" --data-urlencode 'recursive=true' --data-urlencode 'wait=true' \
    "$OV_URL/api/v1/resources" -o "$ARTIFACTS/delete-$(basename "$target").json" || true
done
index=2
while [[ "$index" -le "${AIMD_E2E_EMBEDDING_COPIES:-1}" ]]; do
  target="$EMBEDDING_TARGET-$index"
  curl -fsS --max-time 180 -G -X DELETE "${OV_AUTH_HEADERS[@]}" \
    --data-urlencode "uri=$target" --data-urlencode 'recursive=true' --data-urlencode 'wait=true' \
    "$OV_URL/api/v1/resources" -o "$ARTIFACTS/delete-$(basename "$target").json" || true
  index=$((index + 1))
done

note "PASS: real-model AIMD HTTP E2E mode=$MODE"
note "artifacts: $ARTIFACTS"
note "cross-check Ark provider monitoring for run window $RUN_ID using the two dedicated credentials"
