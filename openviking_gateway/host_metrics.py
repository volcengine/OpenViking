# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Bounded, content-free request facts for a trusted front proxy."""

import base64
import hmac
import os
import time

import aiohttp
import orjson

HEADER = "X-OpenViking-Request-Metrics"


def encode(record):
    m = record.metrics
    out = {"forwarded": record.main_forwarded, "summary_attempted": record.summary_attempted}
    if attempt := m.get("metric_attempt"):
        out["metric_attempt"] = attempt
    if record.main_forwarded and hasattr(record, "main_send_us"):
        # The host must verify clock synchronization before using this timestamp.
        out["main_send_us"] = record.main_send_us
    if kind := m.get("kind"):
        out["kind"] = kind
    if protocol := m.get("protocol"):
        out["protocol"] = protocol
    if record.main_forwarded:
        # Preserve the send fact even if an early error prevented a timing update.
        if (elapsed := getattr(record, "main_send_ms", m.get("added_ms"))) is not None:
            out["added_ms"] = elapsed
        if "pre_forward_summary_ms" in m:
            out["summary_ms"] = m["pre_forward_summary_ms"]
        # Only a completed main-hop response can establish provider attribution.
        # A summary, a local refusal and a failed connection carry no provider status.
        status = m.get("upstream_status")
        if type(status) is int and 200 <= status <= 599 and status == m.get("status"):
            out["upstream_status"] = status
    if "recall_reason" in m:
        reason = m["recall_reason"]
        count = m.get("recall_count", 0)
        if count > 0:
            outcome = "hit"
        elif reason == "recall_timeout":
            outcome = "timeout"
        elif "recall_failed" in m.get("degradations", ()):
            outcome = "error"
        elif reason == "disabled":
            outcome = "skipped"
        else:
            outcome = "empty"
        out.update(recall_count=count, recall_outcome=outcome)
    elif m.get("session") and m.get("kind") == "user":
        # Replay or policy skip: preparation finished without a recall.
        out.update(recall_count=0, recall_outcome="skipped")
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
    # Retain the bounded source even when no scoped digest can be issued.
    # The host can report missing session coverage without receiving a raw ID.
    if m.get("session") and m.get("session_source") in ("header", "new", "reply_match"):
        out["session_source"] = m["session_source"]
    return base64.urlsafe_b64encode(orjson.dumps(out)).decode("ascii")


def forwarding_trace():
    """Only an opted-in main upstream call records a send. Connect errors never send headers."""
    trace = aiohttp.TraceConfig()

    async def sent(session, ctx, params):
        record = ctx.trace_request_ctx
        if record is not None and record.host_metrics and not record.main_forwarded:
            record.main_send_us = time.time_ns() // 1000
            record.main_forwarded = True
            record.main_send_ms = round((time.monotonic() - record.started) * 1000, 2)
            record.metrics["pre_forward_summary_ms"] = round(record.summary_seconds * 1000, 2)

    trace.on_request_headers_sent.append(sent)
    return trace
