# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import subprocess
from pathlib import Path


def test_model_aimd_http_e2e_script_contract():
    root = Path(__file__).resolve().parents[2]
    script = root / "scripts/e2e/model_aimd_http.sh"

    syntax = subprocess.run(["bash", "-n", script], capture_output=True, text=True)
    assert syntax.returncode == 0, syntax.stderr
    help_result = subprocess.run([script, "--help"], capture_output=True, text=True)
    assert help_result.returncode == 0, help_result.stderr
    assert "calibrate|smoke|semantic|embedding|all" in help_result.stdout

    source = script.read_text()
    assert "observability:{metrics:{enabled:true}}" in source
    assert source.index("trap cleanup EXIT INT TERM") < source.index(
        'CONFIG_FILE="$PRIVATE_DIR/ov.conf"'
    )
    assert "AIMD_E2E_SUSTAINED_PRELOAD" in source
    assert "preload_provider" in source
    assert 'auth_mode:"trusted"' in source
    assert "X-OpenViking-Account" in source
    assert "X-OpenViking-User" in source
    assert "metrics-semantic-draining.prom" in source
    assert "AIMD_E2E_FULL_ZH_CORPUS" in source
    assert "CORPUS_FILE_COUNT" in source
    assert "sanitize_json" in source
    assert "AIMD_E2E_EMBEDDING_COPIES" in source
    assert "OPENVIKING_SOURCE_ROOT" in source
    assert "AIMD_E2E_HTTP_RESTART" in source
    assert "AIMD_E2E_EXPECT_AIMD" in source
    assert "AIMD_E2E_SKIP_PROVIDER_PROBES" in source
    assert "AIMD_E2E_MODEL_MAX_RETRIES" in source
    for required in (
        "AIMD_E2E_CONFIRM_REAL_MODEL",
        "ARK_VLM_API_KEY",
        "ARK_EMBEDDING_API_KEY",
        "/api/v3/chat/completions",
        "/api/v3/embeddings/multimodal",
        "/api/v1/resources/temp_upload",
        "/api/v1/tasks/",
        "/api/v1/admin/restart",
        "/api/v1/search",
        "docs/zh/concepts",
        "docs/zh/guides",
    ):
        assert required in source
