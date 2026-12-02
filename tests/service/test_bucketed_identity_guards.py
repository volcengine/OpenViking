"""Bucketed background work receives existing account deletion fences."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.service import core, deletion
from openviking.service.deletion import DeletionService


@pytest.mark.asyncio
@pytest.mark.parametrize("registered", [False, True])
async def test_identity_guards_are_optional_and_account_gc_does_not_require_root_user(
    monkeypatch, registered
):
    class Store:
        account_guard = owner_guard = None

        def set_identity_guards(self, *, account_guard, owner_guard):
            self.account_guard, self.owner_guard = account_guard, owner_guard

    store = Store()
    tracker = SimpleNamespace(_store=store, set_deletion_guard=lambda guard: None)
    monkeypatch.setattr(deletion, "get_task_tracker", lambda: tracker)
    queue = SimpleNamespace(
        snapshot=AsyncMock(return_value=[]), set_dequeue_handler=lambda handler: None
    )
    manager = SimpleNamespace(
        get_deletion=AsyncMock(
            side_effect=lambda account, user=None: (
                {"task_id": "delete"} if account == "deleting" else None
            )
        ),
        get_account=AsyncMock(
            side_effect=lambda account: None if account == "missing" else {"account_id": account}
        ),
        get_user=AsyncMock(
            side_effect=lambda account, user: {"user_id": user} if user == "alice" else None
        ),
        iter_deletions=AsyncMock(return_value=[]),
    )
    service = SimpleNamespace(
        viking_fs=SimpleNamespace(set_deletion_guard=lambda guard: None),
        watch_manager=None,
        _queue_manager=SimpleNamespace(DATA_CLEANUP="cleanup", get_queue=lambda name: queue),
    )
    coordinator = DeletionService(
        service=service,
        manager=manager,
        service_loop=asyncio.get_running_loop(),
        require_registered_identity=registered,
    )
    await coordinator.initialize()
    assert store.account_guard is not None and store.owner_guard is not None
    assert await store.account_guard("live") is False
    assert await store.account_guard("deleting") is True
    assert await store.account_guard("missing") is registered
    assert await store.account_guard("_system") is False
    assert await store.owner_guard("live", "alice") is False
    assert await store.owner_guard("live", "root") is registered

    # Existing providers have no setter, so the same initialization still works.
    tracker._store = SimpleNamespace()
    await coordinator.initialize()


@pytest.mark.asyncio
async def test_core_runs_optional_archive_recovery_once_after_shared_preparation(monkeypatch):
    recover = AsyncMock()
    tracker = SimpleNamespace(_store=SimpleNamespace(recover_archive_sources=recover))
    monkeypatch.setattr(core, "get_task_tracker", lambda: tracker)
    service = object.__new__(core.OpenVikingService)
    service._shared_initialized = True
    service._recovered = False
    service._queue_manager = SimpleNamespace(
        prepare_task_tracking=AsyncMock(return_value=[]),
        get_queued_tasks=AsyncMock(return_value=[]),
        EXTERNAL_TASK="external",
    )
    service._external_task_service = SimpleNamespace(restore_tasks=AsyncMock())
    await service.recover()
    recover.assert_awaited_once()
    await service.recover()
    recover.assert_awaited_once()

    service._recovered = False
    tracker._store = SimpleNamespace()
    await service.recover()
