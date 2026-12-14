# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Compile run retention and snapshot garbage collection.

The lifecycle owns run execution and locking. This module only decides which
snapshot objects survive, deletes the rest, and drains user-deletion tombstones.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import time
from bisect import bisect_right
from collections.abc import AsyncIterator, Iterable, Mapping
from typing import Any, Optional, Protocol

from openviking.core.namespace import classify_uri
from openviking.pyagfs.exceptions import (
    AGFSInvalidOperationError,
    AGFSNotFoundError,
    AGFSRefTipError,
)
from openviking.server.identity import RequestContext, Role
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils import get_logger

logger = get_logger(__name__)

KEEP_SUCCESS_RUNS = 10
SNAPSHOT_GC_BATCH = 100
TERMINAL = frozenset({"completed", "failed", "cancelled"})


class CompileCleanupStore(Protocol):
    """The subset of Compile storage used by snapshot retention."""

    snapshot_gc_table: bool

    def list_configs(
        self,
        account_id: Optional[str] = None,
        user_id: Optional[str] = None,
        compile_name: Optional[str] = None,
        cursor: Optional[str] = None,
        limit: Optional[int] = None,
        fresh: bool = False,
    ) -> AsyncIterator[tuple[str, str, dict]]: ...

    async def list_runs(
        self,
        account_id: Optional[str] = None,
        owner_user_id: Optional[str] = None,
        compile_name: Optional[str] = None,
        task_id: Optional[str] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        keys_only: bool = False,
        finished_before: Optional[float] = None,
        statuses: Optional[frozenset[str]] = None,
        after_key: Optional[tuple[float, int, str]] = None,
    ) -> list[dict]: ...

    async def delete_run(
        self,
        account_id: str,
        owner_user_id: str,
        compile_name: str,
        task_id: str,
        expected: Mapping[str, Any],
    ) -> bool: ...


class CompileSnapshotCleanup:
    """Retain recent Compile runs and reclaim snapshots that no longer matter."""

    def __init__(
        self,
        store: CompileCleanupStore,
        viking_fs: Any,
        *,
        keep_success_runs: int = KEEP_SUCCESS_RUNS,
    ) -> None:
        self._store = store
        self._fs = viking_fs
        self.keep_success_runs = keep_success_runs
        self._sql_store: Any = None
        self._sql_store_resolved = False
        self._account_keep_cache: dict[str, set[str]] = {}
        self._config_keep_cache: dict[
            tuple[str, str, str], tuple[set[str], set[str]]
        ] = {}
        self._tombstone_cursor: Optional[tuple[str, str]] = None

    def reset_caches(self) -> None:
        self._account_keep_cache.clear()
        self._config_keep_cache.clear()

    def _snapshot_gc_store(self) -> Any:
        if not self._sql_store_resolved:
            self._sql_store = (
                self._store
                if getattr(self._store, "snapshot_gc_table", False)
                else None
            )
            self._sql_store_resolved = True
        return self._sql_store

    @staticmethod
    def valid_finished_at(value: Any) -> bool:
        return (
            not isinstance(value, bool)
            and isinstance(value, (int, float))
            and math.isfinite(value)
            and value >= 0
        )

    @classmethod
    def _is_full_success(cls, run: Mapping[str, Any]) -> bool:
        if run.get("status") != "completed":
            return False
        result = run.get("result")
        if not isinstance(result, dict):
            return True
        return result.get("completion_status") != "partial"

    @staticmethod
    def snapshot_oids(run: Mapping[str, Any]) -> set[str]:
        meta = run.get("meta") or {}
        return {
            oid
            for oid in (meta.get("start_snapshot"), meta.get("finish_snapshot"))
            if oid
        }

    _COMPILE_SUFFIXES = frozenset({"start", "finish", "rollback", "rollback point"})
    _COMPILE_COMMIT_RE = re.compile(
        r"compile cmp_[0-9a-f]+ (?:start|finish|rollback|rollback point)"
    )

    @classmethod
    def _is_compile_commit(cls, message: str, task_id: Optional[str] = None) -> bool:
        """Return whether the commit message proves a Compile run created it."""
        if task_id is not None:
            return message in {
                f"compile {task_id} {suffix}" for suffix in cls._COMPILE_SUFFIXES
            }
        return bool(cls._COMPILE_COMMIT_RE.fullmatch(message))

    async def _commit_message(self, oid: str, ctx: RequestContext) -> Optional[str]:
        """Return the commit message, "" when missing, or None when unreadable."""
        try:
            commit = await self._fs.show(oid, ctx=ctx)
        except AGFSNotFoundError:
            return ""
        except Exception as exc:
            logger.warning(
                "Compile snapshot cleanup cannot read commit oid=%s error_type=%s",
                oid,
                type(exc).__name__,
            )
            return None
        return str(commit.get("message") or "") if isinstance(commit, Mapping) else ""

    async def _owned_commit(
        self, oid: str, ctx: RequestContext, task_id: Optional[str] = None
    ) -> Optional[bool]:
        """Return commit ownership, or None when its metadata is temporarily unreadable."""
        message = await self._commit_message(oid, ctx)
        if message is None:
            return None
        return self._is_compile_commit(message, task_id)

    @staticmethod
    def _pinned_oids(run: Mapping[str, Any]) -> set[str]:
        meta = run.get("meta") or {}
        return {
            oid
            for oid in (
                meta.get("start_snapshot"),
                meta.get("finish_snapshot"),
                meta.get("base_snapshot"),
                meta.get("skill_snapshot_id"),
            )
            if oid
        }

    @staticmethod
    def _progress_oids(
        record: Mapping[str, Any], *, include_skill: bool = True
    ) -> set[str]:
        progress = record.get("progress") or {}
        oids = set()
        if progress.get("source_commit"):
            oids.add(progress["source_commit"])
        if include_skill:
            skill = progress.get("skill_snapshot") or {}
            if skill.get("snapshot_id"):
                oids.add(skill["snapshot_id"])
        return oids

    @staticmethod
    def touches_skill(params: Mapping[str, Any]) -> bool:
        uris = [params.get("to"), *(params.get("from") or [])]
        return any(
            uri and classify_uri(uri).context_type == "skill" for uri in uris
        )

    @staticmethod
    def _snapshot_ctx(account_id: str, owner_user_id: str) -> RequestContext:
        return RequestContext(
            user=UserIdentifier(account_id=account_id, user_id=owner_user_id),
            role=Role.ROOT,
        )

    def config_keep(
        self,
        record: Mapping[str, Any],
        runs: list[dict],
        cutoff: float,
    ) -> tuple[set[str], set[str]]:
        keep_ids: set[str] = set()
        successful: list[dict] = []
        for run in runs:
            status = run.get("status")
            finished = run.get("finished_at")
            if status not in TERMINAL:
                keep_ids.add(run["task_id"])
                continue
            if not self.valid_finished_at(finished):
                keep_ids.add(run["task_id"])
                continue
            if finished >= cutoff:
                keep_ids.add(run["task_id"])
            if self._is_full_success(run):
                successful.append(run)

        successful.sort(key=lambda run: run.get("finished_at") or 0, reverse=True)
        for run in successful[: self.keep_success_runs]:
            keep_ids.add(run["task_id"])

        progress = record.get("progress") or {}
        baseline_start = progress.get("source_commit")
        baseline_skill = (progress.get("skill_snapshot") or {}).get("snapshot_id")
        if baseline_start:
            for run in successful:
                meta = run.get("meta") or {}
                if meta.get("start_snapshot") != baseline_start:
                    continue
                if baseline_skill and meta.get("skill_snapshot_id") != baseline_skill:
                    continue
                keep_ids.add(run["task_id"])
                break

        keep_oids = self._progress_oids(record)
        for run in runs:
            if run.get("task_id") in keep_ids:
                keep_oids |= self._pinned_oids(run)
        return keep_ids, keep_oids

    async def config_keep_for(
        self,
        account_id: str,
        owner_user_id: str,
        compile_name: str,
        cutoff: float,
    ) -> tuple[set[str], set[str]]:
        key = (account_id, owner_user_id, compile_name)
        cached = self._config_keep_cache.get(key)
        if cached is not None:
            return cached
        record = None
        async for _, _, candidate in self._store.list_configs(
            account_id=account_id,
            user_id=owner_user_id,
            compile_name=compile_name,
            limit=1,
        ):
            record = candidate
            break
        if record is None:
            result = (set(), set())
        else:
            runs = await self._store.list_runs(
                account_id, owner_user_id, compile_name
            )
            result = self.config_keep(record, runs, cutoff)
        self._config_keep_cache[key] = result
        return result

    async def account_keep(self, account_id: str, *, fresh: bool = False) -> set[str]:
        """Pin each configuration's incremental baseline without reading run history."""
        cached = self._account_keep_cache.get(account_id)
        if cached is not None and not fresh:
            return cached
        oids: set[str] = set()
        async for _, _, record in self._store.list_configs(account_id=account_id):
            oids |= self._progress_oids(record)
        self._account_keep_cache[account_id] = oids
        return oids

    async def delete_run_snapshots(
        self,
        account_id: str,
        owner_user_id: str,
        run: Mapping[str, Any],
        keep_oids: set[str],
        *,
        own_task_id: Optional[str] = None,
    ) -> bool:
        """Return False while a ref tip pins a snapshot or a read needs a retry."""
        meta = run.get("meta") or {}
        delete_oids = self.snapshot_oids(run) - keep_oids
        base_oid = meta.get("base_snapshot")
        if base_oid and base_oid not in keep_oids:
            delete_oids.add(base_oid)
        # An unchanged Skill reuses an earlier output; reclaim it once no kept run reads it.
        skill_oid = meta.get("skill_snapshot_id")
        if skill_oid and skill_oid not in keep_oids:
            delete_oids.add(skill_oid)
        if not delete_oids:
            return True
        task_id = run.get("task_id")
        if not task_id:
            logger.warning(
                "Compile snapshot cleanup skipped account=%s run without task_id",
                account_id,
            )
            return True
        ctx = self._snapshot_ctx(account_id, owner_user_id)
        # Shared start/finish/base may be created by an earlier Compile run.
        # Callers that pass own_task_id reclaim only commits this task created.
        owned_oids: set[str] = set()
        for oid in delete_oids:
            owned = await self._owned_commit(oid, ctx, own_task_id)
            if owned is None:
                return False
            if owned:
                owned_oids.add(oid)
        if not owned_oids:
            return True
        logger.info(
            "Compile snapshot cleanup reclaiming account=%s task=%s oids=%s",
            account_id,
            task_id,
            sorted(owned_oids),
        )
        try:
            await self._fs.delete_snapshots(
                commit_ids=sorted(owned_oids), dry_run=False, ctx=ctx
            )
            return True
        except AGFSNotFoundError:
            pass
        except AGFSRefTipError:
            pass  # Fall through to per-oid deletes so only the ref tip stays.
        except Exception as exc:
            logger.warning(
                "Compile snapshot cleanup retrying account=%s task=%s error_type=%s",
                account_id,
                task_id,
                type(exc).__name__,
            )
        # Permanent failures (Skill path, stale oid) drop only that oid.
        deferred = False
        for oid in sorted(owned_oids):
            try:
                await self._fs.delete_snapshots(commit_ids=[oid], dry_run=False, ctx=ctx)
            except AGFSNotFoundError:
                continue
            except AGFSRefTipError as exc:
                # A ref tip becomes deletable once a newer commit moves the ref.
                logger.info(
                    "Compile snapshot cleanup deferred oid=%s account=%s task=%s "
                    "error_type=%s",
                    oid,
                    account_id,
                    task_id,
                    type(exc).__name__,
                )
                deferred = True
            except (AGFSInvalidOperationError, InvalidArgumentError) as exc:
                logger.info(
                    "Compile snapshot cleanup dropped oid=%s account=%s task=%s "
                    "error_type=%s",
                    oid,
                    account_id,
                    task_id,
                    type(exc).__name__,
                )
            except Exception as exc:
                logger.warning(
                    "Compile snapshot cleanup retrying oid=%s account=%s task=%s "
                    "error_type=%s",
                    oid,
                    account_id,
                    task_id,
                    type(exc).__name__,
                )
                return False
        return not deferred

    @staticmethod
    def snapshot_gc_path(account_id: str, user_id: str) -> str:
        digest = hashlib.sha256(user_id.encode()).hexdigest()
        return f"/local/{account_id}/_system/compile/snapshot_gc/{digest}.json"

    async def _read_tombstone(self, path: str) -> Optional[dict]:
        try:
            raw = await self._fs._async_agfs.read(path)
        except (AGFSNotFoundError, FileNotFoundError):
            return None
        try:
            payload = json.loads(
                raw.decode("utf-8") if isinstance(raw, bytes) else raw
            )
        except (TypeError, ValueError):
            return None
        return payload if isinstance(payload, dict) else None

    async def _write_tombstone(self, path: str, payload: dict) -> None:
        agfs = self._fs._async_agfs
        await agfs.ensure_parent_dirs(path)
        await agfs.write(path, json.dumps(payload, ensure_ascii=False).encode())

    async def _remove_tombstone(self, path: str) -> None:
        try:
            await self._fs._async_agfs.rm(path)
        except (AGFSNotFoundError, FileNotFoundError):
            return

    async def _load_tombstone(self, account_id: str, user_id: str) -> Optional[dict]:
        store = self._snapshot_gc_store()
        if store is not None:
            return await store.get_snapshot_gc(account_id, user_id)
        return await self._read_tombstone(self.snapshot_gc_path(account_id, user_id))

    async def _save_tombstone(
        self, account_id: str, user_id: str, payload: dict
    ) -> None:
        store = self._snapshot_gc_store()
        if store is not None:
            await store.save_snapshot_gc(account_id, user_id, payload)
        else:
            await self._write_tombstone(
                self.snapshot_gc_path(account_id, user_id), payload
            )

    async def _delete_tombstone(self, account_id: str, user_id: str) -> None:
        store = self._snapshot_gc_store()
        if store is not None:
            await store.delete_snapshot_gc(account_id, user_id)
        else:
            await self._remove_tombstone(self.snapshot_gc_path(account_id, user_id))

    async def _iter_tombstones(
        self, limit: int
    ) -> AsyncIterator[tuple[str, str, dict]]:
        store = self._snapshot_gc_store()
        if store is not None:
            for account_id, user_id, payload in await store.iter_snapshot_gc(limit):
                yield account_id, user_id, payload
            return
        agfs = self._fs._async_agfs
        try:
            accounts = await agfs.ls("/local")
        except (AGFSNotFoundError, FileNotFoundError):
            return
        account_ids = sorted(
            str(entry.get("name") or "")
            for entry in accounts
            if entry.get("isDir", entry.get("is_dir", False))
            and entry.get("name")
            and entry.get("name") != "_system"
        )
        cursor = self._tombstone_cursor
        start = 0
        if cursor and cursor[0] in account_ids:
            start = account_ids.index(cursor[0])
        else:
            cursor = None
        # Walk from after the previous round's last record and wrap once, so a waiting
        # tombstone is skipped next round without listing every account first.
        walk = [(account_id, None) for account_id in account_ids[start:]]
        if cursor is not None:
            walk = [(cursor[0], "after")] + walk[1:] + [
                (account_id, None) for account_id in account_ids[:start]
            ] + [(cursor[0], "before")]
        listed: dict[str, list[str]] = {}
        processed = 0
        self._tombstone_cursor = None
        for account_id, side in walk:
            if account_id not in listed:
                try:
                    entries = await agfs.ls(
                        f"/local/{account_id}/_system/compile/snapshot_gc"
                    )
                except (AGFSNotFoundError, FileNotFoundError):
                    entries = []
                listed[account_id] = sorted(
                    str(entry.get("name") or "")
                    for entry in entries
                    if str(entry.get("name") or "").endswith(".json")
                    and not entry.get("isDir", entry.get("is_dir", False))
                )
            names = listed[account_id]
            if side:
                cut = bisect_right(names, cursor[1])
                names = names[cut:] if side == "after" else names[:cut]
            for name in names:
                if processed >= limit:
                    return
                payload = await self._read_tombstone(
                    f"/local/{account_id}/_system/compile/snapshot_gc/{name}"
                )
                if not payload:
                    continue
                processed += 1
                self._tombstone_cursor = (account_id, name)
                yield (
                    account_id,
                    str(payload.get("user_id") or account_id),
                    payload,
                )

    async def cleanup_tombstones(self, limit: int) -> int:
        processed = 0
        async for account_id, user_id, payload in self._iter_tombstones(limit):
            pending = {
                str(oid): [str(task_id) for task_id in task_ids]
                for oid, task_ids in (payload.get("pending") or {}).items()
                if oid and task_ids
            }
            oids = {oid for oid in (payload.get("oids") or []) if oid}
            if not oids and not pending:
                await self._delete_tombstone(account_id, user_id)
                processed += 1
                continue
            keep_oids = await self.account_keep(account_id)
            # Outputs another configuration still reads wait here for a later drain.
            held = {oid for oid in oids if oid in keep_oids}
            oids = {oid for oid in oids if oid not in keep_oids}
            ctx = self._snapshot_ctx(account_id, user_id)
            # Re-check ownership for snapshots whose metadata was unreadable.
            retry_pending: dict[str, list[str]] = {}
            for oid, task_ids in pending.items():
                if oid in oids:
                    continue
                message = await self._commit_message(oid, ctx)
                if message is None:
                    if oid not in keep_oids:
                        retry_pending[oid] = task_ids
                elif any(
                    self._is_compile_commit(message, task_id) for task_id in task_ids
                ):
                    (held if oid in keep_oids else oids).add(oid)
            oids = sorted(oids)
            if not oids and not retry_pending and not held:
                await self._delete_tombstone(account_id, user_id)
                processed += 1
                continue
            retry_oids: list[str] = []
            for start in range(0, len(oids), SNAPSHOT_GC_BATCH):
                batch = oids[start : start + SNAPSHOT_GC_BATCH]
                try:
                    await self._fs.delete_snapshots(
                        commit_ids=batch, dry_run=False, ctx=ctx
                    )
                    continue
                except AGFSNotFoundError:
                    # The batch is already gone; nothing left to reclaim.
                    pass
                except AGFSRefTipError:
                    pass  # Fall through to per-oid deletes so only the ref tip stays.
                except Exception as exc:
                    logger.warning(
                        "Compile snapshot tombstone batch retry account=%s user=%s "
                        "error_type=%s",
                        account_id,
                        user_id,
                        type(exc).__name__,
                    )
                # A Skill commit can never be removed through the generic
                # snapshot API. Drop only that oid so one permanent failure
                # cannot pin the rest of the tombstone.
                for index, oid in enumerate(batch):
                    try:
                        await self._fs.delete_snapshots(
                            commit_ids=[oid], dry_run=False, ctx=ctx
                        )
                    except AGFSNotFoundError:
                        continue
                    except AGFSRefTipError as exc:
                        # A ref tip becomes deletable once a newer commit moves the ref.
                        logger.info(
                            "Compile snapshot tombstone deferred oid=%s account=%s "
                            "user=%s error_type=%s",
                            oid,
                            account_id,
                            user_id,
                            type(exc).__name__,
                        )
                        retry_oids.append(oid)
                    except (AGFSInvalidOperationError, InvalidArgumentError) as exc:
                        logger.info(
                            "Compile snapshot tombstone dropped oid=%s account=%s "
                            "user=%s error_type=%s",
                            oid,
                            account_id,
                            user_id,
                            type(exc).__name__,
                        )
                    except Exception as exc:
                        logger.warning(
                            "Compile snapshot tombstone retry oid=%s account=%s "
                            "user=%s error_type=%s",
                            oid,
                            account_id,
                            user_id,
                            type(exc).__name__,
                        )
                        retry_oids.extend(batch[index:])
                        retry_oids.extend(oids[start + SNAPSHOT_GC_BATCH :])
                        break
                else:
                    continue
                break
            if not retry_oids and not retry_pending and not held:
                await self._delete_tombstone(account_id, user_id)
            else:
                payload["oids"] = sorted({*retry_oids, *held})
                payload["pending"] = retry_pending
                if retry_oids or retry_pending:
                    payload["attempts"] = int(payload.get("attempts") or 0) + 1
                    payload["last_error_at"] = time.time()
                await self._save_tombstone(account_id, user_id, payload)
            processed += 1
        return processed

    async def record_user_snapshot_gc(self, account_id: str, user_id: str) -> None:
        """Persist snapshots owned by a deleted user without touching live references."""
        ctx = self._snapshot_ctx(account_id, user_id)
        candidates: dict[str, set[str]] = {}
        keep_oids: set[str] = set()
        async for _, name, record in self._store.list_configs(account_id=account_id):
            owner = record["execution_context"]["owner_user_id"]
            if owner != user_id:
                # Other owners' runs are not scanned; protect only their baselines.
                keep_oids |= self._progress_oids(record)
                continue
            runs = await self._store.list_runs(account_id, owner, name)
            for run in runs:
                if self.touches_skill(run.get("params") or {}):
                    continue
                task_id = run.get("task_id")
                if not task_id:
                    continue
                run_oids = self.snapshot_oids(run)
                skill_oid = (run.get("meta") or {}).get("skill_snapshot_id")
                if skill_oid:
                    run_oids.discard(skill_oid)
                for oid in run_oids:
                    candidates.setdefault(oid, set()).add(task_id)
        delete_oids: set[str] = set()
        pending: dict[str, list[str]] = {}
        for oid, task_ids in candidates.items():
            message = await self._commit_message(oid, ctx)
            if message is None:
                pending[oid] = sorted(task_ids)
            elif any(self._is_compile_commit(message, task_id) for task_id in task_ids):
                delete_oids.add(oid)
        existing = await self._load_tombstone(account_id, user_id)
        if existing:
            delete_oids |= {oid for oid in (existing.get("oids") or []) if oid}
            for oid, task_ids in (existing.get("pending") or {}).items():
                if oid and task_ids:
                    pending.setdefault(str(oid), []).extend(
                        str(task_id) for task_id in task_ids
                    )
        # Outputs another configuration still reads stay listed for the drain to reclaim later.
        oids = delete_oids
        # Verified snapshots no longer need a pending re-check.
        pending = {
            oid: list(dict.fromkeys(task_ids))
            for oid, task_ids in pending.items()
            if oid not in oids
        }
        if not oids and not pending:
            if existing:
                await self._delete_tombstone(account_id, user_id)
            return
        await self._save_tombstone(
            account_id,
            user_id,
            {
                "account_id": account_id,
                "user_id": user_id,
                "oids": sorted(oids),
                "pending": pending,
                "created_at": time.time(),
                "attempts": 0,
            },
        )
        logger.info(
            "Compile snapshot cleanup queued user snapshots account=%s user=%s "
            "oids=%s pending=%s",
            account_id,
            user_id,
            sorted(oids),
            sorted(pending),
        )

    async def record_task_snapshot_gc(
        self, account_id: str, user_id: str, task_id: str, oids: Iterable[str]
    ) -> None:
        """Queue one-off task snapshots for the tombstone drain to retry."""
        existing = await self._load_tombstone(account_id, user_id) or {}
        pending: dict[str, list[str]] = {
            str(oid): [str(task) for task in task_ids]
            for oid, task_ids in (existing.get("pending") or {}).items()
        }
        for oid in oids:
            if oid and task_id not in pending.setdefault(str(oid), []):
                pending[str(oid)].append(task_id)
        if pending:
            await self._save_tombstone(
                account_id,
                user_id,
                {**existing, "account_id": account_id, "user_id": user_id, "pending": pending},
            )
