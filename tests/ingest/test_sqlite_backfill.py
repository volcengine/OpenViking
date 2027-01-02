# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""SQLite pages that normalize to no messages must not end an ingest pass early."""

import json
import sqlite3
from contextlib import closing

from openviking.ingest.cursor_store import CursorStore
from openviking.ingest.orchestrator import IngestOrchestrator
from openviking.ingest.poller import IngestPoller
from openviking.ingest.replay import ConversationReplayClient, SessionReplayer
from openviking.ingest.sources.mimo import MiMoSource
from openviking_cli.utils.config.ingest_config import IngestConfig, IngestHarnessConfig
from tests.ingest.test_replay import _FakeSDK


def _make_mimo_db(path, *, synthetic_rows=100, pending_assistant=False):
    conn = sqlite3.connect(str(path))
    conn.executescript(
        """
        CREATE TABLE session (
            id TEXT, title TEXT, directory TEXT, version TEXT, time_created INT
        );
        CREATE TABLE message (
            id TEXT, session_id TEXT, agent_id TEXT, time_created INT, data TEXT
        );
        CREATE TABLE part (
            id TEXT, message_id TEXT, session_id TEXT, time_created INT, data TEXT
        );
        """
    )
    conn.execute(
        "INSERT INTO session VALUES (?,?,?,?,?)",
        ("ses_1", "demo", str(path.parent), "desktop-test", 1000),
    )
    for index in range(synthetic_rows):
        message_id = f"msg_{index:03d}"
        conn.execute(
            "INSERT INTO message VALUES (?,?,?,?,?)",
            (
                message_id,
                "ses_1",
                "main",
                1_000 + index,
                json.dumps({"role": "user"}),
            ),
        )
        conn.execute(
            "INSERT INTO part VALUES (?,?,?,?,?)",
            (
                f"part_{index:03d}",
                message_id,
                "ses_1",
                1,
                json.dumps({"type": "text", "text": "synthetic context", "synthetic": True}),
            ),
        )

    if pending_assistant:
        message_id = "msg_pending"
        conn.execute(
            "INSERT INTO message VALUES (?,?,?,?,?)",
            (
                message_id,
                "ses_1",
                "main",
                2_000,
                json.dumps({"role": "assistant", "modelID": "mimo-x", "providerID": "xiaomi"}),
            ),
        )
        conn.execute(
            "INSERT INTO part VALUES (?,?,?,?,?)",
            (
                "part_pending",
                message_id,
                "ses_1",
                1,
                json.dumps({"type": "text", "text": "pending answer"}),
            ),
        )
    else:
        message_id = "msg_valid"
        conn.execute(
            "INSERT INTO message VALUES (?,?,?,?,?)",
            (
                message_id,
                "ses_1",
                "main",
                2_000,
                json.dumps(
                    {
                        "role": "assistant",
                        "modelID": "mimo-x",
                        "providerID": "xiaomi",
                        "finish": "stop",
                    }
                ),
            ),
        )
        conn.execute(
            "INSERT INTO part VALUES (?,?,?,?,?)",
            (
                "part_valid",
                message_id,
                "ses_1",
                1,
                json.dumps({"type": "text", "text": "valid message"}),
            ),
        )
    conn.commit()
    conn.close()
    return IngestHarnessConfig(enabled=True, paths=[str(path)])


async def test_backfill_continues_past_filtered_mimo_page(tmp_path):
    db = tmp_path / "mimocode.db"
    cfg = _make_mimo_db(db)
    source = MiMoSource(cfg, fallback_user="tester")
    sdk = _FakeSDK()
    state = tmp_path / "state"

    with closing(CursorStore(state)) as store:
        replayer = SessionReplayer(ConversationReplayClient(sdk), store)
        stats = await IngestOrchestrator(IngestConfig(), replayer).backfill_source(
            "mimo", cfg, source
        )
        cursor = store.get_cursor("mimo", "ses_1", source.cursor_kind)

    assert stats.messages == 1
    assert stats.committed == 1
    assert stats.errors == []
    [(session_id, messages)] = sdk.batches
    assert session_id == "import__mimo__ses_1"
    assert [message["content"] for message in messages] == ["valid message"]
    assert cursor is not None
    assert cursor.value["id"] == "msg_valid"


async def test_dry_run_backfill_counts_messages_after_filtered_page(tmp_path):
    db = tmp_path / "mimocode.db"
    cfg = _make_mimo_db(db)
    source = MiMoSource(cfg, fallback_user="tester")
    sdk = _FakeSDK()
    state = tmp_path / "state"

    with closing(CursorStore(state)) as store:
        replayer = SessionReplayer(ConversationReplayClient(sdk), store)
        stats = await IngestOrchestrator(IngestConfig(), replayer).backfill_source(
            "mimo", cfg, source, dry_run=True
        )
        assert store.get_cursor("mimo", "ses_1", source.cursor_kind) is None

    assert stats.messages == 1
    assert sdk.batches == []


async def test_poller_continues_past_filtered_mimo_page(tmp_path):
    db = tmp_path / "mimocode.db"
    cfg = _make_mimo_db(db)
    source = MiMoSource(cfg, fallback_user="tester")
    sdk = _FakeSDK()
    state = tmp_path / "state"

    with closing(CursorStore(state)) as store:
        replayer = SessionReplayer(ConversationReplayClient(sdk), store)
        poller = IngestPoller([("mimo", cfg, source)], replayer)
        await poller._tick()
        cursor = store.get_cursor("mimo", "ses_1", source.cursor_kind)

    [(session_id, messages)] = sdk.batches
    assert session_id == "import__mimo__ses_1"
    assert [message["content"] for message in messages] == ["valid message"]
    assert cursor is not None and cursor.value["id"] == "msg_valid"


async def test_backfill_waits_for_incomplete_trailing_row(tmp_path):
    db = tmp_path / "mimocode.db"
    cfg = _make_mimo_db(db, pending_assistant=True)
    source = MiMoSource(cfg, fallback_user="tester")
    sdk = _FakeSDK()
    state = tmp_path / "state"

    with closing(CursorStore(state)) as store:
        replayer = SessionReplayer(ConversationReplayClient(sdk), store)
        orchestrator = IngestOrchestrator(IngestConfig(), replayer)
        first = await orchestrator.backfill_source("mimo", cfg, source)
        cursor = store.get_cursor("mimo", "ses_1", source.cursor_kind)
        assert first.messages == 0
        assert sdk.batches == []
        assert cursor is not None and cursor.value["id"] == "msg_099"

        conn = sqlite3.connect(str(db))
        conn.execute(
            "UPDATE message SET data = ? WHERE id = ?",
            (
                json.dumps(
                    {
                        "role": "assistant",
                        "modelID": "mimo-x",
                        "providerID": "xiaomi",
                        "finish": "stop",
                    }
                ),
                "msg_pending",
            ),
        )
        conn.commit()
        conn.close()

        second = await orchestrator.backfill_source("mimo", cfg, source)

    assert first.errors == []
    assert second.messages == 1
    assert [(session_id, len(messages)) for session_id, messages in sdk.batches] == [
        ("import__mimo__ses_1", 1)
    ]
    assert [message["content"] for message in sdk.batches[0][1]] == ["pending answer"]
