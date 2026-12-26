# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Claude Code backfill honors --since from the first usable log timestamp."""

import json
from contextlib import closing

from openviking.ingest.cursor_store import CursorStore
from openviking.ingest.orchestrator import IngestOrchestrator
from openviking.ingest.replay import ConversationReplayClient, SessionReplayer
from openviking.ingest.sources.claude_code import ClaudeCodeSource
from openviking_cli.utils.config.ingest_config import IngestConfig, IngestHarnessConfig
from tests.ingest.test_replay import _FakeSDK


def _write_session(root, name, timestamp=None):
    path = root / "slug" / f"{name}.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    records = [
        {"type": "queue-operation"},
        {
            "type": "user",
            "message": {"role": "user", "content": f"message from {name}"},
        },
    ]
    if timestamp is not None:
        records[1]["timestamp"] = timestamp
    path.write_text("\n".join(json.dumps(record) for record in records) + "\n")


async def test_claude_backfill_since_filters_sessions_in_dry_run_and_backfill(tmp_path):
    root = tmp_path / "projects"
    _write_session(root, "old", "2026-05-31T23:59:59Z")
    _write_session(root, "cutoff", "2026-06-01T00:00:00Z")
    _write_session(root, "missing")
    _write_session(root, "future", "2026-06-02T00:00:00Z")

    config = IngestHarnessConfig(enabled=True, paths=[str(root)])
    source = ClaudeCodeSource(config, fallback_user="tester")
    sdk = _FakeSDK()
    state = tmp_path / "state"

    with closing(CursorStore(state)) as store:
        dry_replayer = SessionReplayer(None, store)  # type: ignore[arg-type]
        dry = await IngestOrchestrator(IngestConfig(), dry_replayer).backfill_source(
            "claude_code", config, source, since="2026-06-01", dry_run=True
        )
        assert (dry.sessions, dry.messages, dry.skipped, dry.errors) == (3, 3, 1, [])

        replayer = SessionReplayer(ConversationReplayClient(sdk), store)
        real = await IngestOrchestrator(IngestConfig(), replayer).backfill_source(
            "claude_code", config, source, since="2026-06-01"
        )

    assert (real.sessions, real.messages, real.skipped, real.errors) == (3, 3, 1, [])
    targets = {session_id for session_id, _ in sdk.batches}
    assert targets == {
        "import__claude_code__cutoff",
        "import__claude_code__missing",
        "import__claude_code__future",
    }
    assert "import__claude_code__old" not in targets
