# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Public account contracts against a peer that only owns opaque credentials."""

import asyncio
import base64
import copy
import hashlib
import json
import sys
from types import SimpleNamespace

import httpx
import pytest
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from pydantic import ValidationError
from starlette.requests import Request

from openviking.server.account_stores.http import HTTPAccountStore
from openviking.server.api_keys import APIKeyManager, generate_api_key
from openviking.server.auth.plugins.api_key import ApiKeyAuthPlugin
from openviking.server.auth.plugins.trusted import TrustedAuthPlugin
from openviking.server.config import AccountStoreConfig, ServerConfig
from openviking.server.identity import Role
from openviking.server.oauth.provider import ACCESS_TOKEN_PREFIX, OpenVikingOAuthProvider
from openviking.server.oauth.storage import OAuthStore
from openviking.server.store_assembly import build_api_key_manager
from openviking.storage.internal_http import InternalServiceError
from openviking_cli.exceptions import (
    AlreadyExistsError,
    ConflictError,
    FailedPreconditionError,
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
    UnauthenticatedError,
)

PARAMS = {
    "base_url": "https://account.internal",
    "token": "account-service-token",
    "credential_encryption_key": base64.b64encode(bytes(range(32))).decode(),
}
PREFIX = "/api/v1/inner/accounts/"
# Fixed output of the pre-existing SQL algorithm, not the shared codec.
LEGACY_API_KEY = "ovk1.acme.alice.legacy-secret"
LEGACY_MATERIAL = (
    "aesgcm:v1:AAECAwQFBgcICQoLKHS9KuuEoXbob_bn2IodQ--z4FWTAnIPXQSX4Gm0c5FfacWHcZM01U_notcW"
)


def digest(key):
    return hashlib.sha256(key.encode()).hexdigest()


class CiphertextPeer:
    """Owns no cipher or key: index, persist and return the client's original blobs."""

    def __init__(self):
        self.calls = []
        self.accounts = {}
        self.users = {}
        self.groups = {}
        self.deletions = {}
        self.override = None

    @staticmethod
    def error(status, code, **details):
        return httpx.Response(
            status,
            json={
                "error": {
                    "code": code,
                    "message": "private-peer-diagnostic",
                    "details": details,
                }
            },
        )

    def active_credential(self, account, user):
        row = self.users.get((account, user))
        if (
            row is None
            or row["credential"] is None
            or (account, None) in self.deletions
            or (account, user) in self.deletions
        ):
            return None
        return row["credential"]

    def __call__(self, request):
        assert request.method == "POST"
        assert request.url.host == "account.internal"
        assert request.headers["authorization"] == "Bearer account-service-token"
        assert "x-api-key" not in request.headers
        body = json.loads(request.content)
        assert "api_key" not in request.content.decode()
        assert PARAMS["credential_encryption_key"] not in request.content.decode()
        assert "service_name" not in body and "params" not in body
        op = request.url.path.removeprefix(PREFIX)
        self.calls.append((op, body))
        if self.override is not None:
            return self.override(op, body)
        account, user = body.get("account_id"), body.get("user_id")
        result = None
        if op == "ensure-default":
            self.accounts.setdefault(
                "default",
                {
                    "account_id": "default",
                    "created_at": "2026-11-30",
                    "user_count": 0,
                    "status": "active",
                },
            )
        elif op == "create":
            self.accounts[account] = {
                "account_id": account,
                "created_at": "2026-11-30",
                "user_count": 1,
                "status": "active",
            }
            self.users[(account, body["admin_user_id"])] = {
                "user_id": body["admin_user_id"],
                "role": "admin",
                "credential": body["credential"],
            }
        elif op == "get":
            result = self.accounts.get(account)
        elif op == "list":
            result = list(self.accounts.values())
        elif op == "users/create":
            self.users[(account, user)] = {
                "user_id": user,
                "role": body["role"],
                "credential": body["credential"],
            }
            self.accounts[account]["user_count"] += 1
        elif op == "users/get":
            result = self.users.get((account, user))
        elif op == "users/list":
            rows = [row for (a, _), row in self.users.items() if a == account]
            result = {
                "users": rows,
                "total": len(rows),
                "account_total": len(rows),
                "manager_count": sum(row["role"] == "admin" for row in rows),
                "key_count": sum(row["credential"] is not None for row in rows),
            }
        elif op == "users/set-role":
            self.users[(account, user)]["role"] = body["role"]
        elif op == "auth/lookup":
            for (a, u), row in self.users.items():
                credential = self.active_credential(a, u)
                if credential is None or credential["lookup_digest"] != body["lookup_digest"]:
                    continue
                if body["account_id_hint"] not in {None, a} or body["user_id_hint"] not in {
                    None,
                    u,
                }:
                    continue
                result = {
                    "account_id": a,
                    "user_id": u,
                    "role": row["role"],
                    "group_ids": self.groups.get((a, u), []),
                    "credential": credential,
                }
                break
        elif op == "credentials/get-active":
            result = self.active_credential(account, user)
        elif op == "credentials/replace":
            current = self.active_credential(account, user)
            expected = body["expected_lookup_digest"]
            if expected is not None and (current is None or current["lookup_digest"] != expected):
                return self.error(401, "unauthenticated")
            self.users[(account, user)]["credential"] = body["credential"]
        elif op == "credentials/revoke":
            for (a, u), row in self.users.items():
                if a == account and user in {None, u}:
                    row["credential"] = None
        elif op == "deletions/begin":
            key = (account, user)
            created = key not in self.deletions
            self.deletions.setdefault(
                key,
                {
                    name: body[name]
                    for name in (
                        "task_id",
                        "owner_account_id",
                        "owner_user_id",
                    )
                },
            )
            result = {"deletion": self.deletions[key], "created": created}
        elif op == "deletions/get":
            result = self.deletions.get((account, user))
        elif op == "deletions/list":
            result = [
                {"account_id": a, "user_id": u, "deletion": receipt}
                for (a, u), receipt in self.deletions.items()
            ]
        elif op == "deletions/replace":
            receipt = self.deletions[(account, user)]
            if receipt["task_id"] != body["expected_task_id"]:
                return self.error(409, "conflict")
            result = {name: body[name] for name in ("task_id", "owner_account_id", "owner_user_id")}
            self.deletions[(account, user)] = result
        elif op == "deletions/finish":
            receipt = self.deletions.get((account, user))
            result = receipt is not None and receipt["task_id"] == body["task_id"]
            if result:
                del self.deletions[(account, user)]
                for a, u in list(self.users):
                    if a == account and user in {None, u}:
                        del self.users[(a, u)]
        else:
            raise AssertionError(f"Unexpected peer operation {op}")
        # Serialize now, so later updates cannot modify an already-returned snapshot.
        return httpx.Response(200, json={"result": copy.deepcopy(result)})


@pytest.fixture
async def runtime():
    peer = CiphertextPeer()
    store = HTTPAccountStore(
        PARAMS, bootstrap_default_account=False, transport=httpx.MockTransport(peer)
    )
    manager = APIKeyManager("root-key", store)
    await manager.load()
    assert peer.calls == []
    yield manager, store, peer
    await manager.close()


async def test_credentials_stay_opaque_and_auth_is_one_lookup(runtime):
    manager, store, peer = runtime
    key = await manager.create_account("acme", "alice")
    wire = peer.calls[-1][1]["credential"]
    assert wire["lookup_digest"] == digest(key)
    assert set(wire) == {"lookup_digest", "material", "prefix"}
    assert wire["material"].startswith("aesgcm:v1:")
    assert wire["prefix"] == key[:8]
    assert key not in json.dumps(peer.calls)
    peer.groups[("acme", "alice")] = ["engineering", "readers"]
    before = len(peer.calls)
    identity = await manager.resolve_identity(key)
    assert len(peer.calls) == before + 1
    assert (identity.account_id, identity.user_id, identity.role, identity.group_ids) == (
        "acme",
        "alice",
        Role.ADMIN,
        ("engineering", "readers"),
    )
    assert peer.calls[-1] == (
        "auth/lookup",
        {
            "lookup_digest": digest(key),
            "account_id_hint": "acme",
            "user_id_hint": "alice",
        },
    )
    assert await store.verify_api_key(key) == ("acme", "alice")
    assert await store.get_auth_snapshot(key, user_id_hint="someone-else") is None
    assert await store.get_auth_snapshot(generate_api_key("acme", "alice", "wrong")) is None
    before = len(peer.calls)
    assert (await manager.resolve_identity("root-key")).role == Role.ROOT
    assert len(peer.calls) == before


@pytest.mark.parametrize("mode", ["encrypted", "hash"])
async def test_existing_sql_material_keeps_auth_display_and_fingerprint(runtime, mode):
    manager, store, peer = runtime
    await store.create_account("acme", "alice")
    material = LEGACY_MATERIAL if mode == "encrypted" else "sha256:v1:" + digest(LEGACY_API_KEY)
    original = {
        "lookup_digest": digest(LEGACY_API_KEY),
        "material": material,
        "prefix": LEGACY_API_KEY[:8],
    }
    peer.users[("acme", "alice")]["credential"] = copy.deepcopy(original)
    before = len(peer.calls)
    assert await store.verify_api_key(LEGACY_API_KEY) == ("acme", "alice")
    assert await store.verify_api_key("wrong-key") is None
    page = await manager.list_users_page("acme")
    user = page["users"][0]
    if mode == "encrypted":
        assert user["api_key"] == LEGACY_API_KEY
    else:
        assert "api_key" not in user and user["key_prefix"] == LEGACY_API_KEY[:8]
    fingerprint = digest(material)
    assert await manager.get_user_key_fingerprint("acme", "alice") == fingerprint
    assert await manager.get_user_key_fingerprint("acme", "alice") == fingerprint
    assert peer.users[("acme", "alice")]["credential"] == original
    assert all(
        op in {"auth/lookup", "users/list", "credentials/get-active"}
        for op, _ in peer.calls[before:]
    )
    # A conditional rotation from either legacy mode still uses the old key's digest.
    new_key = generate_api_key("acme", "alice", "rotated")
    await store.replace_active_user_api_key(
        "acme", "alice", new_key, expected_api_key=LEGACY_API_KEY
    )
    assert await store.verify_api_key(LEGACY_API_KEY) is None
    assert await store.verify_api_key(new_key) == ("acme", "alice")
    assert await store.get_user_key_fingerprint("acme", "alice") != fingerprint
    # Independently decode the HTTP write with the deployed SQL algorithm.
    rotated = peer.users[("acme", "alice")]["credential"]["material"]
    payload = base64.urlsafe_b64decode(rotated.removeprefix("aesgcm:v1:"))
    cipher = AESGCM(base64.b64decode(PARAMS["credential_encryption_key"]))
    assert cipher.decrypt(payload[:12], payload[12:], b"acme\0alice").decode() == new_key


async def test_http_hash_storage_without_key_preserves_sql_format_and_availability():
    peer = CiphertextPeer()
    params = {key: value for key, value in PARAMS.items() if key != "credential_encryption_key"}
    params["credential_storage"] = "hash"
    assert AccountStoreConfig(provider="http", params=params).params == params
    store = HTTPAccountStore(
        params, bootstrap_default_account=False, transport=httpx.MockTransport(peer)
    )
    try:
        await store.create_account_with_api_key("acme", "alice", LEGACY_API_KEY)
        stored = peer.users[("acme", "alice")]["credential"]
        assert stored == {
            "lookup_digest": digest(LEGACY_API_KEY),
            "material": "sha256:v1:" + digest(LEGACY_API_KEY),
            "prefix": LEGACY_API_KEY[:8],
        }
        assert await store.verify_api_key(LEGACY_API_KEY) == ("acme", "alice")
        assert await store.get_user_key_fingerprint("acme", "alice") == digest(stored["material"])
        assert (await store.list_users_page("acme"))["users"] == [
            {"user_id": "alice", "role": "admin", "key_prefix": LEGACY_API_KEY[:8]}
        ]
        peer.users[("acme", "alice")]["credential"]["lookup_digest"] = "0" * 64
        with pytest.raises(InternalServiceError):
            await store.get_user_key_fingerprint("acme", "alice")
    finally:
        await store.close()


async def test_urlsafe_account_key_works_with_original_sql_aad(runtime):
    _, store, peer = runtime
    await store.create_account("acme", "alice")
    key_bytes = b"\xfb\xff" * 16
    encoded_key = base64.urlsafe_b64encode(key_bytes).decode()
    assert "-" in encoded_key or "_" in encoded_key
    params = {**PARAMS, "credential_encryption_key": encoded_key}
    AccountStoreConfig(provider="http", params=params)
    other = HTTPAccountStore(
        params, bootstrap_default_account=False, transport=httpx.MockTransport(peer)
    )
    try:
        nonce = bytes(range(12))
        payload = nonce + AESGCM(key_bytes).encrypt(nonce, LEGACY_API_KEY.encode(), b"acme\0alice")
        material = "aesgcm:v1:" + base64.urlsafe_b64encode(payload).decode()
        peer.users[("acme", "alice")]["credential"] = {
            "lookup_digest": digest(LEGACY_API_KEY),
            "material": material,
        }
        assert await other.verify_api_key(LEGACY_API_KEY) == ("acme", "alice")
        assert await other.get_user_key_fingerprint("acme", "alice") == digest(material)
        # The same bytes in standard Base64 read the same material and fingerprint.
        standard = HTTPAccountStore(
            {**PARAMS, "credential_encryption_key": base64.b64encode(key_bytes).decode()},
            bootstrap_default_account=False,
            transport=httpx.MockTransport(peer),
        )
        try:
            assert await standard.verify_api_key(LEGACY_API_KEY) == ("acme", "alice")
            assert await standard.get_user_key_fingerprint("acme", "alice") == digest(material)
        finally:
            await standard.close()
    finally:
        await other.close()


async def test_management_decrypts_then_applies_existing_key_visibility(runtime):
    manager, _, peer = runtime
    admin_key = await manager.create_account("acme", "alice")
    bob_key = await manager.register_user("acme", "bob")
    global_key = await manager.register_user("acme", "global", role="global")
    await manager.register_user("acme", "trusted")
    page = await manager.list_users_page(
        "acme", mask_keys=True, viewer_account_id="acme", viewer_user_id="alice"
    )
    rows = {row["user_id"]: row for row in page["users"]}
    assert rows["alice"]["api_key"] == admin_key
    assert "api_key" not in rows["bob"] and rows["bob"]["key_prefix"].endswith(bob_key[-4:])
    assert rows["global"]["api_key_available"] is True and "api_key" not in rows["global"]
    hidden = await manager.list_users_page(
        "acme", hide_other_keys=True, viewer_account_id="acme", viewer_user_id="bob"
    )
    assert [row["api_key"] for row in hidden["users"] if "api_key" in row] == [bob_key]
    full = await manager.list_users_page("acme")
    assert full["users"][2]["api_key"] == global_key
    no_keys = await manager.list_users_page("acme", expose_key=False)
    assert no_keys["key_count"] == 0 and all("api_key" not in row for row in no_keys["users"])
    assert all(key not in json.dumps(peer.calls) for key in (admin_key, bob_key, global_key))


async def test_cas_rotation_revocation_and_stable_oauth_fingerprint(runtime):
    manager, store, peer = runtime
    old = await manager.create_account("acme", "alice")
    fingerprint = await manager.get_user_key_fingerprint("acme", "alice")
    assert len(fingerprint) == 64
    assert await manager.get_user_key_fingerprint("acme", "alice") == fingerprint
    new = await manager.regenerate_key("acme", "alice", expected_api_key=old)
    write = next(body for op, body in reversed(peer.calls) if op == "credentials/replace")
    assert write["expected_lookup_digest"] == digest(old)
    assert write["credential"]["lookup_digest"] == digest(new)
    assert await manager.get_user_key_fingerprint("acme", "alice") != fingerprint
    with pytest.raises(UnauthenticatedError):
        await manager.resolve_identity(old)
    assert (await manager.resolve_identity(new)).user_id == "alice"
    with pytest.raises(UnauthenticatedError):
        await store.replace_active_user_api_key("acme", "alice", old, expected_api_key=old)
    await store.revoke_active_api_keys("acme", "alice")
    assert await manager.get_user_key_fingerprint("acme", "alice") is None
    with pytest.raises(UnauthenticatedError):
        await manager.resolve_identity(new)
    assert await store.get_user_key_fingerprint("acme", "missing") is None


@pytest.mark.parametrize("change", ["rotation", "revocation", "deletion"])
async def test_http_credentials_invalidate_existing_oauth_tokens(runtime, tmp_path, change):
    manager, account_store, _ = runtime
    await manager.create_account("acme", "alice")
    oauth_store = OAuthStore(tmp_path / "oauth.db")
    await oauth_store.initialize()
    provider = OpenVikingOAuthProvider(store=oauth_store, issuer="https://ov.test")
    token = ACCESS_TOKEN_PREFIX + "contract-test-token"
    await oauth_store.insert_access(
        token_plain=token,
        client_id="client",
        account_id="acme",
        user_id="alice",
        role="user",
        scope=None,
        resource=None,
        authorizing_key_fp=await manager.get_user_key_fingerprint("acme", "alice"),
        ttl_seconds=3600,
    )
    app = SimpleNamespace(
        state=SimpleNamespace(
            api_key_manager=manager,
            oauth_provider=provider,
        )
    )
    request = Request(
        {
            "type": "http",
            "path": "/api/v1/system/status",
            "headers": [],
            "query_string": b"",
            "app": app,
        }
    )
    plugin = ApiKeyAuthPlugin()
    try:
        first = await plugin.resolve_identity(request, api_key=token)
        second = await plugin.resolve_identity(request, api_key=token)
        assert first.from_oauth and second.from_oauth and first.role == Role.USER
        if change == "rotation":
            await manager.regenerate_key("acme", "alice")
        elif change == "revocation":
            await account_store.revoke_active_api_keys("acme")
        else:
            await manager.begin_deletion(
                "acme",
                None,
                task_id="delete-account",
                owner_account_id="operator",
                owner_user_id="root",
            )
        with pytest.raises(UnauthenticatedError, match="rotated or revoked"):
            await plugin.resolve_identity(request, api_key=token)
    finally:
        await oauth_store.close()


@pytest.mark.parametrize(
    "corruption", ["swap_owner", "tamper", "plaintext", "digest", "schema", "role"]
)
async def test_rejects_untrusted_credentials_and_snapshots(runtime, corruption):
    manager, _, peer = runtime
    key = await manager.create_account("acme", "alice")
    await manager.register_user("acme", "bob")
    stored = copy.deepcopy(peer.users[("acme", "alice")]["credential"])
    result = {
        "account_id": "acme",
        "user_id": "alice",
        "role": "admin",
        "group_ids": [],
        "credential": stored,
    }
    if corruption == "swap_owner":
        result["credential"] = peer.users[("acme", "bob")]["credential"]
    elif corruption == "tamper":
        sealed = stored["material"]
        raw = bytearray(base64.urlsafe_b64decode(sealed.removeprefix("aesgcm:v1:")))
        raw[-1] ^= 1
        stored["material"] = "aesgcm:v1:" + base64.urlsafe_b64encode(raw).decode()
    elif corruption == "plaintext":
        stored["material"] = key
    elif corruption == "digest":
        stored["lookup_digest"] = "0" * 64
    elif corruption == "schema":
        result["group_ids"] = ["g", 123]
    elif corruption == "role":
        result["role"] = "root"
    peer.override = lambda *_: httpx.Response(200, json={"result": result})
    with pytest.raises(InternalServiceError) as caught:
        await manager.resolve_identity(key)
    assert caught.value.code == "invalid_response"
    assert key not in str(caught.value) and caught.value.__cause__ is None


async def test_locally_rejects_wrong_presented_key_and_hints_even_if_peer_ignores_them(runtime):
    manager, store, peer = runtime
    key = await manager.create_account("acme", "alice")
    row = peer.users[("acme", "alice")]
    peer.override = lambda *_: httpx.Response(
        200,
        json={
            "result": {
                "account_id": "acme",
                "user_id": "alice",
                "role": "admin",
                "group_ids": [],
                "credential": row["credential"],
            }
        },
    )
    assert await store.get_auth_snapshot(generate_api_key("acme", "alice", "wrong")) is None
    assert await store.get_auth_snapshot(key, account_id_hint="other") is None
    assert await store.get_auth_snapshot(key, user_id_hint="other") is None


@pytest.mark.parametrize(
    "plaintext",
    [
        b"\xffprivate",
        b"",
        b'{"account_id":"acme","user_id":"alice","api_key":"private"}',
        b"private",
    ],
)
async def test_invalid_credential_plaintext_is_sanitized(runtime, plaintext):
    manager, _, peer = runtime
    key = await manager.create_account("acme", "alice")
    # Construct invalid local producer output. The HTTP peer still owns no cipher.
    cipher = AESGCM(base64.b64decode(PARAMS["credential_encryption_key"]))
    nonce = bytes(range(12))
    ciphertext = cipher.encrypt(nonce, plaintext, b"acme\0alice")
    peer.users[("acme", "alice")]["credential"]["material"] = (
        "aesgcm:v1:" + base64.urlsafe_b64encode(nonce + ciphertext).decode()
    )
    with pytest.raises(InternalServiceError) as caught:
        await manager.resolve_identity(key)
    assert caught.value.code == "invalid_response"
    assert "private" not in str(caught.value) and caught.value.__cause__ is None


async def test_wrong_local_encryption_key_fails_closed_on_management_reads(runtime):
    manager, _, peer = runtime
    await manager.create_account("acme", "alice")
    other = HTTPAccountStore(
        {**PARAMS, "credential_encryption_key": base64.b64encode(b"x" * 32).decode()},
        bootstrap_default_account=False,
        transport=httpx.MockTransport(peer),
    )
    try:
        with pytest.raises(InternalServiceError) as caught:
            await other.list_users_page("acme")
        assert caught.value.code == "invalid_response"
    finally:
        await other.close()


async def test_deletion_receipts_recover_and_invalidate_auth_and_oauth(runtime):
    manager, _, _ = runtime
    key = await manager.create_account("acme", "alice")
    owner = {"owner_account_id": "operator", "owner_user_id": "root"}
    receipt, created = await manager.begin_deletion("acme", "alice", task_id="t1", **owner)
    assert created and receipt == {"task_id": "t1", **owner}
    assert await manager.begin_deletion("acme", "alice", task_id="t2", **owner) == (receipt, False)
    assert await manager.get_deletion("acme", "alice") == receipt
    assert await manager.iter_deletions() == [("acme", "alice", receipt)]
    assert await manager.get_user_key_fingerprint("acme", "alice") is None
    with pytest.raises(UnauthenticatedError):
        await manager.resolve_identity(key)
    with pytest.raises(FailedPreconditionError):
        await manager.regenerate_key("acme", "alice")
    with pytest.raises(ConflictError):
        await manager.replace_deletion_task(
            "acme", "alice", expected_task_id="stale", task_id="t2", **owner
        )
    receipt = await manager.replace_deletion_task(
        "acme", "alice", expected_task_id="t1", task_id="t2", **owner
    )
    assert receipt["task_id"] == "t2"
    assert not await manager.finish_deletion("acme", "alice", "t1")
    assert await manager.finish_deletion("acme", "alice", "t2")
    assert await manager.iter_deletions() == []
    assert await manager.get_user("acme", "alice") is None


@pytest.mark.parametrize(
    ("method", "args", "kwargs", "path", "body", "result", "expected"),
    [
        (
            "create_account",
            ("a", "u"),
            {},
            "create",
            {"account_id": "a", "admin_user_id": "u", "credential": None},
            None,
            None,
        ),
        (
            "create_user",
            ("a", "u", "user"),
            {},
            "users/create",
            {"account_id": "a", "user_id": "u", "role": "user", "credential": None},
            None,
            None,
        ),
        (
            "get_user_membership",
            ("a", "u"),
            {},
            "users/get",
            {"account_id": "a", "user_id": "u"},
            {"user_id": "u", "role": "user"},
            {"user_id": "u", "role": "user"},
        ),
        (
            "get_user_for_management",
            ("a", "u"),
            {},
            "users/get",
            {"account_id": "a", "user_id": "u"},
            None,
            None,
        ),
        (
            "list_accounts",
            (),
            {"name_filter": "a", "limit": 5, "page": 2, "query_filter": "q"},
            "list",
            {"name_filter": "a", "limit": 5, "page": 2, "query_filter": "q"},
            [],
            [],
        ),
        ("delete_account", ("a",), {}, "delete", {"account_id": "a"}, None, None),
        (
            "get_frozen_files",
            ("a",),
            {},
            "frozen-files/get",
            {"account_id": "a"},
            ["viking://user/u/skills/a.md"],
            ("viking://user/u/skills/a.md",),
        ),
        (
            "set_frozen_file",
            ("a", "u", "skills/a.md", True),
            {},
            "frozen-files/set",
            {"account_id": "a", "user_id": "u", "path": "skills/a.md", "frozen": True},
            ["viking://user/u/skills/a.md"],
            ("viking://user/u/skills/a.md",),
        ),
        (
            "create_group",
            ("a", "g"),
            {},
            "groups/create",
            {"account_id": "a", "group_id": "g"},
            {"group_id": "g", "member_count": 0},
            {"group_id": "g", "member_count": 0},
        ),
        (
            "get_groups",
            ("a",),
            {},
            "groups/list",
            {"account_id": "a"},
            [{"group_id": "g", "member_count": 2}],
            [{"group_id": "g", "member_count": 2}],
        ),
        (
            "get_group_members",
            ("a", "g"),
            {},
            "groups/members/list",
            {"account_id": "a", "group_id": "g"},
            ["u"],
            ["u"],
        ),
        (
            "get_user_group_ids",
            ("a", "u"),
            {},
            "users/groups",
            {"account_id": "a", "user_id": "u"},
            ["g"],
            ("g",),
        ),
        (
            "add_group_members",
            ("a", "g", ["u", "u"]),
            {},
            "groups/members/add",
            {"account_id": "a", "group_id": "g", "user_ids": ["u", "u"]},
            True,
            True,
        ),
        (
            "remove_group_members",
            ("a", "g", ["u"]),
            {},
            "groups/members/remove",
            {"account_id": "a", "group_id": "g", "user_ids": ["u"]},
            False,
            False,
        ),
        (
            "delete_group",
            ("a", "g"),
            {},
            "groups/delete",
            {"account_id": "a", "group_id": "g"},
            None,
            None,
        ),
        (
            "ensure_trusted_identities",
            ({"a": {"u", "v"}},),
            {},
            "trusted/ensure",
            {"identities": {"a": ["u", "v"]}},
            {"created_accounts": 1, "created_users": 2},
            {"created_accounts": 1, "created_users": 2},
        ),
        (
            "revoke_active_api_keys",
            ("a",),
            {},
            "credentials/revoke",
            {"account_id": "a", "user_id": None},
            None,
            None,
        ),
    ],
)
async def test_public_contract_payloads(
    runtime, method, args, kwargs, path, body, result, expected
):
    _, store, peer = runtime
    peer.override = lambda *_: httpx.Response(200, json={"result": result})
    assert await getattr(store, method)(*args, **kwargs) == expected
    assert peer.calls == [(path, body)]


@pytest.mark.parametrize(
    ("status", "code", "details", "exception"),
    [
        (404, "not_found", {"resource": "alice", "type": "user"}, NotFoundError),
        (409, "already_exists", {"resource": "alice", "type": "user"}, AlreadyExistsError),
        (409, "conflict", {}, ConflictError),
        (422, "failed_precondition", {"task_id": "t1"}, FailedPreconditionError),
        (403, "permission_denied", {}, PermissionDeniedError),
        (422, "invalid_argument", {}, InvalidArgumentError),
        (401, "unauthenticated", {}, UnauthenticatedError),
        (401, "invalid_service_token", {}, InternalServiceError),
    ],
)
async def test_domain_errors_preserve_control_flow_and_hide_peer_message(
    runtime, status, code, details, exception
):
    _, store, peer = runtime
    peer.override = lambda *_: peer.error(status, code, **details)
    with pytest.raises(exception) as caught:
        await store.replace_active_user_api_key("a", "u", "new")
    assert "private-peer-diagnostic" not in str(caught.value)
    assert len(peer.calls) == 1
    if code == "failed_precondition":
        assert caught.value.details == details


@pytest.mark.parametrize(
    ("response", "code", "unknown"),
    [
        (httpx.Response(200, json={"result": True}), "invalid_response", True),
        (httpx.Response(200, json={"result": None, "extra": "private"}), "invalid_response", True),
        (
            httpx.Response(500, json={"error": {"code": "unavailable", "message": "private"}}),
            "unavailable",
            True,
        ),
        (
            httpx.Response(
                401, json={"error": {"code": "invalid_service_token", "message": "private"}}
            ),
            "invalid_service_token",
            False,
        ),
    ],
)
async def test_write_failures_are_not_retried(runtime, response, code, unknown):
    _, store, peer = runtime
    peer.override = lambda *_: response
    with pytest.raises(InternalServiceError) as caught:
        await store.delete_account("a")
    assert (caught.value.code, caught.value.outcome_unknown) == (code, unknown)
    assert len(peer.calls) == 1 and "private" not in str(caught.value)


async def test_timeouts_and_cancellation_preserve_write_outcome():
    calls = []
    entered, release = asyncio.Event(), asyncio.Event()

    async def handler(request):
        calls.append(request.url.path)
        entered.set()
        await release.wait()
        return httpx.Response(200, json={"result": None})

    store = HTTPAccountStore(
        PARAMS, bootstrap_default_account=False, transport=httpx.MockTransport(handler)
    )
    await store.load()
    try:
        task = asyncio.create_task(store.delete_account("a"))
        await entered.wait()
        task.cancel()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert calls == [PREFIX + "delete"]
    finally:
        await store.close()

    def timeout_handler(request):
        calls.append(request.url.path)
        raise httpx.ReadTimeout("private")

    store = HTTPAccountStore(
        PARAMS, bootstrap_default_account=False, transport=httpx.MockTransport(timeout_handler)
    )
    try:
        with pytest.raises(InternalServiceError) as caught:
            await store.delete_account("a")
        assert caught.value.code == "transport_error" and caught.value.outcome_unknown
    finally:
        await store.close()


async def test_read_only_and_invalid_frozen_metadata(runtime):
    _, store, peer = runtime
    with pytest.raises(InvalidArgumentError):
        await store.set_frozen_file("a", "u", "../secrets", True)
    assert peer.calls == []
    peer.override = lambda *_: httpx.Response(200, json={"result": ["viking://user/u/../secrets"]})
    with pytest.raises(InternalServiceError):
        await store.get_frozen_files("a")
    with pytest.raises(InternalServiceError) as caught:
        await store.set_frozen_file("a", "u", "skills/a.md", True)
    assert caught.value.outcome_unknown
    readonly = HTTPAccountStore({**PARAMS, "read_only": True}, transport=httpx.MockTransport(peer))
    before = len(peer.calls)
    await readonly.load()
    try:
        manager = APIKeyManager("root", readonly)
        with pytest.raises(PermissionDeniedError):
            manager.require_writable()
        with pytest.raises(PermissionDeniedError):
            await readonly.create_account("a", "u")
        assert len(peer.calls) == before
    finally:
        await readonly.close()
    with pytest.raises(RuntimeError):
        await readonly.get_account("a")


@pytest.mark.parametrize(
    "invalid",
    [
        {"credential_encryption_key": None},
        {"credential_encryption_key": "not-base64"},
        {"credential_encryption_key": base64.b64encode(b"short").decode()},
        {"field_encryption_key": PARAMS["credential_encryption_key"]},
        {"credential_storage": "plaintext"},
        {"base_url": "http://u:password@host"},
        {"token": " "},
        {"http_timeout_seconds": 0},
    ],
)
def test_config_rejects_invalid_http_params_without_exposing_secrets(invalid):
    params = {**PARAMS, **invalid}
    with pytest.raises(ValidationError) as caught:
        AccountStoreConfig(provider="http", params=params)
    assert "account-service-token" not in str(caught.value)
    with pytest.raises(InvalidArgumentError):
        HTTPAccountStore(params)


def test_config_requires_encryption_key_and_factory_selects_http():
    with pytest.raises(ValidationError):
        AccountStoreConfig(
            provider="http", params={"base_url": PARAMS["base_url"], "token": PARAMS["token"]}
        )
    config = AccountStoreConfig(provider=" HTTP ", params=PARAMS)
    assert config.provider == "http"
    manager = build_api_key_manager(
        "root", None, account_store_provider=config.provider, account_store_params=config.params
    )
    assert isinstance(manager, APIKeyManager)


@pytest.mark.parametrize("plugin_type", [ApiKeyAuthPlugin, TrustedAuthPlugin])
@pytest.mark.parametrize(
    ("bootstrap", "valid_resources"), [(True, True), (False, True), (True, False)]
)
async def test_auth_plugin_bootstrap_and_connection_lifecycle(
    plugin_type, bootstrap, valid_resources, monkeypatch
):
    peer = CiphertextPeer()
    clients = []
    original = httpx.AsyncClient

    def new_client(**kwargs):
        kwargs["transport"] = httpx.MockTransport(peer)
        client = original(**kwargs)
        clients.append(client)
        return client

    monkeypatch.setattr(httpx, "AsyncClient", new_client)
    module = sys.modules[plugin_type.__module__]
    monkeypatch.setattr(module, "get_openviking_config", object)
    monkeypatch.setattr(module, "has_valid_cluster_resources", lambda _: valid_resources)
    service = SimpleNamespace(viking_fs=SimpleNamespace(agfs=None, acl_manager=None))
    app = SimpleNamespace(state=SimpleNamespace(service_name="deployment"))
    config = ServerConfig(
        root_api_key="root",
        account_store={
            "provider": "http",
            "params": PARAMS,
            "bootstrap_default_account": bootstrap,
        },
        trusted_identity_flush_interval_seconds=0,
    )
    plugin = plugin_type()
    await plugin.initialize(app, service, config)
    manager = app.state.api_key_manager
    try:
        assert [op for op, _ in peer.calls] == (
            ["ensure-default"] if bootstrap and valid_resources else []
        )
        await manager.load()
        assert [row["account_id"] for row in await manager.list_accounts()] == (
            ["default"] if bootstrap and valid_resources else []
        )
        await manager.list_accounts()
        assert len(clients) == 1
        await asyncio.to_thread(lambda: asyncio.run(manager.list_accounts()))
        assert len(clients) == 2 and clients[-1].is_closed
    finally:
        await plugin.shutdown()
    assert all(client.is_closed for client in clients)


async def test_failed_bootstrap_closes_connection_without_retry(monkeypatch):
    clients, calls = [], []
    original = httpx.AsyncClient

    def handler(request):
        calls.append(request.url.path)
        return httpx.Response(503, json={"error": {"code": "unavailable", "message": "private"}})

    def new_client(**kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        client = original(**kwargs)
        clients.append(client)
        return client

    monkeypatch.setattr(httpx, "AsyncClient", new_client)
    store = HTTPAccountStore(PARAMS)
    with pytest.raises(InternalServiceError) as caught:
        await store.load()
    assert caught.value.outcome_unknown
    assert calls == [PREFIX + "ensure-default"]
    assert len(clients) == 1 and clients[0].is_closed
