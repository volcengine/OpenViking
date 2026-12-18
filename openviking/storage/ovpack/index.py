# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""OVPack index record construction helpers."""

from __future__ import annotations

import hashlib
import json
import struct
from pathlib import Path
from typing import Any, Awaitable, Callable

from openviking.core.namespace import context_type_for_uri, owner_fields_for_uri
from openviking.observability.log_safety import safe_uri_for_log
from openviking.server.identity import RequestContext
from openviking.server.skill_history import is_skill_history_uri
from openviking.storage.acl import ACL_CONTEXT_FIELDS
from openviking.storage.expr import Eq
from openviking.storage.ovpack.format import (
    OVPACK_DENSE_PATH,
    OVPACK_FORMAT_VERSION,
    OVPACK_INDEX_RECORDS_PATH,
    OVPACK_KIND,
)
from openviking.storage.viking_vector_index_backend import VikingVectorIndexBackend
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.utils.logger import get_logger
from openviking_cli.utils.uri import VikingURI

logger = get_logger(__name__)

PORTABLE_VECTOR_SCALAR_FIELDS = [
    "uri",
    "type",
    "context_type",
    "level",
    "name",
    "description",
    "tags",
    "abstract",
    "md5",
]
EXPORT_VECTOR_FIELDS = [*PORTABLE_VECTOR_SCALAR_FIELDS, "vector"]


def portable_scalars(record: dict[str, Any]) -> dict[str, Any]:
    return {
        field: record[field]
        for field in PORTABLE_VECTOR_SCALAR_FIELDS
        if field != "uri" and record.get(field) is not None
    }


def record_level(record: dict[str, Any], default: int = 2) -> int:
    try:
        return int(record.get("level", default))
    except (TypeError, ValueError):
        return default


def coerce_dense_vector(value: Any) -> list[float]:
    if not isinstance(value, list) or not value:
        return []
    dense: list[float] = []
    for item in value:
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            return []
        dense.append(float(item))
    return dense


async def uses_local_index(vector_store, ctx: RequestContext) -> bool:
    return isinstance(
        vector_store, VikingVectorIndexBackend
    ) and await vector_store.account_uses_local_index(ctx.account_id)


async def call_vector_filter(
    vector_store,
    uri: str,
    ctx: RequestContext,
    *,
    include_vectors: bool = False,
    include_item_fields: bool = False,
    include_acl: bool = False,
) -> list[dict[str, Any]]:
    if not vector_store or not hasattr(vector_store, "filter"):
        if include_acl or include_item_fields:
            raise RuntimeError("ACL or Item export requires an index store with filter support")
        return []

    output_fields = list(EXPORT_VECTOR_FIELDS if include_vectors else PORTABLE_VECTOR_SCALAR_FIELDS)
    if include_item_fields:
        output_fields.extend(("item_uuids", "item_attrs"))
    if include_acl:
        output_fields.extend(sorted(ACL_CONTEXT_FIELDS))
    kwargs = {
        "filter": Eq("uri", uri),
        "limit": 10,
        "output_fields": output_fields,
    }
    # A failed read must not silently turn an Item into an ordinary directory.
    if include_acl or include_item_fields:
        return await vector_store.filter(**kwargs, ctx=ctx)
    try:
        try:
            return await vector_store.filter(**kwargs, ctx=ctx)
        except TypeError:
            return await vector_store.filter(**kwargs)
    except Exception as exc:
        logger.info(
            "Failed to export vector scalars for %s: %s",
            safe_uri_for_log(str(uri)),
            type(exc).__name__,
        )
    return []


async def read_text_if_exists(viking_fs, uri: str, ctx: RequestContext) -> str:
    try:
        if not await viking_fs.exists(uri, ctx=ctx):
            return ""
        content = await viking_fs.read_file(uri, ctx=ctx)
        return content.decode("utf-8") if isinstance(content, bytes) else content
    except Exception:
        return ""


async def directory_vector_texts(viking_fs, uri: str, ctx: RequestContext) -> dict[int, str]:
    abstract = await read_text_if_exists(viking_fs, f"{uri}/.abstract.md", ctx)
    overview = await read_text_if_exists(viking_fs, f"{uri}/.overview.md", ctx)
    return {0: abstract, 1: overview}


async def index_records_for_uri(
    viking_fs,
    vector_store,
    uri: str,
    is_dir: bool,
    ctx: RequestContext,
    *,
    include_vectors: bool = False,
    on_records: Callable[[list[dict[str, Any]]], Awaitable[None]] | None = None,
) -> list[dict[str, Any]]:
    if is_skill_history_uri(uri):
        return []
    include_item_fields = is_dir and await uses_local_index(vector_store, ctx)
    records = await call_vector_filter(
        vector_store,
        uri,
        ctx,
        include_vectors=include_vectors,
        include_item_fields=include_item_fields,
        include_acl=on_records is not None,
    )
    if on_records is not None:
        await on_records(records)
    records_by_level = {record_level(record): record for record in records}
    texts = await directory_vector_texts(viking_fs, uri, ctx) if is_dir else {}

    index_records: list[dict[str, Any]] = []
    for level in sorted(records_by_level):
        source_record = records_by_level[level]
        item = {
            "level": level,
            "scalars": portable_scalars(source_record),
        }
        if include_item_fields and level == 0 and source_record.get("item_uuids"):
            scalars = item["scalars"]
            scalars["item_uuids"] = source_record["item_uuids"]
            if source_record.get("item_attrs") is not None:
                scalars["item_attrs"] = source_record["item_attrs"]
        text = texts.get(level)
        if text:
            item["text"] = text
        if include_vectors:
            dense = coerce_dense_vector(source_record.get("vector"))
            if dense:
                item["_dense_vector"] = dense
        index_records.append(item)

    if is_dir:
        abstract = texts.get(0, "")
        for level, text in texts.items():
            if text and level not in records_by_level:
                index_records.append(
                    {
                        "level": level,
                        "text": text,
                        "scalars": {
                            "context_type": context_type_for_uri(uri),
                            "level": level,
                            "abstract": abstract,
                        },
                    }
                )

    return sorted(index_records, key=lambda item: int(item.get("level", 2)))


class StreamingIndexWriter:
    """Stream index records (JSONL) and float32 dense vectors to temp files with incremental SHA-256."""

    def __init__(self, work_dir: str | Path) -> None:
        self._work_dir = Path(work_dir)
        self.records_path = self._work_dir / "index_records.jsonl"
        self.dense_path = self._work_dir / "dense.f32"
        self._records_file = open(self.records_path, "wb")
        self._dense_file = None
        self._records_hasher = hashlib.sha256()
        self._dense_hasher = hashlib.sha256()
        self.record_count = 0
        self.dense_count = 0
        self.dense_offset = 0
        self.dense_dimensions: int | None = None
        self._closed = False

    def append(
        self,
        rel_path: str,
        kind: str,
        records: list[dict[str, Any]],
        user_id: str | None = None,
    ) -> int:
        """Write index records directly to temp files and return total bytes written."""
        written_bytes = 0
        for record in records:
            self.record_count += 1
            item: dict[str, Any] = {
                "record_id": f"r{self.record_count:06d}",
                "path": rel_path,
                "kind": kind,
                "level": int(record.get("level", 2)),
            }
            if user_id:
                item["user_id"] = user_id
            text = record.get("text")
            if isinstance(text, str) and text:
                item["text"] = text
            scalars = record.get("scalars")
            if isinstance(scalars, dict) and scalars:
                item["scalars"] = dict(scalars)

            dense = coerce_dense_vector(record.get("_dense_vector"))
            if dense:
                dim = len(dense)
                if self.dense_dimensions is None:
                    self.dense_dimensions = dim
                elif self.dense_dimensions != dim:
                    raise InvalidArgumentError(
                        "Cannot export ovpack vectors with mixed dimensions",
                        details={"dimensions": sorted({self.dense_dimensions, dim})},
                    )
                if self._dense_file is None:
                    self._dense_file = open(self.dense_path, "wb")
                dense_bytes = struct.pack(f"<{dim}f", *dense)
                self._dense_file.write(dense_bytes)
                self._dense_hasher.update(dense_bytes)
                written_bytes += len(dense_bytes)
                item["vector"] = {
                    "dense": {
                        "offset": self.dense_offset,
                        "dimensions": dim,
                    }
                }
                self.dense_offset += dim
                self.dense_count += 1

            line = (
                json.dumps(item, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n"
            ).encode("utf-8")
            self._records_file.write(line)
            self._records_hasher.update(line)
            written_bytes += len(line)
        return written_bytes

    def finish(self) -> tuple[dict[str, Any], dict[str, Any] | None]:
        """Close temp files and return manifest metadata for records and optional dense snapshot."""
        self.close()
        records_info = {
            "path": OVPACK_INDEX_RECORDS_PATH,
            "count": self.record_count,
            "sha256": self._records_hasher.hexdigest(),
        }
        dense_info = None
        if self.dense_count > 0 and self.dense_dimensions is not None:
            dense_info = {
                "path": OVPACK_DENSE_PATH,
                "count": self.dense_count,
                "dtype": "float32",
                "byte_order": "little",
                "dimensions": self.dense_dimensions,
                "sha256": self._dense_hasher.hexdigest(),
            }
        return records_info, dense_info

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._records_file.close()
        if self._dense_file is not None:
            self._dense_file.close()

    def __enter__(self) -> "StreamingIndexWriter":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()


def build_base_manifest(
    root_uri: str,
    base_name: str,
    *,
    kind: str = OVPACK_KIND,
    package_type: str | None = None,
    scopes: list[str] | None = None,
    part_meta: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Construct the base manifest dict and root entry dict."""
    root_user_id = owner_fields_for_uri(root_uri).get("owner_user_id")
    root_entry: dict[str, Any] = {"path": "", "kind": "directory"}
    if root_user_id:
        root_entry["user_id"] = root_user_id

    root: dict[str, Any] = {
        "name": base_name,
        "uri": root_uri,
        "scope": "root" if root_uri == "viking://" else VikingURI(root_uri).scope,
    }
    if package_type:
        root["package_type"] = package_type
    if root_user_id:
        root["user_id"] = root_user_id

    manifest: dict[str, Any] = {
        "kind": kind,
        "format_version": OVPACK_FORMAT_VERSION,
        "root": root,
        "entries": [root_entry],
    }
    if part_meta is not None:
        manifest["part"] = part_meta
    if scopes is not None:
        manifest["scopes"] = scopes
    return manifest, root_entry
