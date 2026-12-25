# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Allowlisted facts for the trusted host, derived from the existing request record."""

import base64
import hmac
import logging
import os
import re
import time
from dataclasses import dataclass

import aiohttp
import orjson

logger = logging.getLogger(__name__)
HEADER = "X-OpenViking-Request-Metrics"


@dataclass(slots=True)
class Observation:
    """Per-attempt measurement state. The HTTP client never holds the request record."""

    account: str | None
    attempt: str | None
    main_forwarded: bool | None = False
    main_send_us: int | None = None


def from_headers(headers):
    try:
        if headers.get(HEADER.lower()) == "1":
            account = headers.get("x-openviking-metric-account", "")
            attempt = headers.get("x-openviking-metric-attempt", "")
            return Observation(
                account if re.fullmatch(r"[A-Za-z0-9._:-]{1,128}", account) else None,
                attempt if re.fullmatch(r"[0-9a-f]{32}\.[0-9a-f]{32}", attempt) else None,
            )
    except Exception:
        logger.warning("Gateway observation headers unavailable")
    return None


def forwarding_trace():
    """A pre-write timestamp alone is never evidence that a request was sent."""
    trace = aiohttp.TraceConfig()

    async def sending(session, ctx, params):
        record = ctx.trace_request_ctx
        if isinstance(record, Observation) and record.main_forwarded is False:
            record.main_forwarded = None
            try:
                ctx.first_send_us = time.time_ns() // 1000
            except Exception:
                logger.warning("Gateway send timestamp unavailable")

    async def sending_body(session, ctx, params):
        if hasattr(ctx, "first_send_us") and params.chunk:
            ctx.body_started = True

    async def disconnected(session, ctx, params):
        # A fresh trace context belongs to each upstream. Keep the first timestamp
        # across a peer disconnect after body dispatch, never a local write failure.
        if isinstance(params.exception, aiohttp.ServerDisconnectedError) and getattr(
            ctx, "body_started", False
        ):
            ctx.trace_request_ctx.main_send_us = ctx.first_send_us

    async def answered(session, ctx, params):
        record = ctx.trace_request_ctx
        if isinstance(record, Observation):
            if hasattr(ctx, "first_send_us"):
                record.main_send_us = ctx.first_send_us
            record.main_forwarded = True

    trace.on_request_headers_sent.append(sending)
    trace.on_request_chunk_sent.append(sending_body)
    trace.on_request_exception.append(disconnected)
    trace.on_request_end.append(answered)
    return trace


def facts(record, state):
    m = record.metrics
    calls = m.get("upstream_calls", ())
    first = next((i for i, c in enumerate(calls) if c.get("kind") != "summary"), len(calls))
    out = {"forwarded": state.main_forwarded, "summary_attempted": first > 0}
    if state.attempt:
        out["metric_attempt"] = state.attempt
    for name in ("kind", "protocol"):
        if m.get(name):
            out[name] = m[name]
    if state.main_forwarded:
        if state.main_send_us:
            out["main_send_us"] = state.main_send_us
        status = m.get("upstream_status")
        if type(status) is int and status == m.get("status"):
            out["upstream_status"] = status
    if "recall_reason" in m or (m.get("session") and m.get("kind") == "user"):
        reason, count = m.get("recall_reason"), m.get("recall_count", 0)
        outcome = "empty"
        if count > 0:
            outcome = "hit"
        elif reason == "recall_timeout":
            outcome = "timeout"
        elif "recall_failed" in m.get("degradations", ()):
            outcome = "error"
        elif reason in (None, "disabled", "budget"):
            outcome = "skipped"
        out.update(recall_count=count, recall_outcome=outcome)
    if m.get("session") and m.get("session_source") in ("header", "reply_match", "new"):
        out["session_source"] = m["session_source"]
    key = os.getenv("OPENVIKING_GATEWAY_SESSION_HMAC_KEY", "").encode()
    if len(key) >= 32 and m.get("session") and record.account and record.user_id:
        scope = [
            m.get("resource_id"),
            record.account,
            m.get("openviking_account"),
            record.user_id,
            m.get("protocol"),
            m["session"],
        ]
        out["session_key"] = hmac.digest(key, orjson.dumps(scope), "sha256").hex()
    return out


def observe(record, headers=None):
    if record.observation is None:
        return
    try:
        data = facts(record, record.observation)
        if headers is not None:
            headers[HEADER] = base64.urlsafe_b64encode(orjson.dumps(data)).decode("ascii")
        elif (
            data.get("metric_attempt")
            and record.observation.account
            and record.metrics.get("resource_id")
            and record.metrics.get("openviking_account")
        ):
            event = dict(
                data,
                schema_version="2.0",
                log_source="ov",
                event_name="context_gateway_observation",
                event_id="gw_" + data["metric_attempt"],
                timestamp=int(record.metrics["received_at"] * 1000),
                account_id=record.observation.account,
                resource_id=record.metrics["resource_id"],
                ov_account_id=record.metrics.get("openviking_account"),
            )
            state = record.app.state
            if report := getattr(state, "report_observation", None):
                report(event)
            elif state.config.request_log_sink in ("file", "stdout"):
                # Standalone collectors must select only this object.
                record.metrics["dashboard_event"] = event
    except Exception:
        logger.warning("Gateway observation unavailable")
