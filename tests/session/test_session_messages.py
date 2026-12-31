# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Message management tests"""

import json
from unittest.mock import AsyncMock

import pytest

from openviking.message import ContextPart, TextPart, ToolPart
from openviking.session import Session
from openviking_cli.exceptions import InvalidArgumentError


class TestAddMessage:
    """Test add_message"""

    async def test_add_user_message(self, session: Session):
        """Test adding user message"""
        msg = await session.add_message_async("user", [TextPart("Hello, world!")])

        assert msg is not None
        assert msg.role == "user"
        assert len(msg.parts) == 1
        assert msg.id is not None

    async def test_add_assistant_message(self, session: Session):
        """Test adding assistant message"""
        msg = await session.add_message_async("assistant", [TextPart("Hello! How can I help?")])

        assert msg is not None
        assert msg.role == "assistant"
        assert len(msg.parts) == 1

    async def test_add_message_with_peer_id(self, session: Session):
        """Test peer_id is persisted on session messages."""
        msg = await session.add_message_async(
            "user",
            [TextPart("Message from Alice")],
            peer_id="web-visitor-alice",
        )

        assert msg.peer_id == "web-visitor-alice"
        assert msg.to_dict()["peer_id"] == "web-visitor-alice"

    async def test_add_message_rejects_peer_id_with_path_separator(self, session: Session):
        """Test direct session usage validates peer_id path safety."""
        with pytest.raises(InvalidArgumentError):
            await session.add_message_async(
                "user",
                [TextPart("Message from Alice")],
                peer_id="web/visitor/alice",
            )

    async def test_messages_list_updated(self, session: Session):
        """Test message list update"""
        initial_count = len(session.messages)

        await session.add_message_async("user", [TextPart("Message 1")])
        await session.add_message_async("assistant", [TextPart("Response 1")])

        assert len(session.messages) == initial_count + 2

    async def test_batch_add_messages_preserves_peer_id_created_at_and_parts(self, client):
        session = client(session_id="batch_message_preservation_test")
        await session.ensure_exists()
        await session.add_messages_async(
            [
                {
                    "role": "user",
                    "peer_id": "user-123",
                    "created_at": "2026-05-01T12:00:00Z",
                    "parts": [
                        TextPart("Hello batch"),
                        ContextPart(
                            uri="viking://resources/test-doc",
                            context_type="resource",
                            abstract="Test document",
                        ),
                    ],
                },
                {
                    "role": "assistant",
                    "peer_id": "assistant-123",
                    "created_at": "2026-05-01T12:00:05Z",
                    "parts": [
                        TextPart("Executing tool"),
                        ToolPart(
                            tool_id="tool_123",
                            tool_name="search_tool",
                            tool_uri=f"{session.uri}/tools/tool_123",
                            skill_uri="viking://user/skills/search",
                            tool_status="completed",
                            tool_output="Found a result",
                        ),
                    ],
                },
            ]
        )

        fresh = client(session_id=session.session_id)
        await fresh.load()
        context = await fresh.get_session_context()
        assert [message["role"] for message in context["messages"]] == ["user", "assistant"]
        assert context["messages"][0]["peer_id"] == "user-123"
        assert context["messages"][0]["created_at"] == "2026-05-01T12:00:00Z"
        assert context["messages"][0]["parts"][1]["uri"] == "viking://resources/test-doc"
        assert context["messages"][1]["peer_id"] == "assistant-123"
        assert context["messages"][1]["parts"][1]["tool_status"] == "completed"
        assert context["messages"][1]["parts"][1]["tool_output"] == "Found a result"

    async def test_batch_add_messages_is_atomic_when_later_message_is_invalid(self, client):
        session = client(session_id="batch_message_atomicity_test")
        await session.ensure_exists()

        with pytest.raises(ValueError, match="missing required key 'parts'"):
            await session.add_messages_async(
                [
                    {"role": "user", "parts": [TextPart("first valid message")]},
                    {"role": "assistant"},
                ]
            )

        fresh = client(session_id=session.session_id)
        await fresh.load()
        assert fresh.messages == []

    async def test_add_message_uses_append_fast_path_for_plaintext(
        self, session: Session, client, monkeypatch
    ):
        await session.add_message_async("user", [TextPart("first")])
        fs = session._viking_fs
        append_spy = AsyncMock(wraps=fs.append_file_bytes)
        read_spy = AsyncMock(wraps=fs.read_file)
        write_spy = AsyncMock(wraps=fs.write_file)
        stat_spy = AsyncMock(wraps=fs.stat_raw)
        monkeypatch.setattr(fs, "append_file_bytes", append_spy)
        monkeypatch.setattr(fs, "read_file", read_spy)
        monkeypatch.setattr(fs, "write_file", write_spy)
        monkeypatch.setattr(fs, "stat_raw", stat_spy)

        await session.add_message_async("assistant", [TextPart("second")])

        assert append_spy.await_count == 1
        assert stat_spy.await_count == 1
        assert stat_spy.await_args.kwargs.get("refresh") is True
        assert not [
            call for call in read_spy.await_args_list if "messages.jsonl" in str(call)
        ]
        write_uris = [
            call.args[0] if call.args else call.kwargs["uri"]
            for call in write_spy.await_args_list
        ]
        assert not any(uri.endswith("/messages.jsonl") for uri in write_uris)
        expected_pending = sum(m.estimated_tokens for m in session.messages)
        assert session.meta.message_count == 2
        assert session.meta.pending_tokens == expected_pending

        fresh = client(session_id=session.session_id)
        await fresh.load()
        assert [m.content for m in fresh.messages] == ["first", "second"]
        assert fresh.meta.pending_tokens == expected_pending
        live = await fs.read_file(f"{session.uri}/messages.jsonl", ctx=session.ctx)
        assert fresh.meta.live_messages_bytes == len(live.encode("utf-8"))

    async def test_add_message_rebuilds_legacy_meta_then_appends(
        self, session: Session, client, monkeypatch
    ):
        await session.add_message_async("user", [TextPart("first")])
        fs = session._viking_fs
        meta_uri = f"{session.uri}/.meta.json"
        raw = json.loads(await fs.read_file(meta_uri, ctx=session.ctx))
        raw.pop("live_messages_bytes", None)
        await fs.write_file(meta_uri, json.dumps(raw), ctx=session.ctx)

        append_spy = AsyncMock(wraps=fs.append_file_bytes)
        monkeypatch.setattr(fs, "append_file_bytes", append_spy)
        other = client(session_id=session.session_id)
        await other.add_message_async("user", [TextPart("second")])

        assert append_spy.await_count == 1
        fresh = client(session_id=session.session_id)
        await fresh.load()
        assert [m.content for m in fresh.messages] == ["first", "second"]
        assert fresh.meta.live_messages_bytes is not None
        live = await fs.read_file(f"{session.uri}/messages.jsonl", ctx=session.ctx)
        assert fresh.meta.live_messages_bytes == len(live.encode("utf-8"))

    async def test_add_message_recovers_after_meta_write_failure(
        self, session: Session, client, monkeypatch
    ):
        await session.add_message_async("user", [TextPart("first")])
        original_save_meta = session._save_meta

        async def fail_once(*, lease_ref=None):
            raise RuntimeError("meta write failed")

        monkeypatch.setattr(session, "_save_meta", fail_once)
        with pytest.raises(RuntimeError, match="meta write failed"):
            await session.add_message_async("assistant", [TextPart("second")])

        monkeypatch.setattr(session, "_save_meta", original_save_meta)
        await session.add_message_async("user", [TextPart("third")])

        fresh = client(session_id=session.session_id)
        await fresh.load()
        assert [m.content for m in fresh.messages] == ["first", "second", "third"]
        assert fresh.meta.message_count == 3
        live = await session._viking_fs.read_file(
            f"{session.uri}/messages.jsonl", ctx=session.ctx
        )
        assert fresh.meta.live_messages_bytes == len(live.encode("utf-8"))

    async def test_add_message_keeps_full_rewrite_for_encrypted_session(
        self, session: Session, client, monkeypatch
    ):
        await session.add_message_async("user", [TextPart("first")])
        fs = session._viking_fs
        monkeypatch.setattr(fs, "_encryptor", object())
        append_spy = AsyncMock(wraps=fs.append_file_bytes)
        write_spy = AsyncMock(wraps=fs.write_file)
        monkeypatch.setattr(fs, "append_file_bytes", append_spy)
        monkeypatch.setattr(fs, "write_file", write_spy)

        await session.add_message_async("assistant", [TextPart("second")])

        assert append_spy.await_count == 0
        write_uris = [
            call.args[0] if call.args else call.kwargs["uri"]
            for call in write_spy.await_args_list
        ]
        assert sum(uri.endswith("/messages.jsonl") for uri in write_uris) == 1
        fresh = client(session_id=session.session_id)
        await fresh.load()
        assert [m.content for m in fresh.messages] == ["first", "second"]

    async def test_unloaded_session_fast_path_loads_history_for_context(self, session, client):
        await session.add_message_async("user", [TextPart("history")])
        unloaded = client(session_id=session.session_id)
        await unloaded.add_message_async("user", [TextPart("tail")])

        assert unloaded._loaded is False
        assert [m.content for m in unloaded.messages] == ["tail"]

        context = await unloaded.get_session_context()
        assert [message["parts"][0]["text"] for message in context["messages"]] == [
            "history",
            "tail",
        ]
        assert [m.content for m in unloaded.messages] == ["history", "tail"]

    async def test_empty_add_messages_loads_existing_history(self, session, client):
        await session.add_message_async("user", [TextPart("history")])
        unloaded = client(session_id=session.session_id)

        await unloaded.add_messages_async([])

        assert unloaded._loaded is True
        assert [m.content for m in unloaded.messages] == ["history"]
        expected_pending = sum(int(m.estimated_tokens or 0) for m in unloaded.messages)
        assert unloaded.meta.pending_tokens == expected_pending
