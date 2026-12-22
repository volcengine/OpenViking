# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Best-effort observation boundary with no metrics or exporter dependencies."""

import logging
from collections.abc import Iterator
from contextlib import contextmanager

_logger = logging.getLogger(__name__)


@contextmanager
def observe_model_usage() -> Iterator[None]:
    """Isolate accounting errors. Keep provider calls and cancellation outside this boundary."""
    try:
        yield
    except Exception as exc:
        _logger.info("Model usage observation unavailable error_type=%s", type(exc).__name__)


def usage_field(obj, name: str):
    """An optional SDK field may be absent or raise independently of the real usage."""
    try:
        return obj.get(name) if isinstance(obj, dict) else getattr(obj, name, None)
    except Exception:
        return None
