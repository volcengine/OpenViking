# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""The opt-in ``openviking_diagnostics`` object: allowlisted facts of the request record."""

KEY = "openviking_diagnostics"
CALL_FIELDS = (
    "kind",
    "upstream_id",
    "model",
    "status",
    "duration_ms",
    "usage",
    "stop_reason",
    "provider_status",
    "incomplete_reason",
    "error",
    "response_id",
)
TOOL_FIELDS = ("round", "name", "outcome", "reason", "duration_ms", "result_bytes")
FAILOVER_FIELDS = ("kind", "upstream_id", "status", "reason")


def recorded(**values):
    """``values`` without the ones the record lacks; a missing number never becomes 0."""
    return {key: value for key, value in values.items() if value not in (None, {})}


def entries(metrics, name, fields):
    return [recorded(**{f: entry.get(f) for f in fields}) for entry in metrics.get(name, ())]


def payload(metrics):
    """A new object for the client; never store it back into ``metrics``, which is logged."""
    get = metrics.get
    skipped = get("context_skip_reason")
    context = {}
    # Neither is set when the request failed before preparation.
    if skipped or get("session"):
        context = recorded(
            applied=not skipped,
            reason=skipped,
            recall_count=None if skipped else get("recall_count"),
            recall_reason=get("recall_reason"),
            compaction_tokens=get("compaction_tokens"),
            compaction_failed=get("compaction_failed"),
        )
    return {
        "request_id": metrics["request_id"],
        **recorded(context=context),
        "timings_ms": recorded(
            auth=get("auth_ms"),
            read=get("read_ms"),
            route=get("route_ms"),
            prepare=recorded(
                total=get("prepare_ms"), recall=get("recall_ms"), compaction=get("compaction_ms")
            ),
            # Sealing also runs on tool continuations, so it is not part of ``prepare``.
            seal=get("seal_ms"),
            upstream_ttfb=get("upstream_ttfb_ms"),
        ),
        "upstream_calls": entries(metrics, "upstream_calls", CALL_FIELDS),
        "tools": entries(metrics, "tools", TOOL_FIELDS),
        **({"failover": entries(metrics, "failover", FAILOVER_FIELDS)} if get("failover") else {}),
        "degradations": list(get("degradations", ())),
    }
