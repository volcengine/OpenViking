# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Project model call events into the current operation's telemetry."""

from openviking.observability.events import (
    ObservabilityEvent,
    register_event_subscriber,
    unregister_event_subscriber,
)
from openviking.telemetry.context import get_current_telemetry, get_current_telemetry_stage

_SUBSCRIBER_NAME = "telemetry_model_usage"


def register_telemetry_model_usage_subscriber() -> None:
    register_event_subscriber(_SUBSCRIBER_NAME, _record_model_usage)


def unregister_telemetry_model_usage_subscriber() -> None:
    unregister_event_subscriber(_SUBSCRIBER_NAME)


def _record_model_usage(event: ObservabilityEvent) -> None:
    if event.event_name not in {"vlm.call", "embedding.call"}:
        return

    payload = event.payload
    inputs = payload.get("prompt_tokens")
    outputs = payload.get("completion_tokens")
    if inputs is None and outputs is None:
        return

    telemetry = get_current_telemetry()
    if event.event_name == "vlm.call":
        telemetry.add_token_usage(
            inputs or 0,
            outputs or 0,
            stage=get_current_telemetry_stage() or "vlm",
            prompt_cached_tokens=int(payload.get("prompt_cached_tokens") or 0),
            completion_reasoning_tokens=int(payload.get("completion_reasoning_tokens") or 0),
        )
    elif payload.get("error_code", "OK") == "OK":
        # Operation telemetry includes estimates; Task Work usage still requires measurements.
        telemetry.add_token_usage_by_source("embedding", inputs or 0, outputs or 0)
