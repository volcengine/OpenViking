# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import asyncio
from types import SimpleNamespace

import pytest
from vikingbot.compile.models import CompileLimits
from vikingbot.compile.service import BotCompileService


@pytest.mark.asyncio
async def test_shutdown_finishes_ready_work_and_bounds_unfinished_work(tmp_path, monkeypatch):
    monkeypatch.setenv("OPENVIKING_BOT_DRAIN_TIMEOUT_SECONDS", "1")
    service = BotCompileService(
        agent_loop=SimpleNamespace(config=SimpleNamespace(bot_data_path=tmp_path)),
        limits=CompileLimits(),
    )
    ready = asyncio.Event()
    can_finish = asyncio.create_task(ready.wait())
    stalled = asyncio.create_task(asyncio.Event().wait())
    service._tasks.update([can_finish, stalled])
    closing = asyncio.create_task(service.close())
    await asyncio.sleep(0)
    ready.set()
    await asyncio.wait_for(closing, timeout=5)
    assert can_finish.result() is True
    assert stalled.cancelled()
