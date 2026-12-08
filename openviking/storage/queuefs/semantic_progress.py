# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Replay state for one Semantic delivery. The original plan remains immutable."""

from __future__ import annotations

import hashlib
import json
from contextlib import contextmanager
from contextvars import ContextVar

from openviking.service.task_domain import TaskPatch, TaskWorkRejected, WorkRecoveryMode, WorkState
from openviking.service.task_tracker import get_task_tracker
from openviking.service.task_work_index import (
    extract_task_metadata,
    get_task_context,
    record_enqueued_work,
)
from openviking.storage.abstract_overview import (
    AbstractOverviewFormatError,
    parse_abstract_overview,
    read_sidecar_if_exists,
    semantic_body_digest,
)
from openviking.storage.context_update_plan import SemanticAction
from openviking.storage.queuefs.model_requeue import model_delivery_id, retry_queue_io
from openviking.storage.viking_fs import LS_ALL_NODES
from openviking.utils.content_hash import content_md5
from openviking.utils.model_aimd import ModelAttempt, raise_semantic_model_errors
from openviking_cli.utils import get_logger

logger = get_logger(__name__)
# v1 included generated outputs in its input fingerprint.
_SNAPSHOT_VERSION = 2
_semantic_model = ContextVar("semantic_model", default=None)


def _encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _digest(value):
    def encode_binary(item):
        if isinstance(item, (bytes, bytearray, memoryview)):
            return {"binary_sha256": hashlib.sha256(item).hexdigest()}
        raise TypeError(f"Unsupported Semantic model input type: {type(item).__name__}")

    encoded = json.dumps(value, sort_keys=True, ensure_ascii=False, default=encode_binary)
    return hashlib.sha256(encoded.encode()).hexdigest()


class SemanticProgress:
    def __init__(self, root: str, plan_hash: str, snapshot: dict, *, message_id: str = ""):
        self.root = root.rstrip("/")
        self.plan_hash = plan_hash
        self._message_id = message_id
        self.has_checkpoint = snapshot.get("plan_hash") == plan_hash and snapshot.get(
            "version"
        ) in {1, _SNAPSHOT_VERSION}
        self.resumed = self.has_checkpoint and snapshot.get("version") == _SNAPSHOT_VERSION
        snapshot = snapshot if self.has_checkpoint else {}
        cached = snapshot if self.resumed else {}
        self.done = bool(snapshot.get("done"))
        self._embedding_failure = snapshot.get("embedding_failure")
        self.requeues = snapshot.get("requeue_count", 0)
        self.input_version = cached.get("input_version")
        self._completed = {item["path"]: dict(item) for item in cached.get("completed", [])}
        self._partial = {item["path"]: dict(item) for item in cached.get("partial", [])}
        self._parent_refreshes = set(cached.get("parent_refreshes", []))
        self._embedding_work = set(snapshot.get("pending_embedding_work_ids", []))

    def path(self, uri: str) -> str:
        if uri == self.root:
            return ""
        if not uri.startswith(self.root + "/"):
            raise ValueError("Semantic progress node is outside the plan root")
        return uri[len(self.root) + 1 :]

    def completion(self, uri: str):
        return self._completed.get(self.path(uri))

    def completed(self, uri: str) -> str | None:
        entry = self.completion(uri)
        return entry["abstract"] if entry is not None else None

    def completed_directories(self) -> dict[str, str]:
        return {
            path: entry["abstract"]
            for path, entry in self._completed.items()
            if entry.get("directory")
        }

    def complete(self, uri: str, abstract: str, *, directory=False, **fields):
        path = self.path(uri)
        self._completed[path] = {
            "path": path,
            "abstract": abstract,
            "directory": directory,
            **fields,
        }
        self._partial.pop(path, None)

    def clear_results(self) -> None:
        self._completed.clear()
        self._partial.clear()
        self._parent_refreshes.clear()
        self.input_version = None

    def _node(self, uri: str) -> dict:
        path = self.path(uri)
        return self._partial.setdefault(path, {"path": path, "calls": {}})

    def sidecars(self, uri: str):
        return self._partial.get(self.path(uri), {}).get("sidecars")

    def record_sidecars(self, uri: str, **state):
        self._node(uri)["sidecars"] = state

    def parent_refreshed(self, uri: str) -> bool:
        return self.path(uri) in self._parent_refreshes

    def record_parent_refresh(self, uri: str):
        self._parent_refreshes.add(self.path(uri))

    async def model_call(self, uri, method, inputs, invoke, *args, **kwargs):
        key = _digest([method, inputs])
        cache = self._node(uri)["calls"]
        if key not in cache:
            result = await invoke(*args, **kwargs)
            if isinstance(result, str):
                cache[key] = result
            return result
        return cache[key]

    def snapshot(self, requeues: int, *, done=False) -> dict:
        completed, partial = [], []
        if not done:
            covered = set()
            for path, entry in sorted(self._completed.items()):
                if _under_directory(path, covered):
                    continue
                completed.append(entry)
                if entry["directory"]:
                    covered.add(path)
            partial = [
                entry
                for path, entry in sorted(self._partial.items())
                if not _under_directory(path, covered)
            ]
        return {
            "version": _SNAPSHOT_VERSION,
            "plan_hash": self.plan_hash,
            "requeue_count": requeues,
            "done": done,
            "completed": completed,
            "partial": partial,
            "parent_refreshes": [] if done else sorted(self._parent_refreshes),
            "pending_embedding_work_ids": sorted(self._embedding_work),
            "input_version": None if done else self.input_version,
        }

    async def restore_embedding_work(self, tracker, context, queue):
        """Recover waiting dependencies using actual Work or a QueueFS delivery."""
        if self._embedding_failure:
            raise ValueError(f"Semantic replay depends on {self._embedding_failure} Embedding Work")
        owner = {"account_id": context.account_id, "user_id": context.user_id}
        states = await tracker.get_work_states(context.task_id, self._embedding_work, **owner)
        missing = self._embedding_work.difference(states)
        if missing:
            for message in await queue.snapshot():
                meta = extract_task_metadata(message)
                if (
                    meta
                    and meta.task_id == context.task_id
                    and meta.work_id in missing
                    and (meta.account_id, meta.user_id) == (context.account_id, context.user_id)
                ):
                    await tracker.reconcile_delivery(
                        meta.task_id, meta.work_id, queue.name, **owner
                    )
                    missing.discard(meta.work_id)
            states = await tracker.get_work_states(context.task_id, self._embedding_work, **owner)
            unavailable = self._embedding_work.difference(states)
            if unavailable:
                if tracker.work_recovery_mode is not WorkRecoveryMode.QUEUE_SNAPSHOT:
                    raise ValueError("Semantic replay cannot confirm prior Embedding Work")
                # File Work history disappears after ACK and restart. The old
                # checkpoint is advisory; retain the Store's recovered Work.
                self._embedding_work.difference_update(unavailable)
                logger.info(
                    "File Task Work history unavailable during Semantic replay count=%d",
                    len(unavailable),
                )
        for work_id, state in states.items():
            if state in {WorkState.FAILED, WorkState.CANCELLED}:
                raise ValueError(f"Semantic replay depends on {state.value} Embedding Work")
            if state is not WorkState.DONE:
                record_enqueued_work(queue.name, work_id)

    async def enqueue_embedding(self, queue, message) -> bool:
        from uuid import NAMESPACE_URL, uuid5

        data = message.context_data
        node = self._node(data["uri"])
        slot = f"{data.get('level')}:{message.action.value}"
        submitted = node.setdefault("submitted", [])
        if slot in submitted:
            return True
        context = get_task_context()
        serial_key = uuid5(
            NAMESPACE_URL,
            _encode(
                [context.task_id, self._message_id, self.plan_hash, data["uri"], data.get("level")]
            ),
        )
        payload = message.payload.to_dict()
        payload["context_data"] = {
            key: value for key, value in data.items() if key not in {"created_at", "updated_at"}
        }
        # A replay after a pre-checkpoint crash can generate different content.
        # Distinct content needs its own Work, in order behind the previous write.
        message.id = message._task_work_id = str(uuid5(serial_key, _digest([slot, payload])))
        message._model_retry_serial_key = str(serial_key)
        delivery_id = model_delivery_id(queue.name, message.id, 0)
        await retry_queue_io(lambda: queue.enqueue(message, delivery_id=delivery_id))
        submitted.append(slot)
        self._embedding_work.add(message._task_work_id)
        return True

    async def checkpoint_inputs(self, plan, fs, ctx):
        async def read_inputs():
            return await _directory_inputs(plan, fs, ctx)

        self.input_version = await retry_queue_io(read_inputs)

    async def save(self, msg, context, *, done=False):
        tracker = get_task_tracker()
        owner = {"account_id": context.account_id, "user_id": context.user_id}

        async def patch():
            states = await tracker.get_work_states(context.task_id, self._embedding_work, **owner)
            for work_id, state in states.items():
                if state in {WorkState.FAILED, WorkState.CANCELLED}:
                    raise TaskWorkRejected(f"Semantic depends on {state.value} Embedding Work")
                if state is WorkState.DONE:
                    self._embedding_work.discard(work_id)
            snapshot = self.snapshot(msg.failure_requeue_count, done=done)
            result = await tracker.patch_task(
                context.task_id,
                TaskPatch(auth={"semantic_progress": {msg.id: snapshot}}),
                **owner,
            )
            if not result.is_applied:
                raise TaskWorkRejected(result.message or result.code.value)
            return snapshot

        snapshot = await retry_queue_io(patch)
        # Release covered results only after the checkpoint write is confirmed.
        if done:
            self.clear_results()
        else:
            self._completed = {entry["path"]: entry for entry in snapshot["completed"]}
            self._partial = {entry["path"]: entry for entry in snapshot["partial"]}
        logger.info(
            "Semantic checkpoint saved completed=%d partial=%d bytes=%d done=%s",
            len(snapshot["completed"]),
            len(snapshot["partial"]),
            len(_encode(snapshot).encode()),
            done,
        )


def _ancestors(path: str):
    while path:
        path = path.rpartition("/")[0]
        yield path


def _under_directory(path: str, directories: set[str]) -> bool:
    return any(parent in directories for parent in _ancestors(path))


@contextmanager
def bind_semantic_model(attempt, progress, uri, *, file_content=None):
    token = _semantic_model.set((attempt, progress, uri, file_content) if attempt else None)
    errors_token = raise_semantic_model_errors.set(progress is not None)
    try:
        yield
    finally:
        raise_semantic_model_errors.reset(errors_token)
        _semantic_model.reset(token)


def semantic_vlm(vlm):
    state = _semantic_model.get()
    return SemanticVLM(vlm, *state) if state is not None else vlm


class SemanticVLM:
    """Bind offline admission and replay at the concrete Semantic call sites."""

    def __init__(self, vlm, attempt: ModelAttempt, progress, uri, file_content):
        self._vlm = vlm
        self._attempt = attempt
        self._progress = progress
        self._uri = uri
        self._file_content = file_content

    def __getattr__(self, name):
        return getattr(self._vlm, name)

    async def _call(self, method, args, kwargs, *, media=False):
        async def invoke():
            return await self._attempt.call(getattr(self._vlm, method), *args, **kwargs)

        if self._progress is None or (media and self._file_content is None):
            return await invoke()
        if media:
            inputs = {
                key: value
                for key, value in kwargs.items()
                if key not in {"media_path", "prepare_media"}
            }
            inputs["media_sha256"] = hashlib.sha256(self._file_content).hexdigest()
        else:
            inputs = [args, kwargs]
        settings = {
            name: getattr(self._vlm, name, None)
            for name in ("provider", "model", "temperature", "max_tokens")
        }
        return await self._progress.model_call(self._uri, method, [settings, inputs], invoke)

    async def get_completion_async(self, *args, **kwargs):
        return await self._call("get_completion_async", args, kwargs)

    async def get_vision_completion_async(self, *args, **kwargs):
        return await self._call("get_vision_completion_async", args, kwargs)

    async def get_media_completion_async(self, **kwargs):
        return await self._call("get_media_completion_async", (), kwargs, media=True)


async def load_semantic_progress(msg, context):
    tracker = get_task_tracker()

    async def load():
        auth = await tracker.get_task_auth(
            context.task_id, account_id=context.account_id, user_id=context.user_id
        )
        return (auth,)

    (auth,) = await retry_queue_io(load)
    snapshot = auth.get("semantic_progress", {}).get(msg.id, {})
    return SemanticProgress(
        msg.plan.root_uri, _digest(msg.plan.to_dict()), snapshot, message_id=msg.id
    )


def _entries(plan):
    for entry in plan.tree.entries:
        uri = f"{plan.root_uri}/{entry.relative_path}" if entry.relative_path else plan.root_uri
        yield entry, uri


async def _directory_inputs(plan, fs, ctx, *, completed=None):
    versions = []
    for entry, uri in _entries(plan):
        if entry.kind == "file":
            if not entry.md5:
                versions.append(
                    (entry.relative_path, content_md5(await fs.read_file_bytes(uri, ctx=ctx)))
                )
            continue
        listing = await fs.ls(uri, node_limit=LS_ALL_NODES, ctx=ctx)
        members = sorted(
            (item["name"], bool(item.get("isDir")))
            for item in listing
            if item.get("name") and not item["name"].startswith(".")
        )
        raw = await read_sidecar_if_exists(fs, f"{uri}/.abstract.md", ctx)
        try:
            abstract = parse_abstract_overview(raw) if raw is not None else None
        except AbstractOverviewFormatError:
            if completed and entry.relative_path in completed:
                raise ValueError("Semantic completed directory output changed before replay")
            # REUSE consumes its frozen vector abstract even when live OKF is
            # malformed. Preserve an opaque fingerprint until normal execution.
            versions.append((entry.relative_path, members, "opaque", _digest(raw)))
            continue
        if completed and entry.relative_path in completed:
            body = semantic_body_digest(abstract.body if abstract is not None else "")
            if body != semantic_body_digest(completed[entry.relative_path]):
                raise ValueError("Semantic completed directory output changed before replay")
        manual = abstract is not None and abstract.is_manual_abstract
        # Parents consume reused L0; aggregation preserves manual L0 but writes
        # its generated L0/L1. Ignore those outputs and rewritten OKF metadata.
        body = (
            semantic_body_digest(abstract.body)
            if abstract is not None and (manual or entry.semantic_action is SemanticAction.REUSE)
            else None
        )
        versions.append((entry.relative_path, members, manual, body))
    return _digest(versions)


async def verify_plan_inputs(plan, fs, ctx, version, *, completed=None):
    """Fence cached work when the original path lock cannot be adopted."""
    if version != await _directory_inputs(plan, fs, ctx, completed=completed):
        raise ValueError("Semantic plan directory inputs changed before replay")
    for entry, uri in _entries(plan):
        if entry.kind == "file" and entry.md5:
            if content_md5(await fs.read_file_bytes(uri, ctx=ctx)) != entry.md5:
                raise ValueError("Semantic plan file input changed before replay")
