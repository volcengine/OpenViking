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
import time
from collections.abc import AsyncIterator, Mapping
from dataclasses import dataclass, field
from typing import Any, Optional, Protocol

from openviking.core.namespace import classify_uri
from openviking.pyagfs.exceptions import AGFSInvalidOperationError, AGFSNotFoundError
from openviking.server.identity import RequestContext, Role
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils import get_logger

logger = get_logger(__name__)

KEEP_SUCCESS_RUNS = 50
SNAPSHOT_GC_BATCH = 100
TERMINAL = frozenset({"completed", "failed", "cancelled"})


@dataclass
class AccountKeep:
    """Retention result for one account, computed once per cleanup tick."""

    configs: dict[tuple[str, str], tuple[set[str], set[str]]] = field(
        default_factory=dict
    )
    oids: set[str] = field(default_factory=set)


class CompileCleanupStore(Protocol):
    """The subset of Compile storage used by snapshot retention."""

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
        self._account_keep_cache: dict[str, AccountKeep] = {}
        self._config_keep_cache: dict[
            tuple[str, str, str], tuple[set[str], set[str]]
        ] = {}

    def reset_caches(self) -> None:
        self._account_keep_cache.clear()
        self._config_keep_cache.clear()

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

    async def account_keep(self, account_id: str, cutoff: float) -> AccountKeep:
        cached = self._account_keep_cache.get(account_id)
        if cached is not None:
            return cached
        account = AccountKeep()
        async for _, name, record in self._store.list_configs(account_id=account_id):
            owner = record["execution_context"]["owner_user_id"]
            key = (account_id, owner, name)
            config_keep = self._config_keep_cache.get(key)
            if config_keep is None:
                runs = await self._store.list_runs(account_id, owner, name)
                config_keep = self.config_keep(record, runs, cutoff)
                self._config_keep_cache[key] = config_keep
            account.configs[(owner, name)] = config_keep
            account.oids |= config_keep[1]
        self._account_keep_cache[account_id] = account
        return account

    async def delete_run_snapshots(
        self,
        account_id: str,
        owner_user_id: str,
        run: Mapping[str, Any],
        keep_oids: set[str],
    ) -> bool:
        delete_oids = self.snapshot_oids(run) - keep_oids
        if not delete_oids:
            return True
        ctx = self._snapshot_ctx(account_id, owner_user_id)
        try:
            await self._fs.delete_snapshots(
                commit_ids=sorted(delete_oids), dry_run=False, ctx=ctx
            )
            return True
        except AGFSNotFoundError:
            pass
        except Exception as exc:
            logger.warning(
                "Compile snapshot cleanup retrying account=%s task=%s error_type=%s",
                account_id,
                run.get("task_id"),
                type(exc).__name__,
            )
        # A branch/tag tip or a stale oid can never be removed through the
        # generic snapshot API. Drop only that oid so one permanent failure
        # cannot retain the expired Run forever.
        for oid in sorted(delete_oids):
            try:
                await self._fs.delete_snapshots(commit_ids=[oid], dry_run=False, ctx=ctx)
            except AGFSNotFoundError:
                continue
            except AGFSInvalidOperationError as exc:
                logger.info(
                    "Compile snapshot cleanup dropped oid=%s account=%s task=%s "
                    "error_type=%s",
                    oid,
                    account_id,
                    run.get("task_id"),
                    type(exc).__name__,
                )
            except Exception as exc:
                logger.warning(
                    "Compile snapshot cleanup retrying oid=%s account=%s task=%s "
                    "error_type=%s",
                    oid,
                    account_id,
                    run.get("task_id"),
                    type(exc).__name__,
                )
                return False
        return True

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

    async def cleanup_tombstones(self, limit: int) -> int:
        agfs = self._fs._async_agfs
        try:
            accounts = await agfs.ls("/local")
        except (AGFSNotFoundError, FileNotFoundError):
            return 0
        processed = 0
        for account_entry in accounts:
            if processed >= limit:
                break
            account_id = str(account_entry.get("name") or "")
            if (
                not account_id
                or account_id == "_system"
                or not account_entry.get("isDir", account_entry.get("is_dir", False))
            ):
                continue
            gc_dir = f"/local/{account_id}/_system/compile/snapshot_gc"
            try:
                entries = await agfs.ls(gc_dir)
            except (AGFSNotFoundError, FileNotFoundError):
                continue
            for entry in entries:
                if processed >= limit:
                    break
                name = str(entry.get("name") or "")
                if not name.endswith(".json") or entry.get(
                    "isDir", entry.get("is_dir", False)
                ):
                    continue
                path = f"{gc_dir}/{name}"
                payload = await self._read_tombstone(path)
                if not payload:
                    continue
                oids = sorted({oid for oid in (payload.get("oids") or []) if oid})
                if not oids:
                    await self._remove_tombstone(path)
                    processed += 1
                    continue
                ctx = self._snapshot_ctx(
                    account_id, str(payload.get("user_id") or account_id)
                )
                retry_oids: list[str] = []
                for start in range(0, len(oids), SNAPSHOT_GC_BATCH):
                    batch = oids[start : start + SNAPSHOT_GC_BATCH]
                    try:
                        await self._fs.delete_snapshots(
                            commit_ids=batch, dry_run=False, ctx=ctx
                        )
                        continue
                    except AGFSNotFoundError:
                        pass
                    except Exception as exc:
                        logger.warning(
                            "Compile snapshot tombstone batch retry path=%s "
                            "error_type=%s",
                            path,
                            type(exc).__name__,
                        )
                    # A branch/tag tip or a Skill commit can never be removed
                    # through the generic snapshot API. Drop only that oid so one
                    # permanent failure cannot pin the rest of the tombstone.
                    for index, oid in enumerate(batch):
                        try:
                            await self._fs.delete_snapshots(
                                commit_ids=[oid], dry_run=False, ctx=ctx
                            )
                        except AGFSNotFoundError:
                            continue
                        except AGFSInvalidOperationError as exc:
                            logger.info(
                                "Compile snapshot tombstone dropped oid=%s path=%s "
                                "error_type=%s",
                                oid,
                                path,
                                type(exc).__name__,
                            )
                        except Exception as exc:
                            logger.warning(
                                "Compile snapshot tombstone retry oid=%s path=%s "
                                "error_type=%s",
                                oid,
                                path,
                                type(exc).__name__,
                            )
                            retry_oids.extend(batch[index:])
                            retry_oids.extend(oids[start + SNAPSHOT_GC_BATCH :])
                            break
                    else:
                        continue
                    break
                if not retry_oids:
                    await self._remove_tombstone(path)
                else:
                    payload["oids"] = sorted(set(retry_oids))
                    payload["attempts"] = int(payload.get("attempts") or 0) + 1
                    payload["last_error_at"] = time.time()
                    await self._write_tombstone(path, payload)
                processed += 1
        return processed

    async def record_user_snapshot_gc(self, account_id: str, user_id: str) -> None:
        """Persist snapshots owned by a deleted user without touching live references."""
        delete_oids: set[str] = set()
        keep_oids: set[str] = set()
        async for _, name, record in self._store.list_configs(account_id=account_id):
            owner = record["execution_context"]["owner_user_id"]
            runs = await self._store.list_runs(account_id, owner, name)
            if owner == user_id:
                for run in runs:
                    if self.touches_skill(run.get("params") or {}):
                        continue
                    delete_oids |= self.snapshot_oids(run)
                if not self.touches_skill(record):
                    delete_oids |= self._progress_oids(record, include_skill=False)
                continue
            keep_oids |= self._progress_oids(record)
            for run in runs:
                keep_oids |= self._pinned_oids(run)
        path = self.snapshot_gc_path(account_id, user_id)
        existing = await self._read_tombstone(path)
        if existing:
            delete_oids |= {oid for oid in (existing.get("oids") or []) if oid}
        oids = delete_oids - keep_oids
        if not oids:
            if existing:
                await self._remove_tombstone(path)
            return
        await self._write_tombstone(
            path,
            {
                "account_id": account_id,
                "user_id": user_id,
                "oids": sorted(oids),
                "created_at": time.time(),
                "attempts": 0,
            },
        )
