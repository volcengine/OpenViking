# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Source-session identities must not collapse into one replay target."""

from contextlib import closing

from openviking.ingest.cursor_store import CursorStore
from openviking.ingest.models import BYTE_OFFSET, Cursor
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


def _write_log(root, name, text):
    root.mkdir(parents=True, exist_ok=True)
    path = root / name
    path.write_text(f'{{"role": "user", "content": "{text}"}}\n')
    return path


def test_target_ids_keep_normal_ids_and_distinguish_lossy_ids(tmp_path):
    with closing(CursorStore(tmp_path / "state")) as store:
        replayer = SessionReplayer(None, store)  # type: ignore[arg-type]

        # Canonical IDs keep their historical import__{harness}__{id} form.
        assert replayer.ov_session_id("hermes", "sess-1") == "import__hermes__sess-1"
        assert replayer.ov_session_id("hermes", "a-b") == "import__hermes__a-b"

        # The legacy sanitizer mapped all of these to a-b.
        targets = {
            "a-b": replayer.ov_session_id("hermes", "a-b"),
            "a--b": replayer.ov_session_id("hermes", "a--b"),
            "a/b": replayer.ov_session_id("hermes", "a/b"),
            "a b": replayer.ov_session_id("hermes", "a b"),
            "a.": replayer.ov_session_id("hermes", "a."),
        }
        assert len(set(targets.values())) == len(targets)
        assert targets["a--b"] == replayer.ov_session_id("hermes", "a--b")
        assert targets["a--b"].startswith("import__hermes__-ext-")
        assert "/" not in targets["a/b"] and ".." not in targets["a/b"]

        long_id = "x" * 180 + "--" + "y" * 10
        long_target = replayer.ov_session_id("hermes", long_id)
        assert long_target.startswith("import__hermes__-ext-h.")
        assert len(long_target.encode("utf-8")) <= 255
        assert long_target != replayer.ov_session_id("hermes", long_id.replace("--", "-"))


async def test_distinct_source_sessions_replay_to_distinct_targets(tmp_path):
    logs = tmp_path / "logs"
    _write_log(logs, "a--b.jsonl", "from double dash")
    _write_log(logs, "a-b.jsonl", "from single dash")
    config = IngestHarnessConfig(enabled=True, paths=[str(logs)])
    source = HermesSource(config, fallback_user="tester")
    sdk = _FakeSDK()
    state = tmp_path / "state"

    with closing(CursorStore(state)) as store:
        replayer = SessionReplayer(ConversationReplayClient(sdk), store)
        stats = await IngestOrchestrator(IngestConfig(), replayer).backfill_source(
            "hermes", config, source
        )

    assert stats.messages == 2
    assert stats.errors == []
    by_session = {
        sid: [message["content"] for message in messages] for sid, messages in sdk.batches
    }
    assert len(by_session) == 2
    assert by_session["import__hermes__a-b"] == ["from single dash"]
    encoded = [contents for sid, contents in by_session.items() if sid != "import__hermes__a-b"]
    assert encoded == [["from double dash"]]


async def test_legacy_cursor_keeps_its_stored_target(tmp_path):
    logs = tmp_path / "logs"
    _write_log(logs, "a--b.jsonl", "legacy history")
    config = IngestHarnessConfig(enabled=True, paths=[str(logs)])
    source = HermesSource(config, fallback_user="tester")
    sdk = _FakeSDK()
    state = tmp_path / "state"
    legacy_target = "import__hermes__a-b"

    with closing(CursorStore(state)) as store:
        store.ensure_row(
            "hermes",
            "a--b",
            legacy_target,
            Cursor.zero(BYTE_OFFSET),
            locator=str(logs / "a--b.jsonl"),
        )
        replayer = SessionReplayer(ConversationReplayClient(sdk), store)
        assert replayer.ov_session_id("hermes", "a--b") == legacy_target
        stats = await IngestOrchestrator(IngestConfig(), replayer).backfill_source(
            "hermes", config, source
        )
        record = store.get("hermes", "a--b")

    assert stats.messages == 1
    assert [sid for sid, _ in sdk.batches] == [legacy_target]
    assert record is not None and record.ov_session_id == legacy_target


async def test_new_canonical_id_does_not_join_a_legacy_lossy_target(tmp_path):
    logs = tmp_path / "logs"
    _write_log(logs, "a-b.jsonl", "new canonical session")
    config = IngestHarnessConfig(enabled=True, paths=[str(logs)])
    source = HermesSource(config, fallback_user="tester")
    sdk = _FakeSDK()
    state = tmp_path / "state"
    legacy_target = "import__hermes__a-b"

    with closing(CursorStore(state)) as store:
        # a--b was already being replayed under the old lossy target. A newly
        # discovered canonical a-b session must not silently join it.
        store.ensure_row(
            "hermes",
            "a--b",
            legacy_target,
            Cursor.zero(BYTE_OFFSET),
        )
        replayer = SessionReplayer(ConversationReplayClient(sdk), store)
        target = replayer.ov_session_id("hermes", "a-b")
        assert target != legacy_target
        assert target.startswith("import__hermes__-ext-")
        stats = await IngestOrchestrator(IngestConfig(), replayer).backfill_source(
            "hermes", config, source
        )

    assert stats.messages == 1
    assert [sid for sid, _ in sdk.batches] == [target]


async def test_reset_deletes_and_replays_the_same_collision_safe_target(tmp_path):
    logs = tmp_path / "logs"
    _write_log(logs, "a--b.jsonl", "reset history")
    config = IngestHarnessConfig(enabled=True, paths=[str(logs)])
    source = HermesSource(config, fallback_user="tester")
    sdk = _DeleteSDK(existing={"import__hermes__a-b"})
    state = tmp_path / "state"
    legacy_target = "import__hermes__a-b"

    with closing(CursorStore(state)) as store:
        store.ensure_row(
            "hermes",
            "a--b",
            legacy_target,
            Cursor.zero(BYTE_OFFSET),
            locator=str(logs / "a--b.jsonl"),
        )
        replayer = SessionReplayer(ConversationReplayClient(sdk), store)
        stats = await IngestOrchestrator(IngestConfig(), replayer).backfill_source(
            "hermes", config, source, reset=True
        )
        record = store.get("hermes", "a--b")

    assert stats.messages == 1
    assert stats.errors == []
    assert record is not None
    assert record.ov_session_id.startswith("import__hermes__-ext-")
    assert sdk.deleted == [record.ov_session_id]
    assert [sid for sid, _ in sdk.batches] == [record.ov_session_id]
    assert legacy_target in sdk.existing
