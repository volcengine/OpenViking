# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Startup GC freezing for one long-lived server per process."""

import gc
from contextlib import contextmanager
from threading import Lock

from openviking_cli.utils import get_logger

logger = get_logger(__name__)
_owner = Lock()


@contextmanager
def startup_gc_freeze(enabled: bool):
    """Freeze initialization objects and unfreeze before lifespan cleanup.

    GC's permanent generation is process-global. Log and skip overlapping owners
    or an existing external freeze without taking ownership of their objects.
    New allocations keep participating in ordinary automatic collection.
    """
    if not enabled:
        yield
        return
    if not _owner.acquire(blocking=False):
        logger.warning("Skipping startup GC freeze: another server lifespan owns the freeze")
        yield
        return
    frozen = False
    try:
        if gc.get_freeze_count():
            logger.warning("Skipping startup GC freeze: an existing frozen generation is present")
            yield
            return
        gc.collect()
        gc.freeze()
        frozen = True
        yield
    finally:
        if frozen:
            gc.unfreeze()
        _owner.release()
