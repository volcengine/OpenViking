# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import hashlib
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import pytest

from openviking.message import Message, TextPart
from openviking.service.task.tracker import TaskStatus
from openviking.session.archive_store import ArchiveState, ArchiveStore
from openviking.session.session import Session
from openviking.storage.queuefs.session_commit_msg import SessionCommitMsg
from openviking_cli.exceptions import FailedPreconditionError, NotFoundError

SESSION_URI = "viking://user/alice/sessions/session"
ARCHIVE_URI = f"{SESSION_URI}/history/archive_001"


class _RecoveryFS:
    def __init__(self):
        self.files = {}
        self._async_agfs = SimpleNamespace(
            pathlock_acquire_tree=AsyncMock(return_value={"lease_ref": "lease"}),
            pathlock_acquire_exact=AsyncMock(return_value={"lease_ref": "lease"}),
            pathlock_release=AsyncMock(),
        )

    def _uri_to_path(self, uri, **kwargs):
        return uri

    async def read_file(self, uri, **kwargs):
        if uri not in self.files:
            raise NotFoundError(uri, "file")
        return self.files[uri]

    async def write_file(self, uri, content, **kwargs):
        self.files[uri] = content

    async def exists(self, uri, **kwargs):
        return uri in self.files

    async def rm(self, uri, **kwargs):
        if uri not in self.files:
            raise NotFoundError(uri, "file")
        del self.files[uri]


def _commit_message(task_id="task-1"):
    return SessionCommitMsg(
        task_id=task_id,
        session_id="session",
        session_uri=SESSION_URI,
        archive_uri=ARCHIVE_URI,
        user={"account_id": "default", "user_id": "alice"},
    )


class _Env:
    def __init__(self):
        self.fs = _RecoveryFS()
        message = Message(id="message-1", role="user", parts=[TextPart(text="preserve me")])
        raw = json.dumps(message.to_dict(), ensure_ascii=False) + "\n"
        self.messages_sha256 = hashlib.sha256(raw.encode()).hexdigest()
        self.phase1_meta = {
            "phase1": {"status": "ready", "queue_message": _commit_message().to_dict()}
        }
        self.fs.files[f"{ARCHIVE_URI}/messages.jsonl"] = raw
        self.fs.files[f"{ARCHIVE_URI}/.meta.json"] = json.dumps(self.phase1_meta)

        session = object.__new__(Session)
        session._viking_fs = self.fs
        session._privacy_sanitizer = None
        session._archive_meta_merge_lock = asyncio.Lock()
        session._session_uri = SESSION_URI
        session.session_id = "session"
        session._archives = ArchiveStore(
            self.fs, SimpleNamespace(account_id="default"), SESSION_URI
        )
        session.ctx = SimpleNamespace(
            account_id="default",
            user=SimpleNamespace(
                user_id="alice", to_dict=lambda: {"account_id": "default", "user_id": "alice"}
            ),
        )
        self.session = session
        self.tracker = SimpleNamespace(
            list_tasks=AsyncMock(return_value=[]),
            get=AsyncMock(return_value=None),
            has_work=AsyncMock(return_value=False),
            fail=AsyncMock(),
            create=AsyncMock(return_value=SimpleNamespace(status=TaskStatus.PENDING)),
            complete=AsyncMock(),
        )
        self.queue = SimpleNamespace(snapshot=AsyncMock(return_value=[]))
        self.queue_manager = SimpleNamespace(
            mount_point="/queue", get_queue=Mock(return_value=self.queue), enqueue=AsyncMock()
        )

    @staticmethod
    def state(state="pending", failed=None):
        return ArchiveState(
            archive_id="archive_001",
            archive_uri=ARCHIVE_URI,
            index=1,
            state=state,
            failed=failed or {},
        )

    async def retry(self, state, **kwargs):
        self.session._archives.scan_states = AsyncMock(return_value=[state])
        kwargs.setdefault("expected_messages_sha256", self.messages_sha256)
        with (
            patch("openviking.service.task.tracker.get_task_tracker", return_value=self.tracker),
            patch("openviking.storage.queuefs.get_queue_manager", return_value=self.queue_manager),
        ):
            return await self.session.retry_archive("archive_001", **kwargs)

    def recovery_message(self, task_id="recovery-task"):
        msg = _commit_message(task_id)
        msg.recovery = {
            "version": 1,
            "kind": "failed",
            "task_id": task_id,
            "previous_task_id": "task-1",
            "messages_sha256": self.messages_sha256,
        }
        return msg

    def assert_nothing_enqueued(self):
        self.tracker.create.assert_not_awaited()
        self.queue_manager.enqueue.assert_not_awaited()


@pytest.fixture
def env():
    return _Env()


def test_recovery_field_is_backward_compatible():
    legacy = _commit_message().to_dict()
    legacy.pop("recovery")
    assert SessionCommitMsg.from_dict(legacy).recovery == {}
    recovery = {"kind": "failed", "messages_sha256": "0" * 64}
    restored = SessionCommitMsg.from_dict({**legacy, "recovery": recovery})
    assert restored.to_dict()["recovery"] == recovery


async def test_ownerless_ready_requires_explicit_opt_in(env):
    before = dict(env.fs.files)
    with pytest.raises(FailedPreconditionError, match="allow_ownerless_ready"):
        await env.retry(env.state())
    assert env.fs.files == before
    env.assert_nothing_enqueued()


async def test_hash_mismatch_has_no_side_effects(env):
    before = dict(env.fs.files)
    with pytest.raises(FailedPreconditionError, match="messages changed"):
        await env.retry(env.state(), expected_messages_sha256="0" * 64, allow_ownerless_ready=True)
    assert env.fs.files == before
    env.assert_nothing_enqueued()


async def test_bytes_must_match_archive_time_hash(env):
    # A caller hashing tampered bytes still cannot pass the archive-time hash check.
    env.phase1_meta["phase1"]["messages_sha256"] = "f" * 64
    env.fs.files[f"{ARCHIVE_URI}/.meta.json"] = json.dumps(env.phase1_meta)
    assert await env.session._archives.messages_sha256(ARCHIVE_URI) == "f" * 64
    with pytest.raises(FailedPreconditionError, match="recorded at archive time"):
        await env.retry(env.state(), allow_ownerless_ready=True)
    env.assert_nothing_enqueued()


async def test_completed_archive_cannot_be_retried(env):
    env.fs.files[f"{ARCHIVE_URI}/.done"] = "{}"
    with pytest.raises(FailedPreconditionError, match="Completed archives"):
        await env.retry(env.state(), allow_ownerless_ready=True)
    env.assert_nothing_enqueued()


@pytest.mark.parametrize(
    "payload, reason",
    [
        ({"archive_uri": ARCHIVE_URI, "task_id": "archive-owner"}, "archive_owned"),
        (
            {"session_uri": SESSION_URI, "archive_uri": ARCHIVE_URI + "-other", "task_id": "x"},
            "session_busy",
        ),
    ],
)
async def test_queued_owner_skips_recovery(env, payload, reason):
    env.queue.snapshot.return_value = [{"data": json.dumps(payload)}]
    result = await env.retry(env.state(), allow_ownerless_ready=True)
    assert (result["status"], result["reason"]) == ("skipped", reason)
    env.assert_nothing_enqueued()


async def test_active_worker_skips_recovery(env):
    env.tracker.list_tasks.return_value = [SimpleNamespace(task_id="live")]
    env.tracker.has_work.return_value = True
    result = await env.retry(env.state(), allow_ownerless_ready=True)
    assert (result["reason"], result["task_id"]) == ("session_busy", "live")
    env.assert_nothing_enqueued()


async def test_cancelled_failure_requires_explicit_opt_in(env):
    failure = {"stage": "cancelled", "error": "session commit cancelled"}
    failed_raw = json.dumps(failure)
    env.fs.files[f"{ARCHIVE_URI}/.failed.json"] = failed_raw

    with pytest.raises(FailedPreconditionError, match="explicit review"):
        await env.retry(env.state("failed", failure))
    env.assert_nothing_enqueued()

    with patch("openviking.session.session.uuid4", return_value="cancel-recovery"):
        result = await env.retry(env.state("failed", failure), allow_cancelled_failure=True)
    assert result["status"] == "accepted"
    assert env.fs.files[f"{ARCHIVE_URI}/.failure-before-cancel-recovery.json"] == failed_raw


async def test_memory_diff_without_progress_is_rejected(env):
    failure = {"stage": "memory", "error": "timeout"}
    env.fs.files[f"{ARCHIVE_URI}/.failed.json"] = json.dumps(failure)
    env.fs.files[f"{ARCHIVE_URI}/memory_diff.json"] = "{}"
    with pytest.raises(FailedPreconditionError, match="memory_diff.json"):
        await env.retry(env.state("failed", failure))
    env.assert_nothing_enqueued()


async def test_failed_archive_is_enqueued_with_bound_recovery(env):
    failure = {"stage": "working_memory", "error": "context limit"}
    failed_raw = json.dumps(failure)
    env.fs.files[f"{ARCHIVE_URI}/.failed.json"] = failed_raw
    env.fs.files[f"{ARCHIVE_URI}/memory_diff.json"] = "{}"
    env.fs.files[f"{ARCHIVE_URI}/.meta.json"] = json.dumps(
        {**env.phase1_meta, "completed_memory_steps": {"long_term": ["message-1"]}}
    )

    with patch("openviking.session.session.uuid4", return_value="recovery-task"):
        result = await env.retry(env.state("failed", failure))

    assert result["status"] == "accepted"
    assert result["recovery_kind"] == "failed"
    assert result["completed_memory_steps"] == {"long_term": ["message-1"]}
    saved = json.loads(env.fs.files[f"{ARCHIVE_URI}/.meta.json"])
    assert saved["recovery"]["task_id"] == "recovery-task"
    assert saved["recovery"]["failed_sha256"] == hashlib.sha256(failed_raw.encode()).hexdigest()
    assert env.fs.files[f"{ARCHIVE_URI}/.failure-before-recovery-task.json"] == failed_raw
    enqueued = env.queue_manager.enqueue.await_args.args[1]
    assert env.queue_manager.enqueue.await_args.kwargs == {
        "group_key": _commit_message().queue_group_key
    }
    assert enqueued["recovery"]["task_id"] == "recovery-task"
    assert enqueued["recovery"]["messages_sha256"] == env.messages_sha256


async def test_activation_removes_matching_failure_marker(env):
    msg = env.recovery_message()
    failed_raw = json.dumps({"stage": "working_memory", "error": "timeout"})
    env.fs.files[f"{ARCHIVE_URI}/.failed.json"] = failed_raw
    meta = {
        **env.phase1_meta,
        "recovery": {
            **msg.recovery,
            "failed_sha256": hashlib.sha256(failed_raw.encode()).hexdigest(),
        },
    }
    env.fs.files[f"{ARCHIVE_URI}/.meta.json"] = json.dumps(meta)
    await env.session._activate_archive_recovery(msg)
    assert f"{ARCHIVE_URI}/.failed.json" not in env.fs.files


async def test_consumer_consumes_ownership_mismatch_as_failure(env):
    msg = env.recovery_message()
    meta = {**env.phase1_meta, "recovery": {**msg.recovery, "task_id": "another-task"}}
    env.fs.files[f"{ARCHIVE_URI}/.meta.json"] = json.dumps(meta)
    with patch("openviking.service.task.tracker.get_task_tracker", return_value=env.tracker):
        assert await env.session.resume_queued_commit(msg) is True
    env.tracker.fail.assert_awaited_once()
    assert "does not own" in env.tracker.fail.await_args.args[1]


async def test_redelivery_requires_matching_failure_backup(env):
    msg = env.recovery_message()
    failed_raw = json.dumps({"stage": "working_memory", "error": "timeout"})
    meta = {
        **env.phase1_meta,
        "recovery": {
            **msg.recovery,
            "failed_sha256": hashlib.sha256(failed_raw.encode()).hexdigest(),
        },
    }
    env.fs.files[f"{ARCHIVE_URI}/.meta.json"] = json.dumps(meta)

    with pytest.raises(FailedPreconditionError, match="without a recovery backup"):
        await env.session._activate_archive_recovery(msg)

    backup = f"{ARCHIVE_URI}/.failure-before-{msg.task_id}.json"
    env.fs.files[backup] = failed_raw
    await env.session._activate_archive_recovery(msg)
    env.fs.files[backup] = failed_raw + "changed"
    with pytest.raises(FailedPreconditionError, match="backup changed"):
        await env.session._activate_archive_recovery(msg)


async def test_transient_storage_failure_is_not_acknowledged(env):
    msg = env.recovery_message()
    env.session._activate_archive_recovery = AsyncMock(side_effect=OSError("temporary"))
    with patch("openviking.service.task.tracker.get_task_tracker", return_value=env.tracker):
        with pytest.raises(OSError, match="temporary"):
            await env.session.resume_queued_commit(msg)
    env.tracker.fail.assert_not_awaited()


async def test_ready_marker_hashes_stored_bytes_after_privacy_rewrite(env):
    # write_file() may replace registered privacy values, so the stored bytes
    # (what retry hashes) differ from the string the commit built.
    built = env.fs.files[f"{ARCHIVE_URI}/messages.jsonl"]
    env.phase1_meta["phase1"].update(
        status="preparing", messages_sha256=hashlib.sha256(built.encode()).hexdigest()
    )
    env.fs.files[f"{ARCHIVE_URI}/.meta.json"] = json.dumps(env.phase1_meta)
    stored = env.fs.files[f"{ARCHIVE_URI}/messages.jsonl"].replace(
        "preserve me", "{{ov_privacy:ref}}"
    )
    env.fs.files[f"{ARCHIVE_URI}/messages.jsonl"] = stored
    env.messages_sha256 = hashlib.sha256(stored.encode()).hexdigest()
    await env.session._write_phase1_ready_marker(ARCHIVE_URI)

    published = await env.session._archives.messages_sha256(ARCHIVE_URI)
    assert published == env.messages_sha256
    result = await env.retry(
        env.state(), expected_messages_sha256=published, allow_ownerless_ready=True
    )
    assert result["status"] == "accepted"


def _recovered_meta(env, task_id="recovery-task"):
    meta = {**env.phase1_meta, "recovery": {"task_id": task_id, "previous_task_id": "task-1"}}
    env.fs.files[f"{ARCHIVE_URI}/.meta.json"] = json.dumps(meta)


async def test_successor_waits_for_live_recovery_owner(env):
    _recovered_meta(env)
    env.fs.files[ARCHIVE_URI] = ""
    env.tracker.has_work.side_effect = lambda task_id: task_id == "recovery-task"
    with patch("openviking.service.task.tracker.get_task_tracker", return_value=env.tracker):
        assert await env.session._can_run_archive(2) is False
    assert f"{ARCHIVE_URI}/.failed.json" not in env.fs.files
    env.tracker.fail.assert_not_awaited()


@pytest.fixture
def predecessor(env, monkeypatch):
    env.fs.files[ARCHIVE_URI] = ""
    del env.fs.files[f"{ARCHIVE_URI}/.meta.json"]
    env.queue_config = SimpleNamespace(mode="shared", backend="sqlite")
    config = Mock()
    config.storage.agfs.queuefs = env.queue_config
    monkeypatch.setattr("openviking.session.session.get_openviking_config", lambda: config)
    monkeypatch.setattr("openviking.service.task.tracker.get_task_tracker", lambda: env.tracker)
    monkeypatch.setattr("openviking.storage.queuefs.get_queue_manager", lambda: env.queue_manager)
    return env


@pytest.mark.parametrize("phase1", [None, {"status": "ready", "queue_message": {}}])
async def test_successor_skips_only_confirmed_ownerless_predecessor(predecessor, phase1):
    env = predecessor
    if phase1:
        env.fs.files[f"{ARCHIVE_URI}/.meta.json"] = json.dumps({"phase1": phase1})
    other = _commit_message().to_dict()
    other["user"]["account_id"] = "other"
    env.queue.snapshot.return_value = [{"data": json.dumps(other)}]
    assert await env.session._can_run_archive(2)
    assert json.loads(env.fs.files[f"{ARCHIVE_URI}/.failed.json"])["stage"] == "queue_missing"
    env.queue.snapshot.assert_awaited_once_with(strict=True)
    env.tracker.fail.assert_not_awaited()


@pytest.mark.parametrize(
    "entry",
    [
        {"data": json.dumps(_commit_message().to_dict())},
        {"data": {"archive_uri": ARCHIVE_URI}},
        {"data": "broken"},
        {"data": {}},
    ],
)
async def test_successor_defers_on_live_or_unreadable_queue_entry(predecessor, entry):
    env = predecessor
    env.queue.snapshot.return_value = [entry]
    assert not await env.session._can_run_archive(2)
    assert f"{ARCHIVE_URI}/.failed.json" not in env.fs.files
    env.fs._async_agfs.pathlock_release.assert_awaited_once()


@pytest.mark.parametrize(
    "failure", ["timeout", "missing", "worker", "memory", "invalid_meta", "meta_io"]
)
async def test_uncertain_ownership_defers_without_failing_either_archive(predecessor, failure):
    env = predecessor
    if failure == "timeout":
        env.queue.snapshot.side_effect = TimeoutError()
    elif failure == "missing":
        env.queue_manager.get_queue.return_value = None
    elif failure == "worker":
        env.queue_manager.mount_point = "/queue/worker-1"
    elif failure == "memory":
        env.queue_config.backend = "memory"
    elif failure == "invalid_meta":
        env.fs.read_file = AsyncMock(side_effect=["{}", "{"])
    else:
        env.fs.read_file = AsyncMock(side_effect=["{}", OSError("offline")])
    assert not await env.session._can_run_archive(2)
    assert f"{ARCHIVE_URI}/.failed.json" not in env.fs.files
    env.tracker.fail.assert_not_awaited()
    env.fs._async_agfs.pathlock_release.assert_awaited_once()


@pytest.mark.parametrize(
    "meta",
    [
        {"phase1": {"status": "ready", "queue_message": []}},
        {"recovery": "invalid"},
        {"recovery": {"task_id": 42}},
    ],
)
async def test_invalid_owner_is_not_treated_as_missing(predecessor, meta):
    env = predecessor
    env.fs.files[f"{ARCHIVE_URI}/.meta.json"] = json.dumps(meta)
    assert not await env.session._can_run_archive(2)
    env.queue.snapshot.assert_not_awaited()
    assert f"{ARCHIVE_URI}/.failed.json" not in env.fs.files


async def test_failed_marker_write_defers_and_releases_lease_for_retry(predecessor):
    env = predecessor
    with patch.object(env.fs, "write_file", side_effect=TimeoutError()):
        assert not await env.session._can_run_archive(2)
    env.fs._async_agfs.pathlock_release.assert_awaited_once()
    env.tracker.fail.assert_not_awaited()
    assert f"{ARCHIVE_URI}/.failed.json" not in env.fs.files
    assert await env.session._can_run_archive(2)
    assert json.loads(env.fs.files[f"{ARCHIVE_URI}/.failed.json"])["stage"] == "queue_missing"


async def test_successor_defers_when_owner_lookup_fails(predecessor):
    env = predecessor
    _recovered_meta(env)
    env.tracker.has_work.side_effect = TimeoutError()
    assert not await env.session._can_run_archive(2)
    env.queue.snapshot.assert_not_awaited()
    env.tracker.fail.assert_not_awaited()
    assert f"{ARCHIVE_URI}/.failed.json" not in env.fs.files


async def test_completion_during_snapshot_is_not_overwritten(predecessor):
    env = predecessor

    async def snapshot(*, strict):
        env.fs.files[f"{ARCHIVE_URI}/.done"] = "{}"
        return []

    env.queue.snapshot.side_effect = snapshot
    assert await env.session._can_run_archive(2)
    assert f"{ARCHIVE_URI}/.failed.json" not in env.fs.files


@pytest.mark.parametrize("change", ["recovery", "preparing", "done", "failed"])
async def test_predecessor_is_rechecked_under_publication_lease(predecessor, change):
    env = predecessor
    env.fs.files[f"{ARCHIVE_URI}/.meta.json"] = json.dumps(env.phase1_meta)
    env.tracker.has_work.side_effect = lambda task_id: task_id == "new-owner"

    async def acquire(*args, **kwargs):
        if change == "recovery":
            _recovered_meta(env, "new-owner")
        elif change == "preparing":
            env.fs.files[f"{ARCHIVE_URI}/.meta.json"] = json.dumps(
                {"phase1": {"status": "preparing"}}
            )
        elif change == "done":
            env.fs.files[f"{ARCHIVE_URI}/.done"] = "{}"
        else:
            env.fs.files[f"{ARCHIVE_URI}/.failed.json"] = '{"stage":"cancelled"}'
        return {"lease_ref": "lease"}

    env.fs._async_agfs.pathlock_acquire_exact.side_effect = acquire
    assert await env.session._can_run_archive(2) == (change in {"done", "failed"})
    assert env.fs.files.get(f"{ARCHIVE_URI}/.failed.json") == (
        '{"stage":"cancelled"}' if change == "failed" else None
    )
    env.queue.snapshot.assert_not_awaited()
    env.tracker.fail.assert_not_awaited()
    env.fs._async_agfs.pathlock_release.assert_awaited_once()


async def test_ownerless_ready_retry_runs_past_orphaned_legacy_predecessor(predecessor):
    env = predecessor
    archive2_uri = f"{SESSION_URI}/history/archive_002"
    env.fs.files[f"{archive2_uri}/messages.jsonl"] = env.fs.files[f"{ARCHIVE_URI}/messages.jsonl"]
    msg = _commit_message("task-2")
    msg.archive_uri = archive2_uri
    env.fs.files[f"{archive2_uri}/.meta.json"] = json.dumps(
        {"phase1": {"status": "ready", "queue_message": msg.to_dict()}}
    )
    state = ArchiveState(
        archive_id="archive_002", archive_uri=archive2_uri, index=2, state="pending", failed={}
    )
    env.session._archives.scan_states = AsyncMock(return_value=[state])
    env.session._run_memory_extraction = AsyncMock()
    result = await env.session.retry_archive(
        "archive_002",
        expected_messages_sha256=env.messages_sha256,
        allow_ownerless_ready=True,
    )
    assert result["status"] == "accepted"
    enqueued = env.queue_manager.enqueue.await_args.args[1]
    env.queue.snapshot.return_value = [{"data": json.dumps(enqueued)}]
    assert await env.session.resume_queued_commit(SessionCommitMsg.from_dict(enqueued))
    assert json.loads(env.fs.files[f"{ARCHIVE_URI}/.failed.json"])["stage"] == "queue_missing"
    env.session._run_memory_extraction.assert_awaited_once()


async def test_second_recovery_supersedes_previous_recovery_task(env):
    _recovered_meta(env, "recovery-1")
    env.tracker.get.side_effect = lambda task_id, **kw: SimpleNamespace(
        task_id=task_id, status=TaskStatus.PENDING
    )
    with patch("openviking.session.session.uuid4", return_value="recovery-2"):
        result = await env.retry(env.state(), allow_ownerless_ready=True)
    assert result["previous_task_id"] == "recovery-1"
    assert env.tracker.fail.await_args.args[0] == "recovery-1"
    env.tracker.get.assert_awaited_once()
    assert env.tracker.get.await_args.args[0] == "recovery-1"


@pytest.mark.asyncio
async def test_list_refs_pages_past_the_listing_limit():
    names = [{"name": f"archive_{i:04d}"} for i in range(1, 2501)] + [{"name": ".abstract.md"}]

    async def ls(uri, *, node_limit, offset, ctx):
        return names[offset : offset + node_limit]

    store = ArchiveStore(SimpleNamespace(ls=ls), None, SESSION_URI)
    refs = await store.list_refs()
    assert [ref["index"] for ref in refs] == list(range(2500, 0, -1))
