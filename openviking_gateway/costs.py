# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Read-time estimates from per-call evidence and the account's current prices."""

from collections import defaultdict

from .protocols import usage_of

KINDS = {"model", "tool_continuation", "summary"}


def has_prices(index):
    return any(upstream.get("prices") for upstream in index.values())


def call_cost(call, upstream, row_model):
    """Price reported counters only; missing usage is different from reported zero."""
    usage = call.get("usage") or {}
    if not usage:
        return None
    prices = upstream.get("prices", {})
    names = (call.get("model"), upstream.get("aliases", {}).get(row_model), row_model)
    model = next((name for name in names if name in prices), None)
    if model is None:
        return None
    price = prices[model]
    # Some Anthropic-compatible relays report an OpenAI total instead of input_tokens,
    # some next to a zero input_tokens; a zero total is checked against the cache instead.
    tokens = usage_of(
        {"usage": usage},
        excludes_cache=upstream.get("protocol") == "anthropic" and bool(usage.get("input_tokens")),
    )
    uncached = tokens["input_tokens"] - tokens["cached_tokens"] - tokens["cache_write_tokens"]
    # Interactions bills tool-use prompts at the input rate and counts them apart.
    uncached += usage.get("total_tool_use_tokens", 0)
    read = price.get("cache_read")
    write = price.get("cache_write")
    amount = (
        uncached * price["input"]
        + tokens["cached_tokens"] * (price["input"] if read is None else read)
        + tokens["cache_write_tokens"] * (price["input"] if write is None else write)
        + tokens["output_tokens"] * price["output"]
    ) / 1_000_000
    return {"model": model, "currency": upstream.get("currency", ""), "amount": amount}


def priced_calls(row, index):
    """Keep each billable call, including unknown prices, for completeness and grouping."""
    for call in row.get("upstream_calls", []):
        if call.get("kind") not in KINDS or call.get("auth_mode") != "api_key":
            continue
        upstream = index.get(call.get("upstream_id") or row.get("upstream_id"), {})
        # Failed attempts without usage contribute no known charge. A successful call
        # without usage leaves a gap, including Chat streams without include_usage.
        if not call.get("usage") and (call.get("error") or (call.get("status") or 0) >= 400):
            continue
        yield call, call_cost(call, upstream, row.get("model"))


def amounts(totals):
    return [{"currency": currency, "amount": amount} for currency, amount in sorted(totals.items())]


def row_cost(row, index):
    totals = defaultdict(float)
    partial, includes_summary = False, False
    for call, cost in priced_calls(row, index):
        if cost is None:
            partial = True
            continue
        includes_summary |= call["kind"] == "summary"
        totals[cost["currency"]] += cost["amount"]
    return (
        {"totals": amounts(totals), "partial": partial, "includes_summary": includes_summary}
        if totals
        else None
    )


def cost_summary(rows, index, today_start=None):
    if not has_prices(index) or not rows:
        return None
    oldest = min(row["time"] for row in rows)
    today = today_start is not None and oldest <= today_start
    selected = [row for row in rows if not today or row["time"] >= today_start]
    selected = [row for row in selected if row.get("kind") != "capture"]
    totals, models = defaultdict(float), defaultdict(float)
    reported, eligible = 0, 0
    for row in selected:
        for _, cost in priced_calls(row, index):
            if cost is not None:
                totals[cost["currency"]] += cost["amount"]
                models[cost["currency"], cost["model"]] += cost["amount"]
        # Use the final model attempt after failover. Summary usage cannot cover a
        # successful main stream that never reported its own usage.
        main = next(
            (
                call
                for call in reversed(row.get("upstream_calls", []))
                if call.get("kind") == "model"
            ),
            {},
        )
        if (
            200 <= (row.get("status") or 0) < 300
            and row.get("endpoint") in {"messages", "chat", "responses", "interactions"}
            and main.get("auth_mode") == "api_key"
        ):
            eligible += 1
            reported += bool(main.get("usage"))
    return {
        "scope": "today" if today else "recent",
        "since": today_start if today else oldest,
        "request_count": len(selected),
        "totals": amounts(totals),
        "models": [
            {"currency": currency, "model": model, "amount": amount}
            for (currency, model), amount in sorted(models.items())
        ],
        "usage_reported": reported,
        "usage_eligible": eligible,
    }
