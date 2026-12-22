# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Consistency checks must distinguish an unreadable index from an empty one."""

from __future__ import annotations

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.storage.index_consistency import check_index_consistency
from openviking_cli.session.user_id import UserIdentifier

_ENTRIES = [
    {
        "rel_path": "notes.txt",
        "uri": "viking://resources/notes.txt",
        "isDir": False,
        "name": "notes.txt",
        "size": 12,
    }
]


class _FakeVikingFS:
    async def exists(self, uri, ctx=None):
        return False


class _FailingVectorStore:
    def __init__(self, error: Exception):
        self._error = error

    async def get_strict(self, ids, *, ctx, output_fields=None):
        raise self._error


class _EmptyVectorStore:
    async def get_strict(self, ids, *, ctx, output_fields=None):
        return []


def _ctx() -> RequestContext:
    return RequestContext(user=UserIdentifier("acct", "alice"), role=Role.USER)


async def test_backend_failure_propagates_instead_of_reporting_missing_records():
    with pytest.raises(RuntimeError, match="vector backend unavailable"):
        await check_index_consistency(
            _FakeVikingFS(),
            _FailingVectorStore(RuntimeError("vector backend unavailable")),
            "viking://resources",
            _ENTRIES,
            _ctx(),
        )


async def test_backend_type_error_propagates_unmasked():
    with pytest.raises(TypeError, match="unexpected payload type"):
        await check_index_consistency(
            _FakeVikingFS(),
            _FailingVectorStore(TypeError("unexpected payload type")),
            "viking://resources",
            _ENTRIES,
            _ctx(),
        )


async def test_empty_index_still_reports_missing_records():
    report = await check_index_consistency(
        _FakeVikingFS(),
        _EmptyVectorStore(),
        "viking://resources",
        _ENTRIES,
        _ctx(),
    )

    assert not report.ok
    assert [item.key for item in report.missing_records] == ["notes.txt#level=2"]
