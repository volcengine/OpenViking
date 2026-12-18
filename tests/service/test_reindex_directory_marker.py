# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Regression tests for git-restore directory-marker reindex embedding text."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.core.context import ContextLevel
from openviking.server.identity import RequestContext, Role
from openviking.service.search import reindex as reindex_module
from openviking.service.search.reindex import ReindexExecutor
from openviking.storage.abstract_overview import embedding_text_for_body
from openviking_cli.session.user_id import UserIdentifier


@pytest.mark.parametrize(
    ("level", "overview", "body"),
    [
        (ContextLevel.ABSTRACT, "Overview", "Summary"),
        (ContextLevel.OVERVIEW, "Overview", "Overview"),
        (ContextLevel.OVERVIEW, "", "Summary"),
    ],
)
async def test_marker_reindex_preserves_directory_metadata(monkeypatch, level, overview, body):
    uri = "viking://user/alice/resources/project"
    fs = SimpleNamespace(
        abstract=AsyncMock(return_value="Summary"),
        overview=AsyncMock(return_value=overview),
        stat_raw=AsyncMock(return_value={"size": 42}),
        _uri_to_path=lambda uri, ctx: uri,
        _async_agfs=SimpleNamespace(
            pathlock_acquire_exact=AsyncMock(return_value=object()),
            pathlock_release=AsyncMock(),
        ),
    )
    monkeypatch.setattr(reindex_module, "get_viking_fs", lambda: fs)
    executor = ReindexExecutor()
    enqueue = AsyncMock()
    monkeypatch.setattr(executor, "_enqueue_reindex_embedding", enqueue)
    ctx = RequestContext(user=UserIdentifier("acct", "alice"), role=Role("root"))

    await executor.reindex_directory_marker(dir_uri=uri, level=level, ctx=ctx)

    enqueue.assert_awaited_once()
    assert enqueue.await_args is not None
    msg = enqueue.await_args.args[0]
    assert msg.message == embedding_text_for_body(level, uri, body)
    assert "directory" in msg.message
    assert msg.context_data["abstract"] == body
