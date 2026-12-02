# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.message import Message, TextPart
from openviking.session.history import session_history


def _saved_session_history(text):
    ctx = object()
    uri = "viking://user/test/sessions/example"
    message = Message(id="message-1", role="user", parts=[TextPart(text)])
    session = SimpleNamespace(ctx=ctx, uri=uri)
    files = {
        f"{uri}/messages.jsonl": json.dumps(message.to_dict()) + "\n",
        f"{uri}/.meta.json": "{}",
    }
    service = SimpleNamespace(
        sessions=SimpleNamespace(open=AsyncMock(return_value=session)),
        viking_fs=SimpleNamespace(
            read_file=AsyncMock(side_effect=lambda path, *, ctx: files[path]),
            ls=AsyncMock(return_value=[]),
        ),
        fs=SimpleNamespace(make_visible=AsyncMock(side_effect=lambda _uri, content, _ctx: content)),
    )
    return ctx, service


@pytest.mark.asyncio
@pytest.mark.parametrize("line_break", ["\n", "\r\n"])
async def test_search_returns_every_line_of_a_literal_match(line_break):
    matched_lines = ["ERROR 42", "retry after 5 seconds"]
    text = line_break.join(["setup", *matched_lines, "done"])
    ctx, service = _saved_session_history(text)
    query = line_break.join(matched_lines)
    search = await session_history(service, ctx, sessions="example", action="search", query=query)

    printed_lines = [line for line in search.text.splitlines() if line.startswith("| ")]
    assert printed_lines == [f"| {line}" for line in matched_lines]

    for line in matched_lines:
        offset = text.index(line)
        assert f"[{search.ids[0]} @{offset}]" in search.text
        assert f"| {line}" in search.text
        read = await session_history(
            service,
            ctx,
            sessions="example",
            action="read",
            id=search.ids[0],
            offset=offset,
            limit=len(line),
        )
        assert read.text.splitlines()[-1] == f"| {line}"

    limited = await session_history(
        service, ctx, sessions="example", action="search", query=query, limit=1
    )
    assert limited.has_more
    assert [line for line in limited.text.splitlines() if line.startswith("| ")] == ["| ERROR 42"]
    assert f"@{text.index(matched_lines[1])}" in limited.text


@pytest.mark.asyncio
@pytest.mark.parametrize("line_break", ["\n", "\r\n"])
async def test_search_returns_unprinted_part_of_overlapping_long_line(line_break):
    head, tail = "H" * 249, "T" * 249
    shared_line = f"{tail} {head}"
    text = line_break.join((head, shared_line, tail))
    ctx, service = _saved_session_history(text)
    result = await session_history(
        service, ctx, sessions="example", action="search", query=line_break.join((head, tail))
    )

    snippets = [line[2:] for line in result.text.splitlines() if line.startswith("| ")]
    assert snippets[0] == head
    assert snippets[-1] == tail
    assert "".join(snippets[1:-1]) == shared_line

    offset = len(head) + len(line_break)
    for snippet in snippets[1:-1]:
        assert f"[{result.ids[0]} @{offset}]" in result.text
        read = await session_history(
            service,
            ctx,
            sessions="example",
            action="read",
            id=result.ids[0],
            offset=offset,
            limit=len(snippet),
        )
        assert read.text.splitlines()[-1] == f"| {snippet}"
        offset += len(snippet)
