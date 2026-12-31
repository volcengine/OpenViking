# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Dynamic Git credentials are refreshed at network boundaries and never persisted."""

import asyncio
import base64
import json
from dataclasses import FrozenInstanceError
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.resource.git_watch_auth import (
    create_git_http_auth_state,
    git_http_auth_config_from_state,
)
from openviking.resource.watch_manager import WatchTask
from openviking.utils.git_auth import GitHttpAuthConfig
from openviking.utils.git_credentials import (
    GitAuthReference,
    normalize_git_auth_source,
    parse_git_auth_config,
    register_git_credential_provider,
    resolve_git_auth,
)
from openviking_cli.exceptions import InvalidArgumentError, OpenVikingError

URL = "https://github.com/org/private.git"
AUTH = {"provider": "test-dynamic", "credential_id": "app-1"}


@pytest.fixture
def provider(monkeypatch):
    from openviking.utils import git_credentials

    monkeypatch.setattr(git_credentials, "_PROVIDERS", {})

    class Provider:
        def __init__(self):
            self.calls = []

        def normalize_source(self, reference, source):
            return source

        async def resolve(self, reference, repo_url):
            self.calls.append((reference.credential_id, repo_url))
            return GitHttpAuthConfig(reference.credential_id, f"fresh-{len(self.calls)}")

    provider = Provider()
    register_git_credential_provider("test-dynamic", provider)
    return provider


async def test_reference_is_immutable_and_resolves_each_time(provider):
    reference = parse_git_auth_config(AUTH, URL)
    with pytest.raises(FrozenInstanceError):
        reference.credential_id = "other"
    assert normalize_git_auth_source(reference, URL) == URL
    assert (await resolve_git_auth(reference, URL)).token == "fresh-1"
    assert (await resolve_git_auth(reference, URL)).token == "fresh-2"


@pytest.mark.parametrize(
    "auth",
    [
        {"provider": "", "credential_id": "app"},
        {"provider": "test-dynamic", "credential_id": ""},
        {**AUTH, "token": "secret"},
    ],
)
def test_malformed_or_mixed_reference_rejected(auth):
    with pytest.raises(InvalidArgumentError):
        parse_git_auth_config(auth, URL)


async def test_unknown_or_failing_provider_has_safe_auth_error(provider, monkeypatch):
    with pytest.raises(OpenVikingError) as unknown:
        await resolve_git_auth(GitAuthReference("absent", "app"), URL)
    assert unknown.value.code == "GIT_AUTH_FAILED"

    async def fail(*args):
        raise RuntimeError("SDK response secret-value")

    monkeypatch.setattr(provider, "resolve", fail)
    with pytest.raises(OpenVikingError) as failed:
        await resolve_git_auth(GitAuthReference(**AUTH), URL)
    assert failed.value.code == "GIT_AUTH_FAILED"
    assert "secret-value" not in str(failed.value)


async def test_private_task_and_watch_state_restore_reference_only(provider):
    from openviking.service.resource.service import ResourceService

    reference = parse_git_auth_config(AUTH, URL)
    await resolve_git_auth(reference, URL)
    state = create_git_http_auth_state(reference, URL)
    task = WatchTask(path=URL, auth_state=state)
    restored = WatchTask.from_dict(json.loads(json.dumps(task.to_storage_dict())))
    assert git_http_auth_config_from_state(restored.auth_state, URL) == AUTH
    kwargs, watch_state = ResourceService()._restore_source_task_auth(
        SimpleNamespace(path=URL, watch_interval=60, skip_watch_management=False, args={}), state
    )
    assert kwargs == {"auth_config": AUTH}
    assert watch_state == state
    assert "fresh-1" not in json.dumps(task.to_storage_dict())
    assert "auth_state" not in task.to_dict()
    with pytest.raises(InvalidArgumentError):
        git_http_auth_config_from_state(state, "https://attacker.example/repo.git")


def decoded_auth(env):
    values = [v for k, v in env.items() if k.startswith("GIT_CONFIG_VALUE_")]
    headers = [v for v in values if v.startswith("Authorization: Basic ")]
    return base64.b64decode(headers[-1].split()[-1]).decode()


async def test_preflight_clone_fetch_and_probe_use_new_credentials(provider, monkeypatch, tmp_path):
    from openviking.parse.accessors.git_accessor import GitAccessor
    from openviking.service.resource.service import ResourceService

    seen = []

    async def execute(*args, **kwargs):
        if any(cmd in args for cmd in ("clone", "fetch", "ls-remote")):
            seen.append(decoded_auth(kwargs["env"]))
        return SimpleNamespace(
            returncode=0, communicate=AsyncMock(return_value=(b"a" * 40 + b"\tHEAD\n", b""))
        )

    monkeypatch.setattr(asyncio, "create_subprocess_exec", execute)
    accessor = GitAccessor()
    reference = parse_git_auth_config(AUTH, URL)
    await ResourceService()._preflight_git_source(URL, auth_config=reference)
    monkeypatch.setattr(accessor, "_resolve_commit", AsyncMock(return_value="a" * 40))
    await accessor._git_clone(URL, str(tmp_path), commit="a" * 40, auth_reference=reference)
    await accessor.probe_git_remote_head(URL, auth_config=AUTH)
    assert seen == ["app-1:fresh-1", "app-1:fresh-2", "app-1:fresh-3", "app-1:fresh-4"]
    assert provider.calls == [("app-1", URL)] * 4


async def test_provider_validates_source_without_global_host_configuration(
    provider, monkeypatch, tmp_path
):
    from openviking.parse.accessors.git_accessor import GitAccessor
    from openviking.parse.mode import ParseMode
    from openviking.server.identity import RequestContext, Role
    from openviking.service.resource.service import ResourceService
    from openviking_cli.session.user_id import UserIdentifier

    url = "https://private.example/org/repo.git"
    accessor = GitAccessor()
    assert accessor.can_handle(url, auth_config=AUTH)

    async def execute(*args, **kwargs):
        stdout = b"a" * 40 + (b"\tHEAD\n" if "ls-remote" in args else b"\n")
        return SimpleNamespace(returncode=0, communicate=AsyncMock(return_value=(stdout, b"")))

    monkeypatch.setattr(asyncio, "create_subprocess_exec", execute)
    plan = await ResourceService()._prepare_standard_source_plan(
        path=url,
        ctx=RequestContext(UserIdentifier("account", "user"), Role.USER),
        mode=ParseMode.DEFAULT,
        allow_local_path_resolution=False,
        processor_kwargs={"auth_config": AUTH},
        watch_auth_state=None,
    )
    assert plan.task_auth["reference"] == AUTH
    assert "auth_config" not in plan.processor_args
    resource = await accessor.access(url, auth_config=AUTH)
    assert resource.meta["resolved_head_sha"] == "a" * 40
    resource.cleanup()


async def test_provider_timeout_and_cancellation_do_not_spawn_git(provider, monkeypatch):
    from openviking.parse.accessors.git_accessor import GitAccessor

    async def timeout(*args):
        raise asyncio.TimeoutError()

    execute = AsyncMock()
    monkeypatch.setattr(asyncio, "create_subprocess_exec", execute)
    monkeypatch.setattr(provider, "resolve", timeout)
    with pytest.raises(OpenVikingError) as error:
        await GitAccessor()._run_git(
            ["git", "clone", URL], auth_reference=GitAuthReference(**AUTH), repo_url=URL
        )
    assert error.value.code == "GIT_AUTH_FAILED"

    async def cancel(*args):
        raise asyncio.CancelledError()

    monkeypatch.setattr(provider, "resolve", cancel)
    with pytest.raises(asyncio.CancelledError):
        await GitAccessor()._run_git(
            ["git", "clone", URL], auth_reference=GitAuthReference(**AUTH), repo_url=URL
        )
    execute.assert_not_awaited()


async def test_native_watch_restores_reference_and_skips_unchanged_sha(provider, monkeypatch):
    from openviking.resource.watch_manager import WatchManager
    from openviking.server.identity import RequestContext, Role
    from openviking_cli.session.user_id import UserIdentifier

    url = "https://private.example/org/repo.git"
    state = create_git_http_auth_state(GitAuthReference(**AUTH), url)
    checkpoint = {"kind": "git", "head_sha": "a" * 40, "instruction": ""}
    task = WatchTask(path=url, auth_state=state, source_checkpoint=checkpoint)
    ctx = RequestContext(UserIdentifier("account", "user"), Role.USER)
    run = SimpleNamespace(task=task, ctx=ctx, run_id="run")
    refresh = AsyncMock(return_value={"status": "success"})
    manager = WatchManager(
        SimpleNamespace(),
        locks=SimpleNamespace(),
        resource_service=SimpleNamespace(refresh_resource=refresh),
    )
    process = SimpleNamespace(
        returncode=0, communicate=AsyncMock(return_value=(b"a" * 40 + b"\tHEAD\n", b""))
    )
    monkeypatch.setattr(asyncio, "create_subprocess_exec", AsyncMock(return_value=process))
    monkeypatch.setattr(
        "openviking.resource.watch_manager.ensure_public_remote_target", lambda url: None
    )
    result = await manager._submit_resource(run, None)
    assert result.status == "completed"
    refresh.assert_not_awaited()
    task.source_checkpoint = None
    await manager._submit_resource(run, None)
    assert refresh.await_args.kwargs["auth_config"] == AUTH
    assert refresh.await_args.kwargs["git_head_sha_hint"] == "a" * 40
    assert provider.calls == [("app-1", url)] * 2
    assert "fresh" not in json.dumps(task.to_storage_dict())


@pytest.mark.parametrize(
    "mode,is_active", [("no_split", True), ("no_split", False), ("default", False)]
)
async def test_inline_and_paused_watch_keep_provider_reference(
    provider, monkeypatch, mode, is_active
):
    from openviking.server.identity import RequestContext, Role
    from openviking.service.resource.service import ResourceService
    from openviking_cli.session.user_id import UserIdentifier

    url = "https://private.example/org/repo.git"
    fs = SimpleNamespace(_ensure_access=AsyncMock())
    service = ResourceService(viking_fs=fs)
    service._resource_processor = SimpleNamespace()
    service._skill_processor = SimpleNamespace()
    service._connector_delegate = SimpleNamespace(should_delegate=lambda *a, **k: False)
    captured = []

    async def ingest(**kwargs):
        captured.append(kwargs)
        return {"status": "success", "root_uri": "viking://resources/repo"}

    monkeypatch.setattr(service, "_execute_resource_ingestion", ingest)
    monkeypatch.setattr(service, "_prepare_standard_source_plan", AsyncMock(return_value=None))
    await service.add_resource(
        url,
        RequestContext(UserIdentifier("default", "default"), Role.USER),
        parent="viking://resources",
        watch_interval=60,
        is_active=is_active,
        args={"auth_config": AUTH, "parse_mode": mode},
    )
    state = captured[0]["watch_auth_state"]
    task = WatchTask(
        path=url,
        auth_state=state,
        processor_kwargs=service._watch_processor_kwargs(captured[0], None, "replace"),
    )
    restored = WatchTask.from_dict(json.loads(json.dumps(task.to_storage_dict())))
    assert git_http_auth_config_from_state(restored.auth_state, url) == AUTH
    assert restored.is_active is True
    assert captured[0]["is_active"] is is_active
