# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio

import pytest

from openviking.config.binding import manager_over_source
from openviking.config.source import MemoryConfigSource
from openviking.config.vlm import AccountVLMProvider
from openviking.models.model_error import ModelError, ModelErrorKind
from openviking.utils.model_aimd import offline_model_scope
from openviking_cli.utils.config.open_viking_config import OpenVikingConfig
from openviking_cli.utils.config.vlm_config import VLMConfig


async def test_offline_resources_share_queue_and_online_calls_keep_existing_behavior(monkeypatch):
    base = OpenVikingConfig.from_dict(
        {"vlm": {"model": "shared", "provider": "openai", "api_key": "test", "max_concurrent": 1}}
    )
    manager = manager_over_source(MemoryConfigSource(), base_config=base)
    await manager.initialize()
    provider = AccountVLMProvider(manager)
    first = await provider.get_vlm("a")
    second = await provider.get_vlm("b")
    attempts = {}
    active = peak = 0

    async def invoke(config, prompt, **kwargs):
        nonlocal active, peak
        attempts[prompt] = attempts.get(prompt, 0) + 1
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(0.001)
        active -= 1
        if prompt == "online" or (prompt == "retry" and attempts[prompt] == 1):
            raise ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429")
        return prompt

    monkeypatch.setattr(VLMConfig, "get_completion_async", invoke)
    monkeypatch.setattr("openviking.utils.model_aimd.MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0)
    monkeypatch.setattr("openviking.utils.model_retry.rate_limit_retry_delay", lambda _: 0)
    try:
        with pytest.raises(ModelError):
            await first.get_completion_async("online")
        with offline_model_scope():
            assert await asyncio.wait_for(
                asyncio.gather(
                    first.get_completion_async("retry"), second.get_completion_async("ok")
                ),
                1,
            ) == ["retry", "ok"]
        assert attempts == {"online": 1, "retry": 2, "ok": 1}
        assert peak == 1
    finally:
        await provider.close()


async def test_shared_roles_wait_while_different_models_continue(monkeypatch):
    base = OpenVikingConfig.from_dict(
        {"vlm": {"model": "shared", "provider": "openai", "api_key": "test", "max_concurrent": 1}}
    )
    manager = manager_over_source(MemoryConfigSource(), base_config=base)
    await manager.initialize()
    await manager.patch_account(
        "b", {"vlm": {"model": "other", "credentials": [{"provider": "openai", "api_key": "test"}]}}
    )
    provider = AccountVLMProvider(manager)
    first, second = await provider.get_vlm("a"), await provider.get_vlm("b")
    planner = await provider.get_query_planner("a")
    entered, release = asyncio.Event(), asyncio.Event()

    async def invoke(config, prompt, **kwargs):
        if prompt == "hold":
            entered.set()
            await release.wait()
        return config.model

    monkeypatch.setattr(VLMConfig, "get_completion_async", invoke)
    pending = []
    try:
        with offline_model_scope():
            pending.append(asyncio.create_task(first.get_completion_async("hold")))
            await entered.wait()
            pending.append(asyncio.create_task(planner.get_completion_async("planner")))
            assert await asyncio.wait_for(second.get_completion_async("other"), 1) == "other"
            assert not pending[-1].done()
            release.set()
            assert await asyncio.gather(*pending) == ["shared", "shared"]
    finally:
        release.set()
        await asyncio.gather(*pending, return_exceptions=True)
        await provider.close()


async def test_provider_close_before_first_queue_creation_never_calls_model(monkeypatch):
    base = OpenVikingConfig.from_dict(
        {"vlm": {"model": "shared", "provider": "openai", "api_key": "test"}}
    )
    manager = manager_over_source(MemoryConfigSource(), base_config=base)
    await manager.initialize()
    provider = AccountVLMProvider(manager)
    handle = await provider.get_vlm("a")
    borrow = provider._borrow
    closing = None
    calls = []

    async def borrow_then_close(*args):
        nonlocal closing
        resource = await borrow(*args)
        closing = asyncio.create_task(provider.close())
        await asyncio.sleep(0)
        return resource

    async def invoke(*args, **kwargs):
        calls.append("sent")

    monkeypatch.setattr(provider, "_borrow", borrow_then_close)
    monkeypatch.setattr(VLMConfig, "get_completion_async", invoke)
    with offline_model_scope(), pytest.raises(asyncio.CancelledError):
        await handle.get_completion_async("never")
    await closing
    assert not calls
    assert not provider._offline_queues
    assert not provider._retired
