# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""OVPack export/import and backup/restore operations (single-file and multi-part)."""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
import time
import uuid
import zipfile
from contextlib import AsyncExitStack, asynccontextmanager, contextmanager, nullcontext
from dataclasses import asdict, replace
from pathlib import Path
from typing import Any, AsyncContextManager, AsyncIterator, Awaitable, Callable, Optional

from openviking.core.namespace import (
    content_owner_context_for_uri,
    context_type_for_uri,
    is_session_uri,
    owner_fields_for_uri,
    relative_uri_path,
)
from openviking.observability.log_safety import safe_path_for_log, safe_uri_for_log
from openviking.resource.watch_storage import is_watch_task_control_uri
from openviking.server.identity import RequestContext
from openviking.service.task_tracker_concurrency import run_to_completion
from openviking.storage.acl import is_acl_uri
from openviking.storage.index_consistency import check_index_consistency, is_index_source_uri
from openviking.storage.live_context_mount_store import (
    LiveContextMountRecord,
    LiveContextMountStore,
)
from openviking.storage.ovpack.accounts import AccountRestore
from openviking.storage.ovpack.acl import BackupAclSnapshot, normalize_acl_mode, prepare_acl_restore
from openviking.storage.ovpack.domains import (
    ACCOUNT_PATH,
    account_snapshot_file,
    normalize_backup_type,
    read_archive_account,
    restore_type,
)
from openviking.storage.ovpack.format import (
    OVPACK_BACKUP_NAME,
    OVPACK_BACKUP_TYPE,
    OVPACK_BUNDLE_KIND,
    OVPACK_DEFAULT_MAX_SINGLE_FILE_BYTES,
    OVPACK_DEFAULT_PART_SIZE_BYTES,
    OVPACK_DENSE_PATH,
    OVPACK_FILES_DIR,
    OVPACK_FORMAT_VERSION,
    OVPACK_INDEX_RECORDS_PATH,
    OVPACK_INTERNAL_DIR,
    OVPACK_IO_CHUNK_SIZE,
    OVPACK_KIND,
    OVPACK_MANIFEST_FILENAME,
    OVPACK_MANIFEST_ZIP_LEAF,
    OVPACK_PART_KIND,
    OVPACK_TREE_LEVEL_LIMIT,
    ensure_dir_exists,
    ensure_ovpack_extension,
    get_ovpack_zip_path,
    internal_zip_path,
    join_uri,
    leaf_name,
    manifest_content_sha256,
    normalize_max_part_size,
    normalize_on_conflict,
    normalize_vector_mode,
    part_filename,
    sha256_file,
    sha256_hex,
    strip_uri_trailing_slash,
)
from openviking.storage.ovpack.index import (
    StreamingIndexWriter,
    build_base_manifest,
    index_records_for_uri,
    read_text_if_exists,
    uses_local_index,
)
from openviking.storage.ovpack.live_context import validate_mount_record
from openviking.storage.ovpack.manifest import (
    manifest_dense_info,
    manifest_entries_by_path,
    manifest_entry_target_uri,
    parse_bundle_manifest,
    read_manifest,
    validate_manifest_root_matches_zip,
    validate_part_manifest_against_bundle,
)
from openviking.storage.ovpack.overwrite import overwrite_changes
from openviking.storage.ovpack.policy import (
    OVPACK_SCOPES,
    backup_scopes_from_bundle_manifest,
    backup_scopes_from_manifest,
    is_backup_package,
    is_excluded_rel_path,
    resolve_import_root_uri,
    validate_export_source_uri,
    validate_import_scope_compatibility,
    validate_import_target_uri,
    validate_ovpack_user_rel_path,
    validate_public_scope,
)
from openviking.storage.ovpack.validation import (
    base_name_from_entries,
    iter_index_records,
    validate_manifest_content,
    validated_import_members,
)
from openviking.storage.ovpack.vectors import (
    attach_dense_embedding_metadata,
    choose_vector_restore_action,
    ensure_dense_snapshot_supported,
    restore_vector_snapshot_from_zip,
)
from openviking.utils.embedding_utils import vectorize_directory_meta, vectorize_file
from openviking_cli.exceptions import (
    ConflictError,
    FailedPreconditionError,
    InvalidArgumentError,
    NotFoundError,
    NotInitializedError,
)
from openviking_cli.utils.logger import get_logger
from openviking_cli.utils.uri import VikingURI

logger = get_logger(__name__)

OPTIONAL_ABSTRACT_OVERVIEW_FILES = frozenset({".abstract.md", ".overview.md"})
_VECTORIZE_CONCURRENCY = 32


async def _entry_index_records(
    viking_fs,
    vector_store,
    root_uri: str,
    entry: dict[str, Any],
    ctx: RequestContext,
    *,
    include_vectors: bool,
    acl_snapshot: BackupAclSnapshot | None,
) -> list[dict[str, Any]]:
    uri = entry.get("uri") or join_uri(root_uri, entry["rel_path"])
    if is_session_uri(uri):
        return []

    async def capture(records: list[dict[str, Any]]) -> None:
        entry["uri"] = uri
        await acl_snapshot.capture(entry, records)

    return await index_records_for_uri(
        viking_fs,
        vector_store,
        uri,
        is_dir=bool(entry.get("isDir")),
        ctx=ctx,
        include_vectors=include_vectors,
        on_records=(
            capture
            if acl_snapshot is not None and acl_snapshot.enabled and is_acl_uri(uri)
            else None
        ),
    )


def _raise_single_file_limit_exceeded(observed_bytes: int, max_single_file_bytes: int) -> None:
    raise InvalidArgumentError(
        f"OVPack export size exceeds single-file limit ({max_single_file_bytes} bytes). "
        "Pass max_part_size to export as a multi-part OVPack bundle.",
        details={
            "reason": "single_file_size_limit_exceeded",
            "observed_bytes": observed_bytes,
            "max_single_file_bytes": max_single_file_bytes,
        },
    )


def _index_records_map_from_zip(
    zf: zipfile.ZipFile,
    base_name: str,
    manifest_entries: dict[str, dict[str, Any]],
) -> dict[str, dict[int, dict[str, Any]]]:
    """Stream index records from ZIP into a compact rel_path -> level -> {text, scalars} map."""
    by_path: dict[str, dict[int, dict[str, Any]]] = {}
    for record in iter_index_records(zf, base_name, manifest_entries):
        rel_path = record.get("path")
        if not isinstance(rel_path, str):
            continue
        try:
            level = int(record.get("level", 2))
        except (TypeError, ValueError):
            continue
        compact: dict[str, Any] = {}
        text = record.get("text")
        if isinstance(text, str) and text:
            compact["text"] = text
        scalars = record.get("scalars")
        if isinstance(scalars, dict) and scalars:
            compact["scalars"] = dict(scalars)
        if compact:
            by_path.setdefault(rel_path, {})[level] = compact
    return by_path


def _index_records_by_level(
    index_records: list[dict[str, Any]] | dict[str, dict[int, dict[str, Any]]],
    rel_path: str,
) -> dict[int, dict[str, Any]]:
    if isinstance(index_records, dict):
        return index_records.get(rel_path, {})
    by_level: dict[int, dict[str, Any]] = {}
    for record in index_records:
        if not isinstance(record, dict) or record.get("path") != rel_path:
            continue
        try:
            level = int(record.get("level", 2))
        except (TypeError, ValueError):
            continue
        by_level[level] = record
    return by_level


def _index_scalar_overrides(
    index_records: list[dict[str, Any]] | dict[str, dict[int, dict[str, Any]]],
    rel_path: str,
) -> dict[int, dict[str, Any]]:
    overrides: dict[int, dict[str, Any]] = {}
    for level, record in _index_records_by_level(index_records, rel_path).items():
        scalars = record.get("scalars")
        if isinstance(scalars, dict):
            overrides[level] = dict(scalars)
    return overrides


async def _root_exists(viking_fs, root_uri: str, ctx: RequestContext) -> bool:
    try:
        await viking_fs.stat_raw(root_uri, ctx=ctx)
        return True
    except (NotFoundError, FileNotFoundError):
        return False


async def _ensure_parent_exists(viking_fs, parent: str, ctx: RequestContext) -> None:
    try:
        await viking_fs.stat_raw(parent, ctx=ctx)
    except Exception:
        await viking_fs.mkdir(parent, ctx=ctx)


async def _remove_existing_root(
    viking_fs, root_uri: str, ctx: RequestContext, lease_ref: dict[str, Any] | None = None
) -> None:
    if not hasattr(viking_fs, "rm"):
        logger.info(
            "Cannot remove existing resource without rm(): %s", safe_uri_for_log(str(root_uri))
        )
        return
    try:
        await viking_fs.rm(
            root_uri, recursive=True, ctx=ctx, **({"lease_ref": lease_ref} if lease_ref else {})
        )
    except (NotFoundError, FileNotFoundError):
        return


def _is_optional_abstract_overview(entry: dict[str, Any]) -> bool:
    if entry.get("isDir"):
        return False
    rel_path = str(entry.get("rel_path") or "")
    return leaf_name(rel_path) in OPTIONAL_ABSTRACT_OVERVIEW_FILES


async def _iter_tree_entries(
    viking_fs,
    root_uri: str,
    ctx: RequestContext,
    *,
    prefix_rel: str = "",
    exclude_watch_control: bool = False,
) -> AsyncIterator[dict[str, Any]]:
    """Iteratively traverse a VikingFS subtree in 3-level sorted tree batches."""
    stack: list[tuple[str, str]] = [(root_uri, prefix_rel)]
    while stack:
        current_uri, current_prefix = stack.pop()
        batch = await viking_fs.tree(
            current_uri,
            show_all_hidden=True,
            node_limit=None,
            level_limit=OVPACK_TREE_LEVEL_LIMIT,
            sort_by="name",
            ctx=ctx,
        )
        if not batch:
            continue

        parent_rels: set[str] = set()
        for raw in batch:
            rel = str(raw.get("rel_path") or "")
            if "/" in rel:
                parent_rels.add(rel.rsplit("/", 1)[0])

        frontier: list[tuple[str, str]] = []
        for raw in batch:
            local_rel = str(raw.get("rel_path") or "")
            if not local_rel:
                continue
            validate_ovpack_user_rel_path(local_rel, operation="export")
            if is_excluded_rel_path(local_rel):
                continue

            full_rel = f"{current_prefix}/{local_rel}" if current_prefix else local_rel
            entry_uri = raw.get("uri") or join_uri(current_uri, local_rel)
            if exclude_watch_control and is_watch_task_control_uri(entry_uri):
                continue

            entry = dict(raw)
            entry["rel_path"] = full_rel
            entry["uri"] = entry_uri

            if _is_optional_abstract_overview(entry):
                try:
                    exists = await viking_fs.exists(entry_uri, ctx=ctx)
                except Exception:
                    exists = False
                if not exists:
                    logger.info(
                        "Skipping missing abstract overview: %s",
                        safe_uri_for_log(str(entry_uri)),
                    )
                    continue

            yield entry

            if entry.get("isDir"):
                local_depth = local_rel.count("/") + 1
                if local_depth >= OVPACK_TREE_LEVEL_LIMIT and local_rel not in parent_rels:
                    frontier.append((entry_uri, full_rel))

        for item in reversed(frontier):
            stack.append(item)


async def _iter_backup_entries(
    viking_fs,
    ctx: RequestContext,
) -> AsyncIterator[dict[str, Any]]:
    for scope in OVPACK_SCOPES:
        scope_uri = f"viking://{scope}"
        yield {
            "rel_path": scope,
            "uri": scope_uri,
            "isDir": True,
            "size": 0,
        }
        try:
            async for entry in _iter_tree_entries(
                viking_fs,
                scope_uri,
                ctx,
                prefix_rel=scope,
                exclude_watch_control=True,
            ):
                yield entry
        except (NotFoundError, FileNotFoundError):
            continue


async def _collect_bounded_entries(
    entry_stream: AsyncIterator[dict[str, Any]],
    max_single_file_bytes: Optional[int],
) -> list[dict[str, Any]]:
    entries: list[dict[str, Any]] = []
    observed_bytes = 0
    async for entry in entry_stream:
        if not entry.get("isDir"):
            size = entry.get("size")
            if isinstance(size, int) and not isinstance(size, bool) and size > 0:
                observed_bytes += size
                if max_single_file_bytes is not None and observed_bytes > max_single_file_bytes:
                    _raise_single_file_limit_exceeded(observed_bytes, max_single_file_bytes)
        entries.append(entry)
    return entries


def _write_zip_member(zf: zipfile.ZipFile, zip_path: str, data: bytes) -> None:
    """Write a member into a ZIP archive in bounded chunks to avoid full-file zlib output buffers."""
    zinfo = zipfile.ZipInfo(zip_path, date_time=time.localtime(time.time())[:6])
    zinfo.compress_type = zf.compression
    zinfo.external_attr = 0o600 << 16
    mv = memoryview(data)
    try:
        with zf.open(zinfo, "w", force_zip64=True) as dst:
            for offset in range(0, len(mv), OVPACK_IO_CHUNK_SIZE):
                dst.write(mv[offset : offset + OVPACK_IO_CHUNK_SIZE])
    finally:
        mv.release()


def _read_zip_member(zf: zipfile.ZipFile, zip_path: str) -> bytes:
    """Read a ZIP member into a pre-sized buffer in bounded chunks to avoid ZipExtFile.read() multi-copy spikes."""
    info = zf.getinfo(zip_path)
    if info.file_size <= 0:
        return zf.read(info)
    buf = bytearray(info.file_size)
    mv = memoryview(buf)
    pos = 0
    try:
        with zf.open(info, "r") as src:
            while pos < info.file_size:
                n = src.readinto(mv[pos : pos + OVPACK_IO_CHUNK_SIZE])
                if not n:
                    break
                pos += n
    finally:
        mv.release()
    result = bytes(buf) if pos == info.file_size else bytes(buf[:pos])
    del buf
    return result


class _PartArchiveBuilder:
    """Streaming ZIP builder shared by single-file OVPack and multi-part OVPack parts."""

    def __init__(
        self,
        archive_path: str | Path,
        work_dir: str | Path,
        base_name: str,
        root_uri: str,
        *,
        kind: str = OVPACK_KIND,
        package_type: str | None = None,
        scopes: list[str] | None = None,
        part_meta: dict[str, Any] | None = None,
        mount_records: dict[str, LiveContextMountRecord] | None = None,
    ) -> None:
        self.archive_path = str(archive_path)
        self.base_name = base_name
        self.root_uri = root_uri
        self.kind = kind
        self.mount_records = mount_records or {}
        ensure_dir_exists(self.archive_path)

        self.manifest, _ = build_base_manifest(
            root_uri,
            base_name,
            kind=kind,
            package_type=package_type,
            scopes=scopes,
            part_meta=part_meta,
        )
        self.manifest_entries: list[dict[str, Any]] = self.manifest["entries"]
        self.manifest_file_entries: dict[str, dict[str, Any]] = {}
        self.manifest_directory_entries: dict[str, dict[str, Any]] = {}
        self.seen_paths: set[str] = {""}
        self.scopes_seen: set[str] = set()
        self.file_count = 0
        self.content_bytes = 0
        self.payload_bytes = 0
        self.consistency_entries: list[dict[str, Any]] = []

        self._index_writer = StreamingIndexWriter(work_dir)
        self._zf = zipfile.ZipFile(self.archive_path, "w", zipfile.ZIP_DEFLATED, allowZip64=True)
        self._zf.writestr(base_name + "/", "")
        self._zf.writestr(f"{base_name}/{OVPACK_FILES_DIR}/", "")
        self._closed = False

    def _record_scope(self, rel_path: str) -> None:
        if self.root_uri == "viking://" and rel_path:
            scope = rel_path.split("/", 1)[0]
            if scope in OVPACK_SCOPES:
                self.scopes_seen.add(scope)

    def ensure_ancestor_dirs(self, rel_path: str) -> None:
        """Ensure parent directory entries exist in this part without emitting duplicate indexes."""
        if "/" not in rel_path:
            return
        parts = rel_path.split("/")[:-1]
        prefix = ""
        for part in parts:
            prefix = f"{prefix}/{part}" if prefix else part
            if prefix in self.seen_paths:
                continue
            entry_uri = join_uri(self.root_uri, prefix)
            entry_user_id = owner_fields_for_uri(entry_uri).get("owner_user_id")
            manifest_entry: dict[str, Any] = {
                "path": prefix,
                "kind": "directory",
                "size": 0,
            }
            if entry_user_id:
                manifest_entry["user_id"] = entry_user_id
            self.manifest_entries.append(manifest_entry)
            self.manifest_directory_entries[prefix] = manifest_entry
            self.seen_paths.add(prefix)
            self._record_scope(prefix)
            zip_path = get_ovpack_zip_path(self.base_name, prefix)
            self._zf.writestr(zip_path.rstrip("/") + "/", "")

    def append_root_index(self, records: list[dict[str, Any]]) -> None:
        root_user_id = owner_fields_for_uri(self.root_uri).get("owner_user_id")
        self.payload_bytes += self._index_writer.append(
            "",
            "directory",
            records,
            user_id=root_user_id,
        )

    def add_account(self, data: bytes) -> None:
        self.manifest["account"] = {"size": len(data), "sha256": sha256_hex(data)}
        self._zf.writestr(internal_zip_path(self.base_name, ACCOUNT_PATH), data)
        self.payload_bytes += len(data)

    def add_directory(
        self,
        entry: dict[str, Any],
        records: list[dict[str, Any]],
    ) -> None:
        rel_path = entry["rel_path"]
        self.ensure_ancestor_dirs(rel_path)
        entry_uri = entry.get("uri") or join_uri(self.root_uri, rel_path)
        entry_user_id = owner_fields_for_uri(entry_uri).get("owner_user_id")
        if rel_path not in self.seen_paths:
            manifest_entry: dict[str, Any] = {
                "path": rel_path,
                "kind": "directory",
                "size": 0,
            }
            if entry_user_id:
                manifest_entry["user_id"] = entry_user_id
            self.manifest_entries.append(manifest_entry)
            self.manifest_directory_entries[rel_path] = manifest_entry
            self.seen_paths.add(rel_path)
            self._record_scope(rel_path)
            zip_path = get_ovpack_zip_path(self.base_name, rel_path)
            self._zf.writestr(zip_path.rstrip("/") + "/", "")
        if "acl" in entry:
            self.manifest_directory_entries[rel_path]["acl"] = entry["acl"]
        self.consistency_entries.append(entry)
        if records:
            self.payload_bytes += self._index_writer.append(
                rel_path,
                "directory",
                records,
                user_id=entry_user_id,
            )

    def add_file(
        self,
        entry: dict[str, Any],
        data: bytes,
        records: list[dict[str, Any]],
    ) -> None:
        rel_path = entry["rel_path"]
        self.ensure_ancestor_dirs(rel_path)
        entry_uri = entry.get("uri") or join_uri(self.root_uri, rel_path)
        entry_user_id = owner_fields_for_uri(entry_uri).get("owner_user_id")
        size = len(data)
        manifest_entry: dict[str, Any] = {
            "path": rel_path,
            "kind": "file",
            "size": size,
            "sha256": sha256_hex(data),
        }
        if entry_user_id:
            manifest_entry["user_id"] = entry_user_id
        mount = self.mount_records.get(entry_uri)
        if mount is not None:
            validate_mount_record(asdict(mount), entry_uri)
            manifest_entry["live_context_mount"] = asdict(mount)
        if "acl" in entry:
            manifest_entry["acl"] = entry["acl"]
        self.manifest_entries.append(manifest_entry)
        self.manifest_file_entries[rel_path] = manifest_entry
        self.seen_paths.add(rel_path)
        self._record_scope(rel_path)
        self.consistency_entries.append(entry)

        zip_path = get_ovpack_zip_path(self.base_name, rel_path)
        _write_zip_member(self._zf, zip_path, data)
        self.file_count += 1
        self.content_bytes += size
        self.payload_bytes += size

        if records:
            self.payload_bytes += self._index_writer.append(
                rel_path,
                "file",
                records,
                user_id=entry_user_id,
            )

    async def finalize(
        self,
        vector_config_resolver,
        ctx: RequestContext,
        *,
        set_part_scopes: bool = False,
    ) -> dict[str, Any]:
        if set_part_scopes and self.root_uri == "viking://":
            self.manifest["scopes"] = [
                scope for scope in OVPACK_SCOPES if scope in self.scopes_seen
            ]
        self.manifest["content_sha256"] = manifest_content_sha256(self.manifest_file_entries)
        records_info, dense_info = self._index_writer.finish()
        self.manifest["index"] = {"records": records_info}

        self._zf.writestr(f"{self.base_name}/{OVPACK_INTERNAL_DIR}/", "")
        self._zf.write(
            self._index_writer.records_path,
            arcname=internal_zip_path(self.base_name, OVPACK_INDEX_RECORDS_PATH),
        )

        if dense_info is not None:
            if vector_config_resolver is None:
                raise RuntimeError("OVPack requires a vector config resolver")
            settings = await vector_config_resolver.resolve(ctx.account_id)
            dense_info = attach_dense_embedding_metadata(dense_info, settings.embedding)
            self.manifest["index"]["dense"] = dense_info
            self._zf.write(
                self._index_writer.dense_path,
                arcname=internal_zip_path(self.base_name, OVPACK_DENSE_PATH),
            )

        self._zf.writestr(
            f"{self.base_name}/{OVPACK_MANIFEST_ZIP_LEAF}",
            json.dumps(self.manifest, ensure_ascii=False, sort_keys=True, indent=2).encode("utf-8"),
        )
        self.close()
        return self.manifest

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._index_writer.close()
        self._zf.close()


async def _enqueue_direct_vectorization(
    viking_fs,
    uri: str,
    ctx: RequestContext,
    index_records: Optional[list[dict[str, Any]] | dict[str, dict[int, dict[str, Any]]]] = None,
    manifest_path_root_uri: Optional[str] = None,
    entries: Optional[list[dict[str, Any]]] = None,
    *,
    include_root: bool = True,
    indexed_directories_only: bool = False,
) -> None:
    if not is_index_source_uri(uri, is_directory=True):
        return

    index_records = index_records or {}
    manifest_path_root_uri = manifest_path_root_uri or uri
    if entries is None:
        entries = await viking_fs.tree(uri, node_limit=None, level_limit=None, ctx=ctx)
    dir_uris = {uri} if include_root else set()
    file_entries: list[tuple[str, str, str, str]] = []
    for entry in entries:
        entry_uri = entry.get("uri")
        is_directory = bool(entry.get("isDir"))
        if not entry_uri or not is_index_source_uri(entry_uri, is_directory=is_directory):
            continue
        rel_path = entry.get("rel_path") or relative_uri_path(uri, entry_uri)
        manifest_rel_path = relative_uri_path(manifest_path_root_uri, entry_uri)
        if is_directory:
            dir_uris.add(entry_uri)
            continue
        name = entry.get("name", "") or leaf_name(rel_path)
        parent = VikingURI(entry_uri).parent
        if parent:
            file_entries.append((entry_uri, parent.uri, name, manifest_rel_path))

    semaphore = asyncio.Semaphore(_VECTORIZE_CONCURRENCY)

    async def index_dir(dir_uri: str) -> None:
        async with semaphore:
            rel_path = relative_uri_path(manifest_path_root_uri, dir_uri)
            records_by_level = _index_records_by_level(index_records, rel_path)
            # A bundle may repeat parent directories without their index records.
            if indexed_directories_only and not records_by_level:
                return
            scalar_overrides = _index_scalar_overrides(index_records, rel_path)
            abstract = str(records_by_level.get(0, {}).get("text") or "")
            overview = str(records_by_level.get(1, {}).get("text") or "")

            if not abstract:
                abstract = await read_text_if_exists(viking_fs, f"{dir_uri}/.abstract.md", ctx)
            if not overview:
                overview = await read_text_if_exists(viking_fs, f"{dir_uri}/.overview.md", ctx)

            if not abstract and not overview and not scalar_overrides:
                return
            await vectorize_directory_meta(
                dir_uri,
                abstract,
                overview,
                context_type=context_type_for_uri(dir_uri),
                ctx=ctx,
                include_overview=bool(overview),
                scalar_overrides=scalar_overrides,
                viking_fs=viking_fs,
            )

    async def index_file(file_uri: str, parent_uri: str, name: str, rel_path: str) -> None:
        async with semaphore:
            overrides = _index_scalar_overrides(index_records, rel_path)
            scalar_override = overrides.get(2) or next(iter(overrides.values()), {})
            summary = str(scalar_override.get("abstract") or "")
            await vectorize_file(
                file_path=file_uri,
                summary_dict={"name": name, "summary": summary},
                parent_uri=parent_uri,
                context_type=context_type_for_uri(file_uri),
                ctx=ctx,
                scalar_override=scalar_override,
                viking_fs=viking_fs,
            )

    if dir_uris:
        await asyncio.gather(*(index_dir(dir_uri) for dir_uri in dir_uris))
    if file_entries:
        await asyncio.gather(
            *(
                index_file(file_uri, parent_uri, file_name, rel_path)
                for file_uri, parent_uri, file_name, rel_path in file_entries
            )
        )


async def _write_single_archive(
    viking_fs,
    root_uri: str,
    to: str,
    base_name: str,
    entries: list[dict[str, Any]],
    ctx: RequestContext,
    vector_store,
    vector_config_resolver,
    *,
    package_type: str | None = None,
    scopes: list[str] | None = None,
    include_vectors: bool = False,
    max_single_file_bytes: Optional[int] = OVPACK_DEFAULT_MAX_SINGLE_FILE_BYTES,
    backup_type: str | None = None,
    account_path: str | None = None,
    mount_records: dict[str, LiveContextMountRecord] | None = None,
    include_acl: bool = False,
) -> str:
    acl_snapshot = None
    if include_acl and package_type == OVPACK_BACKUP_TYPE and account_path is None:
        vector_store = getattr(viking_fs, "vector_store", None) or vector_store
        acl_snapshot = await BackupAclSnapshot.create(vector_store, ctx)
    ensure_dir_exists(to)
    with (
        tempfile.TemporaryDirectory(prefix="ovpack-idx-") as work_dir,
        tempfile.TemporaryDirectory(prefix=".ovpack-", dir=Path(to).parent) as archive_dir,
    ):
        temporary = os.path.join(archive_dir, Path(to).name)
        builder = _PartArchiveBuilder(
            temporary,
            work_dir,
            base_name,
            root_uri,
            kind=OVPACK_KIND,
            package_type=package_type,
            scopes=scopes,
            mount_records=mount_records,
        )
        try:
            if backup_type is not None:
                builder.manifest["type"] = backup_type
            account_bytes = 0
            if account_path is not None:
                account_bytes = os.path.getsize(account_path)
                if max_single_file_bytes is not None and account_bytes > max_single_file_bytes:
                    _raise_single_file_limit_exceeded(account_bytes, max_single_file_bytes)
                builder.add_account(Path(account_path).read_bytes())
            if root_uri != "viking://" and not is_session_uri(root_uri):
                root_records = await index_records_for_uri(
                    viking_fs,
                    vector_store,
                    root_uri,
                    is_dir=True,
                    ctx=ctx,
                    include_vectors=include_vectors,
                )
                builder.append_root_index(root_records)

            actual_bytes = account_bytes
            for entry in entries:
                rel_path = entry["rel_path"]
                if not rel_path:
                    continue
                is_dir = bool(entry.get("isDir"))
                entry_uri = entry.get("uri") or join_uri(root_uri, rel_path)
                records = await _entry_index_records(
                    viking_fs,
                    vector_store,
                    root_uri,
                    entry,
                    ctx,
                    include_vectors=include_vectors,
                    acl_snapshot=acl_snapshot,
                )
                if is_dir:
                    builder.add_directory(entry, records)
                else:
                    try:
                        data = await viking_fs.read_file_bytes(entry_uri, ctx=ctx)
                    except (NotFoundError, FileNotFoundError):
                        if mount_records and entry_uri in mount_records:
                            continue
                        raise
                    except Exception as exc:
                        logger.debug(
                            "Failed to export file %s: %s",
                            safe_uri_for_log(str(entry_uri)),
                            type(exc).__name__,
                        )
                        raise
                    actual_bytes += len(data)
                    if max_single_file_bytes is not None and actual_bytes > max_single_file_bytes:
                        _raise_single_file_limit_exceeded(actual_bytes, max_single_file_bytes)
                    builder.add_file(entry, data, records)
                    del data

            if acl_snapshot is not None:
                await acl_snapshot.attach(builder.manifest)
            await builder.finalize(vector_config_resolver, ctx)
            os.replace(temporary, to)
            return to
        except BaseException:
            builder.close()
            raise


async def export_ovpack(
    viking_fs,
    uri: str,
    to: str,
    ctx: RequestContext,
    vector_store=None,
    vector_config_resolver=None,
    include_vectors: bool = False,
    max_single_file_bytes: Optional[int] = OVPACK_DEFAULT_MAX_SINGLE_FILE_BYTES,
) -> str:
    """Export the specified context path as a single .ovpack file."""
    uri = strip_uri_trailing_slash(uri)
    validate_export_source_uri(uri)

    base_name = leaf_name(uri) or "export"
    if os.path.isdir(to):
        to = os.path.join(to, f"{base_name}.ovpack")
    else:
        to = ensure_ovpack_extension(to)

    entries = await _collect_bounded_entries(
        _iter_tree_entries(viking_fs, uri, ctx),
        max_single_file_bytes=max_single_file_bytes,
    )
    if include_vectors:
        await ensure_dense_snapshot_supported(vector_store, vector_config_resolver, ctx)
        report = await check_index_consistency(
            viking_fs,
            vector_store,
            uri,
            entries,
            ctx,
        )
        if not report.ok:
            raise InvalidArgumentError(
                "Cannot export incomplete OpenViking vector index snapshot",
                details=report.details(),
            )
    await _write_single_archive(
        viking_fs,
        uri,
        to,
        base_name,
        entries,
        ctx,
        vector_store,
        vector_config_resolver,
        include_vectors=include_vectors,
        max_single_file_bytes=max_single_file_bytes,
    )
    logger.debug("Exported %s to %s", safe_uri_for_log(str(uri)), type(to).__name__)
    return to


def _validate_backup_options(backup_type, account_snapshot, include_vectors, include_acl) -> None:
    normalize_backup_type(backup_type)
    if backup_type == "account":
        if account_snapshot is None:
            raise InvalidArgumentError("Account backup requires an account snapshot")
        if include_vectors:
            raise InvalidArgumentError("Account backup cannot include vectors")
        if include_acl:
            raise InvalidArgumentError("include_acl is not valid for type account")
    elif account_snapshot is not None:
        raise InvalidArgumentError("Data backup cannot contain an account snapshot")


async def _snapshot_mount_records(
    store: LiveContextMountStore | None, ctx: RequestContext
) -> dict[str, LiveContextMountRecord] | None:
    if store is None:
        return None
    async with store.lock(ctx):
        records = await store.snapshot(ctx)
    return {record.node_uri: record for record in records}


async def backup_ovpack(
    viking_fs,
    to: str,
    ctx: RequestContext,
    vector_store=None,
    vector_config_resolver=None,
    include_vectors: bool = False,
    max_single_file_bytes: Optional[int] = OVPACK_DEFAULT_MAX_SINGLE_FILE_BYTES,
    backup_type: str = "data",
    account_snapshot: dict | None = None,
    mount_store: LiveContextMountStore | None = None,
    include_acl: bool = False,
) -> str:
    """Export account content as a single restore-only backup package.

    Bindings and files are read separately; concurrent writes are not covered
    by a transaction spanning the backup.
    """
    _validate_backup_options(backup_type, account_snapshot, include_vectors, include_acl)
    if backup_type == "account" and mount_store is not None:
        raise InvalidArgumentError("include_live_context is not valid for type account")
    mount_records = await _snapshot_mount_records(mount_store, ctx)
    base_name = OVPACK_BACKUP_NAME
    if os.path.isdir(to):
        to = os.path.join(to, f"{base_name}.ovpack")
    else:
        to = ensure_ovpack_extension(to)

    entries = (
        []
        if backup_type == "account"
        else await _collect_bounded_entries(
            _iter_backup_entries(viking_fs, ctx),
            max_single_file_bytes=max_single_file_bytes,
        )
    )
    if include_vectors:
        await ensure_dense_snapshot_supported(vector_store, vector_config_resolver, ctx)
        report = await check_index_consistency(
            viking_fs,
            vector_store,
            "viking://",
            entries,
            ctx,
        )
        if not report.ok:
            raise InvalidArgumentError(
                "Cannot export incomplete OpenViking vector index snapshot",
                details=report.details(),
            )
    async with (
        account_snapshot_file(account_snapshot)
        if account_snapshot is not None
        else nullcontext() as account_path
    ):
        await _write_single_archive(
            viking_fs,
            "viking://",
            to,
            base_name,
            entries,
            ctx,
            vector_store,
            vector_config_resolver,
            package_type=OVPACK_BACKUP_TYPE,
            scopes=[] if backup_type == "account" else list(OVPACK_SCOPES),
            include_vectors=include_vectors,
            max_single_file_bytes=max_single_file_bytes,
            backup_type=backup_type,
            account_path=account_path,
            mount_records=mount_records,
            include_acl=include_acl,
        )
    logger.debug("Backed up OpenViking account content to %s", type(to).__name__)
    return to


@contextmanager
def _bundle_output_directory(output_dir: str | None):
    """Claim an empty destination and publish only a complete bundle."""
    if output_dir is None:
        yield None
        return
    created = False
    claimed = False
    completed = False
    published: list[Path] = []
    directory = Path(output_dir)
    claim = directory / ".ovpack-export.lock"
    try:
        try:
            directory.mkdir(parents=True)
            created = True
        except FileExistsError:
            if directory.is_symlink() or not directory.is_dir():
                raise ConflictError(
                    "OVPack bundle output path is not an empty directory. Choose a new directory.",
                    resource=output_dir,
                ) from None
        try:
            fd = os.open(claim, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            raise ConflictError(
                "OVPack bundle output directory is in use. Choose a new directory.",
                resource=output_dir,
            ) from None
        claimed = True
        os.close(fd)
        if any(path != claim for path in directory.iterdir()):
            raise ConflictError(
                "OVPack bundle output directory is not empty. Choose a new directory.",
                resource=output_dir,
            )
        with tempfile.TemporaryDirectory(prefix=".ovpack-", dir=directory) as staging:
            yield staging
            # Publish the manifest last so incomplete artifacts are never usable.
            paths = sorted(
                Path(staging).iterdir(), key=lambda path: path.name == OVPACK_MANIFEST_FILENAME
            )
            for path in paths:
                destination = directory / path.name
                os.replace(path, destination)
                published.append(destination)
        completed = True
    finally:
        if not completed:
            for path in published:
                path.unlink(missing_ok=True)
        if claimed:
            claim.unlink(missing_ok=True)
        if created and not completed:
            try:
                directory.rmdir()
            except OSError:
                pass


async def _write_bundle_archive(
    viking_fs,
    root_uri: str,
    base_name: str,
    entry_stream: AsyncIterator[dict[str, Any]],
    ctx: RequestContext,
    vector_store,
    vector_config_resolver,
    *,
    max_part_size: Optional[int] = None,
    package_type: str | None = None,
    scopes: list[str] | None = None,
    include_vectors: bool = False,
    on_part_ready: Callable[[dict[str, Any], str], Awaitable[None]] | None = None,
    output_dir: str | None = None,
    backup_type: str | None = None,
    account_path: str | None = None,
    mount_records: dict[str, LiveContextMountRecord] | None = None,
    include_acl: bool = False,
) -> dict[str, Any]:
    with _bundle_output_directory(output_dir) as staging:
        return await _write_bundle_parts(
            viking_fs,
            root_uri,
            base_name,
            entry_stream,
            ctx,
            vector_store,
            vector_config_resolver,
            max_part_size=max_part_size,
            package_type=package_type,
            scopes=scopes,
            include_vectors=include_vectors,
            on_part_ready=on_part_ready,
            output_dir=staging,
            backup_type=backup_type,
            account_path=account_path,
            mount_records=mount_records,
            include_acl=include_acl,
        )


async def _write_bundle_parts(
    viking_fs,
    root_uri: str,
    base_name: str,
    entry_stream: AsyncIterator[dict[str, Any]],
    ctx: RequestContext,
    vector_store,
    vector_config_resolver,
    *,
    max_part_size: Optional[int] = None,
    package_type: str | None = None,
    scopes: list[str] | None = None,
    include_vectors: bool = False,
    on_part_ready: Callable[[dict[str, Any], str], Awaitable[None]] | None = None,
    output_dir: str | None = None,
    backup_type: str | None = None,
    account_path: str | None = None,
    mount_records: dict[str, LiveContextMountRecord] | None = None,
    include_acl: bool = False,
) -> dict[str, Any]:
    acl_snapshot = None
    if include_acl and package_type == OVPACK_BACKUP_TYPE and account_path is None:
        vector_store = getattr(viking_fs, "vector_store", None) or vector_store
        acl_snapshot = await BackupAclSnapshot.create(vector_store, ctx)
    part_limit = normalize_max_part_size(max_part_size) or OVPACK_DEFAULT_PART_SIZE_BYTES
    if output_dir is None and on_part_ready is None:
        raise ValueError("Either output_dir or on_part_ready must be provided")
    if include_vectors:
        await ensure_dense_snapshot_supported(vector_store, vector_config_resolver, ctx)

    bundle_id = uuid.uuid4().hex
    parts_meta: list[dict[str, Any]] = []
    total_files = 0
    total_bytes = 0
    total_dense_count = 0
    bundle_embedding: dict[str, Any] | None = None
    part_index = 1

    def open_part(index: int) -> tuple[tempfile.TemporaryDirectory[str], _PartArchiveBuilder, str]:
        temp_dir = tempfile.TemporaryDirectory(prefix=f"ovpack-part-{index}-")
        filename = part_filename(index)
        part_path = (
            os.path.join(output_dir, filename)
            if output_dir is not None
            else os.path.join(temp_dir.name, filename)
        )
        builder = _PartArchiveBuilder(
            part_path,
            temp_dir.name,
            base_name,
            root_uri,
            kind=OVPACK_PART_KIND,
            package_type=package_type,
            part_meta={"bundle_id": bundle_id, "index": index},
            mount_records=mount_records,
        )
        if backup_type is not None:
            builder.manifest["type"] = backup_type
        return temp_dir, builder, part_path

    async def seal_part(
        index: int,
        temp_dir: tempfile.TemporaryDirectory[str],
        builder: _PartArchiveBuilder,
        part_path: str,
    ) -> bool:
        nonlocal total_files, total_bytes, total_dense_count, bundle_embedding
        try:
            if include_vectors:
                report = await check_index_consistency(
                    viking_fs,
                    vector_store,
                    root_uri,
                    builder.consistency_entries,
                    ctx,
                    include_root=(index == 1 and root_uri != "viking://"),
                )
                if not report.ok:
                    raise InvalidArgumentError(
                        "Cannot export incomplete OpenViking vector index snapshot",
                        details=report.details(),
                    )
            if acl_snapshot is not None:
                await acl_snapshot.attach(builder.manifest)
            manifest = await builder.finalize(
                vector_config_resolver,
                ctx,
                set_part_scopes=(package_type == OVPACK_BACKUP_TYPE),
            )
            archive_size, archive_sha256 = await run_to_completion(
                lambda: asyncio.to_thread(sha256_file, part_path)
            )
            if account_path is not None and archive_size > part_limit:
                # Do not publish an oversized candidate or include it in totals.
                os.unlink(part_path)
                return False
            dense_info = manifest_dense_info(manifest)
            has_dense = dense_info is not None
            dense_count = dense_info["count"] if dense_info is not None else 0
            if dense_info is not None:
                part_embedding = dense_info.get("embedding")
                if bundle_embedding is None:
                    bundle_embedding = part_embedding
                elif bundle_embedding != part_embedding:
                    raise InvalidArgumentError(
                        "Inconsistent embedding metadata across OVPack parts"
                    )

            part_record: dict[str, Any] = {
                "part_index": index,
                "filename": part_filename(index),
                "size": archive_size,
                "sha256": archive_sha256,
                "file_count": builder.file_count,
                "content_bytes": builder.content_bytes,
                "content_sha256": manifest["content_sha256"],
                "has_dense": has_dense,
                "dense_count": dense_count,
            }
            if on_part_ready is not None:
                await on_part_ready(part_record, part_path)
            parts_meta.append(part_record)
            total_files += builder.file_count
            total_bytes += builder.content_bytes
            total_dense_count += dense_count
            return True
        finally:
            builder.close()
            temp_dir.cleanup()

    async def write_account_part(chunk: bytes) -> None:
        nonlocal part_index
        temp_dir, builder, part_path = open_part(part_index)
        try:
            builder.add_account(chunk)
            accepted = await seal_part(part_index, temp_dir, builder, part_path)
        finally:
            builder.close()
            temp_dir.cleanup()
        if accepted:
            part_index += 1
            return
        if len(chunk) <= 1:
            raise InvalidArgumentError(
                "max_part_size is too small for an account OVPack archive",
                details={"max_part_size": part_limit},
            )
        midpoint = len(chunk) // 2
        # Prefer a record boundary; a single oversized record can be split as
        # bytes because restore concatenates all fragments before decoding.
        boundary = chunk.rfind(b"\n", 0, midpoint)
        if boundary < 0:
            boundary = chunk.find(b"\n", midpoint, len(chunk) - 1)
        split_at = boundary + 1 if boundary >= 0 else midpoint
        await write_account_part(chunk[:split_at])
        await write_account_part(chunk[split_at:])

    if account_path is None:
        current_temp_dir, current_builder, current_part_path = open_part(part_index)
    try:
        if account_path is not None:
            target_size = max(1, part_limit * 4 // 5)
            with open(account_path, "rb") as account_stream:
                while chunk := account_stream.read(target_size):
                    if not chunk.endswith(b"\n"):
                        chunk += account_stream.readline()
                    await write_account_part(chunk)
        else:
            if root_uri != "viking://" and not is_session_uri(root_uri):
                root_records = await index_records_for_uri(
                    viking_fs,
                    vector_store,
                    root_uri,
                    is_dir=True,
                    ctx=ctx,
                    include_vectors=include_vectors,
                )
                current_builder.append_root_index(root_records)

            async for entry in entry_stream:
                rel_path = entry["rel_path"]
                if not rel_path:
                    continue
                is_dir = bool(entry.get("isDir"))
                entry_uri = entry.get("uri") or join_uri(root_uri, rel_path)

                if not is_dir:
                    hint_size = entry.get("size")
                    if (
                        isinstance(hint_size, int)
                        and not isinstance(hint_size, bool)
                        and hint_size > 0
                        and current_builder.file_count > 0
                        and current_builder.payload_bytes + hint_size > part_limit
                    ):
                        await seal_part(
                            part_index, current_temp_dir, current_builder, current_part_path
                        )
                        part_index += 1
                        current_temp_dir, current_builder, current_part_path = open_part(part_index)

                    try:
                        data = await viking_fs.read_file_bytes(entry_uri, ctx=ctx)
                    except (NotFoundError, FileNotFoundError):
                        if mount_records and entry_uri in mount_records:
                            continue
                        raise
                    except Exception as exc:
                        logger.debug(
                            "Failed to export file %s: %s",
                            safe_uri_for_log(str(entry_uri)),
                            type(exc).__name__,
                        )
                        raise
                    if (
                        current_builder.file_count > 0
                        and current_builder.payload_bytes + len(data) > part_limit
                    ):
                        await seal_part(
                            part_index, current_temp_dir, current_builder, current_part_path
                        )
                        part_index += 1
                        current_temp_dir, current_builder, current_part_path = open_part(part_index)

                    records = await _entry_index_records(
                        viking_fs,
                        vector_store,
                        root_uri,
                        entry,
                        ctx,
                        include_vectors=include_vectors,
                        acl_snapshot=acl_snapshot,
                    )
                    current_builder.add_file(entry, data, records)
                    del data
                else:
                    records = await _entry_index_records(
                        viking_fs,
                        vector_store,
                        root_uri,
                        entry,
                        ctx,
                        include_vectors=include_vectors,
                        acl_snapshot=acl_snapshot,
                    )
                    current_builder.add_directory(entry, records)

            await seal_part(part_index, current_temp_dir, current_builder, current_part_path)
    except BaseException:
        if account_path is None:
            current_builder.close()
            current_temp_dir.cleanup()
        raise

    root_manifest, _ = build_base_manifest(
        root_uri,
        base_name,
        kind=OVPACK_BUNDLE_KIND,
        package_type=package_type,
        scopes=scopes,
    )
    bundle_manifest: dict[str, Any] = {
        "kind": OVPACK_BUNDLE_KIND,
        "format_version": OVPACK_FORMAT_VERSION,
        "bundle_id": bundle_id,
        "root": root_manifest["root"],
        "max_part_size": part_limit,
        "total_parts": len(parts_meta),
        "total_files": total_files,
        "total_bytes": total_bytes,
        "total_dense_count": total_dense_count,
        "parts": parts_meta,
    }
    if backup_type is not None:
        bundle_manifest["type"] = backup_type
    if account_path is not None:
        size, digest = sha256_file(account_path)
        bundle_manifest["account"] = {"size": size, "sha256": digest}
    if scopes is not None:
        bundle_manifest["scopes"] = scopes
    if bundle_embedding is not None:
        bundle_manifest["embedding"] = bundle_embedding

    if output_dir is not None:
        manifest_file = os.path.join(output_dir, OVPACK_MANIFEST_FILENAME)
        with open(manifest_file, "wb") as f:
            f.write(
                json.dumps(bundle_manifest, ensure_ascii=False, sort_keys=True, indent=2).encode(
                    "utf-8"
                )
            )
    return bundle_manifest


async def export_ovpack_bundle(
    viking_fs,
    uri: str,
    ctx: RequestContext,
    *,
    max_part_size: Optional[int] = None,
    vector_store=None,
    vector_config_resolver=None,
    include_vectors: bool = False,
    on_part_ready: Callable[[dict[str, Any], str], Awaitable[None]] | None = None,
    output_dir: str | None = None,
) -> dict[str, Any]:
    """Export the specified context path as a multi-part OVPack v3 bundle."""
    uri = strip_uri_trailing_slash(uri)
    validate_export_source_uri(uri)
    base_name = leaf_name(uri) or "export"
    return await _write_bundle_archive(
        viking_fs,
        uri,
        base_name,
        _iter_tree_entries(viking_fs, uri, ctx),
        ctx,
        vector_store,
        vector_config_resolver,
        max_part_size=max_part_size,
        include_vectors=include_vectors,
        on_part_ready=on_part_ready,
        output_dir=output_dir,
    )


async def backup_ovpack_bundle(
    viking_fs,
    ctx: RequestContext,
    *,
    max_part_size: Optional[int] = None,
    vector_store=None,
    vector_config_resolver=None,
    include_vectors: bool = False,
    on_part_ready: Callable[[dict[str, Any], str], Awaitable[None]] | None = None,
    output_dir: str | None = None,
    backup_type: str = "data",
    account_snapshot: dict | None = None,
    mount_store: LiveContextMountStore | None = None,
    include_acl: bool = False,
) -> dict[str, Any]:
    """Back up the current account as a multi-part OVPack v3 bundle.

    Bindings and files are read separately; concurrent writes are not covered
    by a transaction spanning the backup.
    """
    _validate_backup_options(backup_type, account_snapshot, include_vectors, include_acl)
    if backup_type == "account" and mount_store is not None:
        raise InvalidArgumentError("include_live_context is not valid for type account")
    mount_records = await _snapshot_mount_records(mount_store, ctx)

    async def empty_entries():
        if False:
            yield

    async with (
        account_snapshot_file(account_snapshot)
        if account_snapshot is not None
        else nullcontext() as account_path
    ):
        return await _write_bundle_archive(
            viking_fs,
            "viking://",
            OVPACK_BACKUP_NAME,
            empty_entries() if backup_type == "account" else _iter_backup_entries(viking_fs, ctx),
            ctx,
            vector_store,
            vector_config_resolver,
            max_part_size=max_part_size,
            package_type=OVPACK_BACKUP_TYPE,
            scopes=[] if backup_type == "account" else list(OVPACK_SCOPES),
            include_vectors=include_vectors,
            on_part_ready=on_part_ready,
            output_dir=output_dir,
            backup_type=backup_type,
            account_path=account_path,
            mount_records=mount_records,
            include_acl=include_acl,
        )


def _overwrite_incoming(entries, *, part_index=None):
    return {
        rel: {
            "isDir": entry["kind"] == "directory",
            "sha256": entry["sha256"].lower() if entry.get("sha256") else None,
            "size": entry.get("size"),
            "source": {"path": rel, "part_index": part_index},
        }
        for rel, entry in entries.items()
        if rel and entry["kind"] in {"file", "directory"}
    }


async def _write_import_members(
    zf: zipfile.ZipFile,
    viking_fs,
    root_uri: str,
    members: list[tuple[zipfile.ZipInfo, str, str, str]],
    import_ctx: RequestContext,
    lease_ref: dict[str, Any] | None = None,
    changes=None,
) -> list[dict[str, Any]]:
    written_entries: list[dict[str, Any]] = []
    lock_options = {"lease_ref": lease_ref} if lease_ref else {}
    for _, safe_zip_path, kind, rel_path in members:
        if kind in {"manifest", "internal"}:
            continue
        if kind == "directory":
            target_dir_uri = join_uri(root_uri, rel_path)
            if changes is None:
                await viking_fs.mkdir(target_dir_uri, exist_ok=True, ctx=import_ctx, **lock_options)
            if rel_path:
                written_entries.append(
                    {
                        "rel_path": rel_path,
                        "uri": target_dir_uri,
                        "name": leaf_name(rel_path),
                        "isDir": True,
                    }
                )
            continue

        target_file_uri = join_uri(root_uri, rel_path)
        if changes is None or rel_path not in changes.keep:
            data = _read_zip_member(zf, safe_zip_path)
            if changes is None:
                await viking_fs.write_file_bytes(
                    target_file_uri, data, ctx=import_ctx, **lock_options
                )
            else:
                await changes.write(rel_path, data)
            del data
        written_entries.append(
            {
                "rel_path": rel_path,
                "uri": target_file_uri,
                "name": leaf_name(rel_path),
                "isDir": False,
            }
        )
    return written_entries


async def _write_restore_members(
    zf: zipfile.ZipFile,
    viking_fs,
    root_uri: str,
    members: list[tuple[zipfile.ZipInfo, str, str, str]],
    manifest_entries: dict[str, dict[str, Any]],
    ctx: RequestContext,
    changes=None,
) -> list[dict[str, Any]]:
    content_members = [
        member for member in members if member[2] not in {"manifest", "internal"} and member[3]
    ]
    content_members.sort(key=lambda member: (member[2] != "directory", member[3].count("/")))
    restored_entries: list[dict[str, Any]] = []
    for _, safe_zip_path, kind, rel_path in content_members:
        manifest_entry = manifest_entries[rel_path]
        target_uri = manifest_entry_target_uri(root_uri, rel_path, manifest_entry)
        if target_uri == "viking://user":
            continue

        if changes is not None:
            if kind != "directory" and rel_path not in changes.keep:
                await changes.write(rel_path, _read_zip_member(zf, safe_zip_path))
            restored_entries.append(
                {
                    "rel_path": rel_path,
                    "uri": target_uri,
                    "name": leaf_name(rel_path),
                    "isDir": kind == "directory",
                }
            )
            continue

        try:
            target_stat = await viking_fs.stat_raw(target_uri, ctx=ctx)
        except (NotFoundError, FileNotFoundError):
            target_stat = None

        target_is_dir = bool(target_stat and target_stat.get("isDir"))
        if target_stat is not None and target_is_dir != (kind == "directory"):
            await _remove_existing_root(viking_fs, target_uri, ctx)

        if kind == "directory":
            await viking_fs.mkdir(target_uri, exist_ok=True, ctx=ctx)
        else:
            data = _read_zip_member(zf, safe_zip_path)
            await viking_fs.write_file_bytes(target_uri, data, ctx=ctx)
            del data

        restored_entries.append(
            {
                "rel_path": rel_path,
                "uri": target_uri,
                "name": leaf_name(rel_path),
                "isDir": kind == "directory",
            }
        )
    return restored_entries


async def _apply_restore_recompute(
    viking_fs,
    root_uri: str,
    restored_entries: list[dict[str, Any]],
    index_records_map: dict[str, dict[int, dict[str, Any]]],
    ctx: RequestContext,
    *,
    indexed_directories_only: bool = False,
) -> None:
    vectorization_groups: dict[str, list[dict[str, Any]]] = {}
    for entry in restored_entries:
        target_uri = entry["uri"]
        parts = target_uri.removeprefix("viking://").split("/")
        if parts[0] == "user":
            group_uri = f"viking://user/{parts[1]}"
        else:
            group_uri = f"viking://{parts[0]}"
        vectorization_groups.setdefault(group_uri, []).append(entry)

    for group_uri, entries in vectorization_groups.items():
        owner_ctx = content_owner_context_for_uri(group_uri, ctx)
        await _enqueue_direct_vectorization(
            viking_fs,
            group_uri,
            ctx=owner_ctx,
            index_records=index_records_map,
            manifest_path_root_uri=root_uri,
            entries=entries,
            indexed_directories_only=indexed_directories_only,
        )
        logger.debug("Enqueued direct vectorization for: %s", safe_uri_for_log(str(group_uri)))


async def import_ovpack(
    viking_fs,
    file_path: str,
    parent: str,
    ctx: RequestContext,
    on_conflict: Optional[str] = None,
    vector_mode: Optional[str] = None,
    vector_store=None,
    vector_config_resolver=None,
    on_write: Callable[[str, bool], Awaitable[None]] | None = None,
) -> str:
    """Import a single .ovpack file to the specified parent path."""
    if not os.path.exists(file_path):
        raise FileNotFoundError(f"File not found: {file_path}")

    parent = strip_uri_trailing_slash(parent)
    validate_public_scope(parent, operation="import", allow_root=True)
    conflict_action = normalize_on_conflict(on_conflict)
    vector_action_mode = normalize_vector_mode(vector_mode)
    vector_action = "recompute"

    with zipfile.ZipFile(file_path, "r") as zf:
        infolist = zf.infolist()
        if not infolist:
            raise ValueError("Empty ovpack file")

        base_name = base_name_from_entries(infolist)
        manifest = read_manifest(zf, base_name)
        validate_manifest_root_matches_zip(manifest, base_name)
        root_uri = resolve_import_root_uri(parent, base_name, manifest)
        validate_import_scope_compatibility(manifest, root_uri)
        validate_import_target_uri(root_uri)

        members = validated_import_members(infolist, base_name, root_uri)
        index_summary = validate_manifest_content(zf, manifest, infolist, base_name)
        manifest_entries = manifest_entries_by_path(manifest)

        target_exists = await viking_fs._ensure_destination_access(root_uri, ctx)
        import_ctx = replace(ctx, bypass_acl=True)
        existing_roots = [root_uri] if target_exists else []
        if existing_roots:
            if conflict_action == "skip":
                logger.debug("Skipped existing resource at %s", safe_uri_for_log(str(root_uri)))
                return root_uri
            if conflict_action == "fail":
                resource = existing_roots[0]
                raise ConflictError(
                    f"Resource already exists at {resource}. "
                    "Use on_conflict='overwrite' to replace it.",
                    resource=resource,
                )

        if not is_session_uri(root_uri):
            vector_action = await choose_vector_restore_action(
                manifest,
                dense_count=index_summary.dense_count,
                vector_store=vector_store,
                vector_config_resolver=vector_config_resolver,
                vector_mode=vector_action_mode,
                ctx=ctx,
            )

        if parent != "viking://" and not target_exists:
            await _ensure_parent_exists(viking_fs, parent, ctx)

        async with overwrite_changes(
            viking_fs,
            root_uri,
            import_ctx,
            overwrite=target_exists,
            vector_store=vector_store,
            incoming=_overwrite_incoming(manifest_entries),
            on_write=on_write,
        ) as changes:
            await _write_import_members(
                zf, viking_fs, root_uri, members, import_ctx, changes=changes
            )
            if not is_session_uri(root_uri) and vector_action == "restore":
                await restore_vector_snapshot_from_zip(
                    zf, base_name, vector_store, root_uri, manifest, manifest_entries, import_ctx
                )
            elif not is_session_uri(root_uri):
                if changes is not None:
                    await changes.finish()
                index_map = _index_records_map_from_zip(zf, base_name, manifest_entries)
                await _enqueue_direct_vectorization(
                    viking_fs, root_uri, ctx=import_ctx, index_records=index_map
                )

        logger.debug(
            "Successfully imported %s to %s",
            safe_path_for_log(str(file_path)),
            safe_uri_for_log(str(root_uri)),
        )

        if is_session_uri(root_uri):
            logger.debug(
                "Skipped vectorization for session namespace: %s", safe_uri_for_log(str(root_uri))
            )

    return root_uri


async def restore_ovpack(
    viking_fs,
    file_path: str,
    ctx: RequestContext,
    on_conflict: Optional[str] = None,
    vector_mode: Optional[str] = None,
    vector_store=None,
    vector_config_resolver=None,
    on_write: Callable[[str, bool], Awaitable[None]] | None = None,
    acl_mode: Optional[str] = None,
    account_manager=None,
    account_ctx: RequestContext | None = None,
    backup_type: str | None = None,
    mount_store: LiveContextMountStore | None = None,
) -> str:
    """Restore a single backup .ovpack package to the current account."""
    if not os.path.exists(file_path):
        raise FileNotFoundError(f"File not found: {file_path}")

    root_uri = "viking://"

    with zipfile.ZipFile(file_path, "r") as zf:
        infolist = zf.infolist()
        if not infolist:
            raise ValueError("Empty ovpack file")

        base_name = base_name_from_entries(infolist)
        manifest = read_manifest(zf, base_name)
        validate_manifest_root_matches_zip(manifest, base_name)
        if not is_backup_package(manifest):
            raise InvalidArgumentError(
                "Only backup ovpack packages can be restored with ov restore or the restore API",
                details={"root": base_name},
            )

        manifest_entries = manifest_entries_by_path(manifest)
        backup_scopes = backup_scopes_from_manifest(manifest, manifest_entries)
        members = validated_import_members(infolist, base_name, root_uri)
        index_summary = validate_manifest_content(zf, manifest, infolist, base_name)
        selected_type = restore_type(
            manifest,
            backup_type=backup_type,
            on_conflict=on_conflict,
            vector_mode=vector_mode,
            acl_mode=acl_mode,
        )
        if selected_type != "account" and viking_fs is None:
            raise NotInitializedError("VikingFS")
        if selected_type == "account":
            if mount_store is not None:
                raise InvalidArgumentError("restore_live_context is not valid for type account")
            # Keep the validated reader alive until copying finishes, including
            # when cancellation arrives while its worker thread is still active.
            snapshot = await run_to_completion(
                lambda: asyncio.to_thread(
                    read_archive_account,
                    [(zf, base_name, manifest)],
                    expected=dict(manifest["account"]),
                )
            )
            if account_manager is None:
                raise FailedPreconditionError("Account restore requires a configured account store")
            account_restore = AccountRestore(
                account_manager,
                account_ctx or ctx,
                snapshot,
                before_write=(lambda: on_write(root_uri, False)) if on_write is not None else None,
            )
            await account_restore.restore()
            return root_uri

        conflict_action = normalize_on_conflict(on_conflict)
        vector_action_mode = normalize_vector_mode(vector_mode)
        acl_action = normalize_acl_mode(acl_mode)
        acl_records = (
            await prepare_acl_restore(
                [manifest], getattr(viking_fs, "vector_store", None) or vector_store, ctx
            )
            if acl_action == "restore"
            else None
        )
        existing_roots = []
        for scope in backup_scopes:
            scope_uri = f"viking://{scope}"
            if await _root_exists(viking_fs, scope_uri, ctx):
                existing_roots.append(scope_uri)
        if existing_roots:
            if conflict_action == "skip":
                logger.debug("Skipped backup restore because target scopes exist")
                return root_uri
            if conflict_action == "fail":
                resource = existing_roots[0]
                raise ConflictError(
                    f"Resource already exists at {resource}. "
                    "Use on_conflict='overwrite' to replace it.",
                    resource=resource,
                )

        vector_action = await choose_vector_restore_action(
            manifest,
            dense_count=index_summary.dense_count,
            vector_store=vector_store,
            vector_config_resolver=vector_config_resolver,
            vector_mode=vector_action_mode,
            ctx=ctx,
        )

        async with overwrite_changes(
            viking_fs,
            root_uri,
            ctx,
            overwrite=bool(existing_roots)
            or acl_records is not None
            or (mount_store is not None and bool(backup_scopes)),
            incoming=_overwrite_incoming(manifest_entries),
            vector_store=vector_store,
            on_write=on_write,
            scopes=backup_scopes,
            acl_records=acl_records,
        ) as changes:
            restored_entries = await _write_restore_members(
                zf, viking_fs, root_uri, members, manifest_entries, ctx, changes=changes
            )
            if mount_store is not None and backup_scopes:
                if changes is not None:
                    await changes.finish()
                records = [
                    LiveContextMountRecord(**entry["live_context_mount"])
                    for entry in manifest_entries.values()
                    if "live_context_mount" in entry
                ]
                async with mount_store.lock(ctx):
                    await mount_store.restore_snapshot(records, backup_scopes, ctx)
            if vector_action == "restore":
                await restore_vector_snapshot_from_zip(
                    zf, base_name, vector_store, root_uri, manifest, manifest_entries, ctx
                )
            else:
                if changes is not None:
                    await changes.finish()
                index_map = _index_records_map_from_zip(zf, base_name, manifest_entries)
                await _apply_restore_recompute(
                    viking_fs, root_uri, restored_entries, index_map, ctx
                )

    return root_uri


def _local_dir_part_resolver(bundle_dir: str, bundle_manifest: dict[str, Any]):
    @asynccontextmanager
    async def resolve_part(part_index: int) -> AsyncIterator[str]:
        filename = bundle_manifest["parts"][part_index - 1]["filename"]
        part_path = os.path.join(bundle_dir, filename)
        if not os.path.isfile(part_path):
            raise FileNotFoundError(f"OVPack part file not found: {part_path}")
        yield part_path

    return resolve_part


async def _validate_bundle_parts(
    bundle_manifest: dict[str, Any],
    root_uri: str,
    resolve_part: Callable[[int], AsyncContextManager[str]],
    *,
    verified_parts: dict[int, dict] | None = None,
) -> tuple[int, list, dict]:
    """Validate every part and retain its parsed manifest and members for application."""
    expected_base = bundle_manifest["root"]["name"]
    total_dense_count = 0
    seen_entries = {}
    total_files = 0
    total_bytes = 0
    archives, incoming = [], {}
    bundle_embedding = bundle_manifest.get("embedding")
    for part_info in bundle_manifest["parts"]:
        part_index = part_info["part_index"]
        async with resolve_part(part_index) as part_path:
            if verified_parts is None:
                actual_size, actual_sha256 = await run_to_completion(
                    lambda: asyncio.to_thread(sha256_file, part_path)
                )
            else:
                # Internal full-dump caller already hashed these immutable files.
                verified = verified_parts[part_index]
                actual_size, actual_sha256 = verified["size"], verified["sha256"]
            if actual_size != part_info["size"]:
                raise InvalidArgumentError(
                    "ovpack part file size does not match bundle manifest",
                    details={
                        "part_index": part_index,
                        "expected": part_info["size"],
                        "actual": actual_size,
                    },
                )
            if actual_sha256 != part_info["sha256"].lower():
                raise InvalidArgumentError(
                    "ovpack part file sha256 does not match bundle manifest",
                    details={
                        "part_index": part_index,
                        "expected": part_info["sha256"].lower(),
                        "actual": actual_sha256,
                    },
                )
            with zipfile.ZipFile(part_path, "r") as zf:
                infolist = zf.infolist()
                if not infolist:
                    raise ValueError(f"Empty ovpack part {part_index}")
                base_name = base_name_from_entries(infolist)
                if base_name != expected_base:
                    raise InvalidArgumentError(
                        "ovpack part root name does not match bundle manifest",
                        details={
                            "part_index": part_index,
                            "expected": expected_base,
                            "actual": base_name,
                        },
                    )
                part_manifest = read_manifest(zf, base_name, expected_kinds=(OVPACK_PART_KIND,))
                validate_manifest_root_matches_zip(part_manifest, base_name)
                validate_part_manifest_against_bundle(part_manifest, bundle_manifest, part_index)
                members = validated_import_members(infolist, base_name, root_uri)
                summary = validate_manifest_content(zf, part_manifest, infolist, base_name)
                entries = manifest_entries_by_path(part_manifest)
                if is_backup_package(bundle_manifest):
                    backup_scopes_from_manifest(part_manifest, entries)
                files = [entry for entry in entries.values() if entry["kind"] == "file"]
                if len(files) != part_info["file_count"]:
                    raise InvalidArgumentError("ovpack part file_count does not match content")
                content_bytes = sum(entry["size"] for entry in files)
                total_files += len(files)
                total_bytes += content_bytes
                if part_info.get("content_bytes", content_bytes) != content_bytes:
                    raise InvalidArgumentError("ovpack part content_bytes does not match content")
                if part_info.get("dense_count", summary.dense_count) != summary.dense_count:
                    raise InvalidArgumentError("ovpack part dense_count does not match content")
                for rel, entry in entries.items():
                    if entry["kind"] not in {"file", "directory"}:
                        continue
                    previous = seen_entries.get(rel)
                    # Directory members may be repeated to carry parents across parts.
                    if previous and (
                        previous["kind"] != "directory"
                        or entry["kind"] != "directory"
                        or previous != entry
                    ):
                        raise InvalidArgumentError("ovpack bundle contains conflicting paths")
                    seen_entries[rel] = entry

                part_dense = manifest_dense_info(part_manifest)
                if (part_dense is not None) != part_info["has_dense"]:
                    raise InvalidArgumentError(
                        "ovpack part dense presence does not match bundle manifest",
                        details={"part_index": part_index},
                    )
                if part_dense is not None and bundle_embedding is not None:
                    if part_dense.get("embedding") != bundle_embedding:
                        raise InvalidArgumentError(
                            "ovpack part embedding metadata does not match bundle manifest",
                            details={"part_index": part_index},
                        )
                total_dense_count += summary.dense_count
                incoming.update(_overwrite_incoming(entries, part_index=part_index))
                archives.append((part_index, part_manifest, entries, members))
    for rel in seen_entries:
        parent = rel
        while "/" in parent:
            parent = parent.rsplit("/", 1)[0]
            if seen_entries.get(parent, {}).get("kind") == "file":
                raise InvalidArgumentError("ovpack bundle file is also a parent directory")
    for key, actual in (
        ("total_files", total_files),
        ("total_bytes", total_bytes),
        ("total_dense_count", total_dense_count),
    ):
        if key in bundle_manifest and (
            type(bundle_manifest[key]) is not int or bundle_manifest[key] != actual
        ):
            raise InvalidArgumentError(f"ovpack bundle {key} does not match content")
    return total_dense_count, archives, incoming


@asynccontextmanager
async def _prepared_bundle_parts(bundle_manifest, root_uri, part_resolver, *, verified_parts=None):
    # Retain exact validated uploads through application, with one ZIP reader at a time.
    async with AsyncExitStack() as sources:
        paths = {}
        for part in bundle_manifest["parts"]:
            index = part["part_index"]
            paths[index] = await sources.enter_async_context(part_resolver(index))

        @asynccontextmanager
        async def prepared_part(index):
            yield paths[index]

        dense_count, archives, incoming = await _validate_bundle_parts(
            bundle_manifest, root_uri, prepared_part, verified_parts=verified_parts
        )
        yield paths, dense_count, archives, incoming


async def import_ovpack_bundle(
    viking_fs,
    manifest_path: str,
    parent: str,
    ctx: RequestContext,
    *,
    resolve_part: Callable[[int], AsyncContextManager[str]] | None = None,
    expected_part_count: int | None = None,
    on_conflict: Optional[str] = None,
    vector_mode: Optional[str] = None,
    vector_store=None,
    vector_config_resolver=None,
    on_write: Callable[[str, bool], Awaitable[None]] | None = None,
) -> str:
    """Import a multi-part OVPack v3 bundle to the specified parent path."""
    if os.path.isdir(manifest_path):
        manifest_path = os.path.join(manifest_path, OVPACK_MANIFEST_FILENAME)
    if not os.path.isfile(manifest_path):
        raise FileNotFoundError(f"File not found: {manifest_path}")

    parent = strip_uri_trailing_slash(parent)
    validate_public_scope(parent, operation="import", allow_root=True)
    conflict_action = normalize_on_conflict(on_conflict)
    vector_action_mode = normalize_vector_mode(vector_mode)

    raw_manifest = await asyncio.to_thread(Path(manifest_path).read_bytes)
    bundle_manifest = parse_bundle_manifest(raw_manifest, manifest_path=OVPACK_MANIFEST_FILENAME)
    if expected_part_count is not None and expected_part_count != bundle_manifest["total_parts"]:
        raise InvalidArgumentError(
            "ovpack bundle part_temp_file_ids count does not match manifest total_parts",
            details={
                "expected": bundle_manifest["total_parts"],
                "actual": expected_part_count,
            },
        )
    base_name = bundle_manifest["root"]["name"]
    root_uri = resolve_import_root_uri(parent, base_name, bundle_manifest)
    validate_import_scope_compatibility(bundle_manifest, root_uri)
    validate_import_target_uri(root_uri)

    part_resolver = resolve_part or _local_dir_part_resolver(
        os.path.dirname(os.path.abspath(manifest_path)), bundle_manifest
    )
    async with _prepared_bundle_parts(bundle_manifest, root_uri, part_resolver) as (
        paths,
        total_dense_count,
        archives,
        incoming,
    ):
        target_exists = await viking_fs._ensure_destination_access(root_uri, ctx)
        import_ctx = replace(ctx, bypass_acl=True)
        if target_exists:
            if conflict_action == "skip":
                return root_uri
            if conflict_action == "fail":
                raise ConflictError(
                    f"Resource already exists at {root_uri}. "
                    "Use on_conflict='overwrite' to replace it.",
                    resource=root_uri,
                )

        vector_action = "recompute"
        if not is_session_uri(root_uri):
            vector_action = await choose_vector_restore_action(
                bundle_manifest,
                dense_count=total_dense_count,
                vector_store=vector_store,
                vector_config_resolver=vector_config_resolver,
                vector_mode=vector_action_mode,
                ctx=ctx,
                package_embedding=bundle_manifest.get("embedding"),
            )

        if parent != "viking://" and not target_exists:
            await _ensure_parent_exists(viking_fs, parent, ctx)
        pending_vectorization = []
        async with overwrite_changes(
            viking_fs,
            root_uri,
            import_ctx,
            overwrite=target_exists,
            vector_store=vector_store,
            incoming=incoming,
            on_write=on_write,
        ) as changes:
            for part_index, part_manifest, manifest_entries, members in archives:
                with zipfile.ZipFile(paths[part_index], "r") as zf:
                    written_entries = await _write_import_members(
                        zf, viking_fs, root_uri, members, import_ctx, changes=changes
                    )
                    if not is_session_uri(root_uri):
                        if vector_action == "restore":
                            await restore_vector_snapshot_from_zip(
                                zf,
                                base_name,
                                vector_store,
                                root_uri,
                                part_manifest,
                                manifest_entries,
                                import_ctx,
                            )
                        else:
                            index_map = _index_records_map_from_zip(zf, base_name, manifest_entries)
                            pending_vectorization.append((part_index, index_map, written_entries))

            # Submit recomputation only after all bundle files have been applied.
            if pending_vectorization and changes is not None:
                await changes.finish()
            local_index = bool(pending_vectorization) and await uses_local_index(vector_store, ctx)
            for part_index, index_map, written_entries in pending_vectorization:
                await _enqueue_direct_vectorization(
                    viking_fs,
                    root_uri,
                    ctx=import_ctx,
                    index_records=index_map,
                    entries=written_entries,
                    include_root=(part_index == 1),
                    indexed_directories_only=local_index,
                )
    logger.debug("Successfully imported OVPack bundle to %s", safe_uri_for_log(str(root_uri)))
    return root_uri


async def restore_ovpack_bundle(
    viking_fs,
    manifest_path: str,
    ctx: RequestContext,
    *,
    resolve_part: Callable[[int], AsyncContextManager[str]] | None = None,
    expected_part_count: int | None = None,
    on_conflict: Optional[str] = None,
    vector_mode: Optional[str] = None,
    vector_store=None,
    vector_config_resolver=None,
    on_write: Callable[[str, bool], Awaitable[None]] | None = None,
    acl_mode: Optional[str] = None,
    account_manager=None,
    account_ctx: RequestContext | None = None,
    backup_type: str | None = None,
    mount_store: LiveContextMountStore | None = None,
) -> str:
    """Restore a multi-part backup OVPack v3 bundle to the current account."""
    if os.path.isdir(manifest_path):
        manifest_path = os.path.join(manifest_path, OVPACK_MANIFEST_FILENAME)
    if not os.path.isfile(manifest_path):
        raise FileNotFoundError(f"File not found: {manifest_path}")

    root_uri = "viking://"

    raw_manifest = await asyncio.to_thread(Path(manifest_path).read_bytes)
    bundle_manifest = parse_bundle_manifest(raw_manifest, manifest_path=OVPACK_MANIFEST_FILENAME)
    if expected_part_count is not None and expected_part_count != bundle_manifest["total_parts"]:
        raise InvalidArgumentError(
            "ovpack bundle part_temp_file_ids count does not match manifest total_parts",
            details={
                "expected": bundle_manifest["total_parts"],
                "actual": expected_part_count,
            },
        )
    _validate_restore_bundle(
        viking_fs, bundle_manifest, backup_type, on_conflict, vector_mode, acl_mode
    )
    part_resolver = resolve_part or _local_dir_part_resolver(
        os.path.dirname(os.path.abspath(manifest_path)), bundle_manifest
    )
    async with _prepared_bundle_parts(bundle_manifest, root_uri, part_resolver) as prepared:
        return await restore_prepared_ovpack_bundle(
            viking_fs,
            bundle_manifest,
            prepared,
            ctx,
            on_conflict=on_conflict,
            vector_mode=vector_mode,
            vector_store=vector_store,
            vector_config_resolver=vector_config_resolver,
            on_write=on_write,
            acl_mode=acl_mode,
            account_manager=account_manager,
            account_ctx=account_ctx,
            backup_type=backup_type,
            mount_store=mount_store,
        )


def _validate_restore_bundle(
    viking_fs, bundle_manifest, backup_type, on_conflict, vector_mode, acl_mode
):
    base_name = bundle_manifest["root"]["name"]
    if not is_backup_package(bundle_manifest):
        raise InvalidArgumentError(
            "Only backup ovpack packages can be restored with ov restore or the restore API",
            details={"root": base_name},
        )
    selected_type = restore_type(
        bundle_manifest,
        backup_type=backup_type,
        on_conflict=on_conflict,
        vector_mode=vector_mode,
        acl_mode=acl_mode,
    )
    if selected_type != "account" and viking_fs is None:
        raise NotInitializedError("VikingFS")
    return backup_scopes_from_bundle_manifest(bundle_manifest), selected_type


async def restore_prepared_ovpack_bundle(
    viking_fs,
    bundle_manifest: dict,
    prepared: tuple,
    ctx: RequestContext,
    *,
    on_conflict=None,
    vector_mode=None,
    vector_store=None,
    vector_config_resolver=None,
    on_write=None,
    acl_mode=None,
    account_manager=None,
    account_ctx=None,
    backup_type=None,
    mount_store=None,
) -> str:
    """Apply an internally prepared bundle while its source context remains open."""
    root_uri = "viking://"
    base_name = bundle_manifest["root"]["name"]
    backup_scopes, selected_type = _validate_restore_bundle(
        viking_fs, bundle_manifest, backup_type, on_conflict, vector_mode, acl_mode
    )
    paths, total_dense_count, archives, incoming = prepared
    if selected_type == "account":
        if mount_store is not None:
            raise InvalidArgumentError("restore_live_context is not valid for type account")
        snapshot = await run_to_completion(
            lambda: asyncio.to_thread(
                read_archive_account,
                [(paths[index], base_name, manifest) for index, manifest, _, _ in archives],
                expected=bundle_manifest.get("account"),
            )
        )
        if account_manager is None:
            raise FailedPreconditionError("Account restore requires a configured account store")
        account_restore = AccountRestore(
            account_manager,
            account_ctx or ctx,
            snapshot,
            before_write=(lambda: on_write(root_uri, False)) if on_write is not None else None,
        )
        await account_restore.restore()
        return root_uri
    conflict_action = normalize_on_conflict(on_conflict)
    vector_action_mode = normalize_vector_mode(vector_mode)
    acl_action = normalize_acl_mode(acl_mode)
    acl_records = (
        await prepare_acl_restore(
            [archive[1] for archive in archives],
            getattr(viking_fs, "vector_store", None) or vector_store,
            ctx,
        )
        if acl_action == "restore"
        else None
    )
    existing_roots = []
    for scope in backup_scopes:
        scope_uri = f"viking://{scope}"
        if await _root_exists(viking_fs, scope_uri, ctx):
            existing_roots.append(scope_uri)
    if existing_roots:
        if conflict_action == "skip":
            return root_uri
        if conflict_action == "fail":
            resource = existing_roots[0]
            raise ConflictError(
                f"Resource already exists at {resource}. "
                "Use on_conflict='overwrite' to replace it.",
                resource=resource,
            )

    vector_action = await choose_vector_restore_action(
        bundle_manifest,
        dense_count=total_dense_count,
        vector_store=vector_store,
        vector_config_resolver=vector_config_resolver,
        vector_mode=vector_action_mode,
        ctx=ctx,
        package_embedding=bundle_manifest.get("embedding"),
    )
    pending_vectorization = []
    async with overwrite_changes(
        viking_fs,
        root_uri,
        ctx,
        overwrite=bool(existing_roots)
        or acl_records is not None
        or (mount_store is not None and bool(backup_scopes)),
        incoming=incoming,
        vector_store=vector_store,
        on_write=on_write,
        scopes=backup_scopes,
        acl_records=acl_records,
    ) as changes:
        for part_index, part_manifest, manifest_entries, members in archives:
            with zipfile.ZipFile(paths[part_index], "r") as zf:
                restored_entries = await _write_restore_members(
                    zf, viking_fs, root_uri, members, manifest_entries, ctx, changes=changes
                )
                if vector_action == "restore":
                    await restore_vector_snapshot_from_zip(
                        zf,
                        base_name,
                        vector_store,
                        root_uri,
                        part_manifest,
                        manifest_entries,
                        ctx,
                    )
                else:
                    index_map = _index_records_map_from_zip(zf, base_name, manifest_entries)
                    pending_vectorization.append((restored_entries, index_map))
        if mount_store is not None and backup_scopes:
            if changes is not None:
                await changes.finish()
            records = [
                LiveContextMountRecord(**entry["live_context_mount"])
                for _, _, entries, _ in archives
                for entry in entries.values()
                if "live_context_mount" in entry
            ]
            async with mount_store.lock(ctx):
                await mount_store.restore_snapshot(records, backup_scopes, ctx)
        if pending_vectorization and changes is not None:
            await changes.finish()
        local_index = bool(pending_vectorization) and await uses_local_index(vector_store, ctx)
        for restored_entries, index_map in pending_vectorization:
            await _apply_restore_recompute(
                viking_fs,
                root_uri,
                restored_entries,
                index_map,
                ctx,
                indexed_directories_only=local_index,
            )
    logger.debug("Successfully restored OVPack backup bundle")
    return root_uri
