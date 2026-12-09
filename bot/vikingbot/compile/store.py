"""Shared JSON Compile records with independent record and execution locks."""

from __future__ import annotations

import asyncio
import errno
import json
import os
import sys
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

from vikingbot.compile.models import (
    TERMINAL_STATUSES,
    CompileErrorInfo,
    CompileTask,
    utc_now,
)


class CompileTaskStore:
    def __init__(self, bot_data_path: Path):
        self.root = Path(bot_data_path) / "compile_tasks"
        self.root.mkdir(parents=True, exist_ok=True)
        self._locks: dict[str, tuple[asyncio.Lock, int]] = {}
        self._locks_guard = asyncio.Lock()

    @asynccontextmanager
    async def _task_lock(self, task_id: str) -> AsyncIterator[None]:
        async with self._locks_guard:
            lock, references = self._locks.get(task_id, (asyncio.Lock(), 0))
            self._locks[task_id] = (lock, references + 1)
        try:
            async with lock:
                handle = None
                try:
                    while handle is None:
                        handle = self._claim(task_id, "record")
                        if handle is None:
                            await asyncio.sleep(0.05)
                    yield
                finally:
                    if handle is not None:
                        handle.close()
        finally:
            async with self._locks_guard:
                current = self._locks.get(task_id)
                if current is not None and current[0] is lock:
                    references = current[1]
                    if references <= 1:
                        self._locks.pop(task_id, None)
                    else:
                        self._locks[task_id] = (lock, references - 1)

    def _claim(self, task_id: str, kind: str):
        # 保留稳定 inode；进程退出由 OS 释放锁，不能删除锁文件。
        path = self._path(task_id).with_name(f".{task_id}.{kind}.lock")
        handle = path.open("a+b")
        try:
            if sys.platform == "win32":
                import msvcrt

                if path.stat().st_size == 0:
                    handle.write(b"\0")
                    handle.flush()
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            handle.close()
            if exc.errno in (errno.EAGAIN, errno.EACCES):
                return None
            raise
        return handle

    def claim_execution(self, task_id: str):
        return self._claim(task_id, "runner")

    def _path(self, task_id: str) -> Path:
        if not task_id.startswith("cmp_") or any(ch in task_id for ch in "/\\"):
            raise ValueError("invalid compile task id")
        return self.root / f"{task_id}.json"

    async def create(self, task: CompileTask) -> None:
        path = self._path(task.task_id)
        async with self._task_lock(task.task_id):
            if path.exists():
                raise FileExistsError(task.task_id)
            self._write_atomic(path, task)

    async def get(self, task_id: str) -> CompileTask | None:
        path = self._path(task_id)
        if not path.exists():
            return None
        async with self._task_lock(task_id):
            if not path.exists():
                return None
            return CompileTask.model_validate_json(path.read_text(encoding="utf-8"))

    async def update(
        self,
        task_id: str,
        mutate: Callable[[CompileTask], None],
    ) -> CompileTask:
        path = self._path(task_id)
        if not path.exists():
            raise FileNotFoundError(task_id)
        async with self._task_lock(task_id):
            if not path.exists():
                raise FileNotFoundError(task_id)
            task = CompileTask.model_validate_json(path.read_text(encoding="utf-8"))
            mutate(task)
            task.updated_at = utc_now()
            self._write_atomic(path, task)
            return task

    async def mark_interrupted_failed(self) -> int:
        count = 0
        for path in sorted(self.root.glob("cmp_*.json")):
            owner = None
            try:
                task_id = path.stem
                owner = self.claim_execution(task_id)
                if owner is None:
                    continue
                existing = await self.get(task_id)
                if existing is None or existing.status in TERMINAL_STATUSES:
                    continue

                def interrupt(task: CompileTask) -> None:
                    nonlocal count
                    if task.status in TERMINAL_STATUSES:
                        return
                    if task.status == "cancelling":
                        task.status = "cancelled"
                        task.stage = "cancelled"
                        task.result = None
                        task.error = None
                        count += 1
                        return
                    task.status = "failed"
                    task.error = CompileErrorInfo(
                        code="BOT_RESTARTED",
                        message="VikingBot restarted before the compile task completed.",
                    )
                    count += 1

                await self.update(task_id, interrupt)
            except (OSError, ValueError):
                continue
            finally:
                if owner is not None:
                    owner.close()
        return count

    async def prune_terminal(self, *, retention_seconds: float, max_records: int) -> int:
        cutoff = datetime.now(timezone.utc) - timedelta(seconds=retention_seconds)
        retained: list[tuple[datetime, str]] = []
        expired: list[str] = []
        revisions: dict[str, str] = {}
        for path in sorted(self.root.glob("cmp_*.json")):
            try:
                task = await self.get(path.stem)
                if task is None or task.status not in TERMINAL_STATUSES:
                    continue
                revisions[task.task_id] = task.updated_at
                updated_at = datetime.fromisoformat(task.updated_at.replace("Z", "+00:00"))
                if updated_at.tzinfo is None:
                    updated_at = updated_at.replace(tzinfo=timezone.utc)
                if updated_at < cutoff:
                    expired.append(task.task_id)
                else:
                    retained.append((updated_at, task.task_id))
            except (OSError, ValueError):
                continue

        retained.sort(reverse=True)
        task_ids = [*expired, *(task_id for _, task_id in retained[max_records:])]
        removed = 0
        for task_id in task_ids:
            owner = self.claim_execution(task_id)
            if owner is None:
                continue
            try:
                path = self._path(task_id)
                async with self._task_lock(task_id):
                    if not path.exists():
                        continue
                    current = CompileTask.model_validate_json(path.read_text(encoding="utf-8"))
                    if (
                        current.status in TERMINAL_STATUSES
                        and current.updated_at == revisions[task_id]
                    ):
                        path.unlink(missing_ok=True)
                        removed += 1
            finally:
                owner.close()
        return removed

    @staticmethod
    def _write_atomic(path: Path, task: CompileTask) -> None:
        temporary = path.with_name(f".{path.name}.{os.getpid()}.tmp")
        data = task.model_dump(mode="json", by_alias=True, exclude_none=True)
        temporary.write_text(
            json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":")),
            encoding="utf-8",
        )
        os.replace(temporary, path)


__all__ = ["CompileTaskStore"]
