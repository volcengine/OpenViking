# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Semantic DAG executor with event-driven lazy dispatch."""

import asyncio
import threading
from collections import Counter, deque
from dataclasses import dataclass, field
from time import perf_counter
from typing import TYPE_CHECKING, Any, ClassVar, Dict, List, Mapping, Optional, Set
from weakref import WeakKeyDictionary

from openviking.core.context import ContextLevel
from openviking.core.namespace import classify_uri
from openviking.models.model_error import brief_for, model_error_kind
from openviking.observability.log_safety import safe_path_for_log, safe_uri_for_log, short_hash
from openviking.observability.reporting.token_sources import (
    bind_dashboard_token_source_type,
    get_dashboard_token_source_type,
)
from openviking.server.error_mapping import map_upstream_model_error
from openviking.server.identity import RequestContext
from openviking.service.task.domain import TaskPatch, make_work_error
from openviking.service.task.tracker_concurrency import run_to_completion
from openviking.service.task.work_index import (
    bind_task_context,
    detach_task_context,
    get_task_context,
)
from openviking.storage.abstract_overview import (
    AbstractOverviewFormatError,
    AbstractOverviewWriteResult,
    body_for_preview,
    deterministic_sample,
    freshness_metadata,
    read_abstract_overview_pending_snapshot,
    write_abstract_overview,
)
from openviking.storage.context_update_plan import FileVectorSource, SemanticAction
from openviking.storage.errors import LockAcquisitionError
from openviking.storage.index_action import FieldPatch
from openviking.storage.vector_ids import vector_record_id
from openviking.storage.viking_fs import LS_ALL_NODES, get_viking_fs
from openviking.telemetry import bind_ingestion_source_type, bind_telemetry, get_current_telemetry
from openviking.utils.content_hash import content_md5
from openviking.utils.ingest_options import IngestOptions
from openviking.utils.log_correlation import log_correlation
from openviking.utils.model_aimd import (
    explicit_model_error_kind,
    raise_semantic_model_errors,
    record_summary_degradation,
)
from openviking_cli.exceptions import OpenVikingError
from openviking_cli.utils import VikingURI
from openviking_cli.utils.config import get_openviking_config
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)

if TYPE_CHECKING:
    from openviking.storage.context_update_plan import SemanticPlan, SemanticTreeEntry
    from openviking.utils.embedding_utils import EmbeddingWriter

# Session-internal files that should never be summarized by the semantic pipeline.
# These are canonical archives (e.g. session transcripts) whose content provides
# no additional retrieval value and would only waste tokens and add latency.
_SKIP_FILENAMES = frozenset({"messages.jsonl"})
_DIRECTORY_REFRESH_TRIGGERS = {"parent_refresh", "directory_refresh"}


@dataclass
class _ParentAggregationStats:
    started_at: float
    files: int = 0
    dirs: int = 0
    sources: Dict[str, str] = field(default_factory=dict)
    failed_files: Set[str] = field(default_factory=set)
    status: str = "completed"


@dataclass
class DirNode:
    """Directory node state for DAG execution."""

    uri: str
    children_dirs: List[str]
    file_paths: List[str]
    file_index: Dict[str, int]
    child_index: Dict[str, int]
    file_summaries: List[Optional[Dict[str, str]]]
    children_abstracts: List[Optional[Dict[str, str]]]
    pending: int
    pending_snapshot: int = 0
    sampled_children_dirs: Optional[Set[str]] = None
    sampled_file_paths: Optional[Set[str]] = None
    total_entries: Optional[int] = None
    missing_summary_entries: Optional[int] = None
    transfer_inputs_ready: bool = True
    dispatched: bool = False
    overview_scheduled: bool = False
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)


@dataclass
class SemanticTreeStats:
    total_nodes: int = 0
    pending_nodes: int = 0
    in_progress_nodes: int = 0
    done_nodes: int = 0
    failures: List[str] = field(default_factory=list)
    failure_errors: List[Dict[str, Any]] = field(default_factory=list)
    indexed_records: int = 0


@dataclass(frozen=True)
class SemanticTreeWork:
    """A scheduled unit of DAG work."""

    kind: str
    dir_uri: str
    parent_uri: Optional[str] = None
    file_path: Optional[str] = None


@dataclass(frozen=True)
class ScheduledTreeWork:
    executor: "SemanticTreeExecutor"
    work: SemanticTreeWork


@dataclass
class _SemanticWorkBatch:
    resources: deque[ScheduledTreeWork] = field(default_factory=deque)
    memories: deque[ScheduledTreeWork] = field(default_factory=deque)
    next_memory: bool = False


class _SemanticTreeQueue(asyncio.Queue[ScheduledTreeWork]):
    """Alternate disjoint resource and memory roots without crossing other work."""

    def _init(self, maxsize: int) -> None:
        self._queue: deque[Any] = deque()
        self._pending = 0

    def qsize(self) -> int:
        return self._pending

    def _put(self, item: ScheduledTreeWork) -> None:
        root = getattr(item.executor, "_root_uri", None)
        lane = None
        if isinstance(root, str) and root.startswith("viking://"):
            classification = classify_uri(root)
            if classification.scope == "resources":
                lane = "resource"
            elif classification.is_memory:
                lane = "memory"
        if lane is None:
            # Unknown or broader roots must remain in FIFO order with both lanes.
            self._queue.append(item)
        else:
            if not self._queue or not isinstance(self._queue[-1], _SemanticWorkBatch):
                self._queue.append(_SemanticWorkBatch(next_memory=lane == "memory"))
            batch = self._queue[-1]
            (batch.memories if lane == "memory" else batch.resources).append(item)
        self._pending += 1

    def _get(self) -> ScheduledTreeWork:
        entry = self._queue[0]
        if isinstance(entry, _SemanticWorkBatch):
            use_memory = entry.next_memory
            if use_memory and not entry.memories:
                use_memory = False
            elif not use_memory and not entry.resources:
                use_memory = True
            item = (entry.memories if use_memory else entry.resources).popleft()
            entry.next_memory = not use_memory
            if not entry.resources and not entry.memories:
                self._queue.popleft()
        else:
            item = self._queue.popleft()
        self._pending -= 1
        return item


class SemanticTreeScheduler:
    """Shared node executor for semantic DAG work in one event loop."""

    _idle_timeout = 0.05

    def __init__(self, max_workers: int):
        self._max_workers = max(1, max_workers)
        self._queue: asyncio.Queue[ScheduledTreeWork] = _SemanticTreeQueue()
        self._workers: Set[asyncio.Task] = set()

    def configure(self, max_workers: int) -> None:
        self._max_workers = max(1, max_workers)
        self._ensure_workers()

    def submit(self, executor: "SemanticTreeExecutor", work: SemanticTreeWork) -> None:
        self._queue.put_nowait(ScheduledTreeWork(executor=executor, work=work))
        self._ensure_workers()

    def _ensure_workers(self) -> None:
        self._workers = {task for task in self._workers if not task.done()}
        target = min(self._max_workers, self._queue.qsize())
        while len(self._workers) < target:
            task = asyncio.create_task(self._worker())
            task.add_done_callback(self._workers.discard)
            self._workers.add(task)

    async def _worker(self) -> None:
        while True:
            try:
                item = await asyncio.wait_for(
                    self._queue.get(),
                    timeout=self._idle_timeout,
                )
            except asyncio.TimeoutError:
                if self._queue.empty():
                    return
                continue

            item.executor._start_scheduled_work()
            try:
                if not item.executor.closed:
                    await item.executor._run_work(item.work)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                item.executor.fail(exc)
            finally:
                item.executor._finish_scheduled_work()
                self._queue.task_done()


_node_schedulers: "WeakKeyDictionary[asyncio.AbstractEventLoop, SemanticTreeScheduler]" = (
    WeakKeyDictionary()
)


def get_semantic_tree_scheduler(max_workers: int) -> SemanticTreeScheduler:
    loop = asyncio.get_running_loop()
    scheduler = _node_schedulers.get(loop)
    if scheduler is None:
        scheduler = SemanticTreeScheduler(max_workers=max_workers)
        _node_schedulers[loop] = scheduler
    else:
        scheduler.configure(max_workers)
    return scheduler


class SemanticTreeExecutor:
    """Execute semantic generation with DAG-style, event-driven lazy dispatch."""

    _active_lock: ClassVar[threading.Lock] = threading.Lock()
    _active_executors: ClassVar[Set["SemanticTreeExecutor"]] = set()

    def __init__(
        self,
        processor: "SemanticProcessor",
        context_type: str,
        max_concurrent_llm: int,
        ctx: RequestContext,
        incremental_update: bool = False,
        target_uri: Optional[str] = None,
        recursive: bool = True,
        lock: Optional[Dict[str, Any]] = None,
        is_code_repo: bool = False,
        changes: Optional[Dict[str, List[str]]] = None,
        skip_vectorization: bool = False,
        ingest_options: IngestOptions | None = None,
        coalesce_key: str = "",
        coalesce_version: int = 0,
        source: Optional[Dict[str, str]] = None,
        generation_trigger: str = "semantic_refresh",
        aggregate_directory: bool = True,
        copy_source_uri: str = "",
        file_md5s: Optional[Dict[str, str]] = None,
        artifact_files: Optional[List[str]] = None,
        file_abstracts: Optional[Dict[str, str]] = None,
        file_vector_actions: Optional[Dict[str, str]] = None,
        file_ingest_options: Optional[Dict[str, IngestOptions | Dict[str, Any]]] = None,
        semantic_plan: Optional["SemanticPlan"] = None,
        telemetry_id: str | None = None,
        source_contents: Optional[Mapping[tuple[str, int], str | bytes]] = None,
        source_raw_contents: Optional[Mapping[tuple[str, int], str | bytes]] = None,
        materialize_content: bool = False,
        write_embedding: Optional["EmbeddingWriter"] = None,
    ):
        self._processor = processor
        self._context_type = context_type
        self._ctx = ctx
        self._incremental_update = incremental_update
        self._target_uri = target_uri
        self._recursive = recursive
        self._lock = lock
        self._is_code_repo = bool(
            is_code_repo
            or (
                semantic_plan is not None
                and semantic_plan.file_vector_source is FileVectorSource.SUMMARY_WHEN_AVAILABLE
            )
        )
        self._source_type = (
            ("repository" if self._is_code_repo else "document")
            if context_type == "resource"
            else None
        )
        self._changes_provided = changes is not None
        self._changes = changes or {}
        self._semantic_plan = semantic_plan
        self._source_contents = dict(source_contents or {})
        self._source_raw_contents = (
            dict(source_raw_contents) if source_raw_contents is not None else None
        )
        self._materialize_content = materialize_content
        self._semantic_resource_root = (
            semantic_plan.root_uri.rstrip("/") if semantic_plan is not None else None
        )
        self._skip_vectorization = (
            not semantic_plan.vectorize if semantic_plan is not None else skip_vectorization
        )
        self._ingest_options = IngestOptions.from_value(
            semantic_plan.ingest_options if semantic_plan is not None else ingest_options
        )
        self._coalesce_key = coalesce_key
        self._coalesce_version = coalesce_version
        self._source = dict(source) if source else None
        self._generation_trigger = generation_trigger
        self._dashboard_source_type = get_dashboard_token_source_type(
            generation_trigger=generation_trigger
        )
        self._aggregate_directory = aggregate_directory
        self._copy_source_uri = copy_source_uri
        self._write_embedding = write_embedding
        self._task_context = None if write_embedding is not None else get_task_context()
        self._telemetry = get_current_telemetry()
        self._telemetry_id = telemetry_id
        self._stale = False
        self._changed_paths = {
            path for key in ("added", "modified", "deleted") for path in self._changes.get(key, [])
        }
        self._tree_changed_paths = {
            path.rstrip("/") for key in ("added", "deleted") for path in self._changes.get(key, [])
        }
        # Per-file md5 (target-URI keyed) supplied by local incremental apply, so
        # re-vectorization records the fresh fingerprint instead of leaving it stale.
        self._file_md5s = dict(file_md5s or {})
        self._artifact_files = [path.strip("/") for path in (artifact_files or []) if path]
        self._file_abstracts = dict(file_abstracts or {})
        self._file_vector_actions = dict(file_vector_actions or {})
        self._file_ingest_options = {
            uri.rstrip("/"): IngestOptions.from_value(options)
            for uri, options in (file_ingest_options or {}).items()
        }
        self._plan_entries_by_uri: Dict[str, "SemanticTreeEntry"] = {}
        self._plan_children: Dict[str, tuple[List[str], List[str]]] = {}
        self._plan_active_dirs: Set[str] = set()
        if semantic_plan is not None:
            self._initialize_semantic_plan(semantic_plan)
        self._node_concurrency = max(1, max_concurrent_llm)
        self._llm_sem = asyncio.Semaphore(max_concurrent_llm)
        self._viking_fs = get_viking_fs()
        self._nodes: Dict[str, DirNode] = {}
        self._parent: Dict[str, Optional[str]] = {}
        self._root_uri: Optional[str] = None
        self._root_done: Optional[asyncio.Event] = None
        self._scheduler: Optional[SemanticTreeScheduler] = None
        self._active_scheduled_work = 0
        self._node_tasks: Set[asyncio.Task] = set()
        self._active_work_idle = asyncio.Event()
        self._active_work_idle.set()
        self._closed = False
        self._failure: Optional[Exception] = None
        self._stats = SemanticTreeStats()
        self._file_change_status: Dict[str, bool] = {}
        self._dir_change_status: Dict[str, bool] = {}
        self._parent_aggregation_stats: Dict[str, _ParentAggregationStats] = {}
        self._root_write_result = AbstractOverviewWriteResult(wrote=False)
        self._scheduled_vector_record_ids: set[str] = set()

    @staticmethod
    def _entry_record_abstract(entry: "SemanticTreeEntry", level: int) -> str:
        slot = entry.slot(level)
        return slot.abstract if slot is not None else ""

    def _initialize_semantic_plan(self, plan: "SemanticPlan") -> None:
        from openviking.storage.context_update_plan import SemanticAction

        root = plan.root_uri.rstrip("/")
        current_entries = list(plan.tree.entries)
        children: Dict[str, tuple[List[str], List[str]]] = {}
        for entry in current_entries:
            uri = root if not entry.relative_path else f"{root}/{entry.relative_path}"
            self._plan_entries_by_uri[uri] = entry
            if not entry.relative_path:
                continue
            parent_rel = entry.relative_path.rsplit("/", 1)[0] if "/" in entry.relative_path else ""
            parent_uri = root if not parent_rel else f"{root}/{parent_rel}"
            dirs, files = children.setdefault(parent_uri, ([], []))
            (dirs if entry.kind == "directory" else files).append(uri)

        changed_uris: List[str] = []
        for entry in plan.tree.entries:
            if entry.semantic_action == SemanticAction.REUSE:
                continue
            uri = root if not entry.relative_path else f"{root}/{entry.relative_path}"
            changed_uris.append(uri)
            if entry.kind == "directory" and entry.semantic_action == SemanticAction.AGGREGATE:
                self._plan_active_dirs.add(uri)
            if entry.relative_path:
                self._plan_active_dirs.add(uri.rsplit("/", 1)[0])
        for active_uri in list(self._plan_active_dirs):
            current = active_uri
            while current != root and current.startswith(root + "/"):
                parent = current.rsplit("/", 1)[0]
                if parent not in self._plan_entries_by_uri:
                    break
                self._plan_active_dirs.add(parent)
                current = parent

        self._plan_children = {
            uri: (sorted(dirs), sorted(files)) for uri, (dirs, files) in children.items()
        }
        self._incremental_update = True
        self._target_uri = root
        self._recursive = True
        self._changes_provided = True
        self._changed_paths = set(changed_uris)
        self._tree_changed_paths = {
            root if not entry.relative_path else f"{root}/{entry.relative_path}"
            for entry in plan.tree.entries
            if entry.membership_changed
        }
        self._file_md5s = {
            uri: str(entry.md5)
            for uri, entry in self._plan_entries_by_uri.items()
            if entry.kind == "file" and entry.md5
        }
        self._file_abstracts = {
            uri: abstract
            for uri, entry in self._plan_entries_by_uri.items()
            if entry.kind == "file" and (abstract := self._entry_record_abstract(entry, 2))
        }

    def _handle_node_failure(self, uri: str, error: Exception) -> None:
        if self._write_embedding is not None or (
            raise_semantic_model_errors.get() and explicit_model_error_kind(error) is None
        ):
            raise error
        if self._context_type == "skill":
            message = f"{uri}: {error}"
            self._stats.failures.append(message)
            kind = model_error_kind(error)
            mapped = map_upstream_model_error(error)
            code = (
                mapped.code
                if mapped is not None
                else (error.code if isinstance(error, OpenVikingError) else None)
            )
            self._stats.failure_errors.append(
                make_work_error(
                    message=message,
                    uri=uri,
                    err_brief=brief_for(kind.value) if kind is not None else None,
                    code=code,
                )
            )

    async def run_file(self, parent: str, uri: str) -> None:
        """Run just this file in the caller, with no directory traversal or scheduler."""
        self._root_uri = parent
        with (
            bind_ingestion_source_type(self._source_type),
            bind_dashboard_token_source_type(self._dashboard_source_type),
        ):
            await self._file_summary_task(parent, uri)

    async def run(self, root_uri: str) -> None:
        """Run DAG execution starting from root_uri."""
        self._root_uri = root_uri
        if self._is_parent_aggregation():
            # Include waiting for the shared DAG scheduler's initial directory work.
            self._parent_aggregation_stats[root_uri] = _ParentAggregationStats(
                started_at=perf_counter()
            )
        if self._semantic_plan is not None:
            from openviking.storage.context_update_plan import (
                SemanticAction,
                SemanticTreeEntry,
            )

            entry = self._plan_entries_by_uri.get(root_uri.rstrip("/"))
            if (
                isinstance(entry, SemanticTreeEntry)
                and entry.semantic_action == SemanticAction.REUSE
            ):
                self._stats.total_nodes = 1
                self._stats.done_nodes = 1
                return
            if isinstance(entry, SemanticTreeEntry) and entry.kind == "file":
                self._stats.total_nodes = 1
                self._stats.in_progress_nodes = 1
                # A file-root maintenance plan has no directory node or
                # sidecars of its own. Execute its planned L2 work directly;
                # the caller's parent freshness policy handles its parent.
                previous_incremental = self._incremental_update
                self._incremental_update = False
                try:
                    with (
                        bind_ingestion_source_type(self._source_type),
                        bind_dashboard_token_source_type(self._dashboard_source_type),
                    ):
                        await self._file_summary_task(root_uri, root_uri)
                finally:
                    self._incremental_update = previous_incremental
                self._root_write_result = AbstractOverviewWriteResult(
                    wrote=True, abstract_body_changed=True
                )
                return

        self._root_done = asyncio.Event()
        try:
            self._register_active()
            self._schedule_dir(root_uri, parent_uri=None)
            await self._root_done.wait()
            if self._failure:
                raise self._failure
        except BaseException as exc:
            for aggregation in self._parent_aggregation_stats.values():
                aggregation.status = (
                    "cancelled" if isinstance(exc, asyncio.CancelledError) else "failed"
                )
            self._closed = True
            for task in self._node_tasks:
                task.cancel()
            await run_to_completion(
                lambda: asyncio.gather(*self._node_tasks, return_exceptions=True)
            )
            await run_to_completion(self._active_work_idle.wait)
            raise
        finally:
            self._closed = True
            try:
                await run_to_completion(self._active_work_idle.wait)
            finally:
                self._unregister_active()
                self._log_parent_aggregations()

    def _is_parent_aggregation(self) -> bool:
        return (
            self._context_type == "resource"
            and self._semantic_plan is None
            and not self._recursive
            and self._aggregate_directory
            and self._generation_trigger
            in {
                "content_write",
                "content_write_parent_refresh",
                "parent_refresh",
                "directory_refresh",
            }
        )

    def _record_summary_source(self, dir_uri: str, file_path: str, source: str) -> None:
        if aggregation := self._parent_aggregation_stats.get(dir_uri):
            # Each file has one source even when generation itself retries.
            aggregation.sources[file_path] = source

    def _record_summary_failure(self, dir_uri: str, file_path: str) -> None:
        if aggregation := self._parent_aggregation_stats.get(dir_uri):
            aggregation.failed_files.add(file_path)

    def _log_parent_aggregations(self) -> None:
        for dir_uri, aggregation in self._parent_aggregation_stats.items():
            counts = Counter(aggregation.sources.values())
            status = aggregation.status
            if status == "completed":
                if not self._aggregate_directory:
                    status = "skipped"
                elif self._stale:
                    status = "stale"
            (logger.info if aggregation.failed_files else logger.debug)(
                "Parent aggregation completed %s target=%s trigger=%s files=%d directories=%d abstract=%d overview=%d generated=%d failed=%d duration_ms=%.3f status=%s",
                log_correlation(
                    task_id=self._task_context.task_id if self._task_context else "",
                    telemetry_id=self._telemetry_id or "",
                ),
                safe_uri_for_log(dir_uri),
                self._generation_trigger,
                aggregation.files,
                aggregation.dirs,
                counts["abstract"],
                counts["overview"],
                counts["generated"],
                len(aggregation.failed_files),
                (perf_counter() - aggregation.started_at) * 1000.0,
                status,
            )
        self._parent_aggregation_stats.clear()

    def _schedule_work(self, work: SemanticTreeWork) -> None:
        if self._closed:
            return
        if self._scheduler is None:
            self._scheduler = get_semantic_tree_scheduler(self._node_concurrency)
        self._scheduler.submit(self, work)

    def _start_scheduled_work(self) -> None:
        self._active_scheduled_work += 1
        self._active_work_idle.clear()

    def _finish_scheduled_work(self) -> None:
        self._active_scheduled_work = max(0, self._active_scheduled_work - 1)
        if self._active_scheduled_work == 0:
            self._active_work_idle.set()

    def _schedule_dir(self, dir_uri: str, parent_uri: Optional[str]) -> None:
        if self._closed:
            return
        self._stats.total_nodes += 1
        self._stats.pending_nodes += 1
        self._schedule_work(SemanticTreeWork(kind="dir", dir_uri=dir_uri, parent_uri=parent_uri))

    def _schedule_file(self, parent_uri: str, file_path: str) -> None:
        if self._closed:
            return
        self._stats.total_nodes += 1
        self._stats.pending_nodes += 1
        self._schedule_work(SemanticTreeWork(kind="file", dir_uri=parent_uri, file_path=file_path))

    def _mark_node_started(self) -> None:
        self._stats.pending_nodes = max(0, self._stats.pending_nodes - 1)
        self._stats.in_progress_nodes += 1

    def _mark_node_waiting(self) -> None:
        self._stats.in_progress_nodes = max(0, self._stats.in_progress_nodes - 1)
        self._stats.pending_nodes += 1

    def _mark_node_done(self) -> None:
        self._stats.done_nodes += 1
        self._stats.in_progress_nodes = max(0, self._stats.in_progress_nodes - 1)

    def _release_dir_node(self, dir_uri: str) -> None:
        self._nodes.pop(dir_uri, None)
        self._parent.pop(dir_uri, None)

    @property
    def closed(self) -> bool:
        return self._closed

    def fail(self, exc: Exception) -> None:
        if self._failure is None:
            self._failure = exc
        self._closed = True
        if self._root_done:
            self._root_done.set()

    def _register_active(self) -> None:
        with self._active_lock:
            self._active_executors.add(self)

    def _unregister_active(self) -> None:
        with self._active_lock:
            self._active_executors.discard(self)

    @classmethod
    def get_active_stats(cls, account_id: str | None = None) -> SemanticTreeStats:
        stats = SemanticTreeStats()
        with cls._active_lock:
            executors = list(cls._active_executors)
        for executor in executors:
            if account_id is not None and executor._ctx.account_id != account_id:
                continue
            current = executor.get_stats()
            stats.total_nodes += current.total_nodes
            stats.pending_nodes += current.pending_nodes
            stats.in_progress_nodes += current.in_progress_nodes
            stats.done_nodes += current.done_nodes
        return stats

    async def _run_work(self, work: SemanticTreeWork) -> None:
        # One Plan can cancel its own nodes without cancelling shared workers.
        task = asyncio.create_task(self._run_work_with_context(work))
        self._node_tasks.add(task)
        try:
            await task
        except asyncio.CancelledError:
            if not self._closed:
                raise
        finally:
            self._node_tasks.discard(task)

    async def _run_work_with_context(self, work: SemanticTreeWork) -> None:
        task_context = (
            bind_task_context(
                self._task_context.task_id,
                self._task_context.account_id,
                self._task_context.user_id,
                enqueued_work=self._task_context.enqueued_work,
                work_id=self._task_context.work_id,
                task_type=self._task_context.task_type,
                mode=self._task_context.mode,
            )
            if self._task_context is not None
            else detach_task_context()
        )
        with (
            bind_telemetry(self._telemetry),
            bind_ingestion_source_type(self._source_type),
            bind_dashboard_token_source_type(self._dashboard_source_type),
            task_context,
        ):
            await self._run_work_bound(work)

    async def _run_work_bound(self, work: SemanticTreeWork) -> None:
        self._mark_node_started()

        if work.kind == "dir":
            terminal = False
            try:
                terminal = await self._dispatch_dir(work.dir_uri, work.parent_uri)
            finally:
                if terminal:
                    self._mark_node_done()
                else:
                    self._mark_node_waiting()
            return

        if work.kind == "file":
            if work.file_path is None:
                self._mark_node_done()
                return
            await self._file_summary_task(work.dir_uri, work.file_path)
            return

        if work.kind == "overview":
            await self._overview_task(work.dir_uri)
            return

        self._mark_node_done()
        logger.info("Unknown semantic DAG work kind: %s", type(work.kind).__name__)

    async def _dispatch_dir(self, dir_uri: str, parent_uri: Optional[str]) -> bool:
        """Lazy-dispatch tasks for a directory when it is triggered."""
        if dir_uri in self._nodes:
            return True

        self._parent[dir_uri] = parent_uri
        aggregation = self._parent_aggregation_stats.get(dir_uri)
        if aggregation is None and self._is_parent_aggregation():
            aggregation = _ParentAggregationStats(started_at=perf_counter())
            self._parent_aggregation_stats[dir_uri] = aggregation

        try:
            children_dirs, file_paths = await self._list_dir(dir_uri, "_dispatch_dir")
            if aggregation is not None:
                aggregation.files = len(file_paths)
                aggregation.dirs = len(children_dirs)
            directory_refresh = self._generation_trigger in _DIRECTORY_REFRESH_TRIGGERS
            if self._generation_trigger == "content_copy" or (
                directory_refresh and self._context_type != "memory"
            ):
                node = await self._prepare_directory_from_summaries(
                    dir_uri, children_dirs, file_paths
                )
                self._nodes[dir_uri] = node
                self._schedule_overview(dir_uri)
                return False

            direct_entries = sorted(
                [("directory", uri) for uri in children_dirs]
                + [("file", uri) for uri in file_paths],
                key=lambda item: item[1].rsplit("/", 1)[-1],
            )
            sampled_entries = deterministic_sample(
                direct_entries, get_openviking_config().semantic.overview_sample_limit
            )
            sampled_children_dirs = {uri for kind, uri in sampled_entries if kind == "directory"}
            sampled_file_paths = {uri for kind, uri in sampled_entries if kind == "file"}
            pending_snapshot = 0
            is_added_dir = (
                self._semantic_plan is not None
                and (plan_entry := self._plan_entries_by_uri.get(dir_uri.rstrip("/"))) is not None
                and getattr(plan_entry, "content_state", None) == "added"
            )
            if self._aggregate_directory and not is_added_dir:
                try:
                    pending_snapshot = await read_abstract_overview_pending_snapshot(
                        viking_fs=self._viking_fs,
                        dir_uri=dir_uri,
                        ctx=self._ctx,
                        lock=self._lock,
                        existing_raw=(
                            {
                                level: raw
                                for level in (0, 1)
                                if (raw := self._source_raw_contents.get((dir_uri, level)))
                                is not None
                            }
                            if self._source_raw_contents is not None
                            else None
                        ),
                    )
                except LockAcquisitionError as _log_error:
                    if self._generation_trigger != "content_write":
                        raise
                    self._aggregate_directory = False
                    logger.info(
                        "Skipping busy parent semantic refresh: %s error_type=%s",
                        safe_uri_for_log(str(dir_uri)),
                        type(_log_error).__name__,
                    )
            file_index = {path: idx for idx, path in enumerate(file_paths)}
            child_index = {path: idx for idx, path in enumerate(children_dirs)}
            if self._semantic_plan is not None:
                required_file_paths = {
                    path
                    for path in file_paths
                    if self._plan_entries_by_uri[path].semantic_action is not SemanticAction.REUSE
                }
                required_children_dirs = {
                    path for path in children_dirs if path in self._plan_active_dirs
                }
                file_summaries: List[Optional[Dict[str, str]]] = [None] * len(file_paths)
                children_abstracts: List[Optional[Dict[str, str]]] = [None] * len(children_dirs)
                for path in file_paths:
                    if path in required_file_paths or path not in sampled_file_paths:
                        continue
                    abstract = self._entry_record_abstract(self._plan_entries_by_uri[path], 2)
                    if not abstract:
                        raise RuntimeError(f"Semantic plan lacks L2 abstract for {path}")
                    file_summaries[file_index[path]] = {
                        "name": path.rsplit("/", 1)[-1],
                        "summary": abstract,
                    }
                for path in children_dirs:
                    if path in required_children_dirs or path not in sampled_children_dirs:
                        continue
                    abstract = self._entry_record_abstract(self._plan_entries_by_uri[path], 0)
                    if not abstract:
                        raise RuntimeError(f"Semantic plan lacks L0 abstract for {path}")
                    children_abstracts[child_index[path]] = {
                        "name": path.rsplit("/", 1)[-1],
                        "abstract": abstract,
                    }
                pending = len(required_file_paths) + len(required_children_dirs)
                node = DirNode(
                    uri=dir_uri,
                    children_dirs=children_dirs,
                    file_paths=file_paths,
                    file_index=file_index,
                    child_index=child_index,
                    file_summaries=file_summaries,
                    children_abstracts=children_abstracts,
                    pending=pending,
                    pending_snapshot=pending_snapshot,
                    sampled_children_dirs=sampled_children_dirs,
                    sampled_file_paths=sampled_file_paths,
                    dispatched=True,
                )
                self._nodes[dir_uri] = node
                for file_path in sorted(required_file_paths):
                    self._schedule_file(dir_uri, file_path)
                for child_uri in sorted(required_children_dirs):
                    self._schedule_dir(child_uri, dir_uri)
                if pending == 0:
                    self._schedule_overview(dir_uri)
                return False
            # Recursive/initial work still maintains every file. Incremental
            # parent aggregation prepares only sampled inputs plus files that
            # changed and therefore need their own vector maintenance.
            required_file_paths = (
                set(file_paths)
                if self._recursive
                else (
                    set(file_paths) & self._changed_paths
                    if not self._aggregate_directory
                    else (
                        sampled_file_paths | (set(file_paths) & self._changed_paths)
                        if self._incremental_update
                        else set(sampled_file_paths)
                    )
                )
            )
            if directory_refresh:
                # The directory renderer reads the saved memory fields. The
                # write already handles indexing individual memory files.
                required_file_paths = set()
            if (
                self._aggregate_directory
                and self._incremental_update
                and not self._skip_vectorization
            ):
                missing_abstracts = (
                    required_file_paths
                    - self._changed_paths
                    - {uri for uri, abstract in self._file_abstracts.items() if abstract.strip()}
                )
                if missing_abstracts:
                    try:
                        abstracts = await self._processor._load_indexed_file_summaries(
                            sorted(missing_abstracts), ctx=self._ctx
                        )
                        self._file_abstracts.update(abstracts)
                    except LockAcquisitionError:
                        raise
                    except Exception as exc:
                        raise RuntimeError(f"Failed to load L2 abstracts for {dir_uri}") from exc
            cached_files: List[Optional[Dict[str, str]]] = [None] * len(file_paths)
            cached_children: List[Optional[Dict[str, str]]] = [None] * len(children_dirs)
            for path in file_paths:
                if path in self._changed_paths or path not in self._file_abstracts:
                    continue
                summary = self._file_abstracts[path]
                if not summary.strip():
                    continue
                cached_files[file_index[path]] = {
                    "name": path.rsplit("/", 1)[-1],
                    "summary": summary,
                }
                self._file_change_status[path] = False
                required_file_paths.discard(path)
            pending = len(required_file_paths) + (len(children_dirs) if self._recursive else 0)
            node = DirNode(
                uri=dir_uri,
                children_dirs=children_dirs,
                file_paths=file_paths,
                file_index=file_index,
                child_index=child_index,
                file_summaries=cached_files,
                children_abstracts=cached_children,
                pending=pending,
                pending_snapshot=pending_snapshot,
                sampled_children_dirs=sampled_children_dirs,
                sampled_file_paths=sampled_file_paths,
                dispatched=True,
            )
            self._nodes[dir_uri] = node

            if pending == 0:
                self._schedule_overview(dir_uri)
                return False

            for file_path in file_paths:
                if file_path not in required_file_paths:
                    continue
                self._schedule_file(dir_uri, file_path)

            if children_dirs:
                if self._recursive:
                    for child_uri in children_dirs:
                        self._schedule_dir(child_uri, dir_uri)
            return False
        except LockAcquisitionError:
            # A content-write message can be dequeued before the writer releases
            # its exact-path lease. Let SemanticProcessor re-enqueue this
            # recoverable conflict instead of acknowledging unfinished file work.
            if aggregation is not None:
                aggregation.status = "failed"
            raise
        except Exception as e:
            if aggregation is not None:
                aggregation.status = "failed"
            logger.debug(
                "Failed to dispatch directory %s: %s",
                safe_uri_for_log(str(dir_uri)),
                type(e).__name__,
            )
            self._handle_node_failure(dir_uri, e)
            raise

    @staticmethod
    def _summary_is_ready(value: str) -> bool:
        summary = value.strip()
        return bool(summary) and not summary.endswith(
            ("[Directory abstract is not ready]", "[Directory overview is not ready]")
        )

    async def _load_existing_summaries(
        self,
        candidates: List[tuple[str, str]],
    ) -> Dict[tuple[str, str], Dict[str, str]]:
        file_paths = [uri for kind, uri in candidates if kind == "file"]
        file_summaries = await self._processor._load_indexed_file_summaries(
            file_paths, ctx=self._ctx
        )
        loaded: Dict[tuple[str, str], Dict[str, str]] = {}
        for file_path in file_paths:
            summary = str(file_summaries.get(file_path) or "").strip()
            if self._summary_is_ready(summary):
                loaded[("file", file_path)] = {
                    "name": file_path.rsplit("/", 1)[-1],
                    "summary": summary,
                }

        child_uris = [uri for kind, uri in candidates if kind == "directory"]
        if child_uris:
            results = await asyncio.gather(
                *[self._viking_fs.abstract(uri, ctx=self._ctx) for uri in child_uris],
                return_exceptions=True,
            )
            for child_uri, result in zip(child_uris, results, strict=True):
                if isinstance(result, BaseException):
                    continue
                abstract = str(result or "").strip()
                if self._summary_is_ready(abstract):
                    loaded[("directory", child_uri)] = {
                        "name": child_uri.rsplit("/", 1)[-1],
                        "abstract": abstract,
                    }
        return loaded

    async def _prepare_directory_from_summaries(
        self,
        dir_uri: str,
        children_dirs: List[str],
        file_paths: List[str],
    ) -> DirNode:
        """Sample the target directory first, then read only existing summaries."""
        candidates = sorted(
            [("file", uri) for uri in file_paths] + [("directory", uri) for uri in children_dirs],
            key=lambda item: (item[1].rsplit("/", 1)[-1], item[0], item[1]),
        )
        primary = deterministic_sample(
            candidates, get_openviking_config().semantic.overview_sample_limit
        )
        loaded = await self._load_existing_summaries(primary)
        selected = [candidate for candidate in primary if candidate in loaded]

        inspected = set(primary)
        selected.sort(key=lambda item: (item[1].rsplit("/", 1)[-1], item[0], item[1]))
        selected_files = [uri for kind, uri in selected if kind == "file"]
        selected_dirs = [uri for kind, uri in selected if kind == "directory"]
        for file_path in selected_files:
            self._record_summary_source(dir_uri, file_path, "abstract")
        missing_count = (
            sum(1 for candidate in inspected if candidate not in loaded)
            if len(inspected) == len(candidates)
            else None
        )
        pending_snapshot = await read_abstract_overview_pending_snapshot(
            viking_fs=self._viking_fs,
            dir_uri=dir_uri,
            ctx=self._ctx,
            lock=self._lock,
        )
        return DirNode(
            uri=dir_uri,
            children_dirs=selected_dirs,
            file_paths=selected_files,
            file_index={uri: idx for idx, uri in enumerate(selected_files)},
            child_index={uri: idx for idx, uri in enumerate(selected_dirs)},
            file_summaries=[loaded[("file", uri)] for uri in selected_files],
            children_abstracts=[loaded[("directory", uri)] for uri in selected_dirs],
            pending=0,
            pending_snapshot=pending_snapshot,
            total_entries=len(candidates),
            missing_summary_entries=missing_count,
            transfer_inputs_ready=not candidates or bool(selected),
            dispatched=True,
        )

    async def _list_dir(self, uri: str, from_hint: str) -> tuple[list[str], list[str]]:
        """List directory entries and return (child_dirs, file_paths)."""
        if self._semantic_plan is not None:
            return self._plan_children.get(uri.rstrip("/"), ([], []))
        if self._artifact_files and self._root_uri:
            return self._list_artifact_dir(uri)
        try:
            entries = await self._viking_fs.ls(uri, node_limit=LS_ALL_NODES, ctx=self._ctx)
        except Exception as e:
            logger.debug(
                "Failed to list directory %s: %s from %s",
                safe_uri_for_log(str(uri)),
                type(e).__name__,
                short_hash(str(from_hint)),
            )
            raise

        children_dirs: List[str] = []
        file_paths: List[str] = []

        for entry in entries:
            name = entry.get("name", "")
            if not name or name.startswith(".") or name in [".", ".."] or name in _SKIP_FILENAMES:
                continue

            item_uri = VikingURI(uri).join(name).uri
            if entry.get("isDir", False):
                children_dirs.append(item_uri)
            else:
                file_paths.append(item_uri)

        return sorted(children_dirs), sorted(file_paths)

    def _list_artifact_dir(self, uri: str) -> tuple[list[str], list[str]]:
        root = self._root_uri.rstrip("/")
        current = uri.rstrip("/")
        if current == root:
            prefix = ""
        elif current.startswith(f"{root}/"):
            prefix = current[len(root) + 1 :] + "/"
        else:
            return [], []

        child_dirs: set[str] = set()
        file_paths: list[str] = []
        for rel_path in self._artifact_files:
            if not rel_path.startswith(prefix):
                continue
            remainder = rel_path[len(prefix) :]
            if not remainder:
                continue
            head, separator, _ = remainder.partition("/")
            if not head or head.startswith(".") or head in _SKIP_FILENAMES:
                continue
            child_uri = VikingURI(current).join(head).uri
            if separator:
                child_dirs.add(child_uri)
            else:
                file_paths.append(child_uri)
        return sorted(child_dirs), sorted(file_paths)

    def _get_target_file_path(self, current_uri: str) -> Optional[str]:
        if not self._incremental_update or not self._target_uri or not self._root_uri:
            logger.debug(
                "Invalid target_uri or root_uri for incremental update: target_uri=%s, root_uri=%s",
                safe_uri_for_log(str(self._target_uri)),
                safe_uri_for_log(str(self._root_uri)),
            )
            return None
        if self._target_uri != self._root_uri:
            logger.debug(
                "Incremental semantic update expects target_uri == root_uri: target_uri=%s, root_uri=%s",
                safe_uri_for_log(str(self._target_uri)),
                safe_uri_for_log(str(self._root_uri)),
            )
            return None
        return current_uri

    def _is_direct_incremental_update(self) -> bool:
        return self._semantic_plan is not None or (
            self._incremental_update
            and self._changes_provided
            and self._target_uri == self._root_uri
        )

    def _directory_entries_changed(self, dir_uri: str) -> bool:
        """Return whether this directory subtree gained or lost an entry."""
        normalized = dir_uri.rstrip("/")
        prefix = normalized + "/"
        return any(
            path == normalized or path.startswith(prefix) for path in self._tree_changed_paths
        )

    def _ingest_options_for_file(self, file_path: str) -> IngestOptions:
        if self._generation_trigger == "content_write":
            options = self._file_ingest_options.get(file_path.rstrip("/"))
            if options is not None:
                return options
        if self._generation_trigger == "content_write" and file_path not in self._changed_paths:
            return IngestOptions(acl_update=self._ingest_options.acl_update)
        return self._ingest_options

    def _ingest_options_for_directory(self) -> IngestOptions:
        if self._generation_trigger == "content_write":
            return IngestOptions(acl_update=self._ingest_options.acl_update)
        return self._ingest_options

    def _plan_scalar_override(self, uri: str, level: int) -> Optional[Dict[str, Any]]:
        entry = self._plan_entries_by_uri.get(uri.rstrip("/"))
        if entry is None:
            return None
        slot = entry.slot(level)
        return slot.scalar_override() if slot is not None else None

    def _plan_field_patch(self, uri: str, level: int) -> FieldPatch | None:
        entry = self._plan_entries_by_uri.get(uri.rstrip("/"))
        slot = entry.slot(level) if entry is not None else None
        return slot.field_patch if slot is not None else None

    async def _check_file_content_changed(self, file_path: str) -> bool:
        if self._is_direct_incremental_update():
            return file_path in self._changed_paths
        target_path = self._get_target_file_path(file_path)
        if not target_path:
            return True
        try:
            current_stat = await self._viking_fs.stat_raw(file_path, ctx=self._ctx)
            target_stat = await self._viking_fs.stat_raw(target_path, ctx=self._ctx)
            current_size = current_stat.get("size") if isinstance(current_stat, dict) else None
            target_size = target_stat.get("size") if isinstance(target_stat, dict) else None
            if current_size is not None and target_size is not None and current_size != target_size:
                return True
            current_content = await self._viking_fs.read_file(file_path, ctx=self._ctx)
            target_content = await self._viking_fs.read_file(target_path, ctx=self._ctx)
            return current_content != target_content
        except Exception:
            return True

    async def _read_existing_summary(
        self, file_path: str, *, require_nonempty: bool = False
    ) -> Optional[Dict[str, str]]:
        """Read a supplied L2 abstract.

        Args:
            file_path: Current file path

        Returns:
            Summary dict with 'name' and 'summary' keys, or None if not found
        """
        target_path = self._get_target_file_path(file_path)
        if not target_path:
            return None
        vector_abstract = self._file_abstracts.get(target_path.rstrip("/"))
        if vector_abstract and (not require_nonempty or vector_abstract.strip()):
            return {
                "name": file_path.rsplit("/", 1)[-1],
                "summary": vector_abstract,
            }

        return None

    async def _check_dir_children_changed(
        self, dir_uri: str, current_files: List[str], current_dirs: List[str]
    ) -> bool:
        if self._is_direct_incremental_update():
            node = self._nodes.get(dir_uri)
            if node is not None and node.pending_snapshot > 0:
                return True
            if any(uri.rsplit("/", 1)[0] == dir_uri for uri in self._changed_paths):
                return True
            if self._directory_entries_changed(dir_uri):
                return True
            for current_file in current_files:
                default_changed = (
                    self._plan_entries_by_uri[current_file].semantic_action
                    is not SemanticAction.REUSE
                    if self._semantic_plan is not None
                    else True
                )
                if self._file_change_status.get(current_file, default_changed):
                    return True
            for current_dir in current_dirs:
                default_changed = (
                    self._plan_entries_by_uri[current_dir].semantic_action
                    is not SemanticAction.REUSE
                    if self._semantic_plan is not None
                    else True
                )
                if self._dir_change_status.get(current_dir, default_changed):
                    return True
            return False

        target_path = self._get_target_file_path(dir_uri)
        if not target_path:
            return True
        try:
            target_dirs, target_files = await self._list_dir(
                target_path, "_check_dir_children_changed"
            )
            current_file_names = {f.split("/")[-1] for f in current_files}
            target_file_names = {f.split("/")[-1] for f in target_files}
            if current_file_names != target_file_names:
                return True
            current_dir_names = {d.split("/")[-1] for d in current_dirs}
            target_dir_names = {d.split("/")[-1] for d in target_dirs}
            if current_dir_names != target_dir_names:
                return True
            for current_file in current_files:
                if self._file_change_status.get(current_file, True):
                    return True
            for current_dir in current_dirs:
                if self._dir_change_status.get(current_dir, True):
                    return True
            return False
        except Exception:
            return True

    async def _read_existing_overview_abstract(
        self, dir_uri: str
    ) -> tuple[Optional[str], Optional[str]]:
        if self._semantic_plan is not None:
            snapshot_overview = self._source_contents.get((dir_uri.rstrip("/"), 1))
            snapshot_abstract = self._source_contents.get((dir_uri.rstrip("/"), 0))
            if snapshot_overview is not None or snapshot_abstract is not None:
                return (
                    str(snapshot_overview) if snapshot_overview is not None else None,
                    str(snapshot_abstract) if snapshot_abstract is not None else None,
                )
            entry = self._plan_entries_by_uri.get(dir_uri.rstrip("/"))
            if entry is None:
                return None, None
            overview = self._entry_record_abstract(entry, 1) or None
            abstract = self._entry_record_abstract(entry, 0) or None
            return overview, abstract
        target_path = self._get_target_file_path(dir_uri)
        if not target_path:
            return None, None
        try:
            overview = await self._viking_fs.read_file(f"{target_path}/.overview.md", ctx=self._ctx)
            abstract = await self._viking_fs.read_file(f"{target_path}/.abstract.md", ctx=self._ctx)
            return body_for_preview(overview), body_for_preview(abstract)
        except Exception:
            return None, None

    async def _file_summary_task(self, parent_uri: str, file_path: str) -> None:
        """Generate file summary and notify parent completion."""

        file_name = file_path.split("/")[-1]
        need_vectorize = True
        semantic_succeeded = True
        fallback_reason = None
        file_content = None
        try:
            summary_dict = None
            if self._incremental_update:
                content_changed = await self._check_file_content_changed(file_path)
                self._file_change_status[file_path] = content_changed
                if not content_changed:
                    summary_dict = await self._read_existing_summary(
                        file_path, require_nonempty=True
                    )
                    if summary_dict is not None:
                        need_vectorize = False
                        self._record_summary_source(parent_uri, file_path, "abstract")
                    else:
                        self._file_change_status[file_path] = True
            else:
                self._file_change_status[file_path] = True
            if summary_dict is None:
                file_content = self._source_contents.get((file_path.rstrip("/"), 2))
                if file_content is not None and not isinstance(file_content, bytes):
                    raise ValueError(f"file vector source must be bytes: {file_path}")
                if file_content is None and hasattr(self._viking_fs, "read_file_bytes"):
                    file_content = await self._viking_fs.read_file_bytes(file_path, ctx=self._ctx)
                summary_kwargs: Dict[str, Any] = {
                    "llm_sem": self._llm_sem,
                    "ctx": self._ctx,
                }
                if file_content is not None:
                    summary_kwargs["file_content"] = file_content
                self._record_summary_source(parent_uri, file_path, "generated")
                summary_dict = await self._processor._generate_single_file_summary(
                    file_path, **summary_kwargs
                )
        except (AbstractOverviewFormatError, FileNotFoundError, ValueError):
            self._record_summary_failure(parent_uri, file_path)
            # A generated sidecar that opted into OKF must never be treated as
            # an empty file summary; doing so would silently feed metadata or
            # corrupted YAML into a later regeneration.
            raise
        except Exception as e:
            self._record_summary_failure(parent_uri, file_path)
            logger.info(
                "Failed to generate summary for %s: %s",
                safe_path_for_log(str(file_path)),
                type(e).__name__,
            )
            if self._context_type == "resource" and self._write_embedding is None:
                from openviking.utils.embedding_utils import (
                    _coerce_text_file_content,
                    _is_text_content,
                    _looks_like_binary_bytes,
                    _resolve_resource_content_type,
                )

                kind = model_error_kind(e)
                if kind is None:
                    raise
                can_fallback = False
                if file_content and not self._skip_vectorization:
                    content_type = await _resolve_resource_content_type(
                        file_path, file_name, self._viking_fs, self._ctx, file_content=file_content
                    )
                    can_fallback = (
                        _is_text_content(file_name, content_type)
                        and not _looks_like_binary_bytes(file_content)
                        and bool(_coerce_text_file_content(file_content).strip())
                    )
                if can_fallback:
                    fallback_reason = kind.value
                else:
                    self._handle_node_failure(file_path, e)
            else:
                self._handle_node_failure(file_path, e)
            record_summary_degradation(e, summary_type="file", account_id=self._ctx.account_id)
            summary_dict = {"name": file_name, "summary": ""}
            semantic_succeeded = False
        finally:
            self._stats.done_nodes += 1
            self._stats.in_progress_nodes = max(0, self._stats.in_progress_nodes - 1)

        if self._closed:
            return
        from openviking.storage.context_update_plan import (
            IndexAction,
            SemanticTreeEntry,
        )

        entry = self._plan_entries_by_uri.get(file_path.rstrip("/"))
        slot = entry.slot(2) if isinstance(entry, SemanticTreeEntry) else None
        if isinstance(entry, SemanticTreeEntry):
            need_vectorize = bool(
                (semantic_succeeded or fallback_reason is not None)
                and slot is not None
                and slot.action in {IndexAction.UPSERT, IndexAction.MERGE}
            )
        if need_vectorize and not self._skip_vectorization:
            use_summary = self._is_code_repo and bool(summary_dict.get("summary"))
            try:
                vectorize_kwargs: Dict[str, Any] = {}
                if self._write_embedding is not None:
                    vectorize_kwargs["write_embedding"] = self._write_embedding
                if file_content is not None:
                    vectorize_kwargs["file_content"] = file_content
                if self._telemetry_id is not None:
                    vectorize_kwargs["telemetry_id"] = self._telemetry_id
                if self._materialize_content:
                    vectorize_kwargs["materialize_content"] = True
                manifest_md5 = self._file_md5s.get(file_path.rstrip("/")) or None
                if file_content is not None and not manifest_md5:
                    file_md5 = content_md5(file_content)
                else:
                    file_md5 = manifest_md5
                if self._semantic_plan is not None:
                    vectorize_kwargs["scalar_override"] = self._plan_scalar_override(file_path, 2)
                    vectorize_kwargs["field_patch"] = self._plan_field_patch(file_path, 2)
                    vectorize_kwargs["action"] = slot.action.value if slot is not None else "upsert"
                elif action := self._file_vector_actions.get(file_path.rstrip("/")):
                    vectorize_kwargs["action"] = action
                if fallback_reason is not None:
                    vectorize_kwargs["use_content"] = True
                    # Only a summary of these same bytes is safe to retain.
                    if slot is not None and (slot.existing_fields or {}).get("md5") == file_md5:
                        summary_dict = {"name": file_name, "summary": slot.abstract}
                enqueued = await self._processor._vectorize_single_file(
                    parent_uri=parent_uri,
                    context_type=self._context_type,
                    file_path=file_path,
                    summary_dict=summary_dict,
                    ctx=self._ctx,
                    use_summary=use_summary,
                    ingest_options=(
                        IngestOptions(acl_update=self._ingest_options.acl_update)
                        if self._semantic_plan is not None
                        else self._ingest_options_for_file(file_path)
                    ),
                    file_md5=file_md5,
                    **vectorize_kwargs,
                )
                if fallback_reason is not None:
                    if not enqueued:
                        raise OpenVikingError(
                            f"Raw-content fallback did not enqueue embedding for {file_path}",
                            code="PROCESSING_ERROR",
                        )
                    await self._record_summary_fallback(file_path, fallback_reason)
                if enqueued and slot is not None:
                    self._scheduled_vector_record_ids.add(slot.record_id)
                    self._stats.indexed_records += 1
            except Exception as e:
                logger.debug(
                    "Failed to schedule vectorization for %s: %s",
                    safe_path_for_log(str(file_path)),
                    type(e).__name__,
                )
                if self._context_type != "skill":
                    raise
                self._handle_node_failure(file_path, e)
        await self._on_file_done(
            parent_uri,
            file_path,
            {
                "name": str(summary_dict.get("name") or file_name),
                "summary": str(summary_dict.get("summary") or ""),
            },
        )

    async def _record_summary_fallback(self, uri: str, reason: str) -> None:
        task = get_task_context()
        if task is not None:
            from openviking.service.task.tracker import get_task_tracker

            # Atomic per-URI merge survives concurrent files, queue replay and worker restart.
            await get_task_tracker().patch_task(
                task.task_id,
                TaskPatch(meta={"semantic_degradations": {uri: reason}}),
                account_id=task.account_id,
                user_id=task.user_id,
            )
        logger.info(
            "File summary degraded; raw-content embedding enqueued uri=%s reason=%s",
            safe_uri_for_log(uri),
            reason,
            extra={"degraded": True},
        )

    async def _on_file_done(
        self, parent_uri: str, file_path: str, summary_dict: Dict[str, str]
    ) -> None:
        node = self._nodes.get(parent_uri)
        if not node:
            return

        async with node.lock:
            idx = node.file_index.get(file_path)
            if idx is not None and (
                node.sampled_file_paths is None or file_path in node.sampled_file_paths
            ):
                node.file_summaries[idx] = summary_dict
            node.pending -= 1
            if node.pending == 0 and not node.overview_scheduled:
                self._schedule_overview(parent_uri)

    async def _on_child_done(self, parent_uri: str, child_uri: str, abstract: str) -> None:
        node = self._nodes.get(parent_uri)
        if not node:
            return

        child_name = child_uri.split("/")[-1]
        async with node.lock:
            idx = node.child_index.get(child_uri)
            if idx is not None and (
                node.sampled_children_dirs is None or child_uri in node.sampled_children_dirs
            ):
                node.children_abstracts[idx] = {"name": child_name, "abstract": abstract}
            node.pending -= 1
            if node.pending == 0 and not node.overview_scheduled:
                self._schedule_overview(parent_uri)

    def _schedule_overview(self, dir_uri: str) -> None:
        node = self._nodes.get(dir_uri)
        if not node or node.overview_scheduled:
            return
        node.overview_scheduled = True
        self._schedule_work(SemanticTreeWork(kind="overview", dir_uri=dir_uri))

    def _finalize_file_summaries(self, node: DirNode) -> List[Dict[str, str]]:
        summaries: List[Dict[str, str]] = []
        for idx, file_path in enumerate(node.file_paths):
            if node.sampled_file_paths is not None and file_path not in node.sampled_file_paths:
                continue
            item = node.file_summaries[idx]
            if item is None:
                summaries.append({"name": file_path.split("/")[-1], "summary": ""})
            else:
                summaries.append(item)
        return summaries

    @property
    def stale(self) -> bool:
        return self._stale

    async def _finalize_children_abstracts(self, node: DirNode) -> List[Dict[str, str]]:
        results: List[Dict[str, str]] = []
        for idx, child_uri in enumerate(node.children_dirs):
            if (
                node.sampled_children_dirs is not None
                and child_uri not in node.sampled_children_dirs
            ):
                continue
            item = node.children_abstracts[idx]
            if item is None:
                try:
                    abstract = await self._viking_fs.abstract(child_uri, ctx=self._ctx)
                except Exception:
                    abstract = ""
                results.append({"name": child_uri.split("/")[-1], "abstract": abstract})
            else:
                results.append(item)
        return results

    async def _is_stale(self) -> bool:
        if not self._coalesce_key or self._coalesce_version <= 0:
            return False
        from openviking.storage.queuefs.semantic_queue import is_semantic_coalesce_stale

        return await is_semantic_coalesce_stale(
            self._coalesce_key, self._coalesce_version, agfs=self._viking_fs._async_agfs
        )

    async def _write_directory_semantics(
        self,
        dir_uri: str,
        overview: str | None,
        abstract: str | None,
        *,
        total_entries: int,
        sampled_entries: int,
        missing_summary_entries: Optional[int] = None,
        preset_abstract: bool = False,
        existing_raw: Mapping[int, str | bytes] | None = None,
    ) -> AbstractOverviewWriteResult:
        if self._generation_trigger == "directory_refresh" and not await self._viking_fs.exists(
            dir_uri, ctx=self._ctx
        ):
            self._stale = True
            return AbstractOverviewWriteResult(wrote=False)
        metadata: Dict[str, Any] = {
            "generated_by": {
                "component": "SemanticProcessor",
                "trigger": self._generation_trigger,
            },
            "freshness": freshness_metadata(
                total_entries,
                sampled_entries,
                missing_summary_entries=missing_summary_entries,
            ),
        }
        source_root = self._semantic_resource_root or self._root_uri
        if dir_uri == source_root and self._source and "kind" in self._source:
            metadata["source"] = self._source
        abstract_source = (
            self._source
            if self._source
            and self._source.get("scope") == "document"
            and source_root
            and dir_uri.startswith(source_root + "/")
            else None
        )
        if preset_abstract:
            metadata["maintenance"] = "manual"
        if existing_raw is None and self._source_raw_contents is not None:
            existing_raw = {
                level: raw
                for level in (0, 1)
                if (raw := self._source_raw_contents.get((dir_uri, level))) is not None
            }
        wrote = await run_to_completion(
            lambda: write_abstract_overview(
                viking_fs=self._viking_fs,
                dir_uri=dir_uri,
                overview=overview,
                abstract=abstract,
                ctx=self._ctx,
                is_stale=self._is_stale,
                metadata=metadata,
                consume_pending=self._nodes[dir_uri].pending_snapshot,
                lock=self._lock,
                log_prefix="[SemanticTree]",
                existing_raw=existing_raw,
                abstract_source=abstract_source,
            )
        )
        if not wrote.wrote:
            self._stale = True
        return wrote

    async def _overview_task(self, dir_uri: str) -> None:
        node = self._nodes.get(dir_uri)
        if not node:
            return
        skill_definition_changed = (
            self._context_type == "skill"
            and classify_uri(dir_uri).is_skill_root
            and f"{dir_uri}/SKILL.md" in self._changed_paths
        )
        if not self._aggregate_directory and not skill_definition_changed:
            # Deferred aggregation still ran changed-file work. Finish without
            # touching directory sidecars or their vectors.
            self._stats.done_nodes += 1
            self._stats.in_progress_nodes = max(0, self._stats.in_progress_nodes - 1)
            self._release_dir_node(dir_uri)
            if dir_uri == self._root_uri and self._root_done:
                self._root_done.set()
            return
        need_vectorize = True
        children_changed = True
        should_write = True
        write_result = AbstractOverviewWriteResult(wrote=False)
        abstract: Optional[str] = None
        overview: Optional[str] = None
        total_entries = (
            node.total_entries
            if node.total_entries is not None
            else len(node.file_paths) + len(node.children_dirs)
        )
        sampled_entries = 0
        preset_abstract = False
        directory_refresh = self._generation_trigger == "directory_refresh"
        try:
            if self._context_type == "skill" and classify_uri(dir_uri).is_skill_root:
                overview, abstract = await self._processor._skill_root_semantics(
                    dir_uri,
                    ctx=self._ctx,
                    skill_content=self._source_contents.get((f"{dir_uri}/SKILL.md", 2)),
                )
            elif self._generation_trigger == "content_copy" and not node.transfer_inputs_ready:
                need_vectorize = False
                should_write = False
            elif (
                self._incremental_update
                and self._generation_trigger not in _DIRECTORY_REFRESH_TRIGGERS
                and self._generation_trigger not in {"content_copy", "reindex"}
            ):
                children_changed = await self._check_dir_children_changed(
                    dir_uri, node.file_paths, node.children_dirs
                )

                if not children_changed:
                    overview, abstract = await self._read_existing_overview_abstract(dir_uri)
                    should_write = overview is None or abstract is None
                    plan_entry = self._plan_entries_by_uri.get(dir_uri.rstrip("/"))
                    if (
                        self._semantic_plan is not None
                        and plan_entry is not None
                        and plan_entry.repair
                    ):
                        # RFV maintenance uses ``repair`` for both stale semantic
                        # input and force rebuilds. Regenerate through the normal
                        # semantic action before emitting its planned index slots.
                        overview = None
                        abstract = None
                        should_write = True
                    need_vectorize = should_write
                    children_changed = should_write
            if should_write and (overview is None or abstract is None):
                async with node.lock:
                    file_summaries = self._finalize_file_summaries(node)
                    children_abstracts = await self._finalize_children_abstracts(node)
                async with self._llm_sem:
                    generated = await self._processor._generate_directory_semantics(
                        dir_uri,
                        file_summaries,
                        children_abstracts,
                        ctx=self._ctx,
                        total_entries=total_entries,
                    )
                overview, abstract = generated.overview, generated.abstract
                preset_abstract = generated.preset_abstract
                sampled_entries = len(file_summaries) + len(children_abstracts)

            if self._closed:
                return

            # Persist sidecars before publishing their directory vectors.
            if should_write:
                try:
                    write_result = await self._write_directory_semantics(
                        dir_uri,
                        overview,
                        abstract,
                        total_entries=total_entries,
                        sampled_entries=sampled_entries,
                        missing_summary_entries=node.missing_summary_entries,
                        preset_abstract=preset_abstract,
                    )
                    if write_result.abstract is not None:
                        abstract = write_result.abstract
                    if dir_uri == self._root_uri:
                        self._root_write_result = write_result
                    if not write_result.wrote:
                        need_vectorize = False
                except AbstractOverviewFormatError:
                    raise
                except Exception as exc:
                    self._handle_node_failure(dir_uri, exc)
                    if self._semantic_plan is not None:
                        self.fail(exc)
                        return
                    raise

        except AbstractOverviewFormatError:
            raise
        except Exception as e:
            if directory_refresh:
                raise
            logger.debug(
                "Failed to generate overview for %s: %s",
                safe_uri_for_log(str(dir_uri)),
                type(e).__name__,
            )
            if aggregation := self._parent_aggregation_stats.get(dir_uri):
                aggregation.status = "failed"
            self._handle_node_failure(dir_uri, e)
            record_summary_degradation(e, summary_type="directory", account_id=self._ctx.account_id)
        else:
            slots = {}
            if self._semantic_plan is not None:
                entry = self._plan_entries_by_uri.get(dir_uri.rstrip("/"))
                slots = {slot.level: slot for slot in entry.index_slots} if entry else {}

            enqueued_levels: set[int] = set()
            if need_vectorize and not self._skip_vectorization:
                try:
                    directory_vector_kwargs: Dict[str, Any] = {}
                    if self._write_embedding is not None:
                        directory_vector_kwargs["write_embedding"] = self._write_embedding
                    include_abstract = abstract is not None
                    include_overview = overview is not None
                    if not include_overview:
                        vector_store = self._viking_fs._get_vector_store()
                        if vector_store is not None:
                            record_id = vector_record_id(
                                self._ctx.account_id, dir_uri, ContextLevel.OVERVIEW
                            )
                            await vector_store.strict_delete([record_id], ctx=self._ctx)
                        directory_vector_kwargs["include_overview"] = False
                    if not include_abstract:
                        directory_vector_kwargs["include_abstract"] = False
                    if self._semantic_plan is not None:
                        from openviking.storage.context_update_plan import (
                            IndexAction,
                        )

                        def should_emit(level: int) -> bool:
                            slot = slots.get(level)
                            if slot is None or slot.action not in {
                                IndexAction.UPSERT,
                                IndexAction.MERGE,
                            }:
                                return False
                            old_body = slot.abstract
                            new_body = abstract if level == 0 else overview
                            return entry.repair or not old_body or old_body != new_body

                        include_abstract = include_abstract and should_emit(0)
                        include_overview = include_overview and should_emit(1)
                        directory_vector_kwargs = {
                            "scalar_overrides": {
                                level: values
                                for level in (0, 1)
                                if (values := self._plan_scalar_override(dir_uri, level))
                            },
                            "actions": {
                                level: slot.action
                                for level, slot in slots.items()
                                if slot.action in {IndexAction.UPSERT, IndexAction.MERGE}
                            },
                            "field_patches": {
                                level: slot.field_patch
                                for level, slot in slots.items()
                                if slot.field_patch is not None
                            },
                            "include_abstract": include_abstract,
                            "include_overview": include_overview,
                            "md5s": {
                                0: content_md5((abstract or "").encode("utf-8")),
                                1: content_md5((overview or "").encode("utf-8")),
                            },
                        }
                    if self._telemetry_id is not None:
                        directory_vector_kwargs["telemetry_id"] = self._telemetry_id
                    if include_abstract or include_overview:
                        enqueued_levels = await self._processor._vectorize_directory(
                            dir_uri,
                            context_type=self._context_type,
                            abstract=abstract or "",
                            overview=overview or "",
                            ctx=self._ctx,
                            ingest_options=(
                                IngestOptions(
                                    acl_update=self._ingest_options.acl_update,
                                    item_root=self._ingest_options.item_root,
                                )
                                if self._semantic_plan is not None
                                else self._ingest_options_for_directory()
                            ),
                            **(
                                {"skill_source_path": (self._source or {}).get("path", "")}
                                if self._context_type == "skill"
                                and classify_uri(dir_uri).is_skill_root
                                else {}
                            ),
                            **directory_vector_kwargs,
                        )
                    else:
                        enqueued_levels = set()
                except Exception as e:
                    logger.debug(
                        "Failed to schedule vectorization for %s: %s",
                        safe_uri_for_log(str(dir_uri)),
                        type(e).__name__,
                    )
                    if self._context_type != "skill":
                        raise
                    self._handle_node_failure(dir_uri, e)

            for level, slot in sorted(slots.items()):
                if (
                    level in enqueued_levels
                    or not slot.fallback_to_patch
                    or slot.field_patch is None
                ):
                    continue
                enqueued = await self._processor._update_vector_fields(
                    record_id=slot.record_id,
                    uri=dir_uri,
                    level=level,
                    field_patch=slot.field_patch.with_seed(
                        {
                            **dict(slot.existing_fields or {}),
                            "uri": dir_uri,
                            "level": level,
                            "account_id": self._ctx.account_id,
                        }
                    ),
                    **(
                        {"write_embedding": self._write_embedding}
                        if self._write_embedding is not None
                        else {}
                    ),
                    ctx=self._ctx,
                    **(
                        {"telemetry_id": self._telemetry_id}
                        if self._telemetry_id is not None
                        else {}
                    ),
                )
                if enqueued:
                    enqueued_levels.add(level)

            if self._semantic_plan is not None:
                self._scheduled_vector_record_ids.update(
                    slot.record_id for slot in slots.values() if slot.level in enqueued_levels
                )
                self._stats.indexed_records += len(enqueued_levels)
        finally:
            self._stats.done_nodes += 1
            self._stats.in_progress_nodes = max(0, self._stats.in_progress_nodes - 1)

        self._dir_change_status[dir_uri] = children_changed

        parent_uri = self._parent.get(dir_uri)
        if parent_uri is None:
            self._release_dir_node(dir_uri)
            if self._root_done:
                self._root_done.set()
            return

        await self._on_child_done(parent_uri, dir_uri, abstract or "")
        self._release_dir_node(dir_uri)

    def get_stats(self) -> SemanticTreeStats:
        return SemanticTreeStats(
            total_nodes=self._stats.total_nodes,
            pending_nodes=self._stats.pending_nodes,
            in_progress_nodes=self._stats.in_progress_nodes,
            done_nodes=self._stats.done_nodes,
            failures=list(self._stats.failures),
            failure_errors=list(self._stats.failure_errors),
            indexed_records=self._stats.indexed_records,
        )

    @property
    def root_write_result(self) -> AbstractOverviewWriteResult:
        """Visible-body changes produced for the executor root."""

        return self._root_write_result

    @property
    def scheduled_vector_record_ids(self) -> frozenset[str]:
        return frozenset(self._scheduled_vector_record_ids)


if False:  # pragma: no cover - for type checkers only
    from openviking.storage.queuefs.semantic_processor import SemanticProcessor
