# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Tests for Admin API endpoints (openviking/server/routers/admin.py)."""

import asyncio
import hashlib
import json
import threading
import uuid
from contextlib import asynccontextmanager
from copy import deepcopy
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
import pytest_asyncio
import yaml
from fastapi import FastAPI
from fastapi import Request as FastAPIRequest
from fastapi.responses import JSONResponse

from openviking.config.binding import manager_over_source
from openviking.config.source import FileConfigSource, MemoryConfigSource
from openviking.pyagfs.exceptions import AGFSNotFoundError
from openviking.server.app import create_app
from openviking.server.config import ServerConfig, UserConfig
from openviking.server.dependencies import set_service
from openviking.server.identity import RequestContext, Role
from openviking.server.models import ERROR_CODE_TO_HTTP_STATUS, ErrorInfo, Response
from openviking.server.store_assembly import build_api_key_manager
from openviking.server.user_config import (
    read_user_config,
    user_config_backup_uri,
    user_config_uri,
)
from openviking.service.core import OpenVikingService
from openviking.service.deletion.service import DeletionService, setup_deletion
from openviking.service.task.store_base import SYSTEM_TASK_ACCOUNT_ID, SYSTEM_TASK_USER_ID
from openviking.service.task.tracker import get_task_tracker
from openviking.service.task.work_index import (
    TaskWorkRejected,
    bind_task_context,
)
from openviking.session.memory.account_templates import (
    EDITABLE_MEMORY_TEMPLATE_FIELDS,
    account_memory_template_path,
    legacy_account_memory_template_path,
    memory_template_data,
    resolve_account_memory_registry,
)
from openviking.session.memory.extract_loop import ExtractLoop
from openviking.session.memory.memory_isolation_handler import MemoryIsolationHandler
from openviking.session.memory.memory_type_registry import MemoryTypeRegistry, get_default_registry
from openviking.session.memory.patch_merge_context_provider import PatchMergeContextProvider
from openviking.session.memory.session_extract_context_provider import SessionExtractContextProvider
from openviking_cli.exceptions import FailedPreconditionError, OpenVikingError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config import get_openviking_config


def _uid() -> str:
    return f"acme_{uuid.uuid4().hex[:8]}"


def _seed_secret(user_id: str, seed: str) -> str:
    return hashlib.sha256(f"{user_id}\0{seed}".encode("utf-8")).hexdigest()


ROOT_KEY = "admin-api-test-root-key-abcdef1234567890ab"


class _FakeAGFS:
    def __init__(self):
        self._files = {}
        self._dirs = {"/", "/local"}
        self.write_contexts = {}

    def read(self, path, **_kwargs):
        if path not in self._files:
            raise AGFSNotFoundError(path)
        return self._files[path]

    def stat(self, path, **_kwargs):
        content = self.read(path)
        return {"size": len(content), "modTime": hash(content)}

    def write(self, path, content, **_kwargs):
        self.ensure_parent_dirs(path)
        self._files[path] = content
        self.write_contexts[path] = _kwargs.get("ctx")

    def mv(self, old_path, new_path, **_kwargs):
        self._files[new_path] = self._files.pop(old_path)

    def rm(self, path, **_kwargs):
        self._files.pop(path, None)

    def mkdir(self, path, **_kwargs):
        self._dirs.add(path)

    def ensure_parent_dirs(self, path, **_kwargs):
        parent = path.rsplit("/", 1)[0]
        if not parent:
            return
        current = ""
        for part in [part for part in parent.strip("/").split("/") if part]:
            current = f"{current}/{part}" if current else f"/{part}"
            self._dirs.add(current)

    def pathlock_acquire_exact(self, ctx, path, timeout_secs=0.0, owner_lease_ref=None):
        return {"lease_ref": f"test:{path}"}

    async def pathlock_acquire_batch_async(self, ctx, requests, *args):
        return self.pathlock_acquire_exact(ctx, requests[0]["path"], *args)

    def pathlock_release(self, ctx, lease):
        return None


class _FakeVikingFS:
    def __init__(self):
        self.agfs = _FakeAGFS()
        self.files = {}
        self.writes = []
        self.write_leases = []

    async def read_file(self, uri, **_kwargs):
        if uri not in self.files:
            raise FileNotFoundError(uri)
        return self.files[uri]

    async def _ensure_access(self, uri, ctx, *, action):
        return None

    async def write_file(self, uri, content, **kwargs):
        self.writes.append(uri)
        self.write_leases.append(kwargs.get("lease_ref"))
        self.files[uri] = content

    async def rm(self, uri, **_kwargs):
        self.files.pop(uri, None)


class _FakeService:
    def __init__(self):
        self.viking_fs = _FakeVikingFS()
        self.sessions = self
        self.runtime_config_manager = manager_over_source(MemoryConfigSource())
        self.account_lease = {"lease_ref": "account-provisioning"}
        self.account_lock_events = []
        self.workspace_leases = []

    async def get_agent_evolution_enabled(self, account_id):
        del account_id
        return True

    async def initialize_account_directories(self, ctx):
        return None

    async def initialize_user_directories(self, ctx):
        return None

    @asynccontextmanager
    async def account_workspace_lock(self, ctx):
        self.account_lock_events.append(("acquire", ctx.account_id))
        try:
            yield self.account_lease
        finally:
            self.account_lock_events.append(("release", ctx.account_id))

    async def initialize_account_workspace(self, ctx, *, lease_ref=None):
        self.workspace_leases.append(lease_ref)
        return None


def _build_lightweight_admin_test_app() -> FastAPI:
    from openviking.server.auth.plugins import ApiKeyAuthPlugin
    from openviking.server.auth.registry import get_registry
    from openviking.server.routers import admin as admin_router

    app = FastAPI()
    from openviking.server.restart import RestartController

    app.state.restart_controller = RestartController()
    app.state.config = ServerConfig(root_api_key=ROOT_KEY)
    fake_service = _FakeService()
    app.state.fake_service = fake_service
    set_service(fake_service)

    @app.exception_handler(OpenVikingError)
    async def openviking_error_handler(request: FastAPIRequest, exc: OpenVikingError):
        http_status = ERROR_CODE_TO_HTTP_STATUS.get(exc.code, 500)
        return JSONResponse(
            status_code=http_status,
            content=Response(
                status="error",
                error=ErrorInfo(code=exc.code, message=exc.message, details=exc.details),
            ).model_dump(),
        )

    manager = build_api_key_manager(root_key=ROOT_KEY, viking_fs=fake_service.viking_fs)
    app.state.api_key_manager = manager

    # Set auth plugin (lifespan not triggered in ASGI tests)
    registry = get_registry()
    if registry.get("api_key") is None:
        registry.register(ApiKeyAuthPlugin)
    app.state.auth_plugin = registry.get("api_key")()
    app.state.auth_plugin._api_key_manager = manager

    app.include_router(admin_router.router)
    return app


@pytest_asyncio.fixture(scope="function")
async def lightweight_admin_app(monkeypatch):
    app = _build_lightweight_admin_test_app()
    await app.state.fake_service.runtime_config_manager.initialize()
    await app.state.api_key_manager.load()
    return app


@pytest_asyncio.fixture(scope="function")
async def lightweight_admin_client(lightweight_admin_app):
    transport = httpx.ASGITransport(app=lightweight_admin_app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as c:
        yield c


@pytest.mark.parametrize("user_id", ["agent", ".sync_log.json"])
async def test_admin_frozen_files_reach_native_fs_and_background(
    admin_app, admin_service, admin_client, monkeypatch, user_id
):
    import openviking.privacy.data_policy as data_policy
    from openviking_cli.exceptions import PermissionDeniedError

    account_id = _uid()
    manager = admin_app.state.api_key_manager
    admin_key = await manager.create_account(account_id, "admin")
    user_key = await manager.register_user(account_id, user_id)
    other_key = await manager.create_account(_uid(), "admin")
    fs = admin_service.viking_fs
    manager.bind_data_policy_service(admin_service.privacy_configs.data_policies)
    user = UserIdentifier(account_id, user_id)
    uri = f"viking://user/{user_id}/skills/example/SKILL.md"
    await fs.write_file(uri, "original", ctx=RequestContext(user, Role.USER))
    with monkeypatch.context() as patch:
        refresh = AsyncMock(side_effect=OSError("account metadata unavailable"))
        patch.setattr(manager._store, "get_frozen_files", refresh)
        await fs.write_file(uri, "original", ctx=RequestContext(user, Role.USER))
        refresh.assert_not_awaited()
        patch.setattr(data_policy, "monotonic", lambda: float("inf"))
        with pytest.raises(OSError, match="account metadata unavailable"):
            await fs.write_file(uri, "replacement", ctx=RequestContext(user, Role.USER))
        assert await fs.read_file(uri, ctx=RequestContext(user, Role.USER)) == "original"
    url = f"/api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file"
    result = await admin_client.put(
        url,
        headers={"X-API-Key": admin_key},
        json={"path": "skills/example/SKILL.md", "frozen": True},
    )
    assert result.status_code == 200, result.text
    status = await admin_client.get(
        url, headers={"X-API-Key": admin_key}, params={"path": "skills/example/SKILL.md"}
    )
    assert status.json()["result"]["frozen"] is True
    assert set(status.json()["result"]) == {"account_id", "user_id", "path", "frozen"}
    assert await manager.list_frozen_files(account_id) == {user_id: (uri,)}
    admin_ctx = RequestContext(UserIdentifier(account_id, "admin"), Role.ROOT)
    with pytest.raises(PermissionDeniedError):
        await fs.write_file(uri, "replacement", ctx=admin_ctx)
    with pytest.raises(PermissionDeniedError):
        await fs._ensure_file_changes_allowed(["viking://user"], admin_ctx, recursive=True)
    status = await admin_client.get(
        url, headers={"X-API-Key": admin_key}, params={"path": "skills/example/skill.md"}
    )
    assert status.json()["result"]["frozen"] is False
    for key in (user_key, other_key):
        denied = await admin_client.put(
            url,
            headers={"X-API-Key": key},
            json={"path": "skills/example/SKILL.md", "frozen": False},
        )
        assert denied.status_code == 403
    for role in (Role.USER, Role.ROOT):
        with pytest.raises(PermissionDeniedError):
            await fs.write_file(uri, "replacement", ctx=RequestContext(user, role))
    with pytest.raises(PermissionDeniedError):
        await fs.rm(
            f"viking://user/{user_id}/skills", recursive=True, ctx=RequestContext(user, Role.USER)
        )
    with pytest.raises(PermissionDeniedError):
        await fs.mv(
            f"viking://user/{user_id}/skills/example",
            f"viking://user/{user_id}/skills/moved",
            ctx=RequestContext(user, Role.USER),
        )
    assert await fs.read_file(uri, ctx=RequestContext(user, Role.USER)) == "original"
    with pytest.raises(PermissionDeniedError):
        await fs.read_file(uri, ctx=RequestContext(UserIdentifier(account_id, "admin"), Role.ADMIN))
    result = await admin_client.put(
        url,
        headers={"X-API-Key": admin_key},
        json={"path": "skills/example/SKILL.md", "frozen": False},
    )
    assert result.status_code == 200, result.text
    await fs.write_file(uri, "updated", ctx=RequestContext(user, Role.USER))
    assert await fs.read_file(uri, ctx=RequestContext(user, Role.USER)) == "updated"


@pytest_asyncio.fixture(scope="function")
async def admin_service(service):
    """Use the shared service fixture with local fake models."""
    yield service


@pytest_asyncio.fixture(scope="function")
async def admin_app(admin_service):
    from openviking.server.auth.plugins import ApiKeyAuthPlugin
    from openviking.server.auth.registry import get_registry

    config = ServerConfig(root_api_key=ROOT_KEY)
    app = create_app(config=config, service=admin_service)
    set_service(admin_service)

    manager = build_api_key_manager(root_key=ROOT_KEY, viking_fs=admin_service.viking_fs)
    await manager.load()
    manager.bind_data_policy_service(admin_service.privacy_configs.data_policies)
    app.state.api_key_manager = manager
    app.state.deletion_service = await setup_deletion(
        service=admin_service,
        manager=manager,
    )

    # Set auth plugin (lifespan not triggered in ASGI tests)
    registry = get_registry()
    if registry.get("api_key") is None:
        registry.register(ApiKeyAuthPlugin)
    app.state.auth_plugin = registry.get("api_key")()
    app.state.auth_plugin._api_key_manager = manager

    return app


@pytest_asyncio.fixture(scope="function")
async def admin_client(admin_app):
    transport = httpx.ASGITransport(app=admin_app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as c:
        yield c


def root_headers():
    return {"X-API-Key": ROOT_KEY}


def trusted_headers(
    *,
    account: str,
    user: str,
    include_api_key: bool = False,
):
    headers = {
        "X-OpenViking-Account": account,
        "X-OpenViking-User": user,
    }
    if include_api_key:
        headers["X-API-Key"] = ROOT_KEY
    return headers


async def _agfs_exists(service: OpenVikingService, path: str) -> bool:
    try:
        await service.viking_fs._async_agfs.stat(path)
    except Exception:
        return False
    return True


async def _agfs_mkdirp(service: OpenVikingService, path: str) -> None:
    parts = [part for part in path.strip("/").split("/") if part]
    current = ""
    for part in parts:
        current = f"{current}/{part}" if current else f"/{part}"
        if await _agfs_exists(service, current):
            continue
        await service.viking_fs._async_agfs.mkdir(current)


async def _agfs_write(service: OpenVikingService, path: str, content: str) -> None:
    await _agfs_mkdirp(service, path.rsplit("/", 1)[0])
    await service.viking_fs._async_agfs.write(path, content.encode("utf-8"))


async def _wait_for_task(client: httpx.AsyncClient, task_id: str) -> dict:
    # Budget ~30s: recursive AGFS cleanup can take a couple of seconds, and the
    # original 1s budget was too tight on slower backends/interpreters.
    for _ in range(600):
        resp = await client.get(f"/api/v1/tasks/{task_id}", headers=root_headers())
        assert resp.status_code == 200
        task = resp.json()["result"]
        if task["status"] in {"completed", "failed"}:
            return task
        await asyncio.sleep(0.05)
    raise AssertionError(f"Task {task_id} did not finish")


# ---- Account CRUD ----


async def test_delete_account_files_disables_automatic_pathlock(monkeypatch):
    """Account cleanup must bypass the deleted tree's automatic PathLock."""
    path = "/local/account-to-delete"
    agfs = Mock()
    agfs.rm = AsyncMock()
    agfs.stat = AsyncMock(side_effect=AGFSNotFoundError(path))
    service = Mock()
    service.viking_fs._async_agfs = agfs
    deletion = DeletionService(
        service=service,
        manager=Mock(),
        service_loop=asyncio.get_running_loop(),
    )

    await deletion._delete_account_files("account-to-delete")

    agfs.rm.assert_awaited_once_with(path, recursive=True, auto_pathlock=False)
    service.viking_fs._read_cache.invalidate_prefix.assert_called_once_with(path)


async def test_delete_account_files_clears_cache_after_partial_failure():
    agfs = Mock()
    agfs.rm = AsyncMock(side_effect=RuntimeError("rm failed after partial mutation"))
    service = Mock()
    service.viking_fs._async_agfs = agfs
    deletion = DeletionService(
        service=service,
        manager=Mock(),
        service_loop=asyncio.get_running_loop(),
    )

    with pytest.raises(RuntimeError, match="partial mutation"):
        await deletion._delete_account_files("account-to-delete")

    service.viking_fs._read_cache.invalidate_prefix.assert_called_once_with(
        "/local/account-to-delete"
    )


async def test_delete_account_snapshots_removes_git_storage():
    """Account cleanup drops the account's snapshot storage through the git layer."""
    agfs = Mock()
    agfs.run = AsyncMock()
    service = Mock()
    service.viking_fs._async_agfs = agfs
    deletion = DeletionService(
        service=service,
        manager=Mock(),
        service_loop=asyncio.get_running_loop(),
    )

    await deletion._delete_account_snapshots("account-to-delete")

    agfs.run.assert_awaited_once_with("git_remove_account", account="account-to-delete")


async def test_creation_guard_reads_account_store_on_service_loop():
    """Queue workers call the guard from their own loops; store reads stay on the service loop."""
    service_loop = asyncio.get_running_loop()
    lookup_loops = []

    class Store:
        async def get_deletion(self, account_id, user_id):
            lookup_loops.append(asyncio.get_running_loop())
            return None

        async def get_user(self, account_id, user_id):
            lookup_loops.append(asyncio.get_running_loop())
            return None

    deletion = DeletionService(service=Mock(), manager=Store(), service_loop=service_loop)

    blocked = await asyncio.to_thread(
        asyncio.run, deletion._creation_blocked("account", "missing-user")
    )

    assert blocked is True
    assert lookup_loops == [service_loop, service_loop]


@pytest_asyncio.fixture
async def template_account(lightweight_admin_client):
    account_id = _uid()
    response = await lightweight_admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": account_id, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    assert response.status_code == 200, response.text
    return account_id, {"X-API-Key": response.json()["result"]["user_key"]}


async def test_studio_file_configuration_permissions_revision_and_overrides(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
    tmp_path,
    monkeypatch,
):
    from openviking.config.scope import ConfigScope
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton

    account_id, admin_headers = template_account
    config_path = tmp_path / "ov.conf"
    config_path.write_text(
        json.dumps({"vlm": {"provider": "openai", "model": "gpt-4o", "api_key": "file-secret"}})
    )
    monkeypatch.setattr(OpenVikingConfigSingleton, "_config_file", config_path)
    manager = lightweight_admin_app.state.fake_service.runtime_config_manager
    await manager.patch_account(
        account_id,
        {
            "vlm": {
                "model": "override-model",
                "credentials": [{"provider": "openai", "api_key": "account-secret"}],
            }
        },
    )
    url = "/api/v1/admin/configuration"
    params = {"source": "file", "account_id": account_id}
    denied = await lightweight_admin_client.get(url, params=params, headers=admin_headers)
    assert denied.status_code == 403 and "file-secret" not in denied.text
    response = await lightweight_admin_client.get(url, params=params, headers=root_headers())
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    result = response.json()["result"]
    assert result["models"]["vlm"]["config"]["model"] == "gpt-4o"
    assert result["overrides"]["account"] == ["vlm"]
    # Persisted overrides still need reporting even outside the form's scope.
    await manager._source.update(
        ConfigScope.cluster(), lambda _: {"query_planner": {"model": "planner-override"}}
    )
    override_response = await lightweight_admin_client.get(
        url, params=params, headers=root_headers()
    )
    assert override_response.json()["result"]["overrides"]["cluster"] == ["query_planner"]
    content = json.loads(result["content"])
    content["rerank"] = {
        "provider": "jev",
        "api_key": "jev-secret",
        "mode": "choice",
        "threshold": 0,
    }
    body = {"revision": result["revision"], "content": json.dumps(content)}
    assert (
        await lightweight_admin_client.patch(
            url, params={"source": "file"}, headers=admin_headers, json=body
        )
    ).status_code == 403
    saved = await lightweight_admin_client.patch(
        url, params={"source": "file"}, headers=root_headers(), json=body
    )
    assert saved.status_code == 200, saved.text
    assert saved.json()["result"]["restart_required"]
    assert json.loads(config_path.read_text())["rerank"]["provider"] == "jev"
    assert (
        await lightweight_admin_client.patch(
            url, params={"source": "file"}, headers=root_headers(), json=body
        )
    ).status_code == 400
    settings = await manager.get_settings(ConfigScope.account(account_id))
    assert settings["vlm"]["model"] == "override-model"


@pytest.mark.parametrize("cli_host", [None, "127.0.0.1"])
async def test_studio_full_configuration_preview_and_save_are_root_only(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
    tmp_path,
    monkeypatch,
    cli_host,
):
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton

    _, admin_headers = template_account
    path = tmp_path / "startup.conf"
    server = {"port": 1933}
    if cli_host:
        server.update(host="0.0.0.0", auth_mode="trusted", root_api_key=ROOT_KEY)
        lightweight_admin_app.state.server_config_overrides = {"host": cli_host}
    path.write_text(json.dumps({"server": server, "storage": {"workspace": "/tmp/old"}}))
    monkeypatch.setattr(OpenVikingConfigSingleton, "_config_file", path)
    before = path.read_bytes()
    url = "/api/v1/admin/configuration"
    loaded = await lightweight_admin_client.get(
        url, params={"source": "file"}, headers=root_headers()
    )
    result = loaded.json()["result"]
    assert result["content"] == before.decode()
    content = json.dumps({"server": {**server, "port": 1934}, "storage": {"workspace": "/tmp/new"}})
    preview_params = {"source": "file", "dry_run": True}
    denied = await lightweight_admin_client.patch(
        url, params=preview_params, headers=admin_headers, json={"content": content}
    )
    assert denied.status_code == 403
    preview = await lightweight_admin_client.patch(
        url, params=preview_params, headers=root_headers(), json={"content": content}
    )
    assert preview.status_code == 200, preview.text
    assert preview.headers["cache-control"] == "no-store"
    assert preview.json()["result"]["content"] == content
    assert path.read_bytes() == before
    assert not path.with_name(path.name + ".studio.bak").exists()
    for params in ({"dry_run": True}, preview_params):
        rejected = await lightweight_admin_client.patch(
            url, params=params, headers=root_headers(), json={"settings": {}}
        )
        assert rejected.status_code == 400
    rejected = await lightweight_admin_client.patch(
        url, params={"dry_run": True}, headers=root_headers(), json={"content": content}
    )
    assert rejected.status_code == 400
    assert path.read_bytes() == before
    body = {"content": content, "revision": result["revision"]}
    for extra_body in (
        {"settings": {"vlm": {"timeout": 1}}},
        {**body, "settings": {"vlm": {"timeout": 1}}},
    ):
        rejected = await lightweight_admin_client.patch(
            url, params={"source": "file"}, headers=root_headers(), json=extra_body
        )
        assert rejected.status_code == 400
        assert path.read_bytes() == before
    denied = await lightweight_admin_client.patch(
        url, params={"source": "file"}, headers=admin_headers, json=body
    )
    assert denied.status_code == 403
    saved = await lightweight_admin_client.patch(
        url, params={"source": "file"}, headers=root_headers(), json=body
    )
    assert saved.status_code == 200, saved.text
    assert saved.headers["cache-control"] == "no-store"
    assert path.read_text() == content
    assert path.with_name(path.name + ".studio.bak").read_bytes() == before
    stale = await lightweight_admin_client.patch(
        url, params={"source": "file"}, headers=root_headers(), json=body
    )
    assert stale.status_code == 400
    runtime = await lightweight_admin_client.patch(url, headers=root_headers(), json=body)
    assert runtime.status_code == 400
    invalid = await lightweight_admin_client.patch(
        url,
        params=preview_params,
        headers=root_headers(),
        json={"content": '{"server":{"port":"bad"}}'},
    )
    assert invalid.status_code == 400
    assert path.read_text() == content


@pytest.mark.parametrize("memory_type", EDITABLE_MEMORY_TEMPLATE_FIELDS)
async def test_account_memory_templates_publish_and_reset(
    lightweight_admin_client, lightweight_admin_app, template_account, memory_type
):
    client = lightweight_admin_client
    account_id, headers = template_account
    root = f"/api/v1/admin/accounts/{account_id}/memory-templates"
    url = f"{root}/{memory_type}"
    fs = lightweight_admin_app.state.fake_service.viking_fs
    path = account_memory_template_path(account_id, memory_type)
    settings_path = f"/local/{account_id}/_system/setting.json"
    settings = b'{"agent_evolution":{"enabled":false}}'
    fs.agfs._files[settings_path] = settings
    registry = get_default_registry()
    default_schema = registry.get(memory_type)
    assert default_schema is not None
    original = memory_template_data(default_schema)
    templates = (await client.get(root, headers=headers)).json()["result"]["templates"]
    assert {item["memory_type"] for item in templates} == {
        "profile",
        "events",
        "preferences",
        "entities",
    }
    assert all(item["status"] == "system_default" for item in templates)
    assert path not in fs.agfs._files

    editable_fields = {
        "profile": ("content",),
        "events": ("event_name", "summary"),
        "preferences": ("topic", "content"),
        "entities": ("category", "name", "content"),
    }[memory_type]
    edited_fields = dict.fromkeys(editable_fields, "Custom {{ language }}")
    body = {
        "description": "Business facts in {{ language.lower() }}.",
        "fields": [
            {"name": name, "description": description}
            for name, description in edited_fields.items()
        ],
    }
    if memory_type == "events":
        body["content_template"] = "# Business\n{{ summary }}"
    response = await client.put(url, json=body, headers=headers)
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert result["status"] == "custom" and result["updated_at"]
    assert result["defaults"] == original
    stored = yaml.safe_load(fs.agfs._files[path])
    assert stored.pop("_updated_at") == result["updated_at"]
    expected = (
        original
        | body
        | {
            "fields": [
                field | {"description": edited_fields[field["name"]]}
                if field["name"] in edited_fields
                else field
                for field in original["fields"]
            ]
        }
    )
    snapshot = await resolve_account_memory_registry(fs, account_id, registry)
    published_schema = snapshot.get(memory_type)
    assert published_schema is not None
    assert memory_template_data(published_schema) == stored == result["effective"] == expected
    assert registry.get(memory_type) is default_schema
    assert memory_template_data(default_schema) == original

    assert (await client.get(url, headers=headers)).json()["result"] == result
    listed = (await client.get(root, headers=headers)).json()["result"]["templates"]
    assert (
        next(item for item in listed if item["memory_type"] == memory_type)["effective"] == expected
    )
    for payload in (body, result["effective"]):
        assert (await client.put(url, json=payload, headers=headers)).json()["result"] == result
    replacement = await client.put(url, json={"description": "Replacement"}, headers=headers)
    assert replacement.json()["result"]["effective"] == original | {"description": "Replacement"}
    assert snapshot.get(memory_type) is published_schema
    assert memory_template_data(published_schema) == expected

    for _ in range(2):
        reset = (await client.delete(url, headers=headers)).json()["result"]
        assert reset["effective"] == original and reset["status"] == "system_default"
    default_form = await client.put(
        url, json=_editable_template_form(original, memory_type), headers=headers
    )
    assert default_form.json()["result"] == reset
    assert reset["updated_at"] is None
    restored = await resolve_account_memory_registry(fs, account_id, registry)
    restored_schema = restored.get(memory_type)
    assert restored_schema is not None
    assert memory_template_data(restored_schema) == original
    assert path not in fs.agfs._files and path + ".backup" not in fs.agfs._files
    assert fs.agfs._files[settings_path] == settings


async def test_account_memory_template_yaml_uses_literal_multiline_strings(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
):
    account_id, headers = template_account
    path = account_memory_template_path(account_id, "profile")
    backup_path = path + ".backup"
    fs = lightweight_admin_app.state.fake_service.viking_fs
    fs.agfs._files[backup_path] = b"obsolete"
    description = "# Role and objective\nReadable custom instructions."

    response = await lightweight_admin_client.put(
        f"/api/v1/admin/accounts/{account_id}/memory-templates/profile",
        json={"description": description},
        headers=headers,
    )

    assert response.status_code == 200, response.text
    raw = fs.agfs._files[path].decode("utf-8")
    assert "description: |" in raw
    assert yaml.safe_load(raw)["description"] == description
    assert backup_path not in fs.agfs._files


@pytest.mark.parametrize("edit", ["exact", "rstrip", "newline", "crlf"])
async def test_account_memory_templates_default_form_roundtrip(
    lightweight_admin_client, lightweight_admin_app, template_account, edit
):
    client = lightweight_admin_client
    account_id, headers = template_account
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/events"
    defaults = (await client.get(url, headers=headers)).json()["result"]["defaults"]
    form = _editable_template_form(defaults, "events")
    original = form["content_template"]
    form["content_template"] = {
        "exact": original,
        "rstrip": original.rstrip(),
        "newline": original + "\n",
        "crlf": original.replace("\n", "\r\n"),
    }[edit]

    published = await client.put(url, json=form, headers=headers)
    assert published.status_code == 200, published.text
    result = published.json()["result"]
    effective = defaults | {"content_template": form["content_template"]}
    custom = effective != defaults
    assert result["effective"] == effective
    assert result["status"] == ("custom" if custom else "system_default")
    assert bool(result["updated_at"]) is custom
    fs = lightweight_admin_app.state.fake_service.viking_fs
    snapshot = await resolve_account_memory_registry(fs, account_id, get_default_registry())
    schema = snapshot.get("events")
    assert schema.content_template == form["content_template"]
    assert schema._account_content_template is custom
    assert (await client.put(url, json=effective, headers=headers)).json()["result"] == result


def _editable_template_form(defaults, memory_type):
    body = {
        "description": defaults["description"],
        "fields": [
            {"name": field["name"], "description": field["description"]}
            for field in defaults["fields"]
            if field["name"] in EDITABLE_MEMORY_TEMPLATE_FIELDS[memory_type]
        ],
    }
    if memory_type == "events":
        body["content_template"] = defaults["content_template"]
    return body


async def test_account_memory_templates_module_reset_clears_override(
    lightweight_admin_client, lightweight_admin_app, template_account
):
    account_id, headers = template_account
    client = lightweight_admin_client
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/events"
    initial = (await client.get(url, headers=headers)).json()["result"]
    form = _editable_template_form(initial["defaults"], "events")
    edited = deepcopy(form)
    edited["description"] += "\nAccount instructions."
    edited["content_template"] = "# Custom\n{{ summary }}"
    edited["fields"][0]["description"] += "\nAccount field instructions."
    response = await client.put(url, json=edited, headers=headers)
    assert response.status_code == 200, response.text
    assert response.json()["result"]["status"] == "custom"

    fs = lightweight_admin_app.state.fake_service.viking_fs
    path = account_memory_template_path(account_id, "events")
    reopened = (await client.get(url, headers=headers)).json()["result"]["effective"]
    edited = _editable_template_form(reopened, "events")
    edited["description"] = form["description"]
    edited["content_template"] = form["content_template"]
    response = await client.put(url, json=edited, headers=headers)
    kept = response.json()["result"]
    assert kept["status"] == "custom" and path in fs.agfs._files
    assert _editable_template_form(kept["effective"], "events") == edited

    form["fields"].reverse()
    for _ in range(2):
        restored = await client.put(url, json=form, headers=headers)
        assert restored.json()["result"] == initial
        assert path not in fs.agfs._files and path + ".backup" not in fs.agfs._files
    assert (await client.get(url, headers=headers)).json()["result"] == initial


async def test_account_memory_templates_save_clears_legacy_default_override(
    lightweight_admin_client, lightweight_admin_app, template_account
):
    account_id, headers = template_account
    client = lightweight_admin_client
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/profile"
    initial = (await client.get(url, headers=headers)).json()["result"]
    legacy = {**initial["defaults"], "_updated_at": "2026-09-01T00:00:00+00:00"}
    fs = lightweight_admin_app.state.fake_service.viking_fs
    path = account_memory_template_path(account_id, "profile")
    fs.agfs._files[path] = yaml.safe_dump(legacy).encode()
    before = (await client.get(url, headers=headers)).json()["result"]
    assert before["status"] == "custom"  # Reads do not migrate persisted overrides.
    response = await client.put(url, json=before["effective"], headers=headers)
    assert response.status_code == 200, response.text
    assert response.json()["result"] == initial
    assert path not in fs.agfs._files


@pytest.mark.parametrize(
    ("body", "diagnostic"),
    [
        ({"description": 123}, "description must be a nonempty string"),
        (
            {"fields": [{"name": "summary", "description": "{{ summary }}"}]},
            "fields.summary.description: unknown_variable",
        ),
        (
            {"fields": [{"name": "summary", "description": "{{ language | trim('x') }}"}]},
            "fields.summary.description: invalid_arguments",
        ),
        ({"_account_description": False}, "Unknown configuration field: _account_description"),
        (
            {"fields": [{"name": "summary", "_account_description": False}]},
            "Unknown configuration field: fields.summary._account_description",
        ),
        ({"fields": None}, "fields must be a list"),
        ({"fields": [{}]}, "Each fields entry must identify an existing field by name"),
        ({"content_template": "{{"}, "content_template: invalid_jinja"),
        (
            {"content_template": "{{ extract_context.messages }}"},
            "content_template: unsupported_attribute",
        ),
        (
            {"content_template": "{% include 'private.yaml' %}"},
            "content_template: unsupported_syntax",
        ),
        (
            {"content_template": "{{ summary | attr('__class__') }}"},
            "content_template: unsupported_filter",
        ),
        ({"content_template": "{{ summary | length }}"}, "content_template: unsupported_filter"),
        ({"content_template": "{{ summary | trim('x') }}"}, "content_template: invalid_arguments"),
        (
            {"content_template": "{{ summary | default('pending', true) }}"},
            "content_template: invalid_arguments",
        ),
        ({"content_template": "{{ summary.strip('x') }}"}, "content_template: invalid_arguments"),
        ({"content_template": "x" * (64 * 1024 + 1)}, "content_template: template_too_large"),
    ],
)
async def test_account_memory_templates_reject_invalid_configuration(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
    body,
    diagnostic,
):
    account_id, headers = template_account
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/events"
    assert (
        await lightweight_admin_client.put(
            url, json={"description": "Keep current"}, headers=headers
        )
    ).status_code == 200
    fs = lightweight_admin_app.state.fake_service.viking_fs
    original = dict(fs.agfs._files)
    response = await lightweight_admin_client.put(url, json=body, headers=headers)
    assert response.status_code == 400, response.text
    assert diagnostic in response.json()["error"]["message"]
    assert fs.agfs._files == original


@pytest.mark.parametrize("field", ["description", "fields.content.description"])
@pytest.mark.parametrize(
    ("text", "reason"),
    [
        ("{{ language | length }}", "unsupported_filter"),
        ("{{ cycler.__init__.__globals__.__builtins__.len('harmless') }}", "unsupported_call"),
        ("{{", "invalid_jinja"),
    ],
)
async def test_account_memory_templates_description_diagnostics_and_legacy_recovery(
    lightweight_admin_client, lightweight_admin_app, template_account, field, text, reason
):
    account_id, headers = template_account
    client = lightweight_admin_client
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/profile"
    fs = lightweight_admin_app.state.fake_service.viking_fs
    active = await client.put(url, json={"description": "Current"}, headers=headers)
    assert active.status_code == 200
    before = dict(fs.agfs._files)
    body = (
        {"description": text}
        if field == "description"
        else {"fields": [{"name": "content", "description": text}]}
    )
    response = await client.put(url, json=body, headers=headers)
    assert response.status_code == 400, response.text
    details = response.json()["error"]["details"]
    assert details["field"] == field
    assert details["reason"] == reason
    assert details["line"] == 1
    assert fs.agfs._files == before

    # An old well-formed YAML override may contain now-unsupported expressions.
    # Reading/resetting must stay possible, while extraction must reject it.
    path = account_memory_template_path(account_id, "profile")
    stored = yaml.safe_load(fs.agfs._files[path])
    target = stored if field == "description" else stored["fields"][0]
    target["description"] = text
    target["_account_description"] = False
    fs.agfs._files[path] = yaml.safe_dump(stored).encode()
    assert (await client.get(url, headers=headers)).status_code == 200
    from openviking_cli.exceptions import FailedPreconditionError

    with pytest.raises(FailedPreconditionError, match="republish or reset"):
        await resolve_account_memory_registry(fs, account_id, MemoryTypeRegistry())
    assert (await client.delete(url, headers=headers)).status_code == 200
    assert path not in fs.agfs._files


@pytest.mark.parametrize("character", ["a", "中", "😀"])
async def test_account_memory_templates_description_character_limit(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
    character,
):
    account_id, headers = template_account
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/profile"
    text = character * 50_000
    fs = lightweight_admin_app.state.fake_service.viking_fs
    response = await lightweight_admin_client.put(
        url,
        json={"description": text, "fields": [{"name": "content", "description": text}]},
        headers=headers,
    )
    assert response.status_code == 200, response.text
    effective = response.json()["result"]["effective"]
    assert effective["description"] == text
    field = next(field for field in effective["fields"] if field["name"] == "content")
    assert field["description"] == text

    original = dict(fs.agfs._files)
    too_long = text + character
    for location, body in (
        ("description", {"description": too_long}),
        ("fields.content.description", {"fields": [{"name": "content", "description": too_long}]}),
    ):
        response = await lightweight_admin_client.put(url, json=body, headers=headers)
        assert response.status_code == 400, response.text
        assert response.json()["error"]["message"].endswith(
            f"{location} must not exceed 50000 Unicode characters"
        )
        assert fs.agfs._files == original

    response = await lightweight_admin_client.get(url, headers=headers)
    assert response.status_code == 200, response.text
    assert response.json()["result"]["effective"] == effective


async def test_account_memory_templates_content_validation_error_details(
    lightweight_admin_client,
    template_account,
):
    account_id, headers = template_account
    response = await lightweight_admin_client.put(
        f"/api/v1/admin/accounts/{account_id}/memory-templates/events",
        json={"content_template": "# Summary\n{{ typo }}"},
        headers=headers,
    )
    assert response.status_code == 400
    assert response.json()["error"]["details"] == {
        "field": "content_template",
        "reason": "unknown_variable",
        "line": 2,
    }


async def test_account_memory_templates_range_expressions_reach_file_body(
    lightweight_admin_client, lightweight_admin_app, template_account
):
    from openviking.message import Message, TextPart
    from openviking.session.memory.dataclass import MemoryFile
    from openviking.session.memory.memory_updater import ExtractContext
    from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils

    account_id, headers = template_account
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/events"
    template = (
        "{% set selected = ranges %}{{ extract_context.get_event_content(selected, summary, 0) }}"
    )
    published = await lightweight_admin_client.put(
        url, json={"content_template": template}, headers=headers
    )
    assert published.status_code == 200, published.text
    result = (await lightweight_admin_client.get(url, headers=headers)).json()["result"]
    assert result["effective"]["content_template"] == template
    roundtrip = await lightweight_admin_client.put(url, json=result["effective"], headers=headers)
    assert roundtrip.status_code == 200, roundtrip.text
    fs = lightweight_admin_app.state.fake_service.viking_fs
    snapshot = await resolve_account_memory_registry(fs, account_id, MemoryTypeRegistry())
    schema = snapshot.get("events")
    context = ExtractContext(
        [
            Message(id="m1", role="user", parts=[TextPart("Selected source message")]),
            Message(id="m2", role="user", parts=[TextPart("Unrelated source message")]),
        ]
    )
    rendered = MemoryFileUtils.write(
        MemoryFile(memory_type="events", extra_fields={"ranges": "0", "summary": "summary"}),
        content_template=schema.content_template,
        extract_context=context,
        account_content_template_type="events" if schema._account_content_template else None,
    )
    content = MemoryFileUtils.read(rendered).content
    assert "Selected source message" in content
    assert "Unrelated source message" not in content


@pytest.mark.parametrize(
    "memory_type, field_name",
    [("events", "summary")],
)
@pytest.mark.parametrize("request_kind", ["description_only", "empty", "roundtrip"])
async def test_account_memory_templates_inherit_exact_deployment_body(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
    monkeypatch,
    memory_type,
    field_name,
    request_kind,
):
    from openviking.session.memory.dataclass import MemoryFile
    from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils

    account_id, headers = template_account
    defaults = MemoryTypeRegistry()
    # Deployment code may use methods/filters that custom Account bodies cannot.
    deployment_body = "# {{ " + field_name + ".replace('old', 'new') | upper }}"
    defaults.get(memory_type).content_template = deployment_body
    monkeypatch.setattr("openviking.server.routers.admin.get_default_registry", lambda: defaults)
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}"
    body = {"description": "Account instructions"} if request_kind == "description_only" else {}
    if request_kind == "roundtrip":
        response = await lightweight_admin_client.get(url, headers=headers)
        assert response.status_code == 200, response.text
        body = response.json()["result"]["effective"]
        body["description"] = "Account instructions"
    response = await lightweight_admin_client.put(url, json=body, headers=headers)
    assert response.status_code == 200, response.text
    assert response.json()["result"]["status"] == (
        "system_default" if request_kind == "empty" else "custom"
    )
    assert response.json()["result"]["effective"]["content_template"] == deployment_body
    # Roundtrip a persisted override too, not only defaults returned before a PUT.
    response = await lightweight_admin_client.put(
        url, json=response.json()["result"]["effective"], headers=headers
    )
    assert response.status_code == 200, response.text
    fs = lightweight_admin_app.state.fake_service.viking_fs
    path = account_memory_template_path(account_id, memory_type)
    if request_kind == "empty":
        assert path not in fs.agfs._files
        assert response.json()["result"]["updated_at"] is None
    else:
        stored = yaml.safe_load(fs.agfs._files[path])
        assert "_account_content_template" not in stored
    snapshot = await resolve_account_memory_registry(fs, account_id, defaults)
    schema = snapshot.get(memory_type)
    assert schema._account_content_template is False
    assert schema.content_template == deployment_body
    assert defaults.get(memory_type)._account_content_template is False
    rendered = MemoryFileUtils.write(
        MemoryFile(memory_type=memory_type, extra_fields={field_name: "old fact"}),
        content_template=schema.content_template,
        account_content_template_type=(
            schema.memory_type if schema._account_content_template else None
        ),
    )
    assert MemoryFileUtils.read(rendered).content == "# NEW FACT"


async def test_account_memory_templates_recheck_persisted_body_without_trusting_flags(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
    monkeypatch,
):
    from openviking_cli.exceptions import FailedPreconditionError

    account_id, headers = template_account
    defaults = MemoryTypeRegistry()
    deployment_body = "{{ summary | length }}"
    defaults.get("events").content_template = deployment_body
    monkeypatch.setattr("openviking.server.routers.admin.get_default_registry", lambda: defaults)
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/events"
    response = await lightweight_admin_client.put(
        url, json={"description": "Account instructions"}, headers=headers
    )
    assert response.status_code == 200, response.text
    fs = lightweight_admin_app.state.fake_service.viking_fs
    path = account_memory_template_path(account_id, "events")
    original = fs.agfs._files[path]
    altered_body = deployment_body + " "
    # Even a whitespace change is custom; equality is exact, not normalized.
    response = await lightweight_admin_client.put(
        url, json={"content_template": altered_body}, headers=headers
    )
    assert response.status_code == 400, response.text
    assert fs.agfs._files[path] == original
    corrupted = yaml.safe_load(original)
    corrupted["content_template"] = altered_body
    corrupted["_account_content_template"] = False
    corrupted["deployment_content_template"] = altered_body
    fs.agfs._files[path] = yaml.safe_dump(corrupted).encode()
    with pytest.raises(FailedPreconditionError):
        await resolve_account_memory_registry(fs, account_id, defaults)
    # Management reads remain available for recovery; no unsafe body is rendered.
    assert (await lightweight_admin_client.get(url, headers=headers)).status_code == 200


@pytest.mark.parametrize("restore_defaults", [False, True])
async def test_account_memory_templates_recheck_trust_after_deployment_change(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
    monkeypatch,
    restore_defaults,
):
    from openviking_cli.exceptions import FailedPreconditionError

    account_id, headers = template_account
    defaults = MemoryTypeRegistry()
    old_body = "{{ summary | length }}"
    defaults.get("events").content_template = old_body
    monkeypatch.setattr("openviking.server.routers.admin.get_default_registry", lambda: defaults)
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/events"
    response = await lightweight_admin_client.put(
        url, json={"description": "Account instructions"}, headers=headers
    )
    assert response.status_code == 200, response.text
    fs = lightweight_admin_app.state.fake_service.viking_fs
    old_snapshot = await resolve_account_memory_registry(fs, account_id, defaults)
    if restore_defaults:
        response = await lightweight_admin_client.put(url, json={}, headers=headers)
        assert response.status_code == 200, response.text
        assert response.json()["result"]["status"] == "system_default"
    defaults.get("events").content_template = "# {{ summary }}"
    if restore_defaults:
        current = await resolve_account_memory_registry(fs, account_id, defaults)
        assert current.get("events").content_template == "# {{ summary }}"
    else:
        with pytest.raises(FailedPreconditionError):
            await resolve_account_memory_registry(fs, account_id, defaults)
    # Already-started extractions keep their snapshot, not a mutable defaults view.
    assert old_snapshot.get("events").content_template == old_body
    assert old_snapshot.get("events")._account_content_template is False
    response = await lightweight_admin_client.put(
        url, json={"description": "Use current defaults"}, headers=headers
    )
    assert response.status_code == 200, response.text
    new_snapshot = await resolve_account_memory_registry(fs, account_id, defaults)
    assert new_snapshot.get("events").content_template == "# {{ summary }}"
    assert new_snapshot.get("events")._account_content_template is False


async def test_account_memory_templates_old_content_can_be_read_replaced_and_reset(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
):
    from openviking_cli.exceptions import FailedPreconditionError

    account_id, headers = template_account
    fs = lightweight_admin_app.state.fake_service.viking_fs
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/events"
    path = account_memory_template_path(account_id, "events")
    response = await lightweight_admin_client.put(
        url, json={"description": "Account instructions"}, headers=headers
    )
    assert response.status_code == 200, response.text
    legacy = yaml.safe_load(fs.agfs._files[path])
    legacy["content_template"] = "{{ summary | length }}"
    raw = yaml.safe_dump(legacy).encode()
    for operation in ("PUT", "DELETE"):
        fs.agfs._files[path] = raw
        response = await lightweight_admin_client.get(url, headers=headers)
        assert response.status_code == 200
        assert (
            response.json()["result"]["effective"]["content_template"] == legacy["content_template"]
        )
        with pytest.raises(FailedPreconditionError):
            await resolve_account_memory_registry(fs, account_id, MemoryTypeRegistry())
        response = await lightweight_admin_client.request(
            operation,
            url,
            headers=headers,
            **(
                {"json": {"content_template": "{{ summary.upper() }}"}}
                if operation == "PUT"
                else {}
            ),
        )
        assert response.status_code == 200, response.text
        assert path + ".backup" not in fs.agfs._files


@pytest.mark.parametrize("memory_type", ["profile", "events", "preferences", "entities"])
async def test_account_memory_templates_locked_fields_cannot_be_modified(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
    memory_type,
):
    client = lightweight_admin_client
    account_id, headers = template_account
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}"
    active = await client.put(url, json={"description": "Active policy"}, headers=headers)
    assert active.status_code == 200, active.text
    defaults = active.json()["result"]["defaults"]
    fs = lightweight_admin_app.state.fake_service.viking_fs
    original = dict(fs.agfs._files)
    editable = {"description", "fields"}
    if memory_type == "events":
        editable.add("content_template")
    invalid = [
        {key: None if value is not None else "changed"}
        for key, value in defaults.items()
        if key not in editable
    ]
    invalid.extend(
        [
            {"unknown": "ignored?"},
            {"Description": "wrong key"},
            {"_updated_at": "forged"},
            {"_account_content_template": False},
            {"deployment_content_template": "forged"},
            {"enabled": 1},
            {"fields": [{"name": "renamed_field", "description": "changed"}]},
            {"description": None},
            {"description": " \n"},
            {"fields": [None]},
        ]
    )
    for field in defaults["fields"]:
        invalid.extend(
            {"fields": [{"name": field["name"], key: None if value is not None else "changed"}]}
            for key, value in field.items()
            if key not in {"name", "description"}
        )
        invalid.extend(
            [
                {"fields": [{"name": field["name"], "unknown": "ignored?"}]},
                {"fields": [{"name": field["name"], "description": ""}]},
                {"fields": [{"name": field["name"]}, {"name": field["name"]}]},
            ]
        )
    if memory_type == "events":
        invalid.extend(
            {"fields": [{"name": name, "description": "changed"}]} for name in ("goal", "ranges")
        )
    if memory_type == "events":
        invalid.extend([{"content_template": None}, {"content_template": " "}])
    for body in invalid:
        response = await client.put(url, json=body, headers=headers)
        assert response.status_code == 400, (memory_type, body, response.text)
        assert response.json()["error"]["code"] == "INVALID_ARGUMENT"
        assert fs.agfs._files == original
    # Partial field lists are updates by name, never a way to remove locked fields.
    response = await client.put(url, json={"fields": []}, headers=headers)
    assert response.status_code == 200, response.text
    assert response.json()["result"]["effective"]["fields"] == defaults["fields"]
    response = await client.put(
        url, json={"fields": list(reversed(defaults["fields"]))}, headers=headers
    )
    assert response.status_code == 200, response.text
    assert response.json()["result"]["effective"]["fields"] == defaults["fields"]


@pytest.mark.parametrize("memory_type", ["experiences", "cases", "trajectories"])
async def test_account_memory_templates_unexposed_types_rejected(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
    memory_type,
):
    account_id, headers = template_account
    fs = lightweight_admin_app.state.fake_service.viking_fs
    original = dict(fs.agfs._files)
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}"
    for method in ("GET", "PUT", "DELETE"):
        response = await lightweight_admin_client.request(
            method,
            url,
            headers=headers,
            **({"json": {"description": "New"}} if method == "PUT" else {}),
        )
        assert response.status_code == 400, response.text
        assert fs.agfs._files == original


async def test_account_memory_templates_permissions_and_isolation(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
):
    client = lightweight_admin_client
    account_id, admin_headers = template_account
    other = _uid()
    created = await client.post(
        "/api/v1/admin/accounts",
        json={"account_id": other, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    assert created.status_code == 200
    user = await client.post(
        f"/api/v1/admin/accounts/{account_id}/users", json={"user_id": "bob"}, headers=admin_headers
    )
    assert user.status_code == 200
    user_headers = {"X-API-Key": user.json()["result"]["user_key"]}
    for method in ("GET", "PUT", "DELETE"):
        body = {"json": {"description": "custom"}} if method == "PUT" else {}
        url = f"/api/v1/admin/accounts/{account_id}/memory-templates/profile"
        assert (await client.request(method, url, headers=user_headers, **body)).status_code == 403
        other_url = f"/api/v1/admin/accounts/{other}/memory-templates/profile"
        assert (
            await client.request(method, other_url, headers=admin_headers, **body)
        ).status_code == 403
        missing_url = "/api/v1/admin/accounts/missing-account/memory-templates/profile"
        assert (
            await client.request(method, missing_url, headers=root_headers(), **body)
        ).status_code == 404
        assert (
            await client.request(
                method, url.replace("/profile", "/missing-template"), headers=admin_headers, **body
            )
        ).status_code == 404
    root = f"/api/v1/admin/accounts/{account_id}/memory-templates"
    assert (await client.get(root, headers=user_headers)).status_code == 403
    for memory_type in ("profile", "events"):
        assert (
            await client.put(
                f"{root}/{memory_type}", json={"description": memory_type}, headers=root_headers()
            )
        ).status_code == 200
    await client.delete(f"{root}/profile", headers=admin_headers)
    assert (await client.get(f"{root}/events", headers=admin_headers)).json()["result"][
        "effective"
    ]["description"] == "events"
    other_result = await client.get(
        f"/api/v1/admin/accounts/{other}/memory-templates", headers=root_headers()
    )
    assert all(
        item["status"] == "system_default" for item in other_result.json()["result"]["templates"]
    )


@pytest.mark.parametrize("merge", [False, True], ids=["extraction", "patch-merge"])
@pytest.mark.parametrize("output_format", ["python", "json"])
async def test_account_memory_templates_reach_live_prompts(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
    merge,
    output_format,
    monkeypatch,
):
    monkeypatch.setattr(get_openviking_config().memory, "extraction_output_format", output_format)
    account_id, headers = template_account
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/profile"
    fs = lightweight_admin_app.state.fake_service.viking_fs
    registry = MemoryTypeRegistry()
    base_description = registry.get("profile").description

    async def prompt_for(account, user, peer=None):
        snapshot = await resolve_account_memory_registry(fs, account, registry)
        ctx = RequestContext(user=UserIdentifier(account, user), role=Role.USER, actor_peer_id=peer)
        if merge:
            provider = PatchMergeContextProvider(
                memory_type="profile", patches=[], memory_registry=snapshot
            )
        else:
            provider = SessionExtractContextProvider(
                messages=[], ctx=ctx, viking_fs=fs, memory_registry=snapshot
            )
        provider._output_language = "en"
        provider.prefetch = AsyncMock(return_value=[])
        vlm = Mock(
            model="test-memory-templates",
            get_completion_async=AsyncMock(
                return_value="sdk.commit()" if output_format == "python" else '{"delete_ids":[]}'
            ),
        )
        isolation = MemoryIsolationHandler(
            ctx,
            provider.get_extract_context(),
            allowed_memory_types={"profile"},
            allowed_peer_ids={peer} if peer else None,
        )
        isolation.prepare_messages()
        provider._isolation_handler = isolation
        loop = ExtractLoop(
            vlm=vlm, viking_fs=fs, ctx=ctx, context_provider=provider, isolation_handler=isolation
        )
        operations, _ = await loop.run()
        assert not operations.has_errors()
        return vlm.get_completion_async.await_args.kwargs["messages"][0]["content"]

    initial = await prompt_for(account_id, "alice")
    # Account descriptions render through the same restricted schema path.
    body = {
        "description": "CUSTOM_ACCOUNT_SCOPE {{ language.upper() }}",
        "fields": [
            {
                "name": "content",
                "description": "ACCOUNT_FIELD {{ language | trim | upper }} {{ language }}",
            }
        ],
    }
    assert (await lightweight_admin_client.put(url, json=body, headers=headers)).status_code == 200
    for user, peer in (("alice", None), ("bob", None), ("bob", "customer")):
        prompt = await prompt_for(account_id, user, peer)
        assert "CUSTOM_ACCOUNT_SCOPE EN" in prompt
        assert "ACCOUNT_FIELD EN en" in prompt
    assert "CUSTOM_ACCOUNT_SCOPE" not in await prompt_for("other-account", "alice")
    assert registry.get("profile").description == base_description
    assert (await lightweight_admin_client.delete(url, headers=headers)).status_code == 200
    assert await prompt_for(account_id, "alice") == initial


async def test_account_memory_templates_commit_keeps_snapshot_through_file_write(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
    monkeypatch,
):
    from openviking.message import Message, TextPart
    from openviking.session.compressor_v3 import SessionCompressorV3
    from openviking.session.memory.dataclass import ResolvedOperation, ResolvedOperations
    from openviking.session.memory.streaming_memory_updater import (
        StreamingMemoryUpdater,
        StreamingMemoryUpdaterConfig,
    )
    from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils

    account_id, headers = template_account
    fs = lightweight_admin_app.state.fake_service.viking_fs
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/events"
    template = {
        "description": "ACCOUNT_DESCRIPTION",
        "content_template": "# OLD_TEMPLATE\n{{ summary }}",
        "fields": [{"name": "summary", "description": "Business summary"}],
    }
    assert (
        await lightweight_admin_client.put(url, json=template, headers=headers)
    ).status_code == 200
    for module in (
        "openviking.session.compressor_v3",
        "openviking.session.memory.memory_updater",
        "openviking.session.memory.streaming_memory_updater",
        "openviking.storage.viking_fs",
    ):
        monkeypatch.setattr(f"{module}.get_viking_fs", lambda: fs)
    monkeypatch.setattr("openviking.session.compressor_v3.ensure_agent_file", AsyncMock())
    initialized = []

    async def initialize(registry, ctx, allowed_memory_types=None):
        initialized.append(registry.get("events").filename_template)

    monkeypatch.setattr(MemoryTypeRegistry, "initialize_memory_files", initialize)
    # Deliberately retain a cached deployment registry: request snapshots must win.
    updater = StreamingMemoryUpdater(
        registry=MemoryTypeRegistry(),
        config=StreamingMemoryUpdaterConfig(max_operations_per_update=1),
    )
    monkeypatch.setattr(
        "openviking.session.compressor_v3.get_streaming_memory_updater",
        AsyncMock(return_value=updater),
    )
    ctx = RequestContext(user=UserIdentifier(account_id, "alice"), role=Role.USER)
    uri = "viking://user/alice/memories/events/test.md"

    def orchestrator(**kwargs):
        provider = kwargs["context_provider"]
        assert provider.get_memory_schemas(ctx)[0].description == "ACCOUNT_DESCRIPTION"

        async def run():
            # A publish during the LLM call must not switch the writer's template.
            changed = {**template, "content_template": "# NEW_TEMPLATE\n{{ summary }}"}
            assert (
                await lightweight_admin_client.put(url, json=changed, headers=headers)
            ).status_code == 200
            return ResolvedOperations(
                delete_file_contents=[],
                errors=[],
                upsert_operations=[
                    ResolvedOperation(
                        memory_type="events",
                        uris=[uri],
                        memory_fields={
                            "event_name": "test",
                            "goal": "test",
                            "ranges": "0",
                            "summary": "Business fact",
                        },
                    )
                ],
            ), []

        return Mock(run=run)

    vlm = Mock()
    resolver = Mock(get_vlm=AsyncMock(return_value=vlm))
    compressor = SessionCompressorV3(vikingdb=None, vlm_resolver=resolver)
    monkeypatch.setattr(compressor, "_get_or_create_react", orchestrator)
    try:
        await compressor._extract_user_memories(
            messages=[Message(id="m1", role="user", parts=[TextPart("Business fact")])],
            ctx=ctx,
            allowed_memory_types={"events"},
        )
    finally:
        await updater.close()
    resolver.get_vlm.assert_awaited_once_with(account_id)
    assert initialized == [get_default_registry().get("events").filename_template]
    content = MemoryFileUtils.read(fs.files[uri], uri=uri).content
    assert "# OLD_TEMPLATE" in content and "Business fact" in content
    assert "# NEW_TEMPLATE" not in content


async def test_account_memory_templates_write_failure_preserves_active_configuration(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
    monkeypatch,
):
    account_id, headers = template_account
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/profile"
    client = lightweight_admin_client
    assert (
        await client.put(url, json={"description": "Active"}, headers=headers)
    ).status_code == 200
    fs = lightweight_admin_app.state.fake_service.viking_fs
    path = account_memory_template_path(account_id, "profile")
    original = fs.agfs._files[path]
    write = fs.agfs.write
    failed = False

    def fail_once(target, content, **kwargs):
        nonlocal failed
        if target.startswith(path + ".") and target.endswith(".tmp") and not failed:
            failed = True
            fs.agfs._files[target] = b"partial"
            raise OSError("simulated write failure")
        return write(target, content, **kwargs)

    monkeypatch.setattr(fs.agfs, "write", fail_once)
    with pytest.raises(OSError, match="simulated write failure"):
        await client.put(url, json={"description": "Unpublished"}, headers=headers)
    assert fs.agfs._files[path] == original
    assert (await client.get(url, headers=headers)).json()["result"]["effective"][
        "description"
    ] == "Active"


@pytest.fixture
def template_path_lock(
    lightweight_admin_app,
    template_account,
    monkeypatch,
):
    account_id, _ = template_account
    fs = lightweight_admin_app.state.fake_service.viking_fs
    path = account_memory_template_path(account_id, "profile")
    lock = threading.Lock()

    def acquire(ctx, target, timeout_secs=0, owner_lease_ref=None):
        from openviking.storage.errors import LockAcquisitionError

        assert target == path
        assert ctx["account_id"] == account_id
        if not lock.acquire(timeout=timeout_secs):
            raise LockAcquisitionError("publication in progress")
        return {"lease_ref": "publication-test"}

    def release(ctx, lease):
        lock.release()

    monkeypatch.setattr(fs.agfs, "pathlock_acquire_exact", acquire)
    monkeypatch.setattr(fs.agfs, "pathlock_release", release)
    return lock


async def test_account_memory_templates_concurrent_publications_keep_both_types(
    lightweight_admin_client,
    template_account,
):
    account_id, headers = template_account
    root = f"/api/v1/admin/accounts/{account_id}/memory-templates"
    responses = await asyncio.gather(
        lightweight_admin_client.put(
            f"{root}/profile", json={"description": "Profile override"}, headers=headers
        ),
        lightweight_admin_client.put(
            f"{root}/events", json={"description": "Events override"}, headers=headers
        ),
    )
    assert [response.status_code for response in responses] == [200, 200]
    result = (await lightweight_admin_client.get(root, headers=headers)).json()["result"]
    effective = {item["memory_type"]: item["effective"] for item in result["templates"]}
    assert effective["profile"]["description"] == "Profile override"
    assert effective["events"]["description"] == "Events override"


async def test_account_memory_templates_read_does_not_wait_for_publication(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
    template_path_lock,
    monkeypatch,
):
    account_id, headers = template_account
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/profile"
    client = lightweight_admin_client
    assert (
        await client.put(url, json={"description": "Active"}, headers=headers)
    ).status_code == 200
    fs = lightweight_admin_app.state.fake_service.viking_fs
    path = account_memory_template_path(account_id, "profile")
    acquiring = threading.Event()
    acquire = fs.agfs.pathlock_acquire_exact

    def observe_acquire(*args, **kwargs):
        acquiring.set()
        return acquire(*args, **kwargs)

    monkeypatch.setattr(fs.agfs, "pathlock_acquire_exact", observe_acquire)
    with template_path_lock:
        # A writer may be preparing a partial staging file, but the active path
        # remains a complete version and readers never request its lock.
        fs.agfs._files[path + ".test.tmp"] = b"partial"
        response = await asyncio.wait_for(client.get(url, headers=headers), timeout=1)
        assert not acquiring.is_set()
    assert response.status_code == 200, response.text
    assert response.json()["result"]["effective"]["description"] == "Active"


async def test_account_memory_templates_reject_oversized_serialized_config(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
    monkeypatch,
):
    account_id, headers = template_account
    fs = lightweight_admin_app.state.fake_service.viking_fs
    original = dict(fs.agfs._files)
    monkeypatch.setattr("openviking.session.memory.account_templates._MAX_CONFIG_BYTES", 100)
    response = await lightweight_admin_client.put(
        f"/api/v1/admin/accounts/{account_id}/memory-templates/profile",
        json={"description": "A valid description"},
        headers=headers,
    )
    assert response.status_code == 400, response.text
    assert fs.agfs._files == original


async def test_account_memory_templates_read_rejects_corrupt_storage_but_writes_can_recover(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
):
    account_id, headers = template_account
    fs = lightweight_admin_app.state.fake_service.viking_fs
    path = account_memory_template_path(account_id, "profile")
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/profile"
    corrupt = b'{"invalid-json"'

    fs.agfs._files[path] = corrupt
    response = await lightweight_admin_client.get(url, headers=headers)
    assert response.status_code == 412, response.text
    assert response.json()["error"]["code"] == "FAILED_PRECONDITION"
    assert fs.agfs._files[path] == corrupt

    response = await lightweight_admin_client.put(
        url, headers=headers, json={"description": "Recovered"}
    )
    assert response.status_code == 200, response.text
    assert response.json()["result"]["effective"]["description"] == "Recovered"
    assert path + ".backup" not in fs.agfs._files

    fs.agfs._files[path] = corrupt
    response = await lightweight_admin_client.delete(url, headers=headers)
    assert response.status_code == 200, response.text
    assert response.json()["result"]["status"] == "system_default"
    assert path not in fs.agfs._files
    assert path + ".backup" not in fs.agfs._files


async def test_account_memory_templates_read_legacy_without_side_effect_then_migrate_on_put(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
):
    account_id, headers = template_account
    client = lightweight_admin_client
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/profile"
    fs = lightweight_admin_app.state.fake_service.viking_fs
    path = account_memory_template_path(account_id, "profile")
    legacy_path = legacy_account_memory_template_path(account_id, "profile")

    published = await client.put(url, headers=headers, json={"description": "Legacy"})
    assert published.status_code == 200, published.text
    original = fs.agfs._files.pop(path)
    fs.agfs._files[legacy_path] = original

    read = await client.get(url, headers=headers)
    assert read.status_code == 200, read.text
    assert read.json()["result"]["effective"]["description"] == "Legacy"
    assert path not in fs.agfs._files
    assert fs.agfs._files[legacy_path] == original

    migrated = await client.put(url, headers=headers, json=read.json()["result"]["effective"])
    assert migrated.status_code == 200, migrated.text
    assert migrated.json()["result"]["effective"]["description"] == "Legacy"
    assert path in fs.agfs._files
    assert legacy_path not in fs.agfs._files
    assert path + ".backup" not in fs.agfs._files


async def test_account_memory_templates_invalid_new_path_does_not_fallback_to_legacy(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
):
    account_id, headers = template_account
    client = lightweight_admin_client
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/profile"
    fs = lightweight_admin_app.state.fake_service.viking_fs
    path = account_memory_template_path(account_id, "profile")
    legacy_path = legacy_account_memory_template_path(account_id, "profile")

    published = await client.put(url, headers=headers, json={"description": "Legacy"})
    assert published.status_code == 200, published.text
    fs.agfs._files[legacy_path] = fs.agfs._files[path]
    fs.agfs._files[path] = b"invalid: ["

    response = await client.get(url, headers=headers)
    assert response.status_code == 412, response.text
    assert response.json()["error"]["code"] == "FAILED_PRECONDITION"


async def test_account_memory_templates_retry_cleans_legacy_after_published_migration(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
    monkeypatch,
):
    account_id, headers = template_account
    client = lightweight_admin_client
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/profile"
    fs = lightweight_admin_app.state.fake_service.viking_fs
    path = account_memory_template_path(account_id, "profile")
    legacy_path = legacy_account_memory_template_path(account_id, "profile")

    published = await client.put(url, headers=headers, json={"description": "Legacy"})
    assert published.status_code == 200, published.text
    fs.agfs._files[legacy_path] = fs.agfs._files.pop(path)
    remove = fs.agfs.rm
    failed = False

    def fail_legacy_cleanup_once(target, **kwargs):
        nonlocal failed
        if target == legacy_path and not failed:
            failed = True
            raise OSError("legacy cleanup failed")
        return remove(target, **kwargs)

    monkeypatch.setattr(fs.agfs, "rm", fail_legacy_cleanup_once)
    response = await client.put(url, headers=headers, json={"description": "Current"})
    assert response.status_code == 412, response.text
    assert response.json()["error"]["details"] == {
        "published": True,
        "legacy_cleanup_pending": True,
        "retryable": True,
    }
    assert path in fs.agfs._files
    assert legacy_path in fs.agfs._files
    current = (await client.get(url, headers=headers)).json()["result"]
    assert current["effective"]["description"] == "Current"

    retry = await client.put(url, headers=headers, json={"description": "Current"})
    assert retry.status_code == 200, retry.text
    assert retry.json()["result"]["updated_at"] == current["updated_at"]
    assert legacy_path not in fs.agfs._files


async def test_account_memory_templates_reset_removes_legacy_before_current(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
    monkeypatch,
):
    account_id, headers = template_account
    client = lightweight_admin_client
    url = f"/api/v1/admin/accounts/{account_id}/memory-templates/profile"
    fs = lightweight_admin_app.state.fake_service.viking_fs
    path = account_memory_template_path(account_id, "profile")
    legacy_path = legacy_account_memory_template_path(account_id, "profile")

    published = await client.put(url, headers=headers, json={"description": "Current"})
    assert published.status_code == 200, published.text
    current = fs.agfs._files[path]
    fs.agfs._files[legacy_path] = current
    remove = fs.agfs.rm
    removed = []
    failed = False

    def fail_legacy_cleanup_once(target, **kwargs):
        nonlocal failed
        removed.append(target)
        if target == legacy_path and not failed:
            failed = True
            raise OSError("legacy cleanup failed")
        return remove(target, **kwargs)

    monkeypatch.setattr(fs.agfs, "rm", fail_legacy_cleanup_once)
    response = await client.delete(url, headers=headers)
    assert response.status_code == 412, response.text
    assert response.json()["error"]["details"] == {
        "legacy_cleanup_pending": True,
        "retryable": True,
    }
    assert removed == [legacy_path]
    assert fs.agfs._files[path] == current
    assert fs.agfs._files[legacy_path] == current

    response = await client.delete(url, headers=headers)
    assert response.status_code == 200, response.text
    assert response.json()["result"]["status"] == "system_default"
    assert removed[-3:] == [legacy_path, path, path + ".backup"]
    assert path not in fs.agfs._files
    assert legacy_path not in fs.agfs._files
    assert path + ".backup" not in fs.agfs._files


@pytest.mark.parametrize("cluster_resources", [True, False])
async def test_create_account(
    admin_client: httpx.AsyncClient,
    admin_service: OpenVikingService,
    monkeypatch,
    cluster_resources,
):
    """ROOT provisioning applies account settings before initializing storage."""
    credential = {"provider": "openai", "api_key": "account-key"}
    settings = {
        "output_language_override": "en",
        "memory": {"extraction_enabled": False},
        "parser_api": {"api_key": "parser-private-key"},
        "embedding": {"max_retries": 5},
        "vlm": {"model": "account-vlm", "credentials": [credential]},
        "vectordb": {
            "backend": "vikingdb",
            "name": "account_context",
            "index_name": "default",
            "dimension": admin_service._config.embedding.dimension,
            "vikingdb": {"host": "https://account.invalid"},
        },
    }
    original_cluster = get_openviking_config()
    if not cluster_resources:
        from openviking_cli.utils.config.open_viking_config import OpenVikingConfig

        values = original_cluster.to_dict()
        values.update(enable_default_resources=False, embedding={}, vlm={})
        values["storage"]["vectordb"] = None
        await admin_service.runtime_config_manager.replace_base_config(
            OpenVikingConfig.from_dict(values)
        )
        settings["embedding"]["dense"] = {
            "model": "account-embedding",
            "dimension": 1024,
            "credentials": [credential],
        }
    adapter = Mock(mode="vikingdb", USE_CONTENT_FIELD=True)
    adapter.get.return_value = []
    adapter.get_collection.return_value.get_meta_data.return_value = {
        "Fields": [
            {"FieldName": name}
            for name in (
                "id",
                "uri",
                "account_id",
                "context_type",
                "abstract",
                "level",
                "user",
                "agent",
                "vector",
                "sparse_vector",
                "created_at",
                "updated_at",
            )
        ]
    }
    adapter.upsert.side_effect = lambda rows: [row["id"] for row in rows]
    factory = Mock(return_value=adapter)
    monkeypatch.setattr(
        "openviking.storage.viking_vector_index_backend.create_collection_adapter",
        factory,
    )
    acct = _uid()
    resp = await admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice", "settings": settings},
        headers=root_headers(),
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["result"]["account_id"] == acct
    assert body["result"]["admin_user_id"] == "alice"
    assert "user_key" in body["result"]
    assert "parser-private-key" not in resp.text

    ctx = RequestContext(user=UserIdentifier(acct, "alice"), role=Role.ADMIN)
    assert await admin_service.viking_fs.abstract("viking://resources", ctx=ctx)
    assert await admin_service.viking_fs.abstract("viking://user", ctx=ctx)
    stored = await admin_client.get(
        f"/api/v1/admin/accounts/{acct}/configuration", headers=root_headers()
    )
    assert stored.json()["result"]["settings"] == {
        **settings,
        "agent_evolution": {"enabled": False},
    }
    effective = await admin_service.vector_config_resolver.resolve(acct)
    assert effective.dedicated_vectordb
    assert effective.vectordb.name == "account_context"
    assert effective.embedding.max_retries == 5
    assert factory.call_args.args[0].vikingdb.host == "https://account.invalid"
    adapter.create_collection.assert_not_called()

    url = f"/api/v1/admin/accounts/{acct}/configuration"
    admin_headers = {"X-API-Key": body["result"]["user_key"]}
    visible = await admin_client.get(url, headers=admin_headers)
    assert visible.json()["result"]["settings"] == {
        "output_language_override": "en",
        "memory": {"extraction_enabled": False},
        "agent_evolution": {"enabled": False},
    }
    updated = await admin_client.patch(
        url,
        headers=admin_headers,
        json={"settings": {"output_language_override": "", "memory": {"extraction_enabled": True}}},
    )
    assert updated.status_code == 200, updated.text
    assert "parser-private-key" not in updated.text
    denied = await admin_client.patch(
        url, headers=admin_headers, json={"settings": {"parser_api": None}}
    )
    assert denied.status_code == 403, denied.text
    invalid = await admin_client.patch(
        url, headers=root_headers(), json={"settings": {"parser_api": {"api_key": " "}}}
    )
    assert invalid.status_code == 400, invalid.text
    stored = await admin_client.get(url, headers=root_headers())
    assert stored.json()["result"]["settings"]["parser_api"] == settings["parser_api"]
    cleared = await admin_client.patch(
        url, headers=root_headers(), json={"settings": {"vlm": None}}
    )
    assert cleared.status_code == (200 if cluster_resources else 400), cleared.text
    if not cluster_resources:
        assert "VLM" in cleared.text
    reloaded = manager_over_source(
        FileConfigSource(admin_service.viking_fs._async_agfs),
        base_config=get_openviking_config(),
    )
    await reloaded.initialize()
    vlm = await reloaded.get_account(acct, "vlm")
    assert (vlm.model if vlm is not None else None) == (
        None if cluster_resources else settings["vlm"]["model"]
    )
    assert (await admin_service.vlm_resolver.effective_vlm_config(acct)).model == (
        original_cluster.vlm.model if cluster_resources else settings["vlm"]["model"]
    )
    if not cluster_resources:
        await admin_service.runtime_config_manager.replace_base_config(original_cluster)


async def test_create_account_rolls_back_when_runtime_config_write_fails(
    admin_client: httpx.AsyncClient,
    admin_service: OpenVikingService,
    admin_app: FastAPI,
    monkeypatch: pytest.MonkeyPatch,
):
    """A post-registry initialization failure must not leave a half-created account."""
    acct = _uid()

    async def fail_patch(*args, **kwargs):
        raise OSError("runtime config unavailable")

    monkeypatch.setattr(
        admin_service.runtime_config_manager,
        "patch_account",
        fail_patch,
    )

    response = await admin_client.post(
        "/api/v1/admin/accounts",
        json={
            "account_id": acct,
            "admin_user_id": "alice",
            "settings": {"github": {"token": "account-token"}},
        },
        headers=root_headers(),
    )

    assert response.status_code == 500
    assert not any(
        item["account_id"] == acct for item in await admin_app.state.api_key_manager.list_accounts()
    )
    assert not await _agfs_exists(admin_service, f"/local/{acct}")


async def test_team_compile_status(lightweight_admin_client, template_account):
    client = lightweight_admin_client
    account, headers = template_account
    url = f"/api/v1/admin/accounts/{account}/users/alice/settings"
    field = "team_compile_status"
    for status in ("closed", "open", "suspend", "closed"):
        updated = await client.patch(url, headers=headers, json={field: status})
        assert updated.json()["result"][field] == status
        loaded = await client.get(url, headers=headers)
        assert loaded.json()["result"][field] == status


async def test_create_user_paths_accept_initial_user_config(
    lightweight_admin_client: httpx.AsyncClient,
    lightweight_admin_app: FastAPI,
):
    acct = _uid()
    viking_fs = lightweight_admin_app.state.fake_service.viking_fs

    resp = await lightweight_admin_client.post(
        "/api/v1/admin/accounts",
        json={
            "account_id": acct,
            "admin_user_id": "alice",
            "user_config": {"add_targets": {"resource_uri": "viking://~/resources/admin"}},
        },
        headers=root_headers(),
    )
    assert resp.status_code == 200, resp.text
    service = lightweight_admin_app.state.fake_service
    assert service.account_lock_events == [("acquire", acct), ("release", acct)]
    assert service.workspace_leases == [service.account_lease]
    assert viking_fs.write_leases == [service.account_lease]
    for path in (
        f"/local/{acct}/_system/users.json",
        f"/local/{acct}/_system/groups.json",
    ):
        assert viking_fs.agfs.write_contexts[path]["lease_ref"] == "account-provisioning"

    alice_settings = await read_user_config(
        viking_fs,
        RequestContext(user=UserIdentifier(acct, "alice"), role=Role.ADMIN),
    )
    assert alice_settings.add_targets.resource_uri == "viking://user/alice/resources/admin"

    resp = await lightweight_admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users",
        json={
            "user_id": "bob",
            "role": "user",
            "user_config": {"add_targets": {"resource_uri": "viking://~/resources/bob"}},
        },
        headers=root_headers(),
    )
    assert resp.status_code == 200, resp.text

    bob_settings = await read_user_config(
        viking_fs,
        RequestContext(user=UserIdentifier(acct, "bob"), role=Role.USER),
    )
    assert bob_settings.add_targets.resource_uri == "viking://user/bob/resources/bob"

    lightweight_admin_app.state.api_key_manager._store._read_only = True
    locks_before = list(service.account_lock_events)
    files_before = dict(viking_fs.agfs._files)
    rejected = await lightweight_admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users",
        json={"user_id": "charlie"},
        headers=root_headers(),
    )
    assert rejected.status_code == 403, rejected.text
    assert service.account_lock_events == locks_before
    assert viking_fs.agfs._files == files_before


async def test_user_settings_preserve_policy_inheritance_backup_and_sparse_updates(
    lightweight_admin_client, lightweight_admin_app, monkeypatch
):
    from openviking_cli.exceptions import PermissionDeniedError

    client = lightweight_admin_client
    acct = _uid()
    created = await client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    assert created.status_code == 200, created.text
    admin_headers = {"X-API-Key": created.json()["result"]["user_key"]}
    created = await client.post(
        f"/api/v1/admin/accounts/{acct}/users",
        json={
            "user_id": "bob",
            "role": "user",
            "user_config": {"memory_policy": {"memory_types": ["profile"]}},
        },
        headers=root_headers(),
    )
    assert created.status_code == 200, created.text
    user_headers = {"X-API-Key": created.json()["result"]["user_key"]}
    url = f"/api/v1/admin/accounts/{acct}/users/bob/settings"
    service = lightweight_admin_app.state.fake_service
    fs = service.viking_fs

    async def check_access(uri, ctx, *, action):
        if uri.startswith("viking://resources/"):
            raise PermissionDeniedError("Shared resource directory is not writable")

    monkeypatch.setattr(fs, "_ensure_access", check_access)
    user_ctx = RequestContext(user=UserIdentifier(acct, "bob"), role=Role.USER)
    lightweight_admin_app.state.config.user_config_defaults = UserConfig(
        add_targets={
            "resource_uri": "viking://resources/default",
            "skill_uri": "viking://~/skills",
        },
        privacy={"mode": "registered", "restore": False, "never_mask": ["public-value"]},
    )
    loaded = await client.get(url, headers=user_headers)
    assert loaded.status_code == 200, loaded.text
    assert loaded.json()["result"]["add_targets"]["resource_uri"] == "viking://resources/default"
    assert loaded.json()["result"]["privacy"] == {
        "mode": "registered",
        "restore": False,
        "custom_rules": [],
        "never_mask": ["public-value"],
    }
    other_acct = _uid()
    created = await client.post(
        "/api/v1/admin/accounts",
        json={"account_id": other_acct, "admin_user_id": "bob"},
        headers=root_headers(),
    )
    assert created.status_code == 200, created.text
    before = dict(fs.files)
    for method in ("GET", "PATCH"):
        body = (
            {"json": {"memory_policy": {"memory_types": ["events"]}, "privacy": {"mode": "auto"}}}
            if method == "PATCH"
            else {}
        )
        for headers, target in (
            (user_headers, url.replace("/bob/", "/alice/")),
            (user_headers, url.replace(acct, other_acct)),
            (admin_headers, url.replace(acct, other_acct)),
        ):
            denied = await client.request(method, target, headers=headers, **body)
            assert denied.status_code == 403, denied.text
            assert fs.files == before
    patched = await client.patch(
        url,
        json={
            "add_targets": {"resource_uri": "viking://~/peers/first/resources/project-a"},
            "memory_policy": {"memory_types": ["experiences"]},
            "privacy": {
                "mode": "auto",
                "custom_rules": [{"id": "corp", "prefix": "corp_", "min_length": 12}],
            },
        },
        headers=user_headers,
    )
    assert patched.status_code == 200, patched.text
    loaded = await client.get(url, headers=user_headers)
    assert loaded.status_code == 200, loaded.text
    settings = loaded.json()["result"]
    admin_view = await client.get(url, headers=admin_headers)
    assert admin_view.status_code == 200 and admin_view.json()["result"] == settings
    assert settings["add_targets"] == {
        "resource_uri": "viking://user/bob/peers/first/resources/project-a",
        "skill_uri": "viking://user/bob/skills",
    }
    assert settings["memory_policy"]["memory_types"] == ["cases", "experiences", "trajectories"]
    persisted = await read_user_config(fs, user_ctx)
    assert persisted.memory_policy["memory_types"] == settings["memory_policy"]["memory_types"]
    assert settings["privacy"]["mode"] == "auto" and settings["privacy"]["restore"] is False
    assert persisted.privacy.model_dump(exclude_none=True) == {
        "mode": "auto",
        "custom_rules": [{"id": "corp", "prefix": "corp_", "min_length": 12}],
    }
    before_rules = dict(fs.files)
    rejected_rules = await client.patch(
        url,
        headers=user_headers,
        json={
            "privacy": {
                "custom_rules": [
                    {"id": f"costly{i}", "regex": "[a-z0-9]{100000}"} for i in range(20)
                ]
            }
        },
    )
    assert rejected_rules.status_code == 422, rejected_rules.text
    assert "compiled size budget" in rejected_rules.text
    assert fs.files == before_rules
    backup = json.loads(fs.files[user_config_backup_uri(user_ctx)])
    assert backup["memory_policy"]["memory_types"] == ["profile"]
    assert persisted.add_targets.resource_uri == settings["add_targets"]["resource_uri"]
    assert persisted.add_targets.skill_uri is None

    writes_before_noop = len(fs.writes)
    noop = await client.patch(
        url, json={"memory_policy": persisted.memory_policy}, headers=admin_headers
    )
    assert noop.status_code == 200 and len(fs.writes) == writes_before_noop
    patched = await client.patch(
        url,
        json={"privacy": {"restore": True}},
        headers=root_headers(),
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["result"]["privacy"]["mode"] == "auto"
    assert patched.json()["result"]["privacy"]["restore"] is True
    assert (
        json.loads(fs.files[user_config_backup_uri(user_ctx)])["privacy"]
        == persisted.privacy.model_dump()
    )
    assert patched.json()["result"]["memory_policy"] == settings["memory_policy"]

    cleared = await client.patch(url, json={"add_targets": None}, headers=root_headers())
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["result"]["add_targets"] == {
        "resource_uri": "viking://resources/default",
        "skill_uri": "viking://user/bob/skills",
    }
    assert (await read_user_config(fs, user_ctx)).add_targets.model_dump(exclude_none=True) == {}
    assert cleared.json()["result"]["memory_policy"] == settings["memory_policy"]

    lightweight_admin_app.state.config.user_config_defaults = UserConfig(
        add_targets={"resource_uri": "viking://resources/default"},
        memory_policy={"memory_types": ["events"]},
        privacy={"mode": "registered", "restore": False},
    )
    reset = await client.patch(
        url, json={"memory_policy": None, "privacy": None}, headers=root_headers()
    )
    assert reset.status_code == 200, reset.text
    assert reset.json()["result"]["memory_policy"]["memory_types"] == ["events"]
    assert (await read_user_config(fs, user_ctx)).memory_policy is None
    assert (await read_user_config(fs, user_ctx)).privacy.model_dump(exclude_none=True) == {}
    assert reset.json()["result"]["privacy"] == {
        "mode": "registered",
        "restore": False,
        "custom_rules": [],
        "never_mask": [],
    }
    assert json.loads(fs.files[user_config_backup_uri(user_ctx)])["memory_policy"][
        "memory_types"
    ] == ["cases", "experiences", "trajectories"]

    # Old settings remain readable and do not block unrelated sparse updates.
    stored_uri = user_config_uri(user_ctx)
    stored = json.loads(fs.files[stored_uri])
    stored["add_targets"] = {"resource_uri": "viking://user/resources/legacy"}
    stored["memory_policy"] = {"memory_types": ["retired_type"]}
    fs.files[stored_uri] = json.dumps(stored)
    loaded = await client.get(url, headers=user_headers)
    assert loaded.status_code == 200, loaded.text
    patched = await client.patch(
        url, json={"add_targets": {"skill_uri": "viking://~/skills"}}, headers=user_headers
    )
    assert patched.status_code == 200, patched.text
    assert (
        patched.json()["result"]["add_targets"]["resource_uri"]
        == stored["add_targets"]["resource_uri"]
    )
    assert patched.json()["result"]["memory_policy"]["memory_types"] == ["retired_type"]
    before_rejected = dict(fs.files)
    rejected = await client.patch(
        url, json={"memory_policy": stored["memory_policy"]}, headers=user_headers
    )
    assert rejected.status_code == 400 and fs.files == before_rejected
    rejected = await client.patch(
        url,
        json={
            "add_targets": {"resource_uri": "viking://user/bob/resources"},
            "memory_policy": {"memory_types": ["profile"]},
        },
        headers=user_headers,
    )
    assert rejected.status_code == 422 and fs.files == before_rejected
    patched = await client.patch(
        url, json={"memory_policy": {"memory_types": ["events"]}}, headers=user_headers
    )
    assert patched.status_code == 200, patched.text
    assert (
        patched.json()["result"]["add_targets"]["resource_uri"]
        == stored["add_targets"]["resource_uri"]
    )
    assert json.loads(fs.files[stored_uri])["memory_policy"]["memory_types"] == ["events"]


async def test_create_user_paths_ignore_deprecated_agent_evolution_config(
    lightweight_admin_client: httpx.AsyncClient,
    lightweight_admin_app: FastAPI,
):
    acct = _uid()
    viking_fs = lightweight_admin_app.state.fake_service.viking_fs

    resp = await lightweight_admin_client.post(
        "/api/v1/admin/accounts",
        json={
            "account_id": acct,
            "admin_user_id": "alice",
            "user_config": {"agent_evolution": {"enabled": True}},
        },
        headers=root_headers(),
    )
    assert resp.status_code == 200, resp.text

    alice_config = await read_user_config(
        viking_fs,
        RequestContext(user=UserIdentifier(acct, "alice"), role=Role.ADMIN),
    )
    assert alice_config.agent_evolution.enabled is None

    resp = await lightweight_admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users",
        json={
            "user_id": "bob",
            "role": "user",
            "user_config": {"agent_evolution": {"enabled": False}},
        },
        headers=root_headers(),
    )
    assert resp.status_code == 200, resp.text

    bob_config = await read_user_config(
        viking_fs,
        RequestContext(user=UserIdentifier(acct, "bob"), role=Role.USER),
    )
    assert bob_config.agent_evolution.enabled is None


async def test_list_accounts(admin_client: httpx.AsyncClient):
    """ROOT can list all accounts."""
    unauthorized = await admin_client.get("/api/v1/admin/accounts")
    assert unauthorized.status_code == 401, unauthorized.text
    acct = _uid()
    await admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    resp = await admin_client.get("/api/v1/admin/accounts", headers=root_headers())
    assert resp.status_code == 200
    accounts = resp.json()["result"]
    account_ids = {a["account_id"] for a in accounts}
    assert "default" in account_ids
    assert acct in account_ids

    # `query` is a case-insensitive substring match on the account id.
    fragment = acct[:5].upper()  # "ACME_", proving the match ignores case
    resp = await admin_client.get(
        "/api/v1/admin/accounts",
        params={"query": fragment},
        headers=root_headers(),
    )
    assert resp.status_code == 200
    queried_ids = {a["account_id"] for a in resp.json()["result"]}
    assert acct in queried_ids
    assert "default" not in queried_ids


async def test_list_users_for_default_account_without_users_file_returns_empty_list(
    lightweight_admin_client: httpx.AsyncClient,
):
    """The initialized default account may legitimately have no users.json."""
    resp = await lightweight_admin_client.get(
        "/api/v1/admin/accounts/default/users", headers=root_headers()
    )

    assert resp.status_code == 200, resp.text
    assert resp.json()["result"] == []


async def test_list_accounts_with_watcher_uses_memory(
    lightweight_admin_client: httpx.AsyncClient,
    lightweight_admin_app: FastAPI,
    monkeypatch: pytest.MonkeyPatch,
):
    """A running watcher keeps list requests on the in-memory fast path."""
    loop = asyncio.get_running_loop()
    watch_task = loop.create_future()

    async def _unexpected_read(_path: str):
        raise AssertionError("list accounts should not read AGFS while watcher is running")

    manager = lightweight_admin_app.state.api_key_manager
    manager._store._watch_task = watch_task
    monkeypatch.setattr(manager._store, "_read_json", _unexpected_read)
    try:
        resp = await lightweight_admin_client.get("/api/v1/admin/accounts", headers=root_headers())
        users_resp = await lightweight_admin_client.get(
            "/api/v1/admin/accounts/default/users", headers=root_headers()
        )
    finally:
        watch_task.cancel()

    assert resp.status_code == 200, resp.text
    assert users_resp.status_code == 200, users_resp.text
    assert {account["account_id"] for account in resp.json()["result"]} == {"default"}
    assert users_resp.json()["result"] == []


async def test_identity_settings_refreshes_a_stale_registry_on_demand(
    admin_client: httpx.AsyncClient,
    admin_app: FastAPI,
    admin_service: OpenVikingService,
):
    """Detail settings reads must not depend on a preceding list request."""
    writer = build_api_key_manager(
        root_key=ROOT_KEY,
        viking_fs=admin_service.viking_fs,
    )
    await writer.load()
    try:
        acct = _uid()
        await writer.ensure_trusted_identities({acct: {"trusted-user"}})
        account_settings = await admin_client.get(
            f"/api/v1/admin/accounts/{acct}/configuration",
            headers=root_headers(),
        )
        assert account_settings.status_code == 200, account_settings.text
        assert account_settings.json()["result"]["account_id"] == acct

        await writer.ensure_trusted_identities({acct: {"trusted-user-2"}})
        user_settings = await admin_client.get(
            f"/api/v1/admin/accounts/{acct}/users/trusted-user-2/settings",
            headers=root_headers(),
        )
        assert user_settings.status_code == 200, user_settings.text
    finally:
        await writer.close()


@pytest.mark.parametrize("index_updates_immediately", [True, False])
async def test_delete_account(
    admin_client, admin_service, admin_app, monkeypatch, index_updates_immediately
):
    """Cleanup submits all IDs without depending on immediate query consistency."""
    from itertools import islice
    from types import SimpleNamespace

    from openviking.storage.expr import Eq
    from openviking.storage.queuefs.queue_manager import QueueManager
    from openviking.storage.vectordb_adapters.local_adapter import LocalCollectionAdapter
    from openviking.storage.viking_vector_index_backend import _SingleAccountBackend

    acct = _uid()
    resp = await admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    key = resp.json()["result"]["user_key"]
    path = f"/local/{acct}/resources/project/nested/file.md"
    await _agfs_write(admin_service, path, "project data")
    await _agfs_write(admin_service, "/local/other/resources/keep.md", "keep")
    old_task = await get_task_tracker().create(
        "session_commit", account_id=acct, user_id="alice", resource_id="old-session"
    )
    user_cleanup = await get_task_tracker().create(
        "user_delete", account_id=acct, user_id="alice", resource_id=f"{acct}/bob"
    )

    manager = admin_app.state.api_key_manager

    # Exercise the real filter-deletion loop with bounded in-memory I/O.
    rows = {str(i): {"id": str(i), "account_id": acct} for i in range(100_001)}
    rows["keep"] = {"id": "keep", "account_id": "other"}
    indexed_rows = rows.copy()
    deleted_ids = []
    adapter = LocalCollectionAdapter("context", "", "default")

    def delete_data(ids):
        assert 0 < len(ids) <= 100
        deleted_ids.extend(ids)
        for record_id in ids:
            rows.pop(record_id, None)

    adapter._collection = SimpleNamespace(delete_data=delete_data, close=Mock())
    scan_rows = rows if index_updates_immediately else indexed_rows
    adapter.query = lambda *, filter, limit, offset=0, **kwargs: list(
        islice(
            (row for row in scan_rows.values() if row[filter.field] == filter.value),
            offset,
            offset + limit,
        )
    )
    # Other read APIs may still expose data after delete requests succeed.
    adapter.get = lambda ids: [
        indexed_rows[record_id] for record_id in ids if record_id in indexed_rows
    ]
    adapter.count = lambda filter: sum(
        row[filter.field] == filter.value for row in indexed_rows.values()
    )
    vectors = admin_service.viking_fs.vector_store
    vectors._resolved_backends[acct] = _SingleAccountBackend(
        vectors._config, bound_account_id=acct, shared_adapter=adapter
    )
    original_delete = vectors.delete_account_data
    started, release = asyncio.Event(), asyncio.Event()

    async def fail_vectors(account_id, *, ctx):
        started.set()
        await release.wait()
        raise RuntimeError("injected vector failure")

    monkeypatch.setattr(vectors, "delete_account_data", fail_vectors)

    resp = await admin_client.delete(f"/api/v1/admin/accounts/{acct}", headers=root_headers())
    assert resp.status_code == 202
    result = resp.json()["result"]
    assert result["status"] == "deleting"
    task_id = result["task_id"]
    await asyncio.wait_for(started.wait(), 10)
    duplicate = await admin_client.delete(f"/api/v1/admin/accounts/{acct}", headers=root_headers())
    assert duplicate.json()["result"]["task_id"] == task_id
    denied = await admin_client.get("/api/v1/fs/ls?uri=viking://", headers={"X-API-Key": key})
    assert denied.status_code == 401
    conflict = await admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "new"},
        headers=root_headers(),
    )
    assert conflict.status_code == 409
    release.set()
    failed = await _wait_for_task(admin_client, task_id)
    assert failed["status"] == "failed"
    assert "injected vector failure" in failed["error"]
    assert await _agfs_exists(admin_service, path)
    assert (await manager.get_deletion(acct))["task_id"] == task_id

    retried = await admin_client.delete(f"/api/v1/admin/accounts/{acct}", headers=root_headers())
    retry_task_id = retried.json()["result"]["task_id"]
    assert retry_task_id != task_id
    assert (await _wait_for_task(admin_client, retry_task_id))["status"] == "failed"

    monkeypatch.setattr(vectors, "delete_account_data", original_delete)
    # Reconcile a durable fence whose previous process stopped before enqueue.
    retry = await manager.replace_deletion_task(
        acct,
        None,
        expected_task_id=retry_task_id,
        task_id=str(uuid.uuid4()),
        owner_account_id=SYSTEM_TASK_ACCOUNT_ID,
        owner_user_id=SYSTEM_TASK_USER_ID,
    )
    await admin_app.state.deletion_service.initialize()
    completed = await _wait_for_task(admin_client, retry["task_id"])
    assert completed["status"] == "completed", completed
    assert completed["result"] == {"deleted": True}
    assert set(rows) == {"keep"}
    assert len(deleted_ids) == len(set(deleted_ids)) == 100_001
    assert adapter.count(Eq("account_id", acct)) == 100_001
    assert adapter.get(deleted_ids[:100])
    assert not await _agfs_exists(admin_service, f"/local/{acct}")
    assert await _agfs_exists(admin_service, "/local/other/resources/keep.md")
    assert await manager.get_deletion(acct) is None
    assert not await manager.has_user(acct, "alice")
    assert await get_task_tracker().get(old_task.task_id, account_id=acct, user_id="alice") is None
    assert (
        await get_task_tracker().get(user_cleanup.task_id, account_id=acct, user_id="alice") is None
    )
    assert (await _wait_for_task(admin_client, task_id))["status"] == "failed"

    # Late cleanup deliveries are harmless after deletion, including when the
    # same account/user IDs have since been recreated.
    queue = admin_service._queue_manager.get_queue(QueueManager.DATA_CLEANUP)
    for recreated in (False, True):
        if recreated:
            replacement_key = await manager.create_account(acct, "bob")
            await _agfs_write(admin_service, path, "new data")
        late_task_id = str(uuid.uuid4())
        await get_task_tracker().create(
            "user_delete",
            task_id=late_task_id,
            resource_id=f"{acct}/bob",
            account_id=SYSTEM_TASK_ACCOUNT_ID,
            user_id=SYSTEM_TASK_USER_ID,
        )
        with bind_task_context(user_cleanup.task_id, acct, "alice"):
            with pytest.raises(TaskWorkRejected, match="unavailable"):
                await queue.enqueue(
                    {
                        "task_id": user_cleanup.task_id,
                        "account_id": acct,
                        "user_id": "alice",
                        "target": {"account_id": acct, "user_id": "bob"},
                    }
                )
        with bind_task_context(
            late_task_id,
            SYSTEM_TASK_ACCOUNT_ID,
            SYSTEM_TASK_USER_ID,
        ):
            await queue.enqueue(
                {
                    "task_id": late_task_id,
                    "account_id": SYSTEM_TASK_ACCOUNT_ID,
                    "user_id": SYSTEM_TASK_USER_ID,
                    "target": {"account_id": acct, "user_id": "bob"},
                }
            )
        skipped = await _wait_for_task(admin_client, late_task_id)
        assert skipped["status"] == "completed"
        assert skipped["result"] == {"deleted": not recreated, "stale": True}
        assert (
            await get_task_tracker().get(user_cleanup.task_id, account_id=acct, user_id="alice")
            is None
        )
        assert await _agfs_exists(admin_service, path) is recreated
        if recreated:
            assert (await manager.resolve_identity(replacement_key)).user_id == "bob"


async def test_delete_account_retries_cleanup_after_provider_failure(
    admin_client, admin_service, admin_app, monkeypatch
):
    acct = _uid()
    resp = await admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    user_key = resp.json()["result"]["user_key"]
    delete_config = AsyncMock(side_effect=OSError("provider unavailable"))
    monkeypatch.setattr(admin_service.runtime_config_manager, "delete_account", delete_config)

    resp = await admin_client.delete(f"/api/v1/admin/accounts/{acct}", headers=root_headers())
    assert resp.status_code == 202
    failed = await _wait_for_task(admin_client, resp.json()["result"]["task_id"])
    assert failed["status"] == "failed" and "provider unavailable" in failed["error"]
    denied = await admin_client.get("/api/v1/fs/ls?uri=viking://", headers={"X-API-Key": user_key})
    assert denied.status_code == 401
    assert await admin_app.state.api_key_manager.get_deletion(acct) is not None
    conflict = await admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "replacement"},
        headers=root_headers(),
    )
    assert conflict.status_code == 409

    delete_config.side_effect = None
    retry = await admin_client.delete(f"/api/v1/admin/accounts/{acct}", headers=root_headers())
    completed = await _wait_for_task(admin_client, retry.json()["result"]["task_id"])
    assert completed["status"] == "completed"
    assert await admin_app.state.api_key_manager.get_deletion(acct) is None
    assert delete_config.await_count == 2


async def test_create_duplicate_account_fails(admin_client: httpx.AsyncClient):
    """Creating duplicate account should fail."""
    acct = _uid()
    created = await admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    assert created.status_code == 200, created.text
    resp = await admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "bob"},
        headers=root_headers(),
    )
    assert resp.status_code == 409, resp.text
    users = await admin_client.get(f"/api/v1/admin/accounts/{acct}/users", headers=root_headers())
    assert users.status_code == 200, users.text
    assert [user["user_id"] for user in users.json()["result"]] == ["alice"]


# ---- User CRUD ----


async def test_provisioning_with_automatic_privacy(admin_app, admin_client: httpx.AsyncClient):
    """Provisioning writes of a new user sanitize under the workspace lease they already hold."""
    admin_app.state.config.user_config_defaults = UserConfig(privacy={"mode": "auto"})
    acct = _uid()
    created = await admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    assert created.status_code == 200, created.text
    registered = await admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users",
        json={"user_id": "bob", "role": "user"},
        headers=root_headers(),
    )
    assert registered.status_code == 200, registered.text


@pytest.mark.parametrize("caller", ["root", "admin"])
async def test_register_user(admin_client: httpx.AsyncClient, caller):
    """ROOT and account ADMIN can issue a key for a regular account user."""
    acct = _uid()
    created = await admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    assert created.status_code == 200, created.text
    headers = (
        root_headers() if caller == "root" else {"X-API-Key": created.json()["result"]["user_key"]}
    )
    resp = await admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users",
        json={"user_id": "bob", "role": "user"},
        headers=headers,
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["result"]["user_id"] == "bob"
    assert body["result"]["account_id"] == acct

    user_headers = {"X-API-Key": body["result"]["user_key"]}
    identity = await admin_client.get("/health", headers=user_headers)
    assert identity.status_code == 200, identity.text
    assert {key: identity.json()[key] for key in ("account_id", "user_id", "role")} == {
        "account_id": acct,
        "user_id": "bob",
        "role": "user",
    }
    root_listing = await admin_client.get("/api/v1/fs/ls?uri=viking://", headers=user_headers)
    assert root_listing.status_code == 200, root_listing.text

    for user_id, registration in (("alice", created), ("bob", resp)):
        listing = await admin_client.get(
            "/api/v1/fs/tree",
            params={
                "uri": f"viking://user/{user_id}/memories",
                "output": "original",
                "show_all_hidden": True,
                "level_limit": 2,
            },
            headers={"X-API-Key": registration.json()["result"]["user_key"]},
        )
        assert listing.status_code == 200, listing.text
        entries = listing.json()["result"]
        assert {entry["name"] for entry in entries if entry["isDir"]} == {
            "preferences",
            "entities",
            "events",
            "cases",
            "trajectories",
            "experiences",
        }
        assert not any(not entry["isDir"] and "/" in entry["rel_path"] for entry in entries)


@pytest.mark.parametrize("caller", ["root", "admin"])
async def test_register_admin_role_user(
    lightweight_admin_client: httpx.AsyncClient,
    caller,
):
    """The new key can perform operations that require account ADMIN."""
    acct = _uid()
    created = await lightweight_admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    assert created.status_code == 200, created.text
    headers = (
        root_headers() if caller == "root" else {"X-API-Key": created.json()["result"]["user_key"]}
    )
    url = f"/api/v1/admin/accounts/{acct}"
    resp = await lightweight_admin_client.post(
        f"{url}/users",
        json={"user_id": "bob", "role": "admin"},
        headers=headers,
    )
    assert resp.status_code == 200, resp.text

    admin_key = resp.json()["result"]["user_key"]
    configuration = await lightweight_admin_client.get(
        f"{url}/configuration",
        headers={"X-API-Key": admin_key},
    )
    assert configuration.status_code == 200, configuration.text
    assert configuration.json()["result"]["account_id"] == acct
    users = await lightweight_admin_client.get(
        f"{url}/users", params={"include_credentials": False}, headers=root_headers()
    )
    assert users.status_code == 200, users.text
    assert {item["user_id"]: item["role"] for item in users.json()["result"]} == {
        "alice": "admin",
        "bob": "admin",
    }


@pytest.mark.parametrize("caller", ["root", "admin"])
async def test_cannot_register_root_role_user(
    lightweight_admin_client: httpx.AsyncClient,
    caller,
):
    """A rejected ROOT registration leaves the account's users unchanged."""
    acct = _uid()
    resp = await lightweight_admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    assert resp.status_code == 200, resp.text
    headers = (
        root_headers() if caller == "root" else {"X-API-Key": resp.json()["result"]["user_key"]}
    )
    url = f"/api/v1/admin/accounts/{acct}/users"
    users = await lightweight_admin_client.get(url, headers=headers)
    assert users.status_code == 200, users.text
    original = users.json()["result"]

    resp = await lightweight_admin_client.post(
        url,
        json={"user_id": "mallory-root", "role": "root"},
        headers=headers,
    )
    assert resp.status_code == 403, resp.text
    body = resp.json()
    assert body["error"]["code"] == "PERMISSION_DENIED"
    assert "Account users cannot be assigned ROOT" in body["error"]["message"]
    assert "user_key" not in (body.get("result") or {})

    users = await lightweight_admin_client.get(url, headers=headers)
    assert users.status_code == 200, users.text
    assert users.json()["result"] == original


async def test_admin_cannot_register_user_in_other_account(admin_client: httpx.AsyncClient):
    """ADMIN cannot register users in another account."""
    acct = _uid()
    other = _uid()
    resp = await admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    alice_key = resp.json()["result"]["user_key"]

    await admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": other, "admin_user_id": "eve"},
        headers=root_headers(),
    )

    resp = await admin_client.post(
        f"/api/v1/admin/accounts/{other}/users",
        json={"user_id": "bob", "role": "user"},
        headers={"X-API-Key": alice_key},
    )
    assert resp.status_code == 403


async def test_global_identity_is_created_and_managed_by_root_only(
    lightweight_admin_client: httpx.AsyncClient,
    lightweight_admin_app,
):
    """GLOBAL is created and maintained by ROOT; others only observe existence."""
    manager = lightweight_admin_app.state.api_key_manager
    acct = _uid()
    alice_key = await manager.create_account(acct, "alice")

    created = await lightweight_admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users",
        json={"user_id": "agent", "role": "global"},
        headers=root_headers(),
    )
    assert created.status_code == 200, created.text
    global_key = created.json()["result"]["user_key"]
    identity = await manager.resolve_identity(global_key)
    assert identity.role == Role.GLOBAL
    assert (identity.account_id, identity.user_id) == (acct, "agent")

    denied = await lightweight_admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users",
        json={"user_id": "agent-2", "role": "global"},
        headers={"X-API-Key": alice_key},
    )
    assert denied.status_code == 403

    listed = await lightweight_admin_client.get(
        f"/api/v1/admin/accounts/{acct}/users",
        headers={"X-API-Key": alice_key},
    )
    assert listed.status_code == 200
    row = {user["user_id"]: user for user in listed.json()["result"]}["agent"]
    assert row["role"] == Role.GLOBAL
    assert "api_key" not in row and "key_prefix" not in row
    assert row["api_key_available"] is True

    root_listed = await lightweight_admin_client.get(
        f"/api/v1/admin/accounts/{acct}/users", headers=root_headers()
    )
    root_row = {user["user_id"]: user for user in root_listed.json()["result"]}["agent"]
    assert root_row["api_key"] == global_key

    bob_key = await manager.register_user(acct, "bob")
    user_listed = await lightweight_admin_client.get(
        f"/api/v1/admin/accounts/{acct}/users", headers={"X-API-Key": bob_key}
    )
    bob_row = {user["user_id"]: user for user in user_listed.json()["result"]}["agent"]
    assert bob_row == {"user_id": "agent", "role": Role.GLOBAL}

    maintenance = [
        ("delete", f"/api/v1/admin/accounts/{acct}/users/agent", None),
        ("put", f"/api/v1/admin/accounts/{acct}/users/agent/role", {"role": "user"}),
        ("post", f"/api/v1/admin/accounts/{acct}/users/agent/key", {}),
    ]
    for method, url, payload in maintenance:
        response = await lightweight_admin_client.request(
            method, url, json=payload, headers={"X-API-Key": alice_key}
        )
        assert response.status_code == 403, response.text

    # ROOT cannot promote or demote a GLOBAL identity either; recreate instead.
    root_role_change = await lightweight_admin_client.put(
        f"/api/v1/admin/accounts/{acct}/users/agent/role",
        json={"role": "user"},
        headers=root_headers(),
    )
    assert root_role_change.status_code == 400
    assert (await manager.get_user_memberships(acct, ["agent"]))["agent"]["role"] == Role.GLOBAL

    await lightweight_admin_client.post(
        f"/api/v1/admin/accounts/{acct}/groups",
        json={"group_id": "engineering"},
        headers=root_headers(),
    )
    for user_ids in (["agent"], ["alice", "agent"]):
        add_member = await lightweight_admin_client.put(
            f"/api/v1/admin/accounts/{acct}/groups/engineering/members",
            json={"user_ids": user_ids},
            headers={"X-API-Key": alice_key},
        )
        assert add_member.status_code == 403

    rotated = await lightweight_admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users/agent/key",
        json={},
        headers=root_headers(),
    )
    assert rotated.status_code == 200
    rotated_key = rotated.json()["result"]["user_key"]
    assert rotated_key != global_key
    assert (await manager.resolve_identity(rotated_key)).role == Role.GLOBAL


@pytest.mark.parametrize("caller", ["root", "admin"])
async def test_remove_group_members_batch_is_idempotent_and_scoped(
    lightweight_admin_client, lightweight_admin_app, caller
):
    manager = lightweight_admin_app.state.api_key_manager
    account, other_account = _uid(), _uid()
    admin_key = await manager.create_account(account, "owner")
    await manager.register_user(account, "alice")
    await manager.register_user(account, "bob")
    await manager.register_user(account, "carol")
    await manager.register_user(account, "nonmember")
    await manager.create_account(other_account, "alice")
    for account_id, group_id, members in (
        (account, "engineering", ["alice", "bob", "carol", "owner"]),
        (account, "reviewers", ["alice"]),
        (other_account, "engineering", ["alice"]),
    ):
        await manager.create_group(account_id, group_id)
        await manager.add_group_members(account_id, group_id, members)
    headers = {"X-API-Key": ROOT_KEY if caller == "root" else admin_key}
    url = f"/api/v1/admin/accounts/{account}/groups/engineering/members"

    single = await lightweight_admin_client.request(
        "DELETE", url, json={"user_ids": ["alice"]}, headers=headers
    )
    assert single.status_code == 200, single.text
    assert single.json()["result"] == {"removed": True}
    body = {"user_ids": ["alice", "bob", "carol", "bob", "nonmember", "missing"]}
    for removed in (True, False):
        response = await lightweight_admin_client.request("DELETE", url, json=body, headers=headers)
        assert response.status_code == 200, response.text
        assert response.json()["result"] == {"removed": removed}

    members = await lightweight_admin_client.get(url, headers=headers)
    assert members.json()["result"] == {"group_id": "engineering", "members": ["owner"]}
    assert await manager.get_group_members(account, "reviewers") == ["alice"]
    assert await manager.get_group_members(other_account, "engineering") == ["alice"]
    assert await manager.get_user_group_ids(account, "alice") == ("reviewers",)
    assert await manager.get_user_group_ids(account, "bob") == ()
    assert await manager.has_user(account, "alice")
    assert await manager.has_user(account, "bob")


async def test_remove_group_members_batch_enforces_permissions_and_group_existence(
    lightweight_admin_client, lightweight_admin_app
):
    manager = lightweight_admin_app.state.api_key_manager
    account = _uid()
    await manager.create_account(account, "owner")
    user_key = await manager.register_user(account, "alice")
    other_admin_key = await manager.create_account(_uid(), "other-owner")
    await manager.create_group(account, "engineering")
    await manager.add_group_members(account, "engineering", ["alice", "owner"])
    url = f"/api/v1/admin/accounts/{account}/groups/engineering/members"
    for headers, status in (
        ({"X-API-Key": user_key}, 403),
        ({"X-API-Key": other_admin_key}, 403),
        ({}, 401),
    ):
        response = await lightweight_admin_client.request(
            "DELETE", url, json={"user_ids": ["alice", "owner"]}, headers=headers
        )
        assert response.status_code == status, response.text
    for missing_url in (
        url.replace("/engineering/", "/missing/"),
        url.replace(f"/{account}/", "/missing-account/"),
    ):
        response = await lightweight_admin_client.request(
            "DELETE", missing_url, json={"user_ids": ["alice"]}, headers=root_headers()
        )
        assert response.status_code == 404, response.text
    assert await manager.get_group_members(account, "engineering") == ["alice", "owner"]


async def test_remove_group_members_batch_replaces_single_route_and_accepts_maximum_size(
    lightweight_admin_client, lightweight_admin_app
):
    manager = lightweight_admin_app.state.api_key_manager
    account = _uid()
    await manager.create_account(account, "alice")
    await manager.create_group(account, "engineering")
    await manager.add_group_members(account, "engineering", ["alice"])
    url = f"/api/v1/admin/accounts/{account}/groups/engineering/members"

    legacy = await lightweight_admin_client.delete(f"{url}/alice", headers=root_headers())
    assert legacy.status_code == 404, legacy.text
    assert await manager.get_group_members(account, "engineering") == ["alice"]
    response = await lightweight_admin_client.request(
        "DELETE", url, json={"user_ids": ["alice"] * 1000}, headers=root_headers()
    )
    assert response.status_code == 200, response.text
    assert response.json()["result"] == {"removed": True}
    assert await manager.get_group_members(account, "engineering") == []


@pytest.mark.parametrize(
    "body",
    [
        None,
        {},
        {"user_ids": []},
        {"user_ids": "alice"},
        {"user_ids": [1]},
        {"user_ids": [""]},
        {"user_ids": [None]},
        {"user_ids": ["alice"] * 1001},
        {"user_ids": ["alice"], "extra": True},
    ],
)
async def test_remove_group_members_batch_rejects_invalid_body(
    admin_client, admin_app, body, monkeypatch
):
    remove = AsyncMock()
    monkeypatch.setattr(admin_app.state.api_key_manager, "remove_group_members", remove)
    response = await admin_client.request(
        "DELETE",
        "/api/v1/admin/accounts/acme/groups/engineering/members",
        json=body,
        headers=root_headers(),
    )
    assert response.status_code == 400, response.text
    error = response.json()["error"]
    assert error["code"] == "INVALID_ARGUMENT"
    assert error["details"]["validation_errors"]
    remove.assert_not_awaited()


@pytest.mark.parametrize("include_summary", [False, True])
@pytest.mark.parametrize("include_credentials", [None, True, False])
async def test_user_list_credentials_follow_caller_role(
    lightweight_admin_client, lightweight_admin_app, include_summary, include_credentials
):
    manager = lightweight_admin_app.state.api_key_manager
    account = _uid()
    admin_key = await manager.create_account(account, "owner")
    keys = {"owner": admin_key}
    keys["alice"] = await manager.register_user(account, "alice")
    keys["manager"] = await manager.register_user(account, "manager", Role.ADMIN)
    params = {"include_summary": include_summary, "limit": 2, "page": 1}
    if include_credentials is not None:
        params["include_credentials"] = include_credentials
    url = f"/api/v1/admin/accounts/{account}/users"

    # Each ADMIN sees its own stored key in plaintext and only masked key_prefix
    # for every other user; ROOT sees every plaintext key.
    callers = [
        (admin_key, "owner", False),
        (keys["manager"], "manager", False),
        (keys["alice"], "alice", False),
        (ROOT_KEY, None, True),
    ]
    for caller_key, caller_id, is_root in callers:
        users = []
        for page in (1, 2):
            response = await lightweight_admin_client.get(
                url, params={**params, "page": page}, headers={"X-API-Key": caller_key}
            )
            assert response.status_code == 200
            result = response.json()["result"]
            if include_summary:
                assert result["total"] == result["account_total"] == 3
                if caller_id == "alice":
                    assert "key_count" not in result
                else:
                    assert result["key_count"] == 3
                result = result["users"]
            users.extend(result)
        assert len(users) == 3
        for user in users:
            key = keys[user["user_id"]]
            if caller_id == "alice" and user["user_id"] != caller_id:
                assert set(user) == {"user_id", "role"}
            elif include_credentials is False:
                assert user["api_key_available"] is True
                assert "api_key" not in user and "key_prefix" not in user
            elif is_root or user["user_id"] == caller_id:
                assert user["api_key"] == key
                assert "key_prefix" not in user
            else:
                account_part, user_part, secret = key.split(".")
                assert user["key_prefix"] == (
                    f"{account_part}.{user_part}.{'*' * (len(secret) - 4)}{secret[-4:]}"
                )
                assert "api_key" not in user
                assert key not in json.dumps(users)
                assert secret not in json.dumps(users)
        if not is_root and include_credentials is not False:
            payload = json.dumps(users)
            assert keys[caller_id] in payload
            for other_id, other_key in keys.items():
                if other_id != caller_id:
                    assert other_key not in payload
                    assert other_key.split(".")[2] not in payload
    assert (await manager.resolve_identity(keys["alice"])).user_id == "alice"
    response = await lightweight_admin_client.get(url, headers={"X-API-Key": keys["alice"]})
    assert response.status_code == 200


@pytest.mark.parametrize("seed", [None, "new-self-service-seed"])
async def test_user_can_rotate_only_their_own_key(
    lightweight_admin_client, lightweight_admin_app, seed
):
    manager = lightweight_admin_app.state.api_key_manager
    account = _uid()
    admin_key = await manager.create_account(account, "owner")
    old_key = await manager.register_user(account, "alice")
    await manager.create_account("other", "alice")
    headers = {"X-API-Key": old_key, "X-OpenViking-User": "owner", "X-OpenViking-Account": "other"}
    for target_account, target_user in [(account, "owner"), ("other", "alice")]:
        denied = await lightweight_admin_client.post(
            f"/api/v1/admin/accounts/{target_account}/users/{target_user}/key", headers=headers
        )
        assert denied.status_code == 403
    denied = await lightweight_admin_client.get(
        "/api/v1/admin/accounts/other/users", headers=headers
    )
    assert denied.status_code == 403
    response = await lightweight_admin_client.post(
        f"/api/v1/admin/accounts/{account}/users/alice/key",
        headers=headers,
        json={"seed": seed} if seed else {},
    )
    assert response.status_code == 200
    new_key = response.json()["result"]["user_key"]
    assert new_key != old_key
    url = f"/api/v1/admin/accounts/{account}/users"
    assert (
        await lightweight_admin_client.get(url, headers={"X-API-Key": old_key})
    ).status_code == 401
    current = await lightweight_admin_client.get(url, headers={"X-API-Key": new_key})
    assert current.status_code == 200
    assert current.json()["result"][1]["api_key"] == new_key
    assert (await manager.resolve_identity(admin_key)).role == Role.ADMIN


@pytest.mark.parametrize(
    "auth_mode,from_oauth",
    [("api_key", True), ("oidc", False), ("ldap", False), ("trusted", False)],
)
async def test_user_other_auth_cannot_disclose_or_rotate_personal_key(
    lightweight_admin_client, lightweight_admin_app, auth_mode, from_oauth
):
    from openviking.server.auth import get_request_context

    manager = lightweight_admin_app.state.api_key_manager
    account = _uid()
    await manager.create_account(account, "owner")
    key = await manager.register_user(account, "alice")
    lightweight_admin_app.state.config = lightweight_admin_app.state.config.model_copy(
        update={"auth_mode": auth_mode}
    )
    lightweight_admin_app.dependency_overrides[get_request_context] = lambda: RequestContext(
        UserIdentifier(account, "alice"),
        Role(Role.USER),
        from_oauth=from_oauth,
        api_key="identity-token",
    )
    response = await lightweight_admin_client.get(f"/api/v1/admin/accounts/{account}/users")
    assert response.status_code == 200
    assert all(set(row) == {"user_id", "role"} for row in response.json()["result"])
    response = await lightweight_admin_client.post(
        f"/api/v1/admin/accounts/{account}/users/alice/key"
    )
    assert response.status_code == 403
    assert (await manager.resolve_identity(key)).user_id == "alice"


async def test_in_flight_user_rotation_cannot_overwrite_admin_reset(
    lightweight_admin_client, lightweight_admin_app, monkeypatch
):
    manager = lightweight_admin_app.state.api_key_manager
    account = _uid()
    await manager.create_account(account, "owner")
    old_key = await manager.register_user(account, "alice")
    authenticated = asyncio.Event()
    resume = asyncio.Event()
    regenerate = manager.regenerate_key

    async def pause_user_rotation(*args, **kwargs):
        if kwargs.get("expected_api_key") == old_key:
            authenticated.set()
            await resume.wait()
        return await regenerate(*args, **kwargs)

    monkeypatch.setattr(manager, "regenerate_key", pause_user_rotation)
    path = f"/api/v1/admin/accounts/{account}/users/alice/key"
    pending = asyncio.create_task(
        lightweight_admin_client.post(path, headers={"X-API-Key": old_key})
    )
    try:
        await asyncio.wait_for(authenticated.wait(), timeout=5)
        reset = await lightweight_admin_client.post(path, headers={"X-API-Key": ROOT_KEY})
        assert reset.status_code == 200
        reset_key = reset.json()["result"]["user_key"]
    finally:
        resume.set()
        response = await asyncio.wait_for(pending, timeout=5)
    assert response.status_code == 401
    url = f"/api/v1/admin/accounts/{account}/users"
    assert (
        await lightweight_admin_client.get(url, headers={"X-API-Key": reset_key})
    ).status_code == 200
    assert (
        await lightweight_admin_client.get(url, headers={"X-API-Key": old_key})
    ).status_code == 401


@pytest.mark.parametrize(
    "key,expected",
    [
        ("YWNtZQ.YWxpY2U.abcdefghijklmnop", "YWNtZQ.YWxpY2U.************mnop"),
        ("YWNtZQ.YWxpY2U.abcdefgh", "YWNtZQ.YWxpY2U.****efgh"),
        ("YWNtZQ.YWxpY2U.abcde", "YWNtZQ.YWxpY2U.*bcde"),
        ("YWNtZQ.YWxpY2U.abcd", "YWNtZQ.YWxpY2U.****"),
        ("YWNtZQ.YWxpY2U.a", "YWNtZQ.YWxpY2U.*"),
        ("legacy-secret", "*************"),
        ("two.parts", "*********"),
        ("abcd", "****"),
        ("a", "*"),
    ],
)
async def test_user_key_mask_handles_malformed_and_short_keys(key, expected):
    from openviking.server.api_keys import APIKeyManager

    store = Mock()
    store.list_users_page = AsyncMock(
        return_value={
            "users": [
                {"user_id": "alice", "api_key": key},
                {"user_id": "hashed", "key_prefix": "existing-prefix"},
                {"user_id": "keyless"},
            ],
            "key_count": 2,
        }
    )
    result = await APIKeyManager("root", store).list_users_page("acme", mask_keys=True)
    assert result["users"] == [
        {"user_id": "alice", "key_prefix": expected},
        {"user_id": "hashed", "key_prefix": "existing-prefix"},
        {"user_id": "keyless"},
    ]
    assert result["key_count"] == 2
    store.list_users_page.assert_awaited_once_with("acme")


async def test_user_key_mask_reveals_only_the_viewers_own_key():
    from openviking.server.api_keys import APIKeyManager
    from openviking.server.api_keys.key_mgr import generate_api_key, mask_api_key

    alice_key = generate_api_key("acme", "alice")
    bob_key = generate_api_key("acme", "bob")
    other_alice_key = generate_api_key("other", "alice")
    rows = {
        "users": [
            {"user_id": "alice", "api_key": alice_key},
            {"user_id": "bob", "api_key": bob_key},
            # Stored key that does not belong to the row's declared identity.
            {"user_id": "carol", "api_key": other_alice_key},
            {"user_id": "hashed", "key_prefix": "existing-prefix"},
        ],
        "key_count": 3,
    }

    def store_with_rows():
        store = Mock()
        store.list_users_page = AsyncMock(return_value=deepcopy(rows))
        return store

    # Matching viewer: only the viewer's own row stays plaintext.
    result = await APIKeyManager("root", store_with_rows()).list_users_page(
        "acme", mask_keys=True, viewer_account_id="acme", viewer_user_id="alice"
    )
    assert result["users"] == [
        {"user_id": "alice", "api_key": alice_key},
        {"user_id": "bob", "key_prefix": mask_api_key(bob_key)},
        {"user_id": "carol", "key_prefix": mask_api_key(other_alice_key)},
        {"user_id": "hashed", "key_prefix": "existing-prefix"},
    ]

    # Account mismatch suppresses the plaintext reveal.
    result = await APIKeyManager("root", store_with_rows()).list_users_page(
        "acme", mask_keys=True, viewer_account_id="other", viewer_user_id="alice"
    )
    assert result["users"][0] == {"user_id": "alice", "key_prefix": mask_api_key(alice_key)}

    # User-only mismatch (row belongs to another account's identity) never reveals.
    result = await APIKeyManager("root", store_with_rows()).list_users_page(
        "acme", mask_keys=True, viewer_account_id="acme", viewer_user_id="carol"
    )
    assert result["users"][2] == {
        "user_id": "carol",
        "key_prefix": mask_api_key(other_alice_key),
    }

    # Without viewer identity everything is masked, including the caller's row.
    result = await APIKeyManager("root", store_with_rows()).list_users_page("acme", mask_keys=True)
    assert result["users"][0] == {"user_id": "alice", "key_prefix": mask_api_key(alice_key)}


async def test_user_list_hides_other_prefixes_and_mismatched_keys():
    from openviking.server.api_keys import APIKeyManager, generate_api_key

    store = Mock()
    store.list_users_page = AsyncMock(
        return_value={
            "users": [
                {
                    "user_id": "alice",
                    "api_key": generate_api_key("other", "alice"),
                    "key_prefix": "other-prefix",
                },
                {"user_id": "hashed", "key_prefix": "sensitive-prefix"},
            ],
            "key_count": 2,
        }
    )
    page = await APIKeyManager("root", store).list_users_page(
        "acme", hide_other_keys=True, viewer_account_id="acme", viewer_user_id="alice"
    )
    assert page["users"] == [{"user_id": "alice"}, {"user_id": "hashed"}]


@pytest.mark.parametrize("scope", ["account", "user"])
async def test_sqlite_identity_cleanup_with_tasks_exceeding_variable_limit(
    admin_client, admin_service, admin_app, monkeypatch, tmp_path, scope
):
    from openviking.service.compile.store_sqlite import SQLiteCompileStore
    from openviking.service.compile.targets import new_record
    from openviking.service.task.store_sqlite import SQLiteTaskWorkStore
    from openviking.service.task.tracker import TaskTracker, set_task_tracker
    from tests.service.test_task_store_sql_deletion import _LimitedConnection, _seed, _snapshot

    original_tracker = get_task_tracker()
    store = SQLiteTaskWorkStore(params={"path": str(tmp_path / "tasks.db"), "maxsize": 1})
    store._engine_options["connect_args"]["factory"] = _LimitedConnection
    await store.load()
    set_task_tracker(TaskTracker(store))
    compile_params = {"path": str(tmp_path / "compile.db"), "maxsize": 1}
    compile_store = SQLiteCompileStore(compile_params, "cleanup")
    other_compile_store = SQLiteCompileStore(compile_params, "other-service")
    try:
        await compile_store.load()
        await other_compile_store.load()
        monkeypatch.setattr(admin_service, "compile_config_cleanup", compile_store.delete_config)
        await admin_app.state.deletion_service.initialize()
        acct = _uid()
        response = await admin_client.post(
            "/api/v1/admin/accounts",
            json={"account_id": acct, "admin_user_id": "alice"},
            headers=root_headers(),
        )
        assert response.status_code == 200, response.text
        response = await admin_client.post(
            f"/api/v1/admin/accounts/{acct}/users",
            json={"user_id": "bob", "role": "user"},
            headers=root_headers(),
        )
        assert response.status_code == 200, response.text
        await _seed(store, [f"task-{i:03}" for i in range(80)], account=acct, user="bob")
        await _seed(store, ["alice-task"], account=acct, user="alice")
        foreign_account = _uid()
        record = new_record(
            {
                "from": ["viking://resources/source"],
                "to": "viking://resources/output",
                "skill": "viking://system/compile/example-skills/llm-wiki",
                "auto_update": True,
                "update_schedule": {"frequency": "daily", "hour": 8, "minute": 0},
            }
        )
        for account, user in ((acct, "bob"), (acct, "alice"), (foreign_account, "bob")):
            await compile_store.create_config(account, user, "wiki", record)
        await other_compile_store.create_config(acct, "bob", "wiki", record)
        ctx = RequestContext(user=UserIdentifier(acct, "bob"), role=Role.USER)
        uri = "viking://user/bob/memories/private.md"
        await admin_service.viking_fs.write_file(uri, "private", ctx=ctx)
        await _agfs_write(admin_service, "/local/other/resources/keep.md", "keep")

        vectors = admin_service.viking_fs.vector_store
        method = "delete_account_data" if scope == "account" else "delete_user_data"
        delete_vectors = AsyncMock(wraps=getattr(vectors, method))
        monkeypatch.setattr(vectors, method, delete_vectors)
        endpoint = f"/api/v1/admin/accounts/{acct}"
        if scope == "user":
            endpoint += "/users/bob"
        response = await admin_client.delete(endpoint, headers=root_headers())
        assert response.status_code == 202, response.text
        task = await _wait_for_task(admin_client, response.json()["result"]["task_id"])
        assert task["status"] == "completed", task
        assert task["result"] == {"deleted": True}
        assert delete_vectors.await_count == 1
        assert not await admin_service.viking_fs.exists(uri, ctx=ctx)
        assert await _agfs_exists(admin_service, "/local/other/resources/keep.md")
        manager = admin_app.state.api_key_manager
        assert not await manager.has_user(acct, "bob")
        assert await manager.get_deletion(acct, None if scope == "account" else "bob") is None
        snapshot = await _snapshot(store)
        for rows in snapshot.values():
            assert not any(row["task_id"].startswith("task-") for row in rows)
        alice = await store.get_task("alice-task", account_id=acct, user_id="alice")
        assert (alice is None) == (scope == "account")
        assert not [item async for item in compile_store.list_configs(acct, "bob")]
        alice_configs = [item async for item in compile_store.list_configs(acct, "alice")]
        assert len(alice_configs) == (0 if scope == "account" else 1)
        assert len([item async for item in compile_store.list_configs(foreign_account)]) == 1
        assert len([item async for item in other_compile_store.list_configs(acct, "bob")]) == 1
    finally:
        set_task_tracker(original_tracker)
        await other_compile_store.close()
        await compile_store.close()
        await store.close()


async def test_remove_user(
    admin_client: httpx.AsyncClient,
    admin_service: OpenVikingService,
    admin_app: FastAPI,
    monkeypatch,
):
    """Deletion revokes the user and removes only their private data, uploads, tasks,
    and embedded gateway state."""
    import openviking_gateway.app as gateway_module

    gateway = object()
    delete_gateway_data = AsyncMock()
    monkeypatch.setattr(gateway_module, "delete_data", delete_gateway_data)
    monkeypatch.setattr(admin_app.state.deletion_service, "_gateway_app", gateway)
    acct = _uid()
    created = await admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    admin_headers = {"X-API-Key": created.json()["result"]["user_key"]}
    resp = await admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users",
        json={"user_id": "bob", "role": "user"},
        headers=root_headers(),
    )
    bob_key = resp.json()["result"]["user_key"]
    bob_ctx = RequestContext(user=UserIdentifier(acct, "bob"), role=Role.USER)
    private_uri = "viking://user/bob/memories/private.md"
    await admin_service.viking_fs.write_file(private_uri, "private", ctx=bob_ctx)
    admin_app.state.api_key_manager.bind_data_policy_service(
        admin_service.privacy_configs.data_policies
    )
    await admin_app.state.api_key_manager.set_frozen_file(acct, "bob", "memories/private.md", True)
    alice_upload_uri = "viking://buckets/temp/alice/2026/12/21/up-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    bob_upload_uri = "viking://buckets/temp/bob/2026/12/21/up-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    alice_memory_uri = "viking://buckets/user/alice/memory/2026/12/23/fedcba9876543210.png"
    bob_memory_uri = "viking://buckets/user/bob/memory/2026/12/23/0123456789abcdef.png"
    alice_ctx = RequestContext(user=UserIdentifier(acct, "alice"), role=Role.USER)
    await admin_service.viking_fs.write_file_bytes(alice_memory_uri, b"alice image", ctx=alice_ctx)
    await admin_service.viking_fs.write_file_bytes(bob_memory_uri, b"bob image", ctx=bob_ctx)
    upload_ctx = RequestContext(user=UserIdentifier(acct, "alice"), role=Role.ROOT)
    for upload_uri, user_id in ((alice_upload_uri, "alice"), (bob_upload_uri, "bob")):
        owner_ctx = RequestContext(user=UserIdentifier(acct, user_id), role=Role.USER)
        await admin_service.viking_fs.write_file(
            f"{upload_uri}/content",
            "upload",
            ctx=owner_ctx,
        )
        await admin_service.viking_fs.write_file(
            f"{upload_uri}/meta",
            json.dumps({"account": acct, "user": user_id}),
            ctx=owner_ctx,
        )
    bob_task = await get_task_tracker().create(
        "session_commit",
        resource_id="bob-session",
        account_id=acct,
        user_id="bob",
    )
    from openviking.service.compile.targets import new_record

    compile_store = admin_service.compile.lifecycle.store
    compile_inputs = {
        "from": ["viking://resources/source"],
        "to": "viking://resources/output",
        "skill": "viking://system/compile/example-skills/llm-wiki",
    }
    bob_run = "cmp_" + "1" * 32
    await compile_store.create(acct, "bob", new_record(compile_inputs), compile_name="wiki")
    await compile_store.put_run(acct, "bob", "wiki", {"task_id": bob_run, "created_at": 1})
    await compile_store.create(acct, "alice", new_record(compile_inputs), compile_name="wiki")
    resp = await admin_client.delete(
        f"/api/v1/admin/accounts/{acct}/users/bob", headers=admin_headers
    )
    assert resp.status_code == 202
    task_id = resp.json()["result"]["task_id"]

    # The fence invalidates Bob before background cleanup finishes.
    resp = await admin_client.get(
        "/api/v1/fs/ls?uri=viking://",
        headers={"X-API-Key": bob_key},
    )
    assert resp.status_code == 401

    deletion_task = await _wait_for_task(admin_client, task_id)
    assert deletion_task["status"] == "completed"
    assert not await admin_service.viking_fs.exists(private_uri, ctx=bob_ctx)
    assert not await admin_service.viking_fs.exists(bob_upload_uri, ctx=upload_ctx)
    assert not await admin_service.viking_fs.exists("viking://buckets/user/bob", ctx=upload_ctx)
    assert await admin_service.viking_fs.exists(alice_upload_uri, ctx=upload_ctx)
    assert await admin_service.viking_fs.exists(alice_memory_uri, ctx=upload_ctx)
    assert not await admin_app.state.api_key_manager.has_user(acct, "bob")
    # Deleted identities cannot keep writing after the deletion fence is removed.
    with pytest.raises(FailedPreconditionError, match="deletion"):
        await admin_service.viking_fs.write_file(
            "viking://user/bob/memories/after-delete.md", "late", ctx=bob_ctx
        )
    delete_gateway_data.assert_awaited_once_with(gateway, acct, "bob")
    assert (
        await get_task_tracker().get(
            bob_task.task_id,
            account_id=acct,
            user_id="bob",
        )
        is None
    )
    assert await compile_store.get(acct, "bob", "wiki") is None
    assert await compile_store.get_run(acct, "bob", "wiki", bob_run) is None
    assert await compile_store.get(acct, "alice", "wiki") is not None

    missing = await admin_client.delete(
        f"/api/v1/admin/accounts/{acct}/users/bob",
        headers=root_headers(),
    )
    assert missing.status_code == 404


async def test_remove_user_blocks_storage_cleanup_while_tasks_are_active(
    admin_client: httpx.AsyncClient,
    admin_service: OpenVikingService,
    admin_app: FastAPI,
    monkeypatch,
):
    """Active upload tasks fail the cleanup before any storage is removed; retry succeeds."""
    acct = _uid()
    created = await admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    admin_headers = {"X-API-Key": created.json()["result"]["user_key"]}
    resp = await admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users",
        json={"user_id": "bob", "role": "user"},
        headers=root_headers(),
    )
    assert resp.status_code == 200, resp.text
    bob_ctx = RequestContext(user=UserIdentifier(acct, "bob"), role=Role.USER)
    alice_ctx = RequestContext(user=UserIdentifier(acct, "alice"), role=Role.USER)
    bob_uris = (
        "viking://buckets/temp/bob/2026/12/23/up-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/content",
        "viking://buckets/user/bob/memory/2026/12/23/0123456789abcdef.png",
        "viking://user/bob/memories/private.md",
    )
    alice_uri = "viking://buckets/user/alice/memory/2026/12/23/fedcba9876543210.png"
    for uri in bob_uris:
        await admin_service.viking_fs.write_file_bytes(uri, b"bob", ctx=bob_ctx)
    await admin_service.viking_fs.write_file_bytes(alice_uri, b"alice", ctx=alice_ctx)
    active_task = await get_task_tracker().create(
        "pack_import",
        resource_id="bob-upload",
        account_id=acct,
        user_id="bob",
    )
    # Exercise the storage guard directly instead of waiting on task cancellation.
    monkeypatch.setattr(admin_app.state.deletion_service, "_cancel_tasks", AsyncMock())

    resp = await admin_client.delete(
        f"/api/v1/admin/accounts/{acct}/users/bob", headers=admin_headers
    )
    assert resp.status_code == 202
    task_id = resp.json()["result"]["task_id"]
    failed = await _wait_for_task(admin_client, task_id)
    assert failed["status"] == "failed"
    assert "active tasks" in failed["error"]
    assert (await admin_app.state.api_key_manager.get_deletion(acct, "bob"))["task_id"] == task_id
    for uri in bob_uris:
        assert await admin_service.viking_fs.exists(uri, ctx=bob_ctx)
    assert await admin_service.viking_fs.exists(alice_uri, ctx=alice_ctx)

    await get_task_tracker().complete(active_task.task_id, {}, account_id=acct, user_id="bob")
    retried = await admin_client.delete(
        f"/api/v1/admin/accounts/{acct}/users/bob", headers=admin_headers
    )
    assert retried.status_code == 202
    retry_task_id = retried.json()["result"]["task_id"]
    assert retry_task_id != task_id
    completed = await _wait_for_task(admin_client, retry_task_id)
    assert completed["status"] == "completed", completed
    assert completed["result"] == {"deleted": True}
    for uri in bob_uris:
        assert not await admin_service.viking_fs.exists(uri, ctx=bob_ctx)
    assert await admin_service.viking_fs.exists(alice_uri, ctx=alice_ctx)


async def test_remove_user_retries_after_storage_lock_conflict(
    admin_client: httpx.AsyncClient,
    admin_service: OpenVikingService,
    admin_app: FastAPI,
    monkeypatch,
):
    """A held bucket lock fails after a short wait; the admin can retry DELETE later."""
    from openviking.service.deletion import service as deletion_module

    monkeypatch.setattr(deletion_module, "_CLEANUP_LOCK_TIMEOUT_SECONDS", 0.05)
    acct = _uid()
    created = await admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    admin_headers = {"X-API-Key": created.json()["result"]["user_key"]}
    resp = await admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users",
        json={"user_id": "bob", "role": "user"},
        headers=root_headers(),
    )
    assert resp.status_code == 200, resp.text
    bob_ctx = RequestContext(user=UserIdentifier(acct, "bob"), role=Role.USER)
    memory_uri = "viking://buckets/user/bob/memory/2026/12/23/0123456789abcdef.png"
    await admin_service.viking_fs.write_file_bytes(memory_uri, b"bob", ctx=bob_ctx)
    lock_ctx = RequestContext(user=UserIdentifier(acct, "alice"), role=Role.ROOT)
    lease = await admin_service.viking_fs.pathlock_tree(
        "viking://buckets/user/bob/memory", ctx=lock_ctx
    )
    try:
        resp = await admin_client.delete(
            f"/api/v1/admin/accounts/{acct}/users/bob", headers=admin_headers
        )
        assert resp.status_code == 202
        failed = await _wait_for_task(admin_client, resp.json()["result"]["task_id"])
        assert failed["status"] == "failed"
        assert "being processed" in failed["error"]
        assert await admin_service.viking_fs.exists(memory_uri, ctx=bob_ctx)
        assert await admin_app.state.api_key_manager.get_deletion(acct, "bob") is not None
    finally:
        await admin_service.viking_fs.async_agfs.pathlock_release(lease)
    retried = await admin_client.delete(
        f"/api/v1/admin/accounts/{acct}/users/bob", headers=admin_headers
    )
    assert retried.status_code == 202
    completed = await _wait_for_task(admin_client, retried.json()["result"]["task_id"])
    assert completed["status"] == "completed", completed
    assert not await admin_service.viking_fs.exists(memory_uri, ctx=bob_ctx)


async def test_remove_user_stale_cleanup_keeps_recreated_identity_data(
    admin_client: httpx.AsyncClient,
    admin_service: OpenVikingService,
    admin_app: FastAPI,
):
    """Late cleanup messages must not delete a user recreated with the same ID."""
    from openviking.storage.queuefs.queue_manager import QueueManager

    acct = _uid()
    created = await admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    admin_headers = {"X-API-Key": created.json()["result"]["user_key"]}
    resp = await admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users",
        json={"user_id": "bob", "role": "user"},
        headers=root_headers(),
    )
    assert resp.status_code == 200, resp.text
    bob_ctx = RequestContext(user=UserIdentifier(acct, "bob"), role=Role.USER)
    old_memory_uri = "viking://buckets/user/bob/memory/2026/12/23/0123456789abcdef.png"
    await admin_service.viking_fs.write_file_bytes(old_memory_uri, b"old", ctx=bob_ctx)
    resp = await admin_client.delete(
        f"/api/v1/admin/accounts/{acct}/users/bob", headers=admin_headers
    )
    assert resp.status_code == 202
    old_task_id = resp.json()["result"]["task_id"]
    assert (await _wait_for_task(admin_client, old_task_id))["status"] == "completed"

    replacement = await admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users",
        json={"user_id": "bob", "role": "user"},
        headers=root_headers(),
    )
    assert replacement.status_code == 200, replacement.text
    new_key = replacement.json()["result"]["user_key"]
    uris = (
        old_memory_uri,
        "viking://buckets/temp/bob/2026/12/23/up-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/content",
        "viking://user/bob/memories/private.md",
    )
    for uri in uris:
        await admin_service.viking_fs.write_file_bytes(uri, b"new", ctx=bob_ctx)

    # A late delivery of the original completed cleanup task is a no-op.
    assert (
        await admin_app.state.deletion_service._process(
            {
                "task_id": old_task_id,
                "account_id": acct,
                "user_id": "alice",
                "target": {"account_id": acct, "user_id": "bob"},
            }
        )
        is None
    )
    # A fresh cleanup task whose fence is gone reports stale and preserves data.
    queue = admin_service._queue_manager.get_queue(QueueManager.DATA_CLEANUP)
    late_task_id = str(uuid.uuid4())
    await get_task_tracker().create(
        "user_delete",
        task_id=late_task_id,
        resource_id=f"{acct}/bob",
        account_id=SYSTEM_TASK_ACCOUNT_ID,
        user_id=SYSTEM_TASK_USER_ID,
    )
    with bind_task_context(late_task_id, SYSTEM_TASK_ACCOUNT_ID, SYSTEM_TASK_USER_ID):
        await queue.enqueue(
            {
                "task_id": late_task_id,
                "account_id": SYSTEM_TASK_ACCOUNT_ID,
                "user_id": SYSTEM_TASK_USER_ID,
                "target": {"account_id": acct, "user_id": "bob"},
            }
        )
    skipped = await _wait_for_task(admin_client, late_task_id)
    assert skipped["status"] == "completed"
    assert skipped["result"] == {"deleted": False, "stale": True}
    for uri in uris:
        assert await admin_service.viking_fs.exists(uri, ctx=bob_ctx)
    assert (await admin_app.state.api_key_manager.resolve_identity(new_key)).user_id == "bob"


# ---- Role management ----


@pytest.mark.parametrize(
    ("actor_role", "promotion", "demotion"),
    [(Role.ROOT, "admin", "User"), (Role.ADMIN, "ADMIN", "user")],
)
async def test_root_or_admin_can_set_user_role(
    lightweight_admin_client: httpx.AsyncClient,
    lightweight_admin_app,
    actor_role: str,
    promotion: str,
    demotion: str,
):
    """ROOT and ADMIN can promote and demote account users without rotating keys."""
    acct = _uid()
    create_account = await lightweight_admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    assert create_account.status_code == 200, create_account.text
    alice_key = create_account.json()["result"]["user_key"]
    create_user = await lightweight_admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users",
        json={"user_id": "bob", "role": "user"},
        headers=root_headers(),
    )
    assert create_user.status_code == 200, create_user.text
    bob_key = create_user.json()["result"]["user_key"]
    headers = root_headers() if actor_role == Role.ROOT else {"X-API-Key": alice_key}
    manager = lightweight_admin_app.state.api_key_manager
    url = f"/api/v1/admin/accounts/{acct}/users"
    for requested_role, new_role, new_user, expected in (
        (promotion, Role.ADMIN, "charlie", 200),
        (demotion, Role.USER, "dana", 403),
    ):
        resp = await lightweight_admin_client.put(
            f"{url}/bob/role", json={"role": requested_role}, headers=headers
        )
        assert resp.status_code == 200, resp.text
        assert resp.json()["result"] == {"account_id": acct, "user_id": "bob", "role": new_role}
        assert (await manager.get_user(acct, "bob"))["role"] == new_role
        assert (await manager.resolve_identity(bob_key)).role == new_role
        register = await lightweight_admin_client.post(
            url, json={"user_id": new_user, "role": "user"}, headers={"X-API-Key": bob_key}
        )
        assert register.status_code == expected, register.text


@pytest.mark.parametrize("new_role", ["ROOT", "global", "invalid"])
async def test_set_user_role_rejects_unsupported_roles(
    lightweight_admin_client: httpx.AsyncClient,
    lightweight_admin_app,
    new_role: str,
):
    manager = lightweight_admin_app.state.api_key_manager
    acct = _uid()
    await manager.create_account(acct, "alice")
    bob_key = await manager.register_user(acct, "bob", Role.ADMIN)

    resp = await lightweight_admin_client.put(
        f"/api/v1/admin/accounts/{acct}/users/bob/role",
        json={"role": new_role},
        headers=root_headers(),
    )
    assert resp.status_code == 400
    error = resp.json()["error"]
    assert error["code"] == "INVALID_ARGUMENT"
    assert error["message"] == "set_user_role only supports user and admin roles."
    assert (await manager.resolve_identity(bob_key)).role == Role.ADMIN


@pytest.mark.parametrize("actor_role", [Role.USER, Role.ADMIN])
async def test_set_user_role_rejects_unauthorized_callers(
    lightweight_admin_client: httpx.AsyncClient,
    lightweight_admin_app,
    actor_role: str,
):
    """USER cannot change roles; ADMIN cannot change another account's roles."""
    manager = lightweight_admin_app.state.api_key_manager
    acct = _uid()
    await manager.create_account(acct, "alice")
    bob_key = await manager.register_user(acct, "bob", Role.USER)
    if actor_role == Role.ADMIN:
        actor_key = await manager.create_account(_uid(), "other-admin")
    else:
        actor_key = await manager.register_user(acct, "charlie", Role.USER)

    resp = await lightweight_admin_client.put(
        f"/api/v1/admin/accounts/{acct}/users/bob/role",
        json={"role": "admin"},
        headers={"X-API-Key": actor_key},
    )
    assert resp.status_code == 403
    assert (await manager.resolve_identity(bob_key)).role == Role.USER


async def test_admin_can_demote_self_and_loses_role_management_access(
    lightweight_admin_client: httpx.AsyncClient,
    lightweight_admin_app,
):
    manager = lightweight_admin_app.state.api_key_manager
    acct = _uid()
    alice_key = await manager.create_account(acct, "alice")
    await manager.register_user(acct, "bob", Role.ADMIN)

    resp = await lightweight_admin_client.put(
        f"/api/v1/admin/accounts/{acct}/users/alice/role",
        json={"role": "user"},
        headers={"X-API-Key": alice_key},
    )
    assert resp.status_code == 200
    assert (await manager.resolve_identity(alice_key)).role == Role.USER

    restore_role = await lightweight_admin_client.put(
        f"/api/v1/admin/accounts/{acct}/users/alice/role",
        json={"role": "admin"},
        headers={"X-API-Key": alice_key},
    )
    assert restore_role.status_code == 403


async def test_regenerate_key(admin_client: httpx.AsyncClient):
    """ROOT can regenerate a user's key."""
    acct = _uid()
    await admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    resp = await admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users",
        json={"user_id": "bob", "role": "user"},
        headers=root_headers(),
    )
    old_key = resp.json()["result"]["user_key"]

    resp = await admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users/bob/key",
        headers=root_headers(),
    )
    assert resp.status_code == 200
    new_key = resp.json()["result"]["user_key"]
    assert new_key != old_key

    # Old key invalid
    resp = await admin_client.get(
        "/api/v1/fs/ls?uri=viking://",
        headers={"X-API-Key": old_key},
    )
    assert resp.status_code == 401

    # New key valid
    resp = await admin_client.get(
        "/api/v1/fs/ls?uri=viking://",
        headers={"X-API-Key": new_key},
    )
    assert resp.status_code == 200


async def test_seeded_admin_key_endpoints(admin_client: httpx.AsyncClient):
    from openviking.server.api_keys import parse_api_key

    acct = _uid()
    resp = await admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice", "seed": "admin-seed"},
        headers=root_headers(),
    )
    assert resp.status_code == 200
    admin_key = resp.json()["result"]["user_key"]
    account_id, user_id, secret = parse_api_key(admin_key)
    assert account_id == acct
    assert user_id == "alice"
    assert secret == _seed_secret("alice", "admin-seed")

    resp = await admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users",
        json={"user_id": "bob", "role": "user", "seed": "bob-seed"},
        headers=root_headers(),
    )
    assert resp.status_code == 200
    old_key = resp.json()["result"]["user_key"]
    _, _, old_secret = parse_api_key(old_key)
    assert old_secret == _seed_secret("bob", "bob-seed")

    resp = await admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users/bob/key",
        json={"seed": "bob-new-seed"},
        headers=root_headers(),
    )
    assert resp.status_code == 200
    new_key = resp.json()["result"]["user_key"]
    _, _, new_secret = parse_api_key(new_key)
    assert new_secret == _seed_secret("bob", "bob-new-seed")
    assert new_key != old_key

    resp = await admin_client.get(
        "/api/v1/fs/ls?uri=viking://",
        headers={"X-API-Key": old_key},
    )
    assert resp.status_code == 401


async def test_empty_seed_rejected(admin_client: httpx.AsyncClient):
    acct = _uid()
    resp = await admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice", "seed": ""},
        headers=root_headers(),
    )
    assert resp.status_code == 400


# ---- Permission guard ----


async def test_user_role_cannot_register_users(admin_client: httpx.AsyncClient):
    """USER self-service does not grant user-management privileges."""
    acct = _uid()
    await admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    resp = await admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users",
        json={"user_id": "bob", "role": "user"},
        headers=root_headers(),
    )
    bob_key = resp.json()["result"]["user_key"]

    # USER cannot register users
    resp = await admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users",
        json={"user_id": "charlie", "role": "user"},
        headers={"X-API-Key": bob_key},
    )
    assert resp.status_code == 403


async def test_migration_endpoint_is_root_only_and_unsupported(
    lightweight_admin_app, lightweight_admin_client
):
    """The reserved endpoint rejects migration without relaxing ROOT authentication."""
    from openviking.server.auth import get_request_context

    url = "/api/v1/admin/migrate"
    response = await lightweight_admin_client.post(url)
    assert response.status_code == 401

    for payload in (None, {"action": "migrate"}, {"action": "cleanup"}):
        response = await lightweight_admin_client.post(url, headers=root_headers(), json=payload)
        assert response.status_code == 400
        body = response.json()
        assert body["status"] == "error"
        assert body["error"]["code"] == "INVALID_ARGUMENT"
        assert body["error"]["message"] == "Data migration is not currently supported."
        assert body.get("result") is None

    for role in (Role.ADMIN, Role.USER):
        lightweight_admin_app.dependency_overrides[get_request_context] = lambda role=role: (
            RequestContext(user=UserIdentifier("default", "default"), role=role)
        )
        response = await lightweight_admin_client.post(url)
        assert response.status_code == 403


async def test_session_storage_uses_canonical_uri(
    admin_service: OpenVikingService,
):
    """Canonical session URIs can read existing session storage."""
    ctx = RequestContext(user=UserIdentifier("default", "admin_user"), role=Role.USER)
    await _agfs_write(
        admin_service,
        "/local/default/user/admin_user/sessions/old-session/messages.jsonl",
        '{"role":"user"}\n',
    )
    await _agfs_write(
        admin_service,
        "/local/default/user/admin_user/sessions/old-session/.meta.json",
        '{"created_by_user_id":"admin_user"}',
    )

    assert (
        await admin_service.viking_fs.read_file(
            "viking://user/admin_user/sessions/old-session/messages.jsonl",
            ctx=ctx,
        )
        == '{"role":"user"}\n'
    )


@pytest_asyncio.fixture(scope="function")
async def trusted_admin_app(admin_service):
    from openviking.server.auth.plugins import TrustedAuthPlugin
    from openviking.server.auth.registry import get_registry

    config = ServerConfig(
        auth_mode="trusted",
        root_api_key=ROOT_KEY,
        trusted_identity_flush_interval_seconds=0,
    )
    app = create_app(config=config, service=admin_service)
    set_service(admin_service)

    # Initialize the plugin directly because the ASGI transport does not run lifespan.
    registry = get_registry()
    if registry.get("trusted") is None:
        registry.register(TrustedAuthPlugin)
    app.state.auth_plugin = registry.get("trusted")()
    await app.state.auth_plugin.initialize(app, admin_service, config)

    manager = app.state.api_key_manager
    if await manager.get_account("platform") is None:
        await manager.create_account("platform", "gateway-admin")

    return app


@pytest_asyncio.fixture(scope="function")
async def trusted_admin_client(trusted_admin_app):
    transport = httpx.ASGITransport(app=trusted_admin_app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as c:
        yield c


async def test_trusted_mode_root_can_create_account(
    trusted_admin_client: httpx.AsyncClient,
    trusted_admin_app,
):
    """Trusted ROOT requests should be able to create accounts."""
    acct = _uid()
    resp = await trusted_admin_client.post(
        "/api/v1/admin/accounts",
        json={
            "account_id": acct,
            "admin_user_id": "alice",
        },
        headers=trusted_headers(
            account="platform",
            user="gateway-admin",
            include_api_key=True,
        ),
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["result"]["account_id"] == acct
    assert body["result"]["admin_user_id"] == "alice"
    assert "user_key" not in body["result"]
    listed = await trusted_admin_client.get(
        "/api/v1/admin/accounts",
        headers=trusted_headers(account="platform", user="gateway-admin", include_api_key=True),
    )
    assert listed.status_code == 200
    account = next(item for item in listed.json()["result"] if item["account_id"] == acct)
    assert set(account) == {"account_id", "created_at", "user_count", "status"}
    assert account["status"] == "active"
    assert account["user_count"] == 1


async def test_trusted_mode_admin_can_register_user_in_own_account(
    trusted_admin_client: httpx.AsyncClient,
    trusted_admin_app,
):
    """Trusted ADMIN requests should be able to manage users in their own account."""
    acct = _uid()
    create_resp = await trusted_admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice"},
        headers=trusted_headers(
            account="platform",
            user="gateway-admin",
            include_api_key=True,
        ),
    )
    assert create_resp.status_code == 200

    resp = await trusted_admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users",
        json={"user_id": "bob", "role": "user"},
        headers=trusted_headers(
            account=acct,
            user="alice",
            include_api_key=True,
        ),
    )
    assert resp.status_code == 200
    assert resp.json()["result"]["account_id"] == acct
    assert resp.json()["result"]["user_id"] == "bob"
    assert "user_key" not in resp.json()["result"]

    users = await trusted_admin_client.get(
        f"/api/v1/admin/accounts/{acct}/users",
        params={"include_credentials": "false"},
        headers=trusted_headers(account=acct, user="alice", include_api_key=True),
    )
    assert users.status_code == 200
    assert all(user["api_key_available"] is False for user in users.json()["result"])

    rotated = await trusted_admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users/bob/key",
        headers=root_headers(),
    )
    assert rotated.status_code == 412
    assert rotated.json()["error"]["code"] == "FAILED_PRECONDITION"


async def test_trusted_mode_admin_can_list_users_with_account_only_in_url(
    trusted_admin_client: httpx.AsyncClient,
    trusted_admin_app,
):
    """Trusted ADMIN requests may omit X-OpenViking-Account when the URL already provides it."""
    acct = _uid()
    create_resp = await trusted_admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice"},
        headers=trusted_headers(
            account="platform",
            user="gateway-admin",
            include_api_key=True,
        ),
    )
    assert create_resp.status_code == 200

    for headers in ({"X-API-Key": ROOT_KEY}, {"X-API-Key": ROOT_KEY, "X-OpenViking-User": "alice"}):
        resp = await trusted_admin_client.get(
            f"/api/v1/admin/accounts/{acct}/users", headers=headers
        )
        assert resp.status_code == 200, resp.text
        assert [user["user_id"] for user in resp.json()["result"]] == ["alice"]


async def test_trusted_mode_admin_cannot_register_user_in_other_account(
    trusted_admin_client: httpx.AsyncClient,
    trusted_admin_app,
):
    """Trusted ADMIN requests should reject conflicting account identity."""
    acct = _uid()
    other = _uid()
    for account_id, admin_user_id in ((acct, "alice"), (other, "eve")):
        create_resp = await trusted_admin_client.post(
            "/api/v1/admin/accounts",
            json={"account_id": account_id, "admin_user_id": admin_user_id},
            headers=trusted_headers(
                account="platform",
                user="gateway-admin",
                include_api_key=True,
            ),
        )
        assert create_resp.status_code == 200

    resp = await trusted_admin_client.post(
        f"/api/v1/admin/accounts/{other}/users",
        json={"user_id": "bob", "role": "user"},
        headers=trusted_headers(
            account=acct,
            user="alice",
            include_api_key=True,
        ),
    )
    assert resp.status_code == 400
    assert resp.json()["error"]["code"] == "INVALID_ARGUMENT"


async def test_trusted_mode_admin_api_uses_trusted_gateway_identity(
    trusted_admin_client: httpx.AsyncClient,
    trusted_admin_app,
):
    """Trusted admin routes use the trusted gateway identity instead of tenant user role."""
    acct = _uid()
    manager = trusted_admin_app.state.api_key_manager
    create_resp = await trusted_admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "alice"},
        headers=trusted_headers(
            account="platform",
            user="gateway-admin",
            include_api_key=True,
        ),
    )
    assert create_resp.status_code == 200

    # Change alice to USER role
    await manager.set_role(acct, "alice", "user")

    resp = await trusted_admin_client.post(
        f"/api/v1/admin/accounts/{acct}/users",
        json={"user_id": "bob", "role": "user"},
        headers=trusted_headers(
            account=acct,
            user="alice",
            include_api_key=True,
        ),
    )
    assert resp.status_code == 200
    assert resp.json()["result"]["account_id"] == acct
    assert resp.json()["result"]["user_id"] == "bob"
    assert "user_key" not in resp.json()["result"]


async def test_trusted_mode_requires_matching_api_key_for_admin_api(
    trusted_admin_client: httpx.AsyncClient,
    trusted_admin_app,
):
    """Trusted admin requests should require the configured server API key when present."""
    resp = await trusted_admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": _uid(), "admin_user_id": "alice"},
        headers=trusted_headers(
            account="platform",
            user="gateway-admin",
            include_api_key=False,
        ),
    )
    assert resp.status_code == 401


async def test_user_page_summary_and_search_preserve_legacy_response(
    lightweight_admin_client: httpx.AsyncClient,
    lightweight_admin_app: FastAPI,
):
    acct = _uid()
    created = await lightweight_admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "owner"},
        headers=root_headers(),
    )
    assert created.status_code == 200
    manager = lightweight_admin_app.state.api_key_manager
    for index in range(1, 113):
        await manager.register_user(
            acct, f"user-{index}", Role.ADMIN if index == 112 else Role.USER
        )
    await manager.register_user(acct, "deleting-user", Role.ADMIN)
    await manager.begin_deletion(
        acct, "deleting-user", task_id="delete", owner_account_id=acct, owner_user_id="owner"
    )
    url = f"/api/v1/admin/accounts/{acct}/users"

    response = await lightweight_admin_client.get(
        url, params={"include_summary": True, "limit": 20, "page": 6}, headers=root_headers()
    )
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert len(result["users"]) == 13
    assert result["users"][-1]["user_id"] == "user-112"
    assert result["total"] == result["account_total"] == result["key_count"] == 113
    assert result["manager_count"] == 2

    response = await lightweight_admin_client.get(
        url,
        params={"include_summary": True, "limit": 20, "query": " UsEr-112 "},
        headers=root_headers(),
    )
    result = response.json()["result"]
    assert result["total"] == 1
    assert result["users"][0]["user_id"] == "user-112"
    assert result["account_total"] == 113
    assert result["manager_count"] == 2

    response = await lightweight_admin_client.get(
        url,
        params={"include_summary": True, "limit": 20, "query": "missing"},
        headers=root_headers(),
    )
    assert response.json()["result"]["total"] == 0
    assert response.json()["result"]["users"] == []
    assert response.json()["result"]["account_total"] == 113

    response = await lightweight_admin_client.get(url, headers=root_headers())
    assert isinstance(response.json()["result"], list)
    assert len(response.json()["result"]) == 113
    response = await lightweight_admin_client.get(
        url,
        params={"limit": 1, "page": 2, "name": "user-*", "role": "user"},
        headers=root_headers(),
    )
    assert response.json()["result"][0]["user_id"] == "user-2"

    hidden = await manager.list_users_page(acct, expose_key=False, limit=1)
    assert hidden["key_count"] == 0
    assert "api_key" not in hidden["users"][0]
    assert "key_prefix" not in hidden["users"][0]

    await manager.create_group(acct, "engineering")
    added = await lightweight_admin_client.put(
        f"/api/v1/admin/accounts/{acct}/groups/engineering/members",
        json={"user_ids": ["user-1", "user-2", "user-1"]},
        headers=root_headers(),
    )
    assert added.status_code == 200, added.text
    groups = await lightweight_admin_client.get(
        f"/api/v1/admin/accounts/{acct}/groups", headers=root_headers()
    )
    assert groups.status_code == 200, groups.text
    assert groups.json()["result"] == [{"group_id": "engineering", "member_count": 2}]


async def test_user_page_summary_respects_account_access(lightweight_admin_client):
    acct = _uid()
    response = await lightweight_admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": acct, "admin_user_id": "owner"},
        headers=root_headers(),
    )
    admin_key = response.json()["result"]["user_key"]
    own = await lightweight_admin_client.get(
        f"/api/v1/admin/accounts/{acct}/users?include_summary=true&limit=20",
        headers={"X-API-Key": admin_key},
    )
    assert own.status_code == 200
    assert own.json()["result"]["account_total"] == 1
    denied = await lightweight_admin_client.get(
        "/api/v1/admin/accounts/default/users?include_summary=true&limit=20",
        headers={"X-API-Key": admin_key},
    )
    assert denied.status_code == 403


@pytest.mark.parametrize("cli_host", [None, "127.0.0.1"])
async def test_server_restart_requires_root_and_valid_revision(
    lightweight_admin_client,
    lightweight_admin_app,
    template_account,
    tmp_path,
    monkeypatch,
    cli_host,
):
    import os

    from openviking.config.config_file import read_config_file
    from openviking.server.restart import RestartController, RestartRecovery
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton

    account_id, admin_headers = template_account
    user = await lightweight_admin_client.post(
        f"/api/v1/admin/accounts/{account_id}/users",
        headers=admin_headers,
        json={"user_id": "restart-test-user"},
    )
    assert user.status_code == 200
    user_headers = {"X-API-Key": user.json()["result"]["user_key"]}
    stopped = Mock()
    monkeypatch.delenv("OPENVIKING_RESTART_RECOVERY", raising=False)
    monkeypatch.delenv("OPENVIKING_RESTART_ROLLED_BACK", raising=False)
    controller = RestartController(stopped, RestartRecovery())
    lightweight_admin_app.state.restart_controller = controller
    path = tmp_path / "ov.conf"
    server = {}
    server_overrides = {}
    if cli_host:
        server = {"host": "0.0.0.0", "auth_mode": "trusted", "root_api_key": ROOT_KEY}
        server_overrides = {"host": cli_host}
        lightweight_admin_app.state.server_config_overrides = server_overrides
    path.write_text(
        json.dumps(
            {
                "server": server,
                "vlm": {"provider": "openai", "model": "gpt-4o", "api_key": "test-key"},
            }
        )
    )
    monkeypatch.setattr(OpenVikingConfigSingleton, "_config_file", path)
    monkeypatch.setattr(OpenVikingConfigSingleton, "_config_file_content", path.read_bytes())
    revision = read_config_file(server_overrides)["revision"]
    url = "/api/v1/admin/restart"
    for headers in [admin_headers, user_headers, {}]:
        assert (
            await lightweight_admin_client.get(
                "/api/v1/admin/configuration?source=file", headers=headers
            )
        ).status_code in (401, 403)
        assert (
            await lightweight_admin_client.post(url, headers=headers, json={"revision": revision})
        ).status_code in (401, 403)
    stopped.assert_not_called()
    assert not controller.requested
    status = await lightweight_admin_client.get(
        "/api/v1/admin/configuration?source=file", headers=root_headers()
    )
    assert status.json()["result"]["restart"]["supported"]
    assert status.headers["cache-control"] == "no-store"
    stale = await lightweight_admin_client.post(
        url, headers=root_headers(), json={"revision": "stale"}
    )
    assert stale.status_code == 400
    stopped.assert_not_called()
    original = path.read_bytes()
    accepted = await lightweight_admin_client.post(
        url, headers=root_headers(), json={"revision": revision}
    )
    assert accepted.status_code == 202
    assert accepted.json()["result"]["instance_id"] == controller.instance_id
    assert accepted.json()["result"]["restarting"]
    stopped.assert_called_once()
    recovery = json.loads(os.environ["OPENVIKING_RESTART_RECOVERY"])
    assert recovery["revision"] == revision
    with open(recovery["backup"], "rb") as backup:
        assert backup.read() == original
    assert path.read_bytes() == original
    blocked = await lightweight_admin_client.patch(
        "/api/v1/admin/configuration",
        params={"source": "file"},
        headers=root_headers(),
        json={"revision": revision, "content": original.decode()},
    )
    assert blocked.status_code == 412


@pytest.mark.parametrize(
    "invalid_server",
    [
        {"port": "invalid"},
        {"root_api_key": ""},
        {"auth_mode": "api_key"},
        {"auth_mode": "trusted", "host": "127.0.0.1"},
        {"auth_mode": "dev", "host": "0.0.0.0"},
    ],
)
async def test_server_restart_unsupported_or_invalid_file_does_not_stop(
    lightweight_admin_client,
    lightweight_admin_app,
    tmp_path,
    monkeypatch,
    invalid_server,
):
    import hashlib

    from openviking.server.restart import RestartController
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton

    path = tmp_path / "ov.conf"
    path.write_text("{}")
    monkeypatch.setattr(OpenVikingConfigSingleton, "_config_file", path)
    url = "/api/v1/admin/restart"
    status = await lightweight_admin_client.get(
        "/api/v1/admin/configuration?source=file", headers=root_headers()
    )
    assert not status.json()["result"]["restart"]["supported"]
    assert (
        await lightweight_admin_client.post(url, headers=root_headers(), json={"revision": "r"})
    ).status_code == 412
    stopped = Mock()
    lightweight_admin_app.state.restart_controller = RestartController(stopped)
    path.write_text(json.dumps({"server": invalid_server}))
    monkeypatch.setattr(OpenVikingConfigSingleton, "_config_file", path)
    response = await lightweight_admin_client.post(
        url,
        headers=root_headers(),
        json={"revision": hashlib.sha256(path.read_bytes()).hexdigest()},
    )
    assert response.status_code == 400
    stopped.assert_not_called()


@pytest.fixture
def private_probe_config(monkeypatch, tmp_path):
    from openviking_cli.utils.config.open_viking_config import (
        OpenVikingConfig,
        OpenVikingConfigSingleton,
    )

    config = OpenVikingConfig.from_dict(
        {
            "storage": {"workspace": str(tmp_path)},
            "vlm": {"provider": "openai", "model": "test-model", "api_key": "test-key"},
            "embedding": {
                "dense": {
                    "provider": "openai",
                    "model": "embedding",
                    "api_key": "test-key",
                    "dimension": 8,
                }
            },
        }
    )
    monkeypatch.setattr(OpenVikingConfigSingleton, "_instance", config)


async def test_private_model_probe_requires_authentication(
    private_probe_config, lightweight_admin_client, monkeypatch
):
    probe = AsyncMock(return_value={"ok": True, "ms": 1})
    monkeypatch.setattr("openviking.server.model_connection_test.probe_model", probe)
    response = await lightweight_admin_client.post(
        "/api/v1/admin/configuration/test-model",
        json={"kind": "vlm", "config": {"provider": "openai"}},
    )
    assert response.status_code == 401
    probe.assert_not_awaited()


async def test_private_model_probe_is_hidden_and_root_only(
    private_probe_config, lightweight_admin_app, lightweight_admin_client, monkeypatch
):
    from openviking.server.auth import get_request_context

    probe = AsyncMock(return_value={"ok": True, "ms": 1})
    monkeypatch.setattr("openviking.server.model_connection_test.probe_model", probe)
    schema = lightweight_admin_app.openapi()
    assert "/api/v1/admin/configuration/test-model" not in schema["paths"]
    assert "ModelConnectionTestRequest" not in schema.get("components", {}).get("schemas", {})
    for role in (Role.ADMIN, Role.USER):
        lightweight_admin_app.dependency_overrides[get_request_context] = lambda role=role: (
            RequestContext(user=UserIdentifier("default", "default"), role=role)
        )
        response = await lightweight_admin_client.post(
            "/api/v1/admin/configuration/test-model",
            json={"kind": "vlm", "config": {"provider": "openai"}},
        )
        assert response.status_code == 403
    probe.assert_not_awaited()


async def test_private_model_probe_passes_draft_without_saving(
    private_probe_config, lightweight_admin_client, monkeypatch, tmp_path
):
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton

    config_path = tmp_path / "ov.conf"
    config = get_openviking_config()
    original_vlm = config.vlm.model_dump()
    config_path.write_text(config.model_dump_json())
    original_file = config_path.read_bytes()
    monkeypatch.setattr(OpenVikingConfigSingleton, "_config_file", config_path)
    probe = AsyncMock(return_value={"ok": True, "ms": 12})
    monkeypatch.setattr("openviking.server.model_connection_test.probe_model", probe)
    body = {
        "kind": "vlm",
        "config": {"provider": "openai", "model": "draft-model", "api_key": "draft-secret"},
        "fallback": {"model": "o3"},
        "thinking": True,
    }
    response = await lightweight_admin_client.post(
        "/api/v1/admin/configuration/test-model", headers={"X-API-Key": ROOT_KEY}, json=body
    )
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert response.json()["result"] == {"ok": True, "ms": 12}
    assert "draft-secret" not in response.text
    probe.assert_awaited_once_with("vlm", body["config"], body["fallback"], True, "dense")
    assert config_path.read_bytes() == original_file
    assert get_openviking_config().vlm.model_dump() == original_vlm


# ---- Exact account/user existence probes ----


async def test_get_account_returns_credential_free_metadata_or_404(
    lightweight_admin_client,
):
    account_id = _uid()
    missing = await lightweight_admin_client.get(
        f"/api/v1/admin/accounts/{account_id}", headers=root_headers()
    )
    assert missing.status_code == 404

    created = await lightweight_admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": account_id, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    assert created.status_code == 200
    denied = await lightweight_admin_client.get(
        f"/api/v1/admin/accounts/{account_id}",
        headers={"X-API-Key": created.json()["result"]["user_key"]},
    )
    assert denied.status_code == 403, denied.text

    response = await lightweight_admin_client.get(
        f"/api/v1/admin/accounts/{account_id}", headers=root_headers()
    )
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert result == {
        "account_id": account_id,
        "created_at": result["created_at"],
        "user_count": 1,
        "status": "active",
    }
    # Existence metadata must never carry credentials.
    body = response.text
    for secret_field in ("api_key", "user_key", "key_prefix", "seed"):
        assert secret_field not in body


async def test_user_point_read_returns_role_without_credentials(
    lightweight_admin_client,
):
    account_id = _uid()
    created = await lightweight_admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": account_id, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    assert created.status_code == 200
    admin_headers = {"X-API-Key": created.json()["result"]["user_key"]}

    registered = await lightweight_admin_client.post(
        f"/api/v1/admin/accounts/{account_id}/users",
        json={"user_id": "bob"},
        headers=admin_headers,
    )
    assert registered.status_code == 200

    for user_id, role in (("alice", "admin"), ("bob", "user")):
        response = await lightweight_admin_client.get(
            f"/api/v1/admin/accounts/{account_id}/users/{user_id}",
            headers=root_headers(),
        )
        assert response.status_code == 200, response.text
        assert response.json()["result"] == {"user_id": user_id, "role": role}
        # The point read is defined as a credential-free membership probe; weld
        # that contract shut so no credential field can ever leak through it.
        for secret_field in ("api_key", "user_key", "key_prefix", "seed"):
            assert secret_field not in response.text

    unknown_user = await lightweight_admin_client.get(
        f"/api/v1/admin/accounts/{account_id}/users/ghost",
        headers=root_headers(),
    )
    assert unknown_user.status_code == 404
    assert unknown_user.json()["error"]["message"] == "User not found: ghost"

    # An unknown account bubbles up the account-level 404 from the refresh,
    # matching list_users rather than masquerading as a missing user.
    unknown_account_id = _uid()
    unknown_account = await lightweight_admin_client.get(
        f"/api/v1/admin/accounts/{unknown_account_id}/users/alice",
        headers=root_headers(),
    )
    assert unknown_account.status_code == 404
    assert unknown_account.json()["error"]["message"] == f"Account not found: {unknown_account_id}"


async def test_user_point_read_admin_scoped_to_own_account(lightweight_admin_client):
    account_id = _uid()
    other = _uid()
    created = await lightweight_admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": account_id, "admin_user_id": "alice"},
        headers=root_headers(),
    )
    admin_headers = {"X-API-Key": created.json()["result"]["user_key"]}
    await lightweight_admin_client.post(
        "/api/v1/admin/accounts",
        json={"account_id": other, "admin_user_id": "alice"},
        headers=root_headers(),
    )

    own = await lightweight_admin_client.get(
        f"/api/v1/admin/accounts/{account_id}/users/alice",
        headers=admin_headers,
    )
    assert own.status_code == 200
    assert own.json()["result"] == {"user_id": "alice", "role": "admin"}

    denied = await lightweight_admin_client.get(
        f"/api/v1/admin/accounts/{other}/users/alice",
        headers=admin_headers,
    )
    assert denied.status_code == 403


async def test_user_point_read_sees_peer_process_writes_without_a_list(
    admin_client: httpx.AsyncClient,
    admin_app: FastAPI,
    admin_service: OpenVikingService,
):
    """Point read must not depend on a preceding list to refresh the registry.

    With the account-store watcher off (the default), a user created or re-roled
    by a peer process landed in the shared store but not in this instance's
    memory. The membership probe refreshes on demand, so it must not return a
    stale 404 or a stale role.
    """
    writer = build_api_key_manager(
        root_key=ROOT_KEY,
        viking_fs=admin_service.viking_fs,
    )
    await writer.load()
    try:
        acct = _uid()
        await writer.create_account(acct, "alice")
        await writer.register_user(acct, "bob", role="user")

        # The serving instance never listed this account, so bob is only in the
        # peer's store. The probe must still resolve him.
        created = await admin_client.get(
            f"/api/v1/admin/accounts/{acct}/users/bob",
            headers=root_headers(),
        )
        assert created.status_code == 200, created.text
        assert created.json()["result"] == {"user_id": "bob", "role": "user"}

        # A peer-side role change must be reflected too, not served from stale
        # memory.
        await writer.set_role(acct, "bob", "admin")
        rerole = await admin_client.get(
            f"/api/v1/admin/accounts/{acct}/users/bob",
            headers=root_headers(),
        )
        assert rerole.status_code == 200, rerole.text
        assert rerole.json()["result"] == {"user_id": "bob", "role": "admin"}
    finally:
        await writer.close()


@pytest_asyncio.fixture
async def acl_account_client(monkeypatch, tmp_path):
    from openviking_cli.utils.config.open_viking_config import (
        OpenVikingConfig,
        OpenVikingConfigSingleton,
    )

    config = OpenVikingConfig.model_validate({"storage": {"workspace": str(tmp_path)}})
    monkeypatch.setattr(OpenVikingConfigSingleton, "_instance", config)
    app = _build_lightweight_admin_test_app()
    await app.state.fake_service.runtime_config_manager.initialize()
    await app.state.api_key_manager.load()
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        yield app, client


@pytest.mark.parametrize("operation", ["grant", "revoke", "set"])
async def test_acl_principals_are_account_scoped(acl_account_client, monkeypatch, operation):
    from openviking.server.auth.plugins import ApiKeyAuthPlugin
    from openviking.server.routers import acl as acl_router
    from openviking.service.filesystem.service import FSService
    from openviking.storage.viking_fs import VikingFS
    from tests.storage.test_vector_transfer import _RealAclMemoryTransferBackend, _record

    app, client = acl_account_client
    manager = app.state.api_key_manager
    owner_key = await manager.create_account("acct", "alice")
    await manager.create_account("other", "bob")
    await manager.create_group("other", "outsiders")
    await manager.register_user("acct", "carol")
    uri = "viking://resources/photo.txt"
    backend = _RealAclMemoryTransferBackend([_record("photo", uri)])
    monkeypatch.setattr(backend, "get_strict", backend.get)
    agfs = _FakeAGFS()
    agfs.write("/local/acct/resources/photo.txt", b"photo")
    fs = VikingFS(agfs=agfs, vector_store=backend, acl_manager=backend.acl_manager)
    service = app.state.fake_service
    service.viking_fs = fs
    service.fs = FSService(viking_fs=fs)
    monkeypatch.setattr(
        "openviking.server.auth.plugins.api_key.build_api_key_manager", lambda **kwargs: manager
    )
    app.state.service_name = "test"
    plugin = ApiKeyAuthPlugin()
    await plugin.initialize(app, service, app.state.config)
    app.state.auth_plugin = plugin
    app.include_router(acl_router.router)

    async def mutate(principal):
        if operation == "set":
            return await client.put(
                "/api/v1/acl",
                json={"uri": uri, "entries": [{"principal": principal, "level": "read"}]},
                headers={"X-API-Key": owner_key},
            )
        return await client.post(
            f"/api/v1/acl/{operation}",
            json={
                "uri": uri,
                "principal": principal,
                **({"level": "read"} if operation == "grant" else {}),
            },
            headers={"X-API-Key": owner_key, "X-OpenViking-User": "bob"},
        )

    # The same URI resolves only in the caller's account, even after an ACL mutation.
    other = RequestContext(user=UserIdentifier("other", "bob"), role=Role(Role.ADMIN))
    with pytest.raises(OpenVikingError, match="File not found"):
        await fs.read(uri, ctx=other)
    before = deepcopy(backend.records)
    response = await mutate("user:bob")
    assert response.status_code == 400, response.text
    assert "cross-account" in response.json()["error"]["message"]
    assert backend.records == before

    for principal in ("user:missing", "group:missing", "group:outsiders"):
        response = await mutate(principal)
        assert response.status_code == 400, response.text
    await manager.create_group("acct", "readers")
    for principal in ("user:carol", "user:*", "group:readers"):
        response = await mutate(principal)
        assert response.status_code == 200, response.text

    # Validate ingestion ACLs before content mutation, including mixed valid/invalid entries.
    owner = RequestContext(user=UserIdentifier("acct", "alice"), role=Role(Role.ADMIN))
    before = deepcopy(backend.records)
    with pytest.raises(OpenVikingError, match="cross-account"):
        await fs.prepare_acl_update(
            "viking://resources/new.txt",
            {"entries": [{"principal": "user:bob", "level": "read"}]},
            owner,
        )
    with pytest.raises(OpenVikingError, match="cross-account"):
        await fs.set_acl(
            uri,
            [
                {"principal": "user:carol", "level": "read"},
                {"principal": "user:bob", "level": "read"},
            ],
            ctx=owner,
        )
    assert backend.records == before
    from openviking.storage.acl import AclMode
    from openviking_cli.exceptions import PermissionDeniedError

    local = RequestContext(user=UserIdentifier("acct", "carol"), role=Role(Role.USER))
    await fs.set_acl(uri, [], acl_mode=AclMode.RESTRICTED, ctx=owner)
    with pytest.raises(PermissionDeniedError):
        await fs.read(uri, ctx=local)
    await fs.grant_acl(uri, "user:carol", "read", ctx=owner)
    assert await fs.read(uri, ctx=local) == b"photo"
    await fs.revoke_acl(uri, "user:carol", ctx=owner)
    with pytest.raises(PermissionDeniedError):
        await fs.read(uri, ctx=local)
    # An identical user id in both accounts still refers only to the local member.
    await manager.register_user("acct", "bob")
    response = await mutate("user:bob")
    assert response.status_code == 200, response.text
    with pytest.raises(OpenVikingError, match="File not found"):
        await fs.read(uri, ctx=other)
