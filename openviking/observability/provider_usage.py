# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Extract scalar provider facts at the existing token accounting boundary."""


def understanding_total_tokens(response: dict) -> int | None:
    usage = response.get("usage")
    if not isinstance(usage, dict) or usage.get("status") != "complete":
        return None
    total = usage.get("total_tokens")
    return total if type(total) is int and total >= 0 else None


def _field(obj, key, default=None):
    try:
        return obj.get(key, default) if isinstance(obj, dict) else getattr(obj, key, default)
    except Exception:
        return default


def _ark_channel(client):
    if _field(client, "provider") != "volcengine":
        return None
    # An explicit None or "" selects the Ark SDK default. An unreadable field does not.
    base = _field(client, "api_base", default=...)
    if base is None or (type(base) is str and not base):
        return "endpoint"
    if type(base) is str:
        path = base.split("?", 1)[0].rstrip("/")
        for suffix, channel in (
            ("/api/plan/v3", "agent_plan"),
            ("/api/coding/v3", "coding_plan"),
            ("/api/v3", "endpoint"),
        ):
            if path.endswith(suffix):
                return channel
    return None


def failure_facts(client):
    # An explicit missing input prevents the legacy embedding zero from becoming usage.
    channel = _ark_channel(client)
    return {"channel": channel, "input": None} if channel else None


def _usable_model(value):
    return type(value) is str and len(value) <= 256 and bool(value.strip())


def _measure(client, response, *, requested_model):
    # Never retain the SDK response, URL, or credential in the event context.
    response_model = _field(response, "model")
    facts = {}
    # Task attribution uses the response as sent, including an alias, and
    # falls back to the request across providers. Keep provenance separate.
    if _usable_model(response_model):
        facts["response_model"] = response_model
    if _usable_model(requested_model):
        facts["requested_model"] = requested_model
    if model := facts.get("response_model") or facts.get("requested_model"):
        facts["usage_model"] = model
    if response is None:
        return facts

    usage = _field(response, "usage")
    media = _field(usage, "input_tokens") is not None
    details = _field(usage, "input_tokens_details" if media else "prompt_tokens_details")
    facts.update(
        {
            "input": _field(usage, "input_tokens" if media else "prompt_tokens"),
            "cached": _field(details, "cached_tokens"),
        }
    )
    if channel := _ark_channel(client):
        facts["channel"] = channel
    # A missing echo may use the literal, versioned model sent to Ark.
    # Never replace a returned alias or infer it from today's dashboard config.
    dashboard_model = response_model
    if dashboard_model is None and _field(client, "provider") == "volcengine":
        dashboard_model = _field(client, "model_name") or _field(client, "model")
    if type(dashboard_model) is str and len(dashboard_model) <= 256:
        facts["model"] = dashboard_model
    if type(facts["input"]) is not int:
        facts["input"] = None
    if type(facts["cached"]) is not int:
        facts["cached"] = None
    return facts


def provider_facts(client, response, *, requested_model=None):
    try:
        return _measure(client, response, requested_model=requested_model) or None
    except Exception:
        return None


def missing_usage(client, response, *, duration_seconds, embedding=False):
    """Report an unmeasured response without incrementing any legacy counter."""
    try:
        from openviking.observability.events import try_publish_event

        model = _field(client, "model_name" if embedding else "model")
        if not model and not embedding:
            model = _field(client, "_default_usage_model")
        facts = provider_facts(client, response, requested_model=model)
        try_publish_event(
            "embedding.usage_missing" if embedding else "vlm.usage_missing",
            {
                "provider": _field(client, "provider"),
                "account_id": _field(client, "_account_id"),
                "cost_bearer": _field(client, "cost_bearer"),
                "model_name": model if isinstance(model, str) else None,
                "duration_seconds": duration_seconds,
                "provider_usage": facts,
            },
        )
    except Exception:
        pass
