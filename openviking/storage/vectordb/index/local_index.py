# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import json
import logging
import math
import os
import shutil
import threading
import time
from contextlib import contextmanager, nullcontext
from pathlib import Path
from typing import Any, Dict, Iterable, Iterator, List, Optional, Tuple, Union

import openviking.storage.vectordb.engine as engine
from openviking.storage.vectordb.index.cuvs_index import (
    CuVSDenseIndex,
    CuVSMemoryBudgetError,
    CuVSNativeRouteError,
    CuVSSearchTelemetry,
    CuVSUnavailableError,
)
from openviking.storage.vectordb.index.index import IIndex
from openviking.storage.vectordb.store.data import CandidateData, DeltaRecord
from openviking.storage.vectordb.utils.constants import MANAGER_META_FILE, IndexFileMarkers
from openviking.storage.vectordb.utils.data_processor import DataProcessor
from openviking.storage.vectordb.utils.json_safety import safe_json_dumps
from openviking.storage.vectordb.utils.path_safety import (
    safe_join,
    safe_join_name,
)
from openviking.storage.vectordb.utils.validation import fix_fields_data, validate_name_str
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)

_DENSE_REBUILD_MEMORY_RETRY_BASE_SECONDS = 1.0
_DENSE_REBUILD_MEMORY_RETRY_MAX_SECONDS = 30.0


def normalize_vector(vector: List[float]) -> List[float]:
    """Perform L2 normalization on a vector.

    Args:
        vector: Input vector

    Returns:
        Normalized vector
    """
    if not vector:
        return vector

    # Calculate L2 norm
    norm = math.sqrt(sum(x * x for x in vector))

    # Avoid division by zero
    if norm == 0:
        return vector

    # Normalize
    return [x / norm for x in vector]


class _ReadWriteLock:
    """Writer-preferring lock for atomic mutation and concurrent warmed reads."""

    def __init__(self):
        self._condition = threading.Condition(threading.Lock())
        self._readers = 0
        self._writer = False
        self._waiting_writers = 0

    @contextmanager
    def read(self) -> Iterator[None]:
        with self._condition:
            while self._writer or self._waiting_writers:
                self._condition.wait()
            self._readers += 1
        try:
            yield
        finally:
            with self._condition:
                self._readers -= 1
                if self._readers == 0:
                    self._condition.notify_all()

    @contextmanager
    def write(self) -> Iterator[None]:
        with self._condition:
            self._waiting_writers += 1
            try:
                while self._writer or self._readers:
                    self._condition.wait()
                self._writer = True
            finally:
                self._waiting_writers -= 1
        try:
            yield
        finally:
            with self._condition:
                self._writer = False
                self._condition.notify_all()


class _CuVSBackgroundRebuildPending(Exception):
    """Internal signal used to route a dirty background index to native search."""


class PreparedIndexDeltas(list[DeltaRecord]):
    """Keep the original records iterable while carrying prepared native requests."""

    def __init__(
        self,
        records: List[DeltaRecord],
        *,
        upserts: Optional[List[engine.AddDataRequest]] = None,
        deletes: Optional[List[engine.DeleteDataRequest]] = None,
    ) -> None:
        super().__init__(records)
        self.upserts = upserts or []
        self.deletes = deletes or []


class IndexEngineProxy:
    """Proxy wrapper for the underlying index engine with vector normalization support.

    This class wraps the low-level IndexEngine implementation and provides:
    - Optional L2 normalization of vectors before indexing/search
    - Unified interface for search, data manipulation, and persistence operations
    - Conversion between application-level data structures and engine-level requests

    The proxy enables transparent vector normalization when configured, which is
    useful for distance metrics like cosine similarity that require normalized vectors.

    Attributes:
        index_engine: The underlying IndexEngine instance (C++ backend)
        normalize_vector_flag (bool): Whether to apply L2 normalization to vectors
    """

    def __init__(self, index_path_or_json: str, normalize_vector_flag: bool = False):
        """Initialize the index engine proxy.

        Args:
            index_path_or_json (str): Either a file path to load an existing index,
                or a JSON configuration string to create a new index.
            normalize_vector_flag (bool): If True, all vectors will be L2-normalized
                before being added to the index or used for search. Defaults to False.
        """
        self.index_engine: Optional[engine.IndexEngine] = engine.IndexEngine(
            index_path_or_json, normalize_vector_flag
        )
        self.normalize_vector_flag = normalize_vector_flag

    def search(
        self,
        query_vector: List[float],
        limit: int = 10,
        filters: Optional[Dict[str, Any]] = None,
        sparse_raw_terms: Optional[List[str]] = None,
        sparse_values: Optional[List[float]] = None,
        *,
        time_decay: Optional[Dict[str, Any]] = None,
    ) -> Union[
        Tuple[List[int], List[float]],
        Tuple[List[int], List[float], Dict[str, Any]],
    ]:
        if not self.index_engine:
            raise RuntimeError("Index engine not initialized")

        req = engine.SearchRequest()
        if query_vector:
            # If normalization is enabled, normalize the query vector
            if self.normalize_vector_flag:
                query_vector = normalize_vector(query_vector)
            req.query = query_vector
        req.topk = limit
        if time_decay is not None:
            req.time_decay = json.dumps(time_decay)

        if filters is None:
            filters = {}
        req.dsl = json.dumps(filters)

        if sparse_raw_terms and sparse_values:
            req.sparse_raw_terms = sparse_raw_terms
            req.sparse_values = sparse_values

        search_result = self.index_engine.search(req)
        labels = search_result.labels
        scores = search_result.scores
        if time_decay is not None:
            return labels, scores, json.loads(search_result.extra_json or "{}")
        return labels, scores

    def search_items(
        self,
        catalog,
        *,
        scope: str,
        query_vector: List[float],
        sparse_vector: Dict[str, float],
        filters: Dict[str, Any],
        max_groups: int,
        sum_scores: bool,
        score_threshold: Optional[float],
    ) -> Dict[str, Any]:
        native = self.index_engine
        if native is None:
            raise RuntimeError("Index engine not initialized")
        req = engine.SearchRequest()
        req.query = (
            normalize_vector(query_vector)
            if query_vector and self.normalize_vector_flag
            else query_vector
        )
        req.topk = max_groups
        req.dsl = json.dumps(filters)
        req.sparse_raw_terms = list(sparse_vector)
        req.sparse_values = list(sparse_vector.values())
        return json.loads(native.search_items(catalog, req, scope, sum_scores, score_threshold))

    def search_with_filter_token(
        self,
        query_vector: List[float],
        limit: int,
        filter_token: int,
    ) -> Optional[Tuple[List[int], List[float]]]:
        """Reuse a native scalar bitmap when the engine still owns its token."""

        if not self.index_engine or filter_token <= 0:
            return None
        req = engine.SearchRequest()
        req.query = normalize_vector(query_vector) if self.normalize_vector_flag else query_vector
        req.topk = limit
        search_result = self.index_engine.search_with_filter_token(req, filter_token)
        if search_result is None:
            return None
        return search_result.labels, search_result.scores

    def add_data(self, cands_list: List[CandidateData]):
        if not self.index_engine:
            raise RuntimeError("Index engine not initialized")

        add_req_list = [engine.AddDataRequest() for _ in range(len(cands_list))]
        for i, data in enumerate(cands_list):
            add_req_list[i].label = data.label
            # If normalization is enabled, normalize the vector
            if self.normalize_vector_flag and data.vector:
                add_req_list[i].vector = normalize_vector(data.vector)
            else:
                add_req_list[i].vector = data.vector
            if data.sparse_raw_terms and data.sparse_values:
                add_req_list[i].sparse_raw_terms = data.sparse_raw_terms
                add_req_list[i].sparse_values = data.sparse_values
            add_req_list[i].fields_str = data.fields
        if self.index_engine.add_data(add_req_list) != 0:
            raise RuntimeError("Failed to apply native index upserts")

    def rebuild_scalar_index(
        self, scalar_index_meta: List[Dict[str, str]], requests: Iterable[engine.AddDataRequest]
    ) -> None:
        if not self.index_engine:
            raise RuntimeError("Index engine not initialized")

        result = self.index_engine.rebuild_scalar_index(json.dumps(scalar_index_meta), requests)
        if result != 0:
            raise RuntimeError("Failed to rebuild native scalar index")

    def prepare_upserts(self, delta_list: List[DeltaRecord]) -> List[engine.AddDataRequest]:
        add_req_list = [engine.AddDataRequest() for _ in range(len(delta_list))]
        for i, data in enumerate(delta_list):
            add_req_list[i].label = data.label
            # If normalization is enabled, normalize the vector
            if self.normalize_vector_flag and data.vector:
                add_req_list[i].vector = normalize_vector(data.vector)
            else:
                add_req_list[i].vector = data.vector
            if data.sparse_raw_terms and data.sparse_values:
                add_req_list[i].sparse_raw_terms = data.sparse_raw_terms
                add_req_list[i].sparse_values = data.sparse_values
            add_req_list[i].fields_str = data.fields
            add_req_list[i].old_fields_str = data.old_fields
        return add_req_list

    def upsert_data(self, delta_list: List[DeltaRecord]):
        self.apply_upserts(self.prepare_upserts(delta_list))

    def apply_upserts(self, requests: List[engine.AddDataRequest]):
        if not self.index_engine:
            raise RuntimeError("Index engine not initialized")
        if self.index_engine.add_data(requests) != 0:
            raise RuntimeError("Failed to apply native index upserts")

    @staticmethod
    def prepare_deletes(delta_list: List[DeltaRecord]) -> List[engine.DeleteDataRequest]:
        del_req_list = [engine.DeleteDataRequest() for _ in range(len(delta_list))]
        for i, data in enumerate(delta_list):
            del_req_list[i].label = data.label
            del_req_list[i].old_fields_str = data.old_fields
        return del_req_list

    def delete_data(self, delta_list: List[DeltaRecord]):
        self.apply_deletes(self.prepare_deletes(delta_list))

    def apply_deletes(self, requests: List[engine.DeleteDataRequest]):
        if not self.index_engine:
            raise RuntimeError("Index engine not initialized")
        if self.index_engine.delete_data(requests) != 0:
            raise RuntimeError("Failed to apply native index deletes")

    def dump(self, path: str) -> int:
        if not self.index_engine:
            return -1
        return self.index_engine.dump(path)

    def get_update_ts(self) -> int:
        """Get the last update timestamp of the index.

        Returns:
            int: Nanosecond timestamp of the last modification to the index.
        """
        if not self.index_engine:
            return 0
        state_result = self.index_engine.get_state()
        return state_result.update_timestamp

    def get_data_count(self) -> int:
        """Get the number of data records currently in the index.

        Returns:
            int: Total count of active (non-deleted) records in the index.
        """
        if not self.index_engine:
            return 0
        state_result = self.index_engine.get_state()
        return state_result.data_count

    def set_filter_layout(self, ordered_labels: List[int]) -> None:
        """Register the dense-index row order with the native scalar engine."""

        if not self.index_engine:
            raise RuntimeError("Index engine not initialized")
        result = self.index_engine.set_filter_layout(ordered_labels)
        if result != 0:
            raise RuntimeError("Failed to register native scalar filter layout")

    def evaluate_filter(
        self,
        filters: Dict[str, Any],
        max_cached_candidates: int = 0,
    ) -> Tuple[List[int], int, int]:
        """Evaluate a native scalar filter in the registered dense-index row order."""

        if not self.index_engine:
            raise RuntimeError("Index engine not initialized")
        result = self.index_engine.evaluate_filter(
            json.dumps(filters),
            max_cached_candidates=max_cached_candidates,
        )
        return result.bitset_words, result.eligible_count, result.native_filter_token

    def evaluate_filter_for_routing(
        self,
        filters: Dict[str, Any],
        native_threshold: int,
    ) -> Tuple[List[int], int, int]:
        """Evaluate only the projection needed for an adaptive route decision."""

        if not self.index_engine:
            raise RuntimeError("Index engine not initialized")
        result = self.index_engine.evaluate_filter_for_routing(
            json.dumps(filters),
            native_threshold=native_threshold,
        )
        return result.bitset_words, result.eligible_count, result.native_filter_token

    def evaluate_filter_packed(
        self,
        filters: Dict[str, Any],
        max_cached_candidates: int = 0,
    ) -> Tuple[Union[List[int], bytes], int, int]:
        """Evaluate a cuVS filter using packed words when the engine supports it."""

        if not self.index_engine:
            raise RuntimeError("Index engine not initialized")
        result = self.index_engine.evaluate_filter_packed(
            json.dumps(filters),
            max_cached_candidates=max_cached_candidates,
        )
        return result.bitset_words, result.eligible_count, result.native_filter_token

    def evaluate_filter_for_routing_packed(
        self,
        filters: Dict[str, Any],
        native_threshold: int,
    ) -> Tuple[Union[List[int], bytes], int, int]:
        """Evaluate a cuVS route using packed words when available."""

        if not self.index_engine:
            raise RuntimeError("Index engine not initialized")
        result = self.index_engine.evaluate_filter_for_routing_packed(
            json.dumps(filters),
            native_threshold=native_threshold,
        )
        return result.bitset_words, result.eligible_count, result.native_filter_token

    def drop(self):
        """Release the index engine resources.

        Sets the engine reference to None, allowing garbage collection
        of the underlying C++ index object.
        """
        self.index_engine = None


class LocalIndex(IIndex):
    """Base class for local (in-process) index implementations.

    LocalIndex provides a Python wrapper around the C++ IndexEngine, handling:
    - Vector normalization based on index configuration
    - Metadata management and updates
    - Search operations with filtering and aggregation
    - Data lifecycle (upsert, delete, close, drop)

    This class serves as the base for both VolatileIndex (in-memory) and
    PersistentIndex (disk-backed with versioning).

    Attributes:
        engine_proxy (IndexEngineProxy): Proxy to the underlying index engine
        meta: Index metadata including configuration and schema
    """

    def __init__(
        self,
        index_path_or_json: str,
        meta: Any,
        dense_search_config: Optional[Dict[str, Any]] = None,
        initial_candidates: Optional[Iterable[CandidateData]] = None,
        defer_dense_rebuild_start: bool = False,
    ):
        """Initialize a local index instance.

        Args:
            index_path_or_json (str): Path to index files or JSON configuration
            meta: Index metadata object containing configuration
            dense_search_config: Optional dense-search backend configuration.
            initial_candidates: Records consumed to initialize the dense-search shadow state.
            defer_dense_rebuild_start: Delay the background rebuild worker until the
                caller has finished initializing the native index.
        """
        # Get the vector normalization flag from meta
        normalize_vector_flag = meta.inner_meta.get("VectorIndex", {}).get("NormalizeVector", False)
        self.engine_proxy: Optional[IndexEngineProxy] = IndexEngineProxy(
            index_path_or_json, normalize_vector_flag
        )
        self.meta = meta
        self.field_type_converter = DataProcessor(self.meta.collection_meta.fields_dict)
        self.dense_search: Optional[CuVSDenseIndex] = None
        self._dense_search_lock = _ReadWriteLock()
        self._auto_cuvs = False
        self._auto_background_rebuild = False
        self._dense_rebuild_debounce_seconds = 0.0
        self._dense_rebuild_event = threading.Event()
        self._dense_rebuild_completed = threading.Event()
        self._dense_rebuild_stop = threading.Event()
        self._dense_rebuild_state_lock = threading.Lock()
        self._dense_rebuild_generation = 0
        self._dense_rebuild_debounce_deadline = 0.0
        self._dense_rebuild_suspend_count = 0
        self._dense_rebuild_deferred = False
        self._dense_rebuild_failure: Optional[Tuple[type[Exception], str]] = None
        self._dense_rebuild_memory_blocked = False
        self._dense_rebuild_memory_retry_attempts = 0
        self._dense_rebuild_memory_retry_not_before = 0.0
        self._dense_rebuild_thread: Optional[threading.Thread] = None
        dense_search_config = dict(dense_search_config or {})
        dense_search_backend = dense_search_config.get("backend")
        if dense_search_backend in {"cuvs", "auto_cuvs"}:
            self._auto_cuvs = dense_search_backend == "auto_cuvs"
            candidate_iterable = initial_candidates if initial_candidates is not None else ()
            vector_meta = meta.inner_meta.get("VectorIndex", {})
            field_types = {
                name: DataProcessor.normalize_field_type(field_meta.get("FieldType", ""))
                for name, field_meta in meta.collection_meta.fields_dict.items()
            }
            try:
                self.dense_search = CuVSDenseIndex(
                    dimension=vector_meta.get("Dimension", meta.collection_meta.vector_dim),
                    distance=vector_meta.get("Distance", "ip"),
                    normalize_vectors=vector_meta.get("NormalizeVector", False),
                    field_types=field_types,
                    config=dense_search_config,
                    auto_memory=self._auto_cuvs,
                )
                self.dense_search.add_candidates(candidate_iterable)
                self._auto_background_rebuild = self._auto_cuvs and bool(
                    dense_search_config.get("auto_background_rebuild", False)
                )
                self._dense_rebuild_debounce_seconds = (
                    max(0, int(dense_search_config.get("auto_rebuild_debounce_ms", 500))) / 1000.0
                )
            except CuVSUnavailableError as _log_error:
                failed_dense_search = self.dense_search
                self.dense_search = None
                if failed_dense_search is not None:
                    try:
                        failed_dense_search.close()
                    except Exception as _log_error:
                        logger.info(
                            "Failed to close unavailable cuVS dense search error_type=%s",
                            type(_log_error).__name__,
                        )
                if not self._auto_cuvs:
                    raise
                logger.info(
                    "cuVS auto mode unavailable; keeping native dense search error_type=%s",
                    type(_log_error).__name__,
                )
            except Exception:
                failed_dense_search = self.dense_search
                self.dense_search = None
                if failed_dense_search is not None:
                    try:
                        failed_dense_search.close()
                    except Exception as _log_error:
                        logger.info(
                            "Failed to close partial cuVS dense search error_type=%s",
                            type(_log_error).__name__,
                        )
                raise
            finally:
                close_candidates = getattr(candidate_iterable, "close", None)
                if callable(close_candidates):
                    try:
                        close_candidates()
                    except Exception as _log_error:
                        logger.info(
                            "Failed to close dense recovery iterator error_type=%s",
                            type(_log_error).__name__,
                        )
        if not defer_dense_rebuild_start:
            self._start_dense_rebuild_worker()

    def update(
        self,
        scalar_index: Optional[Union[List[str], Dict[str, Any]]],
        description: Optional[str],
    ):
        meta_data: Dict[str, Any] = {}
        if scalar_index is not None:
            meta_data["ScalarIndex"] = scalar_index
        if description is not None:
            meta_data["Description"] = description
        if not meta_data:
            return
        self.meta.update(meta_data)

    def rebuild_scalar_index(
        self, scalar_index: List[str], cands_fields: Iterable[Tuple[int, str]]
    ) -> None:
        if not self.engine_proxy:
            raise RuntimeError("Index engine not initialized")

        self.field_type_converter = DataProcessor(self.meta.collection_meta.fields_dict)
        indexed_fields = {
            name: self.meta.collection_meta.fields_dict[name] for name in scalar_index
        }

        def requests() -> Iterator[engine.AddDataRequest]:
            for label, fields_json in cands_fields:
                fields = json.loads(fields_json)
                fields = {name: fields[name] for name in indexed_fields if name in fields}
                fix_fields_data(fields, indexed_fields)
                request = engine.AddDataRequest()
                request.label = label
                request.fields_str = safe_json_dumps(
                    self.field_type_converter.convert_fields_dict_for_index(fields),
                    ensure_ascii=False,
                )
                yield request

        engine_scalar_meta = self.field_type_converter.build_scalar_index_meta(scalar_index)
        self.engine_proxy.rebuild_scalar_index(engine_scalar_meta, requests())
        if isinstance(self, PersistentIndex) and self.persist() <= 0:
            raise RuntimeError("Failed to persist rebuilt scalar index")
        if not self.meta.update({"ScalarIndex": scalar_index}):
            raise RuntimeError("Failed to persist scalar index metadata")

        if self.dense_search is not None:
            self.dense_search.field_types = {
                name: DataProcessor.normalize_field_type(field_meta.get("FieldType", ""))
                for name, field_meta in self.meta.collection_meta.fields_dict.items()
            }

    def get_meta_data(self):
        return self.meta.get_meta_data()

    def prepare_move_deltas(
        self,
        records: List[DeltaRecord],
        *,
        delete: bool,
        previous: Optional[List[DeltaRecord]] = None,
    ) -> List[DeltaRecord]:
        if not self.engine_proxy or not records:
            return records
        if delete and isinstance(previous, PreparedIndexDeltas) and records == previous:
            return previous
        if not delete and isinstance(previous, PreparedIndexDeltas):
            # The targets stay in the same order when the move is revalidated.
            # Only their previous scalar fields can have changed in this index.
            for request, old, record in zip(previous.upserts, previous, records, strict=True):
                fields = record.old_fields
                if fields == old.old_fields:
                    continue
                request.old_fields_str = (
                    self.field_type_converter.convert_fields_for_index(fields)
                    if fields and self.field_type_converter
                    else fields
                )
            return PreparedIndexDeltas(records, upserts=previous.upserts)
        converted = self._convert_delta_list_for_index(records)
        if delete:
            return PreparedIndexDeltas(
                records, deletes=self.engine_proxy.prepare_deletes(converted)
            )
        return PreparedIndexDeltas(records, upserts=self.engine_proxy.prepare_upserts(converted))

    def upsert_data(self, delta_list: List[DeltaRecord]):
        with self._dense_search_lock.write() if self.dense_search else nullcontext():
            if self.engine_proxy:
                if isinstance(delta_list, PreparedIndexDeltas):
                    self.engine_proxy.apply_upserts(delta_list.upserts)
                else:
                    self.engine_proxy.upsert_data(self._convert_delta_list_for_index(delta_list))
            if self.dense_search:
                self.dense_search.upsert(delta_list)
                self._schedule_dense_rebuild()

    def delete_data(self, delta_list: List[DeltaRecord]):
        with self._dense_search_lock.write() if self.dense_search else nullcontext():
            if self.engine_proxy:
                if isinstance(delta_list, PreparedIndexDeltas):
                    self.engine_proxy.apply_deletes(delta_list.deletes)
                else:
                    self.engine_proxy.delete_data(self._convert_delta_list_for_index(delta_list))
            if self.dense_search:
                self.dense_search.delete(delta_list)
                self._schedule_dense_rebuild()

    def _schedule_dense_rebuild(self) -> None:
        if not self._auto_background_rebuild or self.dense_search is None:
            return
        with self._dense_rebuild_state_lock:
            self._dense_rebuild_generation += 1
            self._dense_rebuild_failure = None
            self._dense_rebuild_memory_blocked = False
            self._dense_rebuild_memory_retry_attempts = 0
            self._dense_rebuild_memory_retry_not_before = 0.0
            self._dense_rebuild_completed.clear()
            if self._dense_rebuild_suspend_count > 0:
                self._dense_rebuild_deferred = True
                return
            self._dense_rebuild_debounce_deadline = (
                time.monotonic() + self._dense_rebuild_debounce_seconds
            )
        self._dense_rebuild_event.set()

    def begin_bulk_ingest(self) -> None:
        """Defer background GPU rebuilds while native and shadow writes continue."""

        if not self._auto_background_rebuild or self.dense_search is None:
            return
        with self._dense_rebuild_state_lock:
            self._dense_rebuild_suspend_count += 1
            if self.dense_search.needs_rebuild:
                self._dense_rebuild_deferred = True
                self._dense_rebuild_completed.clear()
        # Wake a worker that may already be inside its debounce wait so it can
        # observe the suspension before starting a build.
        self._dense_rebuild_event.set()

    def end_bulk_ingest(self) -> None:
        """Schedule one trailing rebuild when the outermost bulk scope exits."""

        if not self._auto_background_rebuild or self.dense_search is None:
            return
        should_wake = False
        with self._dense_rebuild_state_lock:
            if self._dense_rebuild_suspend_count <= 0:
                raise RuntimeError("bulk ingest scope is not active")
            self._dense_rebuild_suspend_count -= 1
            if self._dense_rebuild_suspend_count == 0:
                should_wake = self._dense_rebuild_deferred or self.dense_search.needs_rebuild
                self._dense_rebuild_deferred = False
                if should_wake:
                    self._dense_rebuild_debounce_deadline = (
                        time.monotonic() + self._dense_rebuild_debounce_seconds
                    )
                    self._dense_rebuild_failure = None
                    self._dense_rebuild_memory_blocked = False
                    self._dense_rebuild_memory_retry_attempts = 0
                    self._dense_rebuild_memory_retry_not_before = 0.0
                    self._dense_rebuild_completed.clear()
        if should_wake:
            self._dense_rebuild_event.set()

    def _start_dense_rebuild_worker(self) -> None:
        """Start the worker once native and dense initial state are aligned."""

        if (
            not self._auto_background_rebuild
            or self.dense_search is None
            or self._dense_rebuild_thread is not None
            or self._dense_rebuild_stop.is_set()
        ):
            return
        self._dense_rebuild_thread = threading.Thread(
            target=self._dense_rebuild_loop,
            name="openviking-cuvs-rebuild",
            daemon=True,
        )
        self._dense_rebuild_thread.start()
        self._schedule_dense_rebuild()

    def _wake_dense_rebuild_worker(self) -> bool:
        """Wake the worker without extending the mutation debounce window."""

        if not self._auto_background_rebuild or self.dense_search is None:
            return False
        with self._dense_rebuild_state_lock:
            if self._dense_rebuild_memory_blocked:
                return False
            self._dense_rebuild_completed.clear()
            if self._dense_rebuild_suspend_count > 0:
                self._dense_rebuild_deferred = True
                return False
        self._dense_rebuild_event.set()
        return True

    def _rearm_dense_rebuild_after_stale_candidate(self) -> None:
        """Retry a stale build only after a fresh trailing-edge debounce."""

        if not self._auto_background_rebuild or self.dense_search is None:
            return
        with self._dense_rebuild_state_lock:
            self._dense_rebuild_completed.clear()
            if self._dense_rebuild_suspend_count > 0:
                self._dense_rebuild_deferred = True
                return
            self._dense_rebuild_debounce_deadline = max(
                self._dense_rebuild_debounce_deadline,
                time.monotonic() + self._dense_rebuild_debounce_seconds,
            )
        self._dense_rebuild_event.set()

    def _retry_memory_blocked_rebuild(self) -> bool:
        """Let a later query retry memory admission after bounded backoff."""

        if not self._auto_background_rebuild or self.dense_search is None:
            return False
        with self._dense_rebuild_state_lock:
            if not self._dense_rebuild_memory_blocked:
                return False
            if time.monotonic() < self._dense_rebuild_memory_retry_not_before:
                return False
            self._dense_rebuild_memory_blocked = False
            self._dense_rebuild_completed.clear()
            if self._dense_rebuild_suspend_count > 0:
                self._dense_rebuild_deferred = True
                return True
        self._dense_rebuild_event.set()
        return True

    def _raise_dense_rebuild_failure(self) -> None:
        with self._dense_rebuild_state_lock:
            failure = self._dense_rebuild_failure
        if failure is not None:
            error_type, message = failure
            try:
                error = error_type(message)
            except Exception:
                error = RuntimeError(f"{error_type.__name__}: {message}")
            raise error

    def _dense_rebuild_loop(self) -> None:
        while True:
            self._dense_rebuild_event.wait()
            self._dense_rebuild_event.clear()
            if self._dense_rebuild_stop.is_set():
                return

            suspended = False
            rebuild_generation = 0
            while True:
                with self._dense_rebuild_state_lock:
                    suspended = self._dense_rebuild_suspend_count > 0
                    if suspended:
                        self._dense_rebuild_deferred = (
                            bool(self.dense_search is not None and self.dense_search.needs_rebuild)
                            or self._dense_rebuild_deferred
                        )
                    remaining = self._dense_rebuild_debounce_deadline - time.monotonic()
                    if not suspended and remaining <= 0:
                        # Claim the generation in the same critical section as
                        # the deadline decision. A mutation cannot move the
                        # deadline between those two observations.
                        rebuild_generation = self._dense_rebuild_generation
                if suspended:
                    break
                if remaining <= 0:
                    break
                self._dense_rebuild_event.wait(timeout=remaining)
                self._dense_rebuild_event.clear()
                if self._dense_rebuild_stop.is_set():
                    return
                # Always re-read the deadline after both notifications and
                # timeouts. A mutation can move it at the timeout boundary.

            if suspended:
                continue

            try:
                committed = self._run_background_rebuild(rebuild_generation)
            except CuVSMemoryBudgetError as exc:
                with self._dense_rebuild_state_lock:
                    if self._dense_rebuild_generation == rebuild_generation:
                        self._dense_rebuild_failure = None
                        self._dense_rebuild_memory_blocked = True
                        self._dense_rebuild_memory_retry_attempts += 1
                        exponent = min(self._dense_rebuild_memory_retry_attempts - 1, 5)
                        retry_delay = min(
                            _DENSE_REBUILD_MEMORY_RETRY_BASE_SECONDS * (2**exponent),
                            _DENSE_REBUILD_MEMORY_RETRY_MAX_SECONDS,
                        )
                        self._dense_rebuild_memory_retry_not_before = time.monotonic() + retry_delay
                logger.info("cuVS background rebuild kept native search: %s", type(exc).__name__)
            except Exception as exc:
                with self._dense_rebuild_state_lock:
                    if self._dense_rebuild_generation == rebuild_generation:
                        self._dense_rebuild_failure = (type(exc), str(exc))
                        self._dense_rebuild_memory_blocked = False
                        self._dense_rebuild_memory_retry_attempts = 0
                        self._dense_rebuild_memory_retry_not_before = 0.0
                logger.info("cuVS background rebuild failed")
            else:
                if committed:
                    with self._dense_rebuild_state_lock:
                        if self._dense_rebuild_generation == rebuild_generation:
                            self._dense_rebuild_failure = None
                            self._dense_rebuild_memory_blocked = False
                            self._dense_rebuild_memory_retry_attempts = 0
                            self._dense_rebuild_memory_retry_not_before = 0.0
            finally:
                self._dense_rebuild_completed.set()

    def _run_background_rebuild(self, expected_generation: int) -> bool:
        dense_search = self.dense_search
        if dense_search is None or self.engine_proxy is None:
            return False
        if self._dense_rebuild_stop.is_set():
            return False
        with self._dense_rebuild_state_lock:
            if self._dense_rebuild_suspend_count > 0:
                self._dense_rebuild_deferred = dense_search.needs_rebuild
                return False
            if self._dense_rebuild_generation != expected_generation:
                return False

        candidate = dense_search.prepare_rebuild()
        if candidate is None:
            return not dense_search.needs_rebuild

        with self._dense_rebuild_state_lock:
            candidate_is_stale = (
                self._dense_rebuild_generation != expected_generation
                or self._dense_rebuild_suspend_count > 0
            )
        if self._dense_rebuild_stop.is_set() or candidate_is_stale:
            dense_search.discard_rebuild(candidate)
            if not self._dense_rebuild_stop.is_set():
                self._rearm_dense_rebuild_after_stale_candidate()
            return False

        with self._dense_search_lock.write():
            with self._dense_rebuild_state_lock:
                candidate_is_stale = (
                    self._dense_rebuild_generation != expected_generation
                    or self._dense_rebuild_suspend_count > 0
                )
            if (
                self.dense_search is not dense_search
                or self.engine_proxy is None
                or self._dense_rebuild_stop.is_set()
                or candidate_is_stale
            ):
                dense_search.discard_rebuild(candidate)
                if not self._dense_rebuild_stop.is_set():
                    self._rearm_dense_rebuild_after_stale_candidate()
                return False
            committed = dense_search.commit_rebuild(
                candidate,
                self.engine_proxy.set_filter_layout,
            )
        if not committed:
            self._rearm_dense_rebuild_after_stale_candidate()
        return committed

    def _stop_dense_rebuild_worker(self) -> None:
        thread = self._dense_rebuild_thread
        # Retirement is durable even if publication has not started this
        # worker yet. A concurrent replacement can otherwise stop this index
        # in the map-swap/start window, only for the earlier publisher to start
        # an orphan worker afterwards.
        self._dense_rebuild_stop.set()
        self._dense_rebuild_event.set()
        if thread is None:
            return
        thread.join()
        self._dense_rebuild_thread = None

    def wait_for_background_rebuild(self, timeout: float = 5.0) -> bool:
        if not self._auto_background_rebuild:
            return False
        with self._dense_rebuild_state_lock:
            if self._dense_rebuild_suspend_count > 0:
                return False
        deadline = time.monotonic() + max(0.0, timeout)
        memory_retry_attempted = False
        while self.dense_search is not None and self.dense_search.needs_rebuild:
            self._raise_dense_rebuild_failure()
            with self._dense_rebuild_state_lock:
                memory_blocked = self._dense_rebuild_memory_blocked
            if memory_blocked:
                # A readiness wait may retry a previously blocked admission at
                # most once. A second rejection returns immediately instead of
                # rebuilding an O(N) host candidate in a tight timeout loop.
                if memory_retry_attempted:
                    return False
                if self._retry_memory_blocked_rebuild():
                    memory_retry_attempted = True
                elif not self._wake_dense_rebuild_worker():
                    # A mutation may have cleared the blocked state between
                    # the observation and retry. In that case the normal wake
                    # path owns the newer generation; otherwise backoff holds.
                    return False
            elif not self._wake_dense_rebuild_worker():
                return False
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not self._dense_rebuild_completed.wait(remaining):
                return False
            self._raise_dense_rebuild_failure()
        return self.dense_search is not None

    def search_with_time_decay(
        self, query_vector, limit, filters, sparse_raw_terms, sparse_values, time_decay
    ):
        """Use the native scalar/vector index, including for cuVS-backed collections."""
        if not self.engine_proxy:
            raise RuntimeError("Index engine not initialized")
        if self.field_type_converter and filters is not None:
            filters = self.field_type_converter.convert_filter_for_index(filters)
        return self.engine_proxy.search(
            query_vector, limit, filters, sparse_raw_terms, sparse_values, time_decay=time_decay
        )

    def search(
        self,
        query_vector: Optional[List[float]],
        limit: int = 10,
        filters: Optional[Dict[str, Any]] = None,
        sparse_raw_terms: Optional[List[str]] = None,
        sparse_values: Optional[List[float]] = None,
    ) -> Tuple[List[int], List[float]]:
        if self.engine_proxy and query_vector is not None:
            # Handle default values
            if filters is None:
                filters = {}
            if sparse_raw_terms is None:
                sparse_raw_terms = []
            if sparse_values is None:
                sparse_values = []

            if self.field_type_converter and filters is not None:
                filters = self.field_type_converter.convert_filter_for_index(filters)

            cuvs_telemetry: Optional[CuVSSearchTelemetry] = None
            telemetry_started = 0.0
            native_filter_token = 0
            if self.dense_search and query_vector and self._cuvs_telemetry_enabled():
                cuvs_telemetry = CuVSSearchTelemetry(
                    algorithm=self.dense_search.algorithm,
                    auto_mode=self._auto_cuvs,
                    dtype=self.dense_search.dtype,
                    max_concurrent_gpu_searches=(self.dense_search.max_concurrent_gpu_searches),
                )
                telemetry_started = time.perf_counter()

            try:
                if self.dense_search and query_vector:
                    if not sparse_raw_terms and not sparse_values:
                        background_rebuild_pending = (
                            self._auto_background_rebuild and self.dense_search.needs_rebuild
                        )
                        if background_rebuild_pending:
                            self._raise_dense_rebuild_failure()
                            self._retry_memory_blocked_rebuild()
                            if cuvs_telemetry is not None:
                                cuvs_telemetry.route_reason = "native_rebuild_pending"
                            return self._search_native(
                                query_vector,
                                limit,
                                filters,
                                sparse_raw_terms,
                                sparse_values,
                                0,
                                cuvs_telemetry,
                            )
                        if self._auto_cuvs and filters:
                            queue_started = time.perf_counter()
                            with self._dense_search_lock.read():
                                if cuvs_telemetry is not None:
                                    cuvs_telemetry.queue_ms += (
                                        time.perf_counter() - queue_started
                                    ) * 1000.0
                                native_count = self.dense_search.preflight_native_count(
                                    filters,
                                    self._evaluate_cuvs_filter_for_routing,
                                    self.engine_proxy.set_filter_layout,
                                    telemetry=cuvs_telemetry,
                                )
                                if native_count == 0:
                                    if cuvs_telemetry is not None:
                                        cuvs_telemetry.route_reason = "empty_filter"
                                    return [], []
                                if native_count is not None:
                                    if cuvs_telemetry is not None:
                                        cuvs_telemetry.route_reason = "native_filter_threshold"
                                    native_filter_token = self.dense_search.native_filter_token(
                                        filters
                                    )
                                    logger.debug(
                                        "cuVS auto mode selected native filtered search (%s candidates)",
                                        type(native_count).__name__,
                                    )
                                    return self._search_native(
                                        query_vector,
                                        limit,
                                        filters,
                                        sparse_raw_terms,
                                        sparse_values,
                                        native_filter_token,
                                        cuvs_telemetry,
                                    )
                        try:
                            result = self._search_cuvs(
                                query_vector,
                                limit,
                                filters,
                                cuvs_telemetry,
                            )
                            if cuvs_telemetry is not None:
                                cuvs_telemetry.route_reason = "cuvs"
                            return result
                        except CuVSMemoryBudgetError as exc:
                            if cuvs_telemetry is not None:
                                cuvs_telemetry.route_reason = "native_memory_budget"
                            if not self._auto_cuvs:
                                raise
                            logger.info(
                                "cuVS auto mode kept native dense search: %s", type(exc).__name__
                            )
                        except _CuVSBackgroundRebuildPending:
                            if cuvs_telemetry is not None:
                                cuvs_telemetry.route_reason = "native_rebuild_pending"
                        except CuVSNativeRouteError as exc:
                            if cuvs_telemetry is not None:
                                cuvs_telemetry.route_reason = "native_filter_threshold"
                            native_filter_token = self.dense_search.native_filter_token(filters)
                            logger.debug(
                                "cuVS auto mode selected native dense search: %s",
                                type(exc).__name__,
                            )
                    elif not self.dense_search.fallback_to_native:
                        if cuvs_telemetry is not None:
                            cuvs_telemetry.route_reason = "unsupported_sparse_hybrid"
                        raise ValueError(
                            "cuVS dense search does not support OpenViking sparse/hybrid queries"
                        )
                    else:
                        if cuvs_telemetry is not None:
                            cuvs_telemetry.route_reason = "native_sparse_hybrid"

                return self._search_native(
                    query_vector,
                    limit,
                    filters,
                    sparse_raw_terms,
                    sparse_values,
                    native_filter_token,
                    cuvs_telemetry,
                )
            except Exception:
                if cuvs_telemetry is not None and cuvs_telemetry.route_reason == "pending":
                    cuvs_telemetry.route_reason = "cuvs_error"
                raise
            finally:
                if cuvs_telemetry is not None:
                    cuvs_telemetry.total_ms += (time.perf_counter() - telemetry_started) * 1000.0
                    self._record_cuvs_telemetry(cuvs_telemetry)
        return [], []

    def _search_cuvs(
        self,
        query_vector: List[float],
        limit: int,
        filters: Dict[str, Any],
        telemetry: Optional[CuVSSearchTelemetry],
    ) -> Tuple[List[int], List[float]]:
        if self.dense_search is None or self.engine_proxy is None:
            raise RuntimeError("cuVS search requires an initialized index")
        filter_resolver = (
            self._evaluate_cuvs_filter_for_routing
            if self._auto_cuvs
            else self._evaluate_cuvs_filter
        )
        if self._auto_background_rebuild:
            queue_started = time.perf_counter()
            with self._dense_search_lock.read():
                if telemetry is not None:
                    telemetry.queue_ms += (time.perf_counter() - queue_started) * 1000.0
                if self.dense_search.needs_rebuild:
                    self._raise_dense_rebuild_failure()
                    self._retry_memory_blocked_rebuild()
                    raise _CuVSBackgroundRebuildPending
                return self.dense_search.search(
                    query_vector,
                    limit,
                    filters,
                    filter_resolver,
                    self.engine_proxy.set_filter_layout,
                    telemetry=telemetry,
                )
        while True:
            queue_started = time.perf_counter()
            with self._dense_search_lock.read():
                if telemetry is not None:
                    telemetry.queue_ms += (time.perf_counter() - queue_started) * 1000.0
                if not self.dense_search.needs_rebuild:
                    return self.dense_search.search(
                        query_vector,
                        limit,
                        filters,
                        filter_resolver,
                        self.engine_proxy.set_filter_layout,
                        telemetry=telemetry,
                    )

            queue_started = time.perf_counter()
            with self._dense_search_lock.write():
                if telemetry is not None:
                    telemetry.queue_ms += (time.perf_counter() - queue_started) * 1000.0
                if self.dense_search.needs_rebuild:
                    return self.dense_search.search(
                        query_vector,
                        limit,
                        filters,
                        filter_resolver,
                        self.engine_proxy.set_filter_layout,
                        telemetry=telemetry,
                    )

    def _search_native(
        self,
        query_vector: List[float],
        limit: int,
        filters: Dict[str, Any],
        sparse_raw_terms: List[str],
        sparse_values: List[float],
        native_filter_token: int,
        telemetry: Optional[CuVSSearchTelemetry],
    ) -> Tuple[List[int], List[float]]:
        if self.engine_proxy is None:
            return [], []
        native_started = time.perf_counter()
        try:
            if native_filter_token:
                token_result = self.engine_proxy.search_with_filter_token(
                    query_vector,
                    limit,
                    native_filter_token,
                )
                if token_result is not None:
                    if telemetry is not None:
                        telemetry.native_filter_reused = True
                    return token_result
            return self.engine_proxy.search(
                query_vector,
                limit,
                filters,
                sparse_raw_terms,
                sparse_values,
            )
        finally:
            if telemetry is not None:
                telemetry.native_search_ms += (time.perf_counter() - native_started) * 1000.0
                if telemetry.route_reason == "pending":
                    telemetry.route_reason = "native_fallback"

    def _evaluate_cuvs_filter(
        self, filters: Dict[str, Any]
    ) -> Tuple[Union[List[int], bytes], int, int]:
        if self.dense_search is None or self.engine_proxy is None:
            raise RuntimeError("cuVS filter evaluation requires an initialized index")
        return self.engine_proxy.evaluate_filter_packed(
            filters,
            max_cached_candidates=self.dense_search.native_filter_threshold(filters),
        )

    def _evaluate_cuvs_filter_for_routing(
        self, filters: Dict[str, Any]
    ) -> Tuple[Union[List[int], bytes], int, int]:
        if self.dense_search is None or self.engine_proxy is None:
            raise RuntimeError("cuVS filter evaluation requires an initialized index")
        return self.engine_proxy.evaluate_filter_for_routing_packed(
            filters,
            native_threshold=self.dense_search.native_filter_threshold(filters),
        )

    @staticmethod
    def _cuvs_telemetry_enabled() -> bool:
        if logger.isEnabledFor(logging.DEBUG):
            return True
        try:
            from openviking.telemetry import get_current_telemetry

            return bool(get_current_telemetry().enabled)
        except Exception:
            return False

    @staticmethod
    def _record_cuvs_telemetry(telemetry: CuVSSearchTelemetry) -> None:
        payload = telemetry.as_dict()
        if logger.isEnabledFor(logging.DEBUG):
            logger.debug("cuVS search telemetry recorded field_count=%d", len(payload))
        try:
            from openviking.telemetry import get_current_telemetry

            operation_telemetry = get_current_telemetry()
            if not operation_telemetry.enabled:
                return
            operation_telemetry.record_cuvs_search(payload)
        except Exception as _log_error:
            logger.info(
                "Failed to record cuVS search telemetry error_type=%s", type(_log_error).__name__
            )

    def aggregate(
        self,
        filters: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        if not self.engine_proxy or not self.engine_proxy.index_engine:
            return {}

        extra_json = ""
        try:
            req = engine.SearchRequest()
            # CounterOp doesn't need a query vector
            req.topk = 1
            if filters is None:
                filters = {}
            if self.field_type_converter and filters is not None:
                filters = self.field_type_converter.convert_filter_for_index(filters)
            req.dsl = json.dumps(filters)

            logger.debug("Aggregation prepared has_filter=%s", bool(filters))
            search_result = self.engine_proxy.index_engine.search(req)
            extra_json = search_result.extra_json
            logger.debug(
                "Aggregation response received length=%d", len(extra_json) if extra_json else 0
            )
        except Exception as e:
            logger.info("Aggregation operation failed: %s", type(e).__name__)
            return {}

        # Parse extra_json to get aggregation results
        agg_data = {}
        if extra_json:
            try:
                agg_data = json.loads(extra_json)
                logger.debug("Aggregation response parsed result_type=%s", type(agg_data).__name__)
            except json.JSONDecodeError as e:
                logger.info("Failed to parse aggregation results: %s", type(e).__name__)
                return {}
        else:
            logger.info("Aggregation results not available: extra_json is empty")
            return {}

        return agg_data

    def close(self):
        self._stop_dense_rebuild_worker()
        if self.dense_search:
            with self._dense_search_lock.write():
                self.dense_search.close()
                self.dense_search = None
        return None

    def drop(self):
        self._stop_dense_rebuild_worker()
        if self.dense_search:
            with self._dense_search_lock.write():
                self.dense_search.close()
                self.dense_search = None
        if self.engine_proxy:
            self.engine_proxy.drop()
        self.meta = None

    def get_newest_version(self) -> Union[int, str, Any]:
        return 0

    def need_rebuild(self) -> bool:
        """Determine if the index needs rebuilding.

        When delete operations reach a certain proportion, the index needs to be rebuilt to reclaim space.

        Returns:
            bool: True indicates rebuild is needed
        """
        return False

    def get_data_count(self) -> int:
        """Get the number of data entries in the index."""
        if self.engine_proxy:
            return self.engine_proxy.get_data_count()
        return 0

    def _convert_delta_list_for_index(self, delta_list: List[DeltaRecord]) -> List[DeltaRecord]:
        if not self.field_type_converter:
            return delta_list
        converted: List[DeltaRecord] = []
        for data in delta_list:
            item = DeltaRecord(type=data.type)
            item.label = data.label
            item.vector = list(data.vector) if data.vector else []
            item.sparse_raw_terms = list(data.sparse_raw_terms) if data.sparse_raw_terms else []
            item.sparse_values = list(data.sparse_values) if data.sparse_values else []
            item.fields = (
                self.field_type_converter.convert_fields_for_index(data.fields)
                if data.fields
                else data.fields
            )
            item.old_fields = (
                self.field_type_converter.convert_fields_for_index(data.old_fields)
                if data.old_fields
                else data.old_fields
            )
            converted.append(item)
        return converted

    def _convert_candidate_list_for_index(
        self, cands_list: List[CandidateData]
    ) -> List[CandidateData]:
        if not self.field_type_converter:
            return cands_list
        converted: List[CandidateData] = []
        for data in cands_list:
            item = CandidateData()
            item.label = data.label
            item.vector = list(data.vector) if data.vector else []
            item.sparse_raw_terms = list(data.sparse_raw_terms) if data.sparse_raw_terms else []
            item.sparse_values = list(data.sparse_values) if data.sparse_values else []
            item.fields = (
                self.field_type_converter.convert_fields_for_index(data.fields)
                if data.fields
                else data.fields
            )
            item.expire_ns_ts = data.expire_ns_ts
            converted.append(item)
        return converted


class VolatileIndex(LocalIndex):
    """In-memory index implementation without persistence.

    VolatileIndex stores all index data in memory for maximum performance.
    It does not persist data to disk, so all data is lost when the process terminates.

    Characteristics:
    - Fastest search performance (no disk I/O)
    - No persistence overhead
    - Data lost on process restart
    - Always requires rebuild from scratch on startup
    - Suitable for temporary indexes, testing, or when persistence is handled externally

    The index is created from an initial dataset and can be updated incrementally,
    but all changes exist only in memory.

    Attributes:
        engine_proxy (IndexEngineProxy): Proxy to the in-memory index engine
        meta: Index metadata and configuration
    """

    def __init__(
        self,
        name: str,
        meta: Any,
        cands_list: Optional[List[CandidateData]] = None,
        dense_search_config: Optional[Dict[str, Any]] = None,
        defer_dense_rebuild_start: bool = False,
    ):
        """Initialize a volatile (in-memory) index.

        Creates a new in-memory index and populates it with the initial dataset.

        Args:
            name (str): Name identifier for the index
            meta: Index metadata containing configuration (dimensions, distance metric, etc.)
            cands_list (list): Initial list of CandidateData records to populate the index.
                Defaults to None (empty index).
            defer_dense_rebuild_start: Delay the optional background dense
                rebuild worker until collection-level publication.

        Note:
            The index is immediately built in memory with the provided data.
            The element count limits are set based on the initial data size.
        """
        if cands_list is None:
            cands_list = []

        index_config_dict = meta.get_build_index_dict()
        version_int = int(time.time_ns())
        index_config_dict["VectorIndex"]["ElementCount"] = len(cands_list)
        index_config_dict["VectorIndex"]["MaxElementCount"] = len(cands_list)
        index_config_dict["UpdateTimeStamp"] = version_int
        index_config_json = json.dumps(index_config_dict)

        super().__init__(
            index_config_json,
            meta,
            dense_search_config=dense_search_config,
            initial_candidates=cands_list,
            defer_dense_rebuild_start=True,
        )
        self.engine_proxy.add_data(self._convert_candidate_list_for_index(cands_list))
        # Native add_data() invalidates its filter layout, so publish the first
        # dense snapshot only after the native records are present.
        if not defer_dense_rebuild_start:
            self._start_dense_rebuild_worker()

    def need_rebuild(self) -> bool:
        """Determine if rebuild is needed.

        For volatile indexes, always returns True since rebuilding is cheap
        (all data is in memory) and can compact deleted records.

        When the amount of deleted data exceeds a threshold relative to current data,
        the index benefits from rebuilding to reclaim memory.

        Returns:
            bool: True indicates rebuild is recommended (always True for volatile indexes)
        """
        return True

    def get_newest_version(self) -> int:
        """Get the current update timestamp of the index.

        Returns:
            int: Nanosecond timestamp of the last modification.
        """
        if self.engine_proxy:
            return self.engine_proxy.get_update_ts()
        return 0


class PersistentIndex(LocalIndex):
    """Disk-backed index implementation with versioning and persistence.

    PersistentIndex maintains index data on disk with support for:
    - Multi-version snapshots (versioning by timestamp)
    - Incremental updates with delta tracking
    - Crash recovery through versioned checkpoints
    - Background persistence without blocking operations
    - Old version cleanup to manage disk space

    The index maintains multiple versions on disk, each identified by a timestamp.
    New versions are created during persist() operations when the index has been modified.

    Directory Structure:
        index_dir/
            versions/
                {timestamp1}/           # Immutable index snapshot
                {timestamp1}.write_done # Marker indicating snapshot is complete
                {timestamp2}/
                {timestamp2}.write_done
                ...

    Attributes:
        index_dir (str): Root directory for this index
        version_dir (str): Directory containing all version snapshots
        now_version (str): Current active version identifier
        engine_proxy (IndexEngineProxy): Proxy to the persistent index engine
        meta: Index metadata and configuration
    """

    def __init__(
        self,
        name: str,
        meta: Any,
        path: str,
        cands_list: Optional[Iterable[CandidateData]] = None,
        force_rebuild: bool = False,
        initial_timestamp: Optional[int] = None,
        dense_search_config: Optional[Dict[str, Any]] = None,
        defer_dense_rebuild_start: bool = False,
    ):
        """Initialize a persistent index with versioning support.

        Either loads an existing index from disk or creates a new one.
        Handles version management and recovery.

        Args:
            name (str): Name identifier for the index (used as subdirectory name)
            meta: Index metadata containing configuration
            path (str): Parent directory path where index data will be stored
            cands_list: Initial records for a new native index or dense-search shadow.
                Existing native snapshots consume this iterable only when the configured
                dense-search backend needs to rehydrate its shadow state.
            force_rebuild (bool): If True, rebuilds the index even if it exists.
                Defaults to False.
            initial_timestamp (Optional[int]): Timestamp to use if creating a new index
                from scratch. If None, uses current time. Useful for recovery scenarios.
            dense_search_config: Optional dense-search backend configuration.
            defer_dense_rebuild_start: Delay the background rebuild worker until
                collection-level recovery has replayed all pending deltas.

        Process:
            1. Create directory structure if not exists
            2. Check for existing versions
            3. If no version exists or force_rebuild is True:
               - Build new index from cands_list
               - Persist as new version
            4. If version exists:
               - Load the latest version
               - Apply any pending delta updates from collection
        """
        if cands_list is None:
            cands_list = ()

        validate_name_str(name)
        self.index_dir = str(safe_join_name(path, name))
        os.makedirs(self.index_dir, exist_ok=True)
        self.version_dir = str(safe_join(self.index_dir, "versions"))
        os.makedirs(self.version_dir, exist_ok=True)

        newest_version = self.get_newest_version()

        # At this point, there is no index, need to create a new one
        if not newest_version or force_rebuild:
            # Building a new native index needs both len() and another pass when
            # initializing an optional dense shadow.  Recovery of an existing
            # snapshot stays single-pass and does not take this fallback.
            if not isinstance(cands_list, list):
                cands_list = list(cands_list)
            self._create_new_index(name, meta, cands_list, initial_timestamp)
        else:
            self.now_version = str(newest_version)

        index_path = str(safe_join(self.version_dir, self.now_version))
        super().__init__(
            index_path,
            meta,
            dense_search_config=dense_search_config,
            initial_candidates=cands_list,
            defer_dense_rebuild_start=True,
        )
        if not defer_dense_rebuild_start:
            self._start_dense_rebuild_worker()

    def _create_new_index(
        self,
        name: str,
        meta: Any,
        cands_list: List[CandidateData],
        initial_timestamp: Optional[int] = None,
    ):
        """Create a new index from scratch."""
        self.field_type_converter = DataProcessor(meta.collection_meta.fields_dict)
        # Get the vector normalization flag from meta
        normalize_vector_flag = meta.inner_meta.get("VectorIndex", {}).get("NormalizeVector", False)

        version_int = initial_timestamp if initial_timestamp is not None else int(time.time_ns())
        version_str = str(version_int)
        index_config_dict = meta.get_build_index_dict()
        index_config_dict["VectorIndex"]["ElementCount"] = len(cands_list)
        index_config_dict["VectorIndex"]["MaxElementCount"] = len(cands_list)
        index_config_dict["UpdateTimeStamp"] = version_int
        index_config_json = json.dumps(index_config_dict)

        builder = IndexEngineProxy(index_config_json, normalize_vector_flag)
        build_index_path = str(safe_join(self.version_dir, version_str))
        builder.add_data(self._convert_candidate_list_for_index(cands_list))

        dump_version_int = builder.dump(build_index_path)
        if dump_version_int > 0:
            dump_version_str = str(dump_version_int)
            new_index_path = str(safe_join(self.version_dir, dump_version_str))
            shutil.move(build_index_path, new_index_path)
            Path(new_index_path + IndexFileMarkers.WRITE_DONE.value).touch()
            self.now_version = dump_version_str
        else:
            raise Exception("create {} index failed".format(name))

    def close(self):
        """Close the index and persist final state.

        Performs a graceful shutdown of the persistent index:
        1. Persists any uncommitted changes to disk
        2. Releases the index engine resources
        3. Cleans up old version files, keeping only the latest

        This ensures data durability and proper resource cleanup.
        After close(), the index cannot be used for further operations.
        """
        self._stop_dense_rebuild_worker()

        # 1. Persist latest data first
        self.persist()

        # 2. Release engine_proxy
        if self.engine_proxy:
            self.engine_proxy.drop()
            self.engine_proxy = None

        # 3. After engine is released, clean redundant index files, keeping only the latest version
        try:
            newest_version = self.get_newest_version()
            if newest_version > 0:
                self._clean_index([str(newest_version)])
        except Exception as e:
            logger.info("Failed to clean index files during close: %s", type(e).__name__)

        super().close()

    def persist(self) -> int:
        """Persist index data to disk as a new version.

        Creates a new versioned snapshot of the index if it has been modified
        since the last persistence. This enables:
        - Point-in-time recovery
        - Incremental backups
        - Rolling back to previous states

        Called periodically by the collection layer to persist the index.

        Returns:
            int: Version number (timestamp) after persistence, 0 if no persistence
                was needed (no changes) or if persistence failed.

        Process:
            1. Check if index has been modified (update_ts > newest_version)
            2. If modified:
               - Dump index to new timestamped directory
               - Mark snapshot as complete with .write_done file
               - Clean up old versions (keeps current and new)
            3. If not modified, return 0 (no-op)

        Note:
            This operation is expensive and should not be called too frequently.
            The collection layer schedules periodic persistence.
        """
        if self.engine_proxy:
            newest_version = int(self.get_newest_version())
            update_ts = self.engine_proxy.get_update_ts()
            if update_ts <= newest_version:
                return 0
            now_ns_ts = str(int(time.time_ns()))
            index_path = str(safe_join(self.version_dir, now_ns_ts))
            os.makedirs(index_path, exist_ok=True)
            dump_version = self.engine_proxy.dump(index_path)
            if dump_version < 0:
                return 0
            # todo get dump timestamp
            dump_index_path = str(safe_join(self.version_dir, str(dump_version)))
            shutil.move(index_path, dump_index_path)
            Path(dump_index_path + ".write_done").touch()
            self._clean_index([self.now_version, str(dump_version)])
            return dump_version
        return 0

    def _clean_index(self, not_clean: List[str]):
        """Remove old index version files from disk.

        Cleans up obsolete index versions to reclaim disk space while preserving
        versions specified in not_clean.

        Args:
            not_clean (list): List of version identifiers (as strings) to preserve.
                Typically includes the current version and the newly created version.

        Process:
            1. Build a set of files/directories to preserve (versions + .write_done markers)
            2. Scan version_dir and remove anything not in the preserve set
            3. Handle both directories (index data) and files (markers)
        """
        not_clean_set = set()
        for file_name in not_clean:
            not_clean_set.add(file_name)
            not_clean_set.add(file_name + ".write_done")
        for file_name in os.listdir(self.version_dir):
            if file_name not in not_clean_set:
                path = safe_join(self.version_dir, file_name)
                if path.is_dir():
                    shutil.rmtree(path)
                else:
                    os.remove(path)

    def get_newest_version(self) -> int:
        """Find the latest valid index version on disk.

        Scans the version directory for completed index snapshots and returns
        the most recent one based on timestamp.

        Returns:
            int: Timestamp of the newest valid version, or 0 if no valid versions exist.

        A version is considered valid if:
        - It has a corresponding .write_done marker file
        - The version directory exists
        - The version number is a valid integer timestamp
        - It contains a non-empty manager_meta.json, the metadata file the
          native loader requires when opening a snapshot

        Invalid or incomplete versions are ignored. In particular, a torn
        snapshot that carries a .write_done marker but no payload (e.g. left
        behind by a crash after the marker was created but before the dumped
        blocks reached disk) is skipped, so selection falls back to the
        previous complete snapshot instead of returning a version the loader
        would reject.
        """
        if not os.path.exists(self.version_dir):
            return 0

        valid_versions = []
        for name in os.listdir(self.version_dir):
            version_path = safe_join(self.version_dir, name)
            # Must be a directory
            if not version_path.is_dir():
                continue

            # Must be an integer (timestamp)
            if not name.isdigit():
                continue

            # Must have corresponding .write_done file
            marker_path = Path(str(version_path) + IndexFileMarkers.WRITE_DONE.value)
            if not marker_path.exists():
                continue

            # Must contain a non-empty manager metadata file. This is the
            # file the native loader fail-fasts on, so a snapshot without it
            # can never be loaded even though its .write_done marker exists.
            manager_meta_path = version_path / MANAGER_META_FILE
            if not manager_meta_path.is_file() or manager_meta_path.stat().st_size == 0:
                continue

            valid_versions.append(int(name))

        if not valid_versions:
            return 0

        return max(valid_versions)

    def drop(self):
        """Permanently delete the index and all its versions.

        Removes the entire index directory tree from disk, including all
        versioned snapshots and metadata files.

        Warning:
            This operation is irreversible. All index data will be permanently lost.
        """
        # Remove scheduling deletion logic
        LocalIndex.drop(self)
        shutil.rmtree(self.index_dir)

    def need_rebuild(self) -> bool:
        """Determine if the index needs rebuilding.

        For persistent indexes, rebuilding is typically not needed as
        persistence handles compaction. Returns False to avoid unnecessary rebuilds.

        Returns:
            bool: False (persistent indexes don't require periodic rebuilds)

        Note:
            Subclasses could override this to implement deletion-ratio-based
            rebuild triggers if needed for space reclamation.
        """
        return False
