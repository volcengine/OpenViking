# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json
import logging
from types import SimpleNamespace

from openviking.models.model_error import ModelError, ModelErrorKind
from openviking.models.vlm.base import VLMBase
from openviking.models.vlm.token_usage import TokenUsageTracker
from openviking.utils import model_aimd


def test_provider_usage_records_actual_tokens_and_failure_keeps_usage_unknown(caplog, monkeypatch):
    context = getattr(model_aimd, "model_request_audit", None)
    assert context is not None, "per-request usage must be correlated with the admitted model job"
    logger = logging.getLogger("test.request_audit")
    monkeypatch.setattr(model_aimd, "logger", logger)
    caplog.set_level(logging.INFO, logger=logger.name)
    backend = SimpleNamespace(
        _token_tracker=TokenUsageTracker(),
        cost_bearer="user",
        provider="volcengine",
        model="endpoint",
        max_tokens=4096,
    )
    token = context.set(
        {
            "resource": "resource",
            "job": 1,
            "attempt": 1,
            "window": 4,
            "epoch": 2,
            "sequence": 0,
            "max_tokens": 1024,
        }
    )
    try:
        VLMBase.update_token_usage(
            backend,
            "endpoint",
            "volcengine",
            9000,
            1000,
            duration_seconds=2.0,
            prompt_cached_tokens=500,
        )
        error = ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429", code="EndpointTPMExceeded")
        VLMBase.record_failed_call(backend, duration_seconds=0.2, error=error)
    finally:
        context.reset(token)
    rows = [
        json.loads(record.getMessage().removeprefix("model_request "))
        for record in caplog.records
        if record.getMessage().startswith("model_request ")
    ]
    assert len(rows) == 2
    assert rows[0]["total_tokens"] == 10000 and rows[0]["cached_input_tokens"] == 500
    assert rows[0]["window"] == 4 and rows[0]["max_tokens"] == 1024
    assert rows[1]["input_tokens"] is None and rows[1]["total_tokens"] is None
    assert rows[1]["rate_type"] == "tpm"
