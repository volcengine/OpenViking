# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Limits for reading MAT v7.3 and FIG files through HDF5.

The format allows two things a parser must not do: follow a link into another file
on disk, and load every dataset of a container that was meant to hold arrays of
gigabytes. This module holds the limits and the link-aware walk both readers use,
so a hostile or oversized file costs neither the filesystem nor the heap.

An external link is never followed. A soft link stays inside the file, so it is
followed, but a cycle is cut by tracking the HDF5 object address of each group.
"""

from __future__ import annotations

from typing import Any, Iterator

# SciPy has to load a MAT v5/v7 file whole, so there the file size is the limit.
MAX_MAT_FILE_BYTES = 512 << 20
# v7.3 is read dataset by dataset; this caps what one file may pull into memory.
MAX_HDF5_DATA_BYTES = 256 << 20
# A preview reads a slice instead of the whole dataset above this size.
PREVIEW_SLICE_BYTES = 1 << 20
MAX_LINK_DEPTH = 32


def dataset_bytes(dataset: Any) -> int:
    """Bytes one dataset takes when it is read whole."""
    try:
        return int(dataset.size) * int(dataset.dtype.itemsize)
    except (AttributeError, TypeError, ValueError):
        return 0


def _address(obj: Any) -> int | None:
    """HDF5 object address, so a soft-link cycle is recognised."""
    try:
        import h5py

        return int(h5py.h5o.get_info(obj.id).addr)
    except Exception:  # pragma: no cover - depends on the h5py build
        return None


def external_links(
    group: Any, prefix: str = "", depth: int = 0, seen: set[int | None] | None = None
) -> list[tuple[str, str]]:
    """``(path, file)`` of every external link, without following any of them."""
    import h5py

    if depth > MAX_LINK_DEPTH:
        return []
    seen = set() if seen is None else seen
    found: list[tuple[str, str]] = []
    for name in group.keys():
        path = f"{prefix}{name}"
        link = group.get(name, getlink=True)
        if isinstance(link, h5py.ExternalLink):
            found.append((path, str(link.filename)))
            continue
        try:
            child = group[name]
        except (KeyError, OSError, ValueError):
            continue
        if isinstance(child, h5py.Group):
            address = _address(child)
            if address in seen:
                continue
            seen.add(address)
            found.extend(external_links(child, f"{path}/", depth + 1, seen))
    return found


def walk_datasets(
    group: Any, prefix: str = "", depth: int = 0, seen: set[int | None] | None = None
) -> Iterator[tuple[str, Any]]:
    """Every dataset under *group*, skipping external links and link cycles."""
    import h5py

    if depth > MAX_LINK_DEPTH:
        return
    seen = set() if seen is None else seen
    for name in group.keys():
        path = f"{prefix}{name}"
        if isinstance(group.get(name, getlink=True), h5py.ExternalLink):
            continue
        try:
            child = group[name]
        except (KeyError, OSError, ValueError):
            continue
        if isinstance(child, h5py.Group):
            address = _address(child)
            if address in seen:
                continue
            seen.add(address)
            yield from walk_datasets(child, f"{path}/", depth + 1, seen)
        elif isinstance(child, h5py.Dataset):
            yield path, child


def skipped_warning(file_name: str, skipped: list[tuple[str, int]], limit: int) -> str:
    """One warning for the datasets left out by the cumulative size cap."""
    largest = max(size for _, size in skipped)
    return (
        f"{file_name}: {len(skipped)} 个数据集超过累计 {limit} 字节的上限，未展开"
        f"（最大 {largest} 字节，共 {sum(size for _, size in skipped)} 字节）"
    )
