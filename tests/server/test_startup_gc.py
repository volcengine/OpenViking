# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Use a subprocess because freezing is process-global."""

import subprocess
import sys

import pytest
from pydantic import ValidationError

from openviking.server.config import ServerConfig


def test_freeze_defaults_enabled_and_allows_explicit_disable():
    assert ServerConfig().gc_freeze_on_startup is True
    assert ServerConfig(gc_freeze_on_startup=False).gc_freeze_on_startup is False
    assert ServerConfig.model_validate_json("{}").gc_freeze_on_startup is True
    assert (
        ServerConfig.model_validate_json('{"gc_freeze_on_startup":false}').gc_freeze_on_startup
        is False
    )


@pytest.mark.parametrize("value", ["false", "true", 0, 1, None])
def test_freeze_option_requires_boolean(value):
    with pytest.raises(ValidationError):
        ServerConfig(gc_freeze_on_startup=value)


def test_freeze_lifespan_preserves_gc_and_releases_after_error():
    subprocess.run(
        [
            sys.executable,
            "-c",
            """
import gc
import weakref
from openviking.server.startup_gc import startup_gc_freeze
threshold = gc.get_threshold()
initial = gc.get_freeze_count()
with startup_gc_freeze(False):
    assert gc.get_freeze_count() == initial
# Some Python distributions freeze startup objects themselves. This isolated
# subprocess owns its GC state; normalize before testing our ownership.
gc.unfreeze()
try:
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
        try:
            with startup_gc_freeze(True):
                raise AssertionError("overlapping ownership accepted")
        except RuntimeError:
            pass
        raise ValueError("lifespan failed")
except ValueError:
    pass
assert gc.get_freeze_count() == 0
with startup_gc_freeze(True):
    assert gc.get_freeze_count() > 0
gc.freeze()
try:
    with startup_gc_freeze(True):
        raise AssertionError("external ownership accepted")
except RuntimeError:
    assert gc.get_freeze_count() > 0
finally:
    gc.unfreeze()
""",
        ],
        check=True,
    )


def test_application_freezes_after_start_and_unfreezes_before_close():
    """Exercise the current app lifespan in isolation, including both failure boundaries."""
    subprocess.run(
        [
            sys.executable,
            "-c",
            """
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
        # Imported libraries may freeze GC themselves. This subprocess owns its
        # GC state; external-freeze rejection is covered by the separate test.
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
    for enabled in (None, False, True):
        for failure in (None, "start", "serving"):
            await verify(failure, enabled)
asyncio.run(main())
""",
        ],
        check=True,
    )
