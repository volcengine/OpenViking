# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Context assembly with a fake filesystem and no external model calls."""

import asyncio
import json
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import AsyncMock

import pytest

from openviking.message import Message, TextPart
from openviking.pyagfs.exceptions import AGFSNotFoundError, AGFSTimeoutError
from openviking.session import Session
from openviking.utils.token_estimation import estimate_text_tokens

SESSION_URI = "viking://user/acc1/sessions/archive-probe-test"


def _session(*, listing=None, listing_error=None, marker_error=None):
    fs = SimpleNamespace(
        ls=AsyncMock(return_value=listing, side_effect=listing_error),
        exists=AsyncMock(return_value=False, side_effect=marker_error),
        read_file=AsyncMock(return_value=""),
    )
    return Session(
        viking_fs=cast(Any, fs), session_uri=SESSION_URI, session_id="archive-probe-test"
    )


async def test_context_surfaces_transient_archive_listing_failure():
    session = _session(listing_error=AGFSTimeoutError("history listing timed out"))

    with pytest.raises(AGFSTimeoutError, match="history listing timed out"):
        await session.get_session_context()


async def test_context_surfaces_transient_terminal_marker_failure():
    session = _session(
        listing=[{"name": "archive_001"}],
        marker_error=AGFSTimeoutError("marker probe timed out"),
    )

    with pytest.raises(AGFSTimeoutError, match="marker probe timed out"):
        await session.get_session_context()


async def test_context_accepts_genuinely_missing_history_directory():
    session = _session(listing_error=AGFSNotFoundError("history is absent"))

    context = await session.get_session_context()

    assert context["stats"]["totalArchives"] == 0
    assert context["latest_archive_overview"] == ""


async def test_context_treats_absent_terminal_markers_as_pending():
    session = _session(listing=[{"name": "archive_001"}])

    context = await session.get_session_context()

    assert context["stats"]["totalArchives"] == 1
    assert context["latest_archive_overview"] == ""


async def test_context_treats_missing_terminal_marker_error_as_pending():
    session = _session(
        listing=[{"name": "archive_001"}],
        marker_error=AGFSNotFoundError("marker is absent"),
    )

    context = await session.get_session_context()

    assert context["stats"]["totalArchives"] == 1
    assert context["latest_archive_overview"] == ""


_OVERVIEW = "Plan the report for Friday afternoon now"
_REQUEST = "Move the deadline to Monday morning now!"


@pytest.fixture
def context_session():
    session = _session(listing=[{"name": "archive_001"}])
    fs = session._viking_fs
    fs.exists.side_effect = lambda path, **kw: path.endswith("/.done")
    fs.read_file.side_effect = lambda path, **kw: (
        _OVERVIEW if path.endswith("/.overview.md") else "{}"
    )
    session.messages.append(
        Message(
            id="live",
            role="user",
            parts=[TextPart(_REQUEST)],
            created_at="2026-01-01T00:00:00+00:00",
        )
    )
    model = SimpleNamespace(
        is_available=lambda: True, get_completion_async=AsyncMock(return_value="Friday")
    )
    session._vlm_resolver = SimpleNamespace(get_vlm=AsyncMock(return_value=model))
    return session, model


@pytest.mark.parametrize("budget", [0, 5, 10, 20, 21])
async def test_compact_overview_skips_model_without_overflow_or_space(context_session, budget):
    session, _ = context_session
    original = session.messages[0].to_dict()
    result = await session.get_session_context(budget, compact_overview=True)
    assert result["estimatedTokens"] <= budget
    assert result["latest_archive_overview"] == (_OVERVIEW if budget >= 20 else "")
    if budget >= 10:
        assert result["messages"] == [original]
    assert session.messages[0].to_dict() == original
    session._vlm_resolver.get_vlm.assert_not_awaited()


async def test_compact_overview_http_is_opt_in(context_session, monkeypatch):
    import httpx
    from fastapi import FastAPI

    from openviking.server.routers import sessions

    session, model = context_session
    service = SimpleNamespace(sessions=SimpleNamespace(get=AsyncMock(return_value=session)))
    monkeypatch.setattr(sessions, "get_service", lambda: service)
    app = FastAPI()
    app.include_router(sessions.router)
    app.dependency_overrides[sessions.get_session_request_context] = lambda: session.ctx
    path = f"/api/v1/sessions/{session.session_id}/context?token_budget=15"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        default = (await client.get(path)).json()["result"]
        assert default["latest_archive_overview"] == _OVERVIEW
        session._vlm_resolver.get_vlm.assert_not_awaited()
        result = (await client.get(path + "&compact_overview=true")).json()["result"]

    assert result["messages"][0]["parts"][0]["text"] == _REQUEST
    assert result["latest_archive_overview"] == "Friday"
    assert result["stats"]["archiveTokens"] == estimate_text_tokens("Friday")
    assert result["estimatedTokens"] == 12
    session._vlm_resolver.get_vlm.assert_awaited_once_with(session.ctx.account_id)
    model.get_completion_async.assert_awaited_once()
    kwargs = model.get_completion_async.await_args.kwargs
    assert kwargs["max_tokens"] == 5
    assert json.loads(kwargs["messages"][1]["content"]) == {
        "archive": _OVERVIEW,
        "latest_user_message": _REQUEST,
    }
    assert (await session.get_session_context(20))["latest_archive_overview"] == _OVERVIEW


@pytest.mark.parametrize("output", [" ", "历史内容过长", RuntimeError(), asyncio.TimeoutError()])
async def test_compact_overview_invalid_result_keeps_request(context_session, output):
    session, model = context_session
    if isinstance(output, Exception):
        model.get_completion_async.side_effect = output
    else:
        model.get_completion_async.return_value = output
    result = await session.get_session_context(15, compact_overview=True)
    model.get_completion_async.assert_awaited_once()
    assert result["messages"] == [session.messages[0].to_dict()]
    assert result["latest_archive_overview"] == ""
    assert result["estimatedTokens"] == result["stats"]["activeTokens"] == 10
    assert result["stats"]["archiveTokens"] == 0


async def test_compact_overview_does_not_use_tool_transport_as_query(context_session):
    session, _ = context_session
    session.messages[0].message_kind = "tool_transport"
    result = await session.get_session_context(15, compact_overview=True)
    assert result["latest_archive_overview"] == ""
    session._vlm_resolver.get_vlm.assert_not_awaited()


async def test_compact_overview_enforces_timeout(context_session, monkeypatch):
    session, model = context_session
    monkeypatch.setattr("openviking.session.session._CONTEXT_COMPACTION_TIMEOUT_SECONDS", 0.05)

    async def slow_completion(**kwargs):
        await asyncio.Event().wait()

    model.get_completion_async.side_effect = slow_completion
    result = await asyncio.wait_for(
        session.get_session_context(15, compact_overview=True), timeout=2
    )
    assert result["messages"] == [session.messages[0].to_dict()]
    assert result["latest_archive_overview"] == ""
    model.get_completion_async.assert_awaited_once()


async def test_compact_overview_clamps_model_limit_and_accepts_exact_fit(context_session):
    session, model = context_session
    model.max_tokens = 1
    model.get_completion_async.return_value = "Plan"
    result = await session.get_session_context(12, compact_overview=True)
    assert model.get_completion_async.await_args.kwargs["max_tokens"] == 1
    assert result["latest_archive_overview"] == "Plan"
    assert result["estimatedTokens"] == 11
