# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Account flags reach synchronous, async, and multipart HTTP operations."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.server.routers import pack
from tests.misc.test_ovpack_account_backup import context


@pytest.mark.asyncio
@pytest.mark.parametrize("wait", [False, True])
@pytest.mark.parametrize("multipart", [False, True])
@pytest.mark.parametrize("enabled", [False, True])
async def test_backup_http_account_option(monkeypatch, wait, multipart, enabled):
    service = SimpleNamespace(
        pack=SimpleNamespace(backup_ovpack=AsyncMock()),
        pack_tasks=SimpleNamespace(
            submit=AsyncMock(return_value={"task_id": "task"}),
            run_archive_sync=AsyncMock(return_value={}),
        ),
    )
    monkeypatch.setattr(pack, "get_service", lambda: service)
    body = pack.BackupRequest(
        include_account=enabled, wait=wait, max_part_size=10 if multipart else None
    )
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(api_key_manager=object())))
    result = await pack.backup_ovpack(request, body, context())
    if not wait or multipart:
        call = service.pack_tasks.submit if not wait else service.pack_tasks.run_archive_sync
        assert call.call_args.args[1]["include_account"] is enabled
    else:
        assert service.pack.backup_ovpack.call_args.kwargs["include_account"] is enabled
        await result.background()


@pytest.mark.asyncio
@pytest.mark.parametrize("wait", [False, True])
@pytest.mark.parametrize("multipart", [False, True])
@pytest.mark.parametrize("mode", ["preserve", "restore"])
async def test_restore_http_account_option(monkeypatch, wait, multipart, mode):
    service = SimpleNamespace(
        pack=SimpleNamespace(
            restore_ovpack=AsyncMock(return_value="viking://"),
            restore_ovpack_bundle=AsyncMock(return_value="viking://"),
        ),
        pack_tasks=SimpleNamespace(submit=AsyncMock(return_value={"task_id": "task"})),
    )
    monkeypatch.setattr(pack, "get_service", lambda: service)
    resolved = SimpleNamespace(local_path="archive", cleanup=AsyncMock())
    store = SimpleNamespace(resolve_for_consume=AsyncMock(return_value=resolved))
    monkeypatch.setattr(pack.TempUploadStore, "build", lambda config: store)
    fields = (
        {"manifest_temp_file_id": "manifest", "part_temp_file_ids": ["part"]}
        if multipart
        else {"temp_file_id": "upload"}
    )
    body = pack.RestoreRequest(**fields, account_mode=mode, wait=wait)
    request = SimpleNamespace(
        app=SimpleNamespace(state=SimpleNamespace(config=None, api_key_manager=object()))
    )
    await pack.restore_ovpack(request, body, context())
    if not wait:
        assert service.pack_tasks.submit.call_args.args[1]["account_mode"] == mode
    else:
        call = service.pack.restore_ovpack_bundle if multipart else service.pack.restore_ovpack
        assert call.call_args.kwargs["account_mode"] == mode
        resolved.cleanup.assert_awaited_once()
