# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Memory updater - applies MemoryOperations directly.

This is the system executor that applies LLM's final output (MemoryOperations)
to the storage system.
"""

from __future__ import annotations

import errno
import hashlib
import re
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Dict, List, Optional, Tuple

from openviking.observability.log_safety import safe_uri_for_log

if TYPE_CHECKING:
    from openviking.session.memory.memory_isolation_handler import MemoryIsolationHandler
    from openviking.utils.embedding_utils import EmbeddingWriter

from openviking.core.namespace import context_type_for_uri
from openviking.message import Message
from openviking.message.part import ImagePart, Part, TextPart
from openviking.pyagfs.exceptions import AGFSConnectionError, AGFSIoError, AGFSTimeoutError
from openviking.server.identity import RequestContext
from openviking.session.memory.agent_file import is_static_agent_memory
from openviking.session.memory.dataclass import (
    MemoryFile,
    MemoryOperationSkipCode,
    ResolvedOperation,
    ResolvedOperations,
    SkippedMemoryOperation,
    StoredLink,
)
from openviking.session.memory.memory_type_registry import MemoryTypeRegistry, get_default_registry
from openviking.session.memory.merge_op import MergeOpFactory, StrPatch
from openviking.session.memory.merge_op.patch_handler import UnsafeDeletionError
from openviking.session.memory.page_id_map import PageIdMap
from openviking.session.memory.tools import memory_directory_entries
from openviking.session.memory.utils.memory_file_utils import (
    MemoryFileUtils,
    bump_memory_version,
    next_memory_version,
)
from openviking.session.memory.utils.resource_refs import (
    RESOURCE_REF_SOURCE_SESSION_COMMIT,
    sync_memory_resource_refs,
)
from openviking.session.memory.utils.template_utils import TemplateUtils
from openviking.session.memory.utils.uri import (
    generate_uri,
    memory_matches_uri_ignoring_case,
    render_template,
)
from openviking.storage.viking_fs import get_viking_fs
from openviking.telemetry import tracer
from openviking.telemetry.tracer import get_trace_id
from openviking.utils.ingest_options import IngestOptions
from openviking.utils.model_retry import retry_async
from openviking.utils.tags import merge_search_tags
from openviking.utils.time_utils import parse_iso_datetime
from openviking_cli.exceptions import ConflictError, NotFoundError
from openviking_cli.utils import VikingURI, get_logger

logger = get_logger(__name__)

_MEMORY_ABSTRACT_MAX_BYTES = 50_000
_EXTRACTION_CHUNK_MIN_CHARS = 100
_EXTRACTION_CHUNK_BOUNDARY_RE = re.compile(r"(\n+|[。！？；!?;]+|(?<!\d)\.(?!\d))")
_RESOURCE_ADDITION_FIELD_RE = re.compile(
    r"^(Resource URI|Source name|Added at|Resource abstract|User reason):\s*(.*)$",
    re.MULTILINE,
)
_RESOURCE_URI_MARKER_RE = re.compile(
    r"[，,；;：:\s]*(?:资源\s*URI\s*为|资源\s*URI|Resource\s+URI)\s*[:：为]?\s*",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class ChunkMeta:
    """Metadata for a derived extraction chunk message."""

    source_message_id: str
    chunk_index: int
    chunk_count: int


def _collect_search_tags_by_uri(
    operations: "ResolvedOperations",
    caller_map: Optional[Dict[str, List[str]]] = None,
) -> Dict[str, List[str]]:
    """Build the per-URI transient search-tag map for vectorization.

    Combines an explicit caller-supplied map (e.g. trajectory outcome tags)
    with per-operation ``search_tags`` (e.g. event-memory custom scalars).
    The caller map wins on conflicts; per-op tags fill any remaining URIs.
    Operations with ``search_tags`` of ``None`` or ``[]`` contribute nothing.
    """
    result: Dict[str, List[str]] = {}
    for op in getattr(operations, "upsert_operations", []) or []:
        tags = getattr(op, "search_tags", None)
        if not tags:
            continue
        for uri in op.uris or []:
            if uri and uri not in result:
                result[uri] = list(tags)
    if caller_map:
        for uri, tags in caller_map.items():
            if uri:
                result[uri] = list(tags)
    return result


async def write_stored_links(
    links: List[StoredLink],
    ctx: RequestContext,
    viking_fs: Any,
    skip_uris: Optional[set] = None,
    lease_ref: Any = None,
    read_file_contents: Optional[Dict[str, MemoryFile]] = None,
    errors: Optional[List[Tuple[str, Exception]]] = None,
) -> List[str]:
    """Write StoredLinks to their endpoint files' links/backlinks fields.

    For each link: from_uri's ``links`` receives the forward link;
    to_uri's ``backlinks`` receives the reverse reference.
    Files listed in skip_uris are skipped (caller handles them in the same write).
    Returns the endpoint URIs that were successfully rewritten.  Callers can
    use this to avoid reporting link-only edits for files that failed the
    read/modify/write step. Missing/empty reads are skipped with a warning;
    other failures are appended to ``errors`` when supplied. Cached endpoint
    files must have been read under the caller's lease.
    """
    from openviking.session.memory.merge_op.link_merge import merge_links

    skip = skip_uris or set()
    file_links: Dict[str, Dict[str, List[StoredLink]]] = {}
    for link in links:
        if link.from_uri not in skip:
            file_links.setdefault(link.from_uri, {"links": [], "backlinks": []})
            file_links[link.from_uri]["links"].append(link)
        if link.to_uri not in skip:
            file_links.setdefault(link.to_uri, {"links": [], "backlinks": []})
            file_links[link.to_uri]["backlinks"].append(link)

    updated_uris: List[str] = []
    for uri, link_groups in file_links.items():
        if is_static_agent_memory(uri):
            continue
        try:
            mf = (read_file_contents or {}).get(uri)
            if mf is None:
                try:
                    content = await viking_fs.read_file(uri, ctx=ctx)
                except (NotFoundError, FileNotFoundError) as exc:
                    logger.debug(
                        "memory links skipped; target missing uri=%s error_type=%s",
                        safe_uri_for_log(uri),
                        type(exc).__name__,
                        extra={"error_type": type(exc).__name__},
                    )
                    continue
                if not content:
                    logger.debug("memory links skipped; target empty uri=%s", safe_uri_for_log(uri))
                    continue
                mf = MemoryFileUtils.read(content, uri=uri)
            if link_groups["links"]:
                mf.links = merge_links(mf.links, [l.model_dump() for l in link_groups["links"]])
            if link_groups["backlinks"]:
                mf.backlinks = merge_links(
                    mf.backlinks, [l.model_dump() for l in link_groups["backlinks"]]
                )
            current_trace_id = get_trace_id()
            if current_trace_id:
                mf.extra_fields["last_update_trace_id"] = current_trace_id
            bump_memory_version(mf)
            await viking_fs.write_file(
                uri,
                _write_linked_memory(mf),
                ctx=ctx,
                lease_ref=lease_ref,
            )
            updated_uris.append(uri)
        except Exception as e:
            logger.debug(
                "memory operation failed stage=%s error_type=%s",
                "write_stored_links",
                type(e).__name__,
                extra={"error_type": type(e).__name__},
            )
            if errors is not None:
                errors.append((uri, e))
    return updated_uris


def _write_linked_memory(memory_file: MemoryFile) -> str:
    memory_type = memory_file.memory_type
    if not memory_type and memory_file.uri:
        memory_type = MemoryUpdater.memory_type_from_uri(memory_file.uri)
    schema = get_default_registry().get("cases") if memory_type == "cases" else None
    return MemoryFileUtils.write(
        memory_file, content_template=schema.content_template if schema else None
    )


def _remap_link_dict(link: Dict[str, Any], uri_remap: Dict[str, str]) -> Dict[str, Any]:
    remapped = dict(link or {})
    remapped["from_uri"] = _resolve_replacement_uri(remapped.get("from_uri"), uri_remap)
    remapped["to_uri"] = _resolve_replacement_uri(remapped.get("to_uri"), uri_remap)
    return remapped


def _resolve_replacement_uri(uri: str | None, uri_remap: Dict[str, str]) -> str | None:
    if not uri:
        return uri
    original_uri = uri
    seen: set[str] = set()
    while uri in uri_remap:
        if uri in seen:
            return original_uri
        seen.add(uri)
        replacement_uri = uri_remap[uri]
        if not replacement_uri:
            return uri
        uri = replacement_uri
    return uri


def remap_stored_links(links: List[StoredLink], uri_remap: Dict[str, str]) -> List[StoredLink]:
    if not links or not uri_remap:
        return list(links or [])
    remapped_links: List[StoredLink] = []
    for link in links:
        from_uri = _resolve_replacement_uri(link.from_uri, uri_remap)
        to_uri = _resolve_replacement_uri(link.to_uri, uri_remap)
        if from_uri == to_uri:
            continue
        remapped_links.append(link.model_copy(update={"from_uri": from_uri, "to_uri": to_uri}))
    return remapped_links


def fan_out_stored_links(
    links: List[StoredLink], split_map: Dict[str, List[str]]
) -> List[StoredLink]:
    """Fan link endpoints out over N-way split replacements (1→N migration).

    ``delete_replacements`` can only express 1:1 delete→replacement mappings, so
    a split (one deleted source, several derived files) has no entry there and
    its links would silently keep pointing at the removed URI. Each endpoint
    that references a split source is replicated once per derived file; copies
    that collapse onto themselves are dropped, mirroring remap_stored_links.
    """
    if not links or not split_map:
        return list(links or [])
    fanned_links: List[StoredLink] = []
    for link in links:
        from_targets = split_map.get(link.from_uri) or [link.from_uri]
        to_targets = split_map.get(link.to_uri) or [link.to_uri]
        for from_uri in from_targets:
            for to_uri in to_targets:
                if from_uri == to_uri:
                    continue
                fanned_links.append(
                    link.model_copy(update={"from_uri": from_uri, "to_uri": to_uri})
                )
    return fanned_links


def detect_split_replacements(operations: ResolvedOperations) -> Dict[str, List[str]]:
    """Detect N-way splits among the batch's scheduled deletes.

    A delete without an explicit ``delete_replacements`` entry whose URI
    receives ``derived_from`` links from upserts in the same batch is a split:
    those upsert URIs are the derived replacement files. Returns a map of
    deleted URI -> derived replacement URIs.
    """
    delete_uris = {file.uri for file in (operations.delete_file_contents or []) if file.uri}
    if not delete_uris:
        return {}
    upsert_uris = {uri for op in (operations.upsert_operations or []) for uri in (op.uris or [])}
    if not upsert_uris:
        return {}
    explicit_replacements = dict(operations.delete_replacements or {})
    split_map: Dict[str, set] = {}
    for link in operations.resolved_links or []:
        if (link.link_type or "") != "derived_from":
            continue
        source_uri = link.to_uri
        derived_uri = link.from_uri
        if (
            source_uri in delete_uris
            and source_uri not in explicit_replacements
            and derived_uri in upsert_uris
            and derived_uri != source_uri
        ):
            split_map.setdefault(source_uri, set()).add(derived_uri)
    return {source_uri: sorted(targets) for source_uri, targets in split_map.items()}


def _operation_trace_id(op: ResolvedOperation) -> str | None:
    source = getattr(op, "source", None)
    trace_id = getattr(source, "trace_id", None) if source else None
    if trace_id:
        return str(trace_id)
    fields = dict(getattr(op, "memory_fields", {}) or {})
    field_value = fields.get("last_update_trace_id") or fields.get("trace_id")
    if field_value:
        return str(field_value)
    current_trace_id = get_trace_id()
    return current_trace_id or None


class ExtractContext:
    """Extract context for template rendering."""

    def __init__(
        self,
        messages: List[Message],
        chunk_meta: Optional[Dict[int, ChunkMeta]] = None,
        *,
        split_long_text_messages: bool = True,
        source_archive_uri: str = "",
        extraction_scope: str = "",
    ):
        if chunk_meta is None:
            if split_long_text_messages:
                self.messages, self.chunk_meta = self._build_extraction_messages(messages)
            else:
                self.messages, self.chunk_meta = list(messages or []), {}
        else:
            self.messages = messages
            self.chunk_meta = chunk_meta
        self.page_id_map = PageIdMap()
        self.source_archive_uri = (source_archive_uri or "").rstrip("/")
        self.extraction_scope = extraction_scope

    @classmethod
    def _build_extraction_messages(
        cls, messages: List[Message]
    ) -> Tuple[List[Message], Dict[int, ChunkMeta]]:
        """Build messages used by memory extraction.

        Long text parts in text and image messages are split into derived chunks
        so event `ranges` can point to smaller source spans. Image parts retain
        their order, and original session messages are not modified.
        """
        extraction_messages: List[Message] = []
        chunk_meta: Dict[int, ChunkMeta] = {}
        for message in messages:
            for extraction_message, meta in cls._split_message_for_extraction(message):
                extraction_messages.append(extraction_message)
                if meta is not None:
                    chunk_meta[id(extraction_message)] = meta
        return extraction_messages, chunk_meta

    @classmethod
    def _split_message_for_extraction(
        cls, message: Message
    ) -> List[Tuple[Message, Optional[ChunkMeta]]]:
        parts = getattr(message, "parts", [])
        if not parts or not all(isinstance(part, (TextPart, ImagePart)) for part in parts):
            return [(message, None)]

        if all(isinstance(part, TextPart) for part in parts):
            parts = [TextPart("".join(part.text for part in parts))]

        chunks: List[List[Part]] = [[]]
        for part in parts:
            if isinstance(part, TextPart):
                text_chunks = cls._split_text_for_extraction(part.text)
                chunks[-1].append(TextPart(text_chunks[0]))
                chunks.extend([TextPart(text)] for text in text_chunks[1:])
            else:
                # Keep images at their original part boundaries inside the numbered chunks.
                chunks[-1].append(part)

        if len(chunks) <= 1:
            return [(message, None)]

        chunk_messages = []
        for idx, chunk in enumerate(chunks):
            chunk_message = Message(
                id=f"{message.id}#chunk_{idx}",
                role=message.role,
                peer_id=getattr(message, "peer_id", None),
                parts=chunk,
                created_at=message.created_at,
            )
            chunk_messages.append(
                (
                    chunk_message,
                    ChunkMeta(
                        source_message_id=message.id,
                        chunk_index=idx,
                        chunk_count=len(chunks),
                    ),
                )
            )
        return chunk_messages

    @classmethod
    def _split_text_for_extraction(cls, text: str) -> List[str]:
        return cls._pack_text_units(cls._split_text_units(text)) or [text]

    @staticmethod
    def _pack_text_units(units: List[str]) -> List[str]:
        chunks: List[str] = []
        current = ""
        for unit in units:
            current += unit
            if len(current) < _EXTRACTION_CHUNK_MIN_CHARS:
                continue
            chunks.append(current)
            current = ""

        if current:
            if chunks:
                chunks[-1] += current
            else:
                chunks.append(current)
        return chunks

    @staticmethod
    def _split_text_units(text: str) -> List[str]:
        pieces = _EXTRACTION_CHUNK_BOUNDARY_RE.split(text)
        units: List[str] = []
        current = ""
        for piece in pieces:
            if not piece:
                continue
            current += piece
            if _EXTRACTION_CHUNK_BOUNDARY_RE.fullmatch(piece):
                units.append(current)
                current = ""
        if current:
            units.append(current)
        return units or [text]

    def get_first_message_time_from_ranges(self, ranges_str: str) -> str | None:
        """根据 ranges 字符串获取第一条消息的时间（YAML 日期格式）"""
        if not ranges_str:
            return None
        msg_range = self.read_message_ranges(ranges_str)
        return msg_range._first_message_time()

    def get_first_message_time_with_weekday_from_ranges(self, ranges_str: str) -> str | None:
        """根据 ranges 字符串获取第一条消息的时间，带周几"""
        if not ranges_str:
            return None
        msg_range = self.read_message_ranges(ranges_str)
        return msg_range._first_message_time_with_weekday()

    def get_year(self, ranges_str: str) -> str:
        """根据 ranges 字符串获取第一条消息的年份，fallback 到当前年份"""
        from datetime import datetime

        if not ranges_str:
            return str(datetime.now().year)
        msg_range = self.read_message_ranges(ranges_str)
        first_time = msg_range._first_message_time()
        if first_time:
            return first_time.split("-")[0]
        return str(datetime.now().year)

    def get_month(self, ranges_str: str) -> str:
        """根据 ranges 字符串获取第一条消息的月份，fallback 到当前月份"""
        from datetime import datetime

        if not ranges_str:
            return f"{datetime.now().month:02d}"
        msg_range = self.read_message_ranges(ranges_str)
        first_time = msg_range._first_message_time()
        if first_time:
            return first_time.split("-")[1]
        return f"{datetime.now().month:02d}"

    def get_day(self, ranges_str: str) -> str:
        """根据 ranges 字符串获取第一条消息的日期，fallback 到当前日期"""
        from datetime import datetime

        if not ranges_str:
            return f"{datetime.now().day:02d}"
        msg_range = self.read_message_ranges(ranges_str)
        first_time = msg_range._first_message_time()
        if first_time:
            return first_time.split("-")[2]
        return f"{datetime.now().day:02d}"

    def get_timestamp_from_ranges(self, ranges_str: str) -> str:
        """根据 ranges 获取第一条消息的紧凑时间戳（YYYYMMDDHHMMSS），用于文件名去重。

        Fallback 到 datetime.now() 以保证总是返回非空字符串。
        """
        from datetime import datetime

        msg_range = self.read_message_ranges(ranges_str) if ranges_str else None
        if msg_range:
            for elem in msg_range.elements:
                if isinstance(elem, str):
                    continue
                created_at = getattr(elem, "created_at", None)
                if created_at:
                    try:
                        return datetime.fromisoformat(created_at).strftime("%Y%m%d%H%M%S")
                    except (ValueError, TypeError):
                        continue
        return datetime.now().strftime("%Y%m%d%H%M%S")

    def get_session_timestamp(self) -> str:
        """取对话第一条消息的时间戳（YYYYMMDDHHMMSS），用于文件名唯一化。

        Fallback 到 datetime.now() 以保证总是返回非空字符串。
        """
        from datetime import datetime

        for msg in self.messages:
            created_at = getattr(msg, "created_at", None)
            if created_at:
                try:
                    return datetime.fromisoformat(created_at).strftime("%Y%m%d%H%M%S")
                except (ValueError, TypeError):
                    continue
        return datetime.now().strftime("%Y%m%d%H%M%S")

    def get_source_archive_suffix(self) -> str:
        """Namespace filenames by archive and optional extraction input scope.

        Preserve the existing suffix when no scope is supplied. Different scopes
        can hold distinct analyses of the same archive, while retries stay stable.
        """
        if not self.source_archive_uri and not self.extraction_scope:
            return ""
        digest = hashlib.sha256(self.source_archive_uri.encode("utf-8"))
        if self.extraction_scope:
            digest.update(b"\0")
            digest.update(self.extraction_scope.encode("utf-8"))
        return f"_{digest.hexdigest()[:16]}"

    def get_event_content(
        self, ranges_str: str, summary: str | None, ratio_threshold: float = 0.2
    ) -> str:
        """根据原始消息与 summary 的字符数比例，决定返回原始消息还是摘要。"""
        if not ranges_str:
            return summary or ""
        msg_range = self.read_message_ranges(ranges_str)
        original = msg_range.pretty_print()
        if not summary or not summary.strip():
            return original or ""
        if not original:
            return summary
        if len(summary) / len(original) >= ratio_threshold:
            return original
        return summary

    def get_resource_event_content(self, ranges_str: str, summary: str) -> str:
        """Return a user-readable event body for add-resource derived events."""
        if not ranges_str:
            return ""
        additions = self._resource_additions_from_ranges(ranges_str)
        if not additions:
            return ""
        addition = additions[0]
        resource_uri = addition.get("Resource URI", "")
        if not resource_uri:
            return ""
        return self._link_resource_summary(summary or "", resource_uri, addition).strip()

    def _resource_additions_from_ranges(self, ranges_str: str) -> List[Dict[str, str]]:
        msg_range = self.read_message_ranges(ranges_str)
        additions: List[Dict[str, str]] = []
        for msg_group in msg_range.elements:
            for msg in msg_group:
                text = self._message_text(msg)
                if "## Resource Addition" not in text:
                    continue
                fields = {
                    match.group(1): match.group(2).strip()
                    for match in _RESOURCE_ADDITION_FIELD_RE.finditer(text)
                }
                if fields.get("Resource URI"):
                    additions.append(fields)
        return additions

    @staticmethod
    def _message_text(message: Message) -> str:
        parts = getattr(message, "parts", [])
        texts = [part.text for part in parts if isinstance(part, TextPart) and part.text]
        if texts:
            return "\n".join(texts)
        return message.content or ""

    @classmethod
    def _link_resource_summary(
        cls,
        summary: str,
        resource_uri: str,
        addition: Dict[str, str],
    ) -> str:
        text = (summary or "").strip()
        if not text:
            return cls._resource_addition_fallback_sentence(resource_uri, addition)
        if f"]({resource_uri})" in text:
            return text
        if resource_uri in text:
            return cls._replace_bare_resource_uri(text, resource_uri, addition)
        label = cls._resource_label_from_addition(addition)
        return cls._finish_sentence(f"{text.rstrip('。.!')}，关联资源为[{label}]({resource_uri})")

    @classmethod
    def _replace_bare_resource_uri(
        cls,
        text: str,
        resource_uri: str,
        addition: Dict[str, str],
    ) -> str:
        uri_start = text.find(resource_uri)
        if uri_start < 0:
            return text
        prefix = text[:uri_start]
        suffix = text[uri_start + len(resource_uri) :]
        marker = _RESOURCE_URI_MARKER_RE.search(prefix)
        if marker:
            visible_prefix = prefix[: marker.start()].rstrip("，,；;：: ")
            label = cls._resource_clause_from_summary_prefix(visible_prefix)
            if not label:
                label = cls._resource_label_from_addition(addition)
            if label and visible_prefix.endswith(label):
                visible_prefix = visible_prefix[: -len(label)] + f"[{label}]({resource_uri})"
            else:
                visible_prefix = f"{visible_prefix}[{label}]({resource_uri})"
            return cls._finish_sentence(visible_prefix)

        label = cls._resource_label_from_addition(addition)
        return cls._finish_sentence(f"{prefix.rstrip()}[{label}]({resource_uri}){suffix.strip()}")

    @staticmethod
    def _resource_clause_from_summary_prefix(prefix: str) -> str:
        text = prefix.strip("，,；;：: ")
        tail = re.split(r"[，,；;。.!?？]", text)[-1].strip()
        return tail if 0 < len(tail) <= 120 else ""

    @classmethod
    def _resource_label_from_addition(cls, addition: Dict[str, str]) -> str:
        reason = addition.get("User reason", "").strip()
        for prefix in ("这是一张", "这是一个", "该资源是", "这个是", "这是"):
            if reason.startswith(prefix):
                reason = reason[len(prefix) :].strip()
                break
        reason = reason.strip("。.!！ ")
        if reason:
            return reason[:80]
        source_name = addition.get("Source name", "").strip()
        return source_name or "相关资源"

    @classmethod
    def _resource_addition_fallback_sentence(
        cls,
        resource_uri: str,
        addition: Dict[str, str],
    ) -> str:
        label = cls._resource_label_from_addition(addition)
        return f"用户保存了[{label}]({resource_uri})。"

    @staticmethod
    def _finish_sentence(text: str) -> str:
        text = text.strip("，,；;：: ")
        if text.endswith(("。", ".", "！", "!", "？", "?")):
            return text
        return text + "。"

    def read_message_ranges(self, ranges_str: str) -> "MessageRange":
        """Parse ranges string like "0-10,50-60" or "7,9,11,13" and return combined MessageRange.

        If there's a gap between ranges (e.g., 0-10 and 50-60), add "..." as separator.
        Supports:
        - "0-10,50-60" - ranges
        - "7,9,11,13" - single indices
        - "0-10,15,20-25" - mixed
        """
        if not ranges_str:
            return MessageRange([])

        # 解析所有范围/索引
        ranges = []
        for part in ranges_str.split(","):
            part = part.strip()
            if not part:
                continue
            if "-" in part:
                start, end = part.split("-")
                ranges.append((int(start), int(end)))
            else:
                # 单个索引转为相同起止范围
                idx = int(part)
                ranges.append((idx, idx))

        if not ranges:
            return MessageRange([])

        # 按 start 排序
        ranges.sort(key=lambda x: x[0])

        # 合并连续/重叠的范围
        merged = [ranges[0]]
        for start, end in ranges[1:]:
            prev_start, prev_end = merged[-1]
            if start <= prev_end + 1:
                merged[-1] = (prev_start, max(prev_end, end))
            else:
                merged.append((start, end))

        # elements 是 List[List[Message]] - 每段连续消息是一个列表
        elements: List[List[Message]] = []
        for start, end in merged:
            # 兼容 LLM 提取的 range 越界情况
            if start < 0:
                start = 0
            if end >= len(self.messages):
                end = len(self.messages) - 1
            if start > end:
                continue
            range_msgs = self.messages[start : end + 1]
            elements.append(range_msgs)

        return MessageRange(elements, chunk_meta=self.chunk_meta)


class MessageRange:
    """Represents a range of messages for formatting."""

    def __init__(
        self,
        elements: List[List[Message]],
        chunk_meta: Optional[Dict[int, ChunkMeta]] = None,
    ):
        self.elements = elements
        self.chunk_meta = chunk_meta or {}

    def pretty_print(self) -> str:
        """Pretty print the message range with '...' separator between non-contiguous ranges."""
        result = []
        for i, msg_group in enumerate(self.elements):
            result.extend(self._format_contiguous_group(msg_group))
            if i < len(self.elements) - 1:
                result.append("...")
        return "\n".join(result)

    def _format_contiguous_group(self, msg_group: List[Message]) -> List[str]:
        formatted = []
        current_messages: List[Message] = []

        def flush_current() -> None:
            nonlocal current_messages
            if not current_messages:
                return
            content = self._format_merged_content(current_messages)
            # Tool-only messages have no chat text, but must keep their range indices.
            if content.strip():
                formatted.append(f"**{self._speaker_for(current_messages[0])}**: {content}")
            current_messages = []

        for msg in msg_group:
            if current_messages and not self._can_merge_messages(current_messages[-1], msg):
                flush_current()
            current_messages.append(msg)

        flush_current()
        return formatted

    @staticmethod
    def _speaker_for(message: Message) -> str:
        peer_id = getattr(message, "peer_id", None)
        return f"{message.role} [peer={peer_id}]" if peer_id else message.role

    def _can_merge_messages(self, previous: Message, current: Message) -> bool:
        previous_meta = self._chunk_meta_for(previous)
        current_meta = self._chunk_meta_for(current)
        if previous_meta is None or current_meta is None:
            return False
        # 身份比较独立于展示格式，避免同一 peer 的不同角色被合并。
        if (previous.role, getattr(previous, "peer_id", None)) != (
            current.role,
            getattr(current, "peer_id", None),
        ):
            return False
        return (
            previous_meta.source_message_id == current_meta.source_message_id
            and current_meta.chunk_index == previous_meta.chunk_index + 1
        )

    def _format_merged_content(self, messages: List[Message]) -> str:
        content = "".join((self._message_content(msg) or "") for msg in messages)
        if not messages or not self._contains_chunk_message(messages):
            return content

        first_chunk = self._chunk_meta_for(messages[0])
        if first_chunk is not None and first_chunk.chunk_index > 0:
            content = "..." + content.lstrip()
        last_chunk = self._chunk_meta_for(messages[-1])
        if last_chunk is not None and last_chunk.chunk_index < last_chunk.chunk_count - 1:
            content = content.rstrip() + "..."
        return content

    def _message_content(self, message: Message) -> str:
        texts: List[str] = []
        for part in getattr(message, "parts", []) or []:
            if isinstance(part, TextPart):
                texts.append(part.text or "")
        if texts:
            return "".join(texts)
        return getattr(message, "content", "") or ""

    def _contains_chunk_message(self, messages: List[Message]) -> bool:
        return any(self._chunk_meta_for(msg) is not None for msg in messages)

    def _chunk_meta_for(self, message: Message) -> Optional[ChunkMeta]:
        return self.chunk_meta.get(id(message))

    def _first_message_time(self) -> str | None:
        """获取第一条消息的时间（内部方法）"""
        for msg_group in self.elements:
            for msg in msg_group:
                if hasattr(msg, "created_at") and msg.created_at:
                    dt = parse_iso_datetime(msg.created_at)
                    return dt.strftime("%Y-%m-%d")
        return None

    def _first_message_time_with_weekday(self) -> str | None:
        """获取第一条消息的时间，带周几"""
        weekday_en = [
            "Monday",
            "Tuesday",
            "Wednesday",
            "Thursday",
            "Friday",
            "Saturday",
            "Sunday",
        ]
        for msg_group in self.elements:
            for msg in msg_group:
                if hasattr(msg, "created_at") and msg.created_at:
                    dt = parse_iso_datetime(msg.created_at)
                    weekday = weekday_en[dt.weekday()]
                    return f"{dt.strftime('%Y-%m-%d')} ({weekday})"
        return None


class MemoryUpdateResult:
    """Result of memory update operation."""

    def __init__(self):
        self.written_uris: List[str] = []
        self.edited_uris: List[str] = []
        self.deleted_uris: List[str] = []
        self.skipped_operations: List[SkippedMemoryOperation] = []
        self.errors: List[Tuple[str, Exception]] = []

    def add_written(self, uri: str) -> None:
        self.written_uris.append(uri)

    def add_edited(self, uri: str) -> None:
        self.edited_uris.append(uri)

    def add_deleted(self, uri: str) -> None:
        self.deleted_uris.append(uri)

    def add_error(self, uri: str, error: Exception) -> None:
        self.errors.append((uri, error))

    def add_skipped(self, operation: SkippedMemoryOperation) -> None:
        self.skipped_operations.append(operation)

    def summary(self) -> str:
        return (
            f"Written: {len(self.written_uris)}, "
            f"Edited: {len(self.edited_uris)}, "
            f"Deleted: {len(self.deleted_uris)}, "
            f"Errors: {len(self.errors)}"
        )


class MemoryReadError(Exception):
    """A fresh upsert read failed before this target could be written."""

    def __init__(self, uri: str, cause: Exception):
        super().__init__(f"Failed to refresh memory {uri}: {cause}")
        self.retryable = isinstance(
            cause,
            (TimeoutError, ConnectionError, AGFSConnectionError, AGFSTimeoutError, AGFSIoError),
        ) or (
            isinstance(cause, OSError)
            and cause.errno in {errno.EAGAIN, errno.EBUSY, errno.EINTR, errno.EIO}
        )


class MemoryUpdateError(Exception):
    """Report apply failures without treating a partial write as safe to replay."""

    def __init__(self, result: MemoryUpdateResult):
        self.result = result
        super().__init__(
            f"Memory update failed ({result.summary()}): "
            + "; ".join(f"{uri}: {error}" for uri, error in result.errors)
        )


def _same_batch_delete_conflict_key(uri: str) -> str:
    """Return a conservative key for detecting same-batch upsert/delete URI conflicts.

    Some local filesystems are case-insensitive.  Treat case-only URI variants as
    conflicting inside one apply batch so a loser delete cannot remove a winner
    upsert before vectorization.
    """

    return str(uri or "").rstrip("/").casefold()


class MemoryUpdater:
    """
    Applies MemoryOperations to storage.

    This is the system executor that directly applies the LLM's final output.
    No function calls are used for write/edit/delete - these are executed directly.
    """

    def __init__(
        self,
        registry: Optional[MemoryTypeRegistry] = None,
        vikingdb=None,
        transaction_handle: Any = None,
    ):
        """Create a memory updater with an optional pathlock transaction handle."""
        self._viking_fs = None
        self._registry = registry
        self._vikingdb = vikingdb
        self._transaction_handle = transaction_handle

    def _get_viking_fs(self):
        """Get or create VikingFS instance."""
        if self._viking_fs is None:
            self._viking_fs = get_viking_fs()
        return self._viking_fs

    @classmethod
    async def refresh_file_embedding(
        cls,
        *,
        viking_fs: Any,
        vikingdb: Any,
        uri: str,
        memory_type: Optional[str],
        ctx: RequestContext,
        strict: bool = False,
        ingest_options=None,
        write_embedding: EmbeddingWriter | None = None,
    ) -> bool:
        if not vikingdb or (
            write_embedding is None and not getattr(vikingdb, "has_queue_manager", False)
        ):
            return False
        try:
            from openviking.session.memory.memory_type_registry import get_default_registry

            result = MemoryUpdateResult()
            result.add_written(uri)
            updater = cls(registry=get_default_registry(), vikingdb=vikingdb)
            updater._viking_fs = viking_fs
            attempted = await updater._vectorize_memories(
                result,
                ctx,
                uri_memory_type_map={uri: memory_type} if memory_type else {},
                ingest_options=ingest_options,
                raise_on_enqueue_failure=True,
                write_embedding=write_embedding,
            )
            return attempted > 0
        except Exception:
            logger.info(
                "memory embedding refresh failed uri=%s",
                safe_uri_for_log(uri),
                extra={"degraded": True},
            )
            if strict:
                raise
            return False

    @staticmethod
    def memory_type_from_uri(uri: str) -> Optional[str]:
        parts = [part for part in VikingURI(uri).full_path.split("/") if part]
        try:
            memories_idx = parts.index("memories")
        except ValueError:
            return None
        if len(parts) <= memories_idx + 1:
            return None
        return parts[memories_idx + 1]

    @tracer()
    async def apply_operations(
        self,
        operations: ResolvedOperations,
        ctx: RequestContext,
        extract_context: ExtractContext = None,
        isolation_handler: MemoryIsolationHandler = None,
        search_tags_by_uri: Dict[str, List[str]] = None,
    ) -> MemoryUpdateResult:
        result = MemoryUpdateResult()
        viking_fs = self._get_viking_fs()

        if not viking_fs:
            logger.debug("memory operation failed stage=%s", "apply_operations")
            return result

        # Use provided registry or fall back to self._registry

        if not self._registry:
            raise ValueError("MemoryTypeRegistry is required for URI resolution")

        # Resolve all URIs first (pass extract_context for template rendering)
        tracer.info(f"[MemoryUpdater] applying operations, isolation_handler={isolation_handler}")

        if operations.has_errors():
            for error in operations.errors:
                result.add_error("unknown", ValueError(error))
            return result

        migration_errors = self._materialize_uri_migrations(operations)
        if migration_errors:
            for source_uri, error in migration_errors:
                result.add_error(source_uri, error)
            return result
        # Also guard resolved/replayed operations that bypass the extraction parser.
        mutation_uris = {uri for op in operations.upsert_operations for uri in op.uris}
        mutation_uris.update(file.uri for file in operations.delete_file_contents if file.uri)
        mutation_uris.update(operations.delete_replacements.values())
        for uri in sorted(mutation_uris):
            if is_static_agent_memory(uri):
                result.add_error(uri, ValueError(f"Automatic updates cannot modify {uri}"))
        if result.errors:
            return result
        directory_replacements = await self._validate_directory_replacements(
            operations, ctx, extract_context
        )
        self._skip_unverified_directory_replacements(operations, directory_replacements, result)
        migration_errors = await self._validate_uri_migrations(
            operations, ctx, directory_replacements
        )
        if migration_errors:
            for source_uri, error in migration_errors:
                result.add_error(source_uri, error)
            return result

        applicable_upserts: List[ResolvedOperation] = []
        has_unresolved_upserts = False
        for resolved_op in operations.upsert_operations:
            if resolved_op.uris:
                applicable_upserts.append(resolved_op)
                continue
            has_unresolved_upserts = True
            error_target = f"{resolved_op.memory_type}(page_id={resolved_op.page_id})"
            resolution_skip = getattr(resolved_op, "resolution_skip", None)
            if resolution_skip is not None:
                # Reporting-only: the operation remains unresolved, preserving
                # the legacy delete-suppression behavior for direct mixed batches.
                skipped = SkippedMemoryOperation(
                    memory_type=resolved_op.memory_type,
                    page_id=resolved_op.page_id,
                    reason_code=resolution_skip.reason_code,
                    reason=resolution_skip.reason,
                    source=resolved_op.source,
                )
                result.add_skipped(skipped)
                message = (
                    "Skipping memory operation by resolution policy: "
                    f"memory_type={resolved_op.memory_type} "
                    f"page_id={resolved_op.page_id} "
                    f"reason_code={resolution_skip.reason_code.value}"
                )
                if resolution_skip.reason_code in {
                    MemoryOperationSkipCode.INVALID_PEER_ID,
                    MemoryOperationSkipCode.INVALID_RANGES,
                    MemoryOperationSkipCode.PAGE_ID_TYPE_MISMATCH,
                }:
                    logger.debug(
                        "memory operation skipped by resolution policy error_code=%s",
                        resolution_skip.reason_code.value,
                    )
                else:
                    tracer.info(message)
                continue
            resolution_error = ValueError("Missing resolved URI")
            result.add_error(error_target, resolution_error)
            logger.debug("memory operation failed stage=%s", "apply_operations")

        uri_remap = dict(getattr(operations, "delete_replacements", {}) or {})
        split_replacements = detect_split_replacements(operations)
        replacement_targets = set(uri_remap.values())
        for targets in split_replacements.values():
            replacement_targets.update(targets)
        upsert_uri_keys = {
            _same_batch_delete_conflict_key(uri) for op in applicable_upserts for uri in op.uris
        }
        pure_delete_uris = {
            file.uri
            for file in operations.delete_file_contents
            if file.uri not in uri_remap
            and file.uri not in split_replacements
            and _same_batch_delete_conflict_key(file.uri) not in upsert_uri_keys
            and not has_unresolved_upserts
        }
        original_links = [
            link
            for link in operations.resolved_links
            if link.from_uri not in pure_delete_uris and link.to_uri not in pure_delete_uris
        ]
        operations.resolved_links = fan_out_stored_links(
            remap_stored_links(original_links, uri_remap),
            split_replacements,
        )

        # Reuse the endpoint reads needed for link writes, before attaching new
        # backlinks to upserts. Missing memories must not leave one-sided links.
        link_file_contents: Dict[str, MemoryFile] = {}
        unavailable_link_uris: set[str] = set()
        planned_upsert_uris = {uri for op in applicable_upserts for uri in op.uris}
        for uri in {
            uri for link in operations.resolved_links for uri in (link.from_uri, link.to_uri)
        } - planned_upsert_uris:
            if context_type_for_uri(uri) != "memory":
                continue
            try:
                content = await viking_fs.read_file(uri, ctx=ctx)
                if content:
                    link_file_contents[uri] = MemoryFileUtils.read(content, uri=uri)
                    continue
            except (NotFoundError, FileNotFoundError):
                pass
            except Exception as exc:
                result.add_error(uri, exc)
            unavailable_link_uris.add(uri)
            logger.debug("memory links skipped; target unavailable uri=%s", safe_uri_for_log(uri))
        original_links = [
            link
            for link in original_links
            if link.from_uri not in unavailable_link_uris
            and link.to_uri not in unavailable_link_uris
        ]
        operations.resolved_links = [
            link
            for link in operations.resolved_links
            if link.from_uri not in unavailable_link_uris
            and link.to_uri not in unavailable_link_uris
        ]
        for op in applicable_upserts:
            if "case_uris" in op.memory_fields:
                op.memory_fields["case_uris"] = [
                    uri for uri in op.memory_fields["case_uris"] if uri not in unavailable_link_uris
                ]

        # Distribute resolved_links to corresponding upsert operations
        self._distribute_links_to_operations(operations)

        from openviking.observability.reporting.facts import bind_memory_type

        uri_memory_type_map = {}
        for resolved_op in applicable_upserts:
            add_result = (
                result.add_edited
                if resolved_op.is_edit() and not self._is_uri_migration(resolved_op)
                else result.add_written
            )
            for uri in resolved_op.uris:
                try:
                    with bind_memory_type(
                        resolved_op.memory_type,
                        task_id=getattr(resolved_op.source, "task_id", None),
                        source_task_ids=getattr(resolved_op.source, "task_ids", None),
                    ):
                        await self._apply_upsert(
                            resolved_op.model_copy(update={"uris": [uri]}),
                            ctx,
                            extract_context=extract_context,
                            lease_ref=self._transaction_handle,
                            uri_remap=uri_remap,
                            strict_content_merge=uri in replacement_targets,
                        )
                    add_result(uri)
                    uri_memory_type_map[uri] = resolved_op.memory_type
                except Exception as e:
                    logger.debug(
                        "memory operation failed stage=%s error_type=%s",
                        "apply_operations",
                        type(e).__name__,
                        extra={"error_type": type(e).__name__},
                    )
                    result.add_error(uri, e)

        failed_upsert_uris = {uri for uri, _error in result.errors}
        active_uri_remap = {
            source_uri: target_uri
            for source_uri, target_uri in uri_remap.items()
            if target_uri not in failed_upsert_uris
        }
        invalid_replacement_sources = await self._invalid_replacement_sources(
            active_uri_remap,
            directory_replacements=directory_replacements,
            planned_upsert_uris=planned_upsert_uris,
            successful_upsert_uris=set(result.written_uris + result.edited_uris),
            scheduled_delete_uris={
                file.uri for file in operations.delete_file_contents if file.uri
            },
            result=result,
            ctx=ctx,
        )
        active_uri_remap = {
            source_uri: target_uri
            for source_uri, target_uri in active_uri_remap.items()
            if source_uri not in invalid_replacement_sources
        }
        operations.delete_replacements = active_uri_remap
        # Each split target may contain a different fact. Keep the source if
        # any target failed, even when the other writes succeeded.
        active_split_replacements = {
            source_uri: targets
            for source_uri, targets in split_replacements.items()
            if failed_upsert_uris.isdisjoint(targets)
        }
        failed_split_sources = set(split_replacements) - set(active_split_replacements)
        upserted_uris = set(result.written_uris + result.edited_uris)
        upserts_by_case_key: dict[str, set[str]] = {}
        for uri in upserted_uris:
            upserts_by_case_key.setdefault(_same_batch_delete_conflict_key(uri), set()).add(uri)
        operations.resolved_links = fan_out_stored_links(
            remap_stored_links(original_links, active_uri_remap),
            active_split_replacements,
        )
        link_migration_failed = not await self._inherit_deleted_link_relations(
            operations,
            result,
            ctx,
            lease_ref=self._transaction_handle,
            split_replacements=active_split_replacements,
            pure_delete_uris=pure_delete_uris,
        )
        # Computed before the reset below: on failure every source whose
        # migration was scheduled must skip its delete.
        failed_link_migration_sources = (
            set(active_uri_remap)
            | set(active_split_replacements)
            | pure_delete_uris
            | failed_split_sources
            if link_migration_failed
            else failed_split_sources
        )
        if link_migration_failed:
            active_uri_remap = {}
            active_split_replacements = {}
            operations.delete_replacements = {}
            operations.resolved_links = original_links

        # Apply delete operations (delete_file_contents is List[MemoryFile])
        # Skip deletes whose URI was just written in the same batch — this happens when the
        # LLM issues a Replace with the same experience_name (delete old + create same-name new),
        # which is semantically an Update. Executing the delete would remove the just-written file.
        for file_content in operations.delete_file_contents:
            delete_uri = file_content.uri
            if has_unresolved_upserts:
                delete_error = ValueError(
                    "Skipped delete because batch contains unresolved upsert URIs"
                )
                result.add_error(delete_uri, delete_error)
                logger.debug("memory operation failed stage=%s", "apply_operations")
                continue
            if delete_uri in failed_upsert_uris:
                continue
            if delete_uri in invalid_replacement_sources:
                continue
            if delete_uri in failed_link_migration_sources:
                delete_error = ValueError("Skipped delete because link migration did not complete")
                result.add_error(delete_uri, delete_error)
                logger.debug("memory operation failed stage=%s", "apply_operations")
                continue
            replacement_uri = uri_remap.get(delete_uri)
            if replacement_uri in failed_upsert_uris:
                delete_error = ValueError(
                    f"Skipped delete because replacement write failed: {replacement_uri}"
                )
                result.add_error(delete_uri, delete_error)
                logger.debug("memory operation failed stage=%s", "apply_operations")
                continue
            if delete_uri in upserted_uris:
                tracer.info(
                    f"[apply_operations] skipping delete for {delete_uri}: "
                    "URI was upserted in the same batch (Replace-with-same-name treated as Update)"
                )
                continue
            case_conflicts = upserts_by_case_key.get(_same_batch_delete_conflict_key(delete_uri))
            if case_conflicts and (
                (delete_uri, replacement_uri) not in directory_replacements
                or case_conflicts != {replacement_uri}
            ):
                tracer.info(
                    f"[apply_operations] skipping delete for {delete_uri}: "
                    "URI case-conflicts with an upserted URI in the same batch"
                )
                continue
            try:
                await self._apply_delete(delete_uri, ctx, lease_ref=self._transaction_handle)
                result.add_deleted(delete_uri)
            except Exception as e:
                logger.debug(
                    "memory operation failed stage=%s error_type=%s",
                    "apply_operations",
                    type(e).__name__,
                    extra={"error_type": type(e).__name__},
                )
                result.add_error(delete_uri, e)

        await self._sync_resource_refs_for_result(result, ctx, lease_ref=self._transaction_handle)

        # Vectorize written and edited memories
        # Merge caller-supplied transient tags with per-operation search_tags
        # (e.g. event-memory custom scalars) so both reach vectorization.
        effective_search_tags_by_uri = _collect_search_tags_by_uri(operations, search_tags_by_uri)
        for uri in result.written_uris + result.edited_uris:
            memory_type = uri_memory_type_map.get(uri)
            if memory_type:
                effective_search_tags_by_uri[uri] = merge_search_tags(
                    effective_search_tags_by_uri.get(uri), [f"memory_type={memory_type}"]
                )
        await self._vectorize_memories(
            result,
            ctx,
            extract_context=extract_context,
            uri_memory_type_map=uri_memory_type_map,
            search_tags_by_uri=effective_search_tags_by_uri,
        )

        # Apply links to endpoint files not covered by upsert_operations
        if operations.resolved_links:
            # Publish relations only to successfully persisted, live endpoints.
            unavailable_uris = failed_upsert_uris | (pure_delete_uris & set(result.deleted_uris))
            operations.resolved_links = [
                link
                for link in operations.resolved_links
                if link.from_uri not in unavailable_uris and link.to_uri not in unavailable_uris
            ]
            await self._apply_links_to_existing_files(
                operations.resolved_links,
                result,
                ctx,
                deleted_uris=set(result.deleted_uris),
                lease_ref=self._transaction_handle,
                upserted_uris=upserted_uris,
                read_file_contents={
                    uri: memory_file
                    for uri, memory_file in link_file_contents.items()
                    if uri not in result.edited_uris
                }
                if self._transaction_handle is not None
                else None,
            )

        # Referential-integrity guard (issue #5904): after apply, no in-batch
        # link may still reference a URI this batch deleted. 1:1 replacements
        # and N-way splits are migrated above; anything left over is surfaced
        # to the caller instead of silently returning errors=[].
        deleted_uris = set(result.deleted_uris)
        dangling_uris = sorted(
            {
                uri
                for link in operations.resolved_links
                for uri in (link.from_uri, link.to_uri)
                if uri in deleted_uris
            }
        )
        for uri in dangling_uris:
            result.add_error(
                uri,
                ValueError(
                    "Deleted memory is still referenced by in-batch links after apply; "
                    "its links/backlinks were not fully migrated"
                ),
            )

        (logger.info if result.errors or result.skipped_operations else logger.debug)(
            "memory operations applied written=%d edited=%d deleted=%d failed=%d skipped=%d",
            len(result.written_uris),
            len(result.edited_uris),
            len(result.deleted_uris),
            len(result.errors),
            len(result.skipped_operations),
            extra={
                "failed": len(result.errors),
                "skipped": len(result.skipped_operations),
                "degraded": bool(result.errors or result.skipped_operations),
            },
        )

        changed_uris = uri_memory_type_map.keys() | deleted_uris
        if changed_uris:
            await self._submit_directory_changes(changed_uris, ctx)
        return result

    async def _submit_directory_changes(self, changed_uris: set[str], ctx: RequestContext) -> None:
        from openviking.storage.queuefs.semantic_ops.directory_refresh import (
            enqueue_directory_refresh,
        )

        directories = {}
        for uri in changed_uris:
            directory = uri.rsplit("/", 1)[0]
            directories[directory] = directories.get(directory, 0) + 1
        for directory, count in directories.items():
            await enqueue_directory_refresh(directory, count, ctx=ctx)

    async def _invalid_replacement_sources(
        self,
        uri_remap: Dict[str, str],
        *,
        directory_replacements: set[tuple[str, str]],
        planned_upsert_uris: set[str],
        successful_upsert_uris: set[str],
        scheduled_delete_uris: set[str],
        result: MemoryUpdateResult,
        ctx: RequestContext,
    ) -> set[str]:
        """Return replacement sources whose final target is cyclic or unavailable."""
        invalid_sources: set[str] = set()
        checked_targets: Dict[str, Exception | None] = {}
        viking_fs = self._get_viking_fs()
        for source_uri in uri_remap:
            target_uri = _resolve_replacement_uri(source_uri, uri_remap)
            if not target_uri or target_uri == source_uri:
                error = ConflictError(
                    f"Memory replacement cycle detected for {source_uri}",
                    resource=source_uri,
                )
                result.add_error(source_uri, error)
                invalid_sources.add(source_uri)
                continue
            directory_replacement = (source_uri, target_uri) in directory_replacements
            if (
                directory_replacement
                and target_uri in planned_upsert_uris
                and target_uri not in successful_upsert_uris
            ):
                result.add_error(
                    source_uri,
                    ConflictError("Directory replacement was not written", resource=target_uri),
                )
                invalid_sources.add(source_uri)
                continue
            if not directory_replacement and _same_batch_delete_conflict_key(
                source_uri
            ) == _same_batch_delete_conflict_key(target_uri):
                error = ConflictError(
                    "Case-only memory replacement URIs are not portable; choose a distinct "
                    f"target name: {source_uri} -> {target_uri}",
                    resource=target_uri,
                )
                result.add_error(source_uri, error)
                invalid_sources.add(source_uri)
                continue
            if target_uri in successful_upsert_uris:
                continue
            if target_uri in scheduled_delete_uris:
                error = ConflictError(
                    f"Memory replacement target is also scheduled for deletion: {target_uri}",
                    resource=target_uri,
                )
                result.add_error(source_uri, error)
                invalid_sources.add(source_uri)
                continue
            if target_uri not in checked_targets:
                try:
                    await viking_fs.read_file(target_uri, ctx=ctx)
                    checked_targets[target_uri] = None
                except (NotFoundError, FileNotFoundError):
                    checked_targets[target_uri] = NotFoundError(target_uri, "replacement memory")
                except Exception as exc:
                    checked_targets[target_uri] = exc
            target_error = checked_targets[target_uri]
            if target_error is None:
                continue
            result.add_error(source_uri, target_error)
            invalid_sources.add(source_uri)
        return invalid_sources

    @staticmethod
    def _is_uri_migration(operation: ResolvedOperation) -> bool:
        old_file = operation.old_memory_file_content
        return bool(
            old_file
            and old_file.uri
            and operation.uris
            and any(uri != old_file.uri for uri in operation.uris)
        )

    async def _validate_directory_replacements(
        self,
        operations: ResolvedOperations,
        ctx: RequestContext,
        extract_context: ExtractContext | None,
    ) -> set[tuple[str, str]]:
        """Verify replacements for case-only directory merges."""
        if self._transaction_handle is None:
            return set()
        plans = {
            plan.source_uri: plan
            for plan in operations.directory_merges
            if plan.is_case_only_merge and plan._status == "pending"
        }
        if not plans or not operations.delete_replacements:
            return set()
        renames = {
            plan.source_uri: plan.target_uri
            for plan in operations.directory_merges
            if plan.operation == "rename" and plan._status == "pending"
        }
        upserts: dict[str, list[ResolvedOperation]] = {}
        for op in operations.upsert_operations:
            for uri in op.uris:
                upserts.setdefault(uri, []).append(op)
        deletes = {card.uri: card for card in operations.delete_file_contents}
        fs = self._get_viking_fs()
        listed_roots: dict[str, dict[str, bool]] = {}
        verified: set[tuple[str, str]] = set()
        for source, target in operations.delete_replacements.items():
            source_dir, _, filename = source.rpartition("/")
            target_dir, _, target_filename = target.rpartition("/")
            plan = plans.get(source_dir)
            target_upserts = upserts.get(target, ())
            if (
                plan is None
                or source not in deletes
                or source in upserts
                or target in deletes
                or len(target_upserts) > 1
                or filename.casefold() != target_filename.casefold()
            ):
                continue
            chained = target_dir != plan.target_uri
            if chained and renames.get(plan.target_uri) != target_dir:
                continue
            schema = self._registry.get(plan.memory_type)
            if schema is None:
                continue
            op = target_upserts[0] if target_upserts else None
            observed_target = plan._replacement_targets.get(source)
            source_moves = False
            if op is not None:
                old = op.old_memory_file_content
                if op.memory_type != plan.memory_type or old is None:
                    continue
                source_moves = op.directory_migration and old.uri == source
                if not source_moves:
                    if chained and not op.directory_migration:
                        continue
                    if observed_target is None:
                        if chained:
                            continue
                        observed_target = old
                    elif (
                        old.uri != observed_target.uri
                        or old.to_metadata() != observed_target.to_metadata()
                    ):
                        continue
            elif chained:
                continue
            if not source_moves:
                observed_uri = observed_target.uri if observed_target else None
                if not observed_uri:
                    continue
                observed_parent, _, observed_name = observed_uri.rpartition("/")
                if (
                    observed_parent != plan.target_uri
                    or observed_name.casefold() != filename.casefold()
                    or (not chained and observed_uri != target)
                ):
                    continue
            root, _, source_name = source_dir.rpartition("/")
            target_name = plan.target_uri.rsplit("/", 1)[-1]
            user_space = root.partition("/memories/")[0].removeprefix("viking://user/")
            try:
                if root not in listed_roots:
                    # stat() on both spellings is insufficient on case-insensitive storage.
                    listed_roots[root] = await memory_directory_entries(fs, root, ctx)
                if not (
                    listed_roots[root].get(source_name) and listed_roots[root].get(target_name)
                ):
                    continue
                source_card = MemoryFileUtils.read(await fs.read_file(source, ctx=ctx), uri=source)
                if (
                    not memory_matches_uri_ignoring_case(
                        source_card, schema, user_space, extract_context
                    )
                    or source_card.to_metadata() != deletes[source].to_metadata()
                ):
                    continue
                if source_moves:
                    if source_card.to_metadata() != op.old_memory_file_content.to_metadata():
                        continue
                    updates = schema.directory_identity_updates(target_dir.rsplit("/", 1)[-1])
                    fields = source_card.extra_fields | {
                        name: op.memory_fields[name] for name in updates if name in op.memory_fields
                    }
                    if generate_uri(schema, fields, user_space, extract_context) != target:
                        continue
                    try:
                        if await fs.read_file(target, ctx=ctx) is not None:
                            continue
                    except (NotFoundError, FileNotFoundError):
                        # A missing destination card is expected when moving the source.
                        pass
                else:
                    target_card = MemoryFileUtils.read(
                        await fs.read_file(observed_uri, ctx=ctx), uri=observed_uri
                    )
                    if (
                        not memory_matches_uri_ignoring_case(
                            target_card, schema, user_space, extract_context
                        )
                        or target_card.to_metadata() != observed_target.to_metadata()
                    ):
                        continue
            except Exception as exc:
                logger.debug("Could not verify directory merge paths: %s", type(exc).__name__)
                continue
            verified.add((source, target))
        return verified

    def _skip_unverified_directory_replacements(
        self,
        operations: ResolvedOperations,
        verified: set[tuple[str, str]],
        result: MemoryUpdateResult,
    ) -> None:
        """Keep unsafe source cards without rejecting unrelated writes in this batch."""
        plans = {
            plan.source_uri: plan for plan in operations.directory_merges if plan.is_case_only_merge
        }
        if not plans:
            return
        renames = {
            plan.source_uri: plan.target_uri
            for plan in operations.directory_merges
            if plan.operation == "rename"
        }
        rejected_sources: set[str] = set()
        rejected_targets: set[str] = set()
        for file in operations.delete_file_contents:
            source = file.uri
            plan = plans.get((source or "").rpartition("/")[0])
            if plan is None:
                continue
            target = operations.delete_replacements.get(source)
            if (source, target) in verified:
                continue
            rejected_sources.add(source)
            if target and target.rpartition("/")[0] in {
                plan.target_uri,
                renames.get(plan.target_uri),
            }:
                rejected_targets.add(target)
        if not rejected_sources:
            return

        kept_upserts = []
        skipped_write_uris: set[str] = set()
        for op in operations.upsert_operations:
            old_uri = op.old_memory_file_content.uri if op.old_memory_file_content else None
            if old_uri and (
                (old_uri in rejected_sources and self._is_uri_migration(op))
                or (
                    len(op.uris) == 1
                    and op.uris[0] in rejected_targets
                    and (op.directory_migration or op.uris[0] == old_uri)
                )
            ):
                skipped_write_uris.update(op.uris)
                if self._is_uri_migration(op):
                    rejected_sources.add(old_uri)
            else:
                kept_upserts.append(op)
        operations.upsert_operations = kept_upserts

        # A skipped target edit may have been shared by several replacement sources.
        rejected_sources.update(
            source for source, target in verified if target in skipped_write_uris
        )
        verified.difference_update({pair for pair in verified if pair[0] in rejected_sources})
        kept_deletes = []
        for file in operations.delete_file_contents:
            if file.uri not in rejected_sources:
                kept_deletes.append(file)
                continue
            operations.delete_replacements.pop(file.uri, None)
            result.add_skipped(
                SkippedMemoryOperation(
                    memory_type=file.memory_type or "unknown",
                    uri=file.uri,
                    reason_code=MemoryOperationSkipCode.DIRECTORY_REPLACEMENT_UNVERIFIED,
                    reason="Directory merge replacement could not be verified",
                )
            )
        operations.delete_file_contents = kept_deletes

    @classmethod
    def _materialize_uri_migrations(
        cls,
        operations: ResolvedOperations,
    ) -> List[Tuple[str, Exception]]:
        """Translate an update whose URI changed into write-new/delete-old semantics."""
        errors: List[Tuple[str, Exception]] = []
        migration_ops = [
            operation
            for operation in operations.upsert_operations
            if cls._is_uri_migration(operation)
        ]
        if migration_ops and any(
            len(operation.uris) != 1
            or not operation.old_memory_file_content
            or not operation.old_memory_file_content.uri
            for operation in migration_ops
        ):
            return [
                (
                    operation.old_memory_file_content.uri,
                    ValueError("URI migration requires exactly one source and one target URI"),
                )
                for operation in migration_ops
            ]
        delete_files = {file.uri: file for file in operations.delete_file_contents if file.uri}
        replacements = dict(getattr(operations, "delete_replacements", {}) or {})
        for operation in migration_ops:
            old_file = operation.old_memory_file_content
            source_uri = old_file.uri
            target_uri = operation.uris[0]
            explicit_target = replacements.get(source_uri)
            if explicit_target and explicit_target != target_uri:
                errors.append(
                    (
                        source_uri,
                        ConflictError(
                            "Memory rename conflicts with an explicit replacement: "
                            f"{source_uri} -> {target_uri} (replacement={explicit_target})",
                            resource=source_uri,
                        ),
                    )
                )
                continue
            delete_files.setdefault(source_uri, old_file)
            replacements[source_uri] = target_uri
        operations.delete_file_contents = list(delete_files.values())
        operations.delete_replacements = replacements
        return errors

    async def _validate_uri_migrations(
        self,
        operations: ResolvedOperations,
        ctx: RequestContext,
        directory_replacements: set[tuple[str, str]],
    ) -> List[Tuple[str, Exception]]:
        """Reject implicit renames whose destination is already occupied."""
        migrations: List[Tuple[str, str]] = []
        upsert_targets: Dict[str, int] = {}
        for operation in operations.upsert_operations:
            for target_uri in operation.uris:
                upsert_targets[target_uri] = upsert_targets.get(target_uri, 0) + 1
        for operation in operations.upsert_operations:
            old_file = operation.old_memory_file_content
            if old_file is None or not old_file.uri:
                continue
            migrations.extend(
                (old_file.uri, target_uri)
                for target_uri in operation.uris
                if target_uri != old_file.uri
            )
        if not migrations:
            return []

        errors: List[Tuple[str, Exception]] = []
        seen_targets: Dict[str, str] = {}
        viking_fs = self._get_viking_fs()
        for source_uri, target_uri in migrations:
            if (
                _same_batch_delete_conflict_key(source_uri)
                == _same_batch_delete_conflict_key(target_uri)
                and (source_uri, target_uri) not in directory_replacements
            ):
                errors.append(
                    (
                        source_uri,
                        ConflictError(
                            "Case-only memory URI renames are not portable; choose a distinct "
                            f"target name: {source_uri} -> {target_uri}",
                            resource=target_uri,
                        ),
                    )
                )
                continue
            if upsert_targets.get(target_uri, 0) > 1:
                errors.append(
                    (
                        source_uri,
                        ConflictError(
                            f"Multiple memory operations target rename URI: {target_uri}",
                            resource=target_uri,
                        ),
                    )
                )
                continue
            previous_source = seen_targets.setdefault(target_uri, source_uri)
            if previous_source != source_uri:
                errors.append(
                    (
                        source_uri,
                        ConflictError(
                            f"Multiple memories cannot be renamed to the same URI: {target_uri}",
                            resource=target_uri,
                        ),
                    )
                )
                continue
            if (source_uri, target_uri) in directory_replacements:
                # The locked directory preflight already checked the destination.
                continue
            try:
                content = await viking_fs.read_file(target_uri, ctx=ctx)
            except (NotFoundError, FileNotFoundError):
                continue
            except Exception as exc:
                errors.append((source_uri, exc))
                continue
            if content is not None:
                errors.append(
                    (
                        source_uri,
                        ConflictError(
                            "Memory rename target already exists; read both memories, update "
                            "the canonical target, then delete the source with replacement: "
                            f"{source_uri} -> {target_uri}",
                            resource=target_uri,
                        ),
                    )
                )
        return errors

    async def _sync_resource_refs_for_result(
        self,
        result: MemoryUpdateResult,
        ctx: RequestContext,
        lease_ref: Any = None,
    ) -> None:
        """Synchronize resource refs for memory files touched by session extraction."""
        viking_fs = self._get_viking_fs()
        deleted_uris = set(result.deleted_uris)
        for uri in dict.fromkeys(result.written_uris + result.edited_uris):
            if (
                uri in deleted_uris
                or uri.endswith("/.overview.md")
                or uri.endswith("/.abstract.md")
            ):
                continue
            try:
                raw = await viking_fs.read_file(uri, ctx=ctx)
                mf = MemoryFileUtils.read(raw, uri=uri)
                changed = sync_memory_resource_refs(
                    mf,
                    source=RESOURCE_REF_SOURCE_SESSION_COMMIT,
                )
                if changed:
                    await viking_fs.write_file(
                        uri,
                        MemoryFileUtils.write(mf),
                        ctx=ctx,
                        lease_ref=lease_ref,
                    )
            except Exception as exc:
                logger.info(
                    "resource reference synchronization failed uri=%s error_type=%s",
                    safe_uri_for_log(uri),
                    type(exc).__name__,
                    extra={"degraded": True, "error_type": type(exc).__name__},
                )

    async def _apply_upsert(
        self,
        resolved_op: ResolvedOperation,
        ctx: RequestContext,
        extract_context: Any = None,
        lease_ref: Any = None,
        uri_remap: Optional[Dict[str, str]] = None,
        strict_content_merge: bool = False,
    ):
        """Apply upsert operation from a flat model."""
        viking_fs = self._get_viking_fs()

        async def read_fresh_memory(uri: str):
            try:
                return await viking_fs.read_file(uri, ctx=ctx)
            except (ConflictError, NotFoundError, FileNotFoundError):
                raise
            except Exception as exc:
                raise MemoryReadError(uri, exc) from exc

        memory_type = resolved_op.memory_type
        schema = self._registry.get(memory_type)
        # Process each URI independently
        for uri in resolved_op.uris:
            source_content = resolved_op.old_memory_file_content
            is_uri_migration = bool(
                source_content and source_content.uri and source_content.uri != uri
            )
            # Always read from disk first to get the latest content,
            # so consecutive patches to the same URI see each other's changes.
            old_content: Optional[MemoryFile] = None
            try:
                content = await retry_async(
                    lambda uri=uri: read_fresh_memory(uri),
                    max_retries=1,
                    base_delay=0.1,
                    max_delay=0.3,
                    jitter=False,
                    is_retryable=lambda error: (
                        isinstance(error, MemoryReadError) and error.retryable
                    ),
                    logger=logger,
                    operation_name=f"fresh memory read {uri}",
                )
                if is_uri_migration:
                    raise ConflictError(
                        f"Memory rename target already exists: {uri}",
                        resource=uri,
                    )
                if content:
                    old_content = MemoryFileUtils.read(content, uri=uri)
            except (NotFoundError, FileNotFoundError):
                # File doesn't exist yet, that's okay
                pass
            if is_uri_migration:
                try:
                    source_raw = await viking_fs.read_file(source_content.uri, ctx=ctx)
                    old_content = MemoryFileUtils.read(source_raw, uri=source_content.uri)
                except (NotFoundError, FileNotFoundError):
                    raise ConflictError(
                        f"Memory rename source no longer exists: {source_content.uri}",
                        resource=source_content.uri,
                    ) from None
            # Reuse the prefetched source only when no content was found.
            if old_content is None:
                old_content = source_content

            metadata: Dict[str, Any] = {}
            if is_uri_migration:
                from openviking.session.memory.utils.link_renderer import LinkRenderer

                metadata.update(old_content.extra_fields)
                metadata["content"] = LinkRenderer.strip_managed_links(
                    old_content.content,
                    old_content.uri,
                    old_content.links,
                )
            metadata.update(resolved_op.memory_fields)
            directory_migration = is_uri_migration and resolved_op.directory_migration
            directory_identity = (
                schema.directory_identity_updates(uri.rsplit("/", 2)[1])
                if directory_migration
                else {}
            )
            source = getattr(resolved_op, "source", None)
            source_extraction_id = getattr(source, "extraction_id", None) if source else None
            if source_extraction_id:
                metadata["source_extraction_id"] = str(source_extraction_id)
            source_trace_id = _operation_trace_id(resolved_op)
            if source_trace_id:
                metadata["last_update_trace_id"] = source_trace_id
            # Process fields defined in schema (apply merge_op)
            for field in schema.fields:
                if field.name in resolved_op.memory_fields:
                    patch_value = resolved_op.memory_fields[field.name]
                    if (
                        field.name in directory_identity
                        and patch_value == directory_identity[field.name]
                    ):
                        # Directory migration sets the identity field to the verified folder name.
                        continue
                    # Get current value for this URI
                    if old_content is None:
                        current_value = None
                    else:
                        if field.name == "content":
                            current_value = old_content.plain_content()
                        else:
                            current_value = old_content.extra_fields.get(field.name)
                    # Use merge_op to process field value
                    merge_op = MergeOpFactory.from_field(field)
                    strict_body = strict_content_merge and field.name == "content"
                    if strict_body and current_value is not None and schema.has_patch_body():
                        if isinstance(patch_value, dict):
                            patch_value = StrPatch.model_validate(patch_value)
                        if isinstance(patch_value, StrPatch) and (
                            not patch_value.blocks or any(not b.search for b in patch_value.blocks)
                        ):
                            raise ValueError(
                                "Replacement of an existing body requires a search target"
                            )
                        if patch_value is None or patch_value == "":
                            raise ValueError("Replacement body must not be empty")
                    try:
                        new_value = await merge_op.apply(current_value, patch_value)
                    except Exception as e:
                        # A failed replacement must not authorize deleting its source.
                        if strict_body or (
                            isinstance(e, UnsafeDeletionError)
                            and field.name == "content"
                            and schema.has_patch_body()
                        ):
                            raise
                        tracer.info(
                            f"[memory_updater] Skipping field update after merge_op failure: uri={uri}, field={field.name}, error={e}"
                        )
                        if current_value is None:
                            metadata.pop(field.name, None)
                        else:
                            metadata[field.name] = current_value
                        continue
                    metadata[field.name] = new_value

            # Preserve fields omitted by the update, including system-managed metadata.
            if old_content and old_content.extra_fields:
                for key, val in old_content.extra_fields.items():
                    if (
                        key not in {"content", "memory_type"}
                        and key not in resolved_op.memory_fields
                        and key not in metadata
                        and val is not None
                    ):
                        metadata[key] = val

            metadata["version"] = next_memory_version(old_content)
            metadata["memory_type"] = memory_type
            if memory_type == "events" and metadata.get("no_conversation_source") is True:
                # Replayed operations can bypass URI resolution; never render or store their ranges.
                metadata["ranges"] = ""

            # Handle links/backlinks fields: merge with existing
            incoming_links_by_uri = getattr(resolved_op, "_incoming_links_by_uri", {})
            incoming_backlinks_by_uri = getattr(resolved_op, "_incoming_backlinks_by_uri", {})
            incoming_links = incoming_links_by_uri.get(uri, [])
            incoming_backlinks = incoming_backlinks_by_uri.get(uri, [])
            has_existing_links = old_content is not None
            if (
                incoming_links
                or incoming_backlinks
                or (has_existing_links and old_content.links)
                or (has_existing_links and old_content.backlinks)
            ):
                from openviking.session.memory.merge_op.link_merge import merge_links

                # Other cards in a directory may still fail to move. Rewrite their
                # endpoints only when this batch has determined the successful moves.
                link_remap = {source_content.uri: uri} if directory_migration else uri_remap or {}

                # Merge links
                existing_links = old_content.links if has_existing_links else []
                if is_uri_migration:
                    existing_links = [_remap_link_dict(link, link_remap) for link in existing_links]
                if incoming_links:
                    merged_links = merge_links(
                        existing_links,
                        [link.model_dump() for link in incoming_links],
                    )
                    metadata["links"] = merged_links
                elif existing_links:
                    metadata["links"] = existing_links

                # Merge backlinks
                existing_backlinks = old_content.backlinks if has_existing_links else []
                if is_uri_migration:
                    existing_backlinks = [
                        _remap_link_dict(link, link_remap) for link in existing_backlinks
                    ]
                if incoming_backlinks:
                    merged_backlinks = merge_links(
                        existing_backlinks,
                        [link.model_dump() for link in incoming_backlinks],
                    )
                    metadata["backlinks"] = merged_backlinks
                elif existing_backlinks:
                    metadata["backlinks"] = existing_backlinks

            mf = MemoryFile.from_parsed(uri=uri, parsed=metadata)
            # A replacement must carry content even when the target is brand new.
            # For ordinary edits, check against the fresh read after merging.
            if (
                not mf.content.strip()
                and schema.has_patch_body()
                and (strict_content_merge or (old_content and old_content.plain_content().strip()))
            ):
                raise ValueError("Refusing to replace existing memory with an empty body")
            new_full_content = MemoryFileUtils.write(
                mf,
                content_template=(
                    None
                    if directory_migration and "content" not in resolved_op.memory_fields
                    else schema.content_template
                ),
                account_content_template_type=(
                    schema.memory_type if schema._account_content_template else None
                ),
                extract_context=extract_context,
            )
            await viking_fs.write_file(
                uri,
                new_full_content,
                ctx=ctx,
                lease_ref=lease_ref,
            )

    def _distribute_links_to_operations(self, operations: ResolvedOperations) -> None:
        """Distribute resolved_links to corresponding upsert operations by URI.

        Links go into from_uri's "links" field; backlinks go into to_uri's "backlinks" field.
        """
        # Collect all URIs that will be upserted
        upserted_uris = set()
        for op in operations.upsert_operations:
            op._incoming_links_by_uri = {uri: [] for uri in op.uris}
            op._incoming_backlinks_by_uri = {uri: [] for uri in op.uris}
            for uri in op.uris:
                upserted_uris.add(uri)

        # Attach links to their corresponding upsert operations
        for link in operations.resolved_links:
            # Forward link -> stored in from_uri's "links"
            if link.from_uri in upserted_uris:
                for op in operations.upsert_operations:
                    if link.from_uri in op.uris:
                        op._incoming_links_by_uri[link.from_uri].append(link)
                        break
            # Backlink -> stored in to_uri's "backlinks"
            if link.to_uri in upserted_uris:
                for op in operations.upsert_operations:
                    if link.to_uri in op.uris:
                        op._incoming_backlinks_by_uri[link.to_uri].append(link)
                        break

    async def _apply_links_to_existing_files(
        self,
        resolved_links: List[StoredLink],
        result: MemoryUpdateResult,
        ctx: RequestContext,
        deleted_uris: Optional[set[str]] = None,
        lease_ref: Any = None,
        upserted_uris: Optional[set[str]] = None,
        read_file_contents: Optional[Dict[str, MemoryFile]] = None,
    ) -> None:
        """Apply links to endpoint files that are NOT in the current upsert batch."""
        viking_fs = self._get_viking_fs()
        if not viking_fs:
            return
        upserted_uris = upserted_uris or set()
        non_memory_endpoints = {
            uri
            for link in resolved_links
            for uri in (link.from_uri, link.to_uri)
            if context_type_for_uri(uri) != "memory"
        }
        skip = upserted_uris | (deleted_uris or set()) | non_memory_endpoints
        await write_stored_links(
            resolved_links,
            ctx,
            viking_fs,
            skip_uris=skip,
            lease_ref=lease_ref,
            read_file_contents=read_file_contents,
            errors=result.errors,
        )

    async def _inherit_deleted_link_relations(
        self,
        operations: ResolvedOperations,
        result: MemoryUpdateResult,
        ctx: RequestContext,
        lease_ref: Any = None,
        split_replacements: Optional[Dict[str, List[str]]] = None,
        pure_delete_uris: Optional[set[str]] = None,
    ) -> bool:
        uri_remap = dict(getattr(operations, "delete_replacements", {}) or {})
        split_map = dict(split_replacements or {})
        pure_delete_uris = pure_delete_uris or set()
        if not uri_remap and not split_map and not pure_delete_uris:
            return True
        viking_fs = self._get_viking_fs()
        if not viking_fs:
            return True

        from openviking.session.memory.merge_op.link_merge import merge_links

        # Track each inherited link's originating deleted URI so we can subtract
        # contributions that were already folded in during _apply_upsert (e.g.
        # the migration source of an implicit rename).
        inherited_by_uri: Dict[str, Dict[str, List[Tuple[str, Dict[str, Any]]]]] = {}
        completed = True
        # Deleted sources that are themselves being replaced or deleted must not
        # receive inherited records.
        stale_uris = set(uri_remap) | set(split_map) | pure_delete_uris
        unlink_neighbors: set[str] = set()
        # Unified per-source replacement targets: exactly one for an explicit
        # replacement, one per derived file for an N-way split.
        targets_by_source: Dict[str, List[str]] = {
            source_uri: [target for target in targets if target and target != source_uri]
            for source_uri, targets in split_map.items()
        }
        targets_by_source.update({uri: [] for uri in pure_delete_uris})
        for source_uri, replacement_uri in uri_remap.items():
            if (
                source_uri not in targets_by_source
                and replacement_uri
                and replacement_uri != source_uri
            ):
                # Group under the terminal resolution of the replacement chain:
                # with a chained 1:1 remap (S -> M -> F) the immediate target M
                # is itself stale, so inheriting under it would lose the links.
                terminal_uri = _resolve_replacement_uri(source_uri, uri_remap)
                if terminal_uri and terminal_uri != source_uri:
                    targets_by_source[source_uri] = [terminal_uri]

        def _fold_inherited_link(
            remapped: Dict[str, Any],
            deleted_uri: str,
            targets: List[str],
            neighbor_uri: Optional[str],
            record_kind: str,
        ) -> None:
            """Broadcast one inherited record to every replacement target.

            ``record_kind`` is the deleted file's own record kind ("links" for
            forward links, "backlinks" for backlinks): each replacement target
            receives that kind, and the far endpoint receives the reverse kind,
            mirroring the 1:1 inheritance behavior.
            """
            if deleted_uri in pure_delete_uris and neighbor_uri and neighbor_uri not in stale_uris:
                unlink_neighbors.add(neighbor_uri)
                inherited_by_uri.setdefault(neighbor_uri, {"links": [], "backlinks": []})
            for target_uri in targets:
                if neighbor_uri in pure_delete_uris:
                    unlink_neighbors.add(target_uri)
                    inherited_by_uri.setdefault(target_uri, {"links": [], "backlinks": []})
                    continue
                record = dict(remapped)
                if record.get("from_uri") == deleted_uri:
                    record["from_uri"] = target_uri
                if record.get("to_uri") == deleted_uri:
                    record["to_uri"] = target_uri
                if record.get("from_uri") == record.get("to_uri"):
                    continue
                inherited_by_uri.setdefault(target_uri, {"links": [], "backlinks": []})[
                    record_kind
                ].append((deleted_uri, record))
                if neighbor_uri and neighbor_uri not in stale_uris:
                    inherited_by_uri.setdefault(neighbor_uri, {"links": [], "backlinks": []})[
                        "backlinks" if record_kind == "links" else "links"
                    ].append((deleted_uri, record))

        for deleted_uri, targets in targets_by_source.items():
            if not deleted_uri:
                continue
            try:
                content = await viking_fs.read_file(deleted_uri, ctx=ctx)
            except (NotFoundError, FileNotFoundError) as e:
                # Benign: the source may already be gone in an idempotent replay.
                logger.info(
                    "deleted memory link inheritance skipped; source missing uri=%s error_type=%s",
                    safe_uri_for_log(deleted_uri),
                    type(e).__name__,
                    extra={"degraded": True, "error_type": type(e).__name__},
                )
                continue
            except Exception as e:
                logger.debug(
                    "memory operation failed stage=%s error_type=%s",
                    "_inherit_deleted_link_relations",
                    type(e).__name__,
                    extra={"error_type": type(e).__name__},
                )
                result.add_error(deleted_uri, e)
                completed = False
                continue
            if not content:
                continue
            deleted_file = MemoryFileUtils.read(content, uri=deleted_uri)
            for link in list(deleted_file.links or []):
                remapped = _remap_link_dict(link, uri_remap)
                if remapped.get("from_uri") == remapped.get("to_uri"):
                    continue
                _fold_inherited_link(
                    remapped,
                    deleted_uri,
                    targets,
                    remapped.get("to_uri"),
                    "links",
                )
            for link in list(deleted_file.backlinks or []):
                remapped = _remap_link_dict(link, uri_remap)
                if remapped.get("from_uri") == remapped.get("to_uri"):
                    continue
                _fold_inherited_link(
                    remapped,
                    deleted_uri,
                    targets,
                    remapped.get("from_uri"),
                    "backlinks",
                )

        written_or_edited = set(result.written_uris + result.edited_uris)
        implicit_migration_source_by_target = {
            operation.uris[0]: operation.old_memory_file_content.uri
            for operation in operations.upsert_operations
            if self._is_uri_migration(operation)
            and not operation.directory_migration
            and len(operation.uris) == 1
            and operation.old_memory_file_content
            and operation.old_memory_file_content.uri
        }
        for uri, link_groups in inherited_by_uri.items():
            if (
                uri in stale_uris
                or context_type_for_uri(uri) != "memory"
                or is_static_agent_memory(uri)
            ):
                continue
            # Implicit renames already copied and remapped the source's links
            # while writing the new file; drop that source's contribution to
            # avoid a redundant rewrite. Contributions from other deleted
            # replacements (e.g. a duplicate merged into the same target) are
            # still folded in here.
            excluded_source = implicit_migration_source_by_target.get(uri)
            filtered_links = [link for src, link in link_groups["links"] if src != excluded_source]
            filtered_backlinks = [
                link for src, link in link_groups["backlinks"] if src != excluded_source
            ]
            if not filtered_links and not filtered_backlinks and uri not in unlink_neighbors:
                continue
            try:
                content = await viking_fs.read_file(uri, ctx=ctx)
                if not content:
                    continue
                mf = MemoryFileUtils.read(content, uri=uri)
                from openviking.session.memory.utils.link_renderer import LinkRenderer

                plain_content = LinkRenderer.strip_managed_links(mf.content, uri, mf.links)
                # Remapped links have different dedup keys, so remove the old
                # endpoints before merging to avoid retaining dangling aliases.
                mf.links = [
                    link
                    for link in mf.links
                    if link.get("from_uri") not in stale_uris
                    and link.get("to_uri") not in stale_uris
                ]
                mf.backlinks = [
                    link
                    for link in mf.backlinks
                    if link.get("from_uri") not in stale_uris
                    and link.get("to_uri") not in stale_uris
                ]
                if filtered_links:
                    mf.links = merge_links(mf.links, filtered_links)
                if filtered_backlinks:
                    mf.backlinks = merge_links(mf.backlinks, filtered_backlinks)
                current_trace_id = get_trace_id()
                if current_trace_id:
                    mf.extra_fields["last_update_trace_id"] = current_trace_id
                mf.content = plain_content
                bump_memory_version(mf)
                await viking_fs.write_file(
                    uri,
                    _write_linked_memory(mf),
                    ctx=ctx,
                    lease_ref=lease_ref,
                )
                if uri not in written_or_edited:
                    result.add_edited(uri)
            except (NotFoundError, FileNotFoundError) as e:
                # Benign: a linked neighbor may have been deleted in the same
                # batch. Link inheritance is best-effort, so warn and skip.
                logger.info(
                    "memory link inheritance skipped; target missing uri=%s error_type=%s",
                    safe_uri_for_log(uri),
                    type(e).__name__,
                    extra={"degraded": True, "error_type": type(e).__name__},
                )
            except Exception as e:
                logger.debug(
                    "memory operation failed stage=%s error_type=%s",
                    "_inherit_deleted_link_relations",
                    type(e).__name__,
                    extra={"error_type": type(e).__name__},
                )
                result.add_error(uri, e)
                completed = False
        return completed

    async def _apply_delete(
        self,
        uri: str,
        ctx: RequestContext,
        lease_ref: Any = None,
    ) -> None:
        """Apply delete operation (uri is already a string)."""
        viking_fs = self._get_viking_fs()

        # Delete from VikingFS
        # VikingFS automatically handles vector index cleanup.
        try:
            await viking_fs.rm(uri, recursive=False, ctx=ctx, lease_ref=lease_ref)
        except NotFoundError:
            logger.debug("memory operation failed stage=%s", "_apply_delete")
            # Idempotent - deleting non-existent file succeeds

    async def _vectorize_memories(
        self,
        result: MemoryUpdateResult,
        ctx: RequestContext,
        extract_context: Any = None,
        uri_memory_type_map: Dict[str, str] = None,
        search_tags_by_uri: Dict[str, List[str]] = None,
        ingest_options: Any = None,
        raise_on_enqueue_failure: bool = False,
        write_embedding: EmbeddingWriter | None = None,
    ) -> int:
        """Vectorize written and edited memory files.

        Args:
            result: MemoryUpdateResult with written_uris and edited_uris
            ctx: Request context
            extract_context: Extract context for embedding template rendering
            uri_memory_type_map: Mapping from URI to memory_type
            search_tags_by_uri: Transient search tags to attach while indexing each URI
            ingest_options: Write options for a single-file content write.
        """
        ingest_options = IngestOptions.from_value(ingest_options)
        if not self._vikingdb:
            logger.debug("vikingDB not available, skipping vectorization")
            return 0

        uri_memory_type_map = uri_memory_type_map or {}
        search_tags_by_uri = search_tags_by_uri or {}
        viking_fs = self._get_viking_fs()
        attempted_count = 0

        # Collect all URIs to vectorize (skip .overview.md and .abstract.md - they are handled separately)
        # Also skip URIs that were deleted in the same batch
        uris_to_vectorize = []
        deleted_set = set(result.deleted_uris)
        for uri in result.written_uris + result.edited_uris:
            if uri in deleted_set:
                continue
            if not uri.endswith("/.overview.md") and not uri.endswith("/.abstract.md"):
                uris_to_vectorize.append(uri)

        if not uris_to_vectorize:
            logger.debug("no memory files to vectorize")
            return 0

        for uri in uris_to_vectorize:
            try:
                # Read the memory file to get content
                content = await viking_fs.read_file(uri, ctx=ctx) or ""

                mf = MemoryFileUtils.read(content, uri=uri)
                from openviking.session.memory.utils.link_renderer import LinkRenderer

                abstract = LinkRenderer.strip_all_links(mf.content or "")
                abstract = self._truncate_memory_abstract(abstract)
                embedding_text = abstract

                memory_type = uri_memory_type_map.get(uri)
                if memory_type and self._registry:
                    schema = self._registry.get(memory_type)
                    if schema and schema.embedding_template:
                        template_vars = dict(mf.extra_fields)
                        template_vars["content"] = abstract
                        missing_vars = TemplateUtils.find_missing_variables(
                            schema.embedding_template,
                            template_vars,
                        )
                        if missing_vars:
                            logger.info(
                                "embedding template variables missing; using plain content uri=%s missing=%d",
                                safe_uri_for_log(uri),
                                len(missing_vars),
                            )
                        else:
                            try:
                                embedding_text = render_template(
                                    schema.embedding_template,
                                    template_vars,
                                    extract_context=extract_context,
                                )
                            except Exception as e:
                                logger.info(
                                    "embedding template render failed; using plain content uri=%s error_type=%s",
                                    safe_uri_for_log(uri),
                                    type(e).__name__,
                                    extra={"degraded": True, "error_type": type(e).__name__},
                                )

                # Get parent URI
                from openviking_cli.utils.uri import VikingURI

                parent_uri = VikingURI(uri).parent.uri

                # Create Context for vectorization
                from openviking.core.context import Context, ContextLevel, Vectorize
                from openviking.storage.queuefs.embedding_msg_converter import EmbeddingMsgConverter

                memory_context = Context(
                    uri=uri,
                    parent_uri=parent_uri,
                    is_leaf=True,
                    abstract=abstract,
                    context_type="memory",
                    level=ContextLevel.DETAIL,
                    user=ctx.user,
                    account_id=ctx.account_id,
                )
                memory_context.set_vectorize(Vectorize(text=embedding_text))

                # Convert to embedding msg and enqueue
                embedding_msg = EmbeddingMsgConverter.from_context(memory_context)
                if embedding_msg:
                    from openviking.utils.embedding_utils import _apply_file_info, _stat_source

                    source_stat = await _stat_source(uri, viking_fs, ctx)
                    _apply_file_info(embedding_msg, source_stat.get("size"))
                    if getattr(ingest_options, "search_tags", None) is not None:
                        embedding_msg.context_data["search_tags"] = list(ingest_options.search_tags)
                        embedding_msg.context_data["_upsert_options"] = {
                            "search_tag_mode": IngestOptions.vector_search_tag_mode(
                                ingest_options.search_tag_mode
                            )
                        }
                    else:
                        transient_tags = search_tags_by_uri.get(uri)
                        if transient_tags:
                            embedding_msg.context_data["search_tags"] = list(transient_tags)
                            embedding_msg.context_data["_upsert_options"] = {
                                "search_tag_mode": "append"
                            }
                            if memory_type:
                                embedding_msg.context_data["_upsert_options"][
                                    "extracted_memory_type"
                                ] = memory_type
                    submit = write_embedding or self._vikingdb.enqueue_embedding_msg
                    enqueued = await submit(embedding_msg)
                    if not enqueued:
                        message = f"Failed to enqueue memory for vectorization: {uri}"
                        if raise_on_enqueue_failure:
                            raise RuntimeError(message)
                        logger.debug("memory operation failed stage=%s", "_vectorize_memories")
                        continue
                    attempted_count += 1
                    logger.debug("memory vectorization enqueued uri=%s", safe_uri_for_log(uri))

            except Exception as e:
                logger.debug(
                    "memory operation failed stage=%s error_type=%s",
                    "_vectorize_memories",
                    type(e).__name__,
                    extra={"error_type": type(e).__name__},
                )
                if raise_on_enqueue_failure:
                    raise
        if attempted_count < len(uris_to_vectorize):
            logger.info(
                "memory vectorization partial; skipping unavailable entries total=%d skipped=%d",
                len(uris_to_vectorize),
                len(uris_to_vectorize) - attempted_count,
                extra={
                    "degraded": True,
                    "total": len(uris_to_vectorize),
                    "skipped": len(uris_to_vectorize) - attempted_count,
                },
            )
        return attempted_count

    @staticmethod
    def _truncate_memory_abstract(abstract: str) -> str:
        """Cap memory vector-store abstract fields below backend byte limits."""
        encoded = (abstract or "").encode("utf-8")
        if len(encoded) <= _MEMORY_ABSTRACT_MAX_BYTES:
            return abstract or ""
        return encoded[:_MEMORY_ABSTRACT_MAX_BYTES].decode("utf-8", errors="ignore")
