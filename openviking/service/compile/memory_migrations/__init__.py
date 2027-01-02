# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Bundled memory migrations, in upgrade order. Never load code from user storage."""

from importlib import import_module
from pkgutil import iter_modules


def registered_migrations():
    modules = sorted(name for _, name, _ in iter_modules(__path__) if name.startswith("v"))
    migrations = tuple(import_module(f"{__name__}.{name}") for name in modules)
    if len({m.migration_id for m in migrations}) != len(migrations):
        raise ValueError("Duplicate memory migration ID")
    return migrations
