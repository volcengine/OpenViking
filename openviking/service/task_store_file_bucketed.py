# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""An isolated file Task store with UTC expiry buckets and versioned publication."""

from __future__ import annotations

import asyncio
import json
import time
from collections import defaultdict
from collections.abc import AsyncIterator, Awaitable, Callable, Collection
from contextlib import suppress
from copy import deepcopy
from dataclasses import dataclass
from datetime import date, datetime, timezone
from functools import partial
from typing import Any
from uuid import UUID, uuid4

from openviking.pyagfs.async_client import fs_ctx_from_agfs_path
from openviking.pyagfs.exceptions import AGFSAlreadyExistsError, AGFSNotFoundError
from openviking.service.task_domain import (
    DeletedTask,
    DeleteExpiredResult,
    TaskRecord,
    TaskRetentionPolicy,
    TaskStatus,
    WorkRecord,
    append_task_events,
    finalize_task,
)
from openviking.service.task_pagination import matches
from openviking.service.task_store import (
    SYSTEM_TASK_ACCOUNT_ID,
    DeleteTasksResult,
    PersistentTaskStore,
    StoreOperationCode,
    StoreOperationResult,
    TaskAlreadyActive,
    TaskCreationResult,
    TaskStatsSnapshot,
    _can_withdraw_task,
    _task_from_payload,
    _task_to_payload,
    _WorkMutationResult,
    _WorkSet,
)
from openviking.service.task_tracker_concurrency import run_to_completion
from openviking_cli.utils import get_logger

logger = get_logger(__name__)

_OWNER = tuple[str, str, str]
_MISSING = (AGFSNotFoundError, FileNotFoundError)
_INVALID_RECORD = (TypeError, ValueError, KeyError)
_RETENTION = {"completed": 86400, "failed": 604800}
_METADATA = "_file_bucketed"
_CAS_ATTEMPTS = 8
_WorkPublish = Callable[[_WorkSet], _WorkSet]
_Mutation = Callable[[TaskRecord, _WorkSet], tuple[StoreOperationResult, bool, _WorkPublish]]
_LEASE_SECONDS = 60
_RENEW_SECONDS = 20


def _day(timestamp: float) -> str:
    return datetime.fromtimestamp(timestamp, tz=timezone.utc).date().isoformat().replace("-", "")


def _is_day(value: str) -> bool:
    if len(value) != 8 or not value.isascii() or not value.isdecimal():
        return False
    try:
        date(int(value[:4]), int(value[4:6]), int(value[6:]))
    except ValueError:
        return False
    return True


def _component(value: str) -> bool:
    return bool(value and value not in (".", "..") and "/" not in value and "\x00" not in value)


def _ctx(path: str) -> dict[str, str]:
    return {
        **fs_ctx_from_agfs_path(path),
        "bypass_cache": "true",
        "disable_auto_pathlock": "true",
    }


@dataclass(frozen=True)
class _Snapshot:
    path: str
    version: bytes
    task: TaskRecord

    @property
    def metadata(self) -> dict[str, Any]:
        return self.task._extra_fields[_METADATA]

    @property
    def generation(self) -> str:
        return self.metadata["generation"]

    @property
    def revision(self) -> int:
        return self.metadata["revision"]

    @property
    def expiry(self) -> str | None:
        return self.metadata.get("expire_date")

    @property
    def invisible(self) -> bool:
        return bool(self.metadata.get("creating") or self.metadata.get("resuming"))

    def expired(self, today: str) -> bool:
        return self.task.is_terminal() and self.expiry is not None and self.expiry < today


@dataclass
class BucketGcReport:
    accounts_checked: int = 0
    accounts_busy: int = 0
    accounts_done: int = 0
    buckets_deleted: int = 0
    errors: int = 0
    archive_retries: int = 0


class BucketedFileTaskStore(PersistentTaskStore):
    """Reuse file-store lifecycle and process-local Work semantics, not its storage."""

    TASKS_DIRNAME = "tasks_bucketed"
    BUCKET_GC_INTERVAL = 3600

    def __init__(self, agfs: Any, params: dict[str, Any] | None = None) -> None:
        super().__init__(agfs)
        self._known: dict[_OWNER, tuple[str, int, str | None]] = {}
        self._archive_retries: dict[_OWNER, str] = {}
        self._next_bucket_gc_at = 0.0
        self._account_guard: Callable[[str], Awaitable[bool]] | None = None
        self._owner_guard: Callable[[str, str], Awaitable[bool]] | None = None

    def set_identity_guards(
        self,
        *,
        account_guard: Callable[[str], Awaitable[bool]] | None = None,
        owner_guard: Callable[[str, str], Awaitable[bool]] | None = None,
    ) -> None:
        self._account_guard = account_guard
        self._owner_guard = owner_guard

    async def _blocked(self, account: str, user: str | None = None) -> bool:
        if account == SYSTEM_TASK_ACCOUNT_ID:
            return False
        if self._account_guard is not None and await self._account_guard(account):
            return True
        return bool(
            user is not None
            and self._owner_guard is not None
            and await self._owner_guard(account, user)
        )

    @staticmethod
    def new_task_id(created_at: float) -> str:
        tail_mask = (1 << 48) - 1
        value = (uuid4().int & ~tail_mask) | (int(created_at * 1000) & tail_mask)
        value = (value & ~(0xF << 76)) | (8 << 76)
        return str(UUID(int=value))

    def _task_dir(self, account_id: str, user_id: str) -> str:
        return f"{self._task_root_dir(account_id)}/running/{user_id}"

    def _archive_path(self, owner: _OWNER, retention_class: str, day: str) -> str:
        account, user, task_id = owner
        return f"{self._task_root_dir(account)}/{retention_class}/{day}/{user}/{task_id}.json"

    async def _value(self, path: str) -> tuple[dict[str, Any], bytes] | None:
        try:
            raw = await self._agfs.read_versioned(path, fs_ctx=_ctx(path))
        except _MISSING:
            return None
        data = json.loads(raw["data"])
        if not isinstance(data, dict):
            raise ValueError(f"Expected object in {path}")
        return data, raw["version"]

    async def _atomic(self, path: str, data: dict[str, Any], version: bytes | None = None) -> bool:
        return await self._agfs.write_atomic(
            path,
            json.dumps(data, ensure_ascii=False).encode(),
            expected_version=version,
            create_only=version is None,
            auto_pathlock=False,
            fs_ctx=_ctx(path),
        )

    async def _remove(self, snapshot: _Snapshot) -> bool:
        try:
            return await self._agfs.remove_versioned(
                snapshot.path, snapshot.version, auto_pathlock=False, fs_ctx=_ctx(snapshot.path)
            )
        except _MISSING:
            return False

    async def _names(self, path: str, *, directories: bool) -> list[str]:
        try:
            entries = await self._agfs.ls(path, fs_ctx=_ctx(path))
        except _MISSING:
            return []
        return [
            name
            for entry in entries
            if bool(entry.get("isDir")) == directories
            and isinstance(name := entry.get("name"), str)
            and _component(name)
        ]

    async def _mkdir(self, path: str) -> None:
        try:
            await self._agfs.mkdir(path, fs_ctx=_ctx(path))
        except (AGFSAlreadyExistsError, FileExistsError):
            pass

    async def _ensure_task_dir(self, account_id: str, user_id: str) -> None:
        for path in dict.fromkeys(
            (
                *self._task_dir_chain(account_id, user_id)[:-1],
                f"{self._task_root_dir(account_id)}/running",
                self._task_dir(account_id, user_id),
            )
        ):
            await self._mkdir(path)

    async def _snapshot(self, path: str, owner: _OWNER) -> _Snapshot | None:
        raw = await self._value(path)
        if raw is None:
            return None
        data, version = raw
        account, user, task_id = owner
        task = _task_from_payload(data, account_id=account, user_id=user)
        if task.task_id != task_id:
            raise ValueError(f"Task id does not match {path}")
        snap = _Snapshot(path, version, task)
        meta = snap.metadata
        if not isinstance(snap.generation, str) or not isinstance(snap.revision, int):
            raise ValueError(f"Invalid Task generation or revision in {path}")
        if snap.expiry is not None and (
            not _is_day(snap.expiry) or meta.get("retention_class") not in _RETENTION
        ):
            raise ValueError(f"Invalid Task expiry metadata in {path}")
        if path != self._task_path(*owner) and (
            snap.expiry is None
            or path != self._archive_path(owner, meta["retention_class"], snap.expiry)
        ):
            raise ValueError(f"Task expiry does not match {path}")
        return snap

    @staticmethod
    def _hint(task_id: str, ttl: int) -> str | None:
        try:
            value = UUID(task_id)
            if value.version == 8:
                return _day((value.int & ((1 << 48) - 1)) / 1000 + ttl)
        except (ValueError, OverflowError, OSError):
            pass
        return None

    async def _read_snapshot(
        self, owner: _OWNER, today: str, *, include_expired: bool = False
    ) -> _Snapshot | None:
        if not all(_component(part) for part in owner):
            return None

        def visible(source: _Snapshot | None) -> _Snapshot | None:
            if (
                source is None
                or source.invisible
                or (not include_expired and source.expired(today))
            ):
                return None
            return source

        path = self._task_path(*owner)
        source = visible(await self._snapshot(path, owner))
        if source is not None:
            return source
        archive = await self._read_archive(owner, today, include_expired=include_expired)
        # A terminal Skill cancellation may have moved the archive back to running.
        return archive or visible(await self._snapshot(path, owner))

    async def _read_archive(
        self, owner: _OWNER, today: str, *, include_expired: bool = False
    ) -> _Snapshot | None:
        account, _, task_id = owner
        root = self._task_root_dir(account)
        for retention_class, ttl in _RETENTION.items():
            hint = self._hint(task_id, ttl)
            if hint and (include_expired or hint >= today):
                target = await self._snapshot(
                    self._archive_path(owner, retention_class, hint), owner
                )
                if target is not None and target.metadata.get("published"):
                    return target
            for day in sorted(
                await self._names(f"{root}/{retention_class}", directories=True), reverse=True
            ):
                if day == hint or not _is_day(day) or (not include_expired and day < today):
                    continue
                target = await self._snapshot(
                    self._archive_path(owner, retention_class, day), owner
                )
                if target is not None and target.metadata.get("published"):
                    return target
        return None

    def _owner(self, task_id: str, account_id: str | None, user_id: str | None) -> _OWNER | None:
        if account_id and user_id:
            return account_id, user_id, task_id
        with self._lock:
            return self._find_cached_owner(task_id, account_id, user_id)

    def _remember(self, owner: _OWNER, snapshot: _Snapshot) -> None:
        previous = self._known.get(owner)
        if previous is not None:
            if previous[0] != snapshot.generation:
                self._work_sets.pop(owner, None)
            elif previous[1] > snapshot.revision:
                return
        expiry = snapshot.expiry if snapshot.task.is_terminal() else None
        self._known[owner] = (snapshot.generation, snapshot.revision, expiry)
        self._task_cache[owner] = snapshot.task

    def _forget(self, owner: _OWNER, generation: str | None) -> None:
        previous = self._known.get(owner)
        if previous is not None and previous[0] == generation:
            self._known.pop(owner, None)
            self._task_cache.pop(owner, None)
            self._work_sets.pop(owner, None)

    async def _fresh(
        self, owner: _OWNER, today: str, *, include_expired: bool = False
    ) -> _Snapshot | None:
        with self._lock:
            known = self._known.get(owner)
        snapshot = await self._read_snapshot(owner, today, include_expired=include_expired)
        with self._lock:
            current = self._known.get(owner)
            if snapshot is not None:
                if current == known or (current is not None and current[0] == snapshot.generation):
                    self._remember(owner, snapshot)
            elif known is not None and current == known:
                self._forget(owner, known[0])
        return snapshot

    async def _load_task(
        self, task_id: str, account_id: str | None, user_id: str | None
    ) -> TaskRecord | None:
        owner = self._owner(task_id, account_id, user_id)
        snapshot = await self._fresh(owner, _day(time.time())) if owner else None
        return snapshot.task if snapshot else None

    async def get_task_with_events(
        self, task_id: str, *, account_id: str | None = None, user_id: str | None = None
    ) -> TaskRecord | None:
        owner = self._owner(task_id, account_id, user_id)
        if owner is None or (snapshot := await self._fresh(owner, _day(time.time()))) is None:
            return None
        with self._lock:
            return self._copy_record(owner, snapshot)

    def _matching_work_set(self, owner: _OWNER, snapshot: _Snapshot) -> _WorkSet | None:
        current = self._known.get(owner)
        return self._work_sets.get(owner) if current and current[0] == snapshot.generation else None

    def _copy_record(self, owner: _OWNER, snapshot: _Snapshot) -> TaskRecord:
        return self._copy_task(snapshot.task, self._matching_work_set(owner, snapshot))

    async def get_task(
        self, task_id: str, *, account_id: str | None = None, user_id: str | None = None
    ) -> TaskRecord | None:
        task = await self.get_task_with_events(task_id, account_id=account_id, user_id=user_id)
        if task is not None:
            task.execution_events = None
        return task

    async def get_durable_task(
        self, task_id: str, *, account_id: str, user_id: str
    ) -> TaskRecord | None:
        snapshot = await self._read_snapshot((account_id, user_id, task_id), _day(time.time()))
        return snapshot.task if snapshot else None

    async def get_task_status(
        self, task_id: str, *, account_id: str, user_id: str
    ) -> TaskStatus | None:
        task = await self._load_task(task_id, account_id, user_id)
        return task.status if task is not None else None

    async def _owner_paths(
        self, directory: str, account_id: str, user_id: str | None
    ) -> AsyncIterator[tuple[_OWNER, str]]:
        users = [user_id] if user_id else await self._names(directory, directories=True)
        for user in users:
            if not _component(user):
                continue
            parent = f"{directory}/{user}"
            for name in await self._names(parent, directories=False):
                task_id = name.removesuffix(".json")
                if task_id != name and _component(task_id):
                    yield (account_id, user, task_id), f"{parent}/{name}"

    async def _owner_files(
        self,
        directory: str,
        account_id: str,
        user_id: str | None,
        *,
        strict: bool = False,
        missing: set[_OWNER] | None = None,
    ) -> AsyncIterator[tuple[_OWNER, _Snapshot]]:
        async for owner, path in self._owner_paths(directory, account_id, user_id):
            try:
                snapshot = await self._snapshot(path, owner)
            except _INVALID_RECORD:
                if strict:
                    raise
                continue
            if snapshot is not None:
                yield owner, snapshot
            elif missing is not None:
                missing.add(owner)

    async def _scan(
        self,
        account_id: str,
        user_id: str | None,
        today: str,
        *,
        strict: bool = False,
        include_expired: bool = False,
        stages: list[tuple[_OWNER, _Snapshot]] | None = None,
    ) -> dict[_OWNER, _Snapshot]:
        if not _component(account_id):
            return {}
        root = self._task_root_dir(account_id)
        running = f"{root}/running"
        result = {}
        missing = set()
        async for owner, snap in self._owner_files(
            running,
            account_id,
            user_id,
            strict=strict,
            missing=missing,
        ):
            if snap.invisible:
                if stages is not None:
                    stages.append((owner, snap))
            elif include_expired or not snap.expired(today):
                result[owner] = snap
        for retention_class in _RETENTION:
            parent = f"{root}/{retention_class}"
            for day in await self._names(parent, directories=True):
                if not _is_day(day) or (not include_expired and day < today):
                    continue
                async for owner, snap in self._owner_files(
                    f"{parent}/{day}",
                    account_id,
                    user_id,
                    strict=strict,
                    missing=missing,
                ):
                    if not snap.metadata.get("published"):
                        if stages is not None:
                            stages.append((owner, snap))
                        continue
                    previous = result.get(owner)
                    if previous is None or (
                        previous.generation == snap.generation and previous.revision < snap.revision
                    ):
                        result[owner] = snap
        # If a record moved back from a bucket after the running pass, discover
        # its new path without rereading the unchanged running records.
        async for owner, _ in self._owner_paths(running, account_id, user_id):
            if owner not in result or result[owner].path != self._task_path(*owner):
                missing.add(owner)
        for owner in missing:
            try:
                if stages is not None:
                    staged = await self._snapshot(self._task_path(*owner), owner)
                    if staged is not None and staged.invisible:
                        stages.append((owner, staged))
                        continue
                snap = await self._read_snapshot(owner, today, include_expired=include_expired)
            except _INVALID_RECORD:
                if strict:
                    raise
                continue
            if snap is not None:
                result[owner] = snap
            elif owner in result:
                result.pop(owner)
        return result

    async def list(
        self,
        account_id: str | None = None,
        *,
        user_id: str | None = None,
        task_type: str | None = None,
        status: str | None = None,
        resource_id: str | None = None,
        limit: int | None = None,
        before: tuple[float, str] | None = None,
        include_internal: bool = True,
        q: str | None = None,
    ) -> list[TaskRecord]:
        if limit is not None and limit <= 0:
            return []
        today = _day(time.time())
        records = []
        if account_id:
            snapshots = await self._scan(account_id, user_id, today)
        else:
            # Match the legacy unscoped API: only previously known owners, but refreshed.
            with self._lock:
                owners = [owner for owner in self._known if user_id is None or owner[1] == user_id]
            snapshots = {}
            for owner in owners:
                snap = await self._fresh(owner, today)
                if snap is not None:
                    snapshots[owner] = snap
        with self._lock:
            for owner, snapshot in snapshots.items():
                current = self._known.get(owner)
                if current is None or current[0] == snapshot.generation:
                    self._remember(owner, snapshot)
                record = self._copy_record(owner, snapshot)
                record.execution_events = None
                if (before is None or (record.created_at, record.task_id) < before) and matches(
                    record.to_dict(),
                    task_type=task_type,
                    status=status,
                    resource_id=resource_id,
                    include_internal=include_internal,
                    q=q,
                ):
                    records.append(record)
        records.sort(key=lambda item: (item.created_at, item.task_id), reverse=True)
        return records if limit is None else records[:limit]

    async def list_durable(
        self, account_id: str, *, task_type: str | None = None
    ) -> list[TaskRecord]:
        snapshots = await self._scan(account_id, None, _day(time.time()), strict=True)
        return [
            snap.task
            for snap in snapshots.values()
            if task_type is None or snap.task.task_type == task_type
        ]

    def snapshot_task_stats(self) -> TaskStatsSnapshot:
        today = _day(time.time())
        grouped: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
        with self._lock:
            for owner, task in self._task_cache.items():
                expiry = self._known[owner][2]
                if expiry is None or expiry >= today:
                    grouped[task.task_type][task.status.value] += 1
        return {task_type: dict(states) for task_type, states in grouped.items()}

    async def create(
        self, task: TaskRecord, *, reject_if_active: bool = False
    ) -> TaskCreationResult:
        account, user, task_id = task.account_id, task.user_id, task.task_id
        if (
            not account
            or not user
            or not all(_component(part) for part in (account, user, task_id))
        ):
            raise ValueError(
                "BucketedFileTaskStore requires valid account_id, user_id, and task_id"
            )
        owner = (account, user, task_id)
        async with self._business_locks.acquire((account, user, task.task_type, task.resource_id)):
            if reject_if_active:
                for item in await self.list_durable(account, task_type=task.task_type):
                    if (
                        item.user_id == user
                        and item.resource_id == task.resource_id
                        and item.is_active()
                    ):
                        raise TaskAlreadyActive(task.task_type, task.resource_id)
            async with self._record_locks.acquire(owner):
                return await run_to_completion(lambda: self._create(owner, task))

    async def _create(self, owner: _OWNER, task: TaskRecord) -> TaskCreationResult:
        path = self._task_path(*owner)
        generation = None
        for _ in range(_CAS_ATTEMPTS):
            today = _day(time.time())
            source = await self._snapshot(path, owner)
            if source is None or source.invisible or source.expired(today):
                existing = await self._read_archive(owner, today)
            else:
                existing = source
            if existing is not None:
                if source is not None and source.metadata.get("creating"):
                    await self._remove(source)
                with self._lock:
                    self._remember(owner, existing)
                    return TaskCreationResult(
                        self._copy_task(existing.task, self._work_sets.get(owner)),
                        created=existing.generation == generation,
                    )
            if source is not None:
                if source.metadata.get("creating"):
                    if source.generation != generation:
                        await self._remove(source)
                        continue
                    candidate = deepcopy(task)
                    candidate._extra_fields[_METADATA] = deepcopy(source.metadata)
                    candidate.execution_events = deepcopy(source.task.execution_events)
                    candidate._extra_fields[_METADATA].pop("creating")
                    candidate._extra_fields[_METADATA]["revision"] = source.revision + 1
                    self._freeze_expiry(candidate)
                    if not await self._atomic(path, _task_to_payload(candidate), source.version):
                        continue
                    snap = _Snapshot(path, b"", candidate)
                    with self._lock:
                        self._remember(owner, snap)
                    if snap.expiry:
                        await self._repair_archive(owner, snap.generation, today)
                    return TaskCreationResult(
                        deepcopy(candidate), created=snap.generation == generation
                    )
                await self._remove(source)
                continue
            await self._ensure_task_dir(*owner[:2])
            stored = deepcopy(task)
            candidate_generation = uuid4().hex
            # A competing create can complete and move between lookup and create-only.
            # Keep this source invisible until a second archive lookup settles the ID.
            stored._extra_fields[_METADATA] = {
                "generation": candidate_generation,
                "revision": 1,
                "creating": True,
            }
            append_task_events(stored, None)
            if await self._atomic(path, _task_to_payload(stored)):
                generation = candidate_generation
        raise RuntimeError("Task creation did not settle after concurrent changes")

    @staticmethod
    def _freeze_expiry(task: TaskRecord) -> None:
        metadata = task._extra_fields[_METADATA]
        if task.is_terminal() and "expire_date" not in metadata:
            retention_class = "failed" if task.status == TaskStatus.FAILED else "completed"
            terminal_at = time.time()
            metadata.update(
                retention_class=retention_class,
                terminal_at=terminal_at,
                expire_date=_day(terminal_at + _RETENTION[retention_class]),
            )

    async def _advance_archive(self, owner: _OWNER, source: _Snapshot, today: str) -> bool:
        assert source.expiry is not None
        if source.expiry < today:
            return await self._remove(source) or await self._snapshot(source.path, owner) is None
        retention_class = source.metadata["retention_class"]
        path = self._archive_path(owner, retention_class, source.expiry)
        root = self._task_root_dir(owner[0])
        current = await self._snapshot(source.path, owner)
        if current is None or current.version != source.version:
            return False
        relative = path.removeprefix(root + "/").split("/")
        for component in relative[:-1]:
            root = f"{root}/{component}"
            await self._mkdir(root)
        target = await self._snapshot(path, owner)
        if (
            target is not None
            and target.metadata.get("published")
            and target.generation != source.generation
        ):
            raise RuntimeError("Published Task archive belongs to another generation")
        if (
            target is None
            or target.generation != source.generation
            or target.revision < source.revision
        ):
            # An unpublished destination alone is invisible. A delayed writer cannot
            # resurrect a previously deleted generation by creating it after deletion.
            current = await self._snapshot(source.path, owner)
            if (
                current is None
                or current.version != source.version
                or await self._blocked(*owner[:2])
            ):
                return False
            payload = _task_to_payload(source.task)
            payload[_METADATA]["published"] = False
            if not await self._atomic(path, payload, target.version if target else None):
                return False
            target = await self._snapshot(path, owner)
            if (
                target is None
                or target.generation != source.generation
                or target.revision != source.revision
            ):
                return False
        if not target.metadata.get("published"):
            current = await self._snapshot(source.path, owner)
            if (
                current is None
                or current.version != source.version
                or await self._blocked(*owner[:2])
            ):
                return False
            payload = _task_to_payload(target.task)
            payload[_METADATA]["published"] = True
            if not await self._atomic(path, payload, target.version):
                return False
        if await self._remove(source):
            return True
        current = await self._snapshot(source.path, owner)
        return current is None or current.generation != source.generation

    async def _repair_archive(self, owner: _OWNER, generation: str, today: str) -> bool | None:
        """Return None for a deletion fence, false for a retryable archive error."""
        try:
            for _ in range(_CAS_ATTEMPTS):
                source = await self._snapshot(self._task_path(*owner), owner)
                if (
                    source is None
                    or source.generation != generation
                    or not source.task.is_terminal()
                ):
                    break
                if await self._blocked(*owner[:2]):
                    with self._lock:
                        self._archive_retries[owner] = generation
                    return None
                if await self._advance_archive(owner, source, today):
                    break
            else:
                raise RuntimeError("Task archive did not settle after concurrent changes")
        except Exception:
            logger.warning("Task archive repair deferred: %s", owner, exc_info=True)
            with self._lock:
                self._archive_retries[owner] = generation
            return False
        with self._lock:
            if self._archive_retries.get(owner) == generation:
                self._archive_retries.pop(owner, None)
        return True

    async def _promote_running(self, owner: _OWNER, archive: _Snapshot, staged: _Snapshot) -> bool:
        token = archive.metadata.get("resume_token")
        if (
            not token
            or staged.metadata.get("resuming") != token
            or staged.generation != archive.generation
            or staged.revision != archive.revision
            or archive.expired(_day(time.time()))
            or await self._blocked(*owner[:2])
        ):
            return False
        current = await self._snapshot(archive.path, owner)
        if current is None or current.version != archive.version:
            return False
        payload = _task_to_payload(staged.task)
        payload[_METADATA].pop("resuming")
        if not await self._atomic(staged.path, payload, staged.version):
            return False
        try:
            await self._remove(archive)
        except Exception:
            # The active copy is authoritative; the old bucket is safe for GC.
            logger.warning(
                "Retained previous Task archive after reopening %s", owner, exc_info=True
            )
        return True

    async def _resume_running(
        self, owner: _OWNER, archive: _Snapshot, candidate: TaskRecord
    ) -> bool:
        if await self._blocked(*owner[:2]):
            return False
        path = self._task_path(*owner)
        prior = await self._snapshot(path, owner)
        if prior is not None:
            if prior.metadata.get("resuming") and prior.generation == archive.generation:
                current = await self._snapshot(archive.path, owner)
                if current is not None and current.version == archive.version:
                    await self._remove(prior)
            return False
        token = uuid4().hex
        payload = _task_to_payload(candidate)
        payload[_METADATA].pop("published", None)
        payload[_METADATA]["resuming"] = token
        if not await self._atomic(path, payload):
            return False
        staged = await self._snapshot(path, owner)
        if staged is None or staged.metadata.get("resuming") != token:
            return False
        # Fence concurrent archived changes before publishing the staged active copy.
        anchor = _task_to_payload(archive.task)
        anchor[_METADATA].update(resume_token=token, revision=staged.revision)
        if not await self._atomic(archive.path, anchor, archive.version):
            await self._remove(staged)
            return False
        anchored = await self._snapshot(archive.path, owner)
        return anchored is not None and await self._promote_running(owner, anchored, staged)

    async def _recover_running_move(self, owner: _OWNER, archive: _Snapshot) -> bool:
        staged = await self._snapshot(self._task_path(*owner), owner)
        if (
            staged is not None
            and staged.metadata.get("resuming") == archive.metadata["resume_token"]
        ):
            return await self._promote_running(owner, archive, staged)
        if staged is not None and staged.generation == archive.generation and not staged.invisible:
            await self._remove(archive)
            return True
        payload = _task_to_payload(archive.task)
        payload[_METADATA].pop("resume_token")
        payload[_METADATA]["revision"] = archive.revision + 1
        return await self._atomic(archive.path, payload, archive.version)

    async def _persist(
        self,
        owner: _OWNER,
        base: _Snapshot,
        candidate: TaskRecord,
        publish: _WorkPublish,
        today: str,
    ) -> bool:
        candidate._extra_fields[_METADATA]["revision"] = base.revision + 1
        self._freeze_expiry(candidate)
        running = self._task_path(*owner)
        path = base.path
        try:
            if path != running and candidate.is_active():
                written = await self._resume_running(owner, base, candidate)
                path = running
            else:
                written = await self._atomic(path, _task_to_payload(candidate), base.version)
        except _MISSING:
            return False
        if not written:
            return False
        stored = _Snapshot(path, b"", candidate)
        with self._lock:
            previous = self._known.get(owner)
            if previous and previous[0] == stored.generation:
                self._remember(owner, stored)
                self._work_sets[owner] = publish(self._work_sets.get(owner, _WorkSet({})))
        if stored.task.is_terminal() and path == running:
            # The source CAS is the terminal commit; an archive failure cannot undo it.
            await self._repair_archive(owner, stored.generation, today)
        return True

    async def _mutate_task(
        self,
        task_id: str,
        account_id: str | None,
        user_id: str | None,
        mutate: Callable[[TaskRecord, _WorkSet], StoreOperationResult],
    ) -> StoreOperationResult:
        def apply(candidate: TaskRecord, work_set: _WorkSet):
            copied = deepcopy(work_set)
            result = mutate(candidate, copied)
            return result, result.is_applied, lambda _: copied

        return await self._mutate(task_id, account_id, user_id, apply)

    async def _mutate_work(
        self,
        task_id: str,
        work_id: str,
        account_id: str | None,
        user_id: str | None,
        mutate: Callable[[TaskRecord, WorkRecord | None], _WorkMutationResult],
        *,
        try_finalize: bool = False,
        finalize_when_unchanged: bool = False,
    ) -> StoreOperationResult:
        def apply(candidate: TaskRecord, work_set: _WorkSet):
            existing = work_set.works.get(work_id)
            mutation = mutate(candidate, deepcopy(existing))
            open_count = work_set.open_count
            if mutation.changed:
                open_count -= int(existing is not None and existing.is_open())
                open_count += int(mutation.work is not None and mutation.work.is_open())
            if try_finalize and open_count == 0 and (mutation.changed or finalize_when_unchanged):
                works = dict(work_set.works)
                if mutation.changed:
                    if mutation.work is None:
                        works.pop(work_id, None)
                    else:
                        works[work_id] = mutation.work
                finalize_task(candidate, works.values())

            def publish(live: _WorkSet) -> _WorkSet:
                if mutation.changed:
                    if mutation.work is None:
                        live.works.pop(work_id, None)
                    else:
                        live.works[work_id] = mutation.work
                    live.open_count = open_count
                return live

            return mutation.result, False, publish

        return await self._mutate(task_id, account_id, user_id, apply)

    async def _mutate(
        self,
        task_id: str,
        account_id: str | None,
        user_id: str | None,
        apply: _Mutation,
    ) -> StoreOperationResult:
        owner = self._owner(task_id, account_id, user_id)
        not_found = StoreOperationResult.rejected(StoreOperationCode.NOT_FOUND)
        if owner is None:
            return not_found
        generation = None
        async with self._record_locks.acquire(owner):
            for _ in range(_CAS_ATTEMPTS):
                today = _day(time.time())
                base = await self._fresh(owner, today)
                if base is None or (generation is not None and base.generation != generation):
                    return not_found
                generation = base.generation
                if base.metadata.get("resume_token"):
                    await run_to_completion(partial(self._recover_running_move, owner, base))
                    continue
                candidate = deepcopy(base.task)
                with self._lock:
                    if self._known.get(owner, ())[:1] != (generation,):
                        continue
                    work_set = self._work_sets.get(owner, _WorkSet({}))
                    result, force_write, publish = apply(candidate, work_set)
                task_changed = force_write or candidate != base.task
                if (
                    task_changed
                    and base.task.is_terminal()
                    and base.path == self._task_path(*owner)
                ):
                    if not await run_to_completion(
                        partial(self._repair_archive, owner, generation, today)
                    ):
                        return StoreOperationResult.rejected(
                            StoreOperationCode.INVALID_STATE, "Task archive publication is pending"
                        )
                    continue
                if not task_changed:
                    if result.is_applied:
                        with self._lock:
                            if self._known.get(owner, ())[:1] == (generation,):
                                self._work_sets[owner] = publish(work_set)
                    return result
                candidate.updated_at = TaskRecord.next_updated_at(candidate.updated_at)
                append_task_events(candidate, base.task)
                if await run_to_completion(
                    partial(self._persist, owner, base, candidate, publish, today)
                ):
                    return StoreOperationResult.applied()
        return StoreOperationResult.rejected(
            StoreOperationCode.INVALID_STATE, "Task changed concurrently"
        )

    async def withdraw_unaccepted(
        self, task_id: str, *, account_id: str, user_id: str
    ) -> StoreOperationResult:
        if not account_id or not user_id:
            raise ValueError("Task withdrawal requires account_id and user_id")
        return (await self._delete_one((account_id, user_id, task_id), (), withdraw=True)).result

    async def delete_tasks(
        self,
        task_id: str | None = None,
        *,
        account_id: str,
        user_id: str | None = None,
        allow_active_types: Collection[str] = (),
    ) -> DeleteTasksResult:
        if task_id is not None:
            if not user_id:
                raise ValueError("Deleting one Task requires user_id")
            return await self._delete_one((account_id, user_id, task_id), allow_active_types)
        stages = []
        snapshots = await self._scan(
            account_id,
            user_id,
            _day(time.time()),
            strict=True,
            include_expired=True,
            stages=stages,
        )
        blockers = []
        with self._lock:
            for owner, snap in snapshots.items():
                blocker = self._deletion_blocker(
                    snap.task, self._matching_work_set(owner, snap), allow_active_types
                )
                if blocker is not None:
                    blockers.append(blocker)
        if blockers:
            return self._delete_tasks_rejected(blockers)
        deleted = []
        for owner, stage in stages:
            # Stages were never accepted. Delete only the exact scanned generation
            # and version; if it published concurrently, recheck normal blockers.
            async with self._record_locks.acquire(owner):
                removed = await run_to_completion(partial(self._remove, stage))
            visible = snapshots.get(owner)
            if not removed and (visible is None or visible.generation != stage.generation):
                result = await self._delete_one(
                    owner, allow_active_types, generation=stage.generation
                )
                if not result.accepted:
                    return DeleteTasksResult(tuple(deleted), result.result, result.blockers)
                deleted.extend(result.deleted)
        for owner, snap in sorted(snapshots.items()):
            result = await self._delete_one(owner, allow_active_types, generation=snap.generation)
            if not result.accepted:
                return DeleteTasksResult(tuple(deleted), result.result, result.blockers)
            deleted.extend(result.deleted)
        return DeleteTasksResult(tuple(deleted))

    async def _delete_one(
        self,
        owner: _OWNER,
        allowed: Collection[str],
        *,
        generation: str | None = None,
        withdraw: bool = False,
    ) -> DeleteTasksResult:
        not_found = DeleteTasksResult(
            result=StoreOperationResult.noop(StoreOperationCode.NOT_FOUND)
        )
        async with self._record_locks.acquire(owner):
            for _ in range(_CAS_ATTEMPTS):
                today = _day(time.time())
                snap = await self._fresh(owner, today, include_expired=not withdraw)
                if snap is None or (generation is not None and generation != snap.generation):
                    return not_found
                generation = snap.generation
                with self._lock:
                    work_set = self._matching_work_set(owner, snap)
                    if withdraw:
                        if not _can_withdraw_task(
                            snap.task, has_work=bool(work_set and work_set.works)
                        ):
                            return DeleteTasksResult(
                                result=StoreOperationResult.rejected(
                                    StoreOperationCode.INVALID_STATE, "Task has already been used"
                                )
                            )
                    else:
                        blocker = self._deletion_blocker(snap.task, work_set, allowed)
                        if blocker is not None:
                            return self._delete_tasks_rejected((blocker,))
                if (
                    snap.task.is_terminal()
                    and not snap.expired(today)
                    and snap.path == self._task_path(*owner)
                ):
                    moved = await run_to_completion(
                        partial(self._repair_archive, owner, generation, today)
                    )
                    if moved:
                        continue
                    if moved is False:
                        break
                if await run_to_completion(partial(self._remove_task, owner, snap)):
                    return DeleteTasksResult((DeletedTask(owner[2], owner[0], owner[1]),))
        return DeleteTasksResult(
            result=StoreOperationResult.rejected(
                StoreOperationCode.INVALID_STATE, "Task deletion did not settle"
            )
        )

    async def _remove_task(self, owner: _OWNER, snap: _Snapshot) -> bool:
        running = self._task_path(*owner)
        if snap.path != running:
            staged = await self._snapshot(running, owner)
            if staged is not None and staged.generation == snap.generation:
                if not staged.metadata.get("resuming") or not await self._remove(staged):
                    return False
        if not await self._remove(snap):
            return False
        if snap.expiry and snap.path == self._task_path(*owner):
            target_path = self._archive_path(owner, snap.metadata["retention_class"], snap.expiry)
            for _ in range(_CAS_ATTEMPTS):
                target = await self._snapshot(target_path, owner)
                if (
                    target is None
                    or target.generation != snap.generation
                    or await self._remove(target)
                ):
                    break
            else:
                raise RuntimeError("Task archive changed during deletion")
        with self._lock:
            self._forget(owner, snap.generation)
            if self._archive_retries.get(owner) == snap.generation:
                self._archive_retries.pop(owner, None)
        return True

    async def _accounts(self) -> AsyncIterator[str]:
        for account in sorted(await self._names(self.ROOT_PREFIX, directories=True)):
            if self.TASKS_DIRNAME in await self._names(self._system_dir(account), directories=True):
                yield account

    async def load(self) -> None:
        backend = getattr(self._agfs, "_client", self._agfs)
        missing = [
            name
            for name in (
                "read_versioned",
                "write_atomic",
                "remove_versioned",
                "recover_directory_removals",
            )
            if not callable(getattr(backend, name, None))
        ]
        if missing:
            raise RuntimeError(f"file_bucketed requires native AGFS methods: {', '.join(missing)}")

    async def recover_archive_sources(self) -> None:
        """Repair terminal sources after the host has installed deletion guards."""
        today = _day(time.time())
        async for account in self._accounts():
            root = self._task_root_dir(account)
            async for owner, snap in self._owner_files(f"{root}/running", account, None):
                if snap.task.is_terminal():
                    async with self._record_locks.acquire(owner):
                        await self._repair_archive(owner, snap.generation, today)
                elif snap.expiry is not None and snap.metadata.get("resuming"):
                    async with self._record_locks.acquire(owner):
                        archive = await self._snapshot(
                            self._archive_path(
                                owner, snap.metadata["retention_class"], snap.expiry
                            ),
                            owner,
                        )
                        if archive is not None:
                            await self._promote_running(owner, archive, snap)

    async def delete_expired(
        self, policy: TaskRetentionPolicy, *, now: float, limit: int
    ) -> DeleteExpiredResult:
        if limit <= 0:
            return DeleteExpiredResult()
        report = await self.maintenance(now=now)
        return DeleteExpiredResult(scan_complete=not (report.errors or report.accounts_busy))

    async def maintenance(self, *, now: float) -> BucketGcReport:
        report = BucketGcReport()
        today = _day(now)
        started = time.monotonic()

        def clock() -> float:
            return now + time.monotonic() - started

        with self._lock:
            retries = list(self._archive_retries.items())
            for owner, (_, _, expiry) in list(self._known.items()):
                if expiry is not None and expiry < today:
                    self._known.pop(owner, None)
                    self._task_cache.pop(owner, None)
                    self._work_sets.pop(owner, None)
        for owner, generation in retries:
            async with self._record_locks.acquire(owner):
                report.archive_retries += 1
                if await self._repair_archive(owner, generation, today) is False:
                    report.errors += 1
        with self._lock:
            if now < self._next_bucket_gc_at:
                return report
            self._next_bucket_gc_at = now + self.BUCKET_GC_INTERVAL
        try:
            async for account in self._accounts():
                report.accounts_checked += 1
                try:
                    await self._sweep(account, today, clock, report)
                except Exception:
                    report.errors += 1
                    logger.warning("Task bucket GC failed for account %s", account, exc_info=True)
        except Exception:
            report.errors += 1
            logger.warning("Task bucket GC account discovery failed", exc_info=True)
        return report

    async def _sweep(
        self, account: str, today: str, clock: Callable[[], float], report: BucketGcReport
    ) -> None:
        if await self._blocked(account):
            return
        root = self._task_root_dir(account)
        try:
            await self._mkdir(f"{root}/_gc")
        except _MISSING:
            return
        path = f"{root}/_gc/.control.json"
        prior = await self._value(path)
        if prior is None:
            data, version = {"epoch": 0, "last_gc_date": "", "lease_until": 0}, None
        else:
            data, version = prior
        if data["lease_until"] > clock():
            report.accounts_busy += 1
            return
        if await self._blocked(account):
            return
        holder = uuid4().hex
        epoch = data["epoch"] + 1
        if not await self._atomic(
            path,
            {**data, "owner": holder, "epoch": epoch, "lease_until": clock() + _LEASE_SECONDS},
            version,
        ):
            report.accounts_busy += 1
            return
        lost = asyncio.Event()

        async def current():
            state = await self._value(path)
            if lost.is_set() or state is None:
                raise RuntimeError("Task bucket GC lease lost")
            value, revision = state
            if (
                value["owner"] != holder
                or value["epoch"] != epoch
                or value["lease_until"] <= clock()
            ):
                raise RuntimeError("Task bucket GC lease lost")
            return value, revision

        async def renew() -> None:
            try:
                while True:
                    await asyncio.sleep(_RENEW_SECONDS)
                    value, revision = await current()
                    value["lease_until"] = clock() + _LEASE_SECONDS
                    if not await self._atomic(path, value, revision):
                        raise RuntimeError("Task bucket GC lease superseded")
            except Exception:
                lost.set()
                logger.warning("Task bucket GC lease renewal failed for %s", account, exc_info=True)

        async def release(mark_done: bool) -> bool:
            mark_done = mark_done and not await self._blocked(account)
            value, revision = await current()
            if mark_done and value["last_gc_date"] < today:
                value["last_gc_date"] = today
            value.update(owner="", lease_until=0)
            if not await self._atomic(path, value, revision):
                raise RuntimeError("Task bucket GC lease superseded")
            return mark_done

        renewer = asyncio.create_task(renew())
        success = False
        try:
            control, _ = await current()
            if control["last_gc_date"] < today:
                for retention_class in _RETENTION:
                    parent = f"{root}/{retention_class}"
                    if await self._blocked(account):
                        return
                    await current()
                    report.buckets_deleted += await self._agfs.recover_directory_removals(
                        parent, fs_ctx=_ctx(parent)
                    )
                    for day in sorted(await self._names(parent, directories=True)):
                        if not _is_day(day) or day >= today:
                            continue
                        if await self._blocked(account):
                            return
                        await current()
                        bucket = f"{parent}/{day}"
                        try:
                            await self._agfs.rm(
                                bucket,
                                recursive=True,
                                auto_pathlock=False,
                                fs_ctx=_ctx(bucket),
                            )
                        except _MISSING:
                            continue
                        report.buckets_deleted += 1
            success = True
        finally:
            renewer.cancel()
            with suppress(asyncio.CancelledError):
                await renewer
            if success:
                if await run_to_completion(lambda: release(True)):
                    report.accounts_done += 1
            else:
                with suppress(Exception):
                    await run_to_completion(lambda: release(False))
