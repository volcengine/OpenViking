# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Only client-specific credential, response and failure contracts."""

import base64
import hashlib
import json
from types import SimpleNamespace

import httpx
import pytest

from openviking.server.account_stores.http import HTTPAccountStore
from openviking.server.api_keys import APIKeyManager
from openviking.server.identity import Role
from openviking.storage.internal_http import InternalServiceError
from openviking_cli.exceptions import FailedPreconditionError

PARAMS = {
    "base_url": "https://account.internal",
    "token": "service-token",
    "credential_encryption_key": base64.b64encode(bytes(range(32))).decode(),
}


@pytest.fixture
async def runtime():
    peer = SimpleNamespace(calls=[], result=None, response=None)

    def handle(request):
        assert request.headers["authorization"] == "Bearer service-token"
        assert "x-api-key" not in request.headers
        peer.calls.append(request)
        return (
            peer.response
            if peer.response is not None
            else httpx.Response(200, json={"result": peer.result})
        )

    store = HTTPAccountStore(
        PARAMS, bootstrap_default_account=False, transport=httpx.MockTransport(handle)
    )
    manager = APIKeyManager("root-key", store)
    await manager.load()
    try:
        yield manager, store, peer
    finally:
        await manager.close()


async def test_account_credentials_stay_opaque_and_bind_the_authenticated_owner(runtime):
    manager, store, peer = runtime
    key = await manager.create_account("acme", "alice")
    credential = json.loads(peer.calls[-1].content)["credential"]
    assert credential["material"].startswith("aesgcm:v1:")
    assert credential["lookup_digest"] == hashlib.sha256(key.encode()).hexdigest()
    peer.result = {
        "account_id": "acme",
        "user_id": "alice",
        "role": "admin",
        "group_ids": ["engineering"],
        "credential": credential,
    }
    before = len(peer.calls)
    identity = await manager.resolve_identity(key)
    assert (identity.account_id, identity.user_id, identity.role, identity.group_ids) == (
        "acme",
        "alice",
        Role.ADMIN,
        ("engineering",),
    )
    assert len(peer.calls) == before + 1
    peer.result = {"user_id": "alice", "role": "admin", "credential": credential}
    assert (await store.get_user("acme", "alice"))["api_key"] == key
    assert all(
        key not in request.content.decode()
        and PARAMS["credential_encryption_key"] not in request.content.decode()
        for request in peer.calls
    )
    peer.result = {
        "account_id": "acme",
        "user_id": "bob",
        "role": "admin",
        "group_ids": [],
        "credential": credential,
    }
    with pytest.raises(InternalServiceError):
        await manager.resolve_identity(key)


@pytest.mark.parametrize(
    "operation,args,result",
    [
        ("get_frozen_files", ("acme", "alice"), ["viking://user/bob/a.md"]),
        (
            "export_account_state",
            ("acme",),
            {"account_id": "other", "status": "active", "users": {}, "groups": {}},
        ),
        (
            "get_trusted_auth_snapshot",
            ("acme", "alice"),
            {
                "account_id": "acme",
                "user_id": "alice",
                "user": {"user_id": "bob", "role": "admin"},
                "group_ids": [],
                "deletion": None,
            },
        ),
    ],
)
async def test_account_responses_reject_another_owner(runtime, operation, args, result):
    _, store, peer = runtime
    peer.result = result
    with pytest.raises(InternalServiceError) as caught:
        await getattr(store, operation)(*args)
    assert caught.value.code == "invalid_response"


@pytest.mark.parametrize(
    "status,code,exception",
    [
        (412, "failed_precondition", FailedPreconditionError),
        (401, "invalid_service_token", InternalServiceError),
        (500, "unavailable", InternalServiceError),
        (200, "invalid_response", InternalServiceError),
    ],
)
async def test_account_failures_preserve_control_flow_without_retry_or_secrets(
    runtime, status, code, exception
):
    _, store, peer = runtime
    error = {"code": code, "message": "service-token", "details": {"task_id": "delete"}}
    peer.response = httpx.Response(
        status, json={"result": True} if status == 200 else {"error": error}
    )
    with pytest.raises(exception) as caught:
        await store.delete_account("acme")
    assert len(peer.calls) == 1 and "service-token" not in str(caught.value)
    if isinstance(caught.value, InternalServiceError):
        assert (caught.value.code, caught.value.outcome_unknown) == (code, status in {200, 500})
    else:
        assert caught.value.details == {"task_id": "delete"}
