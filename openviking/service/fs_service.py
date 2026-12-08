# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
File System Service for OpenViking.

Provides file system operations: ls, mkdir, rm, mv, tree, stat, read, abstract, overview, grep, glob.
"""

import asyncio
import hashlib
import time
from collections.abc import Coroutine, Hashable
from contextlib import asynccontextmanager
from dataclasses import dataclass, replace
from functools import partial
from pathlib import PurePosixPath
from typing import TYPE_CHECKING, Any, Awaitable, Callable, Dict, List, Literal, Optional, Sequence

from openviking.concurrency import bounded_map
from openviking.core.context import ContextLevel
from openviking.core.namespace import (
    canonical_session_root,
    classify_uri,
    content_owner_context_for_uri,
    context_type_for_uri,
    is_session_uri,
    uri_leaf_name,
    uri_parts,
)
from openviking.core.namespace_policy import (
    NamespaceProcessingMode,
    namespace_policy_for_uri,
)
from openviking.core.path_variables import resolve_path_variables
from openviking.core.uri_validation import validate_request_viking_uri
from openviking.observability.log_safety import safe_uri_for_log
from openviking.parse.parsers.constants import IGNORE_EXTENSIONS, TYPESCRIPT_MPEG_TS_EXTENSION
from openviking.parse.parsers.media.constants import MEDIA_EXTENSIONS
from openviking.privacy.restore import PrivacyRestorer
from openviking.privacy.sanitizer import PrivacySanitizer
from openviking.privacy.service import UserPrivacyConfigService
from openviking.privacy.session_restore import get_session_id_from_uri, restore_session_content
from openviking.privacy.skill_restore import get_skill_name_from_uri, restore_skill_content
from openviking.pyagfs.exceptions import (
    AGFSAlreadyExistsError,
    AGFSNotADirectoryError,
    AGFSNotFoundError,
)
from openviking.resource.watch_storage import is_watch_task_control_uri
from openviking.server.error_mapping import is_not_found_error, map_exception
from openviking.server.identity import RequestContext, Role
from openviking.server.user_config import ResolvedPrivacyConfig
from openviking.service.task_domain import (
    collect_queue_work_errors,
    resolve_queue_status_error_code,
)
from openviking.service.task_tracker import (
    get_task_tracker,
    run_tracked_operation,
    wait_for_enqueued_work,
)
from openviking.service.task_tracker_concurrency import run_to_completion
from openviking.service.task_work_index import (
    bind_task_context,
    detach_task_context,
    get_enqueued_work_ids,
    get_task_context,
)
from openviking.session.memory.account_templates import (
    validate_account_memory_template_transfer,
)
from openviking.session.memory.utils.content_visibility import visible_content
from openviking.storage.abstract_overview import (
    AbstractOverviewFormatError,
    body_for_preview,
    is_abstract_overview_uri,
    render_abstract_overview,
)
from openviking.storage.acl import AclAction, AclMode, AclSpec
from openviking.storage.catalog import (
    ITEM_ATTRS_OMITTED,
    declare_item,
    validate_item_declaration,
)
from openviking.storage.content_write import ContentWriteCoordinator
from openviking.storage.errors import LockAcquisitionError, ResourceBusyError
from openviking.storage.expr import And, Eq, In, Or, PathScope, RawDSL
from openviking.storage.index_action import FieldPatch
from openviking.storage.internal_names import is_storage_internal_name
from openviking.storage.manual_conflicts import conflict_tags_from_content
from openviking.storage.pathlock_transfer import PathLockGuard
from openviking.storage.queuefs import SemanticMsg, get_queue_manager
from openviking.storage.queuefs.content_write_msg import ContentWriteMsg
from openviking.storage.queuefs.semantic_msg import build_semantic_coalesce_key
from openviking.storage.queuefs.semantic_ops.directory_refresh import enqueue_directory_refresh
from openviking.storage.queuefs.semantic_ops.freshness_policy import FreshnessAction
from openviking.storage.read_result import ReadMeta, ReadResult
from openviking.storage.vector_ids import is_vector_record_id, vector_record_id
from openviking.storage.viking_fs import VikingFS
from openviking.storage.vikingdb_manager import VikingDBManagerProxy
from openviking.telemetry import get_current_telemetry
from openviking.utils.embedding_utils import vectorize_directory_meta
from openviking.utils.ingest_options import IngestOptions
from openviking.utils.path_safety import validate_safe_viking_uri_path
from openviking.utils.tags import normalize_search_tags
from openviking_cli.exceptions import (
    ConflictError,
    DeadlineExceededError,
    InvalidArgumentError,
    NotFoundError,
    NotInitializedError,
    OpenVikingError,
    PermissionDeniedError,
    ProcessingError,
    ResourceExhaustedError,
)
from openviking_cli.utils import VikingURI, get_logger

logger = get_logger(__name__)
INDEXED_GREP_NOTICE = (
    "This search used index-based candidate retrieval, so results may be incomplete. "
    "For strict search, call grep again with the same parameters and set strict=true."
)
_COMPILE_TARGET_LOCK_OWNER_PREFIX = "compile-target-"

_DIRECTORY_INDEX_VISIBILITY_TIMEOUT_SECONDS = 60.0
_DIRECTORY_INDEX_VISIBILITY_POLL_SECONDS = 3.0

WATCH_BUSY_WAIT_SECONDS = 10.0
WATCH_BUSY_POLL_SECONDS = 0.5

_KNOWN_BINARY_EXTENSIONS: frozenset[str] = frozenset(
    (IGNORE_EXTENSIONS | MEDIA_EXTENSIONS) - {".svg", TYPESCRIPT_MPEG_TS_EXTENSION}
)


def _uri_suffix(uri: str) -> str:
    return PurePosixPath(uri.split("#", 1)[0].split("?", 1)[0]).suffix.lower()


def binary_file_read_error(uri: str, *, hint: str | None = None) -> InvalidArgumentError:
    """Build the canonical ``INVALID_ARGUMENT`` error for binary text-read attempts."""
    if hint is None:
        filename = PurePosixPath(uri.split("#", 1)[0].split("?", 1)[0]).name or "download"
        hint = (
            "Use GET /api/v1/content/download "
            f'(or `ov get "{uri}" "./{filename}"`) to download the original file.'
        )
    return InvalidArgumentError(
        f"Binary file is not readable as text: {uri}. {hint}",
        details={"resource": uri, "expected": "text", "actual": "binary"},
    )


def is_binary_read_error(exc: OpenVikingError) -> bool:
    """Return True when ``exc`` is the structured binary-file read rejection."""
    return (
        isinstance(exc, InvalidArgumentError)
        and exc.details.get("expected") == "text"
        and exc.details.get("actual") == "binary"
    )


@dataclass
class ListingPage:
    entries: List[Any]
    has_more: bool


def _may_include_memory_content(uri: str) -> bool:
    """Return whether a public subtree read can contain memory files."""
    if is_session_uri(uri):
        return False
    classification = classify_uri(uri)
    if classification.is_memory:
        return True
    if classification.content_index is not None:
        return False
    return not classification.parts or classification.scope in {"user", "agent"}


def _visible_grep_content(content: str, uri: str) -> str:
    return visible_content(content, uri=uri)


if TYPE_CHECKING:
    from openviking.resource.watch_manager import WatchManager
    from openviking.storage import VikingDBManager
    from openviking.storage.queuefs.semantic_processor import SemanticProcessor


class FSService:
    """File system operations service."""

    def __init__(
        self,
        viking_fs: Optional[VikingFS] = None,
        vikingdb: Optional["VikingDBManager"] = None,
        privacy_config_service: Optional[UserPrivacyConfigService] = None,
        privacy_sanitizer: Optional[PrivacySanitizer] = None,
        watch_manager: Optional["WatchManager"] = None,
        semantic_processor: Optional["SemanticProcessor"] = None,
    ):
        self._viking_fs = viking_fs
        self._vikingdb = vikingdb
        self._privacy_config_service = privacy_config_service
        self._privacy_sanitizer = privacy_sanitizer or (
            PrivacySanitizer(privacy_config_service) if privacy_config_service is not None else None
        )
        self._watch_manager = watch_manager
        self._semantic_processor = semantic_processor

    def set_dependencies(
        self,
        viking_fs: VikingFS,
        vikingdb: Optional["VikingDBManager"] = None,
        privacy_config_service: Optional[UserPrivacyConfigService] = None,
        privacy_sanitizer: Optional[PrivacySanitizer] = None,
        watch_manager: Optional["WatchManager"] = None,
        semantic_processor: Optional["SemanticProcessor"] = None,
    ) -> None:
        """Set service dependencies (for deferred initialization)."""
        self._viking_fs = viking_fs
        self._vikingdb = vikingdb
        self._privacy_config_service = privacy_config_service
        self._privacy_sanitizer = privacy_sanitizer or (
            PrivacySanitizer(privacy_config_service) if privacy_config_service is not None else None
        )
        self._watch_manager = watch_manager
        self._semantic_processor = semantic_processor

    def _ensure_initialized(self) -> VikingFS:
        """Ensure VikingFS is initialized."""
        if not self._viking_fs:
            raise NotInitializedError("VikingFS")
        return self._viking_fs

    async def _resolve_uri(self, uri_or_id: str, ctx: RequestContext) -> str:
        """If ``uri_or_id`` is a 32-char hex vector record id, resolve it to the
        corresponding Viking URI via the vector store. Otherwise return as-is.
        Used so that service-layer helpers (classify_uri, get_skill_name_from_uri,
        visible_content) always see a real URI, even when callers pass an id.
        """
        if not is_vector_record_id(uri_or_id):
            return uri_or_id
        viking_fs = self._ensure_initialized()
        return await viking_fs.resolve_uri(uri_or_id, ctx=ctx)

    def _get_watch_manager(self) -> Optional["WatchManager"]:
        return self._watch_manager

    @asynccontextmanager
    async def _hold_watch_scope(
        self,
        requests: List[Dict[str, str]],
        uris: List[str],
        ctx: RequestContext,
    ):
        """Hold *requests* while no Watch run occupies *uris*, waiting a bounded time.

        Watch runs start occupying their target only under its Tree lock, so a
        clear occupancy check under this lease stays valid until it is released.
        """
        viking_fs = self._ensure_initialized()
        agfs = viking_fs._async_agfs
        manager = self._get_watch_manager()
        loop = asyncio.get_running_loop()
        deadline = loop.time() + WATCH_BUSY_WAIT_SECONDS
        while True:
            try:
                lease = await agfs.pathlock_acquire_batch(
                    requests, timeout_secs=max(0.0, deadline - loop.time())
                )
            except LockAcquisitionError as exc:
                raise ResourceBusyError("Resource is being processed", uri=uris[0]) from exc
            try:
                busy = manager is not None and await manager.has_running_overlap(
                    ctx.account_id, uris
                )
            except BaseException:
                await run_to_completion(partial(agfs.pathlock_release, lease))
                raise
            if not busy:
                break
            await run_to_completion(partial(agfs.pathlock_release, lease))
            if loop.time() >= deadline:
                raise ResourceBusyError(
                    "A Watch run is in progress for this resource",
                    uri=uris[0],
                    conflict_type="watch_running",
                )
            await asyncio.sleep(min(WATCH_BUSY_POLL_SECONDS, max(0.0, deadline - loop.time())))
        try:
            yield lease
        finally:
            await run_to_completion(lambda: agfs.pathlock_release(lease))

    async def _attach_and_filter_tags(
        self,
        entries: List[Dict[str, Any]],
        ctx: RequestContext,
        tags: Optional[List[str]],
        include_tags: bool,
    ) -> List[Dict[str, Any]]:
        normalized_tags = normalize_search_tags(tags, discard_invalid=True)
        if not entries or (not normalized_tags and not include_tags):
            return entries
        tags_by_uri: Dict[str, List[str]] = {}
        if self._vikingdb:
            uris = list(
                dict.fromkeys(
                    str(entry["uri"])
                    for entry in entries
                    if entry.get("uri") and entry.get("access") != "container"
                )
            )
            if uris:
                proxy = VikingDBManagerProxy(self._vikingdb, ctx)
                records: List[Dict[str, Any]] = []
                for offset in range(0, len(uris), 100):
                    chunk = uris[offset : offset + 100]
                    records.extend(
                        await proxy.filter(
                            filter=And(
                                [
                                    Or([Eq("uri", item_uri) for item_uri in chunk]),
                                    In("level", [0, 1, 2]),
                                ]
                            ),
                            limit=max(len(chunk) * 3, 1),
                            output_fields=["uri", "level", "search_tags"],
                        )
                    )
                records_by_uri: Dict[str, List[Dict[str, Any]]] = {}
                for record in records:
                    records_by_uri.setdefault(str(record.get("uri") or ""), []).append(record)
                for entry in entries:
                    if entry.get("access") == "container":
                        continue
                    uri = str(entry.get("uri") or "")
                    levels = {0, 1} if entry.get("isDir", False) else {2}
                    found: List[str] = []
                    for record in sorted(
                        records_by_uri.get(uri, []), key=lambda item: item.get("level", 99)
                    ):
                        if record.get("level") in levels:
                            for tag in normalize_search_tags(
                                record.get("search_tags"), discard_invalid=True
                            ):
                                if tag not in found:
                                    found.append(tag)
                    tags_by_uri[uri] = found
        result_entries: List[Dict[str, Any]] = []
        for entry in entries:
            if entry.get("access") == "container":
                # Navigation does not grant access to indexed tags or tag matching.
                if not normalized_tags:
                    result_entries.append(
                        {
                            key: value
                            for key, value in entry.items()
                            if key not in {"tags", "search_tags"}
                        }
                    )
                continue
            entry_tags = tags_by_uri.get(str(entry.get("uri") or ""), [])
            if normalized_tags and not set(normalized_tags).issubset(entry_tags):
                continue
            if include_tags:
                entry = {**entry, "tags": entry_tags}
            result_entries.append(entry)
        return result_entries

    async def _collect_tagged_page(
        self,
        fetch_page: Callable[[int, Optional[int]], Awaitable[List[Dict[str, Any]]]],
        ctx: RequestContext,
        tags: List[str],
        include_tags: bool,
        offset: int,
        node_limit: int,
    ) -> ListingPage:
        """Collect a visible page after tag filtering.

        Args:
            fetch_page: Loads one pre-tag page by offset and limit.
            ctx: Request identity used for tag lookup.
            tags: Required retrieval tags.
            include_tags: Whether to retain tags in returned entries.
            offset: Number of matched entries to skip.
            node_limit: Maximum matched entries to return.

        Returns:
            The requested page and whether more matched entries are available.
        """
        if node_limit <= 0:
            entries = await fetch_page(0, None)
            entries = await self._attach_and_filter_tags(entries, ctx, tags, include_tags)
            return ListingPage(entries=entries[offset:], has_more=False)

        batch_size = max(node_limit, 256)
        probe_limit = node_limit + 1
        source_offset = 0
        remaining_offset = offset
        result: List[Dict[str, Any]] = []
        while len(result) < probe_limit:
            entries = await fetch_page(source_offset, batch_size)
            filtered = await self._attach_and_filter_tags(entries, ctx, tags, include_tags)
            if remaining_offset >= len(filtered):
                remaining_offset -= len(filtered)
            else:
                result.extend(
                    filtered[remaining_offset : remaining_offset + probe_limit - len(result)]
                )
                remaining_offset = 0
            if len(entries) < batch_size:
                break
            source_offset += len(entries)
        return ListingPage(entries=result[:node_limit], has_more=len(result) > node_limit)

    async def _list_directory_or_file(
        self,
        uri: str,
        read_directory: Callable[[], Awaitable[List[Dict[str, Any]]]],
        *,
        ctx: RequestContext,
        offset: int,
        node_limit: Optional[int],
        recursive: bool = False,
        directories_only: bool = False,
        file_formatter: Optional[
            Callable[[List[Dict[str, Any]]], Awaitable[List[Dict[str, Any]]]]
        ] = None,
    ) -> List[Dict[str, Any]]:
        """Accept file targets at the public boundary, preserving core directory reads."""
        retry_directory = False
        try:
            entries = await read_directory()
        except (AGFSNotADirectoryError, NotADirectoryError):
            entries = []
            retry_directory = True
        if entries or node_limit == 0:
            return entries
        if not retry_directory and (offset > 0 or directories_only) and ctx.role != Role.GLOBAL:
            # A file could not appear in this page. Restricted views still need
            # stat to distinguish traversable directories from files.
            return entries

        # Object stores can return an empty list for a file target. Probe only
        # empty public results so internal directory operations add no stat.
        viking_fs = self._ensure_initialized()
        try:
            entry = dict(
                await viking_fs.stat(uri, ctx=ctx, skip_count=True, include_vector_fields=False)
            )
        except NotFoundError:
            if retry_directory:
                raise
            # Preserve backends' successful empty listing for missing prefixes.
            return entries
        if entry.get("isDir", True):
            return await read_directory() if retry_directory else entries
        if (
            offset > 0
            or directories_only
            or any(is_storage_internal_name(part) for part in uri_parts(uri))
        ):
            return []
        entry.setdefault("name", uri_leaf_name(uri))
        if recursive:
            entry["rel_path"] = entry["name"]
        return await file_formatter([entry]) if file_formatter is not None else [entry]

    async def ls(
        self,
        uri: str,
        ctx: RequestContext,
        recursive: bool = False,
        simple: bool = False,
        output: str = "original",
        abs_limit: int = 256,
        include_abstract: Optional[bool] = None,
        include_overview: Optional[bool] = None,
        overview_limit: int = 4000,
        show_all_hidden: bool = False,
        node_limit: int = 1000,
        level_limit: int = 3,
        sort_by: Optional[str] = None,
        sort_order: str = "asc",
        extra_fields: Optional[List[str]] = None,
        tags: Optional[List[str]] = None,
        include_tags: bool = False,
        offset: int = 0,
    ) -> ListingPage:
        """List a directory's children or return one file entry.

        Args:
            uri: File or directory Viking URI
            recursive: List all subdirectories recursively
            simple: Return only relative path list
            output: str = "original" or "agent"
            abs_limit: Maximum returned abstract length
            include_abstract: Include directory L0 abstracts; defaults to the output format
            include_overview: Include directory L1 overviews
            overview_limit: Maximum returned overview length
            show_all_hidden: bool = False (list all hidden files, like -a)
            node_limit: int = 1000 (maximum number of nodes to list)
            sort_by: Optional sort field for non-recursive listings
            sort_order: Sort direction, "asc" or "desc"
            extra_fields: Optional extra fields to include (locked, id, count)
        """
        viking_fs = self._ensure_initialized()
        extra_fields = extra_fields or []
        if namespace_policy_for_uri(uri).processing_mode is NamespaceProcessingMode.FILE_ONLY:
            await viking_fs._ensure_access(uri, ctx)
            unsupported_fields = {"id", "count", "abstract", "overview", "tags"}.intersection(
                extra_fields
            )
            if tags or include_tags:
                raise InvalidArgumentError(f"tags are not supported for namespace: {uri}")
            if include_abstract is True or include_overview is True:
                raise InvalidArgumentError(
                    f"semantic listing output is not supported for namespace: {uri}"
                )
            if unsupported_fields:
                raise InvalidArgumentError(
                    f"fields are not supported for namespace {uri}: "
                    + ", ".join(sorted(unsupported_fields))
                )
            include_abstract = False
            include_overview = False
        use_simple_paths = simple and not extra_fields

        async def fetch_directory_page(
            page_offset: int, page_limit: Optional[int]
        ) -> List[Dict[str, Any]]:
            """Fetch and return one pre-tag page."""
            if recursive:
                return await viking_fs.tree(
                    uri,
                    ctx=ctx,
                    output="original",
                    abs_limit=abs_limit,
                    include_abstract=None,
                    include_overview=False,
                    overview_limit=overview_limit,
                    show_all_hidden=show_all_hidden,
                    node_limit=page_limit,
                    level_limit=level_limit,
                    offset=page_offset,
                    sort_by=sort_by,
                    sort_order=sort_order,
                    extra_fields=None,
                )
            return await viking_fs.ls(
                uri,
                ctx=ctx,
                output="original",
                abs_limit=abs_limit,
                include_abstract=None,
                include_overview=False,
                overview_limit=overview_limit,
                show_all_hidden=show_all_hidden,
                node_limit=page_limit,
                offset=page_offset,
                sort_by=sort_by,
                sort_order=sort_order,
                extra_fields=None,
            )

        async def fetch_page(page_offset: int, page_limit: Optional[int]) -> List[Dict[str, Any]]:
            return await self._list_directory_or_file(
                uri,
                partial(fetch_directory_page, page_offset, page_limit),
                ctx=ctx,
                offset=page_offset,
                node_limit=page_limit,
                recursive=recursive,
            )

        if tags:
            page = await self._collect_tagged_page(
                fetch_page,
                ctx,
                tags,
                False if use_simple_paths else include_tags or bool(tags) or "tags" in extra_fields,
                offset,
                node_limit,
            )
        else:
            fetch_limit = node_limit + 1 if node_limit > 0 else node_limit
            entries = await fetch_page(offset, fetch_limit)
            entries = await self._attach_and_filter_tags(
                entries, ctx, None, include_tags or "tags" in extra_fields
            )
            page = ListingPage(
                entries=entries[:node_limit] if node_limit > 0 else entries,
                has_more=node_limit > 0 and len(entries) > node_limit,
            )
        if use_simple_paths:
            return ListingPage(
                entries=[entry.get("uri", "") for entry in page.entries],
                has_more=page.has_more,
            )
        if (
            output != "original"
            or extra_fields
            or include_abstract is True
            or include_overview is True
        ):
            return ListingPage(
                entries=await viking_fs._finalize_listing_entries(
                    page.entries,
                    output,
                    abs_limit,
                    extra_fields,
                    recursive,
                    ctx=ctx,
                    include_abstract=include_abstract,
                    include_overview=include_overview is True,
                    overview_limit=overview_limit,
                ),
                has_more=page.has_more,
            )
        return page

    @staticmethod
    def _reject_storage_internal_target(uri: str) -> None:
        """Reject reserved names in targets and implicitly created parent directories."""
        if any(is_storage_internal_name(part) for part in uri_parts(uri)):
            raise InvalidArgumentError(f"cannot create storage internal name: {uri}")

    @staticmethod
    def _reject_file_only_semantic_sidecar_target(uri: str) -> None:
        if namespace_policy_for_uri(
            uri
        ).processing_mode is NamespaceProcessingMode.FILE_ONLY and is_abstract_overview_uri(uri):
            raise InvalidArgumentError(f"semantic sidecars are not supported for namespace: {uri}")

    async def mkdir(
        self,
        uri: str,
        ctx: RequestContext,
        description: Optional[str] = None,
        acl: AclSpec | Dict[str, Any] | None = None,
        as_item: bool = False,
        item_attrs: Any = ITEM_ATTRS_OMITTED,
    ) -> dict[str, Any] | None:
        """Create directory."""
        validate_item_declaration(as_item, item_attrs)
        viking_fs = self._ensure_initialized()
        self._reject_storage_internal_target(uri)
        directory_uri, abstract_uri = self._resolve_directory_uris(uri)
        namespace_policy = namespace_policy_for_uri(directory_uri)
        # Authorize both namespace modes before the occupied-target shortcut.
        # VikingFS.mkdir rechecks permission after the Tree lock is acquired.
        await viking_fs._ensure_access(directory_uri, ctx, action=AclAction.WRITE)
        file_only = namespace_policy.processing_mode is NamespaceProcessingMode.FILE_ONLY
        if file_only:
            if acl is not None and not namespace_policy.supports_acl:
                raise InvalidArgumentError(f"ACL is not supported for namespace: {directory_uri}")
            if description is not None:
                raise InvalidArgumentError(
                    f"directory descriptions are not supported for namespace: {directory_uri}"
                )
            if as_item:
                raise InvalidArgumentError(
                    "Item declarations are not supported for the system namespace"
                )

        if as_item:
            await viking_fs._get_vector_store().require_item_support(ctx)

        # Ordinary mkdir rejects occupied targets before the Tree lock can scan
        # their subtree. Item replay must validate its declaration under the lock.
        path = viking_fs._uri_to_path(directory_uri, ctx=ctx)
        if not as_item:
            try:
                await viking_fs._async_agfs.stat(path, bypass_cache=True)
            except AGFSNotFoundError:
                pass
            else:
                raise AGFSAlreadyExistsError(f"path already exists: {directory_uri}")

        async def write_abstract(abstract, lease):
            await viking_fs.write_file(
                abstract_uri,
                render_abstract_overview(
                    ContextLevel.ABSTRACT,
                    directory_uri,
                    abstract,
                    {
                        "generated_by": {
                            "component": "FSService",
                            "trigger": "mkdir",
                        },
                        "freshness": {
                            "total_entries": 0,
                            "sampled_entries": 0,
                            "unsampled_entries": 0,
                            "pending_child_changes": 0,
                        },
                    },
                ),
                ctx=ctx,
                lease_ref=lease,
            )

        async def initialize(ingest_options, lease, *, preserve_existing=False):
            abstract = self._normalize_directory_description(description)
            if not abstract:
                abstract = f"# {uri_leaf_name(directory_uri)}"

            existing = None
            if preserve_existing:
                try:
                    existing_result = await viking_fs.read_file(abstract_uri, ctx=ctx)
                    existing = existing_result.content
                except Exception as exc:
                    if not is_not_found_error(exc):
                        raise
            if existing is not None:
                abstract = body_for_preview(existing)
            else:
                await write_abstract(abstract, lease)
            # A prior attempt may have written the summary but failed to enqueue it.
            return await vectorize_directory_meta(
                uri=directory_uri,
                abstract=abstract,
                overview="",
                context_type=context_type_for_uri(directory_uri),
                ctx=ctx,
                ingest_options=ingest_options,
                include_overview=False,
            )

        async def initialize_item_directory(ingest_options, lease, item_uuid):
            initialization_error = None
            try:
                levels = await initialize(ingest_options, lease)
                if ContextLevel.ABSTRACT.value not in levels:
                    raise ProcessingError("Item root indexing was not enqueued")
            except Exception as exc:
                initialization_error = exc
            try:
                await wait_for_enqueued_work("Embedding")
                root = await viking_fs._get_vector_store().catalog_execute(
                    {"op": "declare_item", "uri": directory_uri}, ctx=ctx
                )
                if not root["has_root_record"]:
                    await viking_fs.remove_files(
                        directory_uri, recursive=True, ctx=ctx, lease_ref=lease
                    )
            except Exception as exc:
                if initialization_error is not None:
                    raise initialization_error from exc
                raise
            if initialization_error is not None:
                raise initialization_error
            if not root["has_root_record"] or root.get("item_uuid") != item_uuid:
                raise ProcessingError("Item root indexing did not persist the declaration")

        async with self._hold_watch_scope(
            [self._tree_lock_request(directory_uri, ctx)], [directory_uri], ctx
        ) as lease:
            item_replay = False
            if as_item:
                try:
                    target = await viking_fs._async_agfs.stat(path, bypass_cache=True)
                except AGFSNotFoundError:
                    pass
                else:
                    if not target.get("isDir", False):
                        raise AGFSAlreadyExistsError(f"path already exists: {directory_uri}")
                    item_replay = True
            acl_update = (
                await viking_fs.prepare_acl_update(directory_uri, acl, ctx)
                if acl is not None and not file_only
                else None
            )
            if not as_item:
                await viking_fs.mkdir(uri, ctx=ctx, lease_ref=lease)
                if not file_only:
                    await initialize(IngestOptions(acl_update=acl_update), lease)
                return None

            async def create_item():
                try:
                    if not item_replay:
                        await viking_fs.mkdir(uri, ctx=ctx, lease_ref=lease)
                    declaration = await declare_item(
                        viking_fs,
                        directory_uri,
                        ctx,
                        item_attrs=item_attrs,
                        existing_only=item_replay,
                    )
                except Exception as exc:
                    # A remote mkdir can create the directory before reporting an error.
                    if not item_replay and not isinstance(exc, AGFSAlreadyExistsError):
                        try:
                            await viking_fs.remove_files(directory_uri, ctx=ctx, lease_ref=lease)
                        except Exception as cleanup_error:
                            raise exc from cleanup_error
                    raise

                item_root = declaration.pop("_item_root", None)
                ingest_options = IngestOptions(acl_update=acl_update, item_root=item_root)
                if item_root:
                    await run_tracked_operation(
                        "mkdir",
                        account_id=ctx.account_id,
                        user_id=ctx.user.user_id,
                        operation=partial(
                            initialize_item_directory,
                            ingest_options,
                            lease,
                            item_root["item_uuids"][0],
                        ),
                        wait=True,
                        resource_id=directory_uri,
                    )
                else:
                    await initialize(ingest_options, lease, preserve_existing=item_replay)
                return declaration

            # Hold the lease through Item creation and cleanup on client cancellation.
            return await run_to_completion(create_item)

    def _tree_lock_request(self, uri: str, ctx: RequestContext) -> Dict[str, str]:
        """Lock the target subtree, including when the target does not exist."""
        viking_fs = self._ensure_initialized()
        return {"path": viking_fs._uri_to_path(uri, ctx=ctx), "kind": "tree"}

    @staticmethod
    def _normalize_directory_description(description: Optional[str]) -> Optional[str]:
        if description is None:
            return None
        abstract = description.strip()
        return abstract or None

    @staticmethod
    def _resolve_directory_uris(uri: str) -> tuple[str, str]:
        abstract_uri = VikingURI(uri).join(".abstract.md").uri
        directory_uri = VikingURI(abstract_uri).parent.uri
        return directory_uri, abstract_uri

    async def rm(
        self,
        uri: str,
        ctx: RequestContext,
        recursive: bool = False,
        wait: bool = False,
    ) -> Optional[Dict[str, Any]]:
        async def execute() -> Optional[Dict[str, Any]]:
            return await self._rm(
                uri,
                ctx,
                recursive=recursive,
            )

        result, _task_id = await run_tracked_operation(
            "fs_rm",
            account_id=ctx.account_id,
            user_id=ctx.user.user_id,
            operation=execute,
            wait=wait,
            resource_id=uri,
        )
        return result

    async def _rm(
        self,
        uri: str,
        ctx: RequestContext,
        recursive: bool = False,
    ) -> Optional[Dict[str, Any]]:
        """Remove content and refresh derived data without changing Compile metadata."""
        viking_fs = self._ensure_initialized()
        await viking_fs._ensure_access(uri, ctx, action=AclAction.MANAGE)
        delete_ctx = replace(ctx, bypass_acl=True)
        namespace_policy = namespace_policy_for_uri(uri)
        if namespace_policy.processing_mode is NamespaceProcessingMode.FILE_ONLY:
            result = await viking_fs.rm(uri, recursive=recursive, ctx=delete_ctx, no_vector=True)
            if isinstance(result, dict):
                result["semantic_status"] = "skipped"
                result["vector_status"] = "skipped"
            return result

        context_type = context_type_for_uri(uri)
        refresh_parent_uri = self._semantic_refresh_parent_uri(uri, context_type)
        parent_uri = VikingURI(uri).parent
        if parent_uri is not None and await viking_fs.exists(parent_uri.uri, ctx=ctx):
            async with self._hold_watch_scope(
                [self._tree_lock_request(uri, ctx)], [uri], ctx
            ) as watch_lease:
                result = await viking_fs.rm(
                    uri, recursive=recursive, ctx=delete_ctx, lease_ref=watch_lease
                )
                await self._sync_watch_after_rm(
                    uri, account_id=ctx.account_id, context_type=context_type
                )
        else:
            result = await viking_fs.rm(uri, recursive=recursive, ctx=delete_ctx)
            await self._sync_watch_after_rm(
                uri, account_id=ctx.account_id, context_type=context_type
            )
        if refresh_parent_uri and await viking_fs.exists(refresh_parent_uri, ctx=ctx):
            action, error = await enqueue_directory_refresh(refresh_parent_uri, 1, ctx=ctx)
            if isinstance(result, dict):
                result["semantic_root_uri"] = refresh_parent_uri
                if error:
                    result["semantic_status"] = "failed"
                    result["semantic_error"] = error
                elif action is FreshnessAction.REFRESH_NOW:
                    result["semantic_status"] = "queued"
                elif action is FreshnessAction.MARK_PENDING:
                    result["semantic_status"] = "deferred"
                else:
                    result["semantic_status"] = "skipped"
        return result

    @staticmethod
    def _semantic_refresh_parent_uri(uri: str, context_type: str) -> Optional[str]:
        if namespace_policy_for_uri(uri).processing_mode is NamespaceProcessingMode.FILE_ONLY:
            return None
        if context_type not in {"resource", "skill", "memory"}:
            return None
        parent = VikingURI(uri).parent
        if context_type == "memory" and (
            parent is None
            or classify_uri(parent.uri).is_memory_root
            or uri.rsplit("/", 1)[-1] in {".abstract.md", ".overview.md", ".relations.json"}
        ):
            return None
        if context_type == "skill":
            if parent is None:
                return None
            classification = classify_uri(parent.uri)
            if (
                not classification.is_skill
                or classification.is_skill_root
                or classification.is_skill_namespace
            ):
                return None
        return parent.uri if parent and parent.scope else None

    async def _enqueue_transfer_rebuild(
        self,
        *,
        root_uri: str,
        target_uri: str,
        recursive: bool,
        context_type: str,
        ctx: RequestContext,
    ) -> str:
        """Queue fresh semantic processing when the source has no index artifacts."""
        try:
            queue_manager = get_queue_manager()
        except RuntimeError as exc:
            logger.info(
                "QueueManager not available; skipping transfer rebuild",
                extra={"error_type": type(exc).__name__, "degraded": True},
            )
            return "skipped"
        semantic_queue = queue_manager.get_queue(queue_manager.SEMANTIC, allow_create=True)
        telemetry_id = get_current_telemetry().telemetry_id
        msg = SemanticMsg(
            uri=root_uri,
            context_type=context_type,
            recursive=recursive,
            account_id=ctx.account_id,
            user_id=ctx.user.user_id,
            group_ids=ctx.group_ids,
            peer_id=ctx.user.user_id,
            role=str(ctx.role),
            skip_vectorization=False,
            telemetry_id=telemetry_id,
            coalesce_key=(
                ""
                if recursive
                else build_semantic_coalesce_key(
                    context_type=context_type,
                    uri=root_uri,
                    account_id=ctx.account_id,
                    user_id=ctx.user.user_id,
                    peer_id=ctx.user.user_id,
                )
            ),
            changes=None if recursive else {"added": [target_uri]},
            generation_trigger="content_transfer_rebuild",
        )
        await semantic_queue.enqueue(msg)
        return "queued"

    async def _wait_for_refresh(self) -> Dict[str, Any]:
        context = get_task_context()
        if context is None:
            raise RuntimeError("TaskContext is required for request-scoped queue waiting")
        work_ids = get_enqueued_work_ids()
        tracker = get_task_tracker()
        try:
            if context.work_id is None:
                await tracker.wait_for_task_work(context.task_id, timeout=None)
            elif work_ids:
                await tracker.wait_for_work(
                    context.task_id,
                    work_ids,
                    timeout=None,
                )
        except (TimeoutError, asyncio.TimeoutError) as exc:
            raise DeadlineExceededError("queue processing", None) from exc
        return await tracker.build_queue_status(
            context.task_id, work_ids if context.work_id is not None else None
        )

    async def cp(
        self,
        from_uri: str,
        to_uri: str,
        recursive: bool,
        ctx: RequestContext,
    ) -> Dict[str, Any]:
        """Copy a resource without exposing a cancellable partial transaction."""
        from_uri = VikingFS._normalize_transfer_uri(from_uri)
        to_uri = VikingFS._normalize_transfer_uri(to_uri)
        self._reject_storage_internal_target(to_uri)
        self._reject_file_only_semantic_sidecar_target(to_uri)
        validate_account_memory_template_transfer(to_uri)
        return await self._finish_transfer_after_caller_cancel(
            self._cp_and_refresh(from_uri, to_uri, recursive=recursive, ctx=ctx),
            operation="copy",
        )

    async def _cp_and_refresh(
        self,
        from_uri: str,
        to_uri: str,
        *,
        recursive: bool,
        ctx: RequestContext,
    ) -> Dict[str, Any]:
        """Copy and refresh as one cancellation-safe unit."""
        viking_fs = self._ensure_initialized()
        source_policy = namespace_policy_for_uri(from_uri)
        target_policy = namespace_policy_for_uri(to_uri)
        source_indexed = source_policy.processing_mode is NamespaceProcessingMode.INDEXED
        target_indexed = target_policy.processing_mode is NamespaceProcessingMode.INDEXED

        async with self._transfer_scope(from_uri, to_uri, ctx, recursive=recursive) as lease:
            options: Dict[str, Any] = {"lease_ref": lease}
            if not (source_indexed and target_indexed):
                options.update(
                    maintain_vectors=False,
                    copy_semantic_sidecars=False,
                )
            transfer_result = await viking_fs.cp(
                from_uri, to_uri, recursive=recursive, ctx=ctx, **options
            )

        result = dict(transfer_result or {})
        result.setdefault("from", from_uri)
        result.setdefault("to", to_uri)
        result.setdefault("recursive", recursive)
        context_type = context_type_for_uri(to_uri)
        if not source_indexed and target_indexed:
            target_stat = await viking_fs.stat(to_uri, ctx=ctx, skip_count=True)
            target_is_dir = bool(target_stat.get("isDir"))
            rebuild_root_uri = (
                to_uri if target_is_dir else self._semantic_refresh_parent_uri(to_uri, context_type)
            )
            if not rebuild_root_uri:
                result["semantic_status"] = "skipped"
                result["vector_status"] = "skipped"
                return result
            result["semantic_root_uri"] = rebuild_root_uri
            try:
                result["semantic_status"] = await self._enqueue_transfer_rebuild(
                    root_uri=rebuild_root_uri,
                    target_uri=to_uri,
                    recursive=target_is_dir,
                    context_type=context_type,
                    ctx=ctx,
                )
            except Exception as exc:
                logger.info(
                    "Copy committed with failed semantic rebuild",
                    extra={
                        "target_id": safe_uri_for_log(to_uri),
                        "error_type": type(exc).__name__,
                        "degraded": True,
                    },
                )
                result["semantic_status"] = "failed"
                result["semantic_error"] = str(exc)
            return result

        refresh_parent_uri = self._semantic_refresh_parent_uri(to_uri, context_type)
        if not refresh_parent_uri:
            if target_policy.processing_mode is NamespaceProcessingMode.FILE_ONLY:
                result["semantic_status"] = "skipped"
                result["vector_status"] = "skipped"
            return result

        result["semantic_root_uri"] = refresh_parent_uri
        action, error = await enqueue_directory_refresh(refresh_parent_uri, 1, ctx=ctx)
        if error:
            result["semantic_status"] = "failed"
            result["semantic_error"] = error
        else:
            result["semantic_status"] = (
                "queued" if action is FreshnessAction.REFRESH_NOW else "skipped"
            )
        return result

    async def mv(self, from_uri: str, to_uri: str, ctx: RequestContext) -> None:
        """Move a resource without exposing a cancellable partial transaction."""
        from_uri = VikingFS._normalize_transfer_uri(from_uri)
        to_uri = VikingFS._normalize_transfer_uri(to_uri)
        self._reject_storage_internal_target(to_uri)
        self._reject_file_only_semantic_sidecar_target(to_uri)
        validate_account_memory_template_transfer(to_uri)
        await self._finish_transfer_after_caller_cancel(
            self._mv_and_refresh(from_uri, to_uri, ctx=ctx),
            operation="move",
        )

    async def _mv_and_refresh(
        self,
        from_uri: str,
        to_uri: str,
        *,
        ctx: RequestContext,
    ) -> None:
        """Move content and Watch state, migrate exact-target Compile settings, and refresh parents."""
        viking_fs = self._ensure_initialized()
        await viking_fs._ensure_access(from_uri, ctx, action=AclAction.MANAGE)
        await viking_fs._ensure_destination_access(to_uri, ctx)
        move_ctx = replace(ctx, bypass_acl=True)
        watch_manager = self._get_watch_manager()
        use_watch_transaction = (
            watch_manager is not None
            and context_type_for_uri(from_uri) == "resource"
            and context_type_for_uri(to_uri) == "resource"
            and namespace_policy_for_uri(from_uri).processing_mode
            is NamespaceProcessingMode.INDEXED
            and namespace_policy_for_uri(to_uri).processing_mode is NamespaceProcessingMode.INDEXED
            and not is_watch_task_control_uri(from_uri)
            and not is_watch_task_control_uri(to_uri)
        )
        source_policy = namespace_policy_for_uri(from_uri)
        target_policy = namespace_policy_for_uri(to_uri)
        source_indexed = source_policy.processing_mode is NamespaceProcessingMode.INDEXED
        target_indexed = target_policy.processing_mode is NamespaceProcessingMode.INDEXED
        vector_mode: Literal["transfer", "delete_source", "none"]
        if source_indexed and target_indexed:
            vector_mode = "transfer"
        elif source_indexed:
            vector_mode = "delete_source"
        else:
            vector_mode = "none"

        async def move() -> None:
            async with self._transfer_scope(from_uri, to_uri, ctx, move=True) as lease:
                watch_move_result = None
                if use_watch_transaction:
                    watch_move_result = await watch_manager.move(
                        account_id=ctx.account_id,
                        from_uri=from_uri,
                        to_uri=to_uri,
                    )
                options: Dict[str, Any] = {"lease_ref": lease}
                if vector_mode != "transfer":
                    options.update(
                        vector_mode=vector_mode,
                        copy_semantic_sidecars=False,
                    )
                try:
                    await viking_fs.mv(
                        from_uri,
                        to_uri,
                        ctx=move_ctx,
                        **options,
                    )
                except BaseException as move_error:
                    if watch_move_result is None or not watch_move_result.task_ids:
                        raise
                    try:
                        rollback = await run_to_completion(
                            partial(
                                watch_manager.move,
                                account_id=watch_move_result.account_id,
                                from_uri=watch_move_result.to_uri,
                                to_uri=watch_move_result.from_uri,
                                task_ids=watch_move_result.task_ids,
                            )
                        )
                        if set(rollback.task_ids) != set(watch_move_result.task_ids):
                            raise RuntimeError(
                                "Watch move rollback did not restore every moved task"
                            )
                    except BaseException as rollback_error:
                        logger.error(
                            "Watch move rollback failed after filesystem move failure filesystem_error_type=%s",
                            type(move_error).__name__,
                            extra={
                                "account_id": watch_move_result.account_id,
                                "target_id": safe_uri_for_log(watch_move_result.to_uri),
                                "total": len(watch_move_result.task_ids),
                                "error_type": type(rollback_error).__name__,
                            },
                        )
                        raise rollback_error from move_error
                    raise

        await move()
        rebuild_target = not source_indexed and target_indexed
        if rebuild_target:
            await self._refresh_move_parents(
                from_uri=from_uri,
                to_uri=to_uri,
                ctx=ctx,
                refresh_target=False,
            )
            target_stat = await viking_fs.stat(to_uri, ctx=ctx, skip_count=True)
            target_is_dir = bool(target_stat.get("isDir"))
            context_type = context_type_for_uri(to_uri)
            rebuild_root_uri = (
                to_uri if target_is_dir else self._semantic_refresh_parent_uri(to_uri, context_type)
            )
            if rebuild_root_uri:
                try:
                    await self._enqueue_transfer_rebuild(
                        root_uri=rebuild_root_uri,
                        target_uri=to_uri,
                        recursive=target_is_dir,
                        context_type=context_type,
                        ctx=ctx,
                    )
                except Exception as exc:
                    logger.info(
                        "Move committed with failed semantic rebuild",
                        extra={
                            "target_id": safe_uri_for_log(to_uri),
                            "error_type": type(exc).__name__,
                            "degraded": True,
                        },
                    )
        else:
            await self._refresh_move_parents(from_uri=from_uri, to_uri=to_uri, ctx=ctx)

    @asynccontextmanager
    async def _transfer_scope(
        self,
        from_uri: str,
        to_uri: str,
        ctx: RequestContext,
        *,
        move: bool = False,
        recursive: bool = True,
    ):
        """Hold both transfer scopes, free of Watch runs, through Watch migration.

        The yielded lease extends the native transfer's own locking and covers
        Compile target migration on move. Service-level guards run before locking.
        """
        viking_fs = self._ensure_initialized()
        source_path = viking_fs._uri_to_path(from_uri, ctx=ctx)
        target_path = viking_fs._uri_to_path(to_uri, ctx=ctx)
        viking_fs._validate_transfer_paths(source_path, target_path)
        is_dir = (await viking_fs.stat(from_uri, ctx=ctx, skip_count=True)).get("isDir", False)
        operation = "mv" if move else "cp"
        if is_dir and not recursive:
            raise InvalidArgumentError(f"Cannot copy directory without --recursive: {from_uri}")
        if not is_dir and to_uri.rstrip("/") != to_uri:
            raise InvalidArgumentError(
                f"{operation} destination for a file must include the target file name: {to_uri}"
            )
        # Validate before acquiring the same source and target scopes as the
        # native transfer, without extending a missing target to its parent.
        await viking_fs._ensure_transfer_parent_directory(target_path, to_uri, operation=operation)
        await viking_fs._ensure_transfer_target_type(target_path, to_uri, is_dir=is_dir)
        if is_dir:
            roots = sorted({source_path, target_path}, key=lambda path: (len(path), path))
            requests = [
                {"path": path, "kind": "tree"}
                for path in roots
                if path == roots[0] or not path.startswith(roots[0] + "/")
            ]
        else:
            requests = [{"path": path, "kind": "exact"} for path in (source_path, target_path)]
        async with self._hold_watch_scope(requests, [from_uri, to_uri], ctx) as lease:
            yield lease

    async def _finish_transfer_after_caller_cancel(
        self,
        transaction: Coroutine[Any, Any, Any],
        *,
        operation: str,
    ) -> Any:
        """Finish an already-started transfer before propagating caller cancellation."""
        transaction_task = asyncio.create_task(transaction)
        try:
            return await asyncio.shield(transaction_task)
        except asyncio.CancelledError:
            while not transaction_task.done():
                try:
                    await asyncio.shield(transaction_task)
                except asyncio.CancelledError:
                    continue
                except Exception:
                    break
            try:
                transaction_task.result()
            except asyncio.CancelledError:
                pass
            except Exception as exc:
                logger.error(
                    "Filesystem %s transaction failed while caller was cancelled",
                    operation,
                    extra={"error_type": type(exc).__name__},
                )
            raise

    async def _refresh_move_parents(
        self,
        *,
        from_uri: str,
        to_uri: str,
        ctx: RequestContext,
        refresh_target: bool = True,
    ) -> None:
        """Queue transfer refreshes for both affected parents after mv commits."""
        if is_watch_task_control_uri(from_uri) or is_watch_task_control_uri(to_uri):
            return

        source_context_type = context_type_for_uri(from_uri)
        target_context_type = context_type_for_uri(to_uri)
        source_parent_uri = self._semantic_refresh_parent_uri(from_uri, source_context_type)
        target_parent_uri = self._semantic_refresh_parent_uri(to_uri, target_context_type)

        changed_parents = set()
        if source_parent_uri and source_parent_uri != target_parent_uri:
            changed_parents.add(source_parent_uri)
        if target_parent_uri and refresh_target:
            changed_parents.add(target_parent_uri)

        for parent_uri in sorted(changed_parents):
            await enqueue_directory_refresh(parent_uri, 1, ctx=ctx)

    async def _sync_watch_after_rm(self, uri: str, *, account_id: str, context_type: str) -> None:
        if context_type != "resource":
            return
        if is_watch_task_control_uri(uri):
            return
        watch_manager = self._get_watch_manager()
        if not watch_manager:
            return
        deactivated = await watch_manager.deactivate_tasks_under_uri_internal(uri, account_id)
        if deactivated:
            logger.info(
                "Watch tasks deactivated after resource deletion",
                extra={"total": len(deactivated), "target_id": safe_uri_for_log(uri)},
            )

    async def tree(
        self,
        uri: str,
        ctx: RequestContext,
        output: str = "original",
        abs_limit: int = 128,
        show_all_hidden: bool = False,
        node_limit: int = 1000,
        level_limit: int = 3,
        extra_fields: Optional[List[str]] = None,
        tags: Optional[List[str]] = None,
        include_tags: bool = False,
        offset: int = 0,
        directories_only: bool = False,
        include_abstract: Optional[bool] = None,
        include_overview: Optional[bool] = None,
        overview_limit: int = 4000,
    ) -> ListingPage:
        """List directory descendants or return a file as a single-node tree."""
        viking_fs = self._ensure_initialized()
        if namespace_policy_for_uri(uri).processing_mode is NamespaceProcessingMode.FILE_ONLY:
            await viking_fs._ensure_access(uri, ctx)
            unsupported_fields = {"id", "count", "abstract", "overview", "tags"}.intersection(
                extra_fields or []
            )
            if tags or include_tags:
                raise InvalidArgumentError(f"tags are not supported for namespace: {uri}")
            if include_abstract is True or include_overview is True:
                raise InvalidArgumentError(
                    f"semantic listing output is not supported for namespace: {uri}"
                )
            if unsupported_fields:
                raise InvalidArgumentError(
                    f"fields are not supported for namespace {uri}: "
                    + ", ".join(sorted(unsupported_fields))
                )
            include_abstract = False
            include_overview = False

        listing_format = {
            "output": "original" if tags else output,
            "abs_limit": abs_limit,
            "extra_fields": None if tags else extra_fields,
            "include_abstract": None if tags else include_abstract,
            "include_overview": False if tags else include_overview is True,
            "overview_limit": overview_limit,
        }

        async def format_file_entries(entries: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
            return await viking_fs._finalize_listing_entries(
                entries,
                recursive=True,
                ctx=ctx,
                **listing_format,
            )

        async def fetch_directory_page(
            page_offset: int, page_limit: Optional[int]
        ) -> List[Dict[str, Any]]:
            """Fetch and return one pre-tag tree page."""
            return await viking_fs.tree(
                uri,
                ctx=ctx,
                show_all_hidden=show_all_hidden,
                directories_only=directories_only,
                node_limit=page_limit,
                level_limit=level_limit,
                offset=page_offset,
                **listing_format,
            )

        async def fetch_page(page_offset: int, page_limit: Optional[int]) -> List[Dict[str, Any]]:
            return await self._list_directory_or_file(
                uri,
                partial(fetch_directory_page, page_offset, page_limit),
                ctx=ctx,
                offset=page_offset,
                node_limit=page_limit,
                recursive=True,
                directories_only=directories_only,
                file_formatter=format_file_entries,
            )

        if tags:
            page = await self._collect_tagged_page(
                fetch_page,
                ctx,
                tags,
                include_tags or bool(tags) or "tags" in (extra_fields or []),
                offset,
                node_limit,
            )
            if (
                output != "original"
                or extra_fields
                or include_abstract is True
                or include_overview is True
            ):
                return ListingPage(
                    entries=await viking_fs._finalize_listing_entries(
                        page.entries,
                        output,
                        abs_limit,
                        extra_fields,
                        True,
                        ctx=ctx,
                        include_abstract=include_abstract,
                        include_overview=include_overview is True,
                        overview_limit=overview_limit,
                    ),
                    has_more=page.has_more,
                )
            return page

        fetch_limit = node_limit + 1 if node_limit > 0 else node_limit
        entries = await fetch_page(offset, fetch_limit)
        entries = await self._attach_and_filter_tags(
            entries, ctx, None, include_tags or "tags" in (extra_fields or [])
        )
        return ListingPage(
            entries=entries[:node_limit] if node_limit > 0 else entries,
            has_more=node_limit > 0 and len(entries) > node_limit,
        )

    async def stat(
        self,
        uri: str,
        ctx: RequestContext,
        skip_count: bool = False,
        include_lock_status: bool = False,
    ) -> Dict[str, Any]:
        """Get resource status."""
        viking_fs = self._ensure_initialized()
        uri = await self._resolve_uri(uri, ctx)
        namespace_policy = namespace_policy_for_uri(uri)
        kwargs = {
            "ctx": ctx,
            "skip_count": skip_count,
            "include_lock_status": include_lock_status,
        }
        if namespace_policy.processing_mode is NamespaceProcessingMode.FILE_ONLY:
            kwargs["skip_count"] = True
            kwargs["include_vector_fields"] = False
        return await viking_fs.stat(uri, **kwargs)

    async def ensure_write_access(self, uri: str, ctx: RequestContext) -> None:
        """Validate write access without mutating the target."""
        viking_fs = self._ensure_initialized()
        await viking_fs._ensure_access(uri, ctx, action=AclAction.WRITE)

    async def ensure_remove_access(self, uri: str, ctx: RequestContext) -> None:
        """Validate the namespace and ACL checks used when removing a file."""
        viking_fs = self._ensure_initialized()
        await viking_fs._ensure_access(uri, ctx, action=AclAction.MANAGE)

    async def can_read_many(
        self,
        uris: Sequence[str],
        ctx: RequestContext,
    ) -> Dict[str, bool]:
        """Return caller-specific read visibility for each URI."""
        viking_fs = self._ensure_initialized()
        return await viking_fs._can_access_many(uris, ctx, action=AclAction.READ)

    async def get_tags_many(
        self,
        uris: Sequence[str],
        ctx: RequestContext,
        *,
        check_access: bool = True,
    ) -> Dict[str, List[str]]:
        """Return vector-backed retrieval tags for each URI."""
        unique_uris = list(dict.fromkeys(uris))
        if not unique_uris:
            return {}
        if check_access:
            access = await self.can_read_many(unique_uris, ctx)
            unique_uris = [uri for uri in unique_uris if access.get(uri, False)]
        entries = [{"uri": uri, "isDir": False} for uri in unique_uris]
        tagged_entries = await self._attach_and_filter_tags(
            entries,
            ctx,
            tags=None,
            include_tags=True,
        )
        return {str(entry["uri"]): list(entry.get("tags") or []) for entry in tagged_entries}

    async def _read_content(
        self,
        uri: str,
        ctx: RequestContext,
        *,
        max_bytes: int | None = None,
        authorized: bool = False,
        with_meta: bool = False,
    ) -> tuple[str, str, ReadMeta | None]:
        """Resolve the URI and read stored content without Privacy restoration."""
        viking_fs = self._ensure_initialized()
        resolved_uri = uri if authorized else await self._resolve_uri(uri, ctx)
        if _uri_suffix(resolved_uri) in _KNOWN_BINARY_EXTENSIONS:
            raise binary_file_read_error(resolved_uri)
        reader = (
            partial(viking_fs.read_file, with_meta=with_meta)
            if max_bytes is None
            else partial(viking_fs.read_file_bytes, max_bytes=max_bytes)
        )
        try:
            stat = None
            if with_meta and (authorized or max_bytes is not None):
                if not authorized:
                    ctx = viking_fs.authorize_read(ctx, [resolved_uri])
                    await viking_fs._ensure_access(resolved_uri, ctx)
                stat = await viking_fs._async_agfs.stat(
                    viking_fs._uri_to_path(resolved_uri, ctx=ctx),
                    fs_ctx={"account_id": ctx.account_id},
                    bypass_cache=True,
                )
            if authorized or (with_meta and max_bytes is not None):
                raw = await viking_fs._read_bytes(
                    resolved_uri, ctx, max_bytes=max_bytes, file_stat=stat
                )
                meta = (
                    ReadMeta(timestamp_version=stat.get("timestamp_version")) if with_meta else None
                )
                return resolved_uri, viking_fs._decode_bytes(raw), meta
            content = await reader(resolved_uri, ctx=ctx)
        except Exception as exc:
            if not is_not_found_error(exc):
                raise
            if "%20" not in resolved_uri:
                raise NotFoundError(resolved_uri, "file") from exc
            legacy_uri = validate_safe_viking_uri_path(resolved_uri.replace("%20", " "))
            return await self._read_content(
                legacy_uri, ctx, max_bytes=max_bytes, with_meta=with_meta
            )
        if max_bytes is None:
            return resolved_uri, content.content, content.meta
        return resolved_uri, viking_fs._decode_bytes(content), None

    async def read(
        self,
        uri: str,
        ctx: RequestContext,
        offset: int = 0,
        limit: int = -1,
        *,
        with_meta: bool = False,
    ) -> ReadResult:
        """Read content with opt-in stored metadata and optional Privacy restoration."""
        uri = await self._resolve_uri(uri, ctx)
        ctx = self._ensure_initialized().authorize_read(ctx, [uri])
        resolved_uri, content, meta = await self._read_content(uri, ctx, with_meta=with_meta)
        scope = PrivacySanitizer.scope_from_uri(resolved_uri, ctx)
        if (
            self._privacy_config_service is not None
            and ctx.data_access is None
            and scope is not None
            and (await self._privacy_config_service.get_settings(ctx)).restore
        ):
            skill_name = get_skill_name_from_uri(resolved_uri)
            session_id = get_session_id_from_uri(resolved_uri, canonical_session_root(ctx))
            if skill_name is not None:
                content = await restore_skill_content(
                    self._privacy_config_service,
                    content,
                    ctx,
                    skill_name=skill_name,
                )
            elif session_id is not None:
                content = await restore_session_content(
                    self._privacy_config_service,
                    content,
                    ctx,
                    session_id=session_id,
                    jsonl=resolved_uri.endswith("/messages.jsonl"),
                )
            else:
                restorer = PrivacyRestorer(
                    self._privacy_config_service, ctx, category=scope[0], target_key=scope[1]
                )
                content = await restorer.restore_content(content, uri=resolved_uri)

        if offset == 0 and limit == -1:
            return ReadResult(content, meta)
        lines = content.splitlines(keepends=True)
        sliced = lines[offset:] if limit == -1 else lines[offset : offset + limit]
        return ReadResult("".join(sliced), meta)

    async def read_visible(
        self,
        uri: str,
        ctx: RequestContext,
        offset: int = 0,
        limit: int = -1,
        *,
        with_meta: bool = False,
        user_settings: ResolvedPrivacyConfig | None = None,
        acl_checked: bool = False,
    ) -> ReadResult:
        """Read public content with opt-in metadata, hiding reserved memory metadata.
        Accepts a Viking URI or a 32-char hex vector record id.
        """
        # Resolve id to URI before classify_uri / visible_content which expect
        # a real viking:// URI.
        viking_fs = self._ensure_initialized()
        resolved_uri = await self._resolve_uri(uri, ctx)
        ctx = viking_fs.authorize_read(ctx, [resolved_uri])
        if acl_checked and not viking_fs._is_accessible(resolved_uri, ctx):
            raise PermissionDeniedError(f"Access denied for {resolved_uri}", resource=resolved_uri)
        if _uri_suffix(resolved_uri) in _KNOWN_BINARY_EXTENSIONS:
            raise binary_file_read_error(resolved_uri)
        settings = await self._visible_read_settings(resolved_uri, ctx, user_settings=user_settings)
        max_bytes = (
            self._privacy_sanitizer.max_content_bytes
            if self._privacy_sanitizer is not None and settings is not None
            else None
        )
        try:
            resolved_uri, content, meta = await self._read_content(
                resolved_uri,
                ctx,
                max_bytes=max_bytes,
                authorized=acl_checked,
                with_meta=with_meta,
            )
        except ResourceExhaustedError as exc:
            if not exc.details or exc.details.get("reason") != "read_limit_exceeded":
                raise
            raise ResourceExhaustedError(
                "File exceeds the Privacy visible-read size limit",
                details={**exc.details, "reason": "privacy_visible_read_limit_exceeded"},
            ) from exc
        content = await self._make_content_visible(resolved_uri, content, ctx, settings=settings)
        if offset == 0 and limit == -1:
            return ReadResult(content, meta)
        lines = content.splitlines(keepends=True)
        sliced = lines[offset:] if limit == -1 else lines[offset : offset + limit]
        return ReadResult("".join(sliced), meta)

    async def read_visible_many(
        self,
        uris: Sequence[str],
        ctx: RequestContext,
        *,
        concurrency: int = 10,
        acl_checked: bool = False,
    ) -> Dict[str, str]:
        """Read public content for multiple URIs, loading privacy settings once."""
        unique_uris = [
            uri for uri in dict.fromkeys(uris) if _uri_suffix(uri) not in _KNOWN_BINARY_EXTENSIONS
        ]
        if not unique_uris:
            return {}
        try:
            user_settings = (
                await self._privacy_config_service.get_settings(
                    self._privacy_sanitizer._privacy_read_context(ctx)
                )
                if self._privacy_sanitizer is not None
                and self._privacy_config_service is not None
                and ctx.data_access is None
                else None
            )
        except Exception:
            return {}

        contents: Dict[str, str] = {}
        semaphore = asyncio.Semaphore(concurrency)

        async def _read(uri: str) -> None:
            async with semaphore:
                try:
                    contents[uri] = (
                        await self.read_visible(
                            uri, ctx, user_settings=user_settings, acl_checked=acl_checked
                        )
                    ).content
                except Exception:
                    pass

        await asyncio.gather(*(_read(uri) for uri in unique_uris))
        return contents

    async def _visible_read_settings(
        self,
        uri: str,
        ctx: RequestContext,
        *,
        user_settings: ResolvedPrivacyConfig | None = None,
    ) -> ResolvedPrivacyConfig | None:
        if self._privacy_sanitizer is None or ctx.data_access is not None:
            return None
        return await self._privacy_sanitizer.settings_for_uri(uri, ctx, user_settings=user_settings)

    async def make_visible(self, uri: str, content: str, ctx: RequestContext) -> str:
        """Apply ``read_visible``'s read-time visibility step to text already read from uri.

        Raises ``ResourceExhaustedError`` when privacy matching applies and the
        text exceeds the sanitizer's size or replacement limit.
        """
        ctx = self._ensure_initialized().authorize_read(ctx, [uri])
        settings = await self._visible_read_settings(uri, ctx)
        return await self._make_content_visible(uri, content, ctx, settings=settings)

    async def _make_content_visible(
        self,
        uri: str,
        content: str,
        ctx: RequestContext,
        *,
        settings: ResolvedPrivacyConfig | None = None,
    ) -> str:
        """Hide memory metadata and sanitize private values in already-read text."""
        if classify_uri(uri).is_memory:
            content = visible_content(content, uri=uri)
        if self._privacy_sanitizer is not None and settings is not None:
            content = (
                await self._privacy_sanitizer.sanitize(
                    content,
                    ctx=ctx,
                    uri=uri,
                    settings=settings,
                )
            ).content
        return content

    async def abstract(self, uri: str, ctx: RequestContext) -> str:
        """Read L0 abstract (.abstract.md)."""
        viking_fs = self._ensure_initialized()
        if namespace_policy_for_uri(uri).processing_mode is NamespaceProcessingMode.FILE_ONLY:
            await viking_fs._ensure_access(uri, ctx)
            raise InvalidArgumentError(f"abstract is not supported for namespace: {uri}")
        return await viking_fs.abstract(uri, ctx=ctx)

    async def overview(self, uri: str, ctx: RequestContext) -> str:
        """Read L1 overview (.overview.md)."""
        viking_fs = self._ensure_initialized()
        if namespace_policy_for_uri(uri).processing_mode is NamespaceProcessingMode.FILE_ONLY:
            await viking_fs._ensure_access(uri, ctx)
            raise InvalidArgumentError(f"overview is not supported for namespace: {uri}")
        return await viking_fs.overview(uri, ctx=ctx)

    async def _search_pattern_scopes(
        self,
        uri: str | Sequence[str],
        ctx: RequestContext,
        run_for_scope: Callable[..., Awaitable[Dict]],
        *,
        validate_scope: Callable[[str | Sequence[str], RequestContext], Awaitable[object]],
        match_key: Callable[[Any], Hashable],
        node_limit: int | None,
        uses_tags: bool,
        unsupported_fields: set[str] | None = None,
        run_batch: Callable[[list[str], RequestContext], Awaitable[Dict | None]] | None = None,
    ) -> tuple[list[Dict], list[Any], bool]:
        viking_fs = self._ensure_initialized()
        scopes = list(dict.fromkeys([uri] if isinstance(uri, str) else uri))
        if not scopes:
            raise InvalidArgumentError("uri must contain at least one search scope")

        async def _call(resource: str, coro: Awaitable[Any]) -> Any:
            try:
                return await coro
            except Exception as exc:
                mapped = map_exception(exc, resource=resource, resource_type="file")
                if mapped is None or mapped is exc:
                    raise
                raise mapped from exc

        file_only_flags = [
            namespace_policy_for_uri(s).processing_mode is NamespaceProcessingMode.FILE_ONLY
            for s in scopes
        ]
        all_indexed = not any(file_only_flags)
        if len(scopes) > 1 and all_indexed and run_batch is not None:
            batch_result = await _call(scopes[0], run_batch(scopes, ctx))
            if batch_result is not None:
                return [batch_result], batch_result["matches"], False

        validated_paths: Dict[str, Any] = {}
        if len(scopes) > 1:
            ctx = viking_fs.authorize_read(ctx, scopes)
            if all_indexed:
                ctx, validated = await _call(scopes[0], validate_scope(scopes, ctx))
                if isinstance(validated, dict):
                    validated_paths = validated

        limit = node_limit if node_limit is not None and node_limit > 0 else None
        results, matches_by_key = [], {}
        skipped_scopes = False
        remaining_to_validate: list[str] = []
        for scope, file_only in zip(scopes, file_only_flags, strict=True):
            if file_only:
                await _call(scope, viking_fs._ensure_access(scope, ctx))
                if uses_tags:
                    raise InvalidArgumentError(f"tags are not supported for namespace: {scope}")
                if unsupported_fields:
                    raise InvalidArgumentError(
                        f"fields are not supported for namespace {scope}: "
                        + ", ".join(sorted(unsupported_fields))
                    )
            if limit is not None and len(matches_by_key) >= limit:
                if not validated_paths:
                    remaining_to_validate.append(scope)
                skipped_scopes = True
                continue
            result = await _call(
                scope, run_for_scope(scope, ctx, file_only, validated_paths.get(scope))
            )
            if len(scopes) == 1:
                return [result], result["matches"], False
            results.append(result)
            for match in result["matches"]:
                matches_by_key.setdefault(match_key(match), match)

        if remaining_to_validate:
            await _call(remaining_to_validate[0], validate_scope(remaining_to_validate, ctx))

        matches = list(matches_by_key.values())
        if limit is not None and len(matches) > limit:
            return results, matches[:limit], True
        return results, matches, skipped_scopes

    async def grep(
        self,
        uri: str | Sequence[str],
        pattern: str,
        ctx: RequestContext,
        exclude_uri: Optional[str] = None,
        case_insensitive: bool = False,
        node_limit: Optional[int] = None,
        level_limit: int = 10,
        tags: Optional[List[str]] = None,
        include_tags: bool = False,
        before_context: int = 0,
        after_context: int = 0,
        strict: bool = False,
    ) -> Dict:
        """Content search; strict bypasses full-text candidate retrieval."""
        viking_fs = self._ensure_initialized()
        normalized_tags = normalize_search_tags(tags, discard_invalid=True)
        tag_filter = None
        if normalized_tags:
            from openviking.utils.tags import build_search_tags_filter

            tag_filter = build_search_tags_filter(normalized_tags)
        kwargs = {
            "exclude_uri": exclude_uri,
            "case_insensitive": case_insensitive,
            "node_limit": node_limit,
            "level_limit": level_limit,
            "tag_filter": tag_filter,
            "include_tags": include_tags or bool(normalized_tags),
            "before_context": before_context,
            "after_context": after_context,
        }

        async def grep_batch(scopes: list[str], scope_ctx: RequestContext) -> Dict | None:
            memory_flags = {_may_include_memory_content(s) for s in scopes}
            if len(memory_flags) != 1:
                return None
            batch_kwargs = dict(kwargs, ctx=scope_ctx, force_fs=strict)
            if next(iter(memory_flags)):
                batch_kwargs["content_transform"] = _visible_grep_content
            return dict(await viking_fs.grep(scopes, pattern, **batch_kwargs))

        async def grep_scope(
            scope: str, scope_ctx: RequestContext, file_only: bool, _validated: Any = None
        ) -> Dict:
            scope_kwargs = dict(kwargs, ctx=scope_ctx, force_fs=strict or file_only)
            if _may_include_memory_content(scope):
                scope_kwargs["content_transform"] = _visible_grep_content
            return dict(await viking_fs.grep(scope, pattern, **scope_kwargs))

        results, matches, truncated = await self._search_pattern_scopes(
            uri,
            ctx,
            grep_scope,
            validate_scope=lambda scope, scope_ctx: viking_fs._validate_grep_scope(
                scope, scope_ctx
            ),
            match_key=lambda match: (match["uri"], match["line"]),
            node_limit=node_limit,
            uses_tags=bool(tags or include_tags),
            run_batch=grep_batch,
        )
        if include_tags and not normalized_tags and any("tags" not in m for m in matches):
            matches = await self._attach_and_filter_tags(matches, ctx, None, include_tags=True)
        modes = {scope.pop("search_mode", None) for scope in results}
        if len(results) == 1 and not truncated:
            result = {**results[0], "matches": matches, "count": len(matches)}
        else:
            result = {
                "matches": matches,
                "count": len(matches),
                "match_count": len(matches),
                "files_scanned": sum(scope["files_scanned"] for scope in results),
            }
            if truncated or any("limit_reached" in scope for scope in results):
                result["limit_reached"] = truncated or any(
                    scope.get("limit_reached") for scope in results
                )
            if any(scope.get("candidate_limit_reached") for scope in results):
                result["candidate_limit_reached"] = True

        if "indexed" in modes:
            result["notice"] = INDEXED_GREP_NOTICE
        if node_limit is not None and node_limit > 0 and len(matches) >= node_limit:
            result["limit_reached"] = True
        return result

    async def glob(
        self,
        pattern: str,
        ctx: RequestContext,
        uri: str | Sequence[str] = "viking://",
        node_limit: Optional[int] = None,
        extra_fields: Optional[List[str]] = None,
        tags: Optional[List[str]] = None,
        include_tags: bool = False,
    ) -> Dict:
        """File pattern matching."""
        viking_fs = self._ensure_initialized()
        unsupported_fields = {"id", "count", "abstract", "overview", "tags"}.intersection(
            extra_fields or []
        )
        normalized_tags = normalize_search_tags(tags, discard_invalid=True)
        project_tags = bool(normalized_tags) or include_tags
        tag_filter = None
        if normalized_tags:
            from openviking.utils.tags import build_search_tags_filter

            tag_filter = build_search_tags_filter(normalized_tags)

        async def glob_scope(
            scope: str, scope_ctx: RequestContext, file_only: bool, validated_path: Any = None
        ) -> Dict:
            glob_kwargs: Dict[str, Any] = {
                "uri": scope,
                "node_limit": node_limit,
                "ctx": scope_ctx,
                "extra_fields": extra_fields
                if extra_fields is not None
                else ([] if project_tags else None),
                "tag_filter": tag_filter,
                "force_fs": file_only,
            }
            if isinstance(validated_path, str):
                glob_kwargs["validated_path"] = validated_path
            return dict(await viking_fs.glob(pattern, **glob_kwargs))

        results, matches, truncated = await self._search_pattern_scopes(
            uri,
            ctx,
            glob_scope,
            validate_scope=lambda scope, scope_ctx: viking_fs._validate_glob_scope(
                scope, scope_ctx
            ),
            match_key=lambda match: match if isinstance(match, str) else match["uri"],
            node_limit=None if normalized_tags else node_limit,
            uses_tags=bool(tags or include_tags),
            unsupported_fields=unsupported_fields,
        )
        if project_tags:
            matches = await self._attach_and_filter_tags(
                matches, ctx, normalized_tags, include_tags=True
            )
            if node_limit is not None and node_limit > 0:
                matches = matches[:node_limit]
        if len(results) == 1 and not truncated:
            return {**results[0], "matches": matches, "count": len(matches)}

        return {"matches": matches, "count": len(matches)}

    async def read_file_bytes(self, uri: str, ctx: RequestContext) -> bytes:
        """Read file as raw bytes."""
        viking_fs = self._ensure_initialized()
        return await viking_fs.read_file_bytes(uri, ctx=ctx)

    async def write(
        self,
        uri: str,
        content: str | bytes,
        ctx: RequestContext,
        mode: str = "replace",
        wait: bool = False,
        processing_mode: str = "semantic_and_vectors",
        tags: Optional[List[str]] = None,
        tag_mode: str = "replace",
        acl: AclSpec | Dict[str, Any] | None = None,
        commit_content: Optional[Callable[..., Awaitable[Any]]] = None,
        resolve_conflicts: bool = False,
        use_snapshot: bool = False,
        defer_processing: bool = False,
        expected_timestamp_version: int | None = None,
    ) -> Dict[str, Any]:
        """Write content with optional snapshots; restores supply their own commit callback."""
        viking_fs = self._ensure_initialized()
        if commit_content is None and use_snapshot:
            commit_content = partial(self._snapshot_write, ctx=ctx)
        coordinator = ContentWriteCoordinator(
            viking_fs=viking_fs,
            vikingdb=self._vikingdb,
            privacy_sanitizer=self._privacy_sanitizer,
            commit_content=commit_content,
            semantic_processor=self._semantic_processor,
        )
        write = partial(
            coordinator.write,
            uri=uri,
            content=content,
            ctx=ctx,
            mode=mode,
            wait=wait,
            processing_mode=processing_mode,
            tags=tags,
            tag_mode=tag_mode,
            acl=acl,
            resolve_conflicts=resolve_conflicts,
            defer_processing=defer_processing,
            expected_timestamp_version=expected_timestamp_version,
        )
        return await write()

    async def batch_write(
        self,
        *,
        root_uri: str,
        operations: list[dict[str, Any]],
        ctx: RequestContext,
        wait: bool = True,
        skip_conflicts: bool = False,
        defer_processing: bool = False,
        processing_mode: str = "semantic_and_vectors",
        use_snapshot: bool = False,
    ) -> Dict[str, Any]:
        """Write files, refresh indexes, and optionally snapshot successful writes once."""
        viking_fs = self._ensure_initialized()
        snapshot_paths: set[str] = set()

        async def collect_snapshot(uris, *, lease_ref, write):
            """Collect successful paths under the content lease."""
            result = await write()
            snapshot_paths.update(uris)
            return result

        async def commit_snapshot(*, lease_ref):
            """Commit collected paths before releasing the lease."""
            if snapshot_paths:
                await viking_fs.commit(
                    message="content batch write",
                    paths=sorted(snapshot_paths),
                    ctx=ctx,
                    lease_ref=lease_ref,
                )

        coordinator = ContentWriteCoordinator(
            viking_fs=viking_fs,
            vikingdb=self._vikingdb,
            privacy_sanitizer=self._privacy_sanitizer,
            commit_batch=commit_snapshot if use_snapshot else None,
            commit_content=collect_snapshot if use_snapshot else None,
        )
        write = partial(
            coordinator.batch_write,
            root_uri=root_uri,
            operations=operations,
            ctx=ctx,
            wait=wait,
            skip_conflicts=skip_conflicts,
            defer_processing=defer_processing,
            processing_mode=processing_mode,
        )
        return await write()

    async def _directory_has_compile_tag(self, uri: str, ctx: RequestContext) -> bool:
        """Test visible directory nodes for the output tag without requiring a unique index record."""
        store = self._ensure_initialized()._get_vector_store()
        if store is None:
            raise NotInitializedError("Vector store")
        records, _ = await store.scroll(
            filter=And(
                [Eq("uri", uri), In("level", [0, 1]), Eq("search_tags", "compile_target=true")]
            ),
            limit=1,
            output_fields=["uri"],
            ctx=ctx,
        )
        return bool(records)

    async def _snapshot_write(
        self,
        uris: List[str],
        *,
        ctx: RequestContext,
        lease_ref: Any,
        write: Callable[[], Awaitable[Any]],
    ) -> Any:
        """Write and snapshot under the lease; commit errors propagate after writing."""
        result = await write()
        await self._ensure_initialized().commit(
            message="content write", paths=uris, ctx=ctx, lease_ref=lease_ref
        )
        return result

    async def set_tags(
        self,
        uri: str,
        tags: list[str],
        mode: str,
        recursive: bool,
        ctx: RequestContext,
    ) -> Dict[str, Any]:
        """Set explicit retrieval tags for a file or directory semantic nodes."""
        viking_fs = self._ensure_initialized()
        coordinator = ContentWriteCoordinator(
            viking_fs=viking_fs,
            privacy_sanitizer=self._privacy_sanitizer,
        )
        return await coordinator.set_tags(
            uri=uri,
            tags=tags,
            mode=mode,
            recursive=recursive,
            ctx=ctx,
        )

    async def batch_set_tags(
        self,
        uris: list[str],
        tags: list[str],
        mode: str,
        recursive: bool,
        ctx: RequestContext,
    ) -> Dict[str, Any]:
        """规范化并去重目标，复用单 URI 写入，按输入顺序汇总成功和失败项。"""
        if not 1 <= len(uris) <= 50:
            raise InvalidArgumentError("uris must contain between 1 and 50 items")
        targets: dict[str, Exception | None] = {}
        for uri in uris:
            try:
                uri = validate_safe_viking_uri_path(
                    validate_request_viking_uri(resolve_path_variables(uri), ctx)
                )
                targets.setdefault(uri, None)
            except Exception as exc:
                targets.setdefault(uri, exc)

        async def update(uri: str) -> tuple[bool, Dict[str, Any]]:
            try:
                if targets[uri] is not None:
                    raise targets[uri]
                result = await self.set_tags(
                    uri=uri,
                    tags=tags,
                    mode=mode,
                    recursive=recursive,
                    ctx=ctx,
                )
                return True, result
            except Exception as exc:
                error = map_exception(exc, resource=uri)
                if error is None:
                    logger.debug(
                        "Batch tag update failed",
                        extra={
                            "target_id": safe_uri_for_log(uri),
                            "error_type": type(exc).__name__,
                        },
                    )
                    error = OpenVikingError("Tag update failed", code="INTERNAL")
                return False, {
                    "uri": uri,
                    "error": {"code": error.code, "message": error.message},
                }

        results = await bounded_map(targets, update, concurrency=8)
        unexpected_failures = sum(
            not success and result["error"]["code"] == "INTERNAL" for success, result in results
        )
        if unexpected_failures:
            logger.error(
                "Batch tag update encountered internal failures",
                extra={"total": len(results), "failed": unexpected_failures},
            )
        return {
            "items": [result for success, result in results if success],
            "failed": [result for success, result in results if not success],
        }

    async def attrs(self, uri: str, ctx: RequestContext) -> Dict[str, Any]:
        """读取单 URI 的标签及记忆属性，复用现有 stat/read 权限检查。"""
        stat_result = await self.stat(uri, ctx=ctx, skip_count=True)
        namespace_policy = namespace_policy_for_uri(uri)
        tags = (
            await self._tags_attr(uri, ctx, is_dir=stat_result.get("isDir", False))
            if namespace_policy.supports_tags
            else []
        )
        result = {
            "uri": uri,
            "context_type": context_type_for_uri(uri),
            "attrs": {"tags": tags},
        }
        if result["context_type"] == "memory" and not stat_result.get("isDir", False):
            result["attrs"]["memory"] = self._clean_memory_attrs(
                (await self.read(uri, ctx=ctx)).content
            )
        return result

    @staticmethod
    def _clean_memory_attrs(raw: str) -> Dict[str, Any]:
        from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils

        mf = MemoryFileUtils.read(raw)
        attrs: Dict[str, Any] = mf.to_metadata()
        attrs.pop("content", None)
        return attrs

    async def _tags_attr(self, uri: str, ctx: RequestContext, *, is_dir: bool) -> list[str]:
        if not self._vikingdb:
            return []

        # Tags are written per level (see ContentWriteCoordinator.set_tags): a
        # directory carries them on its L0/L1 summary records, while a file carries
        # them on its L2 content record. Mirror that here so the exact node's tags
        # are read back instead of unrelated records. Eq("uri", ...) compiles to an
        # exact path match (-d=0), avoiding prefix/subtree matches over the path field.
        levels = [0, 1] if is_dir else [2]
        records = await VikingDBManagerProxy(self._vikingdb, ctx).filter(
            filter=And([Eq("uri", uri), In("level", levels)]),
            limit=10,
            output_fields=["level", "search_tags"],
        )
        records = sorted(records, key=lambda item: item.get("level", 99))
        tags: list[str] = []
        for record in records:
            for tag in normalize_search_tags(record.get("search_tags"), discard_invalid=True):
                if tag not in tags:
                    tags.append(tag)
        return tags

    async def _directory_index_records(self, uri: str, ctx: RequestContext) -> List[Dict[str, Any]]:
        """Read L0/L1 records and tags; propagate store errors."""
        store = self._ensure_initialized()._get_vector_store()
        if store is None:
            raise NotInitializedError("Vector store")
        records, cursor = await store.scroll(
            filter=And([Eq("uri", uri), In("level", [0, 1])]),
            limit=3,
            output_fields=["id", "uri", "level", "search_tags"],
            ctx=ctx,
        )
        if cursor is not None or len({record["level"] for record in records}) != len(records):
            raise OpenVikingError(
                f"Duplicate directory index records: {uri}", code="FAILED_PRECONDITION"
            )
        return records

    async def _wait_for_directory_index(
        self, uri: str, ctx: RequestContext, expected_levels: set[int]
    ) -> set[int]:
        """Return visible levels once expected_levels are searchable; raise on timeout or read error."""
        loop = asyncio.get_running_loop()
        deadline = loop.time() + _DIRECTORY_INDEX_VISIBILITY_TIMEOUT_SECONDS
        while True:
            indexed = {record["level"] for record in await self._directory_index_records(uri, ctx)}
            if expected_levels <= indexed:
                return indexed
            remaining = deadline - loop.time()
            if remaining <= 0:
                raise OpenVikingError(
                    f"Directory index is not readable: {uri}",
                    code="PROCESSING_ERROR",
                    details={
                        "expected_levels": sorted(expected_levels),
                        "actual_levels": sorted(indexed),
                    },
                )
            await asyncio.sleep(min(_DIRECTORY_INDEX_VISIBILITY_POLL_SECONDS, remaining))

    async def ensure_directory_index(
        self,
        uri: str,
        ctx: RequestContext,
        fallback_abstract: str,
        wait: bool = True,
    ) -> Dict[str, Any]:
        """Preserve summaries; create fallback L0 only when both are absent.
        Return readable levels with wait=True, otherwise queued work; invalid summaries fail.
        """
        return await self._ensure_directory_index(uri, ctx, fallback_abstract, wait=wait)

    async def _ensure_directory_index(
        self,
        uri: str,
        ctx: RequestContext,
        fallback_abstract: str,
        wait: bool = True,
        *,
        require_abstract: bool = False,
    ) -> Dict[str, Any]:
        """Index required summaries, rechecking missing content/indexes under the parent lock.
        Complete indexes return without a Task; busy locks or invalid summaries raise.
        ``require_abstract`` ensures Compile's L0 and marks its bookkeeping Task internal.
        """
        viking_fs = self._ensure_initialized()
        uri = validate_safe_viking_uri_path(uri)
        self._reject_storage_internal_target(uri)
        if (
            namespace_policy_for_uri(uri).processing_mode is NamespaceProcessingMode.FILE_ONLY
            or context_type_for_uri(uri) not in {"resource", "memory", "skill"}
            or is_session_uri(uri)
        ):
            raise InvalidArgumentError(f"directory indexing is not supported for namespace: {uri}")
        if not isinstance(fallback_abstract, str) or not fallback_abstract.strip():
            raise InvalidArgumentError("fallback_abstract must not be empty")
        await viking_fs._ensure_access(uri, ctx, action=AclAction.WRITE)
        if not (await viking_fs.stat(uri, ctx=ctx, skip_count=True)).get("isDir"):
            raise InvalidArgumentError(f"directory index target must be a directory: {uri}")

        async def read_summaries() -> Dict[int, str]:
            """Read and validate existing sidecars by level."""
            summaries: Dict[int, str] = {}
            names = [".abstract.md"] if require_abstract else [".abstract.md", ".overview.md"]
            for level, name in enumerate(names):
                try:
                    raw_result = await viking_fs.read_file(f"{uri}/{name}", ctx=ctx)
                    raw = raw_result.content
                except Exception as exc:
                    if is_not_found_error(exc):
                        continue
                    raise
                try:
                    body = body_for_preview(raw)
                except AbstractOverviewFormatError as exc:
                    raise InvalidArgumentError(
                        f"Invalid directory summary {uri}/{name}: {exc}"
                    ) from exc
                if not body.strip():
                    raise InvalidArgumentError(f"Directory summary is empty: {uri}/{name}")
                summaries[level] = raw
            return summaries

        summaries = await read_summaries()
        records = await self._directory_index_records(uri, ctx)
        indexed = {record["level"] for record in records}
        required = {0} if require_abstract else set(summaries)
        if required and required <= summaries.keys() & indexed:
            return {
                "uri": uri,
                "created_abstract": False,
                "indexed_levels": sorted(required),
                "vector_status": "complete",
            }

        async def execute() -> Dict[str, Any]:
            context = get_task_context()
            assert context is not None
            with bind_task_context(
                context.task_id, context.account_id, context.user_id, enqueued_work=[]
            ):
                guard = PathLockGuard(viking_fs._async_agfs)
                try:
                    # Lock the parent to avoid recreating a deleted target.
                    parent_uri = VikingURI(uri).parent.uri
                    try:
                        lease = await guard.acquire(
                            lambda: viking_fs._async_agfs.pathlock_acquire_tree(
                                viking_fs._uri_to_path(parent_uri, ctx=ctx)
                            )
                        )
                    except LockAcquisitionError as exc:
                        raise ResourceBusyError(
                            f"Directory is being processed: {uri}", uri=uri
                        ) from exc
                    stat = await viking_fs.stat(uri, ctx=ctx, skip_count=True)
                    if not stat.get("isDir"):
                        raise InvalidArgumentError(
                            f"directory index target must be a directory: {uri}"
                        )
                    await viking_fs._ensure_access(uri, ctx, action=AclAction.WRITE)
                    summaries = await read_summaries()
                    created_abstract = 0 not in summaries if require_abstract else not summaries
                    if created_abstract:
                        summaries[0] = render_abstract_overview(
                            ContextLevel.ABSTRACT,
                            uri,
                            fallback_abstract,
                            {
                                "generated_by": {
                                    "component": "FSService",
                                    "trigger": "ensure_directory_index",
                                }
                            },
                        )
                        await viking_fs.write_file(
                            f"{uri}/.abstract.md", summaries[0], ctx=ctx, lease_ref=lease
                        )
                    records = await self._directory_index_records(uri, ctx)
                    indexed = {record["level"] for record in records}
                    required = {0} if require_abstract else set(summaries)
                    missing = required - indexed
                    if created_abstract:
                        missing.add(0)
                        indexed.discard(0)
                    if missing:
                        enqueued = await vectorize_directory_meta(
                            uri=uri,
                            abstract=summaries.get(0, ""),
                            overview=summaries.get(1, ""),
                            context_type=context_type_for_uri(uri),
                            ctx=content_owner_context_for_uri(uri, ctx),
                            include_abstract=0 in missing,
                            include_overview=1 in missing,
                            scalar_overrides={
                                record["level"]: {"_record_id": record["id"]}
                                for record in records
                                if record["level"] in missing
                            },
                        )
                        if enqueued != missing:
                            raise OpenVikingError(
                                f"Failed to enqueue directory index: {uri}", code="PROCESSING_ERROR"
                            )
                    if missing and wait:
                        queue_status = await self._wait_for_refresh()
                        if (queue_status.get("Embedding") or {}).get("error_count", 0):
                            work_errors = collect_queue_work_errors({"queue_status": queue_status})
                            raise OpenVikingError(
                                f"Directory index processing failed: {uri}",
                                code=resolve_queue_status_error_code(queue_status),
                                details={"errors": work_errors} if work_errors else None,
                            )
                        indexed = await self._wait_for_directory_index(uri, ctx, required)
                    result = {
                        "uri": uri,
                        "created_abstract": created_abstract,
                        "indexed_levels": sorted(required & indexed),
                        "vector_status": "queued" if missing and not wait else "complete",
                    }
                    if missing and not wait:
                        queue_manager = get_queue_manager()
                        handoff = await guard.to_handoff()
                        msg = ContentWriteMsg(
                            task_id=context.task_id,
                            operation="ensure_directory_index",
                            resource_id=uri,
                            result=result,
                            refresh={
                                "kind": "none",
                                "uri": parent_uri,
                                "indexed_levels": sorted(summaries),
                            },
                            account_id=ctx.account_id,
                            user_id=ctx.user.user_id,
                            role=str(ctx.role),
                            group_ids=list(ctx.group_ids),
                            actor_peer_id=ctx.actor_peer_id,
                            bypass_acl=ctx.bypass_acl,
                            lock_handoff=handoff,
                        )
                        await guard.handoff_and_dispatch(
                            handoff,
                            lambda: queue_manager.enqueue(
                                queue_manager.CONTENT_WRITE, msg.to_dict()
                            ),
                        )
                    return result
                finally:
                    try:
                        work_ids = get_enqueued_work_ids("Embedding")
                        if guard.lease is not None and work_ids:
                            await run_to_completion(
                                lambda: get_task_tracker().wait_for_work(context.task_id, work_ids)
                            )
                    finally:
                        await guard.close()

        result, _ = await run_tracked_operation(
            "ensure_directory_index",
            account_id=ctx.account_id,
            user_id=ctx.user.user_id,
            operation=execute,
            resource_id=uri,
            meta={"internal": True} if require_abstract else None,
            wait=wait,
        )
        return result

    async def _validate_compile_target_nesting(self, uri: str, ctx: RequestContext) -> None:
        """Reject tagged ancestors or descendants of canonical ``uri`` visible to ``ctx``.

        The target itself is reusable. This read-only check propagates index errors.
        """
        namespace = classify_uri(uri)
        boundary = (namespace.content_index or 0) + 1
        parts = list(namespace.parts[:-1])
        while len(parts) >= boundary:
            parent = "viking://" + "/".join(parts)
            if await self._directory_has_compile_tag(parent, ctx):
                raise InvalidArgumentError(
                    "Parent directory is already a Compile target. Choose another directory."
                )
            parts.pop()
        store = self._ensure_initialized()._get_vector_store()
        if store is None:
            raise NotInitializedError("Vector store")
        records, _ = await store.scroll(
            filter=And(
                [
                    PathScope("uri", uri, depth=-1),
                    RawDSL({"op": "must_not", "field": "uri", "conds": [uri], "para": "-d=0"}),
                    In("level", [0, 1]),
                    Eq("search_tags", "compile_target=true"),
                ]
            ),
            limit=1,
            output_fields=["uri"],
            ctx=ctx,
        )
        if records:
            raise InvalidArgumentError(
                "Child directory is already a Compile target. Choose another directory."
            )

    def _compile_target_lock_scope(
        self, uri: str, ctx: RequestContext
    ) -> tuple[list[dict[str, str]], str]:
        """Derive the exclusive virtual scope and shared owner for one canonical target."""
        account_root = f"/local/{ctx.account_id}/"
        target = (
            self._ensure_initialized()
            ._uri_to_path(validate_safe_viking_uri_path(uri), ctx=ctx)
            .removeprefix(account_root)
        )
        # Account-root initialization must not overlap the virtual admission lease.
        path = f"/local/_system/compile_locks/{ctx.account_id}/{target}"
        owner = _COMPILE_TARGET_LOCK_OWNER_PREFIX + hashlib.sha256(path.encode()).hexdigest()
        return [{"path": path, "kind": "tree"}], owner

    async def ensure_compile_target(self, uri: str, ctx: RequestContext) -> Dict[str, Any]:
        """Validate/materialize the target and durably enqueue independent tagging.

        A Compile-only tree lease excludes nested targets until tags are visible.
        The canonical target determines the owner, allowing independent holders
        for the same target. Lock contention waits at most one second; indexing
        belongs to the worker. The admission lease covers no actual output files.
        """
        viking_fs = self._ensure_initialized()
        uri = validate_safe_viking_uri_path(uri)
        self._reject_storage_internal_target(uri)
        await viking_fs._ensure_access(uri, ctx, action=AclAction.WRITE)
        requests, owner = self._compile_target_lock_scope(uri, ctx)
        guard = PathLockGuard(viking_fs._async_agfs)
        try:
            try:
                # Only this trusted target-derived owner may share this exact virtual scope.
                await guard.acquire(
                    lambda: viking_fs._async_agfs.pathlock_reacquire_batch(
                        requests, owner, timeout_secs=1.0
                    )
                )
            except LockAcquisitionError as exc:
                # Identical targets share an owner; distinct Compile owners conflict only across a subtree.
                if (
                    exc.conflicting_owner
                    and exc.conflicting_owner.startswith(_COMPILE_TARGET_LOCK_OWNER_PREFIX)
                    and exc.conflicting_owner != owner
                ):
                    logger.info("Compile target rejected: parent/child directory lock conflict")
                raise ResourceBusyError(
                    "Compile target is busy or its parent/child is already a Compile target. "
                    "Choose another directory or retry later.",
                    uri=uri,
                    conflict_type="compile_target_busy",
                ) from exc
            await self._validate_compile_target_nesting(uri, ctx)
            try:
                stat = await viking_fs.stat(uri, ctx=ctx, skip_count=True)
            except Exception as exc:
                if not is_not_found_error(exc):
                    raise
                async with self._hold_watch_scope(
                    [self._tree_lock_request(uri, ctx)], [uri], ctx
                ) as lease:
                    try:
                        stat = await viking_fs.stat(uri, ctx=ctx, skip_count=True)
                    except Exception as exc:
                        if not is_not_found_error(exc):
                            raise
                        await viking_fs.mkdir(uri, ctx=ctx, lease_ref=lease)
                        stat = {"isDir": True}
            if not stat.get("isDir"):
                raise InvalidArgumentError(f"Compile target must be a directory: {uri}")
            return await self._enqueue_compile_target_tag(uri, ctx, guard)
        finally:
            await guard.close()

    async def _enqueue_compile_target_tag(
        self, uri: str, ctx: RequestContext, guard: PathLockGuard
    ) -> Dict[str, Any]:
        """Persist a separate internal Task/Work; failed admission fails the request."""
        handoff = await guard.to_handoff()

        async def enqueue() -> Dict[str, Any]:
            manager = get_queue_manager()
            await manager.enqueue(
                manager.COMPILE_TARGET_TAG,
                {
                    "uri": uri,
                    "account_id": ctx.account_id,
                    "user_id": ctx.user.user_id,
                    "role": str(ctx.role),
                    "group_ids": list(ctx.group_ids),
                    "actor_peer_id": ctx.actor_peer_id,
                    "bypass_acl": ctx.bypass_acl,
                    "target_lock": handoff,
                },
            )
            return {"directory_count": 1}

        async def dispatch() -> Dict[str, Any]:
            with detach_task_context():
                result, _ = await run_tracked_operation(
                    "compile_target_tag",
                    account_id=ctx.account_id,
                    user_id=ctx.user.user_id,
                    operation=enqueue,
                    resource_id=uri,
                    meta={"internal": True},
                    wait=False,
                )
            return result

        return await guard.handoff_and_dispatch(handoff, dispatch)

    async def finalize_compile_directories(
        self, uri: str, ctx: RequestContext, *, progress: Dict[str, Any]
    ) -> bool:
        """Attempt tagging once; return True when visible or the target is gone.

        QueueFS persists the last embedding enqueue time (Unix seconds) in progress.
        Missing summaries use a short lease; embedding and index checks retain no lease.
        Storage/permission errors propagate for retry, without touching Compile state.
        """
        viking_fs = self._ensure_initialized()
        uri = validate_safe_viking_uri_path(uri)
        self._reject_storage_internal_target(uri)
        try:
            stat = await viking_fs.stat(uri, ctx=ctx, skip_count=True)
        except Exception as exc:
            if is_not_found_error(exc):
                return True
            raise
        if not stat.get("isDir"):
            return True
        await viking_fs._ensure_access(uri, ctx, action=AclAction.WRITE)
        agfs = viking_fs._async_agfs
        lease = await agfs.pathlock_acquire_tree(
            viking_fs._uri_to_path(uri, ctx=ctx), timeout_secs=1
        )
        summaries = {}
        try:
            try:
                stat = await viking_fs.stat(uri, ctx=ctx, skip_count=True)
            except Exception as exc:
                if is_not_found_error(exc):
                    return True
                raise
            if not stat.get("isDir"):
                return True
            for level, name in enumerate((".abstract.md", ".overview.md")):
                try:
                    raw_result = await viking_fs.read_file(f"{uri}/{name}", ctx=ctx)
                    raw = raw_result.content
                except Exception as exc:
                    if not is_not_found_error(exc):
                        raise
                    if level == 1:
                        continue
                    raw = render_abstract_overview(
                        ContextLevel.ABSTRACT, uri, "This is the compile generated folder"
                    )
                    await viking_fs.write_file(f"{uri}/{name}", raw, ctx=ctx, lease_ref=lease)
                if not body_for_preview(raw).strip():
                    raise InvalidArgumentError(f"Directory summary is empty: {uri}/{name}")
                summaries[level] = raw
        finally:
            await run_to_completion(lambda: agfs.pathlock_release(lease))

        records = await self._directory_index_records(uri, ctx)
        store = viking_fs._get_vector_store()
        ids = {vector_record_id(ctx.account_id, uri, level) for level in summaries}
        ids.update(record["id"] for record in records)
        existing = await store.get_strict(list(ids), ctx=ctx)
        indexed = {record["level"] for record in existing}
        expected = set(summaries) | indexed
        missing = set(summaries) - indexed
        if missing and time.time() - progress.get("last_index_enqueue", 0) >= 300:
            # Failed embeddings must not fail this retryable Task or its Compile caller.
            with detach_task_context():
                queued = await vectorize_directory_meta(
                    uri=uri,
                    abstract=summaries[0],
                    overview=summaries.get(1, ""),
                    context_type=context_type_for_uri(uri),
                    ctx=content_owner_context_for_uri(uri, ctx),
                    include_abstract=0 in missing,
                    include_overview=1 in missing,
                    field_patches={
                        level: FieldPatch(
                            {"search_tags": ["compile_target=true"]}, {"search_tags": "append"}
                        )
                        for level in missing
                    },
                )
            if queued != missing:
                raise OpenVikingError(
                    "Failed to enqueue Compile target index", code="PROCESSING_ERROR"
                )
            progress["last_index_enqueue"] = time.time()
        if any(
            "compile_target=true" not in (record.get("search_tags") or []) for record in records
        ):
            await self.set_tags(
                uri, ["compile_target=true"], mode="append", recursive=False, ctx=ctx
            )
            return False
        tagged = {record["level"] for record in records}
        return not missing and expected <= tagged

    async def get_acl(self, uri: str, ctx: RequestContext) -> Dict[str, Any]:
        return await self._ensure_initialized().get_acl(uri, ctx=ctx)

    async def set_acl(
        self,
        uri: str,
        entries: Optional[List[Dict[str, str]]],
        ctx: RequestContext,
        acl_mode: Optional[AclMode] = None,
    ) -> Dict[str, Any]:
        return await self._ensure_initialized().set_acl(uri, entries, ctx=ctx, acl_mode=acl_mode)

    async def grant_acl(
        self, uri: str, principal: str, level: str, ctx: RequestContext
    ) -> Dict[str, Any]:
        return await self._ensure_initialized().grant_acl(uri, principal, level, ctx=ctx)

    async def revoke_acl(self, uri: str, principal: str, ctx: RequestContext) -> Dict[str, Any]:
        return await self._ensure_initialized().revoke_acl(uri, principal, ctx=ctx)

    async def delete_acl(self, uri: str, ctx: RequestContext) -> Dict[str, Any]:
        return await self._ensure_initialized().delete_acl(uri, ctx=ctx)

    async def commit(
        self,
        *,
        message: str,
        ctx: RequestContext,
        paths: Optional[List[str]] = None,
        branch: str = "main",
        author_name: Optional[str] = None,
        author_email: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Forward to VikingFS.commit. See viking_fs.commit for semantics."""
        viking_fs = self._ensure_initialized()
        return await viking_fs.commit(
            message=message,
            paths=paths,
            branch=branch,
            author_name=author_name,
            author_email=author_email,
            ctx=ctx,
        )

    async def delete_snapshots(
        self, *, commit_ids: List[str], ctx: RequestContext, dry_run: bool = False
    ) -> Dict[str, Any]:
        return await self._ensure_initialized().delete_snapshots(
            commit_ids=commit_ids, dry_run=dry_run, ctx=ctx
        )

    async def restore(
        self,
        *,
        project_dir: Optional[str],
        source_commit: str,
        ctx: RequestContext,
        branch: str = "main",
        dry_run: bool = False,
        message: Optional[str] = None,
        author_name: Optional[str] = None,
        author_email: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Forward to VikingFS.restore. See viking_fs.restore for semantics."""
        viking_fs = self._ensure_initialized()
        return await viking_fs.restore(
            project_dir=project_dir,
            source_commit=source_commit,
            branch=branch,
            dry_run=dry_run,
            message=message,
            author_name=author_name,
            author_email=author_email,
            ctx=ctx,
        )

    async def file_versions(
        self, uri: str, ctx: RequestContext, *, limit: int, before: Optional[str] = None
    ) -> Dict[str, Any]:
        """Page native commits changing a file, excluding an optional snapshot cursor."""
        viking_fs = self._ensure_initialized()
        await viking_fs._ensure_access(uri, ctx, action=AclAction.READ)
        history = await viking_fs.log(
            branch=before or "main", paths=[uri], limit=limit + 1 + bool(before), ctx=ctx
        )
        if before:
            if not history or history[0]["oid"] != before:
                raise InvalidArgumentError(
                    "before_snapshot must identify a commit changing this file"
                )
            history = history[1:]
        page = history[:limit]
        return {
            "uri": uri,
            "versions": page,
            "next_before_snapshot": page[-1]["oid"] if len(history) > limit else None,
        }

    async def restore_file_version(
        self,
        uri: str,
        restore_commit_id: str,
        current_commit_id: Optional[str],
        ctx: RequestContext,
        *,
        dry_run: bool = False,
    ) -> Dict[str, Any]:
        """Restore and snapshot content; a supplied commit also rejects uncommitted edits."""
        viking_fs = self._ensure_initialized()
        await viking_fs._ensure_access(uri, ctx, action=AclAction.WRITE)

        async def check_current_commit():
            if current_commit_id is None:
                return
            history = await viking_fs.log(paths=[uri], limit=1, ctx=ctx)
            current = history[0]["oid"] if history else None
            if current != current_commit_id:
                raise ConflictError(
                    f"Current file commit is {current}, not {current_commit_id}",
                    resource="VERSION_CONFLICT",
                )
            if await viking_fs.read_file_bytes(uri, ctx=ctx) != await viking_fs.show(
                current_commit_id, path=uri, ctx=ctx
            ):
                raise ConflictError("File has uncommitted changes", resource="VERSION_CONFLICT")

        await check_current_commit()
        try:
            content = await viking_fs.show(restore_commit_id, path=uri, ctx=ctx)
        except Exception as exc:
            if is_not_found_error(exc):
                raise NotFoundError(f"{restore_commit_id}:{uri}", "snapshot file") from exc
            raise
        try:
            content = content.decode("utf-8")
        except UnicodeDecodeError:
            pass
        conflict_tags = None
        if (
            isinstance(content, str)
            and namespace_policy_for_uri(uri).supports_tags
            and uri.lower().endswith(".md")
            and not is_abstract_overview_uri(uri)
        ):
            conflict_tags = conflict_tags_from_content(content)
        if dry_run:
            return {"uri": uri, "snapshot_id": current_commit_id, "result": "dry_run"}
        result = {}

        async def commit_restore(uris, *, lease_ref, write):
            await check_current_commit()
            written = await write()
            snapshot = await viking_fs.commit(
                message=f"restore {uri} to {restore_commit_id}",
                paths=uris,
                ctx=ctx,
                lease_ref=lease_ref,
            )
            result.update(uri=uri, snapshot_id=snapshot["commit_oid"], result=snapshot["result"])
            return written

        if isinstance(content, str) and classify_uri(uri).is_memory:
            from openviking.session.memory.utils.memory_fields import strip_memory_fields_trailer

            content = strip_memory_fields_trailer(content)
        await self.write(
            uri,
            content,
            ctx,
            mode="replace",
            commit_content=commit_restore,
            use_snapshot=True,
            tags=conflict_tags,
            tag_mode="append",
        )
        return result

    async def show(
        self,
        target_ref: str,
        ctx: RequestContext,
        *,
        path: Optional[str] = None,
    ) -> Any:
        """Forward to VikingFS.show. Returns dict (metadata) or bytes (blob)."""
        viking_fs = self._ensure_initialized()
        return await viking_fs.show(target_ref, path=path, ctx=ctx)

    async def show_blob_raw(
        self,
        target_ref: str,
        ctx: RequestContext,
        *,
        path: str,
    ) -> Dict[str, Any]:
        """Return an authorized blob with its resolved commit ID and committer Unix seconds."""
        viking_fs = self._ensure_initialized()
        return await viking_fs.show_blob_raw(target_ref, path=path, ctx=ctx)

    async def diff(
        self,
        *,
        path: str,
        from_ref: Optional[str],
        to_ref: str,
        raw: bool = True,
        ctx: RequestContext,
    ) -> Dict[str, Any]:
        """Return a unified text diff for one path between two snapshots."""
        viking_fs = self._ensure_initialized()
        return await viking_fs.diff(
            path=path,
            from_ref=from_ref,
            to_ref=to_ref,
            raw=raw,
            ctx=ctx,
        )

    async def diff_paths(
        self,
        paths: List[str],
        *,
        from_ref: Optional[str],
        to_ref: str,
        ctx: RequestContext,
        offset: int = 0,
        limit: int = 100,
    ) -> Dict[str, Any]:
        """
        Page changed source URIs between snapshots; a null base means an empty tree.
        """
        viking_fs = self._ensure_initialized()
        if not paths or not to_ref.strip() or (from_ref is not None and not from_ref.strip()):
            raise InvalidArgumentError("paths and non-empty snapshot refs are required")
        if offset < 0 or not 1 <= limit <= 1000:
            raise InvalidArgumentError("offset must be non-negative and limit must be 1..1000")
        changes = await viking_fs.diff_paths(
            dirs=list(dict.fromkeys(paths)), base=from_ref, head=to_ref, ctx=ctx
        )
        changes_by_uri = {change["uri"]: change for change in changes}
        uris = sorted(changes_by_uri)
        read_uris = viking_fs._snapshot_read_check_uris(uris, ctx)
        access = await viking_fs._can_access_many(read_uris, ctx, action=AclAction.READ)
        if any(not access.get(uri, False) for uri in read_uris):
            raise PermissionDeniedError("Snapshot changes include inaccessible paths")
        page = [changes_by_uri[uri] for uri in uris[offset : offset + limit]]
        next_offset = offset + len(page)
        has_more = next_offset < len(uris)
        return {
            "changes": page,
            "offset": offset,
            "limit": limit,
            "total": len(uris),
            "has_more": has_more,
            "next_offset": next_offset if has_more else None,
        }

    async def log(
        self,
        ctx: RequestContext,
        *,
        branch: str = "main",
        limit: int = 20,
        offset: int = 0,
        paths: Optional[List[str]] = None,
    ) -> List[Dict[str, Any]]:
        """Forward to VikingFS.log. Walks parents[0] up to limit commits, skipping offset."""
        viking_fs = self._ensure_initialized()
        return await viking_fs.log(branch=branch, limit=limit, offset=offset, paths=paths, ctx=ctx)

    async def get_gitignore(self, *, ctx: RequestContext) -> str:
        """Forward to VikingFS.get_gitignore. Returns the account .ovgitignore
        content, or an empty string if absent."""
        viking_fs = self._ensure_initialized()
        return await viking_fs.get_gitignore(ctx=ctx)

    async def set_gitignore(self, *, content: str, ctx: RequestContext) -> None:
        """Forward to VikingFS.set_gitignore. Writes the account .ovgitignore
        control file (validates the size limit)."""
        viking_fs = self._ensure_initialized()
        await viking_fs.set_gitignore(content, ctx=ctx)

    async def delete_gitignore(self, *, ctx: RequestContext) -> None:
        """Forward to VikingFS.delete_gitignore. Removes the account
        .ovgitignore; missing is success."""
        viking_fs = self._ensure_initialized()
        await viking_fs.delete_gitignore(ctx=ctx)
