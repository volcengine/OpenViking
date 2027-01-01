# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import gc
import weakref
from types import SimpleNamespace

from openviking.session.memory.memory_type_registry import MemoryTypeRegistry
from openviking.session.memory.streaming_memory_updater import (
    _streaming_memory_updater_registry,
    get_streaming_memory_updater,
)
from openviking.session.train.components.policy_trainer import (
    _streaming_policy_trainer_registry,
    get_streaming_policy_trainer,
)


async def _get_memory_updater(key, registry):
    return await get_streaming_memory_updater(key=key, registry=registry)


async def _get_policy_trainer(key):
    return await get_streaming_policy_trainer(
        key=key,
        policy_set=SimpleNamespace(root_uri="viking://user/u/memories/experiences"),
        rollout_analyzer=object(),
        gradient_estimator=object(),
        policy_optimizer=object(),
        policy_updater=object(),
    )


def test_streaming_memory_updater_registry_is_scoped_per_event_loop():
    key = ("loop-scope", "memory-user")
    memory_registry = MemoryTypeRegistry(load_schemas=False)
    loop_registry_before = len(_streaming_memory_updater_registry)
    loop_a = asyncio.new_event_loop()
    loop_b = asyncio.new_event_loop()
    loop_b_ref = weakref.ref(loop_b)

    try:
        first = loop_a.run_until_complete(_get_memory_updater(key, memory_registry))
        reused = loop_a.run_until_complete(_get_memory_updater(key, memory_registry))
        other = loop_b.run_until_complete(_get_memory_updater(key, memory_registry))

        assert reused is first
        assert other is not first
        assert len(_streaming_memory_updater_registry) == loop_registry_before + 2

        loop_b.close()
        other = None
        loop_b = None
        gc.collect()

        assert loop_b_ref() is None
        assert len(_streaming_memory_updater_registry) == loop_registry_before + 1
    finally:
        loop_a.close()
        if loop_b is not None:
            loop_b.close()


def test_streaming_policy_trainer_registry_is_scoped_per_event_loop():
    key = ("loop-scope", "trainer-user", "viking://user/u/memories/experiences")
    loop_registry_before = len(_streaming_policy_trainer_registry)
    loop_a = asyncio.new_event_loop()
    loop_b = asyncio.new_event_loop()
    loop_b_ref = weakref.ref(loop_b)

    try:
        first = loop_a.run_until_complete(_get_policy_trainer(key))
        reused = loop_a.run_until_complete(_get_policy_trainer(key))
        other = loop_b.run_until_complete(_get_policy_trainer(key))

        assert reused is first
        assert other is not first
        assert len(_streaming_policy_trainer_registry) == loop_registry_before + 2

        loop_b.close()
        other = None
        loop_b = None
        gc.collect()

        assert loop_b_ref() is None
        assert len(_streaming_policy_trainer_registry) == loop_registry_before + 1
    finally:
        loop_a.close()
        if loop_b is not None:
            loop_b.close()
