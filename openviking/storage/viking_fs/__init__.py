# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
VikingFS: OpenViking file system abstraction layer

Encapsulates the AGFS binding client, providing file operation interface based on Viking URI.
Responsibilities:
- URI conversion (viking:// <-> /local/)
- L0/L1 reading (.abstract.md, .overview.md)
- Vector sync (sync vector store on rm/mv)

This package is assembled from mixin submodules. The ``VikingFS`` class
combines all mixins; shared constants, helpers, and singleton management
live in :mod:`openviking.storage.viking_fs._base`.
"""

import asyncio
import contextvars
import hashlib
import json
import os
import re
import sys as _sys
import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import TYPE_CHECKING, Any, Callable, Dict, List, Optional, TypeVar, Union

from openviking.core.context import ContextLevel
from openviking.core.namespace import (
    is_accessible as namespace_is_accessible,
)
from openviking.core.namespace import (
    is_hidden_by_actor_peer_view,
    may_include_hidden_actor_peers,
)
from openviking.core.retrieval_targets import resolve_retrieval_targets
from openviking.pyagfs import AsyncAGFSClient
from openviking.pyagfs.exceptions import (
    AGFSClientError,
    AGFSDirectoryNotEmptyError,
    AGFSHTTPError,
    AGFSInvalidOperationError,
    AGFSNotFoundError,
    AGFSNotSupportedError,
    AGFSPathNotFoundError,
    AGFSResourceExhaustedError,
)
from openviking.resource.watch_storage import is_watch_task_control_uri
from openviking.server.error_mapping import is_not_found_error, map_exception
from openviking.server.identity import RequestContext, Role
from openviking.storage.expr import And, PathScope, RawDSL

# Import mixins
from openviking.storage.viking_fs import _base as _base_mod
from openviking.storage.viking_fs._access import _AccessMixin
from openviking.storage.viking_fs._base import (
    _DEFAULT_GREP_FILE_CONCURRENCY,
    _T,
    LS_ALL_NODES,
    SNAPSHOT_DIFF_MAX_FILE_BYTES,
    SNAPSHOT_DIFF_MAX_LINES,
    SNAPSHOT_DIFF_MAX_OUTPUT_BYTES,
    SNAPSHOT_DIFF_TIMEOUT_MS,
    _ensure_non_empty_search_query,
    _is_directory_not_empty_error,
    _prepare_snapshot_diff,
    _snapshot_line_count,
    enable_viking_fs_recorder,
    get_viking_fs,
    init_viking_fs,
    logger,
)
from openviking.storage.viking_fs._grep import _GrepMixin
from openviking.storage.viking_fs._ops import _OpsMixin
from openviking.storage.viking_fs._read_cache import ReadContentCache
from openviking.storage.viking_fs._snapshot import _SnapshotMixin
from openviking.storage.viking_fs._sync import SyncDiff, _SyncMixin
from openviking.storage.viking_fs._vector import _VectorMixin
from openviking.telemetry import get_current_telemetry
from openviking.utils.image_search import build_multimodal_embedding_input
from openviking.utils.time_utils import format_iso8601, get_current_timestamp, parse_iso_datetime
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
    ResourceExhaustedError,
)
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.grep_config import GrepEngine
from openviking_cli.utils.logger import get_logger
from openviking_cli.utils.uri import VikingURI

if TYPE_CHECKING:
    from openviking.config.vlm import VLMResolver
    from openviking.storage.acl import AclManager
    from openviking.storage.viking_vector_index_backend import VikingVectorIndexBackend
    from openviking_cli.utils.config import GlobConfig, GrepConfig, RerankConfig, RetrievalConfig


# ========== VikingFS Main Class ==========


class VikingFS(
    _AccessMixin,
    _OpsMixin,
    _SyncMixin,
    _GrepMixin,
    _SnapshotMixin,
    _VectorMixin,
):
    """RAGFS-based OpenViking file system.

    APIs are divided into two categories:
    - RAGFS basic commands (direct forwarding): read, ls, write, mkdir, rm, mv, grep, stat
    - VikingFS specific capabilities: abstract, overview, write_context

    Uses Rust binding mode: Use RAGFSBindingClient to directly use RAGFS implementation
    """

    def __init__(
        self,
        agfs: Any,
        query_embedder: Optional[Any] = None,
        rerank_config: Optional["RerankConfig"] = None,
        vector_store: Optional["VikingVectorIndexBackend"] = None,
        acl_manager: Optional["AclManager"] = None,
        retrieval_config: Optional["RetrievalConfig"] = None,
        grep_config: Optional["GrepConfig"] = None,
        glob_config: Optional["GlobConfig"] = None,
        timeout: int = 10,
        encryptor: Optional[Any] = None,
        vlm_resolver: Optional["VLMResolver"] = None,
        embedding_provider: Optional[Any] = None,
        vector_config_resolver: Optional[Any] = None,
        content_cache_config: Optional[Any] = None,
    ):
        self.agfs = agfs
        self._async_agfs = AsyncAGFSClient(agfs)
        self.query_embedder = query_embedder
        self.rerank_config = rerank_config
        self.vector_store = vector_store
        self.acl_manager = acl_manager
        self.retrieval_config = retrieval_config
        self.grep_config = grep_config
        self.glob_config = glob_config
        self._encryptor = encryptor
        self._vlm_resolver = vlm_resolver
        self._embedding_provider = embedding_provider
        self._vector_config_resolver = vector_config_resolver
        if content_cache_config is None:
            self._read_cache = ReadContentCache()
        else:
            self._read_cache = ReadContentCache(
                enabled=bool(content_cache_config.enabled),
                ttl_seconds=content_cache_config.ttl_seconds,
                max_entries=content_cache_config.max_entries,
                max_entry_bytes=content_cache_config.max_entry_bytes,
            )
        if self._read_cache.enabled:
            # Cover trusted direct-write paths that share this AGFS client, such
            # as system asset sync, account rollback, and compile-state persistence.
            self._async_agfs.add_mutation_observer(self._read_cache.observe_mutation)
        self._count_cache: Dict[str, tuple] = {}  # cache_key → (count, timestamp)
        self._count_cache_max_size = 1024
        self._fulltext_available: Dict[tuple[str, str, str, str], tuple[bool, Optional[float]]] = {}
        self._glob_uri_field_available: Dict[
            tuple[str, str, str, str], tuple[bool, Optional[float]]
        ] = {}
        self._bound_ctx: contextvars.ContextVar[Optional[RequestContext]] = contextvars.ContextVar(
            "vikingfs_bound_ctx", default=None
        )
        self._background_tasks: set = set()
        self._deletion_guard: Optional[Callable[[str, str], bool]] = None
        self._privacy_sanitizer: Optional[Any] = None
        self._data_policy_service: Optional[Any] = None

    @property
    def encryption_enabled(self) -> bool:
        """Return whether the underlying binding stack encrypts file contents."""
        return self._encryptor is not None

    @property
    def append_is_read_modify_write(self) -> bool:
        """Return whether the mounted backend implements append as full-object RMW."""
        cached = getattr(self, "_append_is_read_modify_write_cache", None)
        if cached is not None:
            return cached
        result = False
        mounts = getattr(self.agfs, "mounts", None)
        if callable(mounts):
            try:
                mounted_filesystems = mounts()
            except Exception:
                mounted_filesystems = None
            if mounted_filesystems:
                result = any(
                    isinstance(item, dict) and item.get("fstype") == "s3fs"
                    for item in mounted_filesystems
                )
        self._append_is_read_modify_write_cache = result
        return result

    def set_vlm_resolver(self, resolver: "VLMResolver") -> None:
        """Set the VLM resolver supplied by the owning service."""
        self._vlm_resolver = resolver

    def set_privacy_sanitizer(self, sanitizer: Optional[Any]) -> None:
        """Install the account service's text sanitizer for direct writes."""
        self._privacy_sanitizer = sanitizer

    def set_data_policy_service(self, service: Any) -> None:
        """Install the owner policy registry supplied by the account service."""
        self._data_policy_service = service


VikingFS.__module__ = __name__

# Provide _instance on the package module that transparently proxies to
# _base._instance so that test fixtures (conftest.py) can save/restore the
# singleton across init_viking_fs boundaries.  PEP 562 only gives us
# __getattr__; we also need to intercept writes so that assigning to
# ``openviking.storage.viking_fs._instance`` updates the real singleton in
# ``_base`` where ``get_viking_fs``/``init_viking_fs`` read/write it.


class _ModuleProxy:  # pragma: no cover - trivial proxy
    def __init__(self, wrapped):
        object.__setattr__(self, "_wrapped", wrapped)

    def __getattr__(self, name):
        if name == "_instance":
            return _base_mod._instance
        return getattr(object.__getattribute__(self, "_wrapped"), name)

    def __setattr__(self, name, value):
        if name == "_instance":
            _base_mod._instance = value
            return
        setattr(object.__getattribute__(self, "_wrapped"), name, value)

    def __delattr__(self, name):
        delattr(object.__getattribute__(self, "_wrapped"), name)

    def __dir__(self):
        return dir(object.__getattribute__(self, "_wrapped"))


_sys.modules[__name__] = _ModuleProxy(_sys.modules[__name__])  # type: ignore[assignment]

__all__ = [
    "LS_ALL_NODES",
    "SNAPSHOT_DIFF_MAX_FILE_BYTES",
    "SNAPSHOT_DIFF_MAX_LINES",
    "SNAPSHOT_DIFF_MAX_OUTPUT_BYTES",
    "SNAPSHOT_DIFF_TIMEOUT_MS",
    "SyncDiff",
    "VikingFS",
    "enable_viking_fs_recorder",
    "get_viking_fs",
    "init_viking_fs",
]
