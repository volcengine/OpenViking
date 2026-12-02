# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Use a subprocess because freezing is process-global."""

import subprocess
import sys

import pytest
from pydantic import ValidationError

from openviking.server.config import ServerConfig


def test_freeze_configuration():
    assert ServerConfig().gc_freeze_on_startup is True
    for enabled in (False, True):
        assert ServerConfig(gc_freeze_on_startup=enabled).gc_freeze_on_startup is enabled
    for value in ("false", "true", 0, 1, None):
        with pytest.raises(ValidationError):
            ServerConfig(gc_freeze_on_startup=value)


def run_isolated(code):
    subprocess.run([sys.executable, "-c", code], check=True, timeout=60)


def test_freeze_lifespan_preserves_gc_and_releases_after_error():
    run_isolated("""
import gc
import weakref
import pytest
from openviking.server.startup_gc import startup_gc_freeze
threshold = gc.get_threshold()
initial = gc.get_freeze_count()
with startup_gc_freeze(False):
    assert gc.get_freeze_count() == initial
# This subprocess owns its GC state, including any interpreter startup freeze.
gc.unfreeze()
with pytest.raises(ValueError, match="lifespan failed"):
    with startup_gc_freeze(True):
        assert gc.get_freeze_count() > 0
        assert gc.isenabled()
        assert gc.get_threshold() == threshold
        class Node:
            pass
        node = Node()
        node.cycle = node
        reference = weakref.ref(node)
        del node
        gc.collect()
        assert reference() is None
        with pytest.raises(RuntimeError, match="one active server lifespan"):
            with startup_gc_freeze(True):
                pass
        raise ValueError("lifespan failed")
assert gc.get_freeze_count() == 0
with startup_gc_freeze(True):
    assert gc.get_freeze_count() > 0
assert gc.get_freeze_count() == 0
gc.freeze()
try:
    with pytest.raises(RuntimeError, match="existing frozen generation"):
        with startup_gc_freeze(True):
            pass
    assert gc.get_freeze_count() > 0
finally:
    gc.unfreeze()
""")


def test_application_freezes_after_start_and_unfreezes_before_close():
    """Exercise the current app lifespan in isolation, including both failure boundaries."""
    run_isolated("""
import asyncio
import gc
import tempfile
from types import SimpleNamespace
import openviking.server.app as app_module
from openviking.server.config import ServerConfig
from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton

async def verify(failure, enabled):
    gc.unfreeze()
    events = []
    class Runtime:
        def __init__(self, app, service, config, **kwargs):
            pass
        async def start(self, token):
            assert gc.get_freeze_count() == 0
            events.append("start")
            if failure == "start":
                raise ValueError("start failed")
        async def close(self):
            assert gc.get_freeze_count() == 0
            events.append("close")
    app_module.ServerRuntime = Runtime
    with tempfile.TemporaryDirectory() as workspace:
        OpenVikingConfigSingleton.reset_instance()
        OpenVikingConfigSingleton.initialize(config_dict={
            "storage": {"workspace": workspace},
            "embedding": {"dense": {
                "provider": "openai", "model": "offline", "api_key": "unused",
                "dimension": 1024,
            }},
            "vlm": {"provider": "openai", "model": "offline", "api_key": "unused"},
        })
        config = ServerConfig(executor_threads=0) if enabled is None else ServerConfig(
            gc_freeze_on_startup=enabled, executor_threads=0,
        )
        app = app_module.create_app(
            config=config,
            service=SimpleNamespace(_initialized=False),
        )
        # External freeze rejection is covered separately.
        gc.unfreeze()
        try:
            async with app.router.lifespan_context(app):
                assert (gc.get_freeze_count() > 0) == (enabled is not False)
                events.append("serving")
                if failure == "serving":
                    raise ValueError("request failed")
        except ValueError:
            assert failure is not None
        else:
            assert failure is None
        assert gc.get_freeze_count() == 0
        assert events == (
            ["start", "close"] if failure == "start"
            else ["start", "serving", "close"]
        )

async def main():
    for enabled in (None, False):
        for failure in (None, "start", "serving"):
            await verify(failure, enabled)
asyncio.run(main())
""")
