# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Names for MATLAB parse artifacts.

An unpacked source stays readable after import: the output root keeps the source
file's own name including its extension (``model.slx/``), the main page is that
name plus its format (``model.slx.json``), and every other generated document
carries the source suffix before its own (``xCU_Output.slx.json``). The suffix
is what tells a reader, and the L0/L1 pass, which file an artifact came from.
"""

from __future__ import annotations

from pathlib import Path


def output_root(path: str | Path) -> str:
    """The output folder is the source file name, extension included."""
    return Path(path).name


def source_suffix(path: str | Path) -> str:
    """Lower-case source extension without the dot (``slx``)."""
    return Path(path).suffix.lower().lstrip(".")


def stamped(path: str | Path, name: str) -> str:
    """Insert the source suffix before an artifact's own extension.

    ``main.json`` becomes ``main.slx.json``; a name without an extension gets the
    suffix appended. Relative directories are kept as they are.
    """
    parent, _, base = name.rpartition("/")
    suffix = source_suffix(path)
    if not suffix:
        return name
    head, dot, extension = base.rpartition(".")
    if dot and head and "." not in extension:
        base = f"{head}.{suffix}.{extension}"
    else:
        base = f"{base}.{suffix}"
    return f"{parent}/{base}" if parent else base


def main_page(path: str | Path, extension: str) -> str:
    """The format's main page, named after the source file itself."""
    return f"{Path(path).name}.{extension.lstrip('.')}"
