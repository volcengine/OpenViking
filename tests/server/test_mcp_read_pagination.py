# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Tests for bounded, lossless, version-checked MCP read pagination (#7173)."""

from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from mcp.types import CallToolResult, TextContent

import openviking.server.mcp_endpoint as mcp_endpoint
from openviking.server.identity import RequestContext, Role
from openviking.server.mcp_endpoint import _mcp_ctx, read
from openviking.server.mcp_read_pagination import (
    build_bounded_read_page,
    compute_content_version,
    decode_read_cursor,
    encode_read_cursor,
)
from openviking.utils.token_estimation import estimate_text_tokens
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
)
from openviking_cli.session.user_id import UserIdentifier

DEFAULT_CTX = RequestContext(
    user=UserIdentifier.the_default_user("test_user"),
    role=Role.USER,
)


def _wire_service(
    monkeypatch,
    *,
    read_visible: AsyncMock | None = None,
    read_raw: AsyncMock | None = None,
    read_live_context: AsyncMock | None = None,
):
    fs = SimpleNamespace(
        read_visible=read_visible or AsyncMock(return_value=""),
        read=read_raw or AsyncMock(return_value=""),
        read_file_bytes=AsyncMock(),
        stat=AsyncMock(),
    )
    mcps = SimpleNamespace(
        read_live_context=read_live_context or AsyncMock(return_value=None),
    )
    service = SimpleNamespace(fs=fs, mcps=mcps)
    monkeypatch.setattr(mcp_endpoint, "get_service", lambda: service)
    return service


@pytest.fixture(autouse=True)
def _default_mcp_ctx():
    token = _mcp_ctx.set(DEFAULT_CTX)
    yield
    _mcp_ctx.reset(token)


# ---------------------------------------------------------------------------
# Schema & wire contract
# ---------------------------------------------------------------------------


async def test_read_schema_advertises_portable_pagination_params_without_structured_output():
    tools = {tool.name: tool for tool in await mcp_endpoint.mcp.list_tools()}
    read_tool = tools["read"]
    assert read_tool.output_schema is None

    props = read_tool.input_schema["properties"]
    assert props["max_tokens"]["type"] == "integer"
    assert props["max_tokens"]["minimum"] == 1
    assert "anyOf" not in props["max_tokens"]
    assert "default" not in props["max_tokens"]
    assert "token estimator" in props["max_tokens"]["description"]

    assert props["cursor"]["type"] == "string"
    assert "anyOf" not in props["cursor"]
    assert "default" not in props["cursor"]

    required = set(read_tool.input_schema.get("required", []))
    assert "max_tokens" not in required
    assert "cursor" not in required


# ---------------------------------------------------------------------------
# Lossless reconstruction & token budget invariants
# ---------------------------------------------------------------------------


async def test_bounded_read_reconstructs_oversized_single_line_within_budget(monkeypatch):
    uri = "viking://resources/example/oversized.md"
    line = '中文🙂 "quoted" \\ path ' * 6000
    assert len(line) == 120_000

    _wire_service(monkeypatch, read_visible=AsyncMock(return_value=line))

    pages: list[dict] = []
    cursor: str | None = None
    max_tokens = 2000

    while True:
        args: dict = {"uri": uri, "max_tokens": max_tokens}
        if cursor is not None:
            args["cursor"] = cursor
        result = await mcp_endpoint.mcp.call_tool("read", args)
        assert isinstance(result, CallToolResult)
        assert result.is_error is False
        assert result.structured_content is None
        assert len(result.content) == 1
        assert isinstance(result.content[0], TextContent)

        raw_json = result.content[0].text
        assert estimate_text_tokens(raw_json) <= max_tokens

        page = json.loads(raw_json)
        assert set(page) == {"uri", "content", "version", "has_more", "next_cursor"}
        assert page["uri"] == uri
        assert page["version"] == compute_content_version(line)
        pages.append(page)

        if page["has_more"]:
            assert isinstance(page["next_cursor"], str) and page["next_cursor"]
            assert page["content"] != ""
            cursor = page["next_cursor"]
        else:
            assert page["next_cursor"] is None
            break

    assert len(pages) > 1
    reconstructed = "".join(page["content"] for page in pages)
    assert reconstructed == line


async def test_bounded_read_preserves_crlf_and_mixed_line_endings(monkeypatch):
    uri = "viking://resources/example/crlf.txt"
    text = ("line-one\r\nline-two\nline-three\r\n" + "é" * 40 + "\r\n") * 25
    _wire_service(monkeypatch, read_visible=AsyncMock(return_value=text))

    chunks: list[str] = []
    cursor: str | None = None
    max_tokens = 200

    while True:
        raw_json = await read(uri=uri, max_tokens=max_tokens, cursor=cursor)
        assert estimate_text_tokens(raw_json) <= max_tokens
        page = json.loads(raw_json)
        chunks.append(page["content"])
        if not page["has_more"]:
            assert page["next_cursor"] is None
            break
        cursor = page["next_cursor"]

    assert len(chunks) > 1
    assert "".join(chunks) == text


async def test_bounded_read_handles_empty_file(monkeypatch):
    uri = "viking://resources/example/empty.txt"
    _wire_service(monkeypatch, read_visible=AsyncMock(return_value=""))

    raw_json = await read(uri=uri, max_tokens=200)
    assert estimate_text_tokens(raw_json) <= 200
    page = json.loads(raw_json)
    assert page == {
        "uri": uri,
        "content": "",
        "version": compute_content_version(""),
        "has_more": False,
        "next_cursor": None,
    }


async def test_bounded_read_resolves_home_alias_to_canonical_uri(monkeypatch):
    alias_uri = "viking://~/notes/doc.md"
    canonical_uri = "viking://user/test_user/notes/doc.md"
    text = "alpha " * 300
    read_visible = AsyncMock(return_value=text)
    _wire_service(monkeypatch, read_visible=read_visible)

    page1 = json.loads(await read(uri=alias_uri, max_tokens=220))
    assert page1["uri"] == canonical_uri
    assert page1["has_more"] is True

    # Continuing with either the canonical URI or the same alias succeeds.
    page2_via_canonical = json.loads(
        await read(uri=canonical_uri, max_tokens=220, cursor=page1["next_cursor"])
    )
    page2_via_alias = json.loads(
        await read(uri=alias_uri, max_tokens=220, cursor=page1["next_cursor"])
    )
    assert page2_via_canonical == page2_via_alias
    read_visible.assert_any_await(canonical_uri, ctx=DEFAULT_CTX, offset=0, limit=-1)


async def test_repeating_valid_cursor_returns_identical_page(monkeypatch):
    uri = "viking://resources/example/stable.md"
    text = "deterministic content " * 200
    _wire_service(monkeypatch, read_visible=AsyncMock(return_value=text))

    page1 = json.loads(await read(uri=uri, max_tokens=220))
    assert page1["has_more"] is True

    first_repeat = await read(uri=uri, max_tokens=220, cursor=page1["next_cursor"])
    second_repeat = await read(uri=uri, max_tokens=220, cursor=page1["next_cursor"])
    assert first_repeat == second_repeat


# ---------------------------------------------------------------------------
# Version conflict, deletion, and authorization checks on continuation
# ---------------------------------------------------------------------------


async def test_continuation_fails_with_precondition_error_when_content_changes(monkeypatch):
    uri = "viking://resources/example/changing.md"
    state = {"text": "version-A " * 200}

    async def fake_read_visible(_uri, *, ctx, offset=0, limit=-1):
        return state["text"]

    _wire_service(monkeypatch, read_visible=AsyncMock(side_effect=fake_read_visible))

    page1 = json.loads(await read(uri=uri, max_tokens=220))
    assert page1["has_more"] is True

    state["text"] = "version-B-secret " * 200

    with pytest.raises(FailedPreconditionError, match="restart the read without cursor") as exc_info:
        await read(uri=uri, max_tokens=220, cursor=page1["next_cursor"])
    assert exc_info.value.details["expected_version"] == page1["version"]
    assert exc_info.value.details["current_version"] == compute_content_version(state["text"])

    wire_result = await mcp_endpoint.mcp.call_tool(
        "read",
        {"uri": uri, "max_tokens": 220, "cursor": page1["next_cursor"]},
    )
    assert isinstance(wire_result, CallToolResult)
    assert wire_result.is_error is True
    assert wire_result.structured_content is None
    assert wire_result.content[0].text.startswith("FAILED_PRECONDITION:")
    assert "version-B-secret" not in wire_result.content[0].text


async def test_continuation_preserves_not_found_and_permission_denied_errors(monkeypatch):
    uri = "viking://resources/example/ephemeral.md"
    read_visible = AsyncMock(
        side_effect=[
            "initial " * 200,
            NotFoundError(uri, "file"),
            PermissionDeniedError("access revoked", resource=uri),
        ]
    )
    _wire_service(monkeypatch, read_visible=read_visible)

    page1 = json.loads(await read(uri=uri, max_tokens=220))
    assert page1["has_more"] is True

    with pytest.raises(NotFoundError):
        await read(uri=uri, max_tokens=220, cursor=page1["next_cursor"])

    with pytest.raises(PermissionDeniedError):
        await read(uri=uri, max_tokens=220, cursor=page1["next_cursor"])


# ---------------------------------------------------------------------------
# Cursor security & binding checks
# ---------------------------------------------------------------------------


async def test_cursor_rejects_cross_identity_before_reading(monkeypatch):
    uri = "viking://resources/example/shared.md"
    read_visible = AsyncMock(return_value="payload " * 200)
    _wire_service(monkeypatch, read_visible=read_visible)

    page1 = json.loads(await read(uri=uri, max_tokens=220))
    assert read_visible.await_count == 1

    other_ctx = RequestContext(
        user=UserIdentifier.the_default_user("other_user"),
        role=Role.USER,
    )
    token = _mcp_ctx.set(other_ctx)
    try:
        with pytest.raises(PermissionDeniedError, match="identity or scope"):
            await read(uri=uri, max_tokens=220, cursor=page1["next_cursor"])
    finally:
        _mcp_ctx.reset(token)

    # Cross-identity cursor must be rejected before touching storage.
    assert read_visible.await_count == 1


async def test_cursor_rejects_wrong_uri_wrong_raw_mode_and_tampering(monkeypatch):
    uri_a = "viking://resources/example/a.md"
    uri_b = "viking://resources/example/b.md"
    read_visible = AsyncMock(return_value="payload " * 200)
    read_raw = AsyncMock(return_value="payload " * 200)
    _wire_service(monkeypatch, read_visible=read_visible, read_raw=read_raw)

    page1 = json.loads(await read(uri=uri_a, max_tokens=220))
    cursor = page1["next_cursor"]

    with pytest.raises(InvalidArgumentError, match="URI"):
        await read(uri=uri_b, max_tokens=220, cursor=cursor)

    with pytest.raises(InvalidArgumentError, match="raw mode"):
        await read(uri=uri_a, max_tokens=220, cursor=cursor, raw=True)

    tampered = cursor[:-1] + ("A" if cursor[-1] != "A" else "B")
    with pytest.raises(InvalidArgumentError, match="Invalid or expired read cursor"):
        await read(uri=uri_a, max_tokens=220, cursor=tampered)

    with pytest.raises(InvalidArgumentError, match="Invalid or expired read cursor"):
        await read(uri=uri_a, max_tokens=220, cursor="not-a-valid-cursor")

    with pytest.raises(InvalidArgumentError, match="non-empty string"):
        await read(uri=uri_a, max_tokens=220, cursor="   ")


# ---------------------------------------------------------------------------
# Live Context, media, batch, and invalid option rejections
# ---------------------------------------------------------------------------


async def test_bounded_read_rejects_live_context_without_executing_unless_raw(monkeypatch):
    uri = "viking://resources/live/weather.md"
    live_node = (
        "---\n"
        "node_type: live_context\n"
        "tool_uri: viking://agent/tools/weather/current.json\n"
        "arguments:\n"
        "  city: Beijing\n"
        "---\n\n"
        "# Live Weather\n\n"
        + ("details " * 200)
    )
    read_visible = AsyncMock(return_value=live_node)
    read_raw = AsyncMock(return_value=live_node)
    read_live_context = AsyncMock(side_effect=AssertionError("must not execute live context"))
    _wire_service(
        monkeypatch,
        read_visible=read_visible,
        read_raw=read_raw,
        read_live_context=read_live_context,
    )

    with pytest.raises(InvalidArgumentError, match="Live Context"):
        await read(uri=uri, max_tokens=220)
    read_live_context.assert_not_awaited()

    # With raw=True, the stored definition text can be paginated safely without execution.
    chunks: list[str] = []
    cursor: str | None = None
    while True:
        page = json.loads(await read(uri=uri, max_tokens=220, cursor=cursor, raw=True))
        chunks.append(page["content"])
        if not page["has_more"]:
            break
        cursor = page["next_cursor"]
    assert "".join(chunks) == live_node
    read_live_context.assert_not_awaited()


@pytest.mark.parametrize(
    ("kwargs", "expected"),
    [
        ({"uri": "viking://resources/a.md", "cursor": "v1.abc.def"}, "cursor requires max_tokens"),
        ({"uri": "viking://resources/a.md", "max_tokens": 0}, "positive integer"),
        ({"uri": "viking://resources/a.md", "max_tokens": -5}, "positive integer"),
        ({"uri": "viking://resources/a.md", "max_tokens": True}, "positive integer"),
        (
            {"uri": "viking://resources/a.md", "max_tokens": 500, "offset": 1},
            "offset or limit",
        ),
        (
            {"uri": "viking://resources/a.md", "max_tokens": 500, "limit": 10},
            "offset or limit",
        ),
        (
            {"uris": ["viking://resources/a.md", "viking://resources/b.md"], "max_tokens": 500},
            "single file URI",
        ),
        ({"uri": "viking://resources/photo.png", "max_tokens": 500}, "not media URI"),
        ({"uri": "viking://resources/clip.mp3", "max_tokens": 500}, "not media URI"),
        ({"uri": "viking://resources/video.mp4", "max_tokens": 500}, "not media URI"),
    ],
)
async def test_bounded_read_rejects_unsupported_arguments(monkeypatch, kwargs, expected):
    service = _wire_service(monkeypatch, read_visible=AsyncMock(return_value="text"))
    with pytest.raises(InvalidArgumentError, match=expected):
        await read(**kwargs)
    service.fs.read_visible.assert_not_awaited()


async def test_bounded_read_rejects_insufficient_budget_instead_of_stalling(monkeypatch):
    uri = "viking://resources/example/doc.md"
    _wire_service(monkeypatch, read_visible=AsyncMock(return_value="hello world"))

    with pytest.raises(InvalidArgumentError, match="minimum required"):
        await read(uri=uri, max_tokens=5)


async def test_bounded_read_rejects_insufficient_budget_for_empty_file(monkeypatch):
    uri = "viking://resources/example/empty.md"
    _wire_service(monkeypatch, read_visible=AsyncMock(return_value=""))

    with pytest.raises(InvalidArgumentError, match="minimum required"):
        await read(uri=uri, max_tokens=5)


async def test_bounded_read_maps_binary_file_errors_with_download_hint(monkeypatch):
    from openviking.service.filesystem.service import binary_file_read_error

    uri = "viking://resources/example/report.pdf"
    _wire_service(
        monkeypatch,
        read_visible=AsyncMock(side_effect=binary_file_read_error(uri)),
    )

    with pytest.raises(InvalidArgumentError, match="download tool"):
        await read(uri=uri, max_tokens=500)


# ---------------------------------------------------------------------------
# Legacy read behavior remains unchanged
# ---------------------------------------------------------------------------


async def test_legacy_read_unchanged_without_pagination_args(monkeypatch):
    uri = "viking://resources/example/legacy.md"
    _wire_service(monkeypatch, read_visible=AsyncMock(return_value="plain text body"))

    result = await read(uri=uri)
    assert result == "plain text body"


# ---------------------------------------------------------------------------
# Direct unit tests for pagination helpers
# ---------------------------------------------------------------------------


def test_cursor_roundtrip_and_scope_binding():
    secret = b"unit-test-secret-key-32-bytes!!!"
    uri = "viking://resources/doc.md"
    version = compute_content_version("abc")
    cursor = encode_read_cursor(
        canonical_uri=uri,
        offset=2,
        version=version,
        raw=False,
        ctx=DEFAULT_CTX,
        secret=secret,
    )

    decoded = decode_read_cursor(
        cursor,
        canonical_uri=uri,
        raw=False,
        ctx=DEFAULT_CTX,
        secret=secret,
    )
    assert decoded.uri == uri
    assert decoded.offset == 2
    assert decoded.version == version
    assert decoded.raw is False

    # Changing role or actor_peer_id invalidates the scope binding.
    different_peer = RequestContext(
        user=DEFAULT_CTX.user,
        role=DEFAULT_CTX.role,
        actor_peer_id="peer-2",
    )
    with pytest.raises(PermissionDeniedError):
        decode_read_cursor(
            cursor,
            canonical_uri=uri,
            raw=False,
            ctx=different_peer,
            secret=secret,
        )


def test_build_bounded_read_page_exact_boundary_single_char_advance():
    uri = "viking://resources/a.md"
    # Long enough that the entire file cannot fit in a single EOF page at min_budget.
    text = "中文🙂" * 100
    version = compute_content_version(text)
    secret = b"unit-test-secret-key-32-bytes!!!"

    # Find the exact minimum budget that fits 1 code point + metadata.
    sample_cursor = encode_read_cursor(
        canonical_uri=uri,
        offset=1,
        version=version,
        raw=False,
        ctx=DEFAULT_CTX,
        secret=secret,
    )
    min_page = json.dumps(
        {
            "uri": uri,
            "content": text[0:1],
            "version": version,
            "has_more": True,
            "next_cursor": sample_cursor,
        },
        ensure_ascii=False,
        separators=(",", ":"),
    )
    min_budget = estimate_text_tokens(min_page)

    with pytest.raises(InvalidArgumentError, match="minimum required"):
        build_bounded_read_page(
            canonical_uri=uri,
            text=text,
            max_tokens=min_budget - 1,
            offset=0,
            version=version,
            raw=False,
            ctx=DEFAULT_CTX,
            secret=secret,
        )

    page_json = build_bounded_read_page(
        canonical_uri=uri,
        text=text,
        max_tokens=min_budget,
        offset=0,
        version=version,
        raw=False,
        ctx=DEFAULT_CTX,
        secret=secret,
    )
    assert estimate_text_tokens(page_json) <= min_budget
    page = json.loads(page_json)
    assert page["content"] == text[0:1]
    assert page["has_more"] is True
