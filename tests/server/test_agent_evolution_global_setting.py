# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
import pytest_asyncio
from pydantic import ValidationError

from openviking.config.scope import ConfigScope
from openviking.pyagfs import AGFSNotFoundError
from openviking.server.app import create_app
from openviking.server.auth.plugins import DevAuthPlugin
from openviking.server.config import AgentEvolutionConfig, ServerConfig, UserConfig
from openviking.server.dependencies import set_service
from openviking.server.identity import RequestContext, Role
from openviking.service.core import OpenVikingService
from openviking.service.session.service import SessionService
from openviking.session import Session
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.open_viking_config import OpenVikingConfig


class _FakeAGFS:
    def __init__(self):
        self.files: dict[str, bytes] = {}

    def read(self, path, ctx=None):
        del ctx
        if path not in self.files:
            raise AGFSNotFoundError(path)
        return self.files[path]

    async def read_async(self, path, offset=0, size=-1, stream=False, *, ctx=None):
        del offset, size, stream
        return self.read(path, ctx=ctx)

    def write(self, path, data, ctx=None):
        del ctx
        self.files[path] = bytes(data)
        return path

    async def write_async(self, path, data, max_retries=3, *, ctx=None):
        del max_retries
        self.write(path, data, ctx=ctx)
        return f"Written {len(bytes(data))} bytes"

    def mv(self, old_path, new_path, ctx=None):
        del ctx
        self.files[new_path] = self.files.pop(old_path)
        return {}

    async def mv_async(self, old_path, new_path, *, ctx=None):
        return self.mv(old_path, new_path, ctx=ctx)

    def ensure_parent_dirs(self, path, ctx=None):
        del path
        del ctx
        return {}

    async def ensure_parent_dirs_async(self, path, mode="755", *, ctx=None):
        del path, mode, ctx
        return {"message": "parent directories ensured"}

    def rm(self, path, ctx=None):
        del ctx
        self.files.pop(path, None)
        return {}

    async def rm_async(self, path, recursive=False, force=True, *, ctx=None):
        del recursive, force
        return self.rm(path, ctx=ctx)

    async def pathlock_acquire_batch_async(self, *args):
        return {"lease_ref": "test-lease"}

    def pathlock_release(self, ctx, lease):
        del ctx
        del lease

    async def pathlock_release_async(self, ctx, lease):
        self.pathlock_release(ctx, lease)


class _FakeRuntimeConfig:
    def __init__(self):
        self.values = {}

    async def get_account(self, account_id: str, field: str):
        return self.values.get((account_id, field))


class _FakeApiKeyManager:
    """Minimal admin-gate stand-in."""

    def __init__(self, account_ids):
        self._account_ids = list(account_ids)

    async def get_account(self, account_id):
        if account_id not in self._account_ids:
            return None
        return {"account_id": account_id, "status": "active"}

    async def list_accounts(self):
        return [{"account_id": aid} for aid in self._account_ids]


@pytest.fixture
def fake_viking_fs():
    return SimpleNamespace(agfs=_FakeAGFS())


@pytest_asyncio.fixture
async def settings_http(fake_viking_fs, monkeypatch):
    monkeypatch.setattr(
        "openviking.server.routers.admin.get_openviking_config",
        lambda: SimpleNamespace(default_account="default"),
    )
    from openviking.config.binding import manager_over_source
    from openviking.config.source import MemoryConfigSource
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton

    OpenVikingConfigSingleton.reset_instance()
    OpenVikingConfigSingleton.initialize(
        config_dict={
            "embedding": {
                "dense": {
                    "provider": "openai",
                    "model": "test-embedder",
                    "api_key": "test-key",
                    "dimension": 1024,
                }
            },
        }
    )

    source = MemoryConfigSource()
    runtime_config = manager_over_source(source)
    await runtime_config.initialize()
    sessions = SessionService(viking_fs=fake_viking_fs)
    sessions.set_runtime_config_manager(runtime_config)
    service = SimpleNamespace(
        sessions=sessions,
        viking_fs=fake_viking_fs,
        runtime_config_manager=runtime_config,
    )
    app = create_app(config=ServerConfig(), service=service)
    set_service(service)
    app.state.auth_plugin = DevAuthPlugin()
    # Admin routes gate on a present APIKeyManager; DevAuthPlugin resolves ROOT
    # but leaves it None, so provide a stand-in that reports the default account.
    app.state.api_key_manager = _FakeApiKeyManager(["default"])
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        yield client, service
    OpenVikingConfigSingleton.reset_instance()


async def test_server_agent_evolution_updates_initialized_runtime_baseline():
    from openviking.config.binding import manager_over_source
    from openviking.config.source import MemoryConfigSource
    from openviking_cli.utils.config import set_openviking_config
    from openviking_cli.utils.config.open_viking_config import (
        OpenVikingConfig,
        OpenVikingConfigSingleton,
    )

    base = OpenVikingConfig.from_dict({})
    set_openviking_config(base)
    manager = manager_over_source(MemoryConfigSource(), base_config=base)
    await manager.initialize()
    service = object.__new__(OpenVikingService)
    service._config = base
    service._runtime_config_manager = manager
    service._session_service = SessionService()
    enabled = ServerConfig.model_validate({"agent_evolution": {"enabled": True}})
    service.set_agent_evolution_config(enabled.agent_evolution)
    try:
        assert (await manager.get_account("default", "agent_evolution")).enabled is False
        assert await service.sessions.get_agent_evolution_enabled("default") is True
        await service.apply_agent_evolution_config()
        assert (await manager.get_account("default", "agent_evolution")).enabled is True
    finally:
        OpenVikingConfigSingleton.reset_instance()


def test_server_default_memory_policy_is_configured_on_session_service(fake_viking_fs, monkeypatch):
    monkeypatch.setattr(
        "openviking.service.session.service.get_default_registry",
        lambda: SimpleNamespace(list_names=lambda **_: ["profile"]),
    )
    monkeypatch.setattr(
        "openviking.server.app.get_openviking_config",
        lambda: OpenVikingConfig(),
    )
    sessions = SessionService(viking_fs=fake_viking_fs)
    service = SimpleNamespace(sessions=sessions)
    config = ServerConfig(
        user_config_defaults=UserConfig(memory_policy={"memory_types": ["profile"]})
    )

    create_app(config=config, service=service)

    assert sessions._default_user_memory_policy == {
        "self": {"enabled": True},
        "peer": {"enabled": True},
        "memory_types": ["profile"],
        "working_memory": {"enabled": False},
    }


async def test_auto_commit_defaults_apply_to_new_sessions(fake_viking_fs, monkeypatch):
    ov_config = OpenVikingConfig()
    monkeypatch.setattr("openviking.server.app.get_openviking_config", lambda: ov_config)
    with pytest.raises(ValidationError, match="must be 0 or at least 300"):
        ServerConfig(user_config_defaults={"auto_commit_policy": {"idle_timeout_seconds": 299}})
    sessions = SessionService(viking_fs=fake_viking_fs)
    config = ServerConfig(
        user_config_defaults={"auto_commit_policy": {"idle_timeout_seconds": 300}}
    )
    create_app(
        config=config,
        service=SimpleNamespace(sessions=sessions),
    )
    expected = config.user_config_defaults.auto_commit_policy

    session = SimpleNamespace(
        meta=SimpleNamespace(auto_commit_policy=None),
        exists=AsyncMock(return_value=False),
        ensure_exists=AsyncMock(),
        load=AsyncMock(),
    )
    monkeypatch.setattr(sessions, "session", lambda *_args, **_kwargs: session)
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)

    await sessions.create(ctx, "created")
    assert session.meta.auto_commit_policy == expected

    session.meta.auto_commit_policy = None
    await sessions.get("auto-created", ctx, auto_create=True)
    assert session.meta.auto_commit_policy == expected


async def test_existing_session_observes_updated_account_value(fake_viking_fs):
    runtime_config = _FakeRuntimeConfig()
    service = SessionService(viking_fs=fake_viking_fs)
    service.set_agent_evolution_config(AgentEvolutionConfig(enabled=False))
    service.set_runtime_config_manager(runtime_config)
    session = service.session(
        RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    )

    runtime_config.values[("default", "agent_evolution")] = SimpleNamespace(enabled=True)

    assert await session._agent_evolution_enabled_provider() is True


def test_session_positional_usage_reporter_remains_compatible():
    reporter = object()

    session = Session(
        object(),
        None,
        None,
        None,
        None,
        "session-id",
        None,
        8000,
        None,
        True,
        reporter,
    )

    assert session._usage_reporter is reporter
    assert session._agent_evolution_enabled_provider is None


async def test_legacy_account_settings_preserves_null_and_empty_object_semantics(
    settings_http,
):
    client, _ = settings_http
    enabled = await client.patch(
        "/api/v1/admin/accounts/default/settings",
        json={
            "agent_evolution": {"enabled": True},
            "acl": {"enabled": True},
        },
    )
    assert enabled.status_code == 200, enabled.text

    unchanged = await client.patch(
        "/api/v1/admin/accounts/default/settings",
        json={"agent_evolution": None, "acl": None},
    )
    assert unchanged.status_code == 200, unchanged.text
    assert unchanged.json()["result"]["overrides"] == {
        "agent_evolution": {"enabled": True},
        "acl": {"enabled": True},
    }

    disabled = await client.patch(
        "/api/v1/admin/accounts/default/settings",
        json={"acl": {}},
    )
    assert disabled.status_code == 200, disabled.text
    assert disabled.json()["result"]["overrides"]["acl"] == {"enabled": False}


async def test_account_configuration_exposes_three_state_layer(settings_http):
    client, _ = settings_http

    updated = await client.patch(
        "/api/v1/admin/accounts/default/configuration",
        json={
            "settings": {
                "github": {"token": "account-token"},
                "acl": {"enabled": True},
            }
        },
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["result"] == {
        "account_id": "default",
        "settings": {
            "github": {"token": "account-token"},
            "acl": {"enabled": True},
            "agent_evolution": {"enabled": False},
        },
    }

    removed = await client.patch(
        "/api/v1/admin/accounts/default/configuration",
        json={"settings": {"acl": None}},
    )
    assert removed.status_code == 200, removed.text
    assert removed.json()["result"]["settings"] == {
        "github": {"token": "account-token"},
        "agent_evolution": {"enabled": False},
    }

    from openviking.server.auth import get_request_context

    url = "/api/v1/admin/accounts/default/configuration"
    model_settings = {
        "vlm": {
            "model": "account-model",
            "credentials": [{"provider": "openai", "api_key": "account-key"}],
        }
    }
    root_updated = await client.patch(url, json={"settings": model_settings})
    assert root_updated.status_code == 200, root_updated.text
    assert root_updated.json()["result"]["settings"]["vlm"] == model_settings["vlm"]

    admin = RequestContext(user=UserIdentifier("default", "admin"), role=Role.ADMIN)
    app = client._transport.app
    app.dependency_overrides[get_request_context] = lambda: admin
    try:
        visible = await client.get(url)
        assert visible.status_code == 200, visible.text
        assert visible.json()["result"]["settings"] == {
            "github": {"token": "account-token"},
            "agent_evolution": {"enabled": False},
        }
        denied = await client.patch(
            url, json={"settings": {"vlm": None, "embedding": {"max_retries": 5}}}
        )
        assert denied.status_code == 403, denied.text
    finally:
        app.dependency_overrides.pop(get_request_context)
    assert (await client.get(url)).json()["result"]["settings"] == root_updated.json()["result"][
        "settings"
    ]


async def test_cluster_agent_evolution_override_is_account_fallback(settings_http):
    client, service = settings_http
    url = "/api/v1/admin/accounts/default/configuration"
    assert (await client.get(url)).json()["result"]["settings"]["agent_evolution"] == {
        "enabled": False
    }

    updated = await client.patch(
        "/api/v1/admin/configuration",
        json={"settings": {"agent_evolution": {"enabled": True}}},
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["result"]["settings"] == {"agent_evolution": {"enabled": True}}
    assert await service.sessions.get_agent_evolution_enabled("default")
    assert (await client.get(url)).json()["result"]["settings"]["agent_evolution"] == {
        "enabled": True
    }

    disabled = await client.patch(url, json={"settings": {"agent_evolution": {"enabled": False}}})
    assert disabled.status_code == 200, disabled.text
    assert disabled.json()["result"]["settings"]["agent_evolution"] == {"enabled": False}
    assert not await service.sessions.get_agent_evolution_enabled("default")

    reset = await client.patch(url, json={"settings": {"agent_evolution": None}})
    assert reset.status_code == 200, reset.text
    assert reset.json()["result"]["settings"]["agent_evolution"] == {"enabled": True}
    assert await service.sessions.get_agent_evolution_enabled("default")
    assert await service.runtime_config_manager.get_settings(ConfigScope.account("default")) == {}


async def test_legacy_admin_configuration_routes_are_deprecated(settings_http):
    client, _ = settings_http
    schema = client._transport.app.openapi()

    assert schema["paths"]["/api/v1/admin/agent-evolution"]["get"]["deprecated"]
    assert schema["paths"]["/api/v1/admin/agent-evolution"]["put"]["deprecated"]
    legacy = schema["paths"]["/api/v1/admin/accounts/{account_id}/settings"]
    assert legacy["get"]["deprecated"]
    assert legacy["patch"]["deprecated"]
    assert not schema["paths"]["/api/v1/admin/accounts/{account_id}/configuration"]["patch"].get(
        "deprecated", False
    )
    assert "/api/v1/admin/configuration" in schema["paths"]
    assert "/api/v1/admin/settings" not in schema["paths"]


async def test_account_configuration_rejects_non_allowlisted_fields(
    settings_http,
):
    client, _ = settings_http
    response = await client.patch(
        "/api/v1/admin/accounts/default/configuration",
        json={"settings": {"root_api_key": "not-allowed"}},
    )

    assert response.status_code == 400
    error = response.json()["error"]
    assert error["code"] == "INVALID_ARGUMENT"
    assert "root_api_key" in error["message"]


async def test_agent_evolution_endpoint_keeps_name_and_uses_account_settings(
    settings_http,
):
    client, service = settings_http
    updated = await client.put(
        "/api/v1/admin/agent-evolution",
        json={"enabled": True},
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["result"] == {
        "enabled": True,
        "account_id": "default",
    }

    response = await client.get("/api/v1/admin/agent-evolution")

    assert response.status_code == 200, response.text
    assert response.json()["result"]["enabled"] is True
    assert (await service.runtime_config_manager.get_account("default", "agent_evolution")).enabled


def test_deprecated_user_agent_evolution_config_is_not_persisted():
    config = UserConfig.model_validate({"agent_evolution": {"enabled": True}})

    assert config.agent_evolution.enabled is True
    assert "agent_evolution" not in config.model_dump(exclude_none=True)
