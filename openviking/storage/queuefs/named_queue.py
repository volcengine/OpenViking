# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import abc
import asyncio
import json
import math
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime
from functools import partial
from typing import Any, Awaitable, Callable, Dict, List, Optional, Sequence, TypeVar, Union

from openviking.observability.log_safety import short_hash
from openviking.pyagfs import AGFSSyncClientProtocol, AsyncAGFSClient
from openviking.pyagfs.exceptions import AGFSAlreadyExistsError, AGFSNotFoundError
from openviking.service.task_tracker_concurrency import run_to_completion
from openviking.storage.queuefs.message_keys import encode_enqueue, validate_message_keys
from openviking.storage.queuefs.process_result import ProcessOutcome, ProcessResult
from openviking.storage.queuefs.queue_middleware import (
    AckContext,
    ClearContext,
    EnqueueContext,
    EnqueueReceipt,
    ProcessContext,
    QueueMiddleware,
)
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)
_ContextT = TypeVar("_ContextT")
_ResultT = TypeVar("_ResultT")


@dataclass
class QueueError:
    """Error record."""

    timestamp: datetime
    message: str
    data: Optional[Dict[str, Any]] = None


@dataclass
class QueueStatus:
    """Queue status."""

    pending: int = 0
    in_progress: int = 0
    processed: int = 0
    requeue_count: int = 0
    error_count: int = 0
    errors: List[QueueError] = field(default_factory=list)

    @property
    def has_errors(self) -> bool:
        return self.error_count > 0

    @property
    def is_complete(self) -> bool:
        return self.pending == 0 and self.in_progress == 0


class DequeueHandlerBase(abc.ABC):
    """Return a delivery outcome; queue statistics are never updated by handlers."""

    async def on_cancelled(self, data: Optional[Dict[str, Any]]) -> ProcessResult:
        """Discard task work cancelled before its handler starts."""
        return ProcessResult.cancelled()

    @abc.abstractmethod
    async def on_dequeue(self, data: Optional[Dict[str, Any]]) -> ProcessResult:
        """Complete this delivery, or raise to leave it unacknowledged."""
        raise NotImplementedError


class NamedQueue:
    """NamedQueue: Operation class for specific named queue, supports status tracking."""

    MAX_ERRORS = 100

    def __init__(
        self,
        agfs: AGFSSyncClientProtocol,
        mount_point: str,
        name: str,
        dequeue_handler: Optional[DequeueHandlerBase] = None,
        middlewares: Sequence[QueueMiddleware] = (),
    ):
        self.name = name
        self.path = f"{mount_point}/{name}"
        self._agfs = agfs
        self._async_agfs = AsyncAGFSClient(agfs)
        self._dequeue_handler = dequeue_handler
        self._middlewares = tuple(middlewares)
        self._initialized = False
        self._supports_delivery_receipts = None

        # Status tracking
        self._lock = threading.Lock()
        self._processed = 0
        self._requeue_count = 0
        self._error_count = 0
        self._errors: List[QueueError] = []
        self._account_status: Dict[str, QueueStatus] = {}

    @staticmethod
    def _account_id(data: Any) -> str | None:
        from openviking.service.task_work_index import extract_queue_account_id

        return extract_queue_account_id(data)

    async def _run_middleware(
        self,
        operation: str,
        ctx: _ContextT,
        terminal: Callable[[_ContextT], Awaitable[_ResultT]],
    ) -> _ResultT:
        call_next = terminal
        for middleware in reversed(self._middlewares):
            call_next = partial(getattr(middleware, operation), call_next=call_next)
        return await call_next(ctx)

    def set_dequeue_handler(self, handler: Optional[DequeueHandlerBase]) -> None:
        """Bind the consumer after its runtime dependencies are initialized."""
        self._dequeue_handler = handler

    def _record_result(self, result: ProcessResult, data: Dict[str, Any]) -> None:
        if result.outcome is ProcessOutcome.FAILED:
            self._record_error(result.error, data)
            return
        with self._lock:
            # Keep the existing processed count: settled non-error deliveries,
            # including cancellations and successful re-enqueues.
            self._processed += 1
            if result.outcome in (ProcessOutcome.REQUEUED, ProcessOutcome.RETRY):
                self._requeue_count += 1
            account_id = self._account_id(data)
            if account_id is not None:
                status = self._account_status.setdefault(account_id, QueueStatus())
                status.processed += 1
                if result.outcome in (ProcessOutcome.REQUEUED, ProcessOutcome.RETRY):
                    status.requeue_count += 1

    def _record_error(self, error_msg: str, data: Optional[Dict[str, Any]] = None) -> None:
        with self._lock:
            self._error_count += 1
            self._errors.append(
                QueueError(
                    timestamp=datetime.now(),
                    message=error_msg,
                    data=data,
                )
            )
            if len(self._errors) > self.MAX_ERRORS:
                self._errors = self._errors[-self.MAX_ERRORS :]
            account_id = self._account_id(data)
            if account_id is not None:
                status = self._account_status.setdefault(account_id, QueueStatus())
                status.error_count += 1
                status.errors.append(self._errors[-1])
                status.errors = status.errors[-self.MAX_ERRORS :]

    async def get_status(self, account_id: str | None = None) -> QueueStatus:
        """Read runtime status or account counters; QueueManager supplies account Work counts."""
        if account_id is not None:
            with self._lock:
                status = self._account_status.get(account_id, QueueStatus())
                return QueueStatus(
                    processed=status.processed,
                    requeue_count=status.requeue_count,
                    error_count=status.error_count,
                    errors=list(status.errors),
                )
        backend_status = await self._read_backend_status()
        with self._lock:
            return QueueStatus(
                pending=backend_status["pending"],
                in_progress=backend_status["processing"],
                processed=self._processed,
                requeue_count=self._requeue_count,
                error_count=self._error_count,
                errors=list(self._errors),
            )

    def reset_status(self) -> None:
        """Reset status counters."""
        with self._lock:
            self._processed = 0
            self._requeue_count = 0
            self._error_count = 0
            self._errors = []
            for status in self._account_status.values():
                status.processed = status.requeue_count = status.error_count = 0
                status.errors = []

    def has_dequeue_handler(self) -> bool:
        """Check if dequeue handler exists."""
        return self._dequeue_handler is not None

    async def _ensure_initialized(self):
        """Ensure queue directory is created in AGFS."""
        if not self._initialized:
            try:
                await self._async_agfs.mkdir(self.path)
            except (AGFSAlreadyExistsError, FileExistsError):
                pass
            self._initialized = True

    async def enqueue(
        self,
        data: Union[str, Dict[str, Any]],
        *,
        group_key: Optional[str] = None,
        serial_key: Optional[str] = None,
        message_id=None,
        retry_of=None,
    ) -> EnqueueReceipt:
        """Send message to queue (enqueue)."""
        validate_message_keys(group_key, serial_key)
        await self._ensure_initialized()
        ctx = EnqueueContext(
            self.name,
            data,
            group_key=group_key,
            serial_key=serial_key,
            message_id=message_id,
            retry_of=retry_of,
        )
        message_id = await self._run_middleware("enqueue", ctx, self._enqueue)
        return EnqueueReceipt(message_id, ctx.work_id)

    async def _enqueue(self, ctx: EnqueueContext) -> str:
        data = json.dumps(ctx.payload) if isinstance(ctx.payload, dict) else ctx.payload
        payload = data.encode("utf-8")

        async def write_and_commit() -> str:
            if (
                ctx.message_id is not None
                or ctx.group_key is not None
                or ctx.serial_key is not None
            ):
                msg_id, frame = encode_enqueue(
                    payload, ctx.group_key, ctx.serial_key, ctx.message_id, ctx.retry_of
                )

                async def write_frame():
                    try:
                        await self._async_agfs.write(f"{self.path}/enqueue_ext", frame)
                    except (AGFSAlreadyExistsError, FileExistsError):
                        if ctx.message_id is None:
                            raise
                    return True

                if ctx.message_id is not None:
                    from .model_requeue import retry_queue_io

                    # A fresh Work is registered outside this transport call.
                    # Keep it open across uncertain writes of an idempotent frame.
                    await retry_queue_io(write_frame)
                else:
                    await write_frame()
            else:
                msg_id = await self._async_agfs.write(f"{self.path}/enqueue", payload)
            ctx.committed = True
            return msg_id if isinstance(msg_id, str) else str(msg_id)

        # Publish the write result to middleware before propagating cancellation.
        return await run_to_completion(write_and_commit)

    async def ack(
        self, msg_id: str, message: Optional[Dict[str, Any]] = None, *, retry_on_error=False
    ) -> None:
        """Acknowledge successful processing of a message (deletes it from persistent storage).

        Must be called after the dequeue handler finishes processing a message.
        Middleware can provisionally settle application state before deletion.
        If not called (e.g. process crashes), the message will be automatically
        re-queued on the next startup via RecoverStale.
        """
        if not msg_id:
            return

        async def acknowledge():
            await self._run_middleware("ack", AckContext(self.name, msg_id, message), self._ack)
            return True

        if retry_on_error:
            from .model_requeue import retry_queue_io

            await retry_queue_io(acknowledge)
            return
        try:
            await acknowledge()
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.info(
                "Ack failed for %s msg_id=%s: %s",
                short_hash(str(self.name)),
                short_hash(str(msg_id)),
                type(e).__name__,
            )

    async def _ack(self, ctx: AckContext) -> None:
        await self._async_agfs.write(f"{self.path}/ack", ctx.message_id.encode("utf-8"))
        ctx.committed = True

    async def retry(self, msg_id: str) -> None:
        """Return the original delivery to pending after its Work is persisted."""
        if msg_id:
            await self._async_agfs.write(f"{self.path}/retry", msg_id.encode("utf-8"))

    async def settle_dequeued(self, message: Dict[str, Any], result: ProcessResult) -> None:
        msg_id = message.get("id", "")
        if result.outcome is ProcessOutcome.RETRY:
            if result.retry_settlement:
                from .model_requeue import retry_queue_io

                async def retry_delivery():
                    await self.retry(msg_id)
                    return True

                await retry_queue_io(retry_delivery)
            else:
                await self.retry(msg_id)
        elif result.retry_settlement:
            await self.ack(msg_id, message, retry_on_error=True)
        else:
            await self.ack(msg_id, message)

    async def _read_queue_message(self) -> Optional[Dict[str, Any]]:
        """Read and remove one message from the AGFS queue; return parsed dict or None.

        Normalises the various return types AGFSClient.read() may produce.
        """
        content = await self._async_agfs.read(f"{self.path}/dequeue")
        if not content or content == b"{}":
            return None
        if isinstance(content, bytes):
            raw = content
        elif isinstance(content, str):
            raw = content.encode("utf-8")
        elif hasattr(content, "content") and content.content is not None:
            raw = content.content
        else:
            raw = str(content).encode("utf-8")
        return json.loads(raw.decode("utf-8"))

    async def dequeue(self) -> Optional[Dict[str, Any]]:
        """Dequeue and process a message, then ACK or retry its original delivery.

        Flow (at-least-once delivery):
          1. Read from /dequeue  → backend marks message as 'processing' (not deleted yet)
          2. Call on_dequeue()   → actual processing
          3. Settle the result   → ACK deletes it; RETRY returns it to pending

        If the process crashes between steps 1 and 3, the backend's RecoverStale
        on the next startup resets the message back to 'pending' for retry.
        """
        await self._ensure_initialized()
        try:
            data = await self._read_queue_message()
            if data is None:
                return None
            raw_data = data
            if self._dequeue_handler:
                result = await self.process_dequeued(raw_data)
                data = result.value
            else:
                result = ProcessResult.success(data)
            # Middleware persists Work before either native retry or final ACK.
            await self.settle_dequeued(raw_data, result)
            return data
        except Exception as e:
            logger.debug("Dequeue failed for %s: %s", short_hash(str(self.name)), type(e).__name__)
            return None

    async def dequeue_raw(self) -> Optional[Dict[str, Any]]:
        """Get and remove message from queue without invoking the handler."""
        await self._ensure_initialized()
        try:
            return await self._read_queue_message()
        except Exception as e:
            logger.debug(
                "Dequeue raw failed for %s: %s", short_hash(str(self.name)), type(e).__name__
            )
            return None

    async def try_admit(self, data):
        prepare = getattr(self._dequeue_handler, "try_admit", None)
        if prepare is None:
            return None
        try:
            return await prepare(data)
        except Exception as exc:
            from openviking.storage.queuefs.model_requeue import is_permanent_queue_error

            if is_permanent_queue_error(exc):
                return ProcessResult.failed(str(exc))
            # A model-specific I/O outage must not hold the shared dispatcher.
            return False

    async def process_dequeued(self, data: Dict[str, Any]) -> ProcessResult:
        """Process one fetched delivery and settle local status exactly once."""
        handler = self._dequeue_handler
        if handler is None:
            return ProcessResult.success(data)
        from openviking.utils.embedding_admission import (
            bind_embedding_admission,
            embedding_admission_prepared,
        )

        if not embedding_admission_prepared.get():
            admission = await self.try_admit(data)
            if admission is False:
                return ProcessResult.retry(retry_settlement=True)
            with bind_embedding_admission(admission):
                return await self.process_dequeued(data)
        process_started = time.perf_counter()

        async def process(ctx: ProcessContext) -> ProcessResult:
            from openviking.utils.embedding_admission import current_embedding_admission
            from openviking.utils.model_aimd import ModelRecoveryExhausted

            preparation = current_embedding_admission.get()
            if isinstance(preparation, ProcessResult):
                return preparation

            try:
                return self._validate_result(await handler.on_dequeue(ctx.message))
            except ModelRecoveryExhausted as exc:
                return ProcessResult(ProcessOutcome.FAILED, error=str(exc), retry_settlement=True)

        async def cancel() -> ProcessResult:
            return self._validate_result(await handler.on_cancelled(ctx.message))

        ctx = ProcessContext(self.name, data, cancel=cancel)
        try:
            from openviking.utils.model_aimd import offline_model_scope

            with offline_model_scope():
                result = self._validate_result(await self._run_middleware("process", ctx, process))
        except asyncio.CancelledError:
            self._publish_duration(data, process_started, "exception", error_code="CANCELLED")
            raise
        except Exception as exc:
            self._record_error(str(exc), data)
            from openviking.server.error_mapping import map_exception

            mapped = map_exception(exc)
            self._publish_duration(
                data,
                process_started,
                "exception",
                error_code=mapped.code if mapped is not None and mapped.code else "UNKNOWN",
            )
            raise
        self._record_result(result, data)
        error_code: Optional[str] = None
        if result.outcome is ProcessOutcome.FAILED:
            if result.errors:
                from openviking.service.task_domain import resolve_work_errors_code

                error_code = resolve_work_errors_code(result.errors, default="UNKNOWN")
            else:
                error_code = "UNKNOWN"
        self._publish_duration(data, process_started, result.outcome.value, error_code=error_code)
        return result

    def _publish_duration(
        self,
        data: Dict[str, Any],
        process_started: float,
        outcome: str,
        *,
        error_code: Optional[str] = None,
    ) -> None:
        """Publish best-effort processing and end-to-end timings for one delivery."""
        from openviking.observability.events import try_publish_event

        payload: Dict[str, Any] = {
            "queue": self.name,
            "outcome": str(outcome),
            "process_duration_seconds": max(0.0, time.perf_counter() - process_started),
        }
        if error_code is not None:
            payload["error_code"] = str(error_code)
        enqueued_at = self._extract_enqueued_at(data)
        if enqueued_at is not None:
            end_to_end = time.time() - enqueued_at
            if end_to_end >= 0:
                payload["end_to_end_duration_seconds"] = end_to_end
        try_publish_event("queue.processed", payload)

    @staticmethod
    def _extract_enqueued_at(data: Dict[str, Any]) -> Optional[float]:
        """Read the QueueFS enqueue timestamp from a dequeued message envelope."""
        if not isinstance(data, dict) or "id" not in data or "data" not in data:
            return None
        try:
            value = float(data.get("timestamp"))
        except (TypeError, ValueError):
            return None
        return value if math.isfinite(value) and value >= 0 else None

    @staticmethod
    def _validate_result(result: ProcessResult) -> ProcessResult:
        if not isinstance(result, ProcessResult):
            raise TypeError("queue handlers and process middleware must return ProcessResult")
        return result

    async def peek(self) -> Optional[Dict[str, Any]]:
        """Peek at head message without removing."""
        await self._ensure_initialized()
        peek_file = f"{self.path}/peek"

        try:
            content = await self._async_agfs.read(peek_file)
            if not content or content == b"{}":
                return None
            if isinstance(content, bytes):
                return json.loads(content.decode("utf-8"))
            elif isinstance(content, str):
                return json.loads(content)
            else:
                return None
        except Exception as e:
            logger.debug("Peek failed for %s: %s", short_hash(str(self.name)), type(e).__name__)
            return None

    async def size(self) -> int:
        """Get queue size."""
        await self._ensure_initialized()
        size_file = f"{self.path}/size"

        try:
            content = await self._async_agfs.read(size_file)
            if content is None:
                return 0
            if isinstance(content, bytes):
                text = content.decode("utf-8")
            elif isinstance(content, str):
                text = content
            else:
                raise TypeError(f"Unexpected queue size response: {type(content).__name__}")
            text = text.strip()
            return int(text) if text else 0
        except (AGFSNotFoundError, FileNotFoundError):
            return 0

    async def _read_backend_status(self) -> Dict[str, int]:
        await self._ensure_initialized()
        content = await self._async_agfs.read(f"{self.path}/status")
        if isinstance(content, bytes):
            content = content.decode("utf-8")
        elif hasattr(content, "content") and content.content is not None:
            content = content.content.decode("utf-8")
        status = json.loads(content)
        return {
            "pending": int(status["pending"]),
            "processing": int(status["processing"]),
        }

    async def has_delivery(self, message_id: str) -> bool | None:
        """Check one committed QueueFS delivery without touching its state."""
        from openviking.pyagfs.exceptions import AGFSInvalidOperationError

        if self._supports_delivery_receipts is False:
            return None
        try:
            receipt = await self._async_agfs.read(f"{self.path}/receipt.{message_id}")
        except (AGFSInvalidOperationError, AGFSNotFoundError, FileNotFoundError):
            if self._supports_delivery_receipts is True:
                raise
            self._supports_delivery_receipts = False
            return None
        self._supports_delivery_receipts = True
        if hasattr(receipt, "content"):
            receipt = receipt.content
        if receipt not in (b"1", b"0", "1", "0"):
            raise RuntimeError("QueueFS returned an invalid delivery receipt")
        return receipt in (b"1", "1")

    async def snapshot(self) -> List[Dict[str, Any]]:
        """Return all unacknowledged messages without changing queue state."""
        await self._ensure_initialized()
        try:
            content = await self._async_agfs.read(f"{self.path}/messages")
        except (AGFSNotFoundError, FileNotFoundError):
            return []
        if not content:
            return []
        if isinstance(content, bytes):
            content = content.decode("utf-8")
        elif hasattr(content, "content") and content.content is not None:
            content = content.content.decode("utf-8")
        parsed = json.loads(content)
        return parsed if isinstance(parsed, list) else []

    async def clear(self) -> bool:
        """Clear queue."""
        await self._ensure_initialized()
        messages = await self.snapshot() if self._middlewares else []
        ctx = ClearContext(self.name, messages)
        try:
            await self._run_middleware("clear", ctx, self._clear)
            return ctx.committed
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.error("Clear failed for %s: %s", short_hash(str(self.name)), type(e).__name__)
            return False

    async def _clear(self, ctx: ClearContext) -> None:
        await self._async_agfs.write(f"{self.path}/clear", b"")
        ctx.committed = True
