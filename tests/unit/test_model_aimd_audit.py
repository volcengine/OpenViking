# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json
import logging
import subprocess
import sys
from pathlib import Path

import pytest

from openviking.models.model_error import ModelError, ModelErrorKind
from openviking.utils import model_aimd
from openviking.utils.exceptions import AllCredentialsFailedError


@pytest.mark.parametrize("scope", ["RPM", "TPM"])
def test_rate_limit_audit_reads_structured_error_cause(scope):
    classify = getattr(model_aimd, "rate_limit_details", None)
    assert classify is not None, "AIMD audit must preserve RPM/TPM evidence"
    code = f"RateLimitExceeded.Endpoint{scope}Exceeded"
    cause = Exception("provider error")
    cause.body = {"error": {"code": code}}
    wrapped = ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429")
    wrapped.__cause__ = cause
    assert classify(wrapped) == (scope.lower(), code)


@pytest.mark.parametrize("scope", ["RPM", "TPM"])
def test_existing_model_account_rate_limit_codes_are_preserved(scope):
    code = f"ModelAccount{scope}RateLimitExceeded"
    error = ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429", code=code)
    assert model_aimd.rate_limit_details(error) == (scope.lower(), code)


def test_unknown_and_mixed_rate_limits_are_not_guessed():
    classify = getattr(model_aimd, "rate_limit_details", None)
    assert classify is not None
    unknown = ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429")
    assert classify(unknown)[0] == "unknown"
    rpm = ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429", code="EndpointRPMExceeded")
    tpm = ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429", code="EndpointTPMExceeded")
    mixed = AllCredentialsFailedError([("a", rpm.kind, rpm, 0), ("b", tpm.kind, tpm, 1)])
    kind, codes = classify(mixed)
    assert kind == "mixed"
    assert "EndpointRPMExceeded" in codes and "EndpointTPMExceeded" in codes


@pytest.mark.parametrize(
    "message,expected",
    [
        ("Requests per minute limit exceeded; request contains 100 tokens.", "rpm"),
        ("429 Too Many Requests (endpoint=tpm-demo)", "unknown"),
        ("Both RPM and TPM limits exceeded.", "mixed"),
        ("The Tokens Per Minute (TPM) limit for this endpoint has been exceeded.", "tpm"),
    ],
)
def test_message_evidence_requires_an_actual_quota_statement(message, expected):
    error = ModelError(ModelErrorKind.RATE_LIMIT_ERROR, message)
    assert model_aimd.rate_limit_details(error)[0] == expected


def test_unreadable_provider_metadata_does_not_break_congestion_control(monkeypatch):
    class OpaqueError(Exception):
        @property
        def code(self):
            raise RuntimeError("provider metadata is unavailable")

    monkeypatch.setattr("openviking.utils.model_aimd.MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0)
    window = model_aimd.ModelAimd(4)
    error = OpaqueError("429")
    window._limited(0, 0, cause=error)
    assert window.limit == 2
    assert model_aimd.rate_limit_details(error) == ("unknown", "unknown")


def test_configuration_window_clamp_is_recorded_without_inventing_rate_limits(caplog, monkeypatch):
    capture = logging.getLogger("test.configuration_audit")
    monkeypatch.setattr(model_aimd, "logger", capture)
    caplog.set_level(logging.INFO, logger=capture.name)
    queue = model_aimd.OfflineVLMQueue(4, model_name="endpoint")
    queue.configure(2)
    assert queue.window.limit == 2 and queue.window._epoch == 0
    assert any(
        "event=decrease" in record.getMessage()
        and "reason=configuration_limit" in record.getMessage()
        and "rate_type=none" in record.getMessage()
        for record in caplog.records
    )


def test_window_events_preserve_trigger_and_last_limit_without_changing_epoch(caplog, monkeypatch):
    assert hasattr(model_aimd, "rate_limit_details")
    capture = logging.getLogger("test.window_audit")
    monkeypatch.setattr(model_aimd, "logger", capture)
    caplog.set_level(logging.INFO, logger=capture.name)
    monkeypatch.setattr("openviking.utils.model_aimd.MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0)
    window = model_aimd.ModelAimd(4, role="resource", model_name="endpoint", provider="volcengine")
    tpm = ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429", code="EndpointTPMExceeded")
    rpm = ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429", code="EndpointRPMExceeded")
    window._limited(0, 0, cause=tpm)
    window._limited(0, 0, cause=rpm)
    for _ in range(2):
        window._succeeded(window._epoch)
    messages = [record.getMessage() for record in caplog.records]
    assert window.limit == 3 and window._epoch == 1
    assert any(
        "event=decrease" in x and "rate_type=tpm" in x and "provider_code=EndpointTPMExceeded" in x
        for x in messages
    )
    assert any("event=ignored_limit" in x and "rate_type=rpm" in x for x in messages)
    assert any(
        "event=increase" in x and "reason=success_credit" in x and "last_rate_type=tpm" in x
        for x in messages
    )
    assert all('model_name="endpoint"' in x for x in messages)


def test_export_preserves_every_event_timestamp_and_reason(tmp_path):
    script = Path(__file__).resolve().parents[2] / "scripts/e2e/model_aimd_audit.py"
    assert script.exists(), "real HTTP audit needs complete machine-readable exports"
    events = [
        'model_aimd event=initialize role=x epoch=0 old_limit=0 new_limit=8 reason=configured_ceiling model_name="endpoint" provider="volcengine"',
        'model_aimd event=decrease role=x epoch=1 request_epoch=0 old_limit=8 new_limit=4 cooldown_seconds=5 requeue_count=1 reason=rate_limit rate_type=tpm provider_code=EndpointTPMExceeded model_name="endpoint" provider="volcengine"',
        'model_aimd event=increase role=x epoch=1 old_limit=4 new_limit=5 success_credit=4 reason=success_credit last_rate_type=tpm last_provider_code=EndpointTPMExceeded model_name="endpoint" provider="volcengine"',
    ]
    log = tmp_path / "server.log"
    log.write_text(
        "\n".join(
            f"2026-12-09T12:00:0{i}.000Z INFO message={json.dumps(event)}"
            for i, event in enumerate(events)
        )
    )
    prefix = tmp_path / "audit"
    result = subprocess.run(
        [sys.executable, str(script), str(log), "--output-prefix", str(prefix)],
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stderr
    data = json.loads(prefix.with_suffix(".json").read_text())
    assert len(data["events"]) == 3
    assert data["events"][1]["rate_type"] == "tpm"
    assert data["events"][1]["requeue_count"] == 1
    assert data["events"][2]["last_rate_type"] == "tpm"
    assert data["events"][0]["timestamp_cst"] == "2026-12-09T20:00:00.000+08:00"
    assert len(prefix.with_suffix(".csv").read_text().splitlines()) == 4
    assert "EndpointTPMExceeded" in prefix.with_suffix(".md").read_text()
