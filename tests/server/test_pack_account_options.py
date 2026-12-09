# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Independent account HTTP routes, authorization and upload cleanup."""

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from pydantic import ValidationError

from openviking.server.identity import Role
from openviking.server.routers import pack
from openviking_cli.exceptions import InvalidArgumentError, PermissionDeniedError
from tests.misc.test_ovpack_account_backup import context


def request():
    return SimpleNamespace(
        app=SimpleNamespace(state=SimpleNamespace(config=None, api_key_manager=object())),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("fail", [False, True])
async def test_account_backup_download_cleanup(monkeypatch, fail):
    paths = []

    async def backup(path, ctx):
        paths.append(Path(path))
        Path(path).write_text('{"kind":"openviking.account"}\n')
        if fail:
            raise InvalidArgumentError("invalid snapshot")

    service = SimpleNamespace(pack=SimpleNamespace(backup_account=backup))
    monkeypatch.setattr(pack, "get_service", lambda: service)
    if fail:
        with pytest.raises(InvalidArgumentError):
            await pack.backup_account(request(), context())
    else:
        response = await pack.backup_account(request(), context())
        assert response.media_type == "application/x-ndjson"
        assert response.filename == "openviking-account.jsonl"
        assert paths[0].exists()
        await response.background()
    assert not paths[0].exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("fail", [False, True])
async def test_account_restore_consumes_upload_and_cleans_on_failure(monkeypatch, fail):
    restore = AsyncMock(return_value={"account_id": "default", "users": 1})
    if fail:
        restore.side_effect = InvalidArgumentError("bad record")
    monkeypatch.setattr(
        pack,
        "get_service",
        lambda: SimpleNamespace(
            pack=SimpleNamespace(restore_account=restore),
        ),
    )
    resolved = SimpleNamespace(local_path="account.jsonl", cleanup=AsyncMock())
    store = SimpleNamespace(resolve_for_consume=AsyncMock(return_value=resolved))
    monkeypatch.setattr(pack.TempUploadStore, "build", lambda config: store)
    ctx = context()
    body = pack.RestoreAccountRequest(temp_file_id="upload")
    if fail:
        with pytest.raises(InvalidArgumentError):
            await pack.restore_account(request(), body, ctx)
    else:
        result = await pack.restore_account(request(), body, ctx)
        assert result.result["account_id"] == "default"
    restore.assert_awaited_once_with("account.jsonl", ctx=ctx)
    store.resolve_for_consume.assert_awaited_once_with("upload", ctx)
    resolved.cleanup.assert_awaited_once()


@pytest.mark.asyncio
async def test_account_routes_require_admin():
    with pytest.raises(PermissionDeniedError):
        await pack.backup_account(request(), context(role=Role.USER))
    with pytest.raises(PermissionDeniedError):
        await pack.restore_account(
            request(),
            pack.RestoreAccountRequest(temp_file_id="upload"),
            context(role=Role.USER),
        )


def test_data_routes_reject_coupled_account_flags():
    with pytest.raises(ValidationError):
        pack.BackupRequest(include_account=True)
    with pytest.raises(ValidationError):
        pack.RestoreRequest(temp_file_id="upload", account_mode="restore")
