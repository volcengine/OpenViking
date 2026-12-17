# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""A reset preview starts at the logical beginning without mutating replay state."""

from contextlib import closing

from openviking.ingest import cli
from openviking.ingest.cursor_store import CursorStore
from openviking.ingest.orchestrator import IngestOrchestrator
from openviking.ingest.replay import ConversationReplayClient, SessionReplayer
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


def _write_log(root):
    root.mkdir(parents=True, exist_ok=True)
    (root / "one.jsonl").write_text(
        '{"role": "user", "content": "first"}\n{"role": "assistant", "content": "second"}\n'
    )


def _counts(sdk):
    return (len(sdk.created), len(sdk.batches), len(sdk.commits))


async def test_dry_run_reset_previews_full_replay_without_writing(tmp_path):
    root = tmp_path / "logs"
    _write_log(root)
    config = IngestHarnessConfig(enabled=True, paths=[str(root)])
    source = HermesSource(config, fallback_user="tester")
    sdk = _DeleteSDK()
    state = tmp_path / "state"

    with closing(CursorStore(state)) as store:
        replayer = SessionReplayer(ConversationReplayClient(sdk), store)
        orchestrator = IngestOrchestrator(IngestConfig(), replayer)
        first = await orchestrator.backfill_source("hermes", config, source)
        assert (first.sessions, first.messages, first.errors) == (1, 2, [])
        before = store.get("hermes", "one")
        after_import = _counts(sdk)
        assert before is not None

        incremental = await orchestrator.backfill_source("hermes", config, source, dry_run=True)
        assert (incremental.sessions, incremental.messages, incremental.committed) == (1, 0, 0)
        assert store.get("hermes", "one") == before
        assert _counts(sdk) == after_import

        preview = await orchestrator.backfill_source(
            "hermes", config, source, dry_run=True, reset=True
        )
        assert (preview.sessions, preview.messages, preview.committed) == (1, 2, 0)
        assert preview.errors == []
        assert store.get("hermes", "one") == before
        assert _counts(sdk) == after_import

        reset = await orchestrator.backfill_source("hermes", config, source, reset=True)
        assert (reset.sessions, reset.messages, reset.errors) == (1, 2, [])
        after = store.get("hermes", "one")

    assert after is not None
    assert after.ov_session_id == before.ov_session_id
    assert sdk.deleted == [before.ov_session_id]
    assert [sid for sid, _ in sdk.batches].count(before.ov_session_id) == 2


async def test_cli_dry_run_passes_reset_to_orchestrator(tmp_path, monkeypatch):
    calls = {}

    class _FakeOrchestrator:
        def __init__(self, config, replayer):
            pass

        async def backfill(self, **kwargs):
            calls.update(kwargs)
            return {}

    monkeypatch.setattr(cli, "_load_ingest_config", lambda: IngestConfig())
    monkeypatch.setattr(cli, "_make_store", lambda config: CursorStore(tmp_path / "state"))
    monkeypatch.setattr(cli, "IngestOrchestrator", _FakeOrchestrator)

    await cli._run_backfill(None, None, dry_run=True, reset=True)

    assert calls == {"only": None, "since": None, "dry_run": True, "reset": True}
