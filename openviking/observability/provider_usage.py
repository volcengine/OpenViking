# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Extract scalar provider facts at the existing token accounting boundary."""


def _field(obj, key):
    try:
        return obj.get(key) if isinstance(obj, dict) else getattr(obj, key, None)
    except Exception:
        return None


def _measure(client, response):
    # Never retain the SDK response, URL, or credential in the event context.
    usage = _field(response, "usage")
    media = _field(usage, "input_tokens") is not None
    details = _field(usage, "input_tokens_details" if media else "prompt_tokens_details")
    facts = {
        "model": _field(response, "model"),
        "input": _field(usage, "input_tokens" if media else "prompt_tokens"),
        "cached": _field(details, "cached_tokens"),
    }
    if _field(client, "provider") == "volcengine":
        base = _field(client, "api_base")
        if type(base) is str:
            path = base.split("?", 1)[0].rstrip("/")
            for suffix, channel in (
                ("/api/plan/v3", "agent_plan"),
                ("/api/coding/v3", "coding_plan"),
                ("/api/v3", "endpoint"),
            ):
                if path.endswith(suffix):
                    facts["channel"] = channel
                    break
    # A missing echo may use the literal, versioned model sent to Ark.
    # Never replace a returned alias or infer it from today's dashboard config.
    if facts["model"] is None and _field(client, "provider") == "volcengine":
        facts["model"] = _field(client, "model_name") or _field(client, "model")
    model = facts["model"]
    if type(model) is not str or len(model) > 256:
        facts.pop("model")
    if type(facts["input"]) is not int:
        facts["input"] = None
    if type(facts["cached"]) is not int:
        facts["cached"] = None
    return facts


def provider_facts(client, response):
    if response is None:
        return None
    try:
        return _measure(client, response)
    except Exception:
        return None


def missing_usage(client, response, *, duration_seconds, embedding=False):
    """Report an unmeasured response without incrementing any legacy counter."""
    try:
        from openviking.observability.events import try_publish_event

        model = _field(client, "model_name" if embedding else "model")
        if not model and not embedding:
            model = _field(client, "_default_usage_model")
        try_publish_event(
            "embedding.usage_missing" if embedding else "vlm.usage_missing",
            {
                "provider": _field(client, "provider"),
                "account_id": _field(client, "_account_id"),
                "cost_bearer": _field(client, "cost_bearer"),
                "model_name": model if isinstance(model, str) else None,
                "duration_seconds": duration_seconds,
                "provider_usage": provider_facts(client, response),
            },
        )
    except Exception:
        pass
