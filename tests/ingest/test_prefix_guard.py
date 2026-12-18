# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Changing session_id_prefix must not reuse a cursor for a different target."""

from contextlib import closing

import pytest

from openviking.ingest.cursor_store import CursorStore
from openviking.ingest.orchestrator import IngestOrchestrator
from openviking.ingest.replay import (
    ConversationReplayClient,
    SessionIdMismatchError,
    SessionReplayer,
)
from openviking.ingest.sources.hermes import HermesSource
from openviking_cli.utils.config.ingest_config import IngestConfig, IngestHarnessConfig
from tests.ingest.test_replay import _FakeSDK


class _DeleteSDK(_FakeSDK):
    def __init__(self, existing=()):
        super().__init__(existing)
        self.deleted = []

    async def delete_session(self, session_id):
        self.deleted.append(session_id)
        self.existing.discard(session_id)


def _source(tmp_path):
    log = tmp_path / "one.jsonl"
    log.write_text('{"role": "user", "content": "first"}\n')
    config = IngestHarnessConfig(enabled=True, paths=[str(tmp_path)])
    return log, config, HermesSource(config, fallback_user="tester")


async def test_prefix_change_is_reported_instead_of_skipping_history(tmp_path):
    log, config, source = _source(tmp_path)
    sdk = _DeleteSDK()
    state = tmp_path / "state"

    with closing(CursorStore(state)) as store:
        old = SessionReplayer(ConversationReplayClient(sdk), store, session_id_prefix="old")
        first = await IngestOrchestrator(IngestConfig(), old).backfill_source(
            "hermes", config, source
        )
        assert (first.messages, first.errors) == (1, [])
        before = store.get("hermes", "one")
        assert before is not None and before.ov_session_id == "old__hermes__one"

        log.write_text(log.read_text() + '{"role": "user", "content": "second"}\n')
        new = SessionReplayer(ConversationReplayClient(sdk), store, session_id_prefix="new")
        second = await IngestOrchestrator(IngestConfig(), new).backfill_source(
            "hermes", config, source
        )
        after = store.get("hermes", "one")

    assert second.messages == 0
    assert len(second.errors) == 1
    error = second.errors[0]
    assert "old__hermes__one" in error
    assert "new__hermes__one" in error
    assert "state_dir" in error
    assert "--reset" in error
    assert "--harness hermes" in error
    assert [sid for sid, _ in sdk.batches] == ["old__hermes__one"]
    assert [sid for sid, _ in sdk.created] == ["old__hermes__one"]
    assert after == before


async def test_reconcile_rejects_prefix_mismatch_for_watch_mode(tmp_path):
    log, config, source = _source(tmp_path)
    sdk = _DeleteSDK()
    state = tmp_path / "state"

    with closing(CursorStore(state)) as store:
        old = SessionReplayer(ConversationReplayClient(sdk), store, session_id_prefix="old")
        await IngestOrchestrator(IngestConfig(), old).backfill_source("hermes", config, source)
        new = SessionReplayer(ConversationReplayClient(sdk), store, session_id_prefix="new")
        ref = next(iter(source.discover_sessions()))
        with pytest.raises(SessionIdMismatchError, match="state_dir"):
            await new.reconcile("hermes", ref)


async def test_dry_run_reports_prefix_mismatch_without_writing(tmp_path):
    log, config, source = _source(tmp_path)
    sdk = _DeleteSDK()
    state = tmp_path / "state"

    with closing(CursorStore(state)) as store:
        old = SessionReplayer(ConversationReplayClient(sdk), store, session_id_prefix="old")
        await IngestOrchestrator(IngestConfig(), old).backfill_source("hermes", config, source)
        before = store.get("hermes", "one")
        log.write_text(log.read_text() + '{"role": "user", "content": "second"}\n')
        new = SessionReplayer(None, store, session_id_prefix="new")  # type: ignore[arg-type]
        stats = await IngestOrchestrator(IngestConfig(), new).backfill_source(
            "hermes", config, source, dry_run=True
        )
        after = store.get("hermes", "one")

    assert stats.messages == 0
    assert len(stats.errors) == 1
    assert "old__hermes__one" in stats.errors[0]
    assert "new__hermes__one" in stats.errors[0]
    assert after == before


async def test_reset_replays_full_history_into_new_prefix_target(tmp_path):
    log, config, source = _source(tmp_path)
    sdk = _DeleteSDK()
    state = tmp_path / "state"

    with closing(CursorStore(state)) as store:
        old = SessionReplayer(ConversationReplayClient(sdk), store, session_id_prefix="old")
        await IngestOrchestrator(IngestConfig(), old).backfill_source("hermes", config, source)
        log.write_text(log.read_text() + '{"role": "user", "content": "second"}\n')
        new = SessionReplayer(ConversationReplayClient(sdk), store, session_id_prefix="new")

        guard = await IngestOrchestrator(IngestConfig(), new).backfill_source(
            "hermes", config, source
        )
        assert guard.errors

        reset = await IngestOrchestrator(IngestConfig(), new).backfill_source(
            "hermes", config, source, reset=True
        )
        record = store.get("hermes", "one")

    assert reset.messages == 2
    assert reset.errors == []
    assert record is not None
    assert record.ov_session_id == "new__hermes__one"
    assert record.cursor.offset == log.stat().st_size
    assert sdk.deleted == ["new__hermes__one"]
    assert [sid for sid, _ in sdk.batches] == ["old__hermes__one", "new__hermes__one"]
    assert [message["content"] for message in sdk.batches[1][1]] == ["first", "second"]
    assert "old__hermes__one" in sdk.existing
