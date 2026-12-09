# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Queue consumer that owns one durable asynchronous reindex request."""

from __future__ import annotations

import asyncio
import json
from typing import Any, Dict, Optional

from openviking.observability.log_safety import short_hash
from openviking.observability.reporting.token_sources import bind_dashboard_token_source_type
from openviking.server.error_mapping import mapped_error_result
from openviking.server.identity import RequestContext, Role
from openviking.service.index_repair_runtime import load_repair_attempt
from openviking.service.index_repair_scheduler import RepairLeaseLost, retry_delay
from openviking.service.index_repair_store import (
    RepairBlocked,
    RepairObsolete,
    RepairStatus,
    RepairUpdate,
)
from openviking.service.task_tracker import TaskStatus, get_task_tracker
from openviking.service.task_work_index import bind_task_context_from_message, extract_task_metadata
from openviking.storage.pathlock_recovery import adopt_or_reacquire, prepare_handoff_retry
from openviking.storage.pathlock_transfer import PathLockGuard
from openviking.storage.queuefs.named_queue import DequeueHandlerBase
from openviking.storage.queuefs.process_result import ProcessResult
from openviking.storage.queuefs.reindex_msg import ReindexMsg
from openviking.telemetry import (
    OperationTelemetry,
    bind_telemetry,
    register_telemetry,
    resolve_telemetry,
    unregister_telemetry,
)
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils import get_logger

logger = get_logger(__name__)


class ReindexProcessor(DequeueHandlerBase):
    def __init__(self, viking_fs: Any) -> None:
        self._viking_fs = viking_fs

    @staticmethod
    def _ctx(msg: ReindexMsg) -> RequestContext:
        return RequestContext(
            user=UserIdentifier(account_id=msg.account_id, user_id=msg.user_id),
            role=Role(msg.role),
            group_ids=tuple(msg.group_ids),
            actor_peer_id=msg.actor_peer_id,
            bypass_acl=msg.bypass_acl,
        )

    async def _adopt_or_reacquire(
        self, msg: ReindexMsg, ctx: RequestContext, repair_item=None
    ) -> Dict[str, Any]:
        agfs = self._viking_fs._async_agfs
        lock_uri = (
            repair_item.snapshot["semantic_parent"]["uri"]
            if repair_item is not None and repair_item.snapshot.get("semantic_parent")
            else msg.uri
        )
        if msg.lock_handoff is not None:

            async def requests():
                stat = await self._viking_fs.stat(msg.uri, ctx=ctx, skip_count=True)
                kind = (
                    "tree"
                    if lock_uri != msg.uri or stat.get("isDir", stat.get("is_dir"))
                    else "exact"
                )
                return [{"path": self._viking_fs._uri_to_path(lock_uri, ctx=ctx), "kind": kind}]

            return await adopt_or_reacquire(
                agfs, msg.lock_handoff, ctx=ctx, fallback_requests=requests
            )
        stat = await self._viking_fs.stat(msg.uri, ctx=ctx, skip_count=True)
        acquire = (
            agfs.pathlock_acquire_tree
            if lock_uri != msg.uri or stat.get("isDir", stat.get("is_dir"))
            else agfs.pathlock_acquire_exact
        )
        return await acquire(self._viking_fs._uri_to_path(lock_uri, ctx=ctx))

    async def _requeue_lock_handoff(self, msg: ReindexMsg, exc: Exception) -> bool:
        payload = await prepare_handoff_retry(msg, exc, queue="Reindex")
        if payload is None:
            return False

        from openviking.storage.queuefs import get_queue_manager

        queue_manager = get_queue_manager()
        await queue_manager.enqueue(queue_manager.REINDEX, payload)
        logger.info(
            "Requeued task %s after lock handoff failure: %s",
            short_hash(str(msg.task_id)),
            type(exc).__name__,
        )
        return True

    async def on_dequeue(self, data: Optional[Dict[str, Any]]) -> ProcessResult:
        if not data:
            return ProcessResult.success()
        with bind_task_context_from_message(data):
            return await self._on_dequeue_bound(data)

    async def _on_dequeue_bound(self, data: Dict[str, Any]) -> ProcessResult:
        payload = data.get("data", data)
        if isinstance(payload, str):
            payload = json.loads(payload)
        msg = ReindexMsg.from_dict(payload)
        ctx = self._ctx(msg)
        tracker = get_task_tracker()
        repair_item = None
        repair_store = None
        if msg.repair_context is not None:
            from openviking.server.dependencies import get_service

            repair_store = get_service().index_repair_store
            try:
                repair_item = await load_repair_attempt(
                    repair_store,
                    msg.repair_context,
                    account_id=ctx.account_id,
                    task_id=msg.task_id,
                )
            except RepairLeaseLost:
                # A superseded delivery cannot execute or close the newer generation.
                return ProcessResult.success({"skipped": True})
        task = await tracker.get(
            msg.task_id,
            account_id=ctx.account_id,
            user_id=ctx.user.user_id,
        )
        if task is not None and task.status in {
            TaskStatus.COMPLETED,
            TaskStatus.FAILED,
            TaskStatus.CANCELLED,
        }:
            unregister_telemetry(msg.telemetry_id or "")
            return ProcessResult.success()
        lock_guard = PathLockGuard(self._viking_fs._async_agfs)
        try:
            await lock_guard.acquire(
                lambda: (
                    self._adopt_or_reacquire(msg, ctx, repair_item)
                    if repair_item is not None
                    else self._adopt_or_reacquire(msg, ctx)
                )
            )
        except asyncio.CancelledError:
            await lock_guard.close()
            raise
        except Exception as exc:
            if await self._requeue_lock_handoff(msg, exc):
                return ProcessResult.requeued()
            await tracker.fail(
                msg.task_id,
                f"Invalid lock_handoff: {exc}",
                account_id=ctx.account_id,
                user_id=ctx.user.user_id,
            )
            unregister_telemetry(msg.telemetry_id or "")
            return ProcessResult.failed(f"Invalid lock_handoff: {exc}")

        telemetry_id = msg.telemetry_id or ""
        telemetry = resolve_telemetry(telemetry_id) if telemetry_id else None
        if telemetry is None:
            telemetry = OperationTelemetry(operation="reindex_job", enabled=True)
            if telemetry_id:
                telemetry.telemetry_id = telemetry_id
            else:
                telemetry_id = telemetry.telemetry_id
            register_telemetry(telemetry)
        try:
            if repair_item is not None:
                if await repair_store.start_attempt(repair_item) is not RepairUpdate.APPLIED:
                    return ProcessResult.success({"skipped": True})
            await tracker.start(
                msg.task_id, account_id=ctx.account_id, user_id=ctx.user.user_id, stage="queued"
            )
            from openviking.service.reindex_executor import ReindexExecutor

            executor = ReindexExecutor()
            with bind_telemetry(telemetry), bind_dashboard_token_source_type("reindex"):
                # Share ownership state so even argument/initialization failures
                # release the lease once, while handoff clears both references.
                result = await executor._run(
                    uri=msg.uri,
                    object_type=msg.object_type,
                    mode=msg.mode,
                    force=msg.force,
                    recursive=msg.recursive,
                    ingest_options=executor._resolve_ingest_options(
                        mode=msg.mode, tags=msg.tags, tag_mode=msg.tag_mode
                    ),
                    ctx=ctx,
                    lease_guard=lock_guard,
                    **({"repair_item": repair_item} if repair_item is not None else {}),
                )
            metadata = extract_task_metadata(data)
            await tracker.wait_for_task_work(
                msg.task_id,
                exclude_work_id=metadata.work_id if metadata is not None else None,
            )
            await tracker.complete(
                msg.task_id, result, account_id=ctx.account_id, user_id=ctx.user.user_id
            )
            return ProcessResult.success()
        except Exception as exc:
            if repair_item is not None:
                from openviking.server.dependencies import get_service

                status = (
                    RepairStatus.BLOCKED
                    if isinstance(exc, RepairBlocked)
                    else RepairStatus.OBSOLETE
                    if isinstance(exc, RepairObsolete)
                    else RepairStatus.RETRY_WAIT
                )
                await repair_store.finish_attempt(
                    repair_item,
                    status=status,
                    reason=exc.reason
                    if isinstance(exc, RepairBlocked)
                    else (
                        "source_superseded" if isinstance(exc, RepairObsolete) else "attempt_failed"
                    ),
                    retry_seconds=retry_delay(repair_item, get_service()._config.index_repair)
                    if status is RepairStatus.RETRY_WAIT
                    else 0,
                )
            await tracker.fail(
                msg.task_id,
                str(exc),
                account_id=ctx.account_id,
                user_id=ctx.user.user_id,
                result=mapped_error_result(exc),
            )
            return ProcessResult.failed(str(exc))
        finally:
            await lock_guard.close()
            unregister_telemetry(telemetry_id)

    async def on_cancelled(self, data: Optional[Dict[str, Any]]) -> ProcessResult:
        """Release the root lock handoff before QueueFS ACKs cancelled work."""
        try:
            payload = data.get("data", data) if isinstance(data, dict) else data
            if isinstance(payload, str):
                payload = json.loads(payload)
            msg = ReindexMsg.from_dict(payload)
        except (json.JSONDecodeError, TypeError, ValueError) as exc:
            return ProcessResult.failed(str(exc))

        if msg.lock_handoff is not None:
            lock_guard = PathLockGuard(self._viking_fs._async_agfs)
            try:
                await lock_guard.adopt(msg.lock_handoff)
            except Exception as exc:
                logger.info("Failed to release cancelled lock handoff: %s", type(exc).__name__)
            finally:
                await lock_guard.close()
        return ProcessResult.cancelled()
