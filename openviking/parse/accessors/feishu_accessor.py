# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Feishu/Lark Accessor.

Fetches Feishu/Lark cloud documents using the lark-oapi SDK.

Note: This accessor requires the `lark-oapi` package.
Included by default in `openviking[bot]` installation.
"""

import asyncio
import copy
import html
import json
import mimetypes
import re
import shutil
import tempfile
import zipfile
from dataclasses import dataclass, field
from io import BytesIO
from pathlib import Path
from typing import TYPE_CHECKING, Any, Dict, List, NoReturn, Optional, Tuple, Union
from urllib.parse import parse_qs, quote, unquote, urlparse, urlunparse

from openviking.observability.log_safety import safe_log_fields, safe_path_for_log, safe_uri_for_log
from openviking.parse.base import format_table_to_markdown
from openviking.parse.feishu_import import FeishuImportPlan, expand_mentions, recursive_wiki
from openviking.parse.image_validation import IMAGE_MAX_FILE_BYTES, is_valid_image
from openviking.parse.temp import get_parser_download_temp_dir
from openviking.utils.exceptions import error_code_from_http_status
from openviking.utils.lru_cache import LRUCache
from openviking_cli.exceptions import InvalidArgumentError, OpenVikingError
from openviking_cli.utils.logger import get_logger

from .base import DataAccessor, LocalResource, SourceType
from .feishu_retry import call_feishu, call_feishu_async, feishu_execution_enabled, feishu_token_key
from .feishu_session import FeishuAccessContext, FeishuApiSession, normalize_lark_file
from .mime_types import get_preferred_extension

if TYPE_CHECKING:
    from lark_oapi.core.cache import ICache

logger = get_logger(__name__)

_FEISHU_IMAGE_RE = re.compile(r"!\[([^\]]*)\]\(feishu://image/([^)]+)\)")
_FEISHU_WHITEBOARD_RE = re.compile(r"!\[([^\]]*)\]\(feishu://whiteboard/([^)]+)\)")
_WHITEBOARD_READ_SCOPE = "board:whiteboard:node:read"
_MAX_WHITEBOARDS = 100
_MAX_WHITEBOARD_NODES = 10_000
_MAX_WHITEBOARD_JSON_BYTES = 8 * 1024 * 1024
_MAX_WHITEBOARD_PREVIEW_BYTES = IMAGE_MAX_FILE_BYTES
_MAX_WHITEBOARD_MEDIA_BYTES = 64 * 1024 * 1024
_FEISHU_DOCUMENT_FORBIDDEN = 1770032
_FEISHU_WIKI_NODE_PERMISSION_DENIED = 131006
_FEISHU_BITABLE_PERMISSION_REQUIRED = 99991672
_FEISHU_SCOPE_PERMISSION_REQUIRED = 99991679
_FEISHU_LEGACY_DOC_LOGIN_REQUIRED = 91404
_FEISHU_PERMISSION_DENIED_CODES = {
    _FEISHU_DOCUMENT_FORBIDDEN,
    _FEISHU_WIKI_NODE_PERMISSION_DENIED,
    91403,
    95008,
    95009,
    1069902,
}
_FEISHU_NOT_FOUND_CODES = {91402, 95006, 95007, 3410003}
_MAX_MEDIA_DOWNLOAD_CONTEXTS = 8
_FEISHU_EMPLOYEE_BATCH_SIZE = 100
_MENTION_LABEL_CACHE_MAXSIZE = 2048
_DEFAULT_MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024

_MENTION_LABEL_CACHE = LRUCache[Tuple[str, str, str, str], str](_MENTION_LABEL_CACHE_MAXSIZE)


_FEISHU_DOC_PATH_TYPES = {
    "doc",
    "docs",
    "docx",
    "wiki",
    "sheets",
    "base",
    "mindnote",
    "mindnotes",
    "slides",
}
_FEISHU_DRIVE_DOC_TYPES = {
    "doc": "docs",
    "docx": "docx",
    "sheet": "sheets",
    "sheets": "sheets",
    "bitable": "base",
    "base": "base",
    "wiki": "wiki",
    "mindnote": "mindnote",
    "slides": "slides",
}
_MAX_PATH_SEGMENT_CHARS = 120
_MAX_PATH_SEGMENT_BYTES = 240

_MediaDownloadExtras = Dict[str, List[Optional[str]]]


class _FeishuDownloadLimitError(InvalidArgumentError):
    def __init__(self):
        super().__init__("Feishu import download byte limit exceeded")


def _redact_feishu_source_url(url: str) -> str:
    """Keep a useful Feishu route in logs without exposing document tokens."""
    parsed = urlparse(str(url))
    path_parts = [part for part in parsed.path.split("/") if part]
    route_parts = path_parts[:2] if path_parts[:2] == ["drive", "folder"] else path_parts[:1]
    route = "/".join(route_parts)
    return f"{parsed.scheme}://{parsed.netloc}/{route}/***" if route else "<feishu-url>"


def _title_as_filename(title: str) -> str:
    """Keep a Feishu display title intact while making it one filename segment.

    Feishu titles may contain path separators.  ``original_filename`` is passed
    through filename-oriented helpers downstream, so leaving separators in that
    field makes ``Path(...).name`` silently discard the title prefix.
    """
    return title.replace("/", "_").replace("\\", "_")


def _truncate_text_for_path_segment(text: str, *, max_chars: int, max_bytes: int) -> str:
    """Trim text so its UTF-8 representation fits a single path segment budget."""
    if max_chars <= 0 or max_bytes <= 0:
        return ""
    result: list[str] = []
    used_bytes = 0
    for char in text[:max_chars]:
        char_bytes = len(char.encode("utf-8"))
        if used_bytes + char_bytes > max_bytes:
            break
        result.append(char)
        used_bytes += char_bytes
    return "".join(result)


def _fit_path_segment(text: str, *, max_chars: int, max_bytes: int) -> str:
    """Ensure a complete path segment fits the configured character and byte budgets."""
    if len(text) <= max_chars and len(text.encode("utf-8")) <= max_bytes:
        return text
    return _truncate_text_for_path_segment(
        text,
        max_chars=max_chars,
        max_bytes=max_bytes,
    ).rstrip(" ._")


def _safe_path_segment(
    name: str,
    *,
    fallback: str = "untitled",
    max_len: int = _MAX_PATH_SEGMENT_CHARS,
    max_bytes: int = _MAX_PATH_SEGMENT_BYTES,
) -> str:
    """Return one portable path segment while preserving readable names."""
    safe_name = re.sub(r"[\x00-\x1f/\\:*?\"<>|]+", "_", str(name or "")).strip(" ._")
    safe_name = re.sub(r"\s+", " ", safe_name)
    if not safe_name:
        safe_name = fallback
    if len(safe_name) <= max_len and len(safe_name.encode("utf-8")) <= max_bytes:
        return safe_name

    stem = Path(safe_name).stem
    suffix = Path(safe_name).suffix
    suffix_bytes = len(suffix.encode("utf-8"))
    if suffix_bytes >= max_bytes:
        suffix = ""
        suffix_bytes = 0

    stem = _truncate_text_for_path_segment(
        stem,
        max_chars=max_len - len(suffix),
        max_bytes=max_bytes - suffix_bytes,
    ).rstrip(" ._")
    if not stem:
        stem = _truncate_text_for_path_segment(
            fallback,
            max_chars=max_len - len(suffix),
            max_bytes=max_bytes - suffix_bytes,
        ).rstrip(" ._")
    return (
        _fit_path_segment(
            f"{stem or 'untitled'}{suffix}",
            max_chars=max_len,
            max_bytes=max_bytes,
        )
        or "untitled"
    )


def _numbered_path_segment(stem: str, suffix: str, index: int) -> str:
    marker = f" ({index})"
    marker_bytes = len(marker.encode("utf-8"))
    suffix_bytes = len(suffix.encode("utf-8"))
    max_stem_bytes = _MAX_PATH_SEGMENT_BYTES - marker_bytes - suffix_bytes
    max_stem_chars = _MAX_PATH_SEGMENT_CHARS - len(marker) - len(suffix)
    safe_stem = _truncate_text_for_path_segment(
        stem,
        max_chars=max_stem_chars,
        max_bytes=max_stem_bytes,
    ).rstrip(" ._")
    return (
        _fit_path_segment(
            f"{safe_stem or 'untitled'}{marker}{suffix}",
            max_chars=_MAX_PATH_SEGMENT_CHARS,
            max_bytes=_MAX_PATH_SEGMENT_BYTES,
        )
        or "untitled"
    )


def _getattr_safe(obj, key: str, default=None):
    """Get attribute from SDK object or dict, with safe fallback."""
    if isinstance(obj, dict):
        return obj.get(key, default)
    return getattr(obj, key, default)


def _response_http_status(response: Any) -> int | None:
    status = getattr(getattr(response, "raw", None), "status_code", None)
    return status if isinstance(status, int) else None


def _raise_from_lark_response(
    response: Any,
    *,
    operation: str,
    resource: str | None = None,
    required_scope: str | None = None,
    default_code: str = "INVALID_ARGUMENT",
) -> NoReturn:
    code = getattr(response, "code", None)
    msg = getattr(response, "msg", None) or "Feishu API request failed"
    http_status = _response_http_status(response)
    details: dict[str, Any] = {
        "operation": operation,
        "feishu_code": code,
        "feishu_msg": msg,
        "http_status": http_status,
    }
    if resource:
        details["resource"] = resource
    if required_scope:
        details["required_scope"] = required_scope

    logger.debug(
        "Feishu API request rejected",
        extra=safe_log_fields(
            {"operation": operation, "error_code": str(code), "http_status_code": http_status}
        ),
    )
    if code == _FEISHU_BITABLE_PERMISSION_REQUIRED:
        public_code = "FAILED_PRECONDITION"
        permission = required_scope or "Bitable permissions"
        message = f"Feishu application is missing required {permission}: code={code}, msg={msg}"
    elif code == _FEISHU_SCOPE_PERMISSION_REQUIRED and required_scope:
        public_code = "FAILED_PRECONDITION"
        message = (
            "Feishu user authorization is missing required permission "
            f"{required_scope}: code={code}, msg={msg}"
        )
    else:
        if code in _FEISHU_PERMISSION_DENIED_CODES:
            public_code = "PERMISSION_DENIED"
        elif code in _FEISHU_NOT_FOUND_CODES:
            public_code = "NOT_FOUND"
        elif code == _FEISHU_LEGACY_DOC_LOGIN_REQUIRED:
            public_code = "UNAUTHENTICATED"
        elif code in {99991400, 1061045}:
            public_code = "RESOURCE_EXHAUSTED"
        else:
            public_code = error_code_from_http_status(http_status, default=default_code)
        message = f"Feishu {operation} failed: code={code}, msg={msg}"

    raise OpenVikingError(message, code=public_code, details=details)


@dataclass(frozen=True)
class FeishuSourcePreflight:
    """Lightweight Feishu source identity resolved before enqueueing imports."""

    doc_type: str
    token: str
    source_name: Optional[str]
    source_format: str
    resolved_wiki: Optional[Tuple[str, str, Optional[str]]] = None


@dataclass
class FeishuDocument:
    """Result from fetching a Feishu document."""

    doc_type: str
    token: str
    markdown_content: str
    title: str
    meta: Dict[str, Any]
    media_download_extras: _MediaDownloadExtras = field(default_factory=dict)


@dataclass(frozen=True)
class _FeishuWikiTreeNode:
    """Wiki node tree identity plus its backing content object."""

    wiki_node_token: str
    space_id: str
    title: str
    obj_type: Optional[str] = None
    obj_token: Optional[str] = None


@dataclass
class _WhiteboardContent:
    markdown: str
    preview: Optional[Tuple[bytes, str]] = field(default=None, repr=False)


@dataclass
class _WhiteboardImportState:
    cache: Dict[str, _WhiteboardContent] = field(default_factory=dict, repr=False)
    nodes: int = 0
    json_bytes: int = 0
    media_bytes: int = 0


class FeishuAccessor(DataAccessor):
    """
    Accessor for Feishu/Lark cloud documents.

    Supports:
    - Documents: https://*.feishu.cn/docx/{document_id}
    - Legacy documents: https://*.feishu.cn/docs/{doc_token}
    - Wiki pages: https://*.feishu.cn/wiki/{token}
    - Spreadsheets: https://*.feishu.cn/sheets/{token}
    - Bitable: https://*.feishu.cn/base/{app_token}
    - Mindnotes: https://*.feishu.cn/mindnote/{mindnote_id}
    - Drive files: https://*.feishu.cn/file/{file_token}
    - Drive folders: https://*.feishu.cn/drive/folder/{folder_token}

    Requires:
    - lark-oapi package
    - FEISHU_APP_ID and FEISHU_APP_SECRET environment variables, or
      configuration in ov.conf, for app-token imports. One-time user-token
      imports can pass feishu_access_token instead.
    """

    PRIORITY = 100  # Higher than Git/HTTP, very specific

    # Wiki obj_type normalization (API returns short names)
    _WIKI_TYPE_MAP = {"doc": "doc", "sheet": "sheets", "bitable": "base"}
    _DOC_TYPE_HANDLERS = {
        "doc": "_parse_legacy_doc",
        "docx": "_parse_docx",
        "sheets": "_parse_sheets",
        "base": "_parse_bitable",
        "mindnote": "_parse_mindnote",
    }

    # Attributes that skip processing (structural containers or metadata)
    _SKIP_ATTRS = {"page", "table_cell", "quote_container", "grid", "grid_column"}

    # Attribute → special handler method (non-text blocks)
    _SPECIAL_BLOCK_HANDLERS = {
        "divider": "_handle_divider",
        "image": "_handle_image",
        "table": "_table_block_to_markdown",
        "sheet": "_embedded_sheet_to_markdown",
        "board": "_whiteboard_block_to_markdown",
    }

    # Attribute → markdown prefix template for text-bearing blocks.
    # "{text}" is replaced with extracted text content.
    # Headings are handled dynamically (heading1-heading9 → # through #########).
    _TEXT_FORMAT = {
        "bullet": "- {text}",
        "quote": "> {text}",
    }

    # Known block_type integer → SDK attribute name mapping.
    # Primary dispatch mechanism for reliable block detection.
    # Source: Feishu OpenAPI documentation + lark-oapi SDK Block class.
    _BLOCK_TYPE_TO_ATTR = {
        1: "page",
        2: "text",
        3: "heading1",
        4: "heading2",
        5: "heading3",
        6: "heading4",
        7: "heading5",
        8: "heading6",
        9: "heading7",
        10: "heading8",
        11: "heading9",
        12: "bullet",
        13: "ordered",
        14: "code",
        15: "quote",
        17: "todo",
        19: "callout",
        22: "divider",
        27: "image",
        30: "sheet",
        31: "table",
        32: "table_cell",
        34: "quote_container",
        43: "board",
    }

    # All known content attribute names on SDK Block objects (for fallback detection).
    _KNOWN_CONTENT_ATTRS = frozenset(
        {
            "page",
            "text",
            "heading1",
            "heading2",
            "heading3",
            "heading4",
            "heading5",
            "heading6",
            "heading7",
            "heading8",
            "heading9",
            "bullet",
            "ordered",
            "code",
            "quote",
            "todo",
            "callout",
            "divider",
            "image",
            "sheet",
            "table",
            "table_cell",
            "quote_container",
            "equation",
            "task",
            "grid",
            "grid_column",
            "board",
        }
    )

    def __init__(
        self,
        session: Optional[FeishuApiSession] = None,
        *,
        tenant_token_cache: Optional["ICache"] = None,
    ):
        """Initialize a shared selector or a request-scoped worker."""
        self._session = session
        self._tenant_token_cache = tenant_token_cache
        self._whiteboards = _WhiteboardImportState()
        self._source_url = ""

    def _new_operation(
        self,
        source: Union[str, Path],
        *,
        config: Any = None,
        tenant_access_token: Optional[str] = None,
        auth_options: Optional[Dict[str, Any]] = None,
    ) -> "FeishuAccessor":
        context = FeishuAccessContext.from_request(
            str(source),
            config=config,
        )
        options = auth_options or {}
        if (
            not (tenant_access_token or normalize_lark_file(options))
            and options.get("feishu_app_id") is not None
        ):
            from dataclasses import replace

            from .feishu_auth import resolve_feishu_app_credentials

            context = replace(
                context,
                credentials=resolve_feishu_app_credentials(
                    config=context.config,
                    app_id=options.get("feishu_app_id"),
                ),
            )
        worker = copy.copy(self)
        worker._whiteboards = _WhiteboardImportState()
        worker._source_url = str(source)
        worker._session = FeishuApiSession(
            context,
            tenant_token_cache=self._tenant_token_cache,
            tenant_access_token=tenant_access_token,
        )
        return worker

    def _require_session(self) -> FeishuApiSession:
        if self._session is None:
            raise RuntimeError("Feishu operation requires a request-scoped API session")
        return self._session

    @property
    def priority(self) -> int:
        return self.PRIORITY

    def can_handle(self, source: Union[str, Path], **kwargs) -> bool:
        """
        Check if this accessor can handle the source.

        Handles Feishu/Lark cloud document URLs.
        """
        source_str = str(source)

        # Only handle http/https URLs
        if not source_str.startswith(("http://", "https://")):
            return False

        return self._is_feishu_url(source_str)

    async def access(self, source: Union[str, Path], **kwargs) -> LocalResource:
        """Bind request-scoped state, then fetch the source."""
        auth = normalize_lark_file(kwargs) or {}
        kwargs = dict(kwargs)
        if auth.get("user_access_token"):
            kwargs["feishu_access_token"] = auth["user_access_token"]
        worker = self._new_operation(
            source,
            config=kwargs.get("feishu_config"),
            tenant_access_token=auth.get("tenant_access_token"),
            auth_options=kwargs,
        )
        from openviking.connector.auth import check_feishu_auth

        return check_feishu_auth(await worker._access(source, **kwargs))

    async def _access(self, source: Union[str, Path], **kwargs) -> LocalResource:
        """
        Fetch a Feishu document and save to a temporary Markdown file.

        Args:
            source: Feishu document URL
            **kwargs: Additional arguments

        Returns:
            LocalResource pointing to the temporary Markdown file
        """
        source_str = str(source)
        feishu_access_token = kwargs.get("feishu_access_token")
        expand_mentions_enabled = expand_mentions(
            kwargs, use_understanding=bool(kwargs.get("_feishu_use_understanding"))
        )
        try:
            doc_type, token = self._parse_feishu_url(source_str)
            resolved_wiki = None
            if doc_type == "wiki" and not recursive_wiki(kwargs):
                resolved_wiki = kwargs.get("_feishu_resolved_wiki")
                if resolved_wiki is None:
                    resolved_wiki = await asyncio.to_thread(
                        self._resolve_wiki_node, token, feishu_access_token
                    )
                doc_type, token, _ = resolved_wiki
            if (
                doc_type in {"folder", "file", "slides"}
                or (doc_type == "wiki" and recursive_wiki(kwargs))
            ) and kwargs.get("lark_file") is not None:
                raise InvalidArgumentError(
                    "Feishu source preparation requires feishu_access_token or configured "
                    "Feishu application credentials, not lark_file."
                )
            if doc_type in {"file", "slides"}:
                max_bytes = self._positive_int_option(
                    kwargs.get("feishu_max_download_bytes"), default=_DEFAULT_MAX_DOWNLOAD_BYTES
                )
                content, content_type, filename = await self._download_binary_source(
                    doc_type,
                    token,
                    feishu_access_token=feishu_access_token,
                    filename_hint=resolved_wiki[2] if resolved_wiki else None,
                    max_bytes=max_bytes,
                )
                local_path = self._write_temp_drive_file(
                    token,
                    content,
                    content_type,
                    filename_hint=filename,
                )
                return LocalResource(
                    path=local_path,
                    source_type=SourceType.FEISHU,
                    original_source=source_str,
                    meta={
                        "feishu_doc_type": doc_type,
                        "feishu_content_kind": "file",
                        "feishu_token": token,
                        "original_filename": local_path.name,
                        "_cleanup_path": str(local_path.parent),
                    },
                    is_temporary=True,
                )

            if doc_type == "folder":
                temp_dir = Path(
                    tempfile.mkdtemp(prefix="ov_feishu_folder_", dir=get_parser_download_temp_dir())
                )
                plan = self._new_import_plan(temp_dir, kwargs)
                plan.source_url = source_str
                skipped_items: list[dict[str, Any]] = []
                folder_name = await asyncio.to_thread(
                    self._drive_folder_display_name,
                    token,
                    feishu_access_token=feishu_access_token,
                )
                try:
                    await self._materialize_drive_folder(
                        token,
                        temp_dir,
                        feishu_access_token=feishu_access_token,
                        skipped_items=skipped_items,
                        strict=bool(kwargs.get("strict", False)),
                        plan=plan,
                    )
                except BaseException:
                    shutil.rmtree(temp_dir, ignore_errors=True)
                    raise
                if skipped_items:
                    logger.info(
                        "Drive folder import incomplete skipped=%d degraded=true",
                        len(skipped_items),
                    )
                return LocalResource(
                    path=temp_dir,
                    feishu_plan=plan,
                    source_type=SourceType.FEISHU,
                    original_source=source_str,
                    meta={
                        "feishu_doc_type": doc_type,
                        "feishu_token": token,
                        "original_filename": _safe_path_segment(folder_name, fallback=token),
                        "feishu_folder_skipped_items": skipped_items,
                    },
                    is_temporary=True,
                )

            if doc_type == "wiki" and recursive_wiki(kwargs):
                temp_dir = Path(
                    tempfile.mkdtemp(prefix="ov_feishu_wiki_", dir=get_parser_download_temp_dir())
                )
                plan = self._new_import_plan(temp_dir, kwargs)
                plan.source_url = source_str
                skipped_items: list[dict[str, Any]] = []
                try:
                    root = await asyncio.to_thread(
                        self._resolve_wiki_tree_root,
                        source_str,
                        feishu_access_token=feishu_access_token,
                    )
                    root_dir = await self._materialize_wiki_tree_node(
                        root,
                        temp_dir,
                        feishu_access_token=feishu_access_token,
                        skipped_items=skipped_items,
                        strict=bool(kwargs.get("strict", False)),
                        plan=plan,
                        visited=set(),
                        depth=0,
                        max_depth=self._positive_int_option(
                            kwargs.get("feishu_max_depth"),
                            default=20,
                        ),
                        max_nodes_state=[0],
                        max_nodes=self._positive_int_option(
                            kwargs.get("feishu_max_nodes"),
                            default=5000,
                        ),
                    )
                except BaseException:
                    shutil.rmtree(temp_dir, ignore_errors=True)
                    raise
                if not root_dir.exists():
                    root_dir = temp_dir
                plan.root = root_dir if root_dir.is_dir() else root_dir.parent
                if skipped_items:
                    logger.info(
                        "Wiki import incomplete skipped=%d degraded=true", len(skipped_items)
                    )
                return LocalResource(
                    path=root_dir,
                    feishu_plan=plan,
                    source_type=SourceType.FEISHU,
                    original_source=source_str,
                    meta={
                        "feishu_doc_type": "wiki",
                        "feishu_content_kind": "file"
                        if root.obj_type in {"file", "slides"} and root_dir.is_file()
                        else "markdown",
                        "feishu_token": token,
                        "feishu_title": root.title,
                        "original_filename": _title_as_filename(root.title),
                        "_cleanup_path": str(temp_dir),
                        "wiki_resolved": True,
                        "feishu_folder_skipped_items": skipped_items,
                    },
                    is_temporary=True,
                )

            # Fetch the document and convert to Markdown
            doc = await self._fetch_document(
                source_str,
                feishu_access_token=feishu_access_token,
                expand_mentions=expand_mentions_enabled,
                **({"resolved_wiki": resolved_wiki} if resolved_wiki else {}),
            )

            # lark-oapi media downloads are synchronous; run them off the event
            # loop so a slow Feishu request cannot block unrelated async work.
            markdown_content, downloaded_images = await asyncio.to_thread(
                self._resolve_image_refs,
                doc.markdown_content,
                feishu_access_token=feishu_access_token,
                media_download_extras=doc.media_download_extras,
            )

            # Build metadata
            meta = {
                "feishu_doc_type": doc.doc_type,
                "feishu_token": doc.token,
                "feishu_title": doc.title,
                "original_filename": _title_as_filename(doc.title),
                **doc.meta,
            }

            if downloaded_images:
                temp_dir = Path(
                    tempfile.mkdtemp(prefix="ov_feishu_", dir=get_parser_download_temp_dir())
                )
                markdown_path = temp_dir / "document.md"
                markdown_path.write_text(markdown_content, encoding="utf-8")
                for rel_path, image_bytes in downloaded_images.items():
                    image_path = temp_dir / rel_path
                    image_path.parent.mkdir(parents=True, exist_ok=True)
                    image_path.write_bytes(image_bytes)
                meta["_cleanup_path"] = str(temp_dir)
                local_path = markdown_path
            else:
                # Create temporary file
                temp_file = tempfile.NamedTemporaryFile(
                    mode="w",
                    suffix=".md",
                    prefix="ov_feishu_",
                    delete=False,
                    dir=get_parser_download_temp_dir(),
                    encoding="utf-8",
                )
                temp_file.write(markdown_content)
                temp_file.close()
                local_path = Path(temp_file.name)

            return LocalResource(
                path=local_path,
                source_type=SourceType.FEISHU,
                original_source=source_str,
                meta=meta,
                is_temporary=True,
            )

        except Exception as e:
            logger.debug(
                "Feishu source access failed source=%s error_type=%s",
                safe_uri_for_log(source_str),
                type(e).__name__,
            )
            raise

    async def preflight_source(
        self,
        source: Union[str, Path],
        *,
        feishu_access_token: Optional[str] = None,
        feishu_config: Any = None,
        feishu_recursive: bool = False,
        lark_file: Optional[Dict[str, str]] = None,
        feishu_app_id: Optional[str] = None,
    ) -> FeishuSourcePreflight:
        """Resolve lightweight source identity and root permission before enqueueing."""
        source_str = str(source)
        auth = (
            normalize_lark_file(
                {"lark_file": lark_file, "feishu_access_token": feishu_access_token}
            )
            or {}
        )
        worker = self._new_operation(
            source_str,
            config=feishu_config,
            tenant_access_token=auth.get("tenant_access_token"),
            auth_options={
                "feishu_app_id": feishu_app_id,
                "feishu_access_token": auth.get("user_access_token"),
            },
        )
        return await asyncio.to_thread(
            worker._preflight_source_sync,
            source_str,
            auth.get("user_access_token"),
            feishu_recursive,
        )

    def _preflight_source_sync(
        self,
        url: str,
        feishu_access_token: Optional[str] = None,
        feishu_recursive: bool = False,
    ) -> FeishuSourcePreflight:
        doc_type, token = self._parse_feishu_url(url)
        query = parse_qs(urlparse(url).query)
        table_id = (query.get("table") or [None])[0]
        view_id = (query.get("view") or [None])[0]

        if doc_type == "wiki" and recursive_wiki({"feishu_recursive": feishu_recursive}):
            node = self._resolve_wiki_tree_root(url, feishu_access_token=feishu_access_token)
            return FeishuSourcePreflight(
                doc_type="wiki",
                token=token,
                source_name=_title_as_filename(node.title),
                source_format="directory",
            )
        if doc_type == "wiki":
            real_type, real_token, title = self._resolve_wiki_node(
                token,
                feishu_access_token,
            )
            if real_type != "base":
                table_id = view_id = None
            self._probe_document_permission(
                real_type,
                real_token,
                feishu_access_token=feishu_access_token,
                table_id=table_id,
                view_id=view_id,
            )
            source_name = None
            if title:
                scope = "/".join(value for value in (table_id, view_id) if value)
                source_name = _title_as_filename(f"{title} ({scope})" if scope else title)
            return FeishuSourcePreflight(
                doc_type=real_type,
                token=real_token,
                source_name=source_name,
                source_format="file",
                resolved_wiki=(real_type, real_token, title),
            )

        if doc_type == "folder":
            name = self._get_drive_folder_name(
                token,
                feishu_access_token=feishu_access_token,
            )
            self._probe_drive_folder_children(
                token,
                feishu_access_token=feishu_access_token,
            )
            return FeishuSourcePreflight(
                doc_type=doc_type,
                token=token,
                source_name=_safe_path_segment(name or token, fallback=token),
                source_format="directory",
            )

        return FeishuSourcePreflight(
            doc_type=doc_type,
            token=token,
            source_name=self._preflight_document_source_name(
                doc_type,
                token,
                feishu_access_token=feishu_access_token,
                table_id=table_id,
                view_id=view_id,
            ),
            source_format="file",
        )

    def _preflight_document_source_name(
        self,
        doc_type: str,
        token: str,
        *,
        feishu_access_token: Optional[str],
        table_id: Optional[str],
        view_id: Optional[str],
    ) -> Optional[str]:
        if doc_type == "doc":
            metadata = self._fetch_legacy_doc_metadata(
                token,
                feishu_access_token=feishu_access_token,
            )
            title = metadata.get("title") or None
            return _title_as_filename(str(title)) if title else None
        if doc_type == "docx":
            self._probe_docx_document(token, feishu_access_token=feishu_access_token)
            return None
        if doc_type == "sheets":
            metadata = self._fetch_spreadsheet_metadata(
                token,
                feishu_access_token=feishu_access_token,
            )
            title = (metadata.get("properties") or {}).get("title") or "Spreadsheet"
            return _title_as_filename(title)
        if doc_type == "base":
            if view_id and not table_id:
                raise ValueError("Feishu Base URL with 'view' must also include 'table'")
            if table_id:
                self._probe_bitable_table(
                    token,
                    table_id,
                    view_id=view_id,
                    feishu_access_token=feishu_access_token,
                )
                return f"{table_id} ({view_id})" if view_id else table_id
            tables = self._list_bitable_tables(
                token,
                feishu_access_token=feishu_access_token,
            )
            return f"Bitable ({len(tables)} tables)"
        if doc_type == "mindnote":
            nodes = self._fetch_mindnote_nodes(
                token,
                feishu_access_token=feishu_access_token,
            )
            title = self._mindnote_title(nodes)
            return _title_as_filename(title)
        if doc_type in {"file", "slides"}:
            return None
        raise ValueError(
            f"Unsupported Feishu document type: {doc_type}. "
            f"Supported: {list(self._DOC_TYPE_HANDLERS)}"
        )

    def _probe_document_permission(
        self,
        doc_type: str,
        token: str,
        *,
        feishu_access_token: Optional[str],
        table_id: Optional[str] = None,
        view_id: Optional[str] = None,
    ) -> None:
        self._preflight_document_source_name(
            doc_type,
            token,
            feishu_access_token=feishu_access_token,
            table_id=table_id,
            view_id=view_id,
        )

    async def _fetch_document(
        self,
        url: str,
        *,
        feishu_access_token: Optional[str] = None,
        resolved_wiki: Optional[Tuple[str, str, str]] = None,
        expand_mentions: bool = False,
        check_empty_body: bool = False,
    ) -> FeishuDocument:
        """
        Fetch a Feishu document and convert to Markdown.

        The fetched document is materialized as Markdown for the standard parser chain.
        """
        doc_type, token = self._parse_feishu_url(url)
        query = parse_qs(urlparse(url).query)
        table_id = (query.get("table") or [None])[0]
        view_id = (query.get("view") or [None])[0]
        title = None
        meta = {}
        media_download_extras: _MediaDownloadExtras = {}

        if doc_type == "wiki":
            # Resolve wiki node to actual document type
            real_type, real_token, title = resolved_wiki or await asyncio.to_thread(
                self._resolve_wiki_node,
                token,
                feishu_access_token,
            )
            doc_type, token = real_type, real_token
            meta["wiki_resolved"] = True

        if doc_type != "base":
            table_id = view_id = None

        handler_name = self._DOC_TYPE_HANDLERS.get(doc_type)
        if handler_name is None:
            raise ValueError(
                f"Unsupported Feishu document type: {doc_type}. "
                f"Supported: {list(self._DOC_TYPE_HANDLERS)}"
            )

        handler_kwargs = {}
        if doc_type == "base":
            handler_kwargs = {
                "table_id": table_id,
                "view_id": view_id,
                "media_download_extras": media_download_extras,
            }
        elif doc_type == "sheets":
            handler_kwargs = {"media_download_extras": media_download_extras}
        elif doc_type == "docx":
            handler_kwargs = {"expand_mentions": expand_mentions}
        if check_empty_body and doc_type in {"doc", "docx"}:
            handler_kwargs["body_meta"] = meta

        # Feishu's SDK is synchronous; keep it off the event loop.
        markdown, doc_title = await asyncio.to_thread(
            getattr(self, handler_name),
            token,
            feishu_access_token,
            **handler_kwargs,
        )

        if title:
            scope = "/".join(value for value in (table_id, view_id) if value)
            doc_title = f"{title} ({scope})" if scope else title

        meta["original_url"] = url
        if table_id:
            meta["feishu_table_id"] = table_id
        if view_id:
            meta["feishu_view_id"] = view_id

        return FeishuDocument(
            doc_type=doc_type,
            token=token,
            markdown_content=markdown,
            title=doc_title,
            meta=meta,
            media_download_extras=media_download_extras,
        )

    @staticmethod
    def _is_feishu_url(url: str) -> bool:
        """Check if URL is a Feishu/Lark cloud document."""
        parsed = urlparse(url)
        host = (parsed.hostname or "").lower().rstrip(".")
        path_parts = [p for p in parsed.path.split("/") if p]
        is_feishu_domain = any(
            host == allowed_host or host.endswith(f".{allowed_host}")
            for allowed_host in ("feishu.cn", "larksuite.com", "larkoffice.com")
        )
        if not is_feishu_domain or len(path_parts) < 2:
            return False
        has_doc_path = path_parts[0] in _FEISHU_DOC_PATH_TYPES
        has_drive_folder_path = len(path_parts) >= 3 and path_parts[:2] == ["drive", "folder"]
        has_file_path = path_parts[0] == "file"
        return is_feishu_domain and (has_doc_path or has_drive_folder_path or has_file_path)

    @staticmethod
    def _parse_feishu_url(url: str) -> Tuple[str, str]:
        """
        Extract doc_type and token from Feishu URL.

        Returns:
            (doc_type, token) e.g. ("docx", "doxcnABC123")
        """
        parsed = urlparse(url)
        path_parts = [p for p in parsed.path.split("/") if p]
        if len(path_parts) < 2:
            raise ValueError(f"Cannot parse Feishu URL: {url}")
        if len(path_parts) >= 3 and path_parts[:2] == ["drive", "folder"]:
            return "folder", path_parts[2]
        if path_parts[0] == "file":
            return "file", path_parts[1]
        if path_parts[0] in {"doc", "docs"}:
            doc_type = "doc"
        elif path_parts[0] in {"mindnote", "mindnotes"}:
            doc_type = "mindnote"
        else:
            doc_type = path_parts[0]
        token = path_parts[1]
        return doc_type, token

    def _new_import_plan(self, root: Path, options: Dict[str, Any]) -> FeishuImportPlan:
        return FeishuImportPlan(
            root=root,
            use_understanding=bool(options.get("_feishu_use_understanding", False)),
            expand_mentions=expand_mentions(options),
            max_nodes=self._positive_int_option(options.get("feishu_max_nodes"), default=5000),
            max_depth=self._positive_int_option(options.get("feishu_max_depth"), default=20),
            max_bytes=self._positive_int_option(
                options.get("feishu_max_download_bytes"), default=1024 * 1024 * 1024
            ),
        )

    async def _materialize_drive_folder(
        self,
        folder_token: str,
        target_dir: Path,
        *,
        feishu_access_token: Optional[str] = None,
        _seen: Optional[set[str]] = None,
        skipped_items: Optional[list[dict[str, Any]]] = None,
        strict: bool = False,
        plan: Optional[FeishuImportPlan] = None,
        depth: int = 0,
    ) -> None:
        plan = plan if plan is not None else FeishuImportPlan(target_dir)
        seen = _seen if _seen is not None else set()
        if folder_token in seen:
            raise ValueError("Cyclic Feishu Drive folder reference")
        plan.visit(depth)
        target_dir.mkdir(parents=True, exist_ok=True)
        seen.add(folder_token)
        try:
            children = await asyncio.to_thread(
                self._list_drive_folder_children,
                folder_token,
                max_items=max(0, plan.max_nodes - plan.nodes),
                feishu_access_token=feishu_access_token,
            )
            # Stable order makes collision allocation independent of API page ordering.
            for item in sorted(children, key=lambda item: self._normalize_drive_item(item)[1]):
                item_type, token, name, url = self._normalize_drive_item(item)
                try:
                    if not token:
                        raise ValueError("Drive item has no token")
                    if item_type == "folder":
                        child_dir = self._unique_child_path(
                            target_dir, name or token, plan.reserved
                        )
                        await self._materialize_drive_folder(
                            token,
                            child_dir,
                            feishu_access_token=feishu_access_token,
                            _seen=seen,
                            skipped_items=skipped_items,
                            strict=strict,
                            plan=plan,
                            depth=depth + 1,
                        )
                    else:
                        plan.visit(depth + 1)
                        path_type = _FEISHU_DRIVE_DOC_TYPES.get(item_type)
                        if item_type != "file" and not path_type:
                            raise ValueError(f"Unsupported Feishu Drive item type: {item_type}")
                        await self._write_import_content(
                            item_type if item_type == "file" else path_type,
                            token,
                            name,
                            url,
                            target_dir,
                            plan,
                            feishu_access_token=feishu_access_token,
                        )
                except Exception as exc:
                    self._record_skipped_drive_item(
                        skipped_items,
                        item_type=item_type,
                        token=token,
                        name=name,
                        target_dir=target_dir,
                        error=exc,
                    )
                    if strict:
                        raise
                    if plan.nodes >= plan.max_nodes:
                        break
        finally:
            seen.discard(folder_token)

    def _import_doc_url(self, plan: FeishuImportPlan, doc_type: str, token: str) -> str:
        if not plan.source_url:
            return self._build_feishu_doc_url(doc_type, token)
        source = urlparse(plan.source_url)
        path_type = "docs" if doc_type == "doc" else doc_type
        query = source.query if source.path.rstrip("/").endswith(f"/{token}") else ""
        return urlunparse((source.scheme, source.netloc, f"/{path_type}/{token}", "", query, ""))

    async def _write_import_content(
        self,
        doc_type: str,
        token: str,
        title: str,
        url: str,
        target_dir: Path,
        plan: FeishuImportPlan,
        *,
        feishu_access_token: Optional[str] = None,
        wiki_parent: bool = False,
    ) -> Optional[Path]:
        doc_type = "doc" if doc_type == "docs" else self._WIKI_TYPE_MAP.get(doc_type, doc_type)
        url = url or self._import_doc_url(plan, doc_type, token)
        if doc_type == "wiki":
            doc_type, token, _ = await asyncio.to_thread(
                self._resolve_wiki_node, token, feishu_access_token
            )
        if plan.download_exhausted:
            raise ValueError("Feishu import download byte limit exceeded")
        if doc_type in {"file", "slides"}:
            try:
                content, content_type, filename = await self._download_binary_source(
                    doc_type,
                    token,
                    feishu_access_token=feishu_access_token,
                    filename_hint=title,
                    max_bytes=plan.max_bytes - plan.downloaded_bytes,
                )
            except _FeishuDownloadLimitError:
                plan.download_exhausted = True
                raise
            plan.account_download(len(content))
            path = self._unique_child_path(
                target_dir,
                self._drive_file_name(
                    token, content, content_type, filename_hint=filename or title
                ),
                plan.reserved,
            )
            path.write_bytes(content)
            plan.add(path, url, token, "file")
            return path
        if doc_type not in self._DOC_TYPE_HANDLERS:
            raise ValueError(f"Unsupported Feishu document type: {doc_type}")
        name = self._markdown_file_name(_safe_path_segment(title or token, fallback=token))
        path = self._unique_child_path(target_dir, name, plan.reserved)
        if plan.use_understanding and doc_type in {"docx", "sheets", "base"}:
            plan.add(path, url, token, "url", doc_type=doc_type)
            return path
        content_url = (
            self._import_doc_url(plan, doc_type, token)
            if self._parse_feishu_url(url)[0] == "wiki"
            else url
        )
        content_url = urlparse(content_url)._replace(query=urlparse(url).query).geturl()
        doc = await self._fetch_document(
            content_url,
            feishu_access_token=feishu_access_token,
            expand_mentions=plan.expand_mentions,
            check_empty_body=wiki_parent,
        )
        if wiki_parent and doc.meta.get("empty_body"):
            return None
        markdown, images = await asyncio.to_thread(
            self._resolve_image_refs,
            doc.markdown_content,
            feishu_access_token=feishu_access_token,
            media_download_extras=doc.media_download_extras,
        )
        plan.account_download(len(markdown.encode("utf-8")) + sum(map(len, images.values())))
        path.write_text(markdown, encoding="utf-8")
        for rel_path, content in images.items():
            image_path = target_dir / rel_path
            image_path.parent.mkdir(parents=True, exist_ok=True)
            image_path.write_bytes(content)
        plan.add(path, url, token, "markdown")
        return path

    async def _materialize_wiki_tree_node(
        self,
        node: _FeishuWikiTreeNode,
        target_dir: Path,
        *,
        feishu_access_token: Optional[str] = None,
        skipped_items: Optional[list[dict[str, Any]]] = None,
        strict: bool = False,
        visited: Optional[set[str]] = None,
        depth: int = 0,
        max_depth: int = 20,
        max_nodes_state: Optional[list[int]] = None,
        max_nodes: int = 5000,
        plan: Optional[FeishuImportPlan] = None,
    ) -> Path:
        """Expand a Feishu Wiki node tree into a local directory tree."""
        plan = (
            plan
            if plan is not None
            else FeishuImportPlan(target_dir, max_nodes=max_nodes, max_depth=max_depth)
        )
        target_dir.mkdir(parents=True, exist_ok=True)
        seen = visited if visited is not None else set()
        if node.wiki_node_token in seen:
            error = ValueError("Cyclic Feishu Wiki reference")
            self._record_skipped_wiki_node(
                skipped_items, node=node, target_dir=target_dir, error=error
            )
            if strict:
                raise error
            return target_dir
        seen.add(node.wiki_node_token)
        try:
            state = max_nodes_state if max_nodes_state is not None else [0]
            state[0] += 1
            if state[0] > max_nodes:
                error = RuntimeError(f"Feishu Wiki node limit exceeded: {max_nodes}")
                self._record_skipped_wiki_node(
                    skipped_items,
                    node=node,
                    target_dir=target_dir,
                    error=error,
                )
                if strict:
                    raise error
                return target_dir

            children: List[_FeishuWikiTreeNode] = []
            children_known = False
            try:
                children = await asyncio.to_thread(
                    self._list_wiki_node_children,
                    node.space_id,
                    node.wiki_node_token,
                    # At the boundary, probe for a child without enumerating its subtree.
                    max_items=0 if depth >= max_depth else max(0, max_nodes - state[0]),
                    feishu_access_token=feishu_access_token,
                )
                children_known = True
            except Exception as exc:
                self._record_skipped_wiki_node(
                    skipped_items,
                    node=node,
                    target_dir=target_dir,
                    error=exc,
                )
                if strict or depth == 0:
                    raise

            needs_directory = bool(children) or not children_known
            if children and depth >= max_depth:
                error = ValueError(f"Feishu Wiki depth limit reached: {max_depth}")
                self._record_skipped_wiki_node(
                    skipped_items, node=node, target_dir=target_dir, error=error
                )
                if strict:
                    raise error
                children = []

            content_dir = target_dir
            if needs_directory:
                content_dir = self._unique_child_path(
                    target_dir,
                    self._wiki_node_dir_name(node),
                    plan.reserved,
                )
                content_dir.mkdir(parents=True, exist_ok=True)

            try:
                content_path = await self._write_wiki_node_content(
                    node,
                    content_dir,
                    plan=plan,
                    feishu_access_token=feishu_access_token,
                    wiki_parent=children_known and needs_directory,
                )
            except Exception as exc:
                self._record_skipped_wiki_node(
                    skipped_items,
                    node=node,
                    target_dir=content_dir,
                    error=exc,
                )
                if strict:
                    raise
                content_path = None

            for child in sorted(children, key=lambda child: child.wiki_node_token):
                await self._materialize_wiki_tree_node(
                    child,
                    content_dir,
                    plan=plan,
                    feishu_access_token=feishu_access_token,
                    skipped_items=skipped_items,
                    strict=strict,
                    visited=seen,
                    depth=depth + 1,
                    max_depth=max_depth,
                    max_nodes_state=state,
                    max_nodes=max_nodes,
                )
                if state[0] > max_nodes:
                    break
            return content_dir if needs_directory else content_path or target_dir
        finally:
            seen.discard(node.wiki_node_token)

    async def _write_wiki_node_content(
        self,
        node: _FeishuWikiTreeNode,
        target_dir: Path,
        *,
        feishu_access_token: Optional[str] = None,
        plan: Optional[FeishuImportPlan] = None,
        wiki_parent: bool = False,
    ) -> Optional[Path]:
        if not node.obj_type or not node.obj_token:
            return None
        plan = plan if plan is not None else FeishuImportPlan(target_dir)
        return await self._write_import_content(
            self._normalize_wiki_obj_type(node.obj_type),
            node.obj_token,
            node.title,
            self._import_doc_url(plan, "wiki", node.wiki_node_token),
            target_dir,
            plan,
            feishu_access_token=feishu_access_token,
            wiki_parent=wiki_parent,
        )

    @staticmethod
    def _record_skipped_wiki_node(
        skipped_items: Optional[list[dict[str, Any]]],
        *,
        node: _FeishuWikiTreeNode,
        target_dir: Path,
        error: Exception,
    ) -> None:
        message = str(error).replace("\n", " ")
        logger.debug(
            "Wiki node skipped target=%s error_type=%s",
            safe_path_for_log(str(target_dir)),
            type(error).__name__,
        )
        if skipped_items is None:
            return
        token = node.obj_token or node.wiki_node_token
        skipped_items.append(
            {
                "path": str(target_dir / _safe_path_segment(node.title or token, fallback=token)),
                "name": node.title or token,
                "type": node.obj_type or "wiki_node",
                "token": token,
                "wiki_node_token": node.wiki_node_token,
                "reason": message,
                "error_code": str(getattr(error, "code", "")),
            }
        )

    @staticmethod
    def _wiki_node_dir_name(node: _FeishuWikiTreeNode) -> str:
        if node.obj_type == "file" and Path(node.title).suffix:
            return Path(node.title).stem
        return node.title

    @staticmethod
    def _positive_int_option(value: Any, *, default: int) -> int:
        try:
            parsed = int(value)
        except (TypeError, ValueError):
            return default
        return parsed if parsed > 0 else default

    @staticmethod
    def _record_skipped_drive_item(
        skipped_items: Optional[list[dict[str, Any]]],
        *,
        item_type: str,
        token: str,
        name: str,
        target_dir: Path,
        error: Exception,
    ) -> None:
        message = str(error).replace("\n", " ")
        logger.debug(
            "Drive item skipped target=%s error_type=%s",
            safe_path_for_log(str(target_dir)),
            type(error).__name__,
        )
        if skipped_items is None:
            return
        skipped_items.append(
            {
                "path": str(target_dir / _safe_path_segment(name or token, fallback=token)),
                "name": name or token,
                "type": item_type,
                "token": token,
                "reason": message,
                "error_code": str(getattr(error, "code", "")),
            }
        )

    def _fetch_drive_folder_children_page(
        self,
        folder_token: str,
        *,
        feishu_access_token: Optional[str] = None,
        page_token: Optional[str] = None,
        page_size: int = 200,
    ) -> tuple[List[Any], bool, Optional[str]]:
        import lark_oapi as lark

        client = self._get_client(use_user_token=bool(feishu_access_token))
        token_type = (
            lark.AccessTokenType.USER if feishu_access_token else lark.AccessTokenType.TENANT
        )
        raw_req = (
            lark.BaseRequest.builder()
            .http_method(lark.HttpMethod.GET)
            .uri("/open-apis/drive/v1/files")
            .token_types({token_type})
            .build()
        )
        raw_req.add_query("folder_token", folder_token)
        raw_req.add_query("page_size", page_size)
        if page_token:
            raw_req.add_query("page_token", page_token)

        response = self._call_api(client.request, raw_req, feishu_access_token)
        if not response.success():
            _raise_from_lark_response(
                response,
                operation=f"list Drive folder {folder_token}",
                resource=folder_token,
            )

        data = self._raw_response_data(response)
        items = _getattr_safe(data, "files", None) or _getattr_safe(data, "items", None) or []
        has_more = bool(_getattr_safe(data, "has_more", False))
        next_page_token = _getattr_safe(data, "next_page_token", None) or _getattr_safe(
            data,
            "page_token",
            None,
        )
        return list(items), has_more, next_page_token

    def _list_drive_folder_children(
        self,
        folder_token: str,
        *,
        feishu_access_token: Optional[str] = None,
        max_items: Optional[int] = None,
    ) -> List[Any]:
        """List direct children under a Feishu Drive folder token."""
        all_children: List[Any] = []
        page_token = None
        pages = set()
        while True:
            items, has_more, page_token = self._fetch_drive_folder_children_page(
                folder_token,
                feishu_access_token=feishu_access_token,
                page_token=page_token,
            )
            all_children.extend(items)

            if max_items is not None and len(all_children) > max_items:
                return all_children[: max_items + 1]
            if not has_more:
                break
            if page_token in pages:
                raise RuntimeError("Feishu returned a repeated page token")
            pages.add(page_token)
            if not page_token:
                raise RuntimeError(
                    f"Feishu returned more Drive folder items for {folder_token} "
                    "without a page token"
                )

        return all_children

    def _probe_drive_folder_children(
        self,
        folder_token: str,
        *,
        feishu_access_token: Optional[str] = None,
    ) -> None:
        self._fetch_drive_folder_children_page(
            folder_token,
            feishu_access_token=feishu_access_token,
            page_size=1,
        )

    def _drive_folder_display_name(
        self,
        folder_token: str,
        *,
        feishu_access_token: Optional[str] = None,
    ) -> str:
        """Best-effort readable folder name for resource roots."""
        try:
            name = self._get_drive_folder_name(
                folder_token,
                feishu_access_token=feishu_access_token,
            )
        except Exception as exc:
            logger.info(
                "Drive folder name unavailable; using folder identifier error_type=%s degraded=true",
                type(exc).__name__,
            )
            return folder_token
        return name or folder_token

    def _get_drive_folder_name(
        self,
        folder_token: str,
        *,
        feishu_access_token: Optional[str] = None,
    ) -> Optional[str]:
        """Fetch a Feishu Drive folder display name by folder token."""
        import lark_oapi as lark

        client = self._get_client(use_user_token=bool(feishu_access_token))
        token_type = (
            lark.AccessTokenType.USER if feishu_access_token else lark.AccessTokenType.TENANT
        )
        raw_req = (
            lark.BaseRequest.builder()
            .http_method(lark.HttpMethod.GET)
            .uri(f"/open-apis/drive/explorer/v2/folder/{folder_token}/meta")
            .token_types({token_type})
            .build()
        )
        response = self._call_api(client.request, raw_req, feishu_access_token)
        if not response.success():
            _raise_from_lark_response(
                response,
                operation=f"fetch Drive folder metadata {folder_token}",
                resource=folder_token,
            )

        data = self._raw_response_data(response)
        folder_meta = _getattr_safe(data, "folder", None) or _getattr_safe(data, "meta", None)
        name = _getattr_safe(data, "name", None) or _getattr_safe(folder_meta, "name", None)
        return str(name) if name else None

    async def _download_binary_source(
        self,
        doc_type: str,
        token: str,
        *,
        feishu_access_token: Optional[str],
        filename_hint: Optional[str],
        max_bytes: int = _DEFAULT_MAX_DOWNLOAD_BYTES,
    ) -> Tuple[bytes, Optional[str], Optional[str]]:
        if max_bytes <= 0:
            raise _FeishuDownloadLimitError()
        if doc_type == "slides":
            try:
                return await asyncio.wait_for(
                    self._export_slides(
                        token,
                        feishu_access_token=feishu_access_token,
                        filename_hint=filename_hint,
                        max_bytes=max_bytes,
                    ),
                    timeout=120,
                )
            except asyncio.TimeoutError as exc:
                raise OpenVikingError(
                    "Feishu Slides export timed out", "DEADLINE_EXCEEDED"
                ) from exc
        return await asyncio.to_thread(
            self._download_drive_file,
            token,
            feishu_access_token=feishu_access_token,
            filename_hint=filename_hint,
            max_bytes=max_bytes,
        )

    async def _export_slides(
        self,
        token: str,
        *,
        feishu_access_token: Optional[str],
        filename_hint: Optional[str],
        max_bytes: int = _DEFAULT_MAX_DOWNLOAD_BYTES,
    ) -> Tuple[bytes, Optional[str], Optional[str]]:
        """Export native Slides as PPTX for both ordinary file backends."""
        # The first client import loads the SDK, including the request types below.
        client = await asyncio.to_thread(self._get_client, use_user_token=bool(feishu_access_token))

        from lark_oapi.api.drive.v1 import (
            CreateExportTaskRequest,
            DownloadExportTaskRequest,
            ExportTask,
            GetExportTaskRequest,
        )

        async def call(method, request, operation):
            response = await asyncio.to_thread(self._call_api, method, request, feishu_access_token)
            if not response.success():
                _raise_from_lark_response(response, operation=operation, resource=token)
            return response

        created = await call(
            client.drive.v1.export_task.create,
            CreateExportTaskRequest.builder()
            .request_body(
                ExportTask.builder().type("slides").token(token).file_extension("pptx").build()
            )
            .build(),
            "create Slides export",
        )
        ticket = created.data.ticket
        if not ticket:
            raise OpenVikingError("Feishu Slides export returned no ticket", "INTERNAL")
        while True:
            response = await call(
                client.drive.v1.export_task.get,
                GetExportTaskRequest.builder().ticket(ticket).token(token).build(),
                "poll Slides export",
            )
            result = response.data.result
            status = result.job_status
            if status == 0:
                if not result.file_token:
                    raise OpenVikingError("Feishu Slides export returned no file token", "INTERNAL")
                downloaded = await self._download_export_file(
                    client,
                    DownloadExportTaskRequest.builder().file_token(result.file_token).build(),
                    feishu_access_token,
                    max_bytes=max_bytes,
                )
                if not downloaded.success():
                    _raise_from_lark_response(
                        downloaded, operation="download Slides export", resource=token
                    )
                content = downloaded.raw.content
                # Validate the export container before assigning a PPTX suffix.
                if self._guess_drive_file_ext(content, None) != ".pptx":
                    raise InvalidArgumentError("Feishu Slides export did not return a PPTX file")
                name = filename_hint or result.file_name or token
                if not name.lower().endswith(".pptx"):
                    name += ".pptx"
                return (
                    content,
                    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
                    name,
                )
            if status not in {1, 2}:
                code = {
                    107: "INVALID_ARGUMENT",
                    108: "DEADLINE_EXCEEDED",
                    109: "PERMISSION_DENIED",
                    110: "PERMISSION_DENIED",
                    111: "NOT_FOUND",
                }.get(status, "INTERNAL")
                raise OpenVikingError(
                    f"Feishu Slides export failed (status {status})",
                    code,
                    details={"operation": "export Slides", "ticket": ticket, "job_status": status},
                )
            await asyncio.sleep(1)

    def _download_drive_file(
        self,
        file_token: str,
        *,
        feishu_access_token: Optional[str] = None,
        filename_hint: Optional[str] = None,
        max_bytes: int = _DEFAULT_MAX_DOWNLOAD_BYTES,
    ) -> Tuple[bytes, Optional[str], Optional[str]]:
        """Download a Feishu Drive binary file by file token."""
        import lark_oapi as lark

        client = self._get_client(use_user_token=bool(feishu_access_token))
        token_type = (
            lark.AccessTokenType.USER if feishu_access_token else lark.AccessTokenType.TENANT
        )
        raw_req = (
            lark.BaseRequest.builder()
            .http_method(lark.HttpMethod.GET)
            .uri(f"/open-apis/drive/v1/files/{file_token}/download")
            .token_types({token_type})
            .build()
        )
        response = self._call_raw_api(client, raw_req, feishu_access_token, max_bytes=max_bytes)
        if not response.success():
            _raise_from_lark_response(
                response,
                operation=f"download Drive file {file_token}",
                resource=file_token,
            )

        raw = getattr(response, "raw", None)
        content = getattr(raw, "content", None)
        if content is None:
            raise OpenVikingError(
                f"Feishu Drive file download returned empty content: {file_token}",
                code="NOT_FOUND",
                details={"operation": "download Drive file", "resource": file_token},
            )
        if isinstance(content, str):
            content = content.encode("utf-8")

        content_type = self._response_content_type(raw)
        filename = self._filename_from_content_disposition(
            self._response_header(raw, "content-disposition")
        )
        return content, content_type, filename or filename_hint

    def _write_temp_drive_file(
        self,
        file_token: str,
        content: bytes,
        content_type: Optional[str],
        *,
        filename_hint: Optional[str] = None,
    ) -> Path:
        filename = self._drive_file_name(
            file_token,
            content,
            content_type,
            filename_hint=filename_hint,
        )
        temp_dir = Path(
            tempfile.mkdtemp(prefix="ov_feishu_file_", dir=get_parser_download_temp_dir())
        )
        path = temp_dir / filename
        try:
            path.write_bytes(content)
        except BaseException:
            shutil.rmtree(temp_dir, ignore_errors=True)
            raise
        return path

    @staticmethod
    def _raw_response_data(response: Any) -> Any:
        data = getattr(response, "data", None)
        if data is not None:
            return data
        raw_content = getattr(getattr(response, "raw", None), "content", None)
        if not raw_content:
            return {}
        if isinstance(raw_content, bytes):
            raw_content = raw_content.decode("utf-8")
        return json.loads(raw_content).get("data", {})

    @classmethod
    def _normalize_drive_item(cls, item: Any) -> Tuple[str, str, str, str]:
        item_type = str(_getattr_safe(item, "type", "") or "").lower()
        token = str(_getattr_safe(item, "token", "") or "")
        name = str(_getattr_safe(item, "name", "") or "")
        url = str(_getattr_safe(item, "url", "") or "")
        shortcut_info = _getattr_safe(item, "shortcut_info", None)
        if shortcut_info:
            item_type = str(
                _getattr_safe(shortcut_info, "target_type", item_type) or item_type
            ).lower()
            token = str(_getattr_safe(shortcut_info, "target_token", token) or token)
        return item_type, token, name, url

    def _build_feishu_doc_url(self, doc_type: str, token: str) -> str:
        if doc_type == "doc":
            doc_type = "docs"
        domain = self._get_config().domain.rstrip("/")
        return f"{domain}/{doc_type}/{token}"

    @staticmethod
    def _unique_child_path(parent: Path, name: str, reserved: Optional[set[Path]] = None) -> Path:
        path = parent / _safe_path_segment(name)
        reserved = reserved if reserved is not None else set()
        if not path.exists() and path not in reserved and path.with_suffix("") not in reserved:
            reserved.update({path, path.with_suffix("")})
            return path
        suffix = path.suffix
        stem = path.stem
        for index in range(2, 10000):
            candidate = parent / _numbered_path_segment(stem, suffix, index)
            if (
                not candidate.exists()
                and candidate not in reserved
                and candidate.with_suffix("") not in reserved
            ):
                reserved.update({candidate, candidate.with_suffix("")})
                return candidate
        raise RuntimeError(f"Unable to allocate unique path under {parent}")

    @classmethod
    def _drive_file_name(
        cls,
        file_token: str,
        content: bytes,
        content_type: Optional[str],
        *,
        filename_hint: Optional[str] = None,
    ) -> str:
        from openviking.parse.parsers.upload_utils import is_text_file

        raw_name = (filename_hint or file_token).strip()
        suffix = Path(raw_name).suffix.lower()
        if suffix and (is_text_file(raw_name) or mimetypes.guess_type("file" + suffix)[0]):
            return _safe_path_segment(raw_name, fallback=file_token)
        ext = cls._guess_drive_file_ext(content, content_type)
        if suffix and ext == ".bin":
            return _safe_path_segment(raw_name, fallback=file_token)
        return _safe_path_segment(f"{raw_name}{ext}", fallback=f"{file_token}{ext}")

    @staticmethod
    def _markdown_file_name(name: str) -> str:
        if str(name).lower().endswith((".md", ".markdown")):
            return _safe_path_segment(name)
        return _safe_path_segment(f"{name}.md")

    @staticmethod
    def _guess_drive_file_ext(content: bytes, content_type: Optional[str]) -> str:
        if content.startswith(b"%PDF-"):
            return ".pdf"
        if (
            content.startswith(b"PK\x03\x04")
            or content.startswith(b"PK\x05\x06")
            or content.startswith(b"PK\x07\x08")
        ):
            # Office Open XML files are ZIP containers, including downloads
            # whose Wiki title or Content-Disposition has no extension.
            try:
                with zipfile.ZipFile(BytesIO(content)) as archive:
                    for marker, extension in (
                        ("word/document.xml", ".docx"),
                        ("xl/workbook.xml", ".xlsx"),
                        ("ppt/presentation.xml", ".pptx"),
                    ):
                        if marker in archive.namelist():
                            return extension
            except zipfile.BadZipFile:
                pass
            return ".zip"
        if content.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"):
            # Legacy Word, Excel and PowerPoint share the same container.
            # A missing filename must not silently turn every OLE file into Word.
            extension = get_preferred_extension(content_type) if content_type else None
            return extension if extension in {".doc", ".xls", ".ppt"} else ".bin"
        if content_type:
            ext = get_preferred_extension(content_type)
            if ext:
                return ext
        return ".bin"

    @staticmethod
    def _response_header(raw: Any, name: str) -> Optional[str]:
        headers = getattr(raw, "headers", None)
        if not headers:
            return None
        try:
            get = headers.get
        except AttributeError:
            return None
        return get(name) or get(name.title()) or get(name.lower())

    @staticmethod
    def _filename_from_content_disposition(content_disposition: Optional[str]) -> Optional[str]:
        if not content_disposition:
            return None
        utf8_match = re.search(r"filename\*=UTF-8''([^;]+)", content_disposition, re.I)
        if utf8_match:
            return unquote(utf8_match.group(1))
        quoted_match = re.search(r'filename="([^"]+)"', content_disposition, re.I)
        if quoted_match:
            return quoted_match.group(1)
        simple_match = re.search(r"filename=([^;]+)", content_disposition, re.I)
        if simple_match:
            return simple_match.group(1).strip()
        return None

    # ========== Configuration & Client ==========

    def _get_config(self):
        """Return the configuration for the current operation."""
        return self._require_session().context.config

    def _get_client(self, *, use_user_token: bool = False):
        """Return the request-scoped lark-oapi client."""
        return self._require_session().client(use_user_token=use_user_token)

    @staticmethod
    def _user_request_option(feishu_access_token: Optional[str]):
        if not feishu_access_token:
            return None
        from openviking.connector.auth import current_feishu_token

        token_provider = current_feishu_token.get()
        if token_provider is not None:
            feishu_access_token = token_provider.get_token()
        from lark_oapi.core.model import RequestOption

        return RequestOption.builder().user_access_token(feishu_access_token).build()

    def _call_api(self, method, request, feishu_access_token: Optional[str] = None):
        from lark_oapi.core import exception as lark_exceptions
        from lark_oapi.core.model import RequestOption

        option = self._user_request_option(feishu_access_token)
        if option is None and self._require_session().tenant_access_token:
            option = (
                RequestOption.builder()
                .tenant_access_token(self._require_session().tenant_access_token)
                .build()
            )
        try:
            if option is not None:
                return call_feishu(
                    lambda: method(request, option), request, **self._retry_options(option)
                )
            with self._require_session().tenant_token_cache_scope() as token:
                option = RequestOption.builder().tenant_access_token(token).build()
                return call_feishu(
                    lambda: method(request, option), request, **self._retry_options()
                )
        except (
            lark_exceptions.NoAuthorizationException,
            lark_exceptions.ObtainAccessTokenException,
        ) as exc:
            _raise_from_lark_response(
                exc, operation="obtain access token", default_code="UNAUTHENTICATED"
            )
        except Exception as exc:
            assertion_exc = getattr(lark_exceptions, "ClientAssertionException", None)
            if assertion_exc is not None and isinstance(exc, assertion_exc):
                raise OpenVikingError(
                    "Failed to authenticate Feishu application", code="UNAUTHENTICATED"
                ) from None
            raise

    def _retry_options(self, option=None) -> dict[str, Any]:
        if not feishu_execution_enabled():
            return {}
        session = self._require_session()
        config = session.context.config
        domain = config.domain.rstrip("/")
        if user_token := getattr(option, "user_access_token", None):
            key = ("user", domain, feishu_token_key(user_token))
        elif session.tenant_access_token:
            key = ("tenant", domain, feishu_token_key(session.tenant_access_token))
        else:
            creds = session.application_credentials()
            key = ("app", creds.domain.rstrip("/"), creds.app_id)
        return {"key": key, "max_concurrent": config.max_concurrent}

    @classmethod
    def _raw_feishu_error(cls, raw_resp: Any) -> Optional[Tuple[int, str]]:
        disposition = cls._response_header(raw_resp, "content-disposition") or ""
        if 200 <= raw_resp.status_code < 300 and (
            disposition.split(";", 1)[0].strip().lower() == "attachment"
            or cls._filename_from_content_disposition(disposition)
        ):
            # Downloaded JSON can legitimately contain code/msg fields.
            return None
        content_type = cls._response_content_type(raw_resp)
        if not content_type or "application/json" not in content_type.lower():
            return None
        content = getattr(raw_resp, "content", None)
        if not content:
            return None
        if isinstance(content, bytes):
            try:
                content = content.decode("utf-8")
            except UnicodeDecodeError:
                return None
        if not isinstance(content, str):
            return None
        try:
            payload = json.loads(content)
        except (TypeError, json.JSONDecodeError):
            return None
        if not isinstance(payload, dict):
            return None
        code = payload.get("code")
        if not isinstance(code, int) or code == 0:
            return None
        msg = payload.get("msg") or payload.get("message") or "Feishu API request failed"
        return code, str(msg)

    @staticmethod
    def _stream_download(config, request, option, max_bytes: int):
        """Bound binary downloads before buffering their entire response."""
        import requests
        from lark_oapi.core.http.transport import _build_header, _build_url
        from lark_oapi.core.model import RawResponse

        raw = RawResponse()
        with requests.get(
            _build_url(config.domain, request.uri, request.paths),
            headers=_build_header(request, option),
            params=request.queries,
            timeout=config.timeout,
            stream=True,
        ) as response:
            raw.status_code = response.status_code
            raw.headers = dict(response.headers)
            success = 200 <= response.status_code < 300
            length = response.headers.get("Content-Length", "")
            if success and length.isdigit() and int(length) > max_bytes:
                raise _FeishuDownloadLimitError()
            # Error bodies are bounded too, but retain their original HTTP error.
            limit = max_bytes if success else 64 * 1024
            with BytesIO() as body:
                for chunk in response.iter_content(chunk_size=64 * 1024):
                    if body.tell() + len(chunk) > limit:
                        if success:
                            raise _FeishuDownloadLimitError()
                        body.write(chunk[: limit - body.tell()])
                        break
                    body.write(chunk)
                raw.content = body.getvalue()
        return raw

    def _raw_request_option(self, client, request, feishu_access_token):
        from lark_oapi.core.exception import NoAuthorizationException, ObtainAccessTokenException
        from lark_oapi.core.model import RequestOption
        from lark_oapi.core.token import verify

        option = self._user_request_option(feishu_access_token) or RequestOption()
        try:
            if feishu_access_token:
                verify(client._config, request, option)
            elif self._require_session().tenant_access_token:
                option.tenant_access_token = self._require_session().tenant_access_token
                verify(client._config, request, option)
            else:
                with self._require_session().tenant_token_cache_scope() as token:
                    option.tenant_access_token = token
                    verify(client._config, request, option)
        except (NoAuthorizationException, ObtainAccessTokenException) as exc:
            _raise_from_lark_response(
                exc,
                operation="obtain access token",
                default_code="UNAUTHENTICATED",
            )
        return option

    async def _download_export_file(self, client, request, feishu_access_token, *, max_bytes: int):
        """Keep the Slides download cancellable by the export deadline."""
        import httpx
        from lark_oapi.core.http.transport import _build_header, _build_url
        from lark_oapi.core.model import RawResponse

        option = await asyncio.to_thread(
            self._raw_request_option, client, request, feishu_access_token
        )

        async def invoke():
            raw = RawResponse()
            async with httpx.AsyncClient(
                timeout=client._config.timeout, follow_redirects=True
            ) as http:
                async with http.stream(
                    "GET",
                    _build_url(client._config.domain, request.uri, request.paths),
                    headers=_build_header(request, option),
                    params=request.queries,
                ) as response:
                    raw.status_code = response.status_code
                    raw.headers = dict(response.headers)
                    success = 200 <= response.status_code < 300
                    length = response.headers.get("Content-Length", "")
                    if success and length.isdigit() and int(length) > max_bytes:
                        raise _FeishuDownloadLimitError()
                    limit = max_bytes if success else 64 * 1024
                    with BytesIO() as body:
                        async for chunk in response.aiter_bytes(chunk_size=64 * 1024):
                            if body.tell() + len(chunk) > limit:
                                if success:
                                    raise _FeishuDownloadLimitError()
                                body.write(chunk[: limit - body.tell()])
                                break
                            body.write(chunk)
                        raw.content = body.getvalue()
            return self._raw_api_response(raw)

        return await call_feishu_async(invoke, request, **self._retry_options(option))

    def _call_raw_api(
        self,
        client,
        request,
        feishu_access_token: Optional[str] = None,
        *,
        max_bytes: Optional[int] = None,
    ):
        """Execute a raw Lark request without JSON-decoding successful file bodies."""
        from lark_oapi.core.http import Transport

        option = self._raw_request_option(client, request, feishu_access_token)

        def invoke():
            if max_bytes is not None:
                raw_resp = self._stream_download(client._config, request, option, max_bytes)
            else:
                raw_resp = Transport.execute(client._config, request, option)
            return self._raw_api_response(raw_resp)

        return call_feishu(invoke, request, **self._retry_options(option))

    @classmethod
    def _raw_api_response(cls, raw_resp):
        from lark_oapi.core.model import BaseResponse

        response = BaseResponse()
        feishu_error = cls._raw_feishu_error(raw_resp)
        if feishu_error:
            response.code, response.msg = feishu_error
        elif 200 <= raw_resp.status_code < 300:
            response.code = 0
        else:
            response.code = raw_resp.status_code
            content = getattr(raw_resp, "content", b"")
            if isinstance(content, bytes):
                content = content.decode("utf-8", errors="replace")
            response.msg = str(content)
        response.raw = raw_resp
        return response

    # ========== Wiki Resolution ==========

    def _fetch_wiki_node(
        self,
        token: str,
        feishu_access_token: Optional[str] = None,
    ) -> Any:
        from lark_oapi.api.wiki.v2 import GetNodeSpaceRequest

        client = self._get_client(use_user_token=bool(feishu_access_token))
        request = GetNodeSpaceRequest.builder().token(token).build()
        response = self._call_api(
            client.wiki.v2.space.get_node,
            request,
            feishu_access_token,
        )
        if not response.success():
            _raise_from_lark_response(
                response,
                operation=f"resolve wiki node {token}",
                resource=token,
            )
        return response.data.node

    def _resolve_wiki_node(
        self,
        token: str,
        feishu_access_token: Optional[str] = None,
    ) -> Tuple[str, str, Optional[str]]:
        """
        Resolve wiki token to actual document type, token, and title.

        Returns:
            (doc_type, obj_token, title)
        """
        node = self._fetch_wiki_node(token, feishu_access_token)
        obj_type = _getattr_safe(node, "obj_type", "") or ""
        obj_token = _getattr_safe(node, "obj_token", "") or ""
        title = _getattr_safe(node, "title", None)

        # Normalize type names
        doc_type = self._normalize_wiki_obj_type(obj_type) or ""

        return doc_type, obj_token, title

    # ========== Mindnote Parsing ==========

    @staticmethod
    def _redact_feishu_identifier(value: str) -> str:
        value = str(value or "")
        if len(value) <= 8:
            return "***"
        return f"{value[:4]}...{value[-4:]}"

    def _fetch_mindnote_nodes(
        self,
        mindnote_id: str,
        *,
        feishu_access_token: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """Fetch a complete Mindnote node list."""
        import lark_oapi as lark

        access_token = str(feishu_access_token or "").strip() or None
        client = self._get_client(use_user_token=bool(access_token))
        token_type = lark.AccessTokenType.USER if access_token else lark.AccessTokenType.TENANT
        request = (
            lark.BaseRequest.builder()
            .http_method(lark.HttpMethod.GET)
            .uri(f"/open-apis/mindnote/v1/mindnotes/{mindnote_id}/nodes")
            .token_types({token_type})
            .build()
        )
        response = self._call_api(client.request, request, access_token)
        if not response.success():
            _raise_from_lark_response(
                response,
                operation="fetch Mindnote nodes",
                resource=self._redact_feishu_identifier(mindnote_id),
                required_scope="mindnote:node:read",
            )

        data = self._raw_response_data(response)
        nodes = _getattr_safe(data, "nodes", None)
        if not isinstance(nodes, list):
            raise OpenVikingError(
                "Feishu Mindnote nodes response is missing a valid data.nodes array",
                code="UNAVAILABLE",
                details={
                    "operation": "fetch Mindnote nodes",
                    "resource": self._redact_feishu_identifier(mindnote_id),
                },
            )
        if any(not isinstance(node, dict) for node in nodes):
            raise OpenVikingError(
                "Feishu Mindnote nodes response contains an invalid node object",
                code="UNAVAILABLE",
                details={
                    "operation": "fetch Mindnote nodes",
                    "resource": self._redact_feishu_identifier(mindnote_id),
                },
            )
        invalid_fields = {
            field_name
            for node in nodes
            for field_name in ("texts", "notes", "images")
            if node.get(field_name) is not None and not isinstance(node.get(field_name), list)
        }
        if invalid_fields:
            raise OpenVikingError(
                "Feishu Mindnote nodes response contains an invalid list field",
                code="UNAVAILABLE",
                details={
                    "operation": "fetch Mindnote nodes",
                    "resource": self._redact_feishu_identifier(mindnote_id),
                    "invalid_fields": sorted(invalid_fields),
                },
            )
        return nodes

    @classmethod
    def _mindnote_value_text(cls, value: Any) -> str:
        if isinstance(value, str):
            return value
        if not isinstance(value, dict):
            return ""
        for key in ("content", "name", "title"):
            nested = value.get(key)
            if isinstance(nested, str) and nested:
                return nested
            if isinstance(nested, dict):
                content = cls._mindnote_value_text(nested)
                if content:
                    return content
        return ""

    @staticmethod
    def _escape_mindnote_text(text: str) -> str:
        escaped = html.escape(str(text), quote=False).replace("\\", "\\\\")
        escaped = re.sub(r"([`*_[\]~])", r"\\\1", escaped)
        return escaped.replace("\r\n", "<br>").replace("\r", "<br>").replace("\n", "<br>")

    @staticmethod
    def _mindnote_inline_code(text: str) -> str:
        text = str(text).replace("\r\n", " ").replace("\r", " ").replace("\n", " ")
        longest_run = max((len(run) for run in re.findall(r"`+", text)), default=0)
        delimiter = "`" * (longest_run + 1)
        padding = " " if text.startswith(("`", " ")) or text.endswith(("`", " ")) else ""
        return f"{delimiter}{padding}{text}{padding}{delimiter}"

    @staticmethod
    def _mindnote_link(label: str, url: str) -> str:
        safe_url = str(url).replace("\\", "\\\\").replace(">", "\\>")
        return f"[{label}](<{safe_url}>)"

    @classmethod
    def _mindnote_element_payload(cls, element: Dict[str, Any], element_type: str) -> Any:
        payload_key = {"user": "mention_user", "doc": "mention_doc"}.get(element_type, element_type)
        return element.get(payload_key) if element.get(payload_key) is not None else element

    @staticmethod
    def _mindnote_element_type(element: Dict[str, Any]) -> str:
        return str(element.get("element_type") or "text").lower()

    @classmethod
    def _mindnote_user_label(cls, payload: Any) -> str:
        label = cls._mindnote_value_text(payload)
        if label:
            return label
        if isinstance(payload, dict):
            user_id = payload.get("user_id") or payload.get("open_id") or payload.get("id")
            return cls._redact_feishu_identifier(str(user_id or ""))
        return "***"

    @classmethod
    def _mindnote_title(cls, nodes: List[Dict[str, Any]]) -> str:
        roots = [node for node in nodes if not node.get("parent_id")]
        children = [node for node in nodes if node.get("parent_id")]
        for node in roots + children:
            parts: List[str] = []
            for element in node.get("texts") or []:
                if not isinstance(element, dict):
                    if element is not None:
                        parts.append(str(element))
                    continue

                element_type = cls._mindnote_element_type(element)
                payload = cls._mindnote_element_payload(element, element_type)
                if element_type == "user":
                    parts.append(f"@{cls._mindnote_user_label(payload)}")
                    continue

                parts.append(cls._mindnote_value_text(payload) or cls._mindnote_value_text(element))

            title = " ".join("".join(parts).split())
            if title:
                return title
        return "Mindnote"

    @classmethod
    def _render_mindnote_elements(
        cls,
        elements: List[Any],
    ) -> str:
        rendered: List[str] = []
        for element in elements:
            if not isinstance(element, dict):
                text = cls._escape_mindnote_text(str(element)) if element is not None else ""
                if text:
                    rendered.append(text)
                continue

            element_type = cls._mindnote_element_type(element)
            payload = cls._mindnote_element_payload(element, element_type)
            raw_text = cls._mindnote_value_text(payload) or cls._mindnote_value_text(element)
            url = ""
            style: Any = element.get("style")
            if isinstance(payload, dict):
                style = style or payload.get("style")

            if element_type == "user":
                rendered.append(cls._escape_mindnote_text(f"@{cls._mindnote_user_label(payload)}"))
                continue

            if element_type == "link":
                if isinstance(payload, dict):
                    url = str(payload.get("url") or payload.get("href") or "")
                elif isinstance(payload, str):
                    url = payload
                    raw_text = cls._mindnote_value_text(element.get("text")) or payload
            elif element_type == "doc" and isinstance(payload, dict):
                url = str(payload.get("url") or payload.get("href") or "")
                if not raw_text:
                    token = str(payload.get("token") or payload.get("obj_token") or "")
                    raw_text = cls._redact_feishu_identifier(token) if token else "document"

            text = cls._escape_mindnote_text(raw_text)
            if not text:
                if element_type == "link" and url:
                    text = cls._escape_mindnote_text(url)
                else:
                    continue

            if isinstance(style, dict):
                if style.get("inline_code") or style.get("code_inline"):
                    text = cls._mindnote_inline_code(raw_text)
                if style.get("bold"):
                    text = f"**{text}**"
                if style.get("italic"):
                    text = f"*{text}*"
                if style.get("strikethrough"):
                    text = f"~~{text}~~"
                style_link = style.get("link")
                if not url and isinstance(style_link, dict):
                    url = str(style_link.get("url") or style_link.get("href") or "")
                elif not url and isinstance(style_link, str):
                    url = style_link
            if url:
                text = cls._mindnote_link(text, url)
            rendered.append(text)
        return "".join(rendered)

    @classmethod
    def _render_mindnote_node(
        cls,
        node: Dict[str, Any],
        depth: int,
    ) -> List[str]:
        indent = "  " * depth
        text = cls._render_mindnote_elements(node.get("texts") or [])
        text = text or "*(untitled)*"
        highlight = str(node.get("highlight") or "").strip()
        if highlight:
            color = html.escape(highlight, quote=True)
            text = f'<mark data-color="{color}">{text}</mark>'
        if node.get("finish") is True:
            text = f"✅ {text}"

        lines = [f"{indent}- {text}"]
        note = cls._render_mindnote_elements(node.get("notes") or [])
        if note:
            lines.append(f"{indent}  > {note}")
        for image in node.get("images") or []:
            token = str(image.get("token") or "") if isinstance(image, dict) else ""
            if token and re.fullmatch(r"[A-Za-z0-9._-]+", token):
                lines.append(f"{indent}  ![mindnote image](feishu://image/{token})")
        return lines

    @classmethod
    def _render_mindnote(cls, nodes: List[Dict[str, Any]], title: str) -> str:
        indexed_nodes = list(enumerate(nodes))
        node_ids = {str(node.get("node_id") or "") for node in nodes}
        children: Dict[str, List[Tuple[int, Dict[str, Any]]]] = {}
        roots: List[Tuple[int, Dict[str, Any]]] = []
        for item in indexed_nodes:
            _, node = item
            node_id = str(node.get("node_id") or "")
            parent_id = str(node.get("parent_id") or "")
            if parent_id and parent_id in node_ids and parent_id != node_id:
                children.setdefault(parent_id, []).append(item)
            else:
                roots.append(item)

        visited: set[int] = set()
        lines = [f"# {cls._escape_mindnote_text(title)}", ""]

        def render(starts: List[Tuple[int, Dict[str, Any]]]) -> None:
            stack = [(item, 0) for item in reversed(starts)]
            while stack:
                (index, node), depth = stack.pop()
                if index in visited:
                    continue
                visited.add(index)
                lines.extend(cls._render_mindnote_node(node, depth))
                node_id = str(node.get("node_id") or "")
                stack.extend((child, depth + 1) for child in reversed(children.get(node_id, [])))

        render(roots)
        render([item for item in indexed_nodes if item[0] not in visited])
        return "\n".join(lines)

    def _parse_mindnote(
        self,
        mindnote_id: str,
        feishu_access_token: Optional[str] = None,
    ) -> Tuple[str, str]:
        nodes = self._fetch_mindnote_nodes(
            mindnote_id,
            feishu_access_token=feishu_access_token,
        )
        title = self._mindnote_title(nodes)
        return self._render_mindnote(nodes, title), title

    def _resolve_wiki_tree_root(
        self,
        url: str,
        *,
        feishu_access_token: Optional[str] = None,
    ) -> _FeishuWikiTreeNode:
        doc_type, token = self._parse_feishu_url(url)
        if doc_type != "wiki":
            raise ValueError(f"Feishu recursive import only supports wiki URLs, got: {doc_type}")
        node = self._fetch_wiki_node(token, feishu_access_token)
        return self._wiki_tree_node_from_api_node(node, fallback_token=token)

    def _fetch_wiki_node_children_page(
        self,
        space_id: str,
        parent_node_token: str,
        *,
        feishu_access_token: Optional[str] = None,
        page_token: Optional[str] = None,
        page_size: int = 50,
    ) -> tuple[List[Any], bool, Optional[str]]:
        import lark_oapi as lark

        if not space_id:
            raise ValueError(f"Feishu Wiki node {parent_node_token} has no space_id")

        client = self._get_client(use_user_token=bool(feishu_access_token))
        token_type = (
            lark.AccessTokenType.USER if feishu_access_token else lark.AccessTokenType.TENANT
        )
        raw_req = (
            lark.BaseRequest.builder()
            .http_method(lark.HttpMethod.GET)
            .uri(f"/open-apis/wiki/v2/spaces/{space_id}/nodes")
            .token_types({token_type})
            .build()
        )
        raw_req.add_query("parent_node_token", parent_node_token)
        raw_req.add_query("page_size", page_size)
        if page_token:
            raw_req.add_query("page_token", page_token)

        response = self._call_api(client.request, raw_req, feishu_access_token)
        if not response.success():
            _raise_from_lark_response(
                response,
                operation=f"list Wiki node children {parent_node_token}",
                resource=parent_node_token,
            )

        data = self._raw_response_data(response)
        items = _getattr_safe(data, "items", None) or _getattr_safe(data, "nodes", None) or []
        has_more = bool(_getattr_safe(data, "has_more", False))
        next_page_token = _getattr_safe(data, "page_token", None) or _getattr_safe(
            data,
            "next_page_token",
            None,
        )
        return list(items), has_more, next_page_token

    def _list_wiki_node_children(
        self,
        space_id: str,
        wiki_node_token: str,
        *,
        feishu_access_token: Optional[str] = None,
        max_items: Optional[int] = None,
    ) -> List[_FeishuWikiTreeNode]:
        children: List[_FeishuWikiTreeNode] = []
        page_token = None
        pages = set()
        while True:
            items, has_more, page_token = self._fetch_wiki_node_children_page(
                space_id,
                wiki_node_token,
                feishu_access_token=feishu_access_token,
                page_token=page_token,
            )
            for item in items:
                children.append(
                    self._wiki_tree_node_from_api_node(
                        item,
                        fallback_token="",
                        fallback_space_id=space_id,
                    )
                )
            if max_items is not None and len(children) > max_items:
                return children[: max_items + 1]
            if not has_more:
                break
            if page_token in pages:
                raise RuntimeError("Feishu returned a repeated page token")
            pages.add(page_token)
            if not page_token:
                raise RuntimeError(
                    f"Feishu returned more Wiki children for {wiki_node_token} without a page token"
                )
        return children

    @classmethod
    def _wiki_tree_node_from_api_node(
        cls,
        node: Any,
        *,
        fallback_token: str,
        fallback_space_id: Optional[str] = None,
    ) -> _FeishuWikiTreeNode:
        node_token = str(
            _getattr_safe(node, "node_token", None)
            or _getattr_safe(node, "token", None)
            or fallback_token
        )
        space_id = str(_getattr_safe(node, "space_id", None) or fallback_space_id or "")
        title = str(_getattr_safe(node, "title", None) or node_token)
        raw_obj_type = _getattr_safe(node, "obj_type", None)
        obj_type = cls._normalize_wiki_obj_type(str(raw_obj_type)) if raw_obj_type else None
        obj_token = _getattr_safe(node, "obj_token", None)
        return _FeishuWikiTreeNode(
            wiki_node_token=node_token,
            space_id=space_id,
            title=title,
            obj_type=obj_type,
            obj_token=str(obj_token) if obj_token else None,
        )

    @classmethod
    def _normalize_wiki_obj_type(cls, obj_type: Optional[str]) -> Optional[str]:
        if not obj_type:
            return None
        value = str(obj_type).lower()
        return cls._WIKI_TYPE_MAP.get(value, value)

    # ========== Legacy Doc Parsing ==========

    def _parse_legacy_doc(
        self,
        doc_token: str,
        feishu_access_token: Optional[str] = None,
        *,
        body_meta: Optional[Dict[str, bool]] = None,
    ) -> Tuple[str, str]:
        content = self._fetch_legacy_doc_content(doc_token, feishu_access_token).strip()
        if body_meta is not None and not content:
            # 这里用富文本代替元数据请求：既拿到标题，也能看见纯文本中没有的图片。
            rich = self._fetch_legacy_doc_content(doc_token, feishu_access_token, rich_text=True)
            document = json.loads(rich)
            if not isinstance(document, dict):
                raise ValueError("Invalid Feishu legacy document")
            body = document.get("body")
            blocks = body.get("blocks") if isinstance(body, dict) else None

            def empty_text(element: Any) -> bool:
                if not isinstance(element, dict) or element.get("type") != "textRun":
                    return False
                run = element.get("textRun")
                if not isinstance(run, dict):
                    return False
                text, style = run.get("text"), run.get("style")
                return (text is None or (isinstance(text, str) and not text.strip())) and (
                    style is None or (isinstance(style, dict) and not style.get("link"))
                )

            # 只确认空文字段落；图片、未知元素及不完整正文结构保守保留。
            body_meta["empty_body"] = isinstance(blocks, list) and all(
                isinstance(b, dict)
                and b.get("type") == "paragraph"
                and isinstance(b.get("paragraph"), dict)
                and (
                    (elements := b["paragraph"].get("elements")) is None
                    or (isinstance(elements, list) and all(empty_text(e) for e in elements))
                )
                for b in blocks
            )
            if body_meta["empty_body"]:
                return "", "Untitled"
            title_block = document.get("title")
            elements = title_block.get("elements") if isinstance(title_block, dict) else None
            title = ""
            if isinstance(elements, list) and all(
                isinstance(e, dict)
                and e.get("type", "textRun") == "textRun"
                and isinstance(e.get("textRun"), dict)
                and isinstance(e["textRun"].get("text"), str)
                for e in elements
            ):
                title = "".join(e["textRun"]["text"] for e in elements)
            if not title:
                metadata = self._fetch_legacy_doc_metadata(
                    doc_token, feishu_access_token=feishu_access_token
                )
                title = str(metadata.get("title") or "Untitled")
        else:
            metadata = self._fetch_legacy_doc_metadata(
                doc_token, feishu_access_token=feishu_access_token
            )
            title = str(metadata.get("title") or "Untitled")
        if title and title != "Untitled":
            markdown = f"# {title}\n\n{content}" if content else f"# {title}"
        else:
            markdown = content
        return markdown, title

    def _fetch_legacy_doc_metadata(
        self,
        doc_token: str,
        *,
        feishu_access_token: Optional[str] = None,
    ) -> Dict[str, Any]:
        import lark_oapi as lark

        client = self._get_client(use_user_token=bool(feishu_access_token))
        token_type = (
            lark.AccessTokenType.USER if feishu_access_token else lark.AccessTokenType.TENANT
        )
        request = (
            lark.BaseRequest.builder()
            .http_method(lark.HttpMethod.GET)
            .uri(f"/open-apis/doc/v2/meta/{doc_token}")
            .token_types({token_type})
            .build()
        )
        response = self._call_api(client.request, request, feishu_access_token)
        if not response.success():
            _raise_from_lark_response(
                response,
                operation=f"fetch legacy document metadata for {doc_token}",
                resource=doc_token,
            )
        data = self._raw_response_data(response)
        return data if isinstance(data, dict) else {}

    def _fetch_legacy_doc_content(
        self,
        doc_token: str,
        feishu_access_token: Optional[str] = None,
        *,
        rich_text: bool = False,
    ) -> str:
        import lark_oapi as lark

        client = self._get_client(use_user_token=bool(feishu_access_token))
        token_type = (
            lark.AccessTokenType.USER if feishu_access_token else lark.AccessTokenType.TENANT
        )
        request = (
            lark.BaseRequest.builder()
            .http_method(lark.HttpMethod.GET)
            .uri(f"/open-apis/doc/v2/{doc_token}/{'content' if rich_text else 'raw_content'}")
            .token_types({token_type})
            .build()
        )
        response = self._call_api(client.request, request, feishu_access_token)
        if not response.success():
            _raise_from_lark_response(
                response,
                operation=f"fetch legacy document content for {doc_token}",
                resource=doc_token,
            )
        data = self._raw_response_data(response)
        content = _getattr_safe(data, "content")
        if not rich_text and content is None:
            return ""
        if not isinstance(content, str):
            raise ValueError("Invalid Feishu legacy document content")
        return content

    # ========== Docx Parsing ==========

    def _parse_docx(
        self,
        document_id: str,
        feishu_access_token: Optional[str] = None,
        expand_mentions: bool = False,
        *,
        body_meta: Optional[Dict[str, bool]] = None,
    ) -> Tuple[str, str]:
        """
        Fetch all blocks and convert to Markdown.

        Returns:
            (markdown_content, document_title)
        """
        blocks = self._fetch_all_blocks(
            document_id,
            feishu_access_token=feishu_access_token,
        )
        if body_meta is not None:
            from lark_oapi.api.docx.v1 import Text

            # 空段落和空标题块都不算正文；图片、表格和未识别的块一律保留。
            body_meta["empty_body"] = all(
                b.page is not None
                or (
                    isinstance(text := getattr(b, self._detect_block_attr(b) or "", None), Text)
                    and all(
                        e.text_run
                        and not (e.text_run.content or "").strip()
                        and not getattr(e.text_run.text_element_style, "link", None)
                        for e in text.elements or ()
                    )
                )
                for b in blocks
            )
        if not blocks:
            return "", "Untitled"

        mention_labels = (
            self._resolve_docx_mention_labels(blocks, feishu_access_token)
            if expand_mentions
            else {}
        )

        # Build block lookup by block_id
        block_map = {b.block_id: b for b in blocks}

        # Find title from page block
        doc_title = "Untitled"
        for b in blocks:
            if b.page is not None:
                if b.page.elements:
                    doc_title = self._extract_text_from_elements(
                        b.page.elements, mention_labels=mention_labels
                    )
                break

        # Table cells render their own descendants; the flat API list contains them too.
        table_descendants: set[str] = set()
        pending = [
            child_id
            for block in blocks
            if self._detect_block_attr(block) == "table"
            for child_id in (block.children or [])
        ]
        while pending:
            block_id = pending.pop()
            if block_id in table_descendants:
                continue
            table_descendants.add(block_id)
            child = block_map.get(block_id)
            if child is not None:
                pending.extend(child.children or [])

        # Convert blocks to markdown
        markdown_lines = []
        ordered_counter: Dict[str, int] = {}

        for block in blocks:
            if block.page is not None or block.block_id in table_descendants:
                continue

            line = self._block_to_markdown(
                block,
                block_map,
                ordered_counter,
                document_id=document_id,
                feishu_access_token=feishu_access_token,
                mention_labels=mention_labels,
            )
            if line is not None:
                markdown_lines.append(line)

        markdown = "\n\n".join(markdown_lines)

        if doc_title and doc_title != "Untitled":
            markdown = f"# {doc_title}\n\n{markdown}"

        return markdown, doc_title

    def _probe_docx_document(
        self,
        document_id: str,
        *,
        feishu_access_token: Optional[str] = None,
    ) -> None:
        """Check document block read permission without loading the whole document."""
        from lark_oapi.api.docx.v1 import ListDocumentBlockRequest

        client = self._get_client(use_user_token=bool(feishu_access_token))
        request = (
            ListDocumentBlockRequest.builder()
            .document_id(document_id)
            .page_size(1)
            .document_revision_id(-1)
            .build()
        )
        response = self._call_api(
            client.docx.v1.document_block.list,
            request,
            feishu_access_token,
        )
        if not response.success():
            _raise_from_lark_response(
                response,
                operation=f"probe document {document_id}",
                resource=document_id,
            )

    def _fetch_all_blocks(
        self,
        document_id: str,
        *,
        feishu_access_token: Optional[str] = None,
    ) -> list:
        """Fetch all blocks with pagination. Returns list of SDK block objects."""
        from lark_oapi.api.docx.v1 import ListDocumentBlockRequest

        client = self._get_client(use_user_token=bool(feishu_access_token))
        all_blocks = []
        page_token = None

        while True:
            builder = (
                ListDocumentBlockRequest.builder()
                .document_id(document_id)
                .page_size(500)
                .document_revision_id(-1)
                .user_id_type("open_id")
            )
            if page_token:
                builder = builder.page_token(page_token)

            request = builder.build()
            response = self._call_api(
                client.docx.v1.document_block.list,
                request,
                feishu_access_token,
            )

            if not response.success():
                _raise_from_lark_response(
                    response,
                    operation=f"fetch blocks for {document_id}",
                    resource=document_id,
                )

            items = response.data.items or []
            all_blocks.extend(items)

            if not response.data.has_more:
                break
            page_token = response.data.page_token

        return all_blocks

    # ========== Block -> Markdown Conversion ==========

    def _resolve_docx_mention_labels(
        self, blocks, feishu_access_token: Optional[str] = None
    ) -> Dict[str, str]:
        user_ids: Dict[str, None] = {}
        for block in blocks:
            attr = self._detect_block_attr(block)
            content = getattr(block, attr, None) if attr else None
            for element in getattr(content, "elements", None) or []:
                mention = getattr(element, "mention_user", None)
                user_id = getattr(mention, "user_id", None)
                if isinstance(user_id, str) and user_id.strip():
                    user_ids.setdefault(user_id, None)
        if not user_ids:
            return {}

        import lark_oapi as lark

        from openviking.connector.auth import current_feishu_token, feishu_token_scope

        # Optional enrichment must not set the document's sticky OAuth failure state.
        lookup_provider = copy.copy(current_feishu_token.get())

        labels: Dict[str, str] = {}
        pending = list(user_ids)
        cache_prefix = None
        session = self._session
        if session is not None and not feishu_access_token and not session.tenant_access_token:
            try:
                credentials = session.application_credentials()
                cache_prefix = (credentials.domain, credentials.app_id, credentials.cache_identity)
            except Exception:
                cache_prefix = None
        if cache_prefix is not None:
            for user_id in list(pending):
                label = _MENTION_LABEL_CACHE.get(cache_prefix + (user_id,))
                if label is not None:
                    labels[user_id] = label
            if labels:
                pending = [user_id for user_id in pending if user_id not in labels]
        for offset in range(0, len(pending), _FEISHU_EMPLOYEE_BATCH_SIZE):
            batch = pending[offset : offset + _FEISHU_EMPLOYEE_BATCH_SIZE]
            http_status = error_code = None
            try:
                request = (
                    lark.BaseRequest.builder()
                    .http_method(lark.HttpMethod.POST)
                    .uri("/open-apis/directory/v1/employees/mget")
                    .token_types(
                        {
                            lark.AccessTokenType.USER
                            if feishu_access_token
                            else lark.AccessTokenType.TENANT
                        }
                    )
                    .headers({"Content-Type": "application/json; charset=utf-8"})
                    .body(
                        {
                            "employee_ids": batch,
                            "required_fields": [
                                "base_info.employee_id",
                                "base_info.name",
                                "base_info.enterprise_email",
                                "base_info.email",
                            ],
                        }
                    )
                    .build()
                )
                request.add_query("employee_id_type", "open_id")
                if feishu_access_token:
                    request.add_query("user_auth_type", "user")
                with feishu_token_scope(lookup_provider):
                    response = self._call_api(
                        self._get_client(use_user_token=bool(feishu_access_token)).request,
                        request,
                        feishu_access_token,
                    )
                http_status = response.raw.status_code
                error_code = response.code
                if not 200 <= http_status < 300 or not response.success():
                    raise ValueError("Employee query failed")
                payload = json.loads(response.raw.content)
                if not isinstance(payload, dict) or payload.get("code") != 0:
                    raise ValueError("Invalid employee response")
                data = payload.get("data")
                if not isinstance(data, dict) or not isinstance(data.get("employees"), list):
                    raise ValueError("Invalid employee data")
                abnormals = {
                    item.get("id"): item
                    for item in data.get("abnormals") or []
                    if isinstance(item, dict) and isinstance(item.get("id"), str)
                }
                for employee in data["employees"]:
                    base = employee.get("base_info") if isinstance(employee, dict) else None
                    if not isinstance(base, dict):
                        continue
                    user_id = base.get("employee_id")
                    if not isinstance(user_id, str) or user_id not in batch:
                        continue
                    abnormal = abnormals.get(user_id, {})
                    if abnormal.get("row_error", 0):
                        continue
                    field_errors = abnormal.get("field_errors") or {}
                    fields = {
                        key: value
                        for key, value in base.items()
                        if not any(
                            error
                            and (
                                field == f"base_info.{key}" or field.startswith(f"base_info.{key}.")
                            )
                            for field, error in field_errors.items()
                        )
                    }
                    name_data = _getattr_safe(fields.get("name"), "name")
                    name = next(
                        (
                            value.strip()
                            for value in (
                                _getattr_safe(_getattr_safe(name_data, "i18n_value"), "zh_cn"),
                                _getattr_safe(name_data, "default_value"),
                            )
                            if isinstance(value, str) and value.strip()
                        ),
                        "",
                    )
                    email = next(
                        (
                            value.strip()
                            for key in ("enterprise_email", "email")
                            if isinstance(value := fields.get(key), str) and value.strip()
                        ),
                        "",
                    )
                    label = self._format_docx_mention(user_id, name, email)
                    labels[user_id] = label
                    if cache_prefix is not None and name and email:
                        _MENTION_LABEL_CACHE.put(cache_prefix + (user_id,), label)
            except Exception as exc:
                logger.info(
                    "Feishu employee lookup failed; preserving unresolved mention IDs",
                    extra={
                        "failure_type": type(exc).__name__,
                        "http_status_code": http_status,
                        "error_code": error_code,
                        "resolved_count": len(labels),
                        "unresolved_count": len(user_ids) - len(labels),
                        "degraded": True,
                    },
                )
                break
        return labels

    def _detect_block_attr(self, block) -> Optional[str]:
        """Detect which content attribute is populated on a block object.

        Uses block_type integer as the primary dispatch (reliable), falling
        back to attribute inspection over a known whitelist for unknown types.
        """
        # Primary: lookup by block_type integer
        block_type = getattr(block, "block_type", None)
        if block_type is not None:
            attr = self._BLOCK_TYPE_TO_ATTR.get(block_type)
            if attr:
                return attr

        # Fallback: scan known content attributes for unknown block types
        for attr in self._KNOWN_CONTENT_ATTRS:
            if getattr(block, attr, None) is not None:
                return attr
        return None

    def _block_to_markdown(
        self,
        block,
        block_map: Dict,
        ordered_counter: Dict[str, int],
        document_id: str = "",
        feishu_access_token: Optional[str] = None,
        mention_labels: Optional[Dict[str, str]] = None,
    ) -> Optional[str]:
        """Convert a single SDK block object to markdown string.

        Uses block_type integer for primary dispatch, with attribute whitelist
        fallback for unknown types. Formatting is data-driven via _TEXT_FORMAT
        and _SPECIAL_BLOCK_HANDLERS tables.
        """
        attr = self._detect_block_attr(block)

        if attr is None:
            return None

        # Skip structural containers (processed via their children)
        if attr in self._SKIP_ATTRS:
            return None

        # Reset ordered list counter when any non-ordered block appears
        if attr != "ordered":
            parent_id = block.parent_id or ""
            if parent_id in ordered_counter:
                del ordered_counter[parent_id]

        # Special blocks (non-text: divider, image, table)
        special_handler = self._SPECIAL_BLOCK_HANDLERS.get(attr)
        if special_handler:
            return getattr(self, special_handler)(
                block,
                block_map,
                document_id=document_id,
                feishu_access_token=feishu_access_token,
                mention_labels=mention_labels,
            )

        # --- Text-bearing blocks: extract elements, apply formatting ---
        content_obj = getattr(block, attr, None)
        if not content_obj or not hasattr(content_obj, "elements") or not content_obj.elements:
            return None

        text = self._extract_text_from_elements(
            content_obj.elements, mention_labels=mention_labels
        )
        if not text:
            return None

        # Headings: heading1 -> #, heading2 -> ##, ...
        if attr.startswith("heading"):
            level = int(attr.replace("heading", "") or "1")
            return f"{'#' * level} {text}"

        # Ordered list (needs counter state)
        if attr == "ordered":
            parent_id = block.parent_id or ""
            counter = ordered_counter.get(parent_id, 0) + 1
            ordered_counter[parent_id] = counter
            return f"{counter}. {text}"

        # Code block (needs language from style)
        if attr == "code":
            lang = ""
            if hasattr(content_obj, "style") and content_obj.style:
                lang = str(getattr(content_obj.style, "language", "") or "")
            return f"```{lang}\n{text}\n```"

        # Todo (needs done state from style)
        if attr == "todo":
            done = False
            if hasattr(content_obj, "style") and content_obj.style:
                done = getattr(content_obj.style, "done", False)
            checkbox = "[x]" if done else "[ ]"
            return f"- {checkbox} {text}"

        # Simple template formatting (bullet, quote, etc.)
        fmt = self._TEXT_FORMAT.get(attr)
        if fmt:
            return fmt.format(text=text)

        # Default: return plain text (covers callout, equation, task, unknown, etc.)
        return text

    @staticmethod
    def _handle_divider(block, block_map: Dict = None, **_) -> str:
        """Convert divider block to markdown."""
        return "---"

    @staticmethod
    def _handle_image(block, block_map: Dict = None, **_) -> Optional[str]:
        """Convert image block to markdown."""
        image = block.image
        if not image:
            return None
        file_token = image.token or ""
        alt_text = getattr(image, "alt", "") or "image"
        return f"![{alt_text}](feishu://image/{file_token})"

    # Image byte-magic signatures → file extension. Sniffed from the raw bytes
    # first, since the actual content is authoritative over a (possibly generic
    # or wrong) Content-Type header.
    _IMAGE_MAGIC = (
        (b"\x89PNG\r\n\x1a\n", ".png"),
        (b"\xff\xd8\xff", ".jpg"),
        (b"GIF87a", ".gif"),
        (b"GIF89a", ".gif"),
        (b"BM", ".bmp"),
    )

    @classmethod
    def _guess_image_ext(cls, content: bytes, content_type: Optional[str]) -> str:
        """Infer an image file extension from the bytes, then Content-Type.

        Feishu media are not guaranteed to be PNG, so we avoid a hardcoded
        extension that would misrepresent JPEG/WebP/GIF bytes to downstream
        consumers (e.g. emitting JPEG bytes as ``data:image/png``). Byte magic
        is checked first because the payload is authoritative; the response
        Content-Type is only a fallback for formats we do not sniff here.
        """
        # WebP: "RIFF....WEBP"
        if len(content) >= 12 and content[:4] == b"RIFF" and content[8:12] == b"WEBP":
            return ".webp"
        for magic, ext in cls._IMAGE_MAGIC:
            if content.startswith(magic):
                return ext
        if content_type:
            ext = get_preferred_extension(content_type)
            if ext:
                return ext
        return ".png"

    @staticmethod
    def _image_filename(file_token: str, ext: str = ".png") -> str:
        """Return a conservative local filename for a Feishu media token."""
        safe_token = re.sub(r"[^A-Za-z0-9_.-]+", "_", file_token).strip("._")
        if not ext.startswith("."):
            ext = f".{ext}"
        return f"{safe_token or 'image'}{ext}"

    def _download_image(
        self,
        file_token: str,
        *,
        feishu_access_token: Optional[str] = None,
        extra: Optional[str] = None,
    ) -> Optional[Tuple[bytes, Optional[str]]]:
        """Download an image from Feishu Drive API by file token.

        Returns a ``(content, content_type)`` tuple, or ``None`` on failure.
        """
        import lark_oapi as lark

        client = self._get_client(use_user_token=bool(feishu_access_token))
        # Match the auth mode used to fetch the document: with a user access
        # token the request must advertise USER, otherwise lark-oapi never
        # injects it (see lark_oapi.core.token.auth.verify) and the download
        # silently fails — dropping images from user-token imports.
        token_type = (
            lark.AccessTokenType.USER if feishu_access_token else lark.AccessTokenType.TENANT
        )
        raw_req = (
            lark.BaseRequest.builder()
            .http_method(lark.HttpMethod.GET)
            .uri(f"/open-apis/drive/v1/medias/{file_token}/download")
            .token_types({token_type})
            .build()
        )
        if extra:
            raw_req.add_query("extra", extra)
        try:
            raw_resp = self._call_api(client.request, raw_req, feishu_access_token)
        except Exception as exc:
            logger.info(
                "Image download failed; omitting image error_type=%s degraded=true",
                type(exc).__name__,
            )
            return None

        if not raw_resp.success():
            raw = getattr(raw_resp, "raw", None)
            http_status = getattr(raw, "status_code", None)
            message = "image download rejected; omitting image"
            if http_status == 403:
                message = (
                    "image download forbidden; omitting image "
                    "(check docs:document.media:download or document export permission)"
                )
            logger.info(
                message,
                extra=safe_log_fields(
                    {
                        "error_code": str(getattr(raw_resp, "code", "")),
                        "http_status_code": http_status,
                        "degraded": True,
                    }
                ),
            )
            return None

        raw = getattr(raw_resp, "raw", None)
        content = getattr(raw, "content", None)
        if not content:
            logger.info("Empty image response; omitting image degraded=true")
            return None
        return content, self._response_content_type(raw)

    @classmethod
    def _response_content_type(cls, raw) -> Optional[str]:
        """Best-effort extraction of the Content-Type header from a lark raw response."""
        return cls._response_header(raw, "content-type")

    @staticmethod
    def _whiteboard_node_markdown(nodes: List[Dict[str, Any]]) -> str:
        """Keep visible text, connector captions and raw diagram source without a VLM."""
        lines: List[str] = []
        for node in nodes:
            pending: List[Tuple[Any, int]] = [(node, 0)]
            while pending:
                value, depth = pending.pop()
                if depth > 64:
                    raise InvalidArgumentError("Feishu whiteboard node nesting limit exceeded")
                if isinstance(value, dict):
                    for key, child in value.items():
                        if key == "syntax" and isinstance(child, dict):
                            code = child.get("code")
                            if isinstance(code, str) and code.strip():
                                syntax_type = child.get("syntax_type")
                                language = (
                                    {1: "plantuml", 2: "mermaid"}.get(syntax_type, "")
                                    if isinstance(syntax_type, int)
                                    else ""
                                )
                                fence = "`" * max(
                                    3, max((len(m) + 1 for m in re.findall(r"`+", code)), default=0)
                                )
                                lines.append(f"{fence}{language}\n{code}\n{fence}")
                        elif key in {"text", "title"} and isinstance(child, str) and child.strip():
                            text = html.escape(child.strip(), quote=False).replace("\n", "\n  ")
                            lines.append(f"- {text}")
                        elif isinstance(child, (dict, list)) and key != "style":
                            pending.append((child, depth + 1))
                elif isinstance(value, list):
                    pending.extend((item, depth + 1) for item in reversed(value))
        return "\n\n".join(lines)

    def _read_whiteboard(
        self, board_token: str, feishu_access_token: Optional[str]
    ) -> _WhiteboardContent:
        from lark_oapi.api.board.v1 import (
            DownloadAsImageWhiteboardRequest,
            ListWhiteboardNodeRequest,
        )

        state = self._whiteboards
        if board_token in state.cache:
            return state.cache[board_token]
        if len(state.cache) >= _MAX_WHITEBOARDS:
            raise InvalidArgumentError("Feishu whiteboard count limit exceeded")

        client = self._get_client(use_user_token=bool(feishu_access_token))
        request = ListWhiteboardNodeRequest.builder().whiteboard_id(board_token).build()
        # Typed WhiteboardNode in lark-oapi 1.5.3 discards fields such as `syntax`.
        # Read the bounded raw response so diagram source and new node types survive.
        response = self._call_api(client.request, request, feishu_access_token)
        if not response.success():
            _raise_from_lark_response(
                response, operation="read whiteboard nodes", required_scope=_WHITEBOARD_READ_SCOPE
            )
        raw = getattr(getattr(response, "raw", None), "content", None)
        if not isinstance(raw, bytes):
            raise OpenVikingError("Invalid Feishu whiteboard response", code="PROCESSING_ERROR")
        if state.json_bytes + len(raw) > _MAX_WHITEBOARD_JSON_BYTES:
            raise InvalidArgumentError("Feishu whiteboard JSON byte limit exceeded")
        try:
            payload = json.loads(raw)
            data = payload.get("data") if isinstance(payload, dict) else None
            nodes = data.get("nodes") if isinstance(data, dict) else None
        except (ValueError, RecursionError) as exc:
            raise OpenVikingError(
                "Invalid Feishu whiteboard JSON response", code="PROCESSING_ERROR"
            ) from exc
        if not isinstance(nodes, list) or any(not isinstance(node, dict) for node in nodes):
            raise OpenVikingError("Invalid Feishu whiteboard nodes", code="PROCESSING_ERROR")
        if state.nodes + len(nodes) > _MAX_WHITEBOARD_NODES:
            raise InvalidArgumentError("Feishu whiteboard node limit exceeded")
        state.nodes += len(nodes)
        state.json_bytes += len(raw)
        content = _WhiteboardContent(self._whiteboard_node_markdown(nodes))

        if self._get_config().download_images:
            image_request = (
                DownloadAsImageWhiteboardRequest.builder().whiteboard_id(board_token).build()
            )
            image_response = self._call_api(
                client.board.v1.whiteboard.download_as_image, image_request, feishu_access_token
            )
            if not image_response.success():
                _raise_from_lark_response(
                    image_response,
                    operation="download whiteboard preview",
                    required_scope=_WHITEBOARD_READ_SCOPE,
                )
            raw_image = getattr(image_response, "raw", None)
            image = getattr(raw_image, "content", None)
            if not isinstance(image, bytes) or not image:
                raise InvalidArgumentError("Feishu whiteboard preview is empty")
            if len(image) > _MAX_WHITEBOARD_PREVIEW_BYTES:
                raise InvalidArgumentError("Feishu whiteboard preview byte limit exceeded")
            if state.media_bytes + len(image) > _MAX_WHITEBOARD_MEDIA_BYTES:
                raise InvalidArgumentError("Feishu whiteboard media byte limit exceeded")
            ext = self._guess_image_ext(image, self._response_content_type(raw_image))
            # Match Markdown's image acceptance policy; otherwise downstream parsing
            # could silently discard a preview after we reported a complete import.
            if not is_valid_image(image, Path(f"whiteboard-preview{ext}")):
                raise InvalidArgumentError("Feishu whiteboard preview is not an ingestible image")
            content.preview = (image, ext)
            state.media_bytes += len(image)

        state.cache[board_token] = content
        return content

    def _whiteboard_block_to_markdown(
        self,
        block,
        block_map: Dict,
        *,
        document_id: str = "",
        feishu_access_token: Optional[str] = None,
        **_,
    ) -> str:
        token = getattr(getattr(block, "board", None), "token", None)
        if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", token):
            raise InvalidArgumentError("Feishu whiteboard block has an invalid token")
        content = self._read_whiteboard(token, feishu_access_token)
        host = urlparse(self._source_url).hostname or "feishu.cn"
        source = (
            f"https://{host}/docx/{quote(document_id, safe='')}"
            f"#{quote(block.block_id or '', safe='')}"
        )
        parts = [f"[Whiteboard]({source})"]
        if content.markdown:
            parts.append(content.markdown)
        if content.preview is not None:
            parts.append(f"![Whiteboard preview](feishu://whiteboard/{token})")
        return "\n\n".join(parts)

    def _resolve_image_refs(
        self,
        markdown: str,
        *,
        feishu_access_token: Optional[str] = None,
        media_download_extras: Optional[_MediaDownloadExtras] = None,
    ) -> Tuple[str, Dict[str, bytes]]:
        """Download Feishu image refs and rewrite them to local relative paths."""
        config = self._get_config()
        if not getattr(config, "download_images", True):
            return markdown, {}

        downloaded_images: Dict[str, bytes] = {}

        def _replace_whiteboard(match: re.Match[str]) -> str:
            token = match.group(2)
            board = self._whiteboards.cache.get(token)
            if board is None or board.preview is None:
                return match.group(0)
            image_bytes, ext = board.preview
            rel_path = f"images/whiteboard_{self._image_filename(token, ext)}"
            downloaded_images[rel_path] = image_bytes
            return f"![{match.group(1)}]({rel_path})"

        markdown = _FEISHU_WHITEBOARD_RE.sub(_replace_whiteboard, markdown)
        matches = list(_FEISHU_IMAGE_RE.finditer(markdown))
        if not matches:
            return markdown, downloaded_images

        token_to_rel_path: Dict[str, str] = {}
        for match in matches:
            file_token = match.group(2)
            if file_token in token_to_rel_path:
                continue

            configured_extras = (media_download_extras or {}).get(file_token)
            if configured_extras:
                # Try protected contexts before the legacy token-only fallback.
                extras: List[Optional[str]] = list(
                    dict.fromkeys(extra for extra in configured_extras if extra)
                )[:_MAX_MEDIA_DOWNLOAD_CONTEXTS]
                extras.append(None)
            else:
                extras = [None]

            downloaded = None
            for extra in extras:
                downloaded = self._download_image(
                    file_token,
                    feishu_access_token=feishu_access_token,
                    extra=extra,
                )
                if downloaded is not None:
                    break
            if downloaded is None:
                continue
            image_bytes, content_type = downloaded

            ext = self._guess_image_ext(image_bytes, content_type)
            rel_path = f"images/{self._image_filename(file_token, ext)}"
            token_to_rel_path[file_token] = rel_path
            downloaded_images[rel_path] = image_bytes

        if not downloaded_images:
            return markdown, {}

        def _replace(match: re.Match[str]) -> str:
            alt_text = match.group(1)
            file_token = match.group(2)
            rel_path = token_to_rel_path.get(file_token)
            if not rel_path:
                return match.group(0)
            return f"![{alt_text}]({rel_path})"

        return _FEISHU_IMAGE_RE.sub(_replace, markdown), downloaded_images

    @staticmethod
    def _format_docx_mention(user_id: str, name: str = "", email: str = "") -> str:
        name, email = name.strip(), email.strip()
        if not name and not email:
            return f"@{user_id}"
        def escape(value: str) -> str:
            value = html.escape(re.sub(r"[\r\n]+", " ", value), quote=False)
            return re.sub(r"([\\`*[\]~])", r"\\\1", value)

        display_name = re.sub(r"(?<!\w)_|_(?!\w)", r"\\_", escape(name)) if name else user_id
        return f"@{display_name}（{escape(email) if email else user_id}）"

    def _extract_text_from_elements(
        self, elements, *, mention_labels: Optional[Dict[str, str]] = None
    ) -> str:
        """Convert Feishu TextElement SDK objects to formatted text."""
        if not elements:
            return ""
        parts = []
        for element in elements:
            # TextRun
            text_run = element.text_run
            if text_run:
                content = text_run.content or ""
                style = text_run.text_element_style
                content = self._apply_text_style(content, style)
                parts.append(content)
                continue

            # MentionUser
            mention_user = element.mention_user
            if mention_user:
                user_id = _getattr_safe(mention_user, "user_id", "user")
                parts.append((mention_labels or {}).get(user_id, f"@{user_id}"))
                continue

            # MentionDoc
            mention_doc = element.mention_doc
            if mention_doc:
                title = _getattr_safe(mention_doc, "title", "document")
                url = _getattr_safe(mention_doc, "url", "")
                parts.append(f"[{title}]({url})" if url else str(title))
                continue

            # Equation
            equation = element.equation
            if equation:
                parts.append(f"${_getattr_safe(equation, 'content', '')}$")
                continue

        return "".join(parts)

    @staticmethod
    def _apply_text_style(text: str, style) -> str:
        """Apply markdown formatting based on TextElementStyle SDK object."""
        if not text or not style:
            return text
        # inline_code (SDK uses 'inline_code', not 'code_inline')
        if getattr(style, "inline_code", False):
            return f"`{text}`"
        # link
        link = getattr(style, "link", None)
        if link:
            url = _getattr_safe(link, "url", "")
            if url:
                text = f"[{text}]({url})"
        if getattr(style, "bold", False):
            text = f"**{text}**"
        if getattr(style, "italic", False):
            text = f"*{text}*"
        if getattr(style, "strikethrough", False):
            text = f"~~{text}~~"
        return text

    def _table_block_to_markdown(
        self,
        block,
        block_map: Dict,
        *,
        document_id: str = "",
        feishu_access_token: Optional[str] = None,
        mention_labels: Optional[Dict[str, str]] = None,
        **_,
    ) -> Optional[str]:
        """Convert table block to markdown table."""
        table = block.table
        children = block.children
        if not table or not children:
            return None

        prop = table.property
        if not prop:
            return None
        row_size = prop.row_size or 0
        col_size = prop.column_size or 0
        if not row_size or not col_size:
            return None

        rows = []
        for row_idx in range(row_size):
            row = []
            for col_idx in range(col_size):
                cell_idx = row_idx * col_size + col_idx
                if cell_idx < len(children):
                    cell_block_id = children[cell_idx]
                    cell_block = block_map.get(cell_block_id)
                    cell_text = self._render_table_cell(
                        cell_block,
                        block_map,
                        document_id=document_id,
                        feishu_access_token=feishu_access_token,
                        mention_labels=mention_labels,
                    )
                    row.append(cell_text)
                else:
                    row.append("")
            rows.append(row)

        return format_table_to_markdown(rows, has_header=True) if rows else None

    def _render_table_cell(
        self,
        cell_block,
        block_map: Dict,
        *,
        document_id: str = "",
        feishu_access_token: Optional[str] = None,
        mention_labels: Optional[Dict[str, str]] = None,
    ) -> str:
        """Render cell blocks before the shared table formatter folds line breaks."""
        if not cell_block or not cell_block.children:
            return ""
        parts = []
        ordered_counter: Dict[str, int] = {}
        pending = [(child_id, 0) for child_id in reversed(cell_block.children)]
        seen = {cell_block.block_id}
        while pending:
            child_id, depth = pending.pop()
            if child_id in seen:
                continue
            seen.add(child_id)
            child = block_map.get(child_id)
            if not child:
                continue
            content = self._block_to_markdown(
                child,
                block_map,
                ordered_counter,
                document_id=document_id,
                feishu_access_token=feishu_access_token,
                mention_labels=mention_labels,
            )
            if content is not None:
                indent = "&nbsp;" * (4 * depth)
                parts.append(indent + content.replace("\n", "\n" + indent))
            # Nested tables already own their descendants through their cell renderer.
            attr = self._detect_block_attr(child)
            if attr != "table":
                child_depth = depth + (attr in {"ordered", "bullet"})
                pending.extend(
                    (child_id, child_depth) for child_id in reversed(child.children or [])
                )
        return "\n".join(parts)

    def _embedded_sheet_to_markdown(
        self,
        block,
        block_map: Dict = None,
        *,
        document_id: str = "",
        feishu_access_token: Optional[str] = None,
        **_,
    ) -> Optional[str]:
        """Convert an embedded spreadsheet block in a docx document."""
        import lark_oapi as lark

        client = self._get_client(use_user_token=bool(feishu_access_token))
        token_type = (
            lark.AccessTokenType.USER if feishu_access_token else lark.AccessTokenType.TENANT
        )
        request = (
            lark.BaseRequest.builder()
            .http_method(lark.HttpMethod.GET)
            .uri(
                f"/open-apis/docx/v1/documents/{document_id or block.parent_id}"
                f"/blocks/{block.block_id}"
            )
            .token_types({token_type})
            .build()
        )
        response = self._call_api(client.request, request, feishu_access_token)
        if not response.success():
            logger.info(
                "Embedded sheet inspection failed; omitting sheet",
                extra=safe_log_fields(
                    {"error_code": str(getattr(response, "code", "")), "degraded": True}
                ),
            )
            return None

        data = json.loads(response.raw.content)
        sheet_token = data.get("data", {}).get("block", {}).get("sheet", {}).get("token", "")
        parts = sheet_token.rsplit("_", 1)
        if len(parts) != 2:
            return None

        spreadsheet_token, sheet_id = parts
        try:
            rows = self._read_sheet_range(
                spreadsheet_token,
                sheet_id,
                max_rows=100,
                max_cols=26,
                feishu_access_token=feishu_access_token,
            )
        except Exception as exc:
            logger.info(
                "Embedded sheet read failed; omitting sheet error_type=%s degraded=true",
                type(exc).__name__,
            )
            return None

        return format_table_to_markdown(rows, has_header=True) if rows else None

    def _parse_sheets(
        self,
        token: str,
        feishu_access_token: Optional[str] = None,
        *,
        media_download_extras: Optional[_MediaDownloadExtras] = None,
    ) -> Tuple[str, str]:
        """Fetch a Feishu spreadsheet and convert it to Markdown."""
        config = self._get_config()
        metadata = self._fetch_spreadsheet_metadata(
            token,
            feishu_access_token=feishu_access_token,
        )
        title = (metadata.get("properties") or {}).get("title") or "Spreadsheet"
        sheets = metadata.get("sheets") or []
        markdown_parts = [f"# {title}", f"**Sheets:** {len(sheets)}"]
        for sheet in sheets:
            sheet_id = sheet.get("sheetId") or ""
            sheet_title = sheet.get("title") or sheet_id
            parts = [f"## Sheet: {sheet_title}"]

            block_info = sheet.get("blockInfo")
            if block_info:
                block_type = block_info.get("blockType") or "unknown"
                if block_type != "BITABLE_BLOCK":
                    parts.append(f"*Unsupported sheet block: {block_type}*")
                else:
                    block_token = block_info.get("blockToken") or ""
                    tokens = block_token.rsplit("_", 1)
                    if len(tokens) != 2 or not all(tokens):
                        parts.append("*Invalid embedded bitable token*")
                    else:
                        bitable, _ = self._parse_bitable(
                            tokens[0],
                            feishu_access_token,
                            table_id=tokens[1],
                            table_name=sheet_title,
                            media_download_extras=media_download_extras,
                        )
                        parts.append(bitable or "*Empty bitable*")
                markdown_parts.append("\n\n".join(parts))
                continue

            row_count = int(sheet.get("rowCount") or 0)
            col_count = int(sheet.get("columnCount") or 0)
            if not row_count or not col_count:
                parts.append("*Empty sheet*")
                markdown_parts.append("\n\n".join(parts))
                continue

            rows_to_read = min(row_count, config.max_rows_per_sheet)
            rows = self._read_sheet_range(
                token,
                sheet_id,
                rows_to_read,
                col_count,
                feishu_access_token=feishu_access_token,
            )
            if rows:
                actual_cols = max(len(row) for row in rows)
                parts.append(f"**Dimensions:** {len(rows)} rows x {actual_cols} columns")
                parts.append(format_table_to_markdown(rows, has_header=True))
            else:
                parts.append("*Empty sheet*")
            if row_count > config.max_rows_per_sheet:
                parts.append(
                    f"\n*... {row_count - config.max_rows_per_sheet} more rows truncated ...*"
                )
            if col_count > 26:
                parts.append(f"\n*... {col_count - 26} columns after Z omitted ...*")
            markdown_parts.append("\n\n".join(parts))

        return "\n\n".join(markdown_parts), title

    def _fetch_spreadsheet_metadata(
        self,
        token: str,
        *,
        feishu_access_token: Optional[str] = None,
    ) -> Dict[str, Any]:
        import lark_oapi as lark

        client = self._get_client(use_user_token=bool(feishu_access_token))
        token_type = (
            lark.AccessTokenType.USER if feishu_access_token else lark.AccessTokenType.TENANT
        )
        metadata_request = (
            lark.BaseRequest.builder()
            .http_method(lark.HttpMethod.GET)
            .uri(f"/open-apis/sheets/v2/spreadsheets/{token}/metainfo")
            .token_types({token_type})
            .build()
        )
        metadata_response = self._call_api(
            client.request,
            metadata_request,
            feishu_access_token,
        )
        if not metadata_response.success():
            _raise_from_lark_response(
                metadata_response,
                operation=f"fetch spreadsheet metadata for {token}",
                resource=token,
            )
        return json.loads(metadata_response.raw.content).get("data", {})

    def _read_sheet_range(
        self,
        token: str,
        sheet_id: str,
        max_rows: int,
        max_cols: int,
        feishu_access_token: Optional[str] = None,
    ) -> List[List[str]]:
        """Read a bounded cell range from a Feishu spreadsheet."""
        import lark_oapi as lark

        client = self._get_client(use_user_token=bool(feishu_access_token))
        # ponytail: the existing importer reads A:Z only; add chunked ranges if wider
        # spreadsheet imports become a real requirement.
        end_col = self._col_number_to_letter(min(max_cols, 26))
        cell_range = f"{sheet_id}!A1:{end_col}{max_rows}"
        token_type = (
            lark.AccessTokenType.USER if feishu_access_token else lark.AccessTokenType.TENANT
        )
        request = (
            lark.BaseRequest.builder()
            .http_method(lark.HttpMethod.GET)
            .uri(f"/open-apis/sheets/v2/spreadsheets/{token}/values/{cell_range}")
            .token_types({token_type})
            .build()
        )
        response = self._call_api(client.request, request, feishu_access_token)
        if not response.success():
            _raise_from_lark_response(
                response,
                operation=f"read spreadsheet range {cell_range}",
                resource=token,
            )

        data = json.loads(response.raw.content)
        values = data.get("data", {}).get("valueRange", {}).get("values", [])
        formatted = [[self._format_sheet_cell(cell) for cell in row] for row in values]
        return self._trim_sheet_rows(formatted)

    @classmethod
    def _format_sheet_cell(cls, cell: Any) -> str:
        """Normalize Feishu sheet cell values, including @mention dicts and rich-text segments."""
        if cell is None:
            return ""
        if isinstance(cell, dict):
            cell_type = str(cell.get("type") or "").lower()
            category = str(cell.get("category") or "").lower()
            if cell_type == "mention" or category == "at-user-block":
                text = cell.get("text") or cell.get("name") or cell.get("en_name") or ""
                return str(text)
            if cell.get("text") is not None:
                text = str(cell["text"])
                link = cell.get("link")
                if isinstance(link, str) and link and link != text and cell_type == "url":
                    return f"[{text}]({link})"
                return text
            if cell.get("name") is not None:
                return str(cell["name"])
        if isinstance(cell, list):
            return "".join(cls._format_sheet_cell(part) for part in cell)
        return str(cell)

    @staticmethod
    def _trim_sheet_rows(rows: List[List[str]]) -> List[List[str]]:
        """Drop completely empty rows and trim trailing completely empty columns."""
        # The formatter pads ragged rows. Keep interior gaps at their original indices.
        trimmed = []
        for row in rows:
            end = len(row)
            while end and not row[end - 1].strip():
                end -= 1
            if end:
                trimmed.append(row[:end])
        return trimmed

    @staticmethod
    def _col_number_to_letter(number: int) -> str:
        return chr(ord("A") + number - 1) if 1 <= number <= 26 else "Z"

    def _parse_bitable(
        self,
        app_token: str,
        feishu_access_token: Optional[str] = None,
        *,
        table_id: Optional[str] = None,
        table_name: Optional[str] = None,
        view_id: Optional[str] = None,
        media_download_extras: Optional[_MediaDownloadExtras] = None,
    ) -> Tuple[str, str]:
        """Fetch a Feishu bitable app and convert it to Markdown."""
        if view_id and not table_id:
            raise ValueError("Feishu Base URL with 'view' must also include 'table'")

        from lark_oapi.api.bitable.v1 import (
            ListAppTableFieldRequest,
            ListAppTableRecordRequest,
        )

        client = self._get_client(use_user_token=bool(feishu_access_token))
        config = self._get_config()
        if table_id:
            tables = [(table_id, table_name or table_id)]
            title = table_name or table_id
            if view_id:
                title = f"{title} ({view_id})"
            markdown_parts = []
            heading = "###"
        else:
            table_models = self._list_bitable_tables(
                app_token,
                feishu_access_token=feishu_access_token,
            )
            tables = [(table.table_id, table.name or table.table_id) for table in table_models]
            title = f"Bitable ({len(tables)} tables)"
            markdown_parts = [f"# {title}"]
            heading = "##"

        for current_table_id, current_table_name in tables:
            fields = []
            page_token = None
            while True:
                builder = (
                    ListAppTableFieldRequest.builder()
                    .app_token(app_token)
                    .table_id(current_table_id)
                    .page_size(100)
                )
                if page_token:
                    builder = builder.page_token(page_token)
                fields_response = self._call_api(
                    client.bitable.v1.app_table_field.list,
                    builder.build(),
                    feishu_access_token,
                )
                if not fields_response.success():
                    _raise_from_lark_response(
                        fields_response,
                        operation=f"list fields for bitable table {current_table_id}",
                        resource=app_token,
                    )
                fields.extend(fields_response.data.items or [])
                if not getattr(fields_response.data, "has_more", False):
                    break
                page_token = getattr(fields_response.data, "page_token", None)
                if not page_token:
                    raise RuntimeError(
                        f"Feishu returned more fields for table {current_table_id} "
                        "without a page token"
                    )
            field_names = [field.field_name for field in fields]
            field_ids = {
                field.field_name: field.field_id
                for field in fields
                if getattr(field, "field_name", None) and getattr(field, "field_id", None)
            }

            records = []
            page_token = None
            records_truncated = False
            while len(records) < config.max_records_per_table:
                remaining = config.max_records_per_table - len(records)
                builder = (
                    ListAppTableRecordRequest.builder()
                    .app_token(app_token)
                    .table_id(current_table_id)
                    .page_size(min(remaining, 500))
                )
                if view_id:
                    builder = builder.view_id(view_id)
                if page_token:
                    builder = builder.page_token(page_token)
                records_response = self._call_api(
                    client.bitable.v1.app_table_record.list,
                    builder.build(),
                    feishu_access_token,
                )
                if not records_response.success():
                    _raise_from_lark_response(
                        records_response,
                        operation=f"list records for bitable table {current_table_id}",
                        resource=app_token,
                    )
                items = records_response.data.items or []
                records.extend(items[:remaining])
                has_more = bool(records_response.data.has_more)
                if len(items) > remaining:
                    records_truncated = True
                    break
                if not has_more:
                    break
                if len(records) >= config.max_records_per_table:
                    records_truncated = True
                    break
                page_token = records_response.data.page_token
                if not page_token:
                    raise RuntimeError(
                        f"Feishu returned more records for table {current_table_id} "
                        "without a page token"
                    )

            parts = [f"{heading} {current_table_name}", f"**Records:** {len(records)}"]
            if field_names and records:
                rows = [field_names]
                for record in records:
                    record_fields = record.fields or {}
                    row = []
                    for name in field_names:
                        value = record_fields.get(name, "")
                        row.append(self._format_bitable_field(value))
                        if media_download_extras is not None:
                            self._collect_bitable_media_extras(
                                value,
                                table_id=current_table_id,
                                field_id=field_ids.get(name),
                                record_id=getattr(record, "record_id", None),
                                media_download_extras=media_download_extras,
                            )
                    rows.append(row)
                parts.append(format_table_to_markdown(rows, has_header=True))
            if records_truncated:
                parts.append(f"\n*... records truncated at {config.max_records_per_table} ...*")
            markdown_parts.append("\n\n".join(parts))

        return "\n\n".join(markdown_parts), title

    def _list_bitable_tables(
        self,
        app_token: str,
        *,
        feishu_access_token: Optional[str] = None,
    ) -> List[Any]:
        from lark_oapi.api.bitable.v1 import ListAppTableRequest

        client = self._get_client(use_user_token=bool(feishu_access_token))
        table_models = []
        page_token = None
        while True:
            builder = ListAppTableRequest.builder().app_token(app_token).page_size(100)
            if page_token:
                builder = builder.page_token(page_token)
            tables_response = self._call_api(
                client.bitable.v1.app_table.list,
                builder.build(),
                feishu_access_token,
            )
            if not tables_response.success():
                _raise_from_lark_response(
                    tables_response,
                    operation=f"list bitable tables for {app_token}",
                    resource=app_token,
                )
            table_models.extend(tables_response.data.items or [])
            if not getattr(tables_response.data, "has_more", False):
                break
            page_token = getattr(tables_response.data, "page_token", None)
            if not page_token:
                raise RuntimeError("Feishu returned more bitable tables without a page token")
        return table_models

    def _probe_bitable_table(
        self,
        app_token: str,
        table_id: str,
        *,
        view_id: Optional[str] = None,
        feishu_access_token: Optional[str] = None,
    ) -> None:
        from lark_oapi.api.bitable.v1 import (
            ListAppTableFieldRequest,
            ListAppTableRecordRequest,
        )

        client = self._get_client(use_user_token=bool(feishu_access_token))
        fields_response = self._call_api(
            client.bitable.v1.app_table_field.list,
            ListAppTableFieldRequest.builder()
            .app_token(app_token)
            .table_id(table_id)
            .page_size(1)
            .build(),
            feishu_access_token,
        )
        if not fields_response.success():
            _raise_from_lark_response(
                fields_response,
                operation=f"probe bitable fields for table {table_id}",
                resource=app_token,
            )

        record_builder = (
            ListAppTableRecordRequest.builder().app_token(app_token).table_id(table_id).page_size(1)
        )
        if view_id:
            record_builder = record_builder.view_id(view_id)
        records_response = self._call_api(
            client.bitable.v1.app_table_record.list,
            record_builder.build(),
            feishu_access_token,
        )
        if not records_response.success():
            _raise_from_lark_response(
                records_response,
                operation=f"probe bitable records for table {table_id}",
                resource=app_token,
            )

    @classmethod
    def _collect_bitable_media_extras(
        cls,
        value: Any,
        *,
        table_id: str,
        field_id: Optional[str],
        record_id: Optional[str],
        media_download_extras: _MediaDownloadExtras,
    ) -> None:
        """Collect transient permission contexts for image refs emitted from a cell."""
        if isinstance(value, list):
            for item in value:
                cls._collect_bitable_media_extras(
                    item,
                    table_id=table_id,
                    field_id=field_id,
                    record_id=record_id,
                    media_download_extras=media_download_extras,
                )
            return
        if not isinstance(value, dict):
            return

        file_token = value.get("file_token")
        name = str(value.get("name") or "image")
        media_type = value.get("type") or mimetypes.guess_type(name)[0]
        if not file_token or not str(media_type).lower().startswith("image/"):
            return

        contexts = media_download_extras.setdefault(str(file_token), [])
        if field_id and record_id:
            extra = json.dumps(
                {
                    "bitablePerm": {
                        "tableId": table_id,
                        "attachments": {field_id: {record_id: [str(file_token)]}},
                    }
                },
                separators=(",", ":"),
            )
            context_count = sum(context is not None for context in contexts)
            if extra not in contexts and context_count < _MAX_MEDIA_DOWNLOAD_CONTEXTS:
                contexts.append(extra)
        elif None not in contexts:
            contexts.append(None)

    @classmethod
    def _format_bitable_field(cls, value: Any) -> str:
        """Render the common structured values returned by bitable fields."""
        if value is None:
            return ""
        if isinstance(value, list):
            return ", ".join(cls._format_bitable_field(item) for item in value)
        if isinstance(value, dict):
            file_token = value.get("file_token")
            name = str(value.get("name") or "image")
            media_type = value.get("type") or mimetypes.guess_type(name)[0]
            if file_token and str(media_type).lower().startswith("image/"):
                return f"![{name}](feishu://image/{file_token})"
            return str(value.get("text", value.get("name", value)))
        return str(value)
