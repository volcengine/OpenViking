# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Bounded, content-free request facts for a trusted front proxy."""

import base64
import hmac
import logging
import os
import time

import aiohttp
import orjson
from aiohttp.payload import BytesPayload

HEADER = "X-OpenViking-Request-Metrics"
logger = logging.getLogger(__name__)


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
        if (elapsed := getattr(record, "main_send_ms", None)) is not None:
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


def summary_started(record):
    if record.host_metrics:
        record.summary_attempted = True
        try:
            return time.monotonic()
        except Exception:
            record.summary_seconds = None
    return None


def summary_finished(record, started):
    if started is not None and record.summary_seconds is not None:
        try:
            record.summary_seconds += time.monotonic() - started
        except Exception:
            record.summary_seconds = None


def _confirm_send(record):
    """Accept one completed transport write or a response from the main hop."""
    try:
        if record is None or not record.host_metrics or record.main_forwarded is True:
            return
        record.main_forwarded = True
        if stamp := getattr(record, "pending_send", None):
            record.main_send_us, record.main_send_ms, summary_ms = stamp
            if summary_ms is not None:
                record.metrics["pre_forward_summary_ms"] = summary_ms
    except Exception:
        logger.warning("Gateway send measurement unavailable")


class _ObservedBody(BytesPayload):
    """Preserve aiohttp's byte payload framing and confirm only after a successful write."""

    def __init__(self, data, record):
        super().__init__(data)
        self.record = record

    async def write(self, writer):
        await super().write(writer)
        _confirm_send(self.record)

    async def write_with_length(self, writer, content_length):
        await super().write_with_length(writer, content_length)
        _confirm_send(self.record)


def main_body(data, record):
    if data and record.host_metrics:
        try:
            return _ObservedBody(data, record)
        except Exception:
            logger.warning("Gateway body measurement unavailable")
    return data


def forwarding_trace():
    """The aiohttp headers hook runs before serialization, so its timestamp is provisional."""
    trace = aiohttp.TraceConfig()

    async def sending(session, ctx, params):
        record = ctx.trace_request_ctx
        if record is None or not record.host_metrics or record.main_forwarded is True:
            return
        # A failover following an ambiguous write can confirm forwarding, but
        # cannot establish *which* attempt wrote the first byte.
        first = record.main_forwarded is False
        record.main_forwarded = None
        record.pending_send = None
        if first:
            try:
                record.pending_send = (
                    time.time_ns() // 1000,
                    round((time.monotonic() - record.started) * 1000, 2),
                    round(record.summary_seconds * 1000, 2)
                    if record.summary_seconds is not None
                    else None,
                )
            except Exception:
                logger.warning("Gateway send timestamp unavailable")

    async def answered(session, ctx, params):
        # Also covers bodyless requests and early responses such as HTTP 413.
        _confirm_send(ctx.trace_request_ctx)

    trace.on_request_headers_sent.append(sending)
    trace.on_request_end.append(answered)
    return trace
