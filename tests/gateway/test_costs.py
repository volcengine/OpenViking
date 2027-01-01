"""Estimates preserve billing evidence, coverage gaps, and currency boundaries."""

import pytest

from openviking_gateway.costs import cost_summary, row_cost


def price_index(upstreams):
    return {upstream["id"]: upstream for upstream in upstreams}


def upstream(identifier="a", **changes):
    return {
        "id": identifier,
        "protocol": "chat",
        "api_key": "managed-key",
        "prices": {"model": {"input": 2, "output": 8, "cache_read": 0.5, "cache_write": 3}},
        "currency": "USD",
        **changes,
    }


def call(**changes):
    return {
        "kind": "model",
        "auth_mode": "api_key",
        "upstream_id": "a",
        "model": "model",
        "status": 200,
        "usage": {
            "prompt_tokens": 1000,
            "completion_tokens": 100,
            "prompt_tokens_details": {"cached_tokens": 200, "cache_write_tokens": 100},
        },
        **changes,
    }


def row(*calls, **changes):
    return {
        "time": 1000,
        "model": "model",
        "upstream_id": "a",
        "kind": "user",
        "status": 200,
        "endpoint": "chat",
        "upstream_calls": list(calls) or [call()],
        **changes,
    }


def test_anthropic_and_openai_cache_accounting_agree():
    expected = {
        "totals": [{"currency": "USD", "amount": 0.0026}],
        "partial": False,
        "includes_summary": False,
    }
    assert row_cost(row(), price_index([upstream()])) == expected
    anthropic = call(
        usage={
            "input_tokens": 700,
            "output_tokens": 100,
            "cache_read_input_tokens": 200,
            "cache_creation_input_tokens": 100,
        }
    )
    assert row_cost(row(anthropic), price_index([upstream(protocol="anthropic")])) == expected
    # An Anthropic-compatible relay that reports only OpenAI counters includes cache.
    assert row_cost(row(), price_index([upstream(protocol="anthropic")])) == expected
    # A relay may zero-fill input_tokens next to an OpenAI total that holds the cache.
    relay = call(usage={**call()["usage"], "input_tokens": 0})
    assert row_cost(row(relay), price_index([upstream(protocol="anthropic")])) == expected
    # A full cache hit reports input_tokens 0 natively and still counts the cache once.
    hit = call(usage={"input_tokens": 0, "output_tokens": 100, "cache_read_input_tokens": 1000})
    assert row_cost(row(hit), price_index([upstream(protocol="anthropic")]))["totals"] == [
        {"currency": "USD", "amount": 0.0013}
    ]


def test_all_calls_are_counted_once_and_keep_their_own_upstream_currency():
    index = price_index([upstream(), upstream("b", currency="CNY")])
    value = row(
        call(),
        call(kind="tool_continuation"),
        call(kind="summary", upstream_id="b"),
        input_tokens=900_000,
        hidden_upstream_input_tokens=900_000,
    )
    cost = row_cost(value, index)
    assert cost == {
        "totals": [{"currency": "CNY", "amount": 0.0026}, {"currency": "USD", "amount": 0.0052}],
        "partial": False,
        "includes_summary": True,
    }


def test_price_lookup_prefers_response_model_then_alias_then_request():
    prices = {"model": {"input": 2, "output": 8}, "alias": {"input": 0, "output": 0}}
    value = row(call(model="snapshot"), model="alias")
    upstreams = [upstream(aliases={"alias": "model"}, prices=prices)]
    assert row_cost(value, price_index(upstreams))["totals"][0]["amount"] == 0.0028
    prices["snapshot"] = {"input": 1, "output": 1}
    assert row_cost(value, price_index(upstreams))["totals"][0]["amount"] == 0.0011


@pytest.mark.parametrize("auth", ["coding_plan", "unknown"])
def test_non_api_key_calls_are_not_priced(auth):
    assert row_cost(row(call(auth_mode=auth)), price_index([upstream()])) is None


def test_missing_usage_or_price_is_partial_and_not_zero():
    index = price_index([upstream()])
    assert row_cost(row(call(usage={})), index) is None
    zero = row(call(usage={"prompt_tokens": 0, "completion_tokens": 0}))
    assert row_cost(zero, index)["totals"][0]["amount"] == 0
    assert row_cost(row(call(), call(model="unpriced", upstream_id="deleted")), index)["partial"]
    assert row_cost(row(call(), call(usage={})), index)["partial"]


def test_failed_calls_count_only_reported_usage():
    index = price_index([upstream()])
    assert not row_cost(row(call(status=429, usage={}), call()), index)["partial"]
    assert row_cost(row(call(status=500)), index)["totals"][0]["amount"] == 0.0026
    assert row_cost(row(call(complete=False)), index)["totals"][0]["amount"] == 0.0026


def test_rows_without_call_evidence_have_no_estimate_and_calls_fall_back_to_row_upstream():
    index = price_index([upstream()])
    old = {"model": "model", "upstream_id": "a", "input_tokens": 1000, "output_tokens": 100}
    assert row_cost(old, index) is None
    assert row_cost(row(call(upstream_id=None)), index)["totals"][0]["amount"] == 0.0026
    assert row_cost(row(call(upstream_id=None), upstream_id="deleted"), index) is None


def test_today_filters_old_rows_and_coverage_uses_final_main_attempt():
    index = price_index([upstream(), upstream("b", currency="CNY")])
    rows = [
        row(time=899),
        row(time=900),
        row(call(kind="summary"), call(usage={}), time=950),
        row(call(status=429, usage={}), call(upstream_id="b"), time=1000),
    ]
    result = cost_summary(rows, index, today_start=900)
    assert result == {
        "scope": "today",
        "since": 900,
        "request_count": 3,
        "totals": [{"currency": "CNY", "amount": 0.0026}, {"currency": "USD", "amount": 0.0052}],
        "models": [
            {"currency": "CNY", "model": "model", "amount": 0.0026},
            {"currency": "USD", "model": "model", "amount": 0.0052},
        ],
        "usage_reported": 2,
        "usage_eligible": 3,
    }
    recent = cost_summary(rows[1:], index, today_start=800)
    assert recent["scope"] == "recent" and recent["since"] == 900
    assert cost_summary(rows, index)["scope"] == "recent"


def test_coverage_excludes_failed_non_model_subscription_and_legacy_missing_endpoint():
    index = price_index([upstream()])
    result = cost_summary(
        [
            row(status=500),
            row(endpoint="responses_item"),
            row(endpoint=None),
            row(call(auth_mode="unknown")),
            row(call(auth_mode="coding_plan")),
            row(),
        ],
        index,
    )
    assert result["usage_reported"] == result["usage_eligible"] == 1
    assert cost_summary([], index) is None
    assert cost_summary([row()], price_index([upstream(prices={})])) is None
