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
from contextlib import asynccontextmanager, suppress
from dataclasses import replace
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
from openviking.storage.catalog import (
    decode_item_attrs,
    item_target_exists,
    maintain_local_items,
    restored_item_for_uri,
)
from openviking.storage.index_consistency import check_index_consistency, is_index_source_uri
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
    OVPACK_ITEM_FORMAT_VERSION,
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
)
from openviking.storage.ovpack.manifest import (
    collect_item_roots,
    manifest_dense_info,
    manifest_entries_by_path,
    manifest_entry_target_uri,
    parse_bundle_manifest,
    read_manifest,
    validate_manifest_root_matches_zip,
    validate_part_manifest_against_bundle,
)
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
from openviking.storage.pathlock_transfer import PathLockGuard
from openviking.utils.embedding_utils import (
    queued_embedding_writer,
    vectorize_directory_meta,
    vectorize_file,
)
from openviking_cli.exceptions import ConflictError, InvalidArgumentError, NotFoundError
from openviking_cli.utils.logger import get_logger
from openviking_cli.utils.uri import VikingURI

logger = get_logger(__name__)

OPTIONAL_ABSTRACT_OVERVIEW_FILES = frozenset({".abstract.md", ".overview.md"})
_VECTORIZE_CONCURRENCY = 32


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
        await viking_fs.ls(root_uri, ctx=ctx)
        return True
    except (NotFoundError, FileNotFoundError):
        return False


async def _ensure_parent_exists(viking_fs, parent: str, ctx: RequestContext) -> None:
    try:
        await viking_fs.stat(parent, ctx=ctx, skip_count=True)
    except Exception:
        await viking_fs.mkdir(parent, ctx=ctx)


async def _remove_existing_root(viking_fs, root_uri: str, ctx: RequestContext) -> None:
    if not hasattr(viking_fs, "rm"):
        logger.info(
            "Cannot remove existing resource without rm(): %s", safe_uri_for_log(str(root_uri))
        )
        return
    try:
        await viking_fs.rm(root_uri, recursive=True, ctx=ctx, preserve_items=True)
    except (NotFoundError, FileNotFoundError):
        return


def _is_optional_abstract_overview(entry: dict[str, Any]) -> bool:
    if entry.get("isDir"):
        return False
    rel_path = str(entry.get("rel_path") or "")
    return leaf_name(rel_path) in OPTIONAL_ABSTRACT_OVERVIEW_FILES


def _export_index_uri_resolver(viking_fs, vector_store, ctx) -> Callable[[str], Awaitable[str]]:
    """Resolve listed names against stored vector rows once per shortened prefix."""
    scan = getattr(vector_store, "iter_local_uri_prefix", None)
    by_prefix: dict[str, dict[str, str | None]] = {}

    async def resolve(uri: str) -> str:
        if scan is None or not (prefix := viking_fs._shortened_uri_prefix(uri)):
            return uri
        if prefix not in by_prefix:
            paths: dict[str, str | None] = {}
            async for stored, kind in scan(prefix, ctx=ctx):
                if kind == "vector":
                    stored = stored.removeprefix("/")
                    path = viking_fs._uri_to_path(stored, ctx)
                    if paths.setdefault(path, stored) != stored:
                        paths[path] = None
            by_prefix[prefix] = paths
        stored = by_prefix[prefix].get(viking_fs._uri_to_path(uri, ctx), uri)
        if stored is None:
            raise ConflictError(
                "Multiple indexed URIs refer to the same export entry", resource=uri
            )
        return stored

    return resolve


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


def _item_lookup_scope(viking_fs, uri: str) -> str:
    short_prefix = viking_fs._shortened_uri_prefix(uri)
    return short_prefix.rpartition("/")[0] if short_prefix else uri


async def _export_item_fields(
    viking_fs, vector_store, root_uri, ctx
) -> Callable[[str], dict[str, Any] | None] | None:
    if getattr(vector_store, "maintain_item_catalog", None) is None:
        return None
    # A listed short name and the Catalog's logical URI can denote the same directory.
    scope = _item_lookup_scope(viking_fs, root_uri)
    result = await maintain_local_items(vector_store, {"op": "list_item_roots", "uri": scope}, ctx)
    if not result.get("items"):
        return None

    root_path = viking_fs._uri_to_path(root_uri, ctx).rstrip("/")
    fields = {}
    for item in result["items"]:
        path = viking_fs._uri_to_path("viking:/" + item["uri"], ctx)
        if path != root_path and not path.startswith(root_path + "/"):
            continue
        if path in fields:
            raise ConflictError("Multiple Item declarations refer to the same export directory")
        fields[path] = {
            "item_uuid": item["item_uuid"],
            "item_attrs": decode_item_attrs(item["item_attrs"]),
        }
    if root_path in fields and not (await viking_fs._can_access_many([root_uri], ctx))[root_uri]:
        del fields[root_path]

    def take_fields(uri: str) -> dict[str, Any] | None:
        # Multipart archives repeat ancestor entries. Only the first real entry gets the fields.
        return fields.pop(viking_fs._uri_to_path(uri, ctx), None) if fields else None

    return take_fields if fields else None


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
        take_item_fields: Callable[[str], dict[str, Any] | None] | None = None,
    ) -> None:
        self.archive_path = str(archive_path)
        self.base_name = base_name
        self.root_uri = root_uri
        self.kind = kind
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
        self.entries_by_path = {"": self.manifest_entries[0]}
        self._take_item_fields = take_item_fields
        self._attach_item_fields("", root_uri)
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

    def _attach_item_fields(self, rel_path: str, uri: str) -> None:
        if self._take_item_fields and (fields := self._take_item_fields(uri)):
            self.entries_by_path[rel_path].update(fields)
            self.manifest["format_version"] = OVPACK_ITEM_FORMAT_VERSION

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
            if prefix in self.entries_by_path:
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
            self.entries_by_path[prefix] = manifest_entry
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

    def add_directory(
        self,
        entry: dict[str, Any],
        records: list[dict[str, Any]],
    ) -> None:
        rel_path = entry["rel_path"]
        self.ensure_ancestor_dirs(rel_path)
        entry_uri = entry.get("uri") or join_uri(self.root_uri, rel_path)
        entry_user_id = owner_fields_for_uri(entry_uri).get("owner_user_id")
        if rel_path not in self.entries_by_path:
            manifest_entry: dict[str, Any] = {
                "path": rel_path,
                "kind": "directory",
                "size": 0,
            }
            if entry_user_id:
                manifest_entry["user_id"] = entry_user_id
            self.manifest_entries.append(manifest_entry)
            self.entries_by_path[rel_path] = manifest_entry
            self._record_scope(rel_path)
            zip_path = get_ovpack_zip_path(self.base_name, rel_path)
            self._zf.writestr(zip_path.rstrip("/") + "/", "")
        if entry.get("access") not in {"container", "denied"}:
            self._attach_item_fields(rel_path, entry_uri)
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
        self.manifest_entries.append(manifest_entry)
        self.manifest_file_entries[rel_path] = manifest_entry
        self.entries_by_path[rel_path] = manifest_entry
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
    *,
    entries: list[dict[str, Any]] | None = None,
    include_root: bool = True,
    item_roots: dict[str, str] | None = None,
) -> None:
    if not is_index_source_uri(uri, is_directory=True):
        return

    index_records = index_records or {}
    manifest_path_root_uri = manifest_path_root_uri or uri
    if entries is None:
        entries = await viking_fs.tree(uri, node_limit=None, level_limit=None, ctx=ctx)
    dir_uris = {uri: relative_uri_path(manifest_path_root_uri, uri)} if include_root else {}
    file_entries: list[tuple[str, str, str, str]] = []
    for entry in entries:
        entry_uri = entry.get("uri")
        is_directory = bool(entry.get("isDir"))
        if not entry_uri or not is_index_source_uri(entry_uri, is_directory=is_directory):
            continue
        manifest_rel_path = entry.get("rel_path") or relative_uri_path(
            manifest_path_root_uri, entry_uri
        )
        if is_directory:
            dir_uris[entry_uri] = manifest_rel_path
            continue
        name = entry.get("name") or leaf_name(manifest_rel_path)
        parent = VikingURI(entry_uri).parent
        if parent:
            file_entries.append((entry_uri, parent.uri, name, manifest_rel_path))

    semaphore = asyncio.Semaphore(_VECTORIZE_CONCURRENCY)

    async def enqueue_member(message):
        item = restored_item_for_uri(message.context_data["uri"], item_roots)
        if item:
            message.context_data["_ovpack_item"] = item
        return await enqueue(message)

    enqueue = queued_embedding_writer() if item_roots else None
    writer = enqueue_member if item_roots else None

    async def index_dir(dir_uri: str, rel_path: str) -> None:
        async with semaphore:
            records_by_level = _index_records_by_level(index_records, rel_path)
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
                write_embedding=writer,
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
                write_embedding=writer,
            )

    if dir_uris:
        await asyncio.gather(
            *(index_dir(dir_uri, rel_path) for dir_uri, rel_path in dir_uris.items())
        )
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
) -> str:
    index_uri = _export_index_uri_resolver(viking_fs, vector_store, ctx)
    if include_vectors:
        await ensure_dense_snapshot_supported(vector_store, vector_config_resolver, ctx)
        report = await check_index_consistency(
            viking_fs, vector_store, root_uri, entries, ctx, resolve_index_uri=index_uri
        )
        if not report.ok:
            raise InvalidArgumentError(
                "Cannot export incomplete OpenViking vector index snapshot",
                details=report.details(),
            )
    take_item_fields = await _export_item_fields(viking_fs, vector_store, root_uri, ctx)
    with tempfile.TemporaryDirectory(prefix="ovpack-idx-") as work_dir:
        builder = _PartArchiveBuilder(
            to,
            work_dir,
            base_name,
            root_uri,
            kind=OVPACK_KIND,
            package_type=package_type,
            scopes=scopes,
            take_item_fields=take_item_fields,
        )
        try:
            if root_uri != "viking://" and not is_session_uri(root_uri):
                root_records = await index_records_for_uri(
                    viking_fs,
                    vector_store,
                    root_uri,
                    index_uri=await index_uri(root_uri),
                    is_dir=True,
                    ctx=ctx,
                    include_vectors=include_vectors,
                )
                builder.append_root_index(root_records)

            actual_bytes = 0
            for entry in entries:
                rel_path = entry["rel_path"]
                if not rel_path:
                    continue
                is_dir = bool(entry.get("isDir"))
                entry_uri = entry.get("uri") or join_uri(root_uri, rel_path)
                records = (
                    []
                    if is_session_uri(entry_uri)
                    else await index_records_for_uri(
                        viking_fs,
                        vector_store,
                        entry_uri,
                        index_uri=await index_uri(entry_uri),
                        is_dir=is_dir,
                        ctx=ctx,
                        include_vectors=include_vectors,
                    )
                )
                if is_dir:
                    builder.add_directory(entry, records)
                else:
                    try:
                        data = await viking_fs.read_file_bytes(entry_uri, ctx=ctx)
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

            await builder.finalize(vector_config_resolver, ctx)
            return to
        except BaseException:
            builder.close()
            with suppress(FileNotFoundError):
                os.unlink(to)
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


async def backup_ovpack(
    viking_fs,
    to: str,
    ctx: RequestContext,
    vector_store=None,
    vector_config_resolver=None,
    include_vectors: bool = False,
    max_single_file_bytes: Optional[int] = OVPACK_DEFAULT_MAX_SINGLE_FILE_BYTES,
) -> str:
    """Export account content as a single restore-only backup package."""
    base_name = OVPACK_BACKUP_NAME
    if os.path.isdir(to):
        to = os.path.join(to, f"{base_name}.ovpack")
    else:
        to = ensure_ovpack_extension(to)

    entries = await _collect_bounded_entries(
        _iter_backup_entries(viking_fs, ctx),
        max_single_file_bytes=max_single_file_bytes,
    )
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
        scopes=list(OVPACK_SCOPES),
        include_vectors=include_vectors,
        max_single_file_bytes=max_single_file_bytes,
    )
    logger.debug("Backed up OpenViking account content to %s", type(to).__name__)
    return to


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
) -> dict[str, Any]:
    part_limit = normalize_max_part_size(max_part_size) or OVPACK_DEFAULT_PART_SIZE_BYTES
    if output_dir is None and on_part_ready is None:
        raise ValueError("Either output_dir or on_part_ready must be provided")
    if output_dir is not None:
        os.makedirs(output_dir, exist_ok=True)
    if include_vectors:
        await ensure_dense_snapshot_supported(vector_store, vector_config_resolver, ctx)

    index_uri = _export_index_uri_resolver(viking_fs, vector_store, ctx)
    take_item_fields = await _export_item_fields(viking_fs, vector_store, root_uri, ctx)
    bundle_id = uuid.uuid4().hex
    parts_meta: list[dict[str, Any]] = []
    total_files = 0
    total_bytes = 0
    total_dense_count = 0
    format_version = OVPACK_FORMAT_VERSION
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
            take_item_fields=take_item_fields,
        )
        return temp_dir, builder, part_path

    async def seal_part(
        index: int,
        temp_dir: tempfile.TemporaryDirectory[str],
        builder: _PartArchiveBuilder,
        part_path: str,
    ) -> None:
        nonlocal total_files, total_bytes, total_dense_count, bundle_embedding, format_version
        try:
            if include_vectors:
                report = await check_index_consistency(
                    viking_fs,
                    vector_store,
                    root_uri,
                    builder.consistency_entries,
                    ctx,
                    include_root=(index == 1 and root_uri != "viking://"),
                    resolve_index_uri=index_uri,
                )
                if not report.ok:
                    raise InvalidArgumentError(
                        "Cannot export incomplete OpenViking vector index snapshot",
                        details=report.details(),
                    )
            manifest = await builder.finalize(
                vector_config_resolver,
                ctx,
                set_part_scopes=(package_type == OVPACK_BACKUP_TYPE),
            )
            format_version = max(format_version, manifest["format_version"])
            archive_size, archive_sha256 = await asyncio.to_thread(sha256_file, part_path)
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
        finally:
            builder.close()
            temp_dir.cleanup()

    current_temp_dir, current_builder, current_part_path = open_part(part_index)
    try:
        if root_uri != "viking://" and not is_session_uri(root_uri):
            root_records = await index_records_for_uri(
                viking_fs,
                vector_store,
                root_uri,
                index_uri=await index_uri(root_uri),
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

                records = (
                    []
                    if is_session_uri(entry_uri)
                    else await index_records_for_uri(
                        viking_fs,
                        vector_store,
                        entry_uri,
                        index_uri=await index_uri(entry_uri),
                        is_dir=False,
                        ctx=ctx,
                        include_vectors=include_vectors,
                    )
                )
                current_builder.add_file(entry, data, records)
                del data
            else:
                records = (
                    []
                    if is_session_uri(entry_uri)
                    else await index_records_for_uri(
                        viking_fs,
                        vector_store,
                        entry_uri,
                        index_uri=await index_uri(entry_uri),
                        is_dir=True,
                        ctx=ctx,
                        include_vectors=include_vectors,
                    )
                )
                current_builder.add_directory(entry, records)

        await seal_part(part_index, current_temp_dir, current_builder, current_part_path)
    except BaseException:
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
        "format_version": format_version,
        "bundle_id": bundle_id,
        "root": root_manifest["root"],
        "max_part_size": part_limit,
        "total_parts": len(parts_meta),
        "total_files": total_files,
        "total_bytes": total_bytes,
        "total_dense_count": total_dense_count,
        "parts": parts_meta,
    }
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
    """Export the specified context path as a multi-part OVPack bundle."""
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
) -> dict[str, Any]:
    """Back up the current account as a multi-part OVPack bundle."""
    return await _write_bundle_archive(
        viking_fs,
        "viking://",
        OVPACK_BACKUP_NAME,
        _iter_backup_entries(viking_fs, ctx),
        ctx,
        vector_store,
        vector_config_resolver,
        max_part_size=max_part_size,
        package_type=OVPACK_BACKUP_TYPE,
        scopes=list(OVPACK_SCOPES),
        include_vectors=include_vectors,
        on_part_ready=on_part_ready,
        output_dir=output_dir,
    )


async def _write_import_members(
    zf: zipfile.ZipFile,
    viking_fs,
    root_uri: str,
    members: list[tuple[zipfile.ZipInfo, str, str, str]],
    import_ctx: RequestContext,
) -> list[dict[str, Any]]:
    written_entries: list[dict[str, Any]] = []
    for _, safe_zip_path, kind, rel_path in members:
        if kind in {"manifest", "internal"}:
            continue
        if kind == "directory":
            target_dir_uri = join_uri(root_uri, rel_path)
            await viking_fs.mkdir(target_dir_uri, exist_ok=True, ctx=import_ctx)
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
        data = _read_zip_member(zf, safe_zip_path)
        await viking_fs.write_file_bytes(target_file_uri, data, ctx=import_ctx)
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
    resolved_uris: dict[str, str],
) -> list[dict[str, Any]]:
    content_members = [
        member for member in members if member[2] not in {"manifest", "internal"} and member[3]
    ]
    content_members.sort(key=lambda member: (member[2] != "directory", member[3].count("/")))
    restored_entries: list[dict[str, Any]] = []
    for _, safe_zip_path, kind, rel_path in content_members:
        manifest_entry = manifest_entries[rel_path]
        target_uri = manifest_entry_target_uri(root_uri, rel_path, manifest_entry, resolved_uris)
        if target_uri == "viking://user":
            continue

        try:
            target_stat = await viking_fs.stat(target_uri, ctx=ctx, skip_count=True)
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
    item_roots: dict[str, str] | None = None,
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
            item_roots=item_roots,
        )
        logger.debug("Enqueued direct vectorization for: %s", safe_uri_for_log(str(group_uri)))


async def _import_root_uri(viking_fs, vector_store, parent, base_name, manifest, ctx) -> str:
    uri = resolve_import_root_uri(parent, base_name, manifest)
    validate_import_scope_compatibility(manifest, uri)
    validate_import_target_uri(uri)
    if getattr(vector_store, "iter_local_uri_prefix", None) is not None:
        return await viking_fs._resolve_item_uri(uri, ctx)
    return uri


async def _apply_item_roots(
    viking_fs, vector_store, items: list[dict[str, Any]], ctx, *, validate_only: bool = False
) -> None:
    if not items:
        return
    target_uris = {viking_fs._uri_to_path(item["uri"], ctx): item["uri"] for item in items}
    if len(target_uris) != len(items):
        raise InvalidArgumentError("Duplicate physical directory in OVPack Item entries")

    request = {"op": "restore_item_roots", "items": items, "validate_only": validate_only}

    async def apply():
        # A shortened package path must not create a second identity for an existing root.
        prefixes = {viking_fs._shortened_uri_prefix(uri) for uri in target_uris.values()}
        for prefix in prefixes - {None}:
            existing = await maintain_local_items(
                vector_store, {"op": "list_uri_prefix", "prefix": prefix}, ctx
            )
            for stored in existing.get("uris", ()):
                uri = "viking:/" + stored
                target = target_uris.get(viking_fs._uri_to_path(uri, ctx))
                if target is not None and target != uri:
                    raise ConflictError(
                        f"OVPack Item directory already has a declaration at {uri}", resource=uri
                    )
        return await maintain_local_items(vector_store, request, ctx)

    if validate_only:
        result = await apply()
    else:
        # Fence directory removal and moves only while publishing the Catalog batch.
        agfs = viking_fs._async_agfs
        paths = sorted(target_uris)

        async def require_directories():
            for path in paths:
                if not await item_target_exists(agfs, path, is_dir=True):
                    raise ConflictError(
                        "OVPack Item destination is no longer a directory",
                        resource=target_uris[path],
                    )

        await require_directories()
        guard = PathLockGuard(agfs)
        try:
            await guard.acquire(lambda: agfs.pathlock_acquire_exact_batch(paths))
            await require_directories()
            result = await guard.dispatch_and_close(apply)
        finally:
            await guard.close()
    if "conflict" in result:
        uri = "viking:/" + result["conflict"]
        raise ConflictError(
            f"OVPack Item conflicts with an existing declaration at {uri}", resource=uri
        )
    if not result.get("valid"):
        raise InvalidArgumentError("Restoring OVPack Item identity requires a local index")


async def _account_restore_entry_check(viking_fs, vector_store, ctx, resolved_uris: dict[str, str]):
    """Preflight file replacements and retain the destination spelling for vector replay."""
    result = await maintain_local_items(
        vector_store, {"op": "list_item_roots", "uri": "viking://"}, ctx
    )
    stored_parents: dict[str, str | None] = {}
    for item in result.get("items", ()):
        uri = "viking:/" + item["uri"]
        path = viking_fs._uri_to_path(uri, ctx)
        while uri.startswith("viking://"):
            if path in stored_parents:
                if stored_parents[path] == uri:
                    break
                stored_parents[path] = None
            else:
                stored_parents[path] = uri
            path = path.rpartition("/")[0]
            uri = uri.rpartition("/")[0]
    if not stored_parents:
        return None

    def check(entries: dict[str, dict[str, Any]]) -> None:
        for rel_path, entry in entries.items():
            uri = manifest_entry_target_uri("viking://", rel_path, entry)
            path = viking_fs._uri_to_path(uri, ctx)
            if entry["kind"] == "file" and path in stored_parents:
                raise ConflictError(
                    "OVPack cannot replace a subtree containing Item declarations.", resource=uri
                )
            if not viking_fs._shortened_uri_prefix(uri):
                continue
            ancestor = uri
            while path not in stored_parents and ancestor.startswith("viking://"):
                path = path.rpartition("/")[0]
                ancestor = ancestor.rpartition("/")[0]
            if path in stored_parents:
                stored = stored_parents[path]
                if stored is None:
                    raise ConflictError("Item ancestors have conflicting stored URIs", resource=uri)
                if stored != ancestor:
                    resolved_uris[rel_path] = stored + uri[len(ancestor) :]

    return check


async def _restore_pack_index(
    zf,
    viking_fs,
    vector_store,
    root_uri,
    manifest,
    entries,
    ctx,
    *,
    vector_action,
    item_roots,
    resolved_uris=None,
    include_root=True,
):
    if is_session_uri(root_uri):
        return
    base_name = manifest["root"]["name"]
    manifest_entries = manifest_entries_by_path(manifest)
    if vector_action == "restore":
        await restore_vector_snapshot_from_zip(
            zf,
            base_name,
            vector_store,
            root_uri,
            manifest,
            manifest_entries,
            ctx,
            resolved_uris=resolved_uris,
            viking_fs=viking_fs,
            item_roots=item_roots,
        )
        return
    if entries is None and item_roots:
        # A deferred bundle pass uses package paths so short names resolve exactly as during the copy.
        entries = []
        for rel, entry in manifest_entries.items():
            if not rel:
                continue
            uri = manifest_entry_target_uri(root_uri, rel, entry, resolved_uris)
            if uri != "viking://user":
                entries.append(
                    {
                        "rel_path": rel,
                        "uri": uri,
                        "isDir": entry["kind"] == "directory",
                        "name": leaf_name(rel),
                    }
                )
    index_map = _index_records_map_from_zip(zf, base_name, manifest_entries)
    if root_uri == "viking://":
        await _apply_restore_recompute(viking_fs, root_uri, entries, index_map, ctx, item_roots)
    else:
        await _enqueue_direct_vectorization(
            viking_fs,
            root_uri,
            ctx=ctx,
            index_records=index_map,
            entries=entries,
            include_root=include_root,
            item_roots=item_roots,
        )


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
        root_uri = await _import_root_uri(viking_fs, vector_store, parent, base_name, manifest, ctx)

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

        items = collect_item_roots(manifest_entries, root_uri)
        await _apply_item_roots(viking_fs, vector_store, items, ctx, validate_only=True)
        if not is_session_uri(root_uri):
            vector_action = await choose_vector_restore_action(
                manifest,
                dense_count=index_summary.dense_count,
                vector_store=vector_store,
                vector_config_resolver=vector_config_resolver,
                vector_mode=vector_action_mode,
                ctx=ctx,
            )

        if on_write is not None:
            await on_write(root_uri, False)
        if parent != "viking://" and not target_exists:
            await _ensure_parent_exists(viking_fs, parent, ctx)

        for existing_root in existing_roots:
            logger.debug(
                "Overwriting existing resource at %s", safe_path_for_log(str(existing_root))
            )
            await _remove_existing_root(viking_fs, existing_root, import_ctx)

        written_entries = await _write_import_members(zf, viking_fs, root_uri, members, import_ctx)

        if on_write is not None:
            await on_write(root_uri, True)
        await _apply_item_roots(viking_fs, vector_store, items, ctx)
        # A second listing may shorten the logical URI used for Item membership.
        local_alias = getattr(
            vector_store, "iter_local_uri_prefix", None
        ) and viking_fs._shortened_uri_prefix(root_uri)
        await _restore_pack_index(
            zf,
            viking_fs,
            vector_store,
            root_uri,
            manifest,
            written_entries if items or local_alias else None,
            import_ctx,
            vector_action=vector_action,
            item_roots={item["uri"]: item["item_uuid"] for item in items},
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
) -> str:
    """Restore a single backup .ovpack package to the current account."""
    if not os.path.exists(file_path):
        raise FileNotFoundError(f"File not found: {file_path}")

    conflict_action = normalize_on_conflict(on_conflict)
    vector_action_mode = normalize_vector_mode(vector_mode)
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

        resolved_uris: dict[str, str] = {}
        check_entries = await _account_restore_entry_check(
            viking_fs, vector_store, ctx, resolved_uris
        )
        if check_entries:
            check_entries(manifest_entries)
        items = collect_item_roots(manifest_entries, root_uri, resolved_uris)
        await _apply_item_roots(viking_fs, vector_store, items, ctx, validate_only=True)
        vector_action = await choose_vector_restore_action(
            manifest,
            dense_count=index_summary.dense_count,
            vector_store=vector_store,
            vector_config_resolver=vector_config_resolver,
            vector_mode=vector_action_mode,
            ctx=ctx,
        )

        if on_write is not None:
            await on_write(root_uri, False)
        restored_entries = await _write_restore_members(
            zf, viking_fs, root_uri, members, manifest_entries, ctx, resolved_uris
        )

        if on_write is not None:
            await on_write(root_uri, True)
        await _apply_item_roots(viking_fs, vector_store, items, ctx)
        await _restore_pack_index(
            zf,
            viking_fs,
            vector_store,
            root_uri,
            manifest,
            restored_entries,
            ctx,
            vector_action=vector_action,
            resolved_uris=resolved_uris,
            item_roots={item["uri"]: item["item_uuid"] for item in items},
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
    check_entries: Callable[[dict[str, dict[str, Any]]], None] | None = None,
    resolved_uris: dict[str, str] | None = None,
) -> tuple[int, list[dict[str, Any]]]:
    """Validate every part, collecting its dense count and explicit Item roots."""
    expected_base = bundle_manifest["root"]["name"]
    total_dense_count = 0
    items: list[dict[str, Any]] = []
    bundle_embedding = bundle_manifest.get("embedding")
    for part_info in bundle_manifest["parts"]:
        part_index = part_info["part_index"]
        async with resolve_part(part_index) as part_path:
            actual_size, actual_sha256 = await asyncio.to_thread(sha256_file, part_path)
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
                validated_import_members(infolist, base_name, root_uri)
                summary = validate_manifest_content(zf, part_manifest, infolist, base_name)
                if part_manifest["format_version"] > bundle_manifest["format_version"]:
                    raise InvalidArgumentError("OVPack part version is newer than its bundle")
                has_items = part_manifest["format_version"] == OVPACK_ITEM_FORMAT_VERSION
                if has_items or check_entries:
                    entries = manifest_entries_by_path(part_manifest)
                    if check_entries:
                        check_entries(entries)
                    if has_items:
                        items.extend(collect_item_roots(entries, root_uri, resolved_uris))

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
    return total_dense_count, items


async def _restore_bundle_payload(
    viking_fs,
    vector_store,
    root_uri,
    bundle_manifest,
    part_resolver,
    ctx,
    items,
    vector_action,
    on_write,
    *,
    resolved_uris=None,
):
    # V4 publishes the full set of declarations before any part can write a vector.
    # Reopen one part at a time; payloads and prepared embeddings never accumulate in memory.
    item_roots = {item["uri"]: item["item_uuid"] for item in items}

    async def apply_parts(*, copy_files):
        for part in bundle_manifest["parts"]:
            index = part["part_index"]
            async with part_resolver(index) as path:
                with zipfile.ZipFile(path) as zf:
                    base_name = bundle_manifest["root"]["name"]
                    manifest = read_manifest(zf, base_name, expected_kinds=(OVPACK_PART_KIND,))
                    entries = None
                    if copy_files:
                        members = validated_import_members(zf.infolist(), base_name, root_uri)
                        if resolved_uris is not None:
                            entries = await _write_restore_members(
                                zf,
                                viking_fs,
                                root_uri,
                                members,
                                manifest_entries_by_path(manifest),
                                ctx,
                                resolved_uris,
                            )
                        else:
                            entries = await _write_import_members(
                                zf, viking_fs, root_uri, members, ctx
                            )
                        if items:
                            continue
                    await _restore_pack_index(
                        zf,
                        viking_fs,
                        vector_store,
                        root_uri,
                        manifest,
                        entries,
                        ctx,
                        vector_action=vector_action,
                        item_roots=item_roots,
                        resolved_uris=resolved_uris,
                        include_root=index == 1,
                    )

    await apply_parts(copy_files=True)
    if on_write is not None:
        await on_write(root_uri, True)
    if items:
        await _apply_item_roots(viking_fs, vector_store, items, ctx)
        await apply_parts(copy_files=False)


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
    """Import a multi-part OVPack bundle to the specified parent path."""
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
    root_uri = await _import_root_uri(
        viking_fs, vector_store, parent, base_name, bundle_manifest, ctx
    )

    part_resolver = resolve_part or _local_dir_part_resolver(
        os.path.dirname(os.path.abspath(manifest_path)), bundle_manifest
    )
    total_dense_count, items = await _validate_bundle_parts(
        bundle_manifest, root_uri, part_resolver
    )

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

    await _apply_item_roots(viking_fs, vector_store, items, ctx, validate_only=True)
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

    if on_write is not None:
        await on_write(root_uri, False)
    if parent != "viking://" and not target_exists:
        await _ensure_parent_exists(viking_fs, parent, ctx)
    for existing_root in existing_roots:
        await _remove_existing_root(viking_fs, existing_root, import_ctx)

    await _restore_bundle_payload(
        viking_fs,
        vector_store,
        root_uri,
        bundle_manifest,
        part_resolver,
        import_ctx,
        items,
        vector_action,
        on_write,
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
) -> str:
    """Restore a multi-part backup OVPack bundle to the current account."""
    if os.path.isdir(manifest_path):
        manifest_path = os.path.join(manifest_path, OVPACK_MANIFEST_FILENAME)
    if not os.path.isfile(manifest_path):
        raise FileNotFoundError(f"File not found: {manifest_path}")

    conflict_action = normalize_on_conflict(on_conflict)
    vector_action_mode = normalize_vector_mode(vector_mode)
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
    base_name = bundle_manifest["root"]["name"]
    if not is_backup_package(bundle_manifest):
        raise InvalidArgumentError(
            "Only backup ovpack packages can be restored with ov restore or the restore API",
            details={"root": base_name},
        )
    backup_scopes = backup_scopes_from_bundle_manifest(bundle_manifest)
    part_resolver = resolve_part or _local_dir_part_resolver(
        os.path.dirname(os.path.abspath(manifest_path)), bundle_manifest
    )
    resolved_uris: dict[str, str] = {}
    check_entries = (
        await _account_restore_entry_check(viking_fs, vector_store, ctx, resolved_uris)
        if conflict_action == "overwrite"
        else None
    )
    total_dense_count, items = await _validate_bundle_parts(
        bundle_manifest,
        root_uri,
        part_resolver,
        check_entries=check_entries,
        resolved_uris=resolved_uris,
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

    await _apply_item_roots(viking_fs, vector_store, items, ctx, validate_only=True)
    vector_action = await choose_vector_restore_action(
        bundle_manifest,
        dense_count=total_dense_count,
        vector_store=vector_store,
        vector_config_resolver=vector_config_resolver,
        vector_mode=vector_action_mode,
        ctx=ctx,
        package_embedding=bundle_manifest.get("embedding"),
    )

    if on_write is not None:
        await on_write(root_uri, False)

    await _restore_bundle_payload(
        viking_fs,
        vector_store,
        root_uri,
        bundle_manifest,
        part_resolver,
        ctx,
        items,
        vector_action,
        on_write,
        resolved_uris=resolved_uris,
    )
    logger.debug("Successfully restored OVPack backup bundle")
    return root_uri
