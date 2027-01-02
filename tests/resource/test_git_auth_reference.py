# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Credential references survive storage and refresh at every Git network operation."""

import asyncio
import base64
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.parse.accessors.git_accessor import GitAccessor
from openviking.parse.mode import ParseMode
from openviking.resource.git_watch_auth import git_http_auth_config_from_state
from openviking.resource.watch_manager import WatchManager, WatchTask
from openviking.resource.watch_types import WatchRun
from openviking.server.identity import RequestContext, Role
from openviking.service.resource.service import ResourceService
from openviking.utils import git_credentials
from openviking.utils.git_auth import GitHttpAuthConfig
from openviking.utils.git_credentials import (
    GitAuthReference,
    parse_git_auth_config,
    register_git_credential_provider,
)
from openviking_cli.exceptions import InvalidArgumentError, OpenVikingError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.open_viking_config import (
    OpenVikingConfig,
    OpenVikingConfigSingleton,
)

URL = "https://private.example/org/repo.git"
AUTH = {"provider": "test", "credential_id": "app-1"}
SHA = "a" * 40


@pytest.fixture
def provider(monkeypatch):
    monkeypatch.setattr(git_credentials, "_PROVIDERS", {})
    config = OpenVikingConfig()
    monkeypatch.setattr(OpenVikingConfigSingleton, "get_instance", lambda: config)
    tokens = iter(("fresh-1", "fresh-2", "fresh-3", "fresh-4"))

    def resolve(reference, repo_url):
        assert repo_url == URL
        return GitHttpAuthConfig(reference.credential_id, next(tokens))

    provider = SimpleNamespace(
        normalize_source=lambda ref, source: source, resolve=AsyncMock(side_effect=resolve)
    )
    register_git_credential_provider("test", provider)
    return provider


@pytest.fixture
def git_process(monkeypatch):
    calls = []

    async def execute(*args, **kwargs):
        command = next((arg for arg in args if arg in {"ls-remote", "clone", "fetch"}), None)
        env = kwargs.get("env") or {}
        headers = [v for v in env.values() if v.startswith("Authorization: Basic ")]
        credential = base64.b64decode(headers[-1].split()[-1]).decode() if headers else None
        calls.append((command, credential))
        stdout = f"{SHA}\tHEAD\n" if "ls-remote" in args else SHA if "rev-parse" in args else ""
        return SimpleNamespace(
            returncode=0, communicate=AsyncMock(return_value=(stdout.encode(), b""))
        )

    monkeypatch.setattr(asyncio, "create_subprocess_exec", execute)
    return calls


@pytest.mark.parametrize(
    "auth",
    [
        {"provider": "", "credential_id": "app"},
        {"provider": "test", "credential_id": ""},
        {**AUTH, "token": "secret"},
    ],
)
def test_invalid_or_mixed_reference_rejected(auth):
    with pytest.raises(InvalidArgumentError):
        parse_git_auth_config(auth, URL)


@pytest.mark.parametrize(
    "name,error,expected",
    [
        ("missing", None, OpenVikingError),
        ("test", None, OpenVikingError),
        ("test", RuntimeError("SDK secret-value"), OpenVikingError),
        ("test", asyncio.TimeoutError(), OpenVikingError),
        ("test", asyncio.CancelledError(), asyncio.CancelledError),
    ],
)
async def test_resolution_failure_never_starts_git(provider, git_process, name, error, expected):
    provider.resolve = AsyncMock(side_effect=error, return_value=None)
    with pytest.raises(expected) as caught:
        await GitAccessor()._run_git(
            ["git", "clone", URL], auth_reference=GitAuthReference(name, "app-1"), repo_url=URL
        )
    assert not git_process
    if expected is OpenVikingError:
        assert caught.value.code == "GIT_AUTH_FAILED"
        assert "secret-value" not in str(caught.value)


async def test_preflight_clone_fetch_and_probe_refresh_credentials(provider, git_process):
    accessor = GitAccessor()
    assert accessor.can_handle(URL, auth_config=AUTH)
    await ResourceService()._preflight_git_source(URL, auth_config=GitAuthReference(**AUTH))
    resource = await accessor.access(URL, auth_config=AUTH, commit=SHA)
    resource.cleanup()
    await accessor.probe_git_remote_head(URL, auth_config=AUTH)
    assert [call for call in git_process if call[0]] == [
        ("ls-remote", "app-1:fresh-1"),
        ("clone", "app-1:fresh-2"),
        ("fetch", "app-1:fresh-3"),
        ("ls-remote", "app-1:fresh-4"),
    ]


async def test_reference_survives_task_and_watch_roundtrip(provider, git_process, monkeypatch):
    service = ResourceService()
    plan = await service._prepare_standard_source_plan(
        path=URL,
        ctx=RequestContext(UserIdentifier("default", "default"), Role.USER),
        mode=ParseMode.DEFAULT,
        allow_local_path_resolution=False,
        processor_kwargs={"auth_config": AUTH},
        watch_auth_state=None,
    )
    assert "auth_config" not in plan.processor_args
    task = WatchTask(
        path=URL,
        auth_state=plan.task_auth,
        source_checkpoint={"kind": "git", "head_sha": SHA, "instruction": ""},
    )
    stored = json.dumps(task.to_storage_dict())
    restored = WatchTask.from_dict(json.loads(stored))
    assert restored.auth_state is not None
    assert git_http_auth_config_from_state(restored.auth_state, URL) == AUTH
    kwargs, watch_auth = service._restore_source_task_auth(
        SimpleNamespace(path=URL, watch_interval=1, skip_watch_management=False, args={}),
        restored.auth_state,
    )
    assert kwargs == {"auth_config": AUTH} and watch_auth == restored.auth_state
    with pytest.raises(InvalidArgumentError):
        git_http_auth_config_from_state(restored.auth_state, "https://attacker.example/repo.git")

    refresh = AsyncMock(return_value={"status": "success"})
    manager = WatchManager(
        None, object(), resource_service=SimpleNamespace(refresh_resource=refresh)
    )
    monkeypatch.setattr(
        "openviking.resource.watch_manager.ensure_public_remote_target", lambda url: None
    )
    run = WatchRun(restored.task_id, "run", restored)
    assert (await manager._submit_resource(run, None)).status == "completed"
    refresh.assert_not_awaited()
    restored.source_checkpoint = None
    await manager._submit_resource(run, None)
    assert refresh.await_args.kwargs["auth_config"] == AUTH
    assert refresh.await_args.kwargs["git_head_sha_hint"] == SHA
    assert "fresh-" not in json.dumps(restored.to_storage_dict())


@pytest.mark.parametrize("active", [True, False])
async def test_inline_watch_keeps_reference_for_unconfigured_host(provider, monkeypatch, active):
    service = ResourceService(
        viking_fs=SimpleNamespace(_ensure_access=AsyncMock()),
        resource_processor=SimpleNamespace(),
        skill_processor=SimpleNamespace(),
    )
    service._connector_delegate = SimpleNamespace(
        should_delegate=lambda *a, **k: pytest.fail("Reference delegated to Connector")
    )
    ingest = AsyncMock(return_value={"status": "success", "root_uri": "viking://resources/repo"})
    monkeypatch.setattr(service, "_execute_resource_ingestion", ingest)
    await service.add_resource(
        URL,
        RequestContext(UserIdentifier("default", "default"), Role.USER),
        parent="viking://resources",
        watch_interval=1,
        is_active=active,
        args={"auth_config": AUTH, "parse_mode": "no_split"},
    )
    kwargs = ingest.await_args.kwargs
    assert kwargs["watch_auth_state"] is not None
    assert git_http_auth_config_from_state(kwargs["watch_auth_state"], URL) == AUTH
    assert kwargs["is_active"] is active
