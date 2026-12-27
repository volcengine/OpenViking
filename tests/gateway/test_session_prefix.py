"""X-OpenViking-Session-Prefix: what the OpenViking sessions a conversation is saved to start with."""

import re

import pytest

PREFIX = "X-OpenViking-Session-Prefix"


async def turn(client, key, messages, prefix=None):
    headers = {"Authorization": "Bearer " + key, "X-OpenViking-Session": "s1"}
    if prefix is not None:
        headers[PREFIX] = prefix
    response = await client.post(
        "/v1/chat/completions", headers=headers, json={"model": "model", "messages": messages}
    )
    assert response.status_code == 200, response.text
    return [*messages, {"role": "assistant", "content": "hello"}]


def created(app):
    return [body["session_id"] for body in app.state.test_backend.get("sessions", [])]


@pytest.mark.parametrize("prefix", [None, "vikingbot"])
async def test_prefix_names_every_session_of_the_conversation(running_gateway, prefix):
    app, client, admin, key, seen, _ = running_gateway
    messages = await turn(client, key["key"], [{"role": "user", "content": "First"}], prefix)
    [first] = created(app)
    assert re.fullmatch((prefix or "gateway") + "-[0-9a-f]{32}", first)
    # The model upstream never sees the header.
    assert seen and all(PREFIX.lower() not in {k.lower() for k in h} for _, _, h in seen)
    # A later request's prefix does not rename the conversation's sessions, a reset neither.
    messages = await turn(client, key["key"], [*messages, {"role": "user", "content": "Next"}], "x")
    assert created(app) == [first]
    path = "/admin/keys/" + key["id"] + "/capture/reset"
    reset = await client.post(path, headers=admin, json={"session": "s1", "protocol": "chat"})
    assert reset.status_code == 200, reset.text
    await turn(client, key["key"], [*messages, {"role": "user", "content": "Last"}])
    [_, second] = created(app)
    assert second != first and second.startswith((prefix or "gateway") + "-")


@pytest.mark.parametrize("value", ["-lead", "bad/prefix", "two words", "x" * 33, "a.b"])
async def test_invalid_prefix_is_rejected_before_any_call(running_gateway, value):
    app, client, _, key, seen, writes = running_gateway
    response = await client.post(
        "/v1/chat/completions",
        headers={"Authorization": "Bearer " + key["key"], PREFIX: value},
        json={"model": "model", "messages": [{"role": "user", "content": "Hello"}]},
    )
    assert response.status_code == 400
    assert response.json()["reason"] == "session_prefix_invalid"
    assert not seen and not writes and not created(app)
