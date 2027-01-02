# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Embedding utilities for OpenViking.

Common logic for creating Context objects and enqueuing them to EmbeddingQueue.
"""

import asyncio
import json
import os
from collections.abc import Awaitable, Callable, Mapping
from datetime import datetime, timezone
from functools import partial
from pathlib import Path
from typing import Any, Dict, Optional

from charset_normalizer import from_bytes

from openviking.core.context import (
    Context,
    ContextLevel,
    ContextType,
    ResourceContentType,
    Vectorize,
)
from openviking.core.index_metadata import (
    FileInfo,
    SourceInfo,
    build_internal_metadata,
    merge_index_metadata,
)
from openviking.core.item_search import bucket_uris_description
from openviking.core.namespace import (
    context_type_for_uri,
    is_session_uri,
    owner_space_for_uri,
)
from openviking.observability.log_safety import safe_uri_for_log
from openviking.parse.parsers.media.utils import (
    MPEG_TS_PROBE_BYTES,
    is_mpeg_ts,
)
from openviking.parse.parsers.upload_utils import is_text_file
from openviking.server.identity import RequestContext
from openviking.service.task.work_index import TaskWorkRejected
from openviking.storage.abstract_overview import body_for_preview, embedding_text_for_body
from openviking.storage.index_action import FieldPatch, IndexAction
from openviking.storage.queuefs import get_queue_manager
from openviking.storage.queuefs.embedding_msg import EmbeddingMsg
from openviking.storage.queuefs.embedding_msg_converter import EmbeddingMsgConverter
from openviking.storage.resource_rnfv import NON_PORTABLE_VECTOR_RECORD_FIELDS
from openviking.storage.viking_fs import LS_ALL_NODES, get_viking_fs
from openviking.utils.embedding_input import truncate_embedding_input
from openviking.utils.image_search import image_bytes_to_model_data_uri
from openviking.utils.ingest_options import IngestOptions
from openviking.utils.time_utils import parse_iso_datetime
from openviking_cli.utils import VikingURI, get_logger
from openviking_cli.utils.config import get_openviking_config
from openviking_cli.utils.config.embedding_config import (
    SUMMARY_TEXT_SOURCES,
    TEXT_SOURCE_SUMMARY_FIRST,
)

logger = get_logger(__name__)

# The `abstract` scalar is persisted as a vector-store bytes_row string field,
# which is length-prefixed with a uint16 (STRING_MAX_UINT16_LENGTH = 65535). An
# oversized abstract raises "string field 'abstract' exceeds 65535 bytes" and
# fails embedding enqueue, so the resource is silently never vectorized (and thus
# not retrievable). Cap it with headroom, mirroring
# memory_updater._truncate_memory_abstract introduced for the memory path (#2774).
_ABSTRACT_MAX_BYTES = 50_000


def _truncate_abstract_bytes(abstract: str) -> str:
    """Cap an abstract scalar below the vector-store bytes_row byte limit."""
    encoded = (abstract or "").encode("utf-8")
    if len(encoded) <= _ABSTRACT_MAX_BYTES:
        return abstract or ""
    return encoded[:_ABSTRACT_MAX_BYTES].decode("utf-8", errors="ignore")


def _apply_scalar_overrides(embedding_msg, overrides: Optional[Dict[str, Any]]) -> None:
    if not embedding_msg or not overrides:
        return
    record_id = overrides.get("_record_id")
    if record_id:
        # Internal queue metadata, removed by TextEmbeddingHandler before upsert.
        embedding_msg.context_data["_upsert_record_id"] = str(record_id)
    for field, value in overrides.items():
        if field.startswith("_") or field in NON_PORTABLE_VECTOR_RECORD_FIELDS or value is None:
            continue
        if field == "metadata" and isinstance(value, Mapping):
            _apply_metadata_update(embedding_msg, value, external_mode="merge")
            continue
        embedding_msg.context_data[field] = value


def _apply_planned_field_patch(
    embedding_msg,
    field_patch: FieldPatch | None,
) -> None:
    """Attach a MERGE patch without overwriting the exact-get base prematurely."""

    if not embedding_msg or field_patch is None:
        return
    if embedding_msg.action is not IndexAction.MERGE:
        if field_patch.modes.get("metadata") == "replace":
            embedding_msg.context_data["_metadata_external_mode"] = "replace"
        return
    patch_values = {
        field: value
        for field, value in (field_patch.values if field_patch is not None else {}).items()
        if not field.startswith("_")
        and field not in NON_PORTABLE_VECTOR_RECORD_FIELDS
        and value is not None
    }
    for field in patch_values:
        embedding_msg.context_data.pop(field, None)
    embedding_msg.payload.field_patch = (
        FieldPatch(
            values=patch_values,
            modes=field_patch.modes if field_patch is not None else {},
        )
        if patch_values
        else None
    )


def _apply_metadata_update(
    embedding_msg,
    metadata: Mapping[str, Any],
    *,
    external_mode: str = "merge",
) -> None:
    if not embedding_msg:
        return
    if getattr(embedding_msg, "action", None) is IndexAction.MERGE:
        patch = embedding_msg.field_patch
        values = dict(patch.values) if patch else {}
        modes = dict(patch.modes) if patch else {}
        existing_meta = (
            values["metadata"]
            if "metadata" in values
            else embedding_msg.context_data.pop("metadata", None)
        )
        if existing_meta is not None:
            base_mode = modes.get("metadata", "merge")
            combined_mode = "replace" if "replace" in {base_mode, external_mode} else "merge"
            values["metadata"] = merge_index_metadata(
                existing_meta,
                metadata,
                external_mode=external_mode,
                preserve_nulls=(combined_mode == "merge"),
            )
        else:
            values["metadata"] = dict(metadata)
            combined_mode = external_mode
        if combined_mode == "replace":
            modes["metadata"] = "replace"
        else:
            modes.pop("metadata", None)
        embedding_msg.payload.field_patch = FieldPatch(
            values,
            modes,
            patch.seed_fields if patch else {},
        )
        embedding_msg.context_data.pop("metadata", None)
    else:
        embedding_msg.context_data["metadata"] = merge_index_metadata(
            embedding_msg.context_data.get("metadata"),
            metadata,
            external_mode=external_mode,
        )
        if external_mode == "replace":
            embedding_msg.context_data["_metadata_external_mode"] = "replace"


def _apply_ingest_options(
    embedding_msg,
    ingest_options: IngestOptions | None,
) -> None:
    ingest_options = IngestOptions.from_value(ingest_options)
    if not embedding_msg:
        return
    if ingest_options.acl_update is not None:
        embedding_msg.context_data.setdefault("_upsert_options", {})["acl_update"] = (
            ingest_options.acl_update.model_dump(mode="json")
        )
    if ingest_options.metadata is not None:
        _apply_metadata_update(
            embedding_msg,
            ingest_options.metadata,
            external_mode=IngestOptions.vector_search_tag_mode(ingest_options.metadata_mode),
        )
    if ingest_options.search_tags is None:
        return
    tag_mode = IngestOptions.vector_search_tag_mode(ingest_options.search_tag_mode)
    incoming_tags = list(ingest_options.search_tags or [])
    if tag_mode == "append" and (
        embedding_msg.action is IndexAction.MERGE
        or embedding_msg.context_data.get("_upsert_options", {}).get("partial_update") is False
    ):
        from openviking.utils.tags import merge_search_tags

        incoming_tags = merge_search_tags(
            embedding_msg.context_data.get("search_tags"), incoming_tags
        )
    embedding_msg.context_data["search_tags"] = incoming_tags
    embedding_msg.context_data.setdefault("_upsert_options", {})["search_tag_mode"] = tag_mode


EmbeddingWriter = Callable[[EmbeddingMsg], Awaitable[bool]]


async def _stat_source(uri: str, viking_fs: Any, ctx: RequestContext | None) -> dict:
    try:
        fs = viking_fs if viking_fs is not None else get_viking_fs()
        return await fs.stat_raw(uri, ctx=ctx) or {}
    except Exception:
        return {}


def _apply_index_description(embedding_msg, description: Optional[str]) -> None:
    if not embedding_msg or not description:
        return

    def _merge(existing: Any) -> str:
        merged = merge_index_metadata(
            existing if isinstance(existing, str) else None,
            description,
        )
        return json.dumps(merged, ensure_ascii=False, separators=(",", ":"))

    if getattr(embedding_msg, "action", None) is IndexAction.MERGE:
        patch = embedding_msg.field_patch
        existing = patch.values.get("description") if patch else None
        embedding_msg.payload.field_patch = FieldPatch(
            {**(patch.values if patch else {}), "description": _merge(existing)},
            patch.modes if patch else {},
            patch.seed_fields if patch else {},
        )
        embedding_msg.context_data.pop("description", None)
    else:
        existing = embedding_msg.context_data.get("description")
        embedding_msg.context_data["description"] = _merge(existing)


def _apply_file_info(
    embedding_msg,
    size: Any,
    *,
    actor_user_id: str | None = None,
    source: SourceInfo | Mapping[str, Any] | None = None,
) -> None:
    if not embedding_msg:
        return
    normalized_size = FileInfo(size=size).size
    if normalized_size is None:
        embedding_msg.context_data["_preserve_index_metadata"] = True
    internal = build_internal_metadata(
        size=normalized_size,
        created_by=actor_user_id,
        updated_by=actor_user_id,
        source=source,
    )
    if not internal:
        return
    _apply_metadata_update(
        embedding_msg,
        internal,
        external_mode="merge",
    )


def queued_embedding_writer() -> EmbeddingWriter:
    manager = get_queue_manager()
    return partial(_enqueue_embedding_message, manager.get_queue(manager.EMBEDDING))


async def _enqueue_embedding_message(
    embedding_queue,
    embedding_msg,
    *,
    failure_message: str = "Failed to enqueue embedding message",
) -> bool:
    """Persist one embedding message."""
    enqueue_id = await embedding_queue.enqueue(embedding_msg)
    if not enqueue_id:
        raise RuntimeError(failure_message)
    return True


def _coerce_datetime(value: object) -> Optional[datetime]:
    if isinstance(value, datetime):
        return value
    if isinstance(value, str) and value:
        try:
            return parse_iso_datetime(value)
        except Exception:
            return None
    return None


async def _get_existing_created_at(
    uri: str,
    ctx: Optional[RequestContext],
) -> Optional[datetime]:
    if ctx is None:
        return None
    try:
        from openviking.server.dependencies import get_service

        service = get_service()
        if not service or not service.vikingdb_manager:
            return None
        record = await service.vikingdb_manager.fetch_by_uri(uri, ctx=ctx)
        if not record:
            return None
        return _coerce_datetime(record.get("created_at"))
    except Exception:
        return None


async def _resolve_context_timestamps(
    uri: str,
    ctx: Optional[RequestContext],
    *,
    preserve_existing_created_at: bool = False,
    viking_fs: Any = None,
    stat_result: dict | None = None,
) -> tuple[datetime, datetime]:
    updated_at = datetime.now(timezone.utc)
    try:
        fs = viking_fs if viking_fs is not None else get_viking_fs()
        if stat_result is None:
            stat_result = await fs.stat_raw(uri, ctx=ctx)
        stat_mod_time = _coerce_datetime((stat_result or {}).get("modTime"))
        if stat_mod_time is not None:
            updated_at = stat_mod_time
    except Exception:
        pass

    created_at = updated_at
    if preserve_existing_created_at:
        existing_created_at = await _get_existing_created_at(uri, ctx)
        if existing_created_at is not None:
            created_at = existing_created_at

    return created_at, updated_at


def get_resource_content_type(file_name: str) -> Optional[ResourceContentType]:
    """Determine resource content type based on file extension.

    Returns None if the file type is not recognized.
    """
    file_name = file_name.lower()

    text_extensions = {
        ".txt",
        ".md",
        ".csv",
        ".json",
        ".jsonl",
        ".xml",
        ".svg",
        ".py",
        ".js",
        ".ts",
        ".java",
        ".cpp",
        ".c",
        ".cu",
        ".cuh",
        ".h",
        ".go",
        ".rs",
        ".lua",
        ".rb",
        ".php",
        ".sh",
        ".bash",
        ".zsh",
        ".fish",
        ".sql",
        ".kt",
        ".swift",
        ".scala",
        ".r",
        ".m",
        ".pl",
        ".toml",
        ".yaml",
        ".yml",
        ".ini",
        ".cfg",
        ".conf",
        ".tsx",
        ".jsx",
        ".cs",
        ".env",
        ".properties",
        ".rst",
        ".tf",
        ".proto",
        ".gradle",
        ".cc",
        ".cxx",
        ".hpp",
        ".hh",
        ".dart",
        ".vue",
        ".groovy",
        ".ps1",
        ".ex",
        ".exs",
        ".erl",
        ".jl",
        ".mm",
    }
    image_extensions = {".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp"}
    video_extensions = {".mp4", ".avi", ".mov", ".wmv", ".flv", ".mkv", ".webm"}
    audio_extensions = {".mp3", ".wav", ".aac", ".flac", ".ogg", ".m4a", ".opus", ".ac3"}

    if any(file_name.endswith(ext) for ext in text_extensions):
        return ResourceContentType.TEXT
    elif any(file_name.endswith(ext) for ext in image_extensions):
        return ResourceContentType.IMAGE
    elif any(file_name.endswith(ext) for ext in video_extensions):
        return ResourceContentType.VIDEO
    elif any(file_name.endswith(ext) for ext in audio_extensions):
        return ResourceContentType.AUDIO

    return None


async def _build_image_data_uri(
    file_path: str,
    file_name: str,
    viking_fs,
    ctx: Optional[RequestContext],
    content: Optional[bytes] = None,
) -> Optional[str]:
    """Read an image file and encode it as a base64 ``data:`` URI.

    Oversized images are downsampled only for the embedding request. The
    original resource bytes in VikingFS are left unchanged.
    Returns None if the image cannot be read.
    """
    try:
        if content is None:
            content = await viking_fs.read_file_bytes(file_path, ctx=ctx)
        image_config = getattr(get_openviking_config(), "image", None)
        return await asyncio.to_thread(
            image_bytes_to_model_data_uri, content, file_name, config=image_config
        )
    except Exception as e:
        logger.debug(
            "image encoding unavailable for vectorization uri=%s error_type=%s",
            safe_uri_for_log(file_path),
            type(e).__name__,
        )
        return None


async def _resolve_resource_content_type(
    file_path: str,
    file_name: str,
    viking_fs: Any,
    ctx: Optional[RequestContext],
    file_content: Optional[bytes] = None,
) -> Optional[ResourceContentType]:
    content_type = get_resource_content_type(file_name)
    if Path(file_name).suffix.lower() != ".ts":
        return content_type
    try:
        prefix = (
            file_content[:MPEG_TS_PROBE_BYTES]
            if file_content is not None
            else await viking_fs.read(
                file_path,
                offset=0,
                size=MPEG_TS_PROBE_BYTES,
                ctx=ctx,
            )
        )
    except Exception:
        return content_type
    if is_mpeg_ts(prefix):
        return ResourceContentType.VIDEO
    return content_type


def _coerce_text_file_content(raw: Any) -> str:
    """Coerce known text-file content returned by VikingFS into str."""
    if isinstance(raw, bytes):
        return _decode_text_bytes(raw)
    return raw or ""


_CONTENT_MATERIALIZED_TYPES = frozenset({ContextType.RESOURCE.value, ContextType.SKILL.value})


def _is_text_content(file_name: str, content_type: Optional[ResourceContentType]) -> bool:
    return content_type is ResourceContentType.TEXT or (
        content_type is None and is_text_file(file_name)
    )


async def materialize_record_content(
    *,
    uri: str | None,
    context_type: str | None,
    is_leaf: bool,
    fallback: str,
    preloaded: Any = None,
    viking_fs: Any = None,
    ctx: Optional[RequestContext] = None,
    read_raw: Callable[[], bytes] | None = None,
) -> str:
    """Resolve bounded full-text ``content`` for a vector record."""
    from openviking.storage.viking_vector_index_backend import VIKINGDB_CONTENT_MAX_SIZE

    if isinstance(preloaded, str):
        return preloaded[:VIKINGDB_CONTENT_MAX_SIZE]
    if is_leaf and uri and context_type in _CONTENT_MATERIALIZED_TYPES:
        file_name = uri.rsplit("/", 1)[-1]
        fs = None
        if read_raw is None:
            from openviking.storage.viking_fs import get_viking_fs as _get_viking_fs

            fs = viking_fs if viking_fs is not None else _get_viking_fs()
            resolved = await _resolve_resource_content_type(uri, file_name, fs, ctx)
        else:
            resolved = get_resource_content_type(file_name)
        if _is_text_content(file_name, resolved):
            raw = read_raw() if read_raw is not None else await fs.read_file(uri, ctx=ctx)
            if read_raw is not None and isinstance(raw, bytes):
                resolved = await _resolve_resource_content_type(
                    uri, file_name, None, None, file_content=raw
                )
            if _is_text_content(file_name, resolved):
                return _coerce_text_file_content(raw)[:VIKINGDB_CONTENT_MAX_SIZE]
    return str(fallback or "")[:VIKINGDB_CONTENT_MAX_SIZE]


def _looks_like_binary_bytes(raw: bytes) -> bool:
    """Conservative binary check for unknown file bytes."""
    if not raw:
        return False
    if b"\x00" in raw[:4096]:
        return True

    allowed_controls = {9, 10, 12, 13}
    sample = raw[:4096]
    control_count = sum(byte < 32 and byte not in allowed_controls for byte in sample)
    return control_count / len(sample) > 0.3


def _decode_text_bytes(raw: bytes) -> str:
    """Decode file bytes for BM25 content.

    Prefer UTF-8. If UTF-8 fails, reject binary-looking bytes, then try charset
    sniffing. Return an empty string when no text encoding can be recognized.
    """
    if not raw:
        return ""

    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        pass

    if _looks_like_binary_bytes(raw):
        return ""

    best = from_bytes(raw).best()
    if best is None:
        return ""

    return str(best)


async def vectorize_directory_meta(
    uri: str,
    abstract: str,
    overview: str,
    context_type: str = "resource",
    ctx: Optional[RequestContext] = None,
    include_overview: bool = True,
    scalar_overrides: Optional[Dict[int, Dict[str, Any]]] = None,
    ingest_options: IngestOptions | None = None,
    include_abstract: bool = True,
    meta: Optional[Dict[str, Any]] = None,
    *,
    content_is_body: bool = False,
    actions: Optional[Dict[int, IndexAction | str]] = None,
    field_patches: Optional[Dict[int, FieldPatch]] = None,
    telemetry_id: str | None = None,
    md5s: Optional[Dict[int, str]] = None,
    write_embedding: EmbeddingWriter | None = None,
    viking_fs: Any = None,
    source: SourceInfo | Mapping[str, Any] | None = None,
    record_actor: bool = True,
) -> set[int]:
    """
    Vectorize directory metadata (.abstract.md and .overview.md).

    Creates Context objects for abstract and overview and enqueues them.
    """
    # Callers may provide either freshly generated bodies or raw sidecar bytes
    # read during reindex/import. Normalize at this shared boundary so protected
    # operational metadata never leaks into vector text or rerank scalars.
    # Skill producers have already extracted the bodies. Their Markdown may
    # itself start with YAML frontmatter, which must not be parsed as OKF again.
    if not content_is_body:
        abstract = body_for_preview(abstract)
        overview = body_for_preview(overview)
    first_enqueue_error: Optional[Exception] = None
    enqueued_levels: set[int] = set()
    try:
        if not ctx:
            logger.info(
                "directory vectorization skipped; request context missing", extra={"degraded": True}
            )
            return enqueued_levels

        submit = write_embedding or queued_embedding_writer()

        parent_uri = VikingURI(uri).parent.uri
        owner_space = owner_space_for_uri(uri)

        created_at, updated_at = await _resolve_context_timestamps(uri, ctx, viking_fs=viking_fs)
        # Cap the abstract scalar below the bytes_row 65535-byte limit. #2774
        # added this for the memory path; the resource indexing paths (here and
        # index_resource, which feeds this function) were missed, so an
        # .abstract.md / overview > 65535 UTF-8 bytes still fails embedding enqueue.
        abstract = _truncate_abstract_bytes(abstract)

        # L1 stores the overview in the abstract scalar so Rerank sees L1 text
        # instead of the L0 abstract (see 03-context-layers.md).
        level_specs = (
            (ContextLevel.ABSTRACT, include_abstract, abstract, abstract),
            (ContextLevel.OVERVIEW, include_overview, _truncate_abstract_bytes(overview), overview),
        )
        for level, enabled, level_abstract, level_body in level_specs:
            if not enabled:
                continue
            level_int = int(level.value)
            context = Context(
                uri=uri,
                parent_uri=parent_uri,
                is_leaf=False,
                abstract=level_abstract,
                context_type=context_type,
                level=level,
                created_at=created_at,
                updated_at=updated_at,
                user=ctx.user,
                account_id=ctx.account_id,
                owner_space=owner_space,
                meta=meta,
                md5=(md5s or {}).get(level_int),
            )
            context.set_vectorize(Vectorize(text=embedding_text_for_body(level, uri, level_body)))
            msg = EmbeddingMsgConverter.from_context(
                context,
                action=IndexAction((actions or {}).get(level_int, IndexAction.MERGE)),
                telemetry_id=telemetry_id,
            )
            _apply_scalar_overrides(msg, (scalar_overrides or {}).get(level_int))
            _apply_planned_field_patch(msg, (field_patches or {}).get(level_int))
            _apply_ingest_options(msg, ingest_options)
            marker = ".abstract.md" if level_int == 0 else ".overview.md"
            source_stat = await _stat_source(f"{uri.rstrip('/')}/{marker}", viking_fs, ctx)
            actor_user_id = ctx.user.user_id if (record_actor and ctx and ctx.user) else None
            _apply_file_info(
                msg,
                source_stat.get("size"),
                actor_user_id=actor_user_id,
                source=source,
            )
            if not msg:
                continue
            if level is ContextLevel.ABSTRACT:
                item_root = ingest_options.item_root if ingest_options else None
                if item_root and item_root["uri"].rstrip("/") == uri.rstrip("/"):
                    msg.context_data.update(
                        item_uuids=item_root["item_uuids"], item_attrs=item_root["item_attrs"]
                    )
                    bucket_uris = item_root.get("bucket_uris")
                    if bucket_uris:
                        _apply_index_description(
                            msg,
                            bucket_uris_description(
                                bucket_uris, original_uri=item_root.get("original_uri")
                            ),
                        )
            try:
                if await submit(msg):
                    enqueued_levels.add(level_int)
                    logger.debug(
                        "directory vectorization enqueued uri=%s level=%d",
                        safe_uri_for_log(uri),
                        level_int,
                    )
            except TaskWorkRejected:
                logger.debug(
                    "directory vectorization skipped; task cancelling uri=%s",
                    safe_uri_for_log(uri),
                )
                return enqueued_levels
            except Exception as e:
                logger.debug(
                    "directory vectorization enqueue failed uri=%s level=%d error_type=%s",
                    safe_uri_for_log(uri),
                    level_int,
                    type(e).__name__,
                )
                if first_enqueue_error is None:
                    first_enqueue_error = e
        if first_enqueue_error is not None:
            raise first_enqueue_error
    except Exception as e:
        logger.debug(
            "directory metadata vectorization failed uri=%s error_type=%s",
            safe_uri_for_log(uri),
            type(e).__name__,
        )
        raise
    return enqueued_levels


async def vectorize_file(
    file_path: str,
    summary_dict: Dict[str, Any],
    parent_uri: str,
    context_type: str = "resource",
    ctx: Optional[RequestContext] = None,
    use_summary: bool = False,
    preserve_existing_created_at: bool = False,
    scalar_override: Optional[Dict[str, Any]] = None,
    field_patch: FieldPatch | None = None,
    ingest_options: IngestOptions | None = None,
    file_md5: Optional[str] = None,
    file_content: Optional[bytes] = None,
    materialize_content: bool = False,
    action: str = "merge",
    telemetry_id: str | None = None,
    write_embedding: EmbeddingWriter | None = None,
    viking_fs: Any = None,
    use_content: bool = False,
    source: SourceInfo | Mapping[str, Any] | None = None,
    record_actor: bool = True,
) -> bool:
    """
    Vectorize a single file.

    Creates Context object for the file and enqueues it.
    The effective vectorization strategy is resolved once from either the explicit
    `use_summary` flag (code path override) or the embedding config.
    Returns whether an embedding message was enqueued.
    """
    try:
        if not ctx:
            logger.info(
                "file vectorization skipped; request context missing", extra={"degraded": True}
            )
            return False

        submit = write_embedding or queued_embedding_writer()
        resolved_fs = viking_fs if viking_fs is not None else get_viking_fs()

        file_name = summary_dict.get("name") or os.path.basename(file_path)
        summary = summary_dict.get("summary", "")
        # Cap below the bytes_row 65535-byte abstract-scalar limit (#2774 parity).
        summary = _truncate_abstract_bytes(summary)

        source_stat = await _stat_source(file_path, resolved_fs, ctx)
        created_at, updated_at = await _resolve_context_timestamps(
            file_path,
            ctx,
            preserve_existing_created_at=preserve_existing_created_at,
            viking_fs=resolved_fs,
            stat_result=source_stat,
        )
        context = Context(
            uri=file_path,
            parent_uri=parent_uri,
            is_leaf=True,
            abstract=summary,
            context_type=context_type,
            created_at=created_at,
            updated_at=updated_at,
            user=ctx.user,
            account_id=ctx.account_id,
            owner_space=owner_space_for_uri(file_path),
        )

        content_type: Optional[ResourceContentType] = None
        message_is_full_content = False
        if context_type == ContextType.MEMORY.value:
            from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils

            try:
                raw_body = (
                    file_content
                    if file_content is not None
                    else await resolved_fs.read_file(file_path, ctx=ctx)
                )
                body = _coerce_text_file_content(raw_body)
            except Exception:
                body = ""
            memory_content = MemoryFileUtils.read(body).content if body else ""
            vector_text = body or summary
            if not vector_text:
                return False
            context.abstract = _truncate_abstract_bytes(summary or memory_content or body)
            context.level = ContextLevel.DETAIL
            context.set_vectorize(Vectorize(text=vector_text))
        else:
            content_type = await _resolve_resource_content_type(
                file_path, file_name, resolved_fs, ctx, file_content=file_content
            )
            resolver = getattr(resolved_fs, "_vector_config_resolver", None)
            if resolver is None:
                raise RuntimeError("Vectorization requires a vector config resolver")
            embedding_cfg = (await resolver.resolve(ctx.account_id)).embedding
            configured_text_source = embedding_cfg.text_source
            effective_text_source = (
                TEXT_SOURCE_SUMMARY_FIRST if use_summary else configured_text_source
            )
            embed_summary = bool(
                not use_content and summary and effective_text_source in SUMMARY_TEXT_SOURCES
            )

            if content_type in (ResourceContentType.AUDIO, ResourceContentType.VIDEO):
                effective_text = summary or file_name
                context.abstract = effective_text
                context.set_vectorize(Vectorize(text=effective_text))
            elif content_type is None:
                if summary and not use_content:
                    logger.info(
                        "unsupported file type; vectorizing summary uri=%s",
                        safe_uri_for_log(file_path),
                        extra={"degraded": True},
                    )
                    context.set_vectorize(Vectorize(text=summary))
                elif is_text_file(file_name):
                    content = _coerce_text_file_content(
                        file_content
                        if file_content is not None
                        else await resolved_fs.read_file(file_path, ctx=ctx)
                    )
                    embedding_text = truncate_embedding_input(
                        content,
                        embedding_cfg.max_input_tokens,
                    )
                    message_is_full_content = embedding_text == content
                    del content
                    context.set_vectorize(Vectorize(text=embedding_text))
                else:
                    logger.info(
                        "unsupported file type without summary; skipping vectorization uri=%s",
                        safe_uri_for_log(file_path),
                        extra={"degraded": True, "skipped": 1},
                    )
                    return False
            elif content_type == ResourceContentType.TEXT:
                if embed_summary:
                    context.set_vectorize(Vectorize(text=summary))
                else:
                    try:
                        content = _coerce_text_file_content(
                            file_content
                            if file_content is not None
                            else await resolved_fs.read_file(file_path, ctx=ctx)
                        )
                    except Exception as e:
                        logger.debug(
                            "file content unavailable for vectorization uri=%s error_type=%s",
                            safe_uri_for_log(file_path),
                            type(e).__name__,
                        )
                        if summary:
                            logger.info(
                                "file content unavailable; vectorizing summary uri=%s error_type=%s",
                                safe_uri_for_log(file_path),
                                type(e).__name__,
                                extra={"degraded": True, "error_type": type(e).__name__},
                            )
                            context.set_vectorize(Vectorize(text=summary))
                        else:
                            logger.info(
                                "file content and summary unavailable; skipping vectorization uri=%s error_type=%s",
                                safe_uri_for_log(file_path),
                                type(e).__name__,
                                extra={
                                    "degraded": True,
                                    "skipped": 1,
                                    "error_type": type(e).__name__,
                                },
                            )
                            return False
                    else:
                        embedding_text = truncate_embedding_input(
                            content,
                            embedding_cfg.max_input_tokens,
                        )
                        message_is_full_content = embedding_text == content
                        del content
                        context.set_vectorize(Vectorize(text=embedding_text))
            elif content_type == ResourceContentType.IMAGE:
                # Multimodal embedders consume both parts; text-only embedders fall back to summary.
                image_uri = await _build_image_data_uri(
                    file_path, file_name, resolved_fs, ctx, content=file_content
                )
                if image_uri:
                    context.set_vectorize(Vectorize(text=summary, images=[image_uri]))
                elif summary:
                    logger.info(
                        "image unavailable; vectorizing summary uri=%s",
                        safe_uri_for_log(file_path),
                        extra={"degraded": True},
                    )
                    context.set_vectorize(Vectorize(text=summary))
                else:
                    logger.info(
                        "image and summary unavailable; skipping vectorization uri=%s",
                        safe_uri_for_log(file_path),
                        extra={"degraded": True, "skipped": 1},
                    )
                    return False
            elif summary:
                # For non-text files, use summary
                context.set_vectorize(Vectorize(text=summary))
            else:
                logger.debug(
                    "file vectorization skipped; no text or summary uri=%s",
                    safe_uri_for_log(file_path),
                )
                return False

        # md5 fingerprints the final stored bytes so incremental diff can skip
        # unchanged files. It is supplied by the upload site that already holds
        # those bytes (parser output store / diff apply); vectorize_file never
        # reads the file back just to hash it. Unknown (None) leaves md5 empty and
        # diff falls back to comparing bytes.
        if file_md5:
            context.md5 = file_md5

        resolved_action = IndexAction(action)
        if resolved_action not in {IndexAction.UPSERT, IndexAction.MERGE}:
            raise ValueError(f"vectorize_file only supports upsert or merge actions: {action}")
        embedding_msg = EmbeddingMsgConverter.from_context(
            context,
            action=resolved_action,
            telemetry_id=telemetry_id,
        )
        if not embedding_msg:
            return False

        _apply_ingest_options(embedding_msg, ingest_options)
        _apply_scalar_overrides(embedding_msg, scalar_override)
        _apply_planned_field_patch(embedding_msg, field_patch)
        if (
            context_type in _CONTENT_MATERIALIZED_TYPES
            and materialize_content
            and file_content is not None
            and _is_text_content(file_name, content_type)
        ):
            from openviking.storage.viking_vector_index_backend import VIKINGDB_CONTENT_MAX_SIZE

            embedding_msg.context_data["_materialized_content"] = _coerce_text_file_content(
                file_content
            )[:VIKINGDB_CONTENT_MAX_SIZE]
        elif (
            context_type in _CONTENT_MATERIALIZED_TYPES
            and message_is_full_content
            and _is_text_content(file_name, content_type)
        ):
            embedding_msg.context_data["_message_is_full_content"] = True
        actor_user_id = ctx.user.user_id if (record_actor and ctx and ctx.user) else None
        _apply_file_info(
            embedding_msg,
            source_stat.get("size"),
            actor_user_id=actor_user_id,
            source=source,
        )
        enqueued = await submit(embedding_msg)
        if not enqueued:
            return False
        logger.debug("file vectorization enqueued uri=%s", safe_uri_for_log(file_path))

    except TaskWorkRejected:
        logger.debug(
            "file vectorization skipped; task cancelling uri=%s", safe_uri_for_log(file_path)
        )
        return False
    except Exception as e:
        logger.debug(
            "file vectorization failed uri=%s error_type=%s",
            safe_uri_for_log(file_path),
            type(e).__name__,
        )
        raise
    return True


async def index_resource(
    uri: str,
    ctx: RequestContext,
    ingest_options: IngestOptions | None = None,
) -> None:
    """
    Build vector index for a resource directory.

    1. Reads .abstract.md and .overview.md and vectorizes them.
    2. Scans files in the directory and vectorizes them.

    The context_type is derived from the URI so that memory directories
    (``/memories/``) are indexed as ``"memory"`` rather than the default
    ``"resource"``.
    """
    if is_session_uri(uri):
        logger.debug("session namespace indexing skipped uri=%s", safe_uri_for_log(uri))
        return

    viking_fs = get_viking_fs()
    context_type = context_type_for_uri(uri)

    # 1. Index Directory Metadata
    abstract_uri = f"{uri}/.abstract.md"
    overview_uri = f"{uri}/.overview.md"

    abstract = ""
    overview = ""

    if await viking_fs.exists(abstract_uri, ctx=ctx):
        content = await viking_fs.read_file(abstract_uri, ctx=ctx)
        abstract = content.decode("utf-8") if isinstance(content, bytes) else content

    if await viking_fs.exists(overview_uri, ctx=ctx):
        content = await viking_fs.read_file(overview_uri, ctx=ctx)
        overview = content.decode("utf-8") if isinstance(content, bytes) else content

    if abstract or overview:
        await vectorize_directory_meta(
            uri,
            abstract,
            overview,
            context_type=context_type,
            ctx=ctx,
            ingest_options=ingest_options,
        )

    # 2. Index Files
    try:
        files = await viking_fs.ls(uri, node_limit=LS_ALL_NODES, ctx=ctx)
        for file_info in files:
            file_name = file_info["name"]

            # Skip hidden files (like .abstract.md)
            if file_name.startswith("."):
                continue

            if file_info.get("type") == "directory" or file_info.get("isDir"):
                # TODO: Recursive indexing? For now, skip subdirectories to match previous behavior
                continue

            file_uri = file_info.get("uri") or f"{uri}/{file_name}"

            # For direct indexing, we might not have summaries.
            # We pass empty summary_dict, vectorize_file will try to read content for text files.
            await vectorize_file(
                file_path=file_uri,
                summary_dict={"name": file_name},
                parent_uri=uri,
                context_type=context_type,
                ctx=ctx,
                ingest_options=ingest_options,
            )

    except Exception as e:
        logger.debug(
            "directory indexing failed uri=%s error_type=%s",
            safe_uri_for_log(uri),
            type(e).__name__,
        )
        raise
