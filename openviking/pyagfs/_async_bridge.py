# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Helpers for resolving Rust-created asyncio futures on the event loop thread."""


def resolve_future(future, value, error):
    """Set the outcome of a pending asyncio Future, ignoring cancelled futures."""
    if future.done():
        return
    if error is not None:
        future.set_exception(error)
    else:
        future.set_result(value)
