# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Contracts for the Python lifecycle wrapper around UserGlobalPolicy."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.privacy import data_policy
from openviking.privacy.data_policy import UserDataPolicyService
from openviking.pyagfs.exceptions import AGFSNotFoundError
from openviking.server.identity import RequestContext, Role
from openviking.storage.viking_fs import VikingFS
from openviking_cli.exceptions import PermissionDeniedError
from openviking_cli.session.user_id import UserIdentifier

_POLICY = """---
type: global-access-policy
schema_version: 1
default: deny
rules:
  - effect: allow
    path: resources/public
    recursive: true
---
"""

_DENY_ALL = """---
type: global-access-policy
schema_version: 1
default: deny
rules: []
---
"""

_ALLOW_ALL = """---
type: global-access-policy
schema_version: 1
default: allow
rules: []
---
"""


class _FakeAGFS:
    def __init__(self, contents):
        self.contents = contents
        self.calls = []
        self.contexts = []

    def read(self, path, ctx=None):
        self.calls.append(path)
        self.contexts.append(ctx)
        value = self.contents.get(path)
        if value is None:
            raise AGFSNotFoundError(path)
        if isinstance(value, Exception):
            raise value
        return value


def _viking_fs(contents=None):
    return VikingFS(agfs=_FakeAGFS(contents or {}))


def _ctx(account="acct", user="alice"):
    return RequestContext(user=UserIdentifier(account, user), role=Role.USER)


def _path(account="acct", user="alice"):
    return f"/local/{account}/user/{user}/GLOBAL_POLICY.md"


def test_service_separates_accounts_for_the_same_user_id():
    fs = _viking_fs({_path("acct1"): _POLICY, _path("acct2"): _DENY_ALL})
    service = UserDataPolicyService(fs)
    fs.set_data_policy_service(service)
    uri = "viking://user/alice/resources/public/doc.md"
    role = Role.parse(Role.GLOBAL)
    actor1 = RequestContext(user=UserIdentifier("acct1", "reader"), role=role)
    actor2 = RequestContext(user=UserIdentifier("acct2", "reader"), role=role)

    authorized = fs.authorize_read(actor1, [uri])
    assert authorized.data_access.owner_user_id == "alice"
    assert authorized.data_access.effective_targets == (uri,)
    with pytest.raises(PermissionDeniedError, match="no allowed content"):
        fs.authorize_read(actor2, [uri])
    assert fs.authorize_read(actor1, [uri]).data_access == authorized.data_access
    assert fs.agfs.calls == [_path("acct1"), _path("acct2")]
    assert fs.agfs.contexts == [{"account_id": "acct1"}, {"account_id": "acct2"}]

    fs.agfs.contents[_path("acct1")] = _DENY_ALL
    fs.agfs.contents[_path("acct2")] = _POLICY
    service.invalidate_account("acct1")
    for actor in (actor1, actor2):
        with pytest.raises(PermissionDeniedError, match="no allowed content"):
            fs.authorize_read(actor, [uri])
    assert fs.agfs.calls == [_path("acct1"), _path("acct2"), _path("acct1")]


def test_invalidate_forces_the_next_access_to_reload():
    fs = _viking_fs({_path(): _POLICY})
    service = UserDataPolicyService(fs)
    ctx = _ctx()
    uri = "viking://user/alice/resources/public/file.md"
    assert service.allows_uri(ctx, uri)

    fs.agfs.contents[_path()] = _DENY_ALL
    service.invalidate(ctx, "alice")
    assert not service.allows_uri(ctx, uri)

    fs.agfs.contents[_path()] = _POLICY
    assert service.refresh(ctx, "alice")
    assert service.allows_uri(ctx, uri)
    assert fs.agfs.calls == [_path()] * 3


def test_ttl_expiry_rebuilds_the_snapshot(monkeypatch):
    clock = {"now": 0.0}
    monkeypatch.setattr(data_policy, "monotonic", lambda: clock["now"])
    fs = _viking_fs({_path(): _POLICY})
    service = UserDataPolicyService(fs)
    ctx = _ctx()

    first = service.for_owner(ctx, "alice")
    assert service.allows(ctx, "resources/public", owner_user_id="alice") is True

    clock["now"] = data_policy.POLICY_CACHE_TTL_SECONDS
    fs.agfs.contents[_path()] = _DENY_ALL

    second = service.for_owner(ctx, "alice")
    assert second is not first
    assert service.allows(ctx, "resources/public", owner_user_id="alice") is False
    assert len(fs.agfs.calls) == 2


def test_unreadable_policy_is_not_cached_and_retries():
    fs = _viking_fs({_path(): RuntimeError("backend unavailable")})
    service = UserDataPolicyService(fs)
    ctx = _ctx()

    first = service.for_owner(ctx, "alice")
    assert first.status == "unreadable"
    assert len(fs.agfs.calls) == 1

    second = service.for_owner(ctx, "alice")
    assert second is not first
    assert len(fs.agfs.calls) == 2

    fs.agfs.contents[_path()] = _POLICY
    third = service.for_owner(ctx, "alice")
    assert third.status == "valid"
    assert len(fs.agfs.calls) == 3


def test_fifo_eviction_does_not_promote_on_access(monkeypatch):
    monkeypatch.setattr(data_policy, "POLICY_CACHE_MAX_ENTRIES", 2)
    fs = _viking_fs({_path(user=user): _POLICY for user in ("alice", "bob", "carol")})
    service = UserDataPolicyService(fs)
    ctx = _ctx()
    assert service.allows(ctx, "resources/public", owner_user_id="alice")
    assert service.allows(ctx, "resources/public", owner_user_id="bob")
    assert service.allows(ctx, "resources/public", owner_user_id="alice")
    assert service.allows(ctx, "resources/public", owner_user_id="carol")
    assert service.allows(ctx, "resources/public", owner_user_id="bob")

    fs.agfs.contents[_path(user="alice")] = _DENY_ALL
    assert not service.allows(ctx, "resources/public", owner_user_id="alice")
    assert fs.agfs.calls == [_path(user=user) for user in ("alice", "bob", "carol", "alice")]


def test_allows_uri_derives_the_owner_and_relative_path():
    fs = _viking_fs({_path(): _POLICY})
    service = UserDataPolicyService(fs)
    ctx = _ctx()

    assert service.allows_uri(ctx, "viking://user/alice/resources/public") is True
    assert service.allows_uri(ctx, "viking://user/alice/resources/private") is False
    assert service.allows_uri(ctx, "viking://user/alice/privacy/secret") is False
    assert service.allows_uri(ctx, "viking://user/bob/resources/public") is False
    assert service.allows_uri(ctx, "viking://resources/public") is False


def test_allows_uri_uses_the_policy_default_for_the_owner_root():
    allow_fs = _viking_fs({_path(): _ALLOW_ALL})
    deny_fs = _viking_fs({_path(): _DENY_ALL})
    allow_service = UserDataPolicyService(allow_fs)
    deny_service = UserDataPolicyService(deny_fs)
    ctx = _ctx()

    assert allow_service.allows_uri(ctx, "viking://user/alice") is True
    assert deny_service.allows_uri(ctx, "viking://user/alice") is False


def test_allows_uri_fails_closed_when_the_policy_is_missing():
    service = UserDataPolicyService(_viking_fs())
    ctx = _ctx()

    assert service.allows_uri(ctx, "viking://user/alice") is False
    assert service.allows_uri(ctx, "viking://user/alice/resources/public") is False
    assert service.status(ctx, "alice") == "missing"


@pytest.mark.parametrize("initial", [(), ("viking://user/alice/resources/keep.md",)])
async def test_frozen_snapshots_share_global_ttl_including_empty_lists(monkeypatch, initial):
    clock = {"now": 0.0}
    monkeypatch.setattr(data_policy, "monotonic", lambda: clock["now"])
    reader = AsyncMock(return_value=initial)
    fs = _viking_fs()
    service = UserDataPolicyService(fs)
    service.bind_account_store(SimpleNamespace(get_frozen_files=reader))
    ctx = _ctx()
    assert await service.frozen_for_owner(ctx, "alice") == initial
    reader.return_value = ("viking://user/alice/resources/new.md",)
    clock["now"] = data_policy.POLICY_CACHE_TTL_SECONDS - 1
    assert await service.frozen_for_owner(ctx, "alice") == initial
    assert reader.await_count == 1
    clock["now"] += 1
    assert await service.frozen_for_owner(ctx, "alice") == reader.return_value
    assert reader.await_count == 2


async def test_global_and_frozen_load_independently_and_share_fifo_budget(monkeypatch):
    monkeypatch.setattr(data_policy, "POLICY_CACHE_MAX_ENTRIES", 2)
    fs = _viking_fs({_path(): _POLICY})
    reader = AsyncMock(return_value=())
    service = UserDataPolicyService(fs)
    service.bind_account_store(SimpleNamespace(get_frozen_files=reader))
    ctx = _ctx()
    await service.frozen_for_owner(ctx, "alice")
    assert fs.agfs.calls == []
    assert service.status(ctx, "alice") == "valid"
    await service.frozen_for_owner(ctx, "alice")  # A hit does not promote the oldest entry.
    await service.frozen_for_owner(ctx, "bob")
    assert service.status(ctx, "alice") == "valid"
    assert len(fs.agfs.calls) == 1
    await service.frozen_for_owner(ctx, "alice")
    assert reader.await_args_list == [
        (("acct", "alice"),),
        (("acct", "bob"),),
        (("acct", "alice"),),
    ]


async def test_frozen_reads_fail_closed_without_affecting_global_policy():
    reader = AsyncMock(side_effect=OSError("backend unavailable"))
    service = UserDataPolicyService(_viking_fs({_path(): _POLICY}))
    service.bind_account_store(SimpleNamespace(get_frozen_files=reader))
    ctx = _ctx()
    assert service.allows(ctx, "resources/public")
    for _ in range(2):
        with pytest.raises(OSError, match="backend unavailable"):
            await service.ensure_file_changes_allowed(["viking://user/alice/resources/a.md"], ctx)
    assert reader.await_count == 2
    reader.side_effect = None
    reader.return_value = ()
    await service.ensure_file_changes_allowed(["viking://user/alice/resources/a.md"], ctx)
    service.invalidate(ctx)
    service._viking_fs.agfs.contents[_path()] = "invalid GLOBAL policy"
    assert not service.allows(ctx, "resources/public")
    await service.ensure_file_changes_allowed(["viking://user/alice/resources/a.md"], ctx)


@pytest.mark.parametrize("batch", [False, True])
async def test_freeze_management_invalidates_cached_and_inflight_snapshots(batch):
    from openviking.server.account_stores.models import FrozenFileChange
    from openviking.server.api_keys.key_mgr import APIKeyManager

    entered, release = asyncio.Event(), asyncio.Event()
    frozen = ("viking://user/alice/resources/keep.md",)
    stored = {"paths": ()}
    calls = 0

    async def read(account, user):
        nonlocal calls
        calls += 1
        snapshot = stored["paths"]
        if calls == 1:
            entered.set()
            await release.wait()
        return snapshot

    async def update(account, user, path, enabled, *, _policy):
        stored["paths"] = frozen if enabled else ()
        return stored["paths"]

    async def update_batch(account, changes, *, _policy):
        change = changes[0]
        await update(account, change.user_id, change.path, change.frozen, _policy=_policy)

    store = SimpleNamespace(
        read_only=False,
        get_frozen_files=read,
        set_frozen_file=update,
        set_frozen_files=update_batch,
    )
    service = UserDataPolicyService(_viking_fs())
    manager = APIKeyManager("root", store)
    manager.bind_data_policy_service(service)
    load = asyncio.create_task(service.frozen_for_owner(_ctx(), "alice"))
    await asyncio.wait_for(entered.wait(), 5)

    async def write(enabled):
        if batch:
            await manager.set_frozen_files(
                "acct",
                [
                    FrozenFileChange("alice", "resources/keep.md", enabled),
                    FrozenFileChange("alice", "resources/absent.md", False),
                ],
            )
        else:
            await manager.set_frozen_file("acct", "alice", "resources/keep.md", enabled)

    await write(True)
    release.set()
    assert await asyncio.wait_for(load, 5) == frozen
    assert calls == 2
    with pytest.raises(PermissionDeniedError):
        await service.ensure_file_changes_allowed(list(frozen), _ctx())
    await write(False)
    await service.ensure_file_changes_allowed(list(frozen), _ctx())


async def test_verified_deletion_authorizes_only_its_owner_and_restores_protection():
    from openviking_cli.exceptions import FailedPreconditionError

    reader = AsyncMock(side_effect=lambda account, owner: (f"viking://user/{owner}/keep.md",))
    deletion = AsyncMock(return_value={"task_id": "cleanup"})
    service = UserDataPolicyService(_viking_fs())
    service.bind_account_store(SimpleNamespace(get_frozen_files=reader, get_deletion=deletion))
    ctx = RequestContext(UserIdentifier("acct", "alice"), Role.ROOT, bypass_acl=True)
    uri = "viking://user/alice/keep.md"
    with pytest.raises(PermissionDeniedError):
        await service.ensure_file_changes_allowed([uri], ctx)
    with pytest.raises(FailedPreconditionError):
        async with service.authorize_user_deletion("acct", "alice", "stale"):
            pytest.fail("stale deletion fence must be rejected")
    async with service.authorize_user_deletion("acct", "alice", "cleanup"):
        await service.ensure_file_changes_allowed(["viking://user/alice"], ctx, recursive=True)
        with pytest.raises(PermissionDeniedError):
            await service.ensure_file_changes_allowed(["viking://user/bob/keep.md"], ctx)
        with pytest.raises(PermissionDeniedError):
            await service.ensure_file_changes_allowed([uri], _ctx(account="other"))
    with pytest.raises(PermissionDeniedError):
        await service.ensure_file_changes_allowed([uri], ctx)
