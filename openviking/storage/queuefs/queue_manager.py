# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
QueueManager: Encapsulates AGFS QueueFS plugin operations.
All queues are managed through NamedQueue.
"""

import asyncio
import atexit
import random
import threading
import time
from contextlib import suppress
from typing import TYPE_CHECKING, Any, Dict, Optional, Sequence, Set, Union

from openviking.observability.log_safety import safe_path_for_log, short_hash
from openviking.utils.async_client_cache import LoopScopedAsyncClientCache
from openviking_cli.utils.config.queue_worker_config import DEFAULT_QUEUE_IDLE_POLL_INTERVAL_SECONDS
from openviking_cli.utils.logger import get_logger

from .embedding_queue import EmbeddingQueue
from .named_queue import DequeueHandlerBase, NamedQueue, QueueStatus
from .queue_middleware import QueueMiddleware
from .semantic_queue import SemanticQueue

if TYPE_CHECKING:
    from openviking.config.vlm import VLMResolver

    from .semantic_processor import SemanticProcessor

logger = get_logger(__name__)

DEFAULT_MAX_CONCURRENT_SESSION_COMMIT = 8

# A durable Work row younger than this at startup may belong to an enqueue still
# in flight in another process, so it is re-checked after the grace period.
ORPHAN_WORK_GRACE_SECONDS = 30.0

# ========== Singleton Pattern ==========
_instance: Optional["QueueManager"] = None


def init_queue_manager(
    agfs: Any,
    timeout: int = 10,
    mount_point: str = "/queue",
    max_concurrent_embedding: int = 10,
    max_concurrent_semantic: int = 32,
    max_concurrent_external_parse: int = 4,
    max_concurrent_add_resource: int = 4,
    max_concurrent_reindex: int = 4,
    max_concurrent_session_commit: int = DEFAULT_MAX_CONCURRENT_SESSION_COMMIT,
    max_concurrent_external_task: int = 10,
    *,
    idle_poll_interval_seconds: float = DEFAULT_QUEUE_IDLE_POLL_INTERVAL_SECONDS,
    middlewares: Sequence[QueueMiddleware] = (),
) -> "QueueManager":
    """Initialize QueueManager singleton.

    Args:
        agfs: Pre-initialized AGFS client (HTTP or Binding).
        timeout: Request timeout in seconds.
        mount_point: Path where QueueFS is mounted.
        max_concurrent_embedding: Max concurrent embedding tasks.
        max_concurrent_semantic: Max concurrent semantic node work.
        max_concurrent_external_parse: Max concurrent ExternalParse tasks.
        max_concurrent_add_resource: Max concurrent AddResource tasks.
        max_concurrent_reindex: Max concurrent Reindex tasks.
        max_concurrent_session_commit: Max concurrent SessionCommit tasks.
        max_concurrent_external_task: Max concurrent ExternalTask tasks.
        idle_poll_interval_seconds: Base delay after finding no claimable work.
        middlewares: Additional middleware, fixed at construction for all queues.
    """
    global _instance
    _instance = QueueManager(
        agfs=agfs,
        timeout=timeout,
        mount_point=mount_point,
        max_concurrent_embedding=max_concurrent_embedding,
        max_concurrent_semantic=max_concurrent_semantic,
        max_concurrent_external_parse=max_concurrent_external_parse,
        max_concurrent_add_resource=max_concurrent_add_resource,
        max_concurrent_reindex=max_concurrent_reindex,
        max_concurrent_session_commit=max_concurrent_session_commit,
        max_concurrent_external_task=max_concurrent_external_task,
        idle_poll_interval_seconds=idle_poll_interval_seconds,
        middlewares=middlewares,
    )
    return _instance


def get_queue_manager() -> "QueueManager":
    """Get QueueManager singleton."""
    if _instance is None:
        raise RuntimeError("QueueManager is not initialized. Call init_queue_manager() first.")
    return _instance


class QueueManager:
    """
    QueueManager: Encapsulates AGFS QueueFS plugin operations.
    Integrates NamedQueue to manage multiple named queues.
    """

    # Standard queue names
    EMBEDDING = "Embedding"
    SEMANTIC = "Semantic"
    # Keep the on-disk name stable so pre-upgrade jobs remain recoverable.
    EXTERNAL_PARSE = "ExternalParse"
    ADD_RESOURCE = "AddResource"
    REINDEX = "Reindex"
    PACK = "Pack"
    CONTENT_WRITE = "ContentWrite"
    COMPILE_TARGET_TAG = "CompileTargetTag"
    SESSION_COMMIT = "SessionCommit"
    EXTERNAL_TASK = "ExternalTask"
    # Directory maintenance is destructive and globally serialized across scopes.
    DIRECTORY_TASK = "DirectoryTask"
    # Account and user cleanup share one consumer. Retain the persisted name
    # so user cleanup messages queued before this change resume in place.
    DATA_CLEANUP = "UserDeletion"

    def __init__(
        self,
        agfs: Any,
        timeout: int = 10,
        mount_point: str = "/queue",
        max_concurrent_embedding: int = 10,
        max_concurrent_semantic: int = 32,
        max_concurrent_external_parse: int = 4,
        max_concurrent_add_resource: int = 4,
        max_concurrent_reindex: int = 4,
        max_concurrent_session_commit: int = DEFAULT_MAX_CONCURRENT_SESSION_COMMIT,
        max_concurrent_external_task: int = 10,
        *,
        idle_poll_interval_seconds: float = DEFAULT_QUEUE_IDLE_POLL_INTERVAL_SECONDS,
        middlewares: Sequence[QueueMiddleware] = (),
    ):
        """Initialize QueueManager."""
        self._agfs = agfs
        self.timeout = timeout
        self.mount_point = mount_point
        self._max_concurrent_embedding = max_concurrent_embedding
        self._max_concurrent_semantic = max_concurrent_semantic
        self._max_concurrent_external_parse = max_concurrent_external_parse
        self._max_concurrent_add_resource = max_concurrent_add_resource
        self._max_concurrent_reindex = max_concurrent_reindex
        self._max_concurrent_session_commit = max_concurrent_session_commit
        self._max_concurrent_external_task = max_concurrent_external_task
        self._queues: Dict[str, NamedQueue] = {}
        self._started = False
        self._queue_threads: Dict[str, threading.Thread] = {}
        self._queue_stop_events: Dict[str, threading.Event] = {}
        self._queue_stop_futures: Dict[str, tuple[asyncio.AbstractEventLoop, asyncio.Future]] = {}
        self._embedding_worker_stopped = threading.Event()
        self._idle_poll_interval_seconds = idle_poll_interval_seconds
        self._orphan_work_grace_seconds = ORPHAN_WORK_GRACE_SECONDS
        self._orphan_reconcile_task: Optional[asyncio.Task[Any]] = None
        self.semantic_processor: Optional[SemanticProcessor] = None
        self._vlm_resolver: Optional["VLMResolver"] = None
        self._runtime_config_manager: Any = None
        # Import at composition time to avoid a service <-> queue package cycle.
        from openviking.service.task.queue_middleware import TaskWorkQueueMiddleware

        self._middlewares: tuple[QueueMiddleware, ...] = (
            TaskWorkQueueMiddleware(),
            *middlewares,
        )

        atexit.register(self.stop)
        logger.info(
            "Initialized with agfs=%s, mount_point=%s",
            type(agfs).__name__,
            safe_path_for_log(str(mount_point)),
        )

    def start(self) -> None:
        """Start QueueManager workers."""
        if self._started:
            return
        if self.SEMANTIC in self._queues and self._vlm_resolver is None:
            raise RuntimeError("QueueManager requires a VLM resolver before semantic workers start")

        self._started = True

        # Start queue workers for existing queues
        for queue in list(self._queues.values()):
            self._start_queue_worker(queue)

        logger.info("mount_point=%s Started", safe_path_for_log(str(self.mount_point)))

    async def prepare_task_tracking(self, tracker: Any) -> list[Any]:
        """Bootstrap Work at startup.

        QueueFS-rebuilt stores restore Work from the queue snapshot; durable
        stores keep Work rows and instead fail rows whose delivery is gone.
        """
        from openviking.service.task.domain import WorkRecoveryMode
        from openviking.service.task.work_index import extract_task_metadata

        if tracker.work_recovery_mode is WorkRecoveryMode.DURABLE_STORE:
            # Worker-isolated mounts (/queue/worker-*) only see their own
            # deliveries, and stores without list_open_works (remote task
            # service) cannot reconcile, so skip snapshot reads entirely.
            supports_reconciliation = getattr(tracker, "supports_orphan_work_reconciliation", None)
            if self.mount_point != "/queue" or not (
                supports_reconciliation is None or supports_reconciliation()
            ):
                return []
            try:
                scan_started_at = time.time()
                snapshots, snapshot_times = await self._snapshot_queues()
                await self._settle_orphan_work(
                    tracker,
                    snapshots,
                    snapshot_times,
                    older_than=scan_started_at - self._orphan_work_grace_seconds,
                )
            except Exception:
                logger.exception("Failed to reconcile durable Work rows without a queue delivery")
            return []

        snapshots = {name: await queue.snapshot() for name, queue in self._queues.items()}
        owners: Dict[str, tuple[str, str]] = {}
        for queue_name, messages in snapshots.items():
            for message in messages:
                metadata = extract_task_metadata(message)
                if metadata is None or not metadata.account_id or not metadata.user_id:
                    continue
                owners[metadata.task_id] = (metadata.account_id, metadata.user_id)
                await tracker.reconcile_delivery(
                    metadata.task_id,
                    metadata.work_id,
                    queue_name,
                    account_id=metadata.account_id,
                    user_id=metadata.user_id,
                )
        return await tracker.restore_work_tasks(owners)

    async def _snapshot_queues(self) -> tuple[Dict[str, list[dict[str, Any]]], Dict[str, float]]:
        snapshots: Dict[str, list[dict[str, Any]]] = {}
        snapshot_times: Dict[str, float] = {}
        for name, queue in self._queues.items():
            # Record when each queue read starts: a Work row created after this
            # moment may have its message committed after the snapshot and must
            # not be failed by a scan that cannot see it.
            snapshot_times[name] = time.time()
            snapshots[name] = await queue.snapshot()
        return snapshots, snapshot_times

    @staticmethod
    def _queued_work(snapshots: Dict[str, list[dict[str, Any]]]) -> Set[tuple[str, str, str]]:
        from openviking.service.task.work_index import extract_task_metadata

        queued: Set[tuple[str, str, str]] = set()
        for queue_name, messages in snapshots.items():
            for message in messages:
                metadata = extract_task_metadata(message)
                if metadata is None or not metadata.account_id or not metadata.user_id:
                    continue
                queued.add((queue_name, metadata.task_id, metadata.work_id))
        return queued

    async def _settle_orphan_work(
        self,
        tracker: Any,
        snapshots: Dict[str, list[dict[str, Any]]],
        snapshot_times: Dict[str, float],
        *,
        older_than: float,
    ) -> None:
        failed, deferred = await tracker.reconcile_orphan_work(
            self._queued_work(snapshots),
            older_than=older_than,
            snapshot_times=snapshot_times,
        )
        if failed:
            logger.info("Failed %d durable Work row(s) without a queue delivery", len(failed))
        if deferred:
            self._orphan_reconcile_task = asyncio.create_task(
                self._settle_deferred_orphan_work(tracker)
            )

    async def _settle_deferred_orphan_work(self, tracker: Any) -> None:
        try:
            while True:
                await asyncio.sleep(self._orphan_work_grace_seconds)
                scan_started_at = time.time()
                snapshots, snapshot_times = await self._snapshot_queues()
                failed, deferred = await tracker.reconcile_orphan_work(
                    self._queued_work(snapshots),
                    older_than=scan_started_at - self._orphan_work_grace_seconds,
                    snapshot_times=snapshot_times,
                )
                if failed:
                    logger.info(
                        "Failed %d deferred durable Work row(s) without a queue delivery",
                        len(failed),
                    )
                if not deferred:
                    return
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Failed to settle durable Work rows without a queue delivery")

    def setup_standard_queues(
        self,
        vector_store: Any,
        start: bool = True,
        *,
        embedding_provider: Any = None,
    ) -> None:
        """
        Setup standard queues (Embedding and Semantic) with their handlers.

        Args:
            vector_store: Vector store instance for handlers to write results.
            start: Whether to start worker threads immediately (default True).
                   Pass False when the consumer depends on resources that are not
                   yet initialized.
            embedding_provider: Account-aware embedding provider for the handler.
        """
        # Import handlers here to avoid circular dependencies
        from openviking.storage.collection_schemas import TextEmbeddingHandler
        from openviking.storage.queuefs import SemanticProcessor

        # Embedding Queue
        embedding_handler = TextEmbeddingHandler(vector_store, embedding_provider)
        self.get_queue(
            self.EMBEDDING,
            dequeue_handler=embedding_handler,
            allow_create=True,
        )
        logger.info("Embedding queue initialized with TextEmbeddingHandler")

        # Semantic Queue
        semantic_processor = SemanticProcessor(
            max_concurrent_llm=self._max_concurrent_semantic,
            embedding_worker_stopped=self._embedding_worker_stopped.is_set,
            vlm_resolver=self._vlm_resolver,
            runtime_config_manager=self._runtime_config_manager,
        )
        self.get_queue(
            self.SEMANTIC,
            dequeue_handler=semantic_processor,
            allow_create=True,
        )
        logger.info("Semantic queue initialized with SemanticProcessor")

        self.semantic_processor = semantic_processor
        if start:
            self.start()

    def set_runtime_config_manager(self, manager: Any) -> None:
        """Bind generation configuration before installing the semantic handler."""
        if self._started:
            raise RuntimeError("Cannot replace configuration after queue workers start")
        self._runtime_config_manager = manager

    def set_vlm_resolver(self, resolver: "VLMResolver") -> None:
        """Bind the owning service's resolver before queue workers start."""
        if self._started:
            raise RuntimeError("Cannot replace the VLM resolver after queue workers start")
        self._vlm_resolver = resolver
        if self.semantic_processor is not None:
            self.semantic_processor.set_vlm_resolver(resolver)

    def _start_queue_worker(self, queue: NamedQueue) -> None:
        """Start a dedicated worker thread for a queue if not already running."""
        if queue.name in self._queue_threads:
            thread = self._queue_threads[queue.name]
            if thread.is_alive():
                return

        max_concurrent = self._max_concurrent_for_queue(queue.name)
        stop_event = threading.Event()
        self._queue_stop_events[queue.name] = stop_event
        if queue.name == self.EMBEDDING:
            self._embedding_worker_stopped.clear()
        thread = threading.Thread(
            target=self._queue_worker_loop,
            args=(queue, stop_event, max_concurrent),
            daemon=True,
        )
        self._queue_threads[queue.name] = thread
        thread.start()

    def _max_concurrent_for_queue(self, queue_name: str) -> int:
        """Return the worker concurrency limit for a named queue."""
        if queue_name in {self.DATA_CLEANUP, self.PACK, self.DIRECTORY_TASK}:
            return 1
        if queue_name == self.COMPILE_TARGET_TAG:
            return 2
        if queue_name == self.EMBEDDING:
            return self._max_concurrent_embedding
        if queue_name == self.EXTERNAL_PARSE:
            return self._max_concurrent_external_parse
        if queue_name == self.ADD_RESOURCE:
            return self._max_concurrent_add_resource
        if queue_name == self.REINDEX:
            return self._max_concurrent_reindex
        if queue_name == self.SESSION_COMMIT:
            return self._max_concurrent_session_commit
        if queue_name == self.EXTERNAL_TASK:
            return self._max_concurrent_external_task
        return self._max_concurrent_semantic

    def _idle_poll_delay(self) -> float:
        # Jitter keeps workers that find the queue empty together from polling in lockstep.
        return self._idle_poll_interval_seconds * random.uniform(0.9, 1.1)

    def _queue_worker_loop(
        self, queue: NamedQueue, stop_event: threading.Event, max_concurrent: int = 1
    ) -> None:
        """Worker loop for a single queue.

        When max_concurrent > 1, items are fetched and processed in parallel
        (up to max_concurrent at a time). Otherwise items are processed one by one.
        """
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        try:
            if max_concurrent > 1:
                loop.run_until_complete(
                    self._worker_async_concurrent(queue, stop_event, max_concurrent)
                )
            else:
                while not stop_event.is_set():
                    try:
                        if queue.has_dequeue_handler():
                            data = loop.run_until_complete(queue.dequeue_raw())
                            if data is not None:
                                result = loop.run_until_complete(queue.process_dequeued(data))
                                loop.run_until_complete(queue.settle_dequeued(data, result))
                                logger.debug(
                                    "Dequeued message from %s", short_hash(str(queue.name))
                                )
                                continue
                    except asyncio.CancelledError:
                        if not stop_event.is_set():
                            raise
                        break
                    except Exception as e:
                        logger.info(
                            "Worker error for %s: %s", short_hash(str(queue.name)), type(e).__name__
                        )
                    stop_event.wait(self._idle_poll_delay())
        finally:
            # Consumers may own timers and async generators in addition to
            # their active queue deliveries. Finish them on the worker loop.
            pending = asyncio.all_tasks(loop)
            for task in pending:
                task.cancel()
            if pending:
                loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
            loop.run_until_complete(loop.shutdown_asyncgens())
            loop.run_until_complete(loop.shutdown_default_executor())
            try:
                loop.run_until_complete(LoopScopedAsyncClientCache.close_current_loop_clients())
            except Exception as _log_error:
                logger.info(
                    "Failed to close async clients for %s error_type=%s",
                    short_hash(str(queue.name)),
                    type(_log_error).__name__,
                )
            loop.close()
            if queue.name == self.EMBEDDING:
                # No more deliveries can start and active handlers have exited,
                # including protected writes. Pending messages remain durable.
                self._embedding_worker_stopped.set()

    async def _worker_async_concurrent(
        self, queue: NamedQueue, stop_event: threading.Event, max_concurrent: int
    ) -> None:
        """Concurrent worker: drains the queue and processes items in parallel.

        A Semaphore caps inflight tasks at max_concurrent.
        """
        sem = asyncio.Semaphore(max_concurrent)
        active_tasks: Set[asyncio.Task] = set()
        task_done_event = asyncio.Event()

        async def process_one(data: Dict[str, Any]) -> None:
            async with sem:
                try:
                    result = await queue.process_dequeued(data)
                    await queue.settle_dequeued(data, result)
                except Exception as e:
                    # The message remains in processing and will be recovered.
                    logger.info(
                        "Concurrent worker error for %s: %s",
                        short_hash(str(queue.name)),
                        type(e).__name__,
                    )

        def _on_task_done(task: asyncio.Task) -> None:
            active_tasks.discard(task)
            task_done_event.set()

        loop = asyncio.get_running_loop()
        stop_future = loop.create_future()
        self._queue_stop_futures[queue.name] = (loop, stop_future)
        try:
            while not stop_event.is_set():
                task_done_event.clear()

                # While capacity remains, keep draining the queue
                queue_empty = False
                while not stop_event.is_set() and len(active_tasks) < max_concurrent:
                    if not queue.has_dequeue_handler():
                        queue_empty = True
                        break
                    data = await queue.dequeue_raw()
                    if data is None:
                        queue_empty = True
                        break
                    task = asyncio.create_task(process_one(data))
                    active_tasks.add(task)
                    task.add_done_callback(_on_task_done)
                    logger.debug(
                        "Dispatched concurrent task for %s (active=%s)",
                        short_hash(str(queue.name)),
                        len(active_tasks),
                    )

                if stop_event.is_set():
                    break
                if not queue_empty and len(active_tasks) >= max_concurrent:
                    # Full workers wake on completion or stop; claim misses still poll.
                    done_waiter = asyncio.create_task(task_done_event.wait())
                    try:
                        await asyncio.wait(
                            (done_waiter, stop_future),
                            timeout=self._idle_poll_delay(),
                            return_when=asyncio.FIRST_COMPLETED,
                        )
                    finally:
                        done_waiter.cancel()
                        await asyncio.gather(done_waiter, return_exceptions=True)
                else:
                    await asyncio.wait((stop_future,), timeout=self._idle_poll_delay())
        finally:
            self._queue_stop_futures.pop(queue.name, None)
            stop_future.cancel()

        # Drain remaining in-flight tasks on shutdown (with timeout)
        if active_tasks:
            try:
                await asyncio.wait_for(
                    asyncio.gather(*active_tasks, return_exceptions=True),
                    timeout=5.0,
                )
            except asyncio.TimeoutError as _log_error:
                logger.info(
                    "Drain timeout for %s, cancelling %s in-flight task(s) error_type=%s",
                    short_hash(str(queue.name)),
                    len(active_tasks),
                    type(_log_error).__name__,
                )
                for t in active_tasks:
                    t.cancel()
                await asyncio.gather(*active_tasks, return_exceptions=True)

    def stop_workers(self) -> None:
        """Drain consumers while retaining queue clients and handlers for reuse."""
        reconcile_task = self._orphan_reconcile_task
        self._orphan_reconcile_task = None
        if reconcile_task is not None and not reconcile_task.done():
            with suppress(RuntimeError):
                reconcile_task.get_loop().call_soon_threadsafe(reconcile_task.cancel)
        # Stop queue workers
        for stop_event in self._queue_stop_events.values():
            stop_event.set()
        # Wake each private asyncio loop without cancelling its active deliveries.
        for loop, stop_future in list(self._queue_stop_futures.values()):
            with suppress(RuntimeError):  # A worker may have already closed its loop.
                loop.call_soon_threadsafe(stop_future.cancel)
        if self.EMBEDDING not in self._queue_threads:
            self._embedding_worker_stopped.set()
        alive_workers = []
        for name, thread in self._queue_threads.items():
            thread.join(timeout=10.0)
            if thread.is_alive():
                logger.info("Worker thread %s did not exit in time", short_hash(str(name)))
                alive_workers.append(name)
        if alive_workers:
            # Keep queues and dependencies available for pending finalizers and
            # let the caller retry shutdown once the workers have terminated.
            raise RuntimeError(f"Queue workers did not stop: {', '.join(alive_workers)}")
        self._queue_threads.clear()
        self._queue_stop_events.clear()
        self._started = False
        logger.info("[QueueManager] Workers stopped")

    def stop(self) -> None:
        """Stop QueueManager and release resources."""
        global _instance
        self.stop_workers()
        self._agfs = None
        self._queues.clear()

        if _instance is self:
            _instance = None

        logger.info("Stopped")

    def is_running(self) -> bool:
        """Check if QueueManager is running."""
        return self._started

    def get_queue(
        self,
        name: str,
        dequeue_handler: Optional[DequeueHandlerBase] = None,
        allow_create: bool = False,
    ) -> NamedQueue:
        """Get or create a named queue object."""
        if name not in self._queues:
            if not allow_create:
                raise RuntimeError(f"Queue {name} does not exist and allow_create is False")
            if name == self.EMBEDDING:
                self._queues[name] = EmbeddingQueue(
                    self._agfs,
                    self.mount_point,
                    name,
                    dequeue_handler=dequeue_handler,
                    middlewares=self._middlewares,
                )
            elif name == self.SEMANTIC:
                self._queues[name] = SemanticQueue(
                    self._agfs,
                    self.mount_point,
                    name,
                    dequeue_handler=dequeue_handler,
                    middlewares=self._middlewares,
                )
            else:
                self._queues[name] = NamedQueue(
                    self._agfs,
                    self.mount_point,
                    name,
                    dequeue_handler=dequeue_handler,
                    middlewares=self._middlewares,
                )
            if self._started:
                self._start_queue_worker(self._queues[name])
        else:
            if dequeue_handler is not None:
                self._queues[name].set_dequeue_handler(dequeue_handler)
            if self._started:
                # Ensure existing queue has a worker running
                self._start_queue_worker(self._queues[name])
        return self._queues[name]

    # ========== Compatibility convenience methods ==========

    async def enqueue(
        self,
        queue_name: str,
        data: Union[str, Dict[str, Any]],
        *,
        group_key: Optional[str] = None,
        serial_key: Optional[str] = None,
    ) -> str:
        """Send message to queue (enqueue)."""
        if group_key is None and serial_key is None:
            return await self.get_queue(queue_name).enqueue(data)
        return await self.get_queue(queue_name).enqueue(
            data, group_key=group_key, serial_key=serial_key
        )

    async def dequeue(self, queue_name: str) -> Optional[Dict[str, Any]]:
        """Get message from specified queue."""
        return await self.get_queue(queue_name).dequeue()

    async def peek(self, queue_name: str) -> Optional[Dict[str, Any]]:
        """Peek at the head message of specified queue."""
        return await self.get_queue(queue_name).peek()

    async def size(self, queue_name: str) -> int:
        """Get the size of specified queue."""
        return await self.get_queue(queue_name).size()

    async def clear(self, queue_name: str) -> bool:
        """Clear specified queue."""
        return await self.get_queue(queue_name).clear()

    # ========== Status check interface ==========

    async def check_status(
        self, queue_name: Optional[str] = None, *, account_id: str | None = None
    ) -> Dict[str, QueueStatus]:
        """Check queue status."""
        if queue_name:
            if queue_name not in self._queues:
                return {}
            queues = {queue_name: self._queues[queue_name]}
        else:
            queues = self._queues
        statuses = {name: await q.get_status(account_id) for name, q in queues.items()}
        if account_id is not None and statuses:
            from openviking.service.task.tracker import get_task_tracker

            counts = await get_task_tracker().get_queue_work_counts(account_id=account_id)
            for name, status in statuses.items():
                bucket = counts.get(name, {})
                status.pending = bucket.get("pending", 0)
                status.in_progress = bucket.get("running", 0)
        return statuses

    def has_errors(self, queue_name: Optional[str] = None) -> bool:
        """Check if there are errors."""
        if queue_name:
            if queue_name not in self._queues:
                return False
            return self._queues[queue_name]._error_count > 0
        return any(q._error_count > 0 for q in self._queues.values())

    async def is_all_complete(self, queue_name: Optional[str] = None) -> bool:
        """Check if all processing is complete."""
        statuses = await self.check_status(queue_name)
        return all(s.is_complete for s in statuses.values())

    async def wait_complete(self) -> Dict[str, QueueStatus]:
        """Wait for all queues to complete and return their final status."""
        while not await self.is_all_complete():
            await asyncio.sleep(0.5)
        return await self.check_status()
