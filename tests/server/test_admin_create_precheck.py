# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Creating an existing account must not wait on the workspace Tree lock."""

from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.server.routers.admin import CreateAccountRequest, create_account
from openviking_cli.exceptions import AlreadyExistsError
from openviking_cli.session.user_id import UserIdentifier


@pytest.mark.asyncio
async def test_existing_account_is_reported_before_acquiring_workspace_lock():
    manager = Mock()
    manager.get_account = AsyncMock(return_value=SimpleNamespace(account_id="acme"))
    service = Mock()
    service.account_workspace_lock = Mock(
        side_effect=AssertionError("workspace lock must not be acquired for an existing account")
    )
    ctx = RequestContext(user=UserIdentifier("acme", "admin"), role=Role.ROOT)
    request = Mock()
    request.app.state.api_key_manager = manager

    with (
        patch("openviking.server.routers.admin.get_service", return_value=service),
        patch("openviking.server.routers.admin._get_api_key_manager", return_value=manager),
        patch("openviking.server.routers.admin._get_runtime_config_manager", return_value=Mock()),
        patch("openviking.server.routers.admin.validate_config_input"),
    ):
        with pytest.raises(AlreadyExistsError) as exc:
            await create_account(
                CreateAccountRequest(account_id="acme", admin_user_id="admin"),
                request,
                ctx,
            )

    assert exc.value.code == "ALREADY_EXISTS"
    manager.get_account.assert_awaited_once_with("acme")
    service.account_workspace_lock.assert_not_called()


@pytest.mark.asyncio
async def test_new_account_still_acquires_workspace_lock():
    manager = Mock()
    manager.get_account = AsyncMock(return_value=None)
    manager.create_account = AsyncMock(return_value="key")
    service = Mock()

    @asynccontextmanager
    async def fake_lock(*args, **kwargs):
        lock_calls.append(args)
        yield "lease"

    lock_calls: list[object] = []
    service.account_workspace_lock = fake_lock
    service.initialize_account_workspace = AsyncMock()
    ctx = RequestContext(user=UserIdentifier("acme", "admin"), role=Role.ROOT)
    request = Mock()
    request.app.state.api_key_manager = manager

    with (
        patch("openviking.server.routers.admin.get_service", return_value=service),
        patch("openviking.server.routers.admin._get_api_key_manager", return_value=manager),
        patch("openviking.server.routers.admin._get_runtime_config_manager", return_value=Mock()),
        patch("openviking.server.routers.admin.validate_config_input"),
    ):
        await create_account(
            CreateAccountRequest(account_id="acme", admin_user_id="admin"),
            request,
            ctx,
        )

    assert len(lock_calls) == 1
