# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from starlette.requests import Request

from openviking.server.account_stores.base import AccountStore
from openviking.server.api_keys import APIKeyManager, generate_api_key
from openviking.server.auth import (
    get_request_context,
    get_session_request_context,
)
from openviking.server.auth.plugin import AuthPlugin
from openviking.server.auth.plugins.api_key import ApiKeyAuthPlugin
from openviking.server.auth.plugins.trusted import TrustedAuthPlugin
from openviking.server.config import ServerConfig
from openviking.server.identity import ResolvedIdentity, Role
from openviking.server.store_assembly import build_api_key_manager
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    UnauthenticatedError,
)
from tests.server.account_store_fakes import InMemoryAGFS


@pytest.fixture
async def runtime():
    manager = build_api_key_manager(
        "root",
        SimpleNamespace(agfs=InMemoryAGFS()),
    )
    await manager.load()
    await manager.create_account("acme", "alice")
    yield manager
    await manager.close()


async def make_request(
    runtime,
    mode="api_key",
    root="root",
    headers=(),
    path="/api/v1/content/read",
    trusted_flush_interval=0,
):
    config = ServerConfig(
        auth_mode=mode,
        root_api_key=root,
        trusted_identity_flush_interval_seconds=trusted_flush_interval,
    )
    plugin = TrustedAuthPlugin() if mode == "trusted" else ApiKeyAuthPlugin()
    state = SimpleNamespace(config=config, api_key_manager=runtime, auth_plugin=plugin)
    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": path,
            "headers": list(headers),
            "query_string": b"",
            "app": SimpleNamespace(state=state),
        }
    )
    if mode == "trusted":
        plugin._api_key_manager = runtime
        plugin._flush_interval_seconds = trusted_flush_interval
        if root is None:
            request.app.state.api_key_manager = None
    return request


@pytest.mark.parametrize("groups", [(), ("team",)])
async def test_key_identity_supplies_groups_to_both_contexts(runtime, groups, monkeypatch):
    key = await runtime.register_user("acme", "bob")
    for group in groups:
        await runtime.create_group("acme", group)
        await runtime.add_group_members("acme", group, ["bob"])

    request = await make_request(runtime, headers=[(b"x-openviking-user", b"spoof")])
    plugin = request.app.state.auth_plugin
    identity = await plugin.resolve_identity(
        request, api_key=key, x_openviking_user="spoof", x_openviking_account="spoof"
    )

    async def redundant_read(*args):
        pytest.fail("resolved API-key identity must supply its own groups and deletion proof")

    monkeypatch.setattr(runtime, "get_user_group_ids", redundant_read)
    monkeypatch.setattr(runtime, "get_deletion", redundant_read)
    monkeypatch.setattr(runtime, "get_frozen_files", redundant_read)
    ctx = await get_request_context(request, identity, "peer", key, None)
    assert (ctx.user.user_id, ctx.role, ctx.group_ids) == ("bob", Role.USER, groups)
    assert ctx.actor_peer_id == "peer"
    assert ctx.api_key == key
    assert "x-openviking-user" not in request.headers
    session = await get_session_request_context(request, identity, key, None)
    assert session.group_ids == groups
    assert session.actor_peer_id is None


async def test_key_store_error_and_unknown_identity_fail_closed():
    store = AsyncMock(spec=AccountStore)
    store.get_auth_snapshot.return_value = None
    manager = APIKeyManager("root", store)
    request = await make_request(manager)
    key = generate_api_key("acme", "missing")
    with pytest.raises(UnauthenticatedError, match="Invalid"):
        await request.app.state.auth_plugin.resolve_identity(request, api_key=key)
    store.get_auth_snapshot.side_effect = OSError("database offline")

    with pytest.raises(OSError, match="database offline"):
        await request.app.state.auth_plugin.resolve_identity(request, api_key=key)


async def test_trusted_explicit_user_role_with_root_key(runtime, monkeypatch):
    await runtime.create_group("acme", "local-team")
    await runtime.add_group_members("acme", "local-team", ["alice"])
    request = await make_request(runtime, "trusted", "root", trusted_flush_interval=300)
    plugin = request.app.state.auth_plugin
    with monkeypatch.context() as mp:
        snapshot = AsyncMock(wraps=runtime.get_trusted_auth_snapshot)
        mp.setattr(runtime, "get_trusted_auth_snapshot", snapshot)
        identity = await plugin.resolve_identity(
            request, api_key="root", x_openviking_account="acme", x_openviking_user="alice"
        )
        assert identity.role == Role.ADMIN

        async def redundant_read(*args):
            pytest.fail("this request already has current local authorization")

        mp.setattr(runtime, "get_user", redundant_read)
        mp.setattr(runtime, "get_user_group_ids", redundant_read)
        mp.setattr(runtime, "get_deletion", redundant_read)
        ctx = await get_request_context(request, identity, None, "root", None)
        assert (ctx.role, ctx.group_ids) == (Role.ADMIN, ("local-team",))
        snapshot.assert_awaited_once_with("acme", "alice")
        assert plugin._pending == {}

    asserted = await make_request(
        runtime, "trusted", "root", headers=[(b"x-openviking-role", b"user")]
    )
    identity = await asserted.app.state.auth_plugin.resolve_identity(
        asserted,
        api_key="root",
        x_openviking_account="acme",
        x_openviking_user="alice",
    )
    assert identity.role == Role.USER

    await runtime.register_user("acme", "bob")
    await runtime.create_group("acme", "team")
    bob_req = await make_request(runtime, "trusted")
    bob_plugin = bob_req.app.state.auth_plugin
    bob_id = await bob_plugin.resolve_identity(
        bob_req, api_key="root", x_openviking_account="acme", x_openviking_user="bob"
    )
    assert (await get_request_context(bob_req, bob_id, None, "root", None)).role == Role.USER
    await runtime.set_role("acme", "bob", "admin")
    await runtime.add_group_members("acme", "team", ["bob"])
    bob_id = await bob_plugin.resolve_identity(
        bob_req, api_key="root", x_openviking_account="acme", x_openviking_user="bob"
    )
    current = await get_request_context(bob_req, bob_id, None, "root", None)
    assert (current.role, current.group_ids) == (Role.ADMIN, ("team",))
    await runtime.begin_deletion(
        "acme", "bob", task_id="delete-bob", owner_account_id="acme", owner_user_id="alice"
    )
    del_req = await make_request(runtime, "trusted", trusted_flush_interval=300)
    del_id = await del_req.app.state.auth_plugin.resolve_identity(
        del_req, api_key="root", x_openviking_account="acme", x_openviking_user="bob"
    )
    with pytest.raises(FailedPreconditionError, match="deletion"):
        await get_request_context(del_req, del_id, None, "root", None)
    assert del_req.app.state.auth_plugin._pending == {}

    async def unavailable(*args):
        raise OSError("database offline")

    monkeypatch.setattr(runtime, "get_trusted_auth_snapshot", unavailable)
    failed = await make_request(runtime, "trusted")
    with pytest.raises(OSError, match="offline"):
        await failed.app.state.auth_plugin.resolve_identity(
            failed, api_key="root", x_openviking_account="acme", x_openviking_user="alice"
        )


async def test_trusted_group_header_overrides_internal_group_lookup(runtime):
    await runtime.create_group("acme", "local-team")
    await runtime.add_group_members("acme", "local-team", ["alice"])
    request = await make_request(
        runtime,
        "trusted",
        "root",
        headers=[(b"x-openviking-groups", b"gateway-team, finance, gateway-team")],
    )
    plugin = request.app.state.auth_plugin

    identity = await plugin.resolve_identity(
        request, api_key="root", x_openviking_account="acme", x_openviking_user="alice"
    )
    ctx = await get_request_context(request, identity, None, "root", None)

    assert identity.group_ids == ("gateway-team", "finance")
    assert ctx.group_ids == ("gateway-team", "finance")

    # Fully asserted trusted headers with auto-register disabled skip the
    # snapshot read and only check deletion fencing when building the context.
    for builder in (get_request_context, get_session_request_context):
        store = AsyncMock(spec=AccountStore)
        store.get_trusted_auth_snapshot.side_effect = AssertionError("unnecessary snapshot read")
        store.get_user.side_effect = AssertionError("unnecessary user read")
        store.get_user_group_ids.side_effect = AssertionError("unnecessary group read")
        store.get_deletion.return_value = None
        fast_req = await make_request(
            APIKeyManager("root", store),
            "trusted",
            headers=[
                (b"x-openviking-role", b"user"),
                (b"x-openviking-groups", b"team, finance, team"),
            ],
        )
        fast_plugin = fast_req.app.state.auth_plugin
        fast_id = await fast_plugin.resolve_identity(
            fast_req, api_key="root", x_openviking_account="acme", x_openviking_user="alice"
        )
        store.get_deletion.assert_not_awaited()
        fast_ctx = await builder(fast_req, fast_id, x_api_key_ctx="root", authorization_ctx=None)
        assert (fast_ctx.role, fast_ctx.group_ids) == (Role.USER, ("team", "finance"))
        store.get_deletion.assert_awaited_once_with("acme", "alice")
        store.get_trusted_auth_snapshot.assert_not_awaited()
        assert fast_plugin._pending == {}
        assert not hasattr(fast_req.state, "trusted_auth_snapshot")

    store = AsyncMock(spec=AccountStore)
    store.get_deletion.side_effect = OSError("database offline")
    err_req = await make_request(
        APIKeyManager("root", store),
        "trusted",
        headers=[(b"x-openviking-role", b"user"), (b"x-openviking-groups", b"team")],
    )
    err_id = await err_req.app.state.auth_plugin.resolve_identity(
        err_req, api_key="root", x_openviking_account="acme", x_openviking_user="alice"
    )
    with pytest.raises(OSError, match="offline"):
        await get_request_context(err_req, err_id, None, "root", None)
    store.get_trusted_auth_snapshot.assert_not_awaited()

    await runtime.register_user("acme", "bob")
    for deleted_user, task_id in (("bob", "delete-user"), (None, "delete-account")):
        await runtime.begin_deletion(
            "acme",
            deleted_user,
            task_id=task_id,
            owner_account_id="acme",
            owner_user_id="alice",
        )
        fenced = await make_request(
            runtime,
            "trusted",
            headers=[(b"x-openviking-role", b"user"), (b"x-openviking-groups", b"team")],
        )
        fenced_id = await fenced.app.state.auth_plugin.resolve_identity(
            fenced, api_key="root", x_openviking_account="acme", x_openviking_user="bob"
        )
        with pytest.raises(FailedPreconditionError, match="deletion"):
            await get_request_context(fenced, fenced_id, None, "root", None)


async def test_trusted_empty_group_header_falls_back_to_internal_group_lookup(
    runtime, monkeypatch
):
    await runtime.create_group("acme", "local-team")
    await runtime.add_group_members("acme", "local-team", ["alice"])
    snapshot = AsyncMock(wraps=runtime.get_trusted_auth_snapshot)
    monkeypatch.setattr(runtime, "get_trusted_auth_snapshot", snapshot)
    request = await make_request(
        runtime,
        "trusted",
        "root",
        headers=[(b"x-openviking-groups", b" , ")],
    )
    plugin = request.app.state.auth_plugin

    identity = await plugin.resolve_identity(
        request, api_key="root", x_openviking_account="acme", x_openviking_user="alice"
    )
    ctx = await get_request_context(request, identity, None, "root", None)

    assert identity.group_ids == ()
    assert ctx.group_ids == ("local-team",)
    snapshot.assert_awaited_once_with("acme", "alice")

    # Auto-register still requires the snapshot even with explicit role and groups.
    snapshot.reset_mock()
    auto_req = await make_request(
        runtime,
        "trusted",
        headers=[(b"x-openviking-role", b"user"), (b"x-openviking-groups", b"team")],
        trusted_flush_interval=300,
    )
    auto_id = await auto_req.app.state.auth_plugin.resolve_identity(
        auto_req, api_key="root", x_openviking_account="acme", x_openviking_user="alice"
    )
    auto_ctx = await get_request_context(auto_req, auto_id, None, "root", None)
    assert (auto_ctx.role, auto_ctx.group_ids) == (Role.USER, ("team",))
    snapshot.assert_awaited_once_with("acme", "alice")


async def test_trusted_group_header_rejects_invalid_group_id(runtime):
    request = await make_request(
        runtime,
        "trusted",
        "root",
        headers=[(b"x-openviking-groups", b"good,bad/group")],
    )
    plugin = request.app.state.auth_plugin

    with pytest.raises(InvalidArgumentError, match="group_id"):
        await plugin.resolve_identity(
            request, api_key="root", x_openviking_account="acme", x_openviking_user="alice"
        )


async def test_oversized_trusted_identity_does_not_block_valid_registration(runtime):
    request = await make_request(runtime, "trusted", trusted_flush_interval=300)
    plugin = request.app.state.auth_plugin
    account_id = "a" * 64
    await plugin.resolve_identity(
        request, api_key="root", x_openviking_account=account_id, x_openviking_user="alice"
    )

    with pytest.raises(InvalidArgumentError, match="account_id.*64.*UTF-8 bytes"):
        await plugin.resolve_identity(
            request,
            api_key="root",
            x_openviking_account="a" * 65,
            x_openviking_user="bob",
        )

    long_user_id = "u" * 65
    with pytest.raises(InvalidArgumentError, match="user_id.*64"):
        await plugin.resolve_identity(
            request, api_key="root", x_openviking_account="acme", x_openviking_user=long_user_id
        )
    valid_user_id = "u" * 64
    await plugin.resolve_identity(
        request, api_key="root", x_openviking_account="acme", x_openviking_user=valid_user_id
    )
    await plugin.flush_trusted_identities()

    assert await runtime.get_registered_user_role(account_id, "alice") == Role.USER
    assert await runtime.get_registered_user_role("acme", valid_user_id) == Role.USER
    assert await runtime.get_registered_user_role("acme", long_user_id) is None


@pytest.mark.parametrize("user_id", ["alice", "u" * 1024], ids=["normal-user", "long-user"])
async def test_trusted_registration_preserves_existing_oversized_account(user_id):
    """Keep existing user_id usable and register a new short user; return None."""
    account_id = "a" * 1024
    agfs = InMemoryAGFS()
    agfs.write(
        "/local/_system/accounts.json",
        json.dumps({"accounts": {account_id: {"created_at": "legacy"}}}).encode(),
    )
    agfs.write(
        f"/local/{account_id}/_system/users.json",
        json.dumps({"users": {user_id: {"role": "admin"}}}).encode(),
    )
    manager = build_api_key_manager("root", SimpleNamespace(agfs=agfs), issue_user_keys=False)
    await manager.load()
    try:
        request = await make_request(manager, "trusted", trusted_flush_interval=300)
        plugin = request.app.state.auth_plugin
        identity = await plugin.resolve_identity(
            request, api_key="root", x_openviking_account=account_id, x_openviking_user=user_id
        )
        assert identity.role == Role.ADMIN

        await plugin.resolve_identity(
            request, api_key="root", x_openviking_account=account_id, x_openviking_user="bob"
        )
        await plugin.flush_trusted_identities()

        assert await manager.get_registered_user_role(account_id, "bob") == Role.USER
    finally:
        await manager.close()


async def test_trusted_unknown_user_cannot_bypass_account_deletion(runtime):
    """[defect-probing] Account fence also covers not-yet-registered trusted users."""
    await runtime.begin_deletion(
        "acme", None, task_id="delete", owner_account_id="system", owner_user_id="system"
    )
    request = await make_request(runtime, "trusted")
    identity = await request.app.state.auth_plugin.resolve_identity(
        request, api_key="root", x_openviking_account="acme", x_openviking_user="newcomer"
    )
    with pytest.raises(FailedPreconditionError) as exc:
        await get_request_context(request, identity, None, "root", None)
    assert exc.value.details["task_id"] == "delete"


async def test_root_context_remains_available_while_default_account_is_deleting(runtime):
    if await runtime.get_registered_user_role("default", "default") is None:
        await runtime.register_user("default", "default", Role.ADMIN)
    await runtime.begin_deletion(
        "default",
        None,
        task_id="delete-default",
        owner_account_id="system",
        owner_user_id="system",
    )
    request = await make_request(runtime, path="/api/v1/admin/accounts")
    identity = await request.app.state.auth_plugin.resolve_identity(request, api_key="root")

    ctx = await get_request_context(request, identity, None, "root", None)

    assert (ctx.role, ctx.account_id, ctx.user.user_id, ctx.group_ids) == (
        Role.ROOT,
        "default",
        "default",
        (),
    )


async def test_external_context_preserves_role_without_local_gate(runtime):
    class ExternalPlugin(AuthPlugin):
        auth_mode = "external"

        async def initialize(self, app, service, config):
            pass

        def validate_config(self, config):
            pass

        async def resolve_identity(self, request, **kwargs):
            return ResolvedIdentity(role=Role.USER, account_id="external", user_id="subject")

    request = await make_request(runtime, "external")
    plugin = ExternalPlugin()
    request.app.state.auth_plugin = plugin
    identity = await plugin.resolve_identity(request)
    ctx = await get_request_context(request, identity, None, None, None)
    assert (ctx.role, ctx.account_id, ctx.group_ids) == (Role.USER, "external", ())


async def test_trusted_cancelled_flush_requeues_batch_and_shutdown_preserves_store(
    runtime, monkeypatch
):
    request = await make_request(runtime, "trusted", trusted_flush_interval=300)
    plugin = request.app.state.auth_plugin
    await plugin.resolve_identity(
        request,
        api_key="root",
        x_openviking_account="acme",
        x_openviking_user="bob",
    )
    entered = asyncio.Event()
    original = runtime.ensure_trusted_identities

    async def blocked_batch(identities):
        entered.set()
        await asyncio.Future()

    monkeypatch.setattr(runtime, "ensure_trusted_identities", blocked_batch)
    flush = asyncio.create_task(plugin.flush_trusted_identities())
    try:
        await asyncio.wait_for(entered.wait(), timeout=2)
        flush.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(flush, timeout=2)
    finally:
        if not flush.done():
            flush.cancel()
            await asyncio.gather(flush, return_exceptions=True)
        monkeypatch.setattr(runtime, "ensure_trusted_identities", original)
        await asyncio.wait_for(plugin.shutdown(), timeout=2)
    assert await runtime.has_user("acme", "bob")
    assert await runtime.get_registered_user_role("acme", "alice") == Role.ADMIN


@pytest.mark.parametrize(
    "mode,custom", [("oidc", False), ("oidc", True), ("ldap", False), ("ldap", True)]
)
async def test_builtin_external_mapping_preserves_identity_and_user_role(
    runtime, mode, custom, monkeypatch
):
    from openviking.server.auth.identity_mapping import IdentityMapper
    from openviking.server.auth.ldap_config import LDAPConfig
    from openviking.server.auth.oidc_config import OIDCConfig
    from openviking.server.auth.plugins import ldap as ldap_module
    from openviking.server.auth.plugins import oidc as oidc_module

    config = (
        OIDCConfig(issuer="https://issuer.test", audience="openviking")
        if mode == "oidc"
        else LDAPConfig(host="directory.test", base_dn="dc=test")
    )
    config.identity.role.source = "fixed"
    config.identity.role.value = "root"

    if mode == "oidc":
        import time

        jwt = pytest.importorskip("jwt", minversion="2.15.1")

        from cryptography.hazmat.primitives.asymmetric import rsa

        assert oidc_module._check_jwt_available()
        plugin = oidc_module.OIDCAuthPlugin()
        signing_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        public_jwk = jwt.algorithms.RSAAlgorithm.to_jwk(signing_key.public_key(), as_dict=True)
        public_jwk.update(alg="RS256", kid="test")
        claims = {
            "iss": config.issuer,
            "aud": config.audience,
            "exp": int(time.time()) + 60,
            "sub": "alice_prod",
            "org": "Team",
            "https://openviking.example/user_id": "Alice",
        }
        expected = ("default", "alice_prod")
        if custom:
            claims["sub"] = "auth0|123"
            config.identity.account_id.source = "claim"
            config.identity.account_id.claim = "org"
            config.identity.account_id.normalize = "lowercase"
            config.identity.user_id.claim = "https://openviking.example/user_id"
            expected = ("team", "Alice")
        token = jwt.encode(claims, signing_key, algorithm="RS256", headers={"kid": "test"})
        headers = [(b"authorization", f"Bearer {token}".encode())]
        server_config = SimpleNamespace(oidc=config)
        plugin.validate_config(server_config)
        await plugin.initialize(None, None, server_config)
        plugin._jwks["test"] = jwt.PyJWK.from_dict(public_jwk)

        # Validly signed tokens must not acquire another identity through
        # implicit character replacement, including after an explicit mapping.
        invalid_claims = [
            ({config.identity.user_id.claim: value}, "user_id")
            for value in ("alice|prod", "alice_prod\n", "")
        ]
        if custom:
            invalid_claims.extend(
                ({"org": value}, "account_id") for value in ("Team|prod", "Team\n", "_system")
            )
        for changes, field in invalid_claims:
            invalid_token = jwt.encode(
                {**claims, **changes},
                signing_key,
                algorithm="RS256",
                headers={"kid": "test"},
            )
            request = await make_request(
                runtime, mode, headers=[(b"authorization", f"Bearer {invalid_token}".encode())]
            )
            request.app.state.auth_plugin = plugin
            with pytest.raises(UnauthenticatedError, match=field):
                await plugin.resolve_identity(request)
    else:
        plugin = ldap_module.LDAPAuthPlugin()
        headers = [(b"authorization", b"Basic YWxpY2U6cGFzc3dvcmQ=")]
        monkeypatch.setattr(ldap_module, "LDAP_AVAILABLE", True)
        monkeypatch.setattr(
            plugin,
            "_authenticate_ldap",
            lambda *args: {
                "uid": [b"directory-user"],
                "dn": [b"cn=alice,ou=Team,dc=test"],
            },
        )
        expected = ("default", "directory-user")
        if custom:
            config.identity.user_id.source = "dn_attribute"
            config.identity.user_id.attribute = "cn"
            config.identity.account_id.source = "dn_attribute"
            config.identity.account_id.attribute = "ou"
            expected = ("Team", "alice")
        plugin._config = config
        plugin._mapper = IdentityMapper(config.identity)
    request = await make_request(runtime, mode, headers=headers)
    request.app.state.auth_plugin = plugin
    identity = await plugin.resolve_identity(request)
    assert (identity.account_id, identity.user_id) == expected
    assert identity.role == Role.USER
    ctx = await get_request_context(request, identity, None, None, None)
    assert ctx.role == Role.USER


@pytest.mark.parametrize(
    "configured_issuer,token_issuer,claim_changes,wrong_signature,accepted",
    [
        ("https://issuer.test/app/", "https://issuer.test/app/", {}, False, True),
        ("https://issuer.test/app", "https://issuer.test/app", {}, False, True),
        ("https://issuer.test/app/", "https://issuer.test/app", {}, False, False),
        ("https://issuer.test/app", "https://issuer.test/app/", {}, False, False),
        ("https://issuer.test/app", "https://issuer.test/app///", {}, False, False),
        ("https://issuer.test/app", "https://other.test/app", {}, False, False),
        (
            "https://issuer.test/app",
            "https://issuer.test/app",
            {"aud": "another-app"},
            False,
            False,
        ),
        ("https://issuer.test/app", "https://issuer.test/app", {"exp": 1}, False, False),
        ("https://issuer.test/app", "https://issuer.test/app", {"at_hash": "test"}, False, False),
        ("https://issuer.test/app", "https://issuer.test/app", {}, True, False),
    ],
)
async def test_oidc_authenticates_jwks_signed_tokens(
    configured_issuer, token_issuer, claim_changes, wrong_signature, accepted, monkeypatch
):
    import time

    import httpx

    jwt = pytest.importorskip("jwt", minversion="2.15.1")

    from cryptography.hazmat.primitives.asymmetric import rsa

    from openviking.server.auth.oidc_config import OIDCConfig
    from openviking.server.auth.plugins import oidc as oidc_module

    assert oidc_module._check_jwt_available()
    plugin = oidc_module.OIDCAuthPlugin()
    config = SimpleNamespace(oidc=OIDCConfig(issuer=configured_issuer, client_id="openviking"))
    plugin.validate_config(config)
    await plugin.initialize(None, None, config)
    signing_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public_jwk = jwt.algorithms.RSAAlgorithm.to_jwk(signing_key.public_key(), as_dict=True)
    public_jwk.update(alg="RS256", kid="test")

    def idp_response(request):
        if str(request.url) == "https://issuer.test/app/.well-known/openid-configuration":
            return httpx.Response(
                200, json={"issuer": configured_issuer, "jwks_uri": "https://issuer.test/keys"}
            )
        assert str(request.url) == "https://issuer.test/keys"
        return httpx.Response(200, json={"keys": [public_jwk]})

    client_class = httpx.AsyncClient
    monkeypatch.setattr(
        oidc_module.httpx,
        "AsyncClient",
        lambda **kwargs: client_class(transport=httpx.MockTransport(idp_response), **kwargs),
    )
    token = jwt.encode(
        {
            "iss": token_issuer,
            "aud": "openviking",
            "sub": "user-1",
            "exp": int(time.time()) + 60,
            **claim_changes,
        },
        rsa.generate_private_key(public_exponent=65537, key_size=2048)
        if wrong_signature
        else signing_key,
        algorithm="RS256",
        headers={"kid": "test"},
    )
    request = Request({"type": "http", "headers": [(b"authorization", f"Bearer {token}".encode())]})
    if accepted:
        identity = await plugin.resolve_identity(request)
        assert (identity.account_id, identity.user_id, identity.role) == (
            "default",
            "user-1",
            Role.USER,
        )
    else:
        with pytest.raises(UnauthenticatedError):
            await plugin.resolve_identity(request)


async def _oidc_plugin_serving_one_jwk(monkeypatch, public_jwk):
    """Build an OIDC plugin whose discovery and JWKS endpoints serve one key."""
    import httpx

    from openviking.server.auth.oidc_config import OIDCConfig
    from openviking.server.auth.plugins import oidc as oidc_module

    plugin = oidc_module.OIDCAuthPlugin()
    config = SimpleNamespace(oidc=OIDCConfig(issuer="https://issuer.test", client_id="openviking"))
    plugin.validate_config(config)
    await plugin.initialize(None, None, config)

    def idp_response(request):
        if str(request.url) == "https://issuer.test/.well-known/openid-configuration":
            return httpx.Response(
                200,
                json={"issuer": "https://issuer.test", "jwks_uri": "https://issuer.test/keys"},
            )
        assert str(request.url) == "https://issuer.test/keys"
        return httpx.Response(200, json={"keys": [public_jwk]})

    client_class = httpx.AsyncClient
    monkeypatch.setattr(
        oidc_module.httpx,
        "AsyncClient",
        lambda **kwargs: client_class(transport=httpx.MockTransport(idp_response), **kwargs),
    )
    return plugin


def _oidc_test_token(jwt, signing_key, *, kid="test"):
    import time

    return jwt.encode(
        {
            "iss": "https://issuer.test",
            "aud": "openviking",
            "sub": "user-1",
            "exp": int(time.time()) + 60,
        },
        signing_key,
        algorithm="RS256",
        headers={"kid": kid},
    )


async def test_oidc_accepts_jwks_key_without_declared_alg(monkeypatch):
    """A JWK's ``alg`` member is optional (RFC 7517 section 4.4).

    Providers that omit it still publish a usable signing key: the algorithm
    must be inferred from the key type instead of discarding the key.
    """
    jwt = pytest.importorskip("jwt", minversion="2.15.1")

    from cryptography.hazmat.primitives.asymmetric import rsa

    from openviking.server.auth.plugins import oidc as oidc_module

    assert oidc_module._check_jwt_available()
    signing_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public_jwk = jwt.algorithms.RSAAlgorithm.to_jwk(signing_key.public_key(), as_dict=True)
    public_jwk["kid"] = "test"
    assert "alg" not in public_jwk

    plugin = await _oidc_plugin_serving_one_jwk(monkeypatch, public_jwk)
    token = _oidc_test_token(jwt, signing_key)
    request = Request({"type": "http", "headers": [(b"authorization", f"Bearer {token}".encode())]})
    identity = await plugin.resolve_identity(request)
    assert (identity.account_id, identity.user_id, identity.role) == (
        "default",
        "user-1",
        Role.USER,
    )


async def test_oidc_rejects_jwks_key_with_unsupported_declared_alg(monkeypatch):
    """A key that declares an algorithm this plugin cannot verify stays rejected."""
    jwt = pytest.importorskip("jwt", minversion="2.15.1")

    from cryptography.hazmat.primitives.asymmetric import rsa

    from openviking.server.auth.plugins import oidc as oidc_module

    assert oidc_module._check_jwt_available()
    signing_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public_jwk = jwt.algorithms.RSAAlgorithm.to_jwk(signing_key.public_key(), as_dict=True)
    public_jwk.update(kid="test", alg="PS256")

    plugin = await _oidc_plugin_serving_one_jwk(monkeypatch, public_jwk)
    token = _oidc_test_token(jwt, signing_key)
    request = Request({"type": "http", "headers": [(b"authorization", f"Bearer {token}".encode())]})
    with pytest.raises(UnauthenticatedError, match="Unknown key ID"):
        await plugin.resolve_identity(request)


@pytest.mark.parametrize("role", ["root", "unknown"])
async def test_snapshot_cannot_bypass_main_registered_role_validation(role):
    store = AsyncMock(spec=AccountStore)
    store.get_auth_snapshot.return_value = {
        "account_id": "acme",
        "user_id": "alice",
        "role": role,
        "group_ids": (),
    }
    manager = APIKeyManager("root-key", store)
    with pytest.raises(UnauthenticatedError, match="invalid role"):
        await manager.resolve_identity(generate_api_key("acme", "alice"))


async def test_snapshot_accepts_a_registered_custom_role(monkeypatch):
    monkeypatch.setitem(
        Role._TOKEN_ROLE_ALLOWLIST, "snapshot-reviewer", frozenset({"snapshot-reviewer"})
    )
    store = AsyncMock(spec=AccountStore)
    store.get_auth_snapshot.return_value = {
        "account_id": "acme",
        "user_id": "alice",
        "role": "snapshot-reviewer",
        "group_ids": (),
    }
    identity = await APIKeyManager("root-key", store).resolve_identity(
        generate_api_key("acme", "alice")
    )
    assert identity.role == "snapshot-reviewer"
    assert identity.group_ids == ()
