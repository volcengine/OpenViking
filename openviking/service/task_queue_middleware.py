# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Bridge QueueFS lifecycle events to Store-authoritative Task Work."""

import asyncio
from contextlib import ExitStack
from typing import TYPE_CHECKING
from uuid import uuid4

from openviking.service.task_execution import (
    StaleTaskExecution,
    WorkExecution,
    bind_work_execution,
)
from openviking.service.task_store import (
    StoreOperationCode,
    StoreOperationResult,
    WorkRegistration,
)
from openviking.service.task_tracker_concurrency import KeyedAsyncLockPool, run_to_completion
from openviking.service.task_work_index import (
    TaskWorkRejected,
    bind_task_context,
    extract_task_metadata,
    prepare_task_payload,
    record_enqueued_work,
)
from openviking.storage.internal_http import InternalServiceError
from openviking.storage.queuefs.process_result import ProcessOutcome, ProcessResult
from openviking.storage.queuefs.queue_middleware import (
    ClearContext,
    ClearNext,
    EnqueueContext,
    EnqueueNext,
    ProcessContext,
    ProcessNext,
    QueueMiddleware,
)

if TYPE_CHECKING:
    from openviking.service.task_tracker import TaskTracker
    from openviking.service.task_work_index import QueueTaskMetadata


class TaskWorkQueueMiddleware(QueueMiddleware):
    """Map tracked queue deliveries to semantic TaskTracker operations."""

    def __init__(self) -> None:
        self._enqueue_locks = KeyedAsyncLockPool()

    @property
    def _tracker(self) -> "TaskTracker":
        from openviking.service.task_tracker import get_task_tracker

        return get_task_tracker()

    async def enqueue(self, ctx: EnqueueContext, call_next: EnqueueNext) -> str:
        if not isinstance(ctx.payload, dict):
            return await call_next(ctx)
        ctx.payload, metadata = prepare_task_payload(ctx.payload)
        ctx.work_id = metadata.work_id if metadata is not None else None
        if metadata is None:
            return await call_next(ctx)
        if not metadata.account_id or not metadata.user_id:
            raise TaskWorkRejected(f"Task {metadata.task_id} work is missing owner metadata")

        key = (metadata.account_id, metadata.user_id, metadata.task_id, metadata.work_id)
        async with self._enqueue_locks.acquire(key):
            return await self._enqueue_registered(ctx, call_next, metadata)

    async def _enqueue_registered(
        self,
        ctx: EnqueueContext,
        call_next: EnqueueNext,
        metadata: "QueueTaskMetadata",
    ) -> str:
        registration = WorkRegistration.REJECTED

        async def register() -> None:
            nonlocal registration
            registration = await self._tracker.register_work(
                metadata.task_id,
                metadata.work_id,
                ctx.queue,
                account_id=metadata.account_id,
                user_id=metadata.user_id,
            )

        try:
            await run_to_completion(register)
            if registration is WorkRegistration.REJECTED:
                raise TaskWorkRejected(
                    f"Task {metadata.task_id} is unavailable; rejected work for {ctx.queue}"
                )
            message_id = await call_next(ctx)
        except BaseException as exc:
            if ctx.committed:
                record_enqueued_work(ctx.queue, metadata.work_id)
            elif registration is WorkRegistration.CREATED and not ctx.payload.get(
                "_task_recoverable_publish"
            ):
                if isinstance(exc, asyncio.CancelledError):
                    await run_to_completion(
                        lambda: self._tracker.discard_work(
                            metadata.task_id,
                            metadata.work_id,
                            account_id=metadata.account_id,
                            user_id=metadata.user_id,
                        )
                    )
                else:
                    failure_message = str(exc) or type(exc).__name__
                    await run_to_completion(
                        lambda: self._tracker.mark_work_failed(
                            metadata.task_id,
                            metadata.work_id,
                            failure_message,
                            account_id=metadata.account_id,
                            user_id=metadata.user_id,
                        )
                    )
                    record_enqueued_work(ctx.queue, metadata.work_id)
            # Existing Work may still own a delivery; leave its outcome to
            # the consumer rather than changing it on an enqueue failure.
            raise

        if ctx.committed:
            record_enqueued_work(ctx.queue, metadata.work_id)
        elif registration is WorkRegistration.CREATED:
            await run_to_completion(
                lambda: self._tracker.discard_work(
                    metadata.task_id,
                    metadata.work_id,
                    account_id=metadata.account_id,
                    user_id=metadata.user_id,
                )
            )
        return message_id

    async def process(self, ctx: ProcessContext, call_next: ProcessNext) -> ProcessResult:
        with ExitStack() as execution_scope:
            try:
                return await self._process(ctx, call_next, execution_scope)
            except StaleTaskExecution:
                # 只有当前 Redis owner 能退回原消息；旧回执由 QueueFS 拒绝。
                await ctx.ensure_current()
                return ProcessResult.retry()

    async def _process(
        self, ctx: ProcessContext, call_next: ProcessNext, execution_scope: ExitStack
    ) -> ProcessResult:
        metadata = extract_task_metadata(ctx.message)
        if metadata is None:
            return await call_next(ctx)
        if not metadata.account_id or not metadata.user_id:
            raise TaskWorkRejected(f"Task {metadata.task_id} work is missing owner metadata")

        owner = {"account_id": metadata.account_id, "user_id": metadata.user_id}
        # 本地队列没有 Redis 回执，但每次执行仍需独立的 SQL 领取身份。
        delivery_token = ctx.message.get("delivery_token") or str(uuid4())
        started: StoreOperationResult | None = None
        registering = False
        handler_raised = False
        execution_bound = False

        def bind_execution() -> None:
            nonlocal execution_bound
            if (
                started is not None
                and started.delivery_generation is not None
                and not execution_bound
            ):
                execution_scope.enter_context(
                    bind_work_execution(
                        WorkExecution(
                            metadata.task_id,
                            metadata.work_id,
                            metadata.account_id,
                            metadata.user_id,
                            started.delivery_generation,
                            delivery_token,
                        )
                    )
                )
                execution_bound = True

        async def start() -> None:
            nonlocal started
            try:
                started = await self._tracker.start_work(
                    metadata.task_id,
                    metadata.work_id,
                    queue_name=ctx.queue,
                    delivery_token=delivery_token,
                    **owner,
                )
            except InternalServiceError as exc:
                if not exc.outcome_unknown:
                    raise
                # 查询原领取，不能重新发送结果未知的写请求。
                try:
                    work = await self._tracker._store.get_work(
                        metadata.task_id, metadata.work_id, **owner
                    )
                except InternalServiceError:
                    raise exc from None
                if (
                    work is None
                    or not work.is_open()
                    or work.delivery_token != delivery_token
                ):
                    raise
                started = StoreOperationResult.applied(delivery_generation=work.delivery_generation)

        try:
            # Keep the admission result even if cancellation arrives during its commit.
            await run_to_completion(start)
            assert started is not None
            if not started.is_applied:
                if started.code in (
                    StoreOperationCode.ALREADY_CANCELLED,
                    StoreOperationCode.NOT_FOUND,
                ):
                    await self._tracker.settle_work(metadata.task_id, metadata.work_id, **owner)
                    return ProcessResult.cancelled()
                if started.code is StoreOperationCode.ALREADY_TERMINAL:
                    await self._tracker.settle_work(metadata.task_id, metadata.work_id, **owner)
                    return ProcessResult.success()
                if started.code is StoreOperationCode.WORK_NOT_OPEN:
                    return ProcessResult.success()
                raise TaskWorkRejected(started.message or started.code.value)
            if started.delivery_generation is not None:
                bind_execution()
                # 覆盖在 SQL 领取前后暂停的旧进程，启动业务前复查原回执。
                await ctx.ensure_current()
            if await self._tracker.is_cancelling(metadata.task_id, **owner):
                # 已执行的 Work 需用新领取身份清理，不能再进入业务 Handler。
                result = await ctx.cancel()
                await self._persist_result(metadata, result)
                return result
            enqueued_work: list[tuple[str, str]] = []
            registering = True
            await self._tracker.register_running_task(
                metadata.task_id, work_id=metadata.work_id, **owner
            )
            with bind_task_context(
                metadata.task_id,
                metadata.account_id,
                metadata.user_id,
                enqueued_work=enqueued_work,
                work_id=metadata.work_id,
                task_type=metadata.task_type,
                mode=metadata.mode,
            ):
                try:
                    result = await call_next(ctx)
                except asyncio.CancelledError:
                    if not await self._tracker.is_cancelling(metadata.task_id, **owner):
                        raise
                    result = ProcessResult.cancelled()
                except Exception as exc:
                    handler_raised = True
                    await self._tracker.record_work_error(
                        metadata.task_id,
                        metadata.work_id,
                        str(exc) or type(exc).__name__,
                        **owner,
                    )
                    raise
            await self._persist_result(metadata, result)
            return result
        except StaleTaskExecution:
            raise
        except InternalServiceError as exc:
            if started is None and exc.outcome_unknown:
                # 尚未执行 Handler，可以交还原投递；下一领取核对持久状态。
                await ctx.ensure_current()
                return ProcessResult.retry()
            raise
        except BaseException:
            # Unhandled handler exceptions keep Work open with its diagnostic error.
            # Release admitted Work only for other unsettled interruptions.
            if started is not None and started.is_applied and not handler_raised:
                bind_execution()
                try:
                    await run_to_completion(
                        lambda: self._tracker.mark_work_requeued(
                            metadata.task_id, metadata.work_id, delta=0, **owner
                        )
                    )
                except StaleTaskExecution:
                    pass
            raise
        finally:
            if registering:
                await self._tracker.unregister_running_task(metadata.task_id)

    async def _persist_result(
        self,
        metadata: "QueueTaskMetadata",
        result: ProcessResult,
    ) -> None:
        if result.outcome is ProcessOutcome.FAILED:
            await self._tracker.mark_work_failed(
                metadata.task_id,
                metadata.work_id,
                result.error or "Queue handler failed",
                errors=result.errors,
                account_id=metadata.account_id,
                user_id=metadata.user_id,
            )
        elif result.outcome in (ProcessOutcome.REQUEUED, ProcessOutcome.RETRY):
            await self._tracker.mark_work_requeued(
                metadata.task_id,
                metadata.work_id,
                delta=1,
                account_id=metadata.account_id,
                user_id=metadata.user_id,
            )
        elif isinstance(result.value, dict) and result.value.get("skipped"):
            await self._tracker.discard_work(
                metadata.task_id,
                metadata.work_id,
                account_id=metadata.account_id,
                user_id=metadata.user_id,
            )
        else:
            vector_written = bool(
                isinstance(result.value, dict) and result.value.get("vector_written")
            )
            await self._tracker.mark_work_done(
                metadata.task_id,
                metadata.work_id,
                vector_written=vector_written,
                account_id=metadata.account_id,
                user_id=metadata.user_id,
            )

    async def clear(self, ctx: ClearContext, call_next: ClearNext) -> None:
        tracked = [
            metadata
            for message in ctx.messages
            if (metadata := extract_task_metadata(message)) is not None
            and metadata.account_id
            and metadata.user_id
        ]
        await call_next(ctx)
        if not ctx.committed:
            return
        for metadata in tracked:
            await run_to_completion(
                lambda metadata=metadata: self._tracker.settle_work(
                    metadata.task_id,
                    metadata.work_id,
                    account_id=metadata.account_id,
                    user_id=metadata.user_id,
                    cleared=True,
                )
            )
