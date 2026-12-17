# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Service layer for OpenViking.

Provides business logic decoupled from transport layer,
enabling reuse across HTTP Server and CLI.
"""

from importlib import import_module
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from openviking.service.core import OpenVikingService
    from openviking.service.debug.service import ComponentStatus, DebugService, SystemStatus
    from openviking.service.filesystem.directory_expire.service import DirectoryTaskService
    from openviking.service.filesystem.service import FSService
    from openviking.service.pack.service import PackService
    from openviking.service.resource.service import ResourceService
    from openviking.service.search.service import SearchService
    from openviking.service.session.service import SessionService

_EXPORTS = {
    "OpenVikingService": ("openviking.service.core", "OpenVikingService"),
    "ComponentStatus": ("openviking.service.debug.service", "ComponentStatus"),
    "DebugService": ("openviking.service.debug.service", "DebugService"),
    "DirectoryTaskService": (
        "openviking.service.filesystem.directory_expire.service",
        "DirectoryTaskService",
    ),
    "SystemStatus": ("openviking.service.debug.service", "SystemStatus"),
    "FSService": ("openviking.service.filesystem.service", "FSService"),
    "PackService": ("openviking.service.pack.service", "PackService"),
    "ResourceService": ("openviking.service.resource.service", "ResourceService"),
    "SearchService": ("openviking.service.search.service", "SearchService"),
    "SessionService": ("openviking.service.session.service", "SessionService"),
}


def __getattr__(name: str) -> Any:
    try:
        module_name, attr_name = _EXPORTS[name]
    except KeyError as exc:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}") from exc

    value = getattr(import_module(module_name), attr_name)
    globals()[name] = value
    return value


def __dir__() -> list[str]:
    return sorted(list(globals().keys()) + list(__all__))


__all__ = [
    "OpenVikingService",
    "ComponentStatus",
    "DebugService",
    "DirectoryTaskService",
    "SystemStatus",
    "FSService",
    "PackService",
    "SearchService",
    "ResourceService",
    "SessionService",
]
