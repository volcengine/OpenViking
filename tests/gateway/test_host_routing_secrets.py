"""Host-supplied provider credentials stay on the request to their own upstream."""

import json
import logging
from uuid import uuid4

import pytest
from aiohttp import web
from aiohttp.test_utils import TestServer
from conftest import redis_settings


@pytest.fixture(params=["sqlite", "redis", "redis-cluster"])
def gateway_config(request):
    config = {"request_log_sink": "stdout", "default_upstreams": {}}
    if request.param != "sqlite":
        config["storage"] = {
            "kernel": "redis",
            "management": "redis",
            "redis": redis_settings(request.param),
            "key_prefix": f"ovgw:test:{uuid4().hex}:",
        }
    return config


@pytest.fixture
async def redis_backend(host_gateway):
    app = host_gateway[0]
    if app.state.config.storage.kernel == "sqlite":
        yield None
        return
    backend = app.state.store.backend
    try:
        yield backend
    finally:
        await backend.delete_matching(backend.prefix + "*")


async def redis_contents(backend):
    # DUMP can compress a value. Read the logical bytes, including field names and indexes.
    client = backend.client
    parts = []
    async for key in backend.scan(backend.prefix + "*"):
        parts.append(key)
        kind = await client.type(key)
        if kind == b"string":
            parts.append(await client.get(key))
        elif kind == b"hash":
            for field, value in (await client.hgetall(key)).items():
                parts.extend((field, value))
        elif kind == b"set":
            parts.extend(await client.smembers(key))
        elif kind == b"zset":
            for member, score in await client.zrange(key, 0, -1, withscores=True):
                parts.extend((member, str(score).encode()))
        elif kind == b"list":
            parts.extend(await client.lrange(key, 0, -1))
        else:
            pytest.fail(f"Unhandled Redis type {kind!r}")
    return b"\0".join(parts)


async def test_host_credentials_only_reach_their_provider(
    host_gateway, redis_backend, tmp_path, caplog, capsys
):
    app, client, _, _, captured, _ = host_gateway
    caplog.set_level(logging.DEBUG)
    first_key, second_key = uuid4().hex, uuid4().hex
    first_id, second_id = "primary-" + uuid4().hex, "secondary-" + uuid4().hex
    responses_id = second_id + ".responses"
    first_calls = []

    async def unavailable(request):
        first_calls.append((request.path, await request.read(), dict(request.headers)))
        return web.json_response({"error": {"message": "try later"}}, status=503)

    primary = web.Application()
    primary.router.add_post("/v1/chat/completions", unavailable)
    async with TestServer(primary) as first:
        a = {
            "id": first_id,
            "protocol": "chat",
            "base_url": str(first.make_url("/v1")),
            "api_key": first_key,
            "priority": 1,
            "failover": True,
        }
        b = {
            "id": second_id,
            "protocol": "chat",
            "base_url": app.state.openviking_url + "/v1",
            "api_key": second_key,
        }

        async def send(candidates, *, path="/v1/chat/completions", **body):
            headers = {
                "Authorization": "Bearer user-key",
                "X-OpenViking-Upstreams": json.dumps(candidates),
                "X-OpenViking-Session": uuid4().hex,
            }
            return await client.post(path, headers=headers, json={"model": "model", **body})

        chat = {"messages": [{"role": "user", "content": "hello"}]}
        success = await send(
            [{**b, "id": responses_id, "protocol": "responses"}],
            path="/v1/responses",
            input="hello",
        )
        fallback = await send([a, b], **chat)
        error = await send([{**a, "failover": False}, b], **chat)
        stream = await send([b], stream=True, **chat)
        invalid = await send([{**b, "api_key": second_key + " "}], **chat)

    responses = [success, fallback, error, stream, invalid]
    assert [response.status_code for response in responses] == [200, 200, 503, 200, 400]
    assert success.json()["id"] == "resp-1"
    assert fallback.headers["x-openviking-upstream-id"] == second_id
    assert error.headers["x-openviking-upstream-id"] == first_id
    assert b"[DONE]" in stream.content
    assert invalid.json()["reason"] == "host_upstreams_invalid"

    assert [path for path, _, _ in first_calls] == ["/v1/chat/completions"] * 2
    assert [path for path, _, _ in captured] == [
        "/v1/responses",
        "/v1/chat/completions",
        "/v1/chat/completions",
    ]
    for calls, own_key in ((first_calls, first_key), (captured, second_key)):
        for _, body, headers in calls:
            assert headers["Authorization"] == "Bearer " + own_key
            assert not any(name.lower().startswith("x-openviking-") for name in headers)
            other_headers = {
                name: value for name, value in headers.items() if name != "Authorization"
            }
            for key in (first_key, second_key):
                assert key.encode() not in body and key not in repr(other_headers)

    output = capsys.readouterr()
    records = [json.loads(line) for line in output.out.splitlines()]
    assert [r["status"] for r in records if r.get("event") == "request"] == [
        200,
        200,
        503,
        200,
        400,
    ]
    for response in responses:
        assert response.headers["x-openviking-request-id"] in output.out

    files = b"\0".join(path.read_bytes() for path in tmp_path.rglob("*") if path.is_file())
    if redis_backend is None:
        stored = files
    else:
        stored = await redis_contents(redis_backend)
    # Positive control: a real routing decision is readable in plaintext in this backend.
    for upstream_id in (first_id, responses_id):
        assert upstream_id.encode() in stored
    log_fields = repr([vars(record) for record in caplog.records])
    for key in (first_key, second_key):
        assert key.encode() not in files and key.encode() not in stored
        assert key not in output.out + output.err + caplog.text + log_fields
        for response in responses:
            assert key.encode() not in response.content and key not in repr(response.headers.raw)
