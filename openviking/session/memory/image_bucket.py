# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Persist session image parts in the per-user memory bucket."""

from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import re
from datetime import datetime, timezone
from typing import TYPE_CHECKING, Any, List, Optional

from openviking.core.namespace import BUCKET_USER_ROOT, owner_space_for_uri, uri_parts
from openviking.message import Message
from openviking.message.part import ImagePart
from openviking.observability.log_safety import short_hash
from openviking.parse.network import (
    ParserNetworkContext,
    ParserNetworkOperation,
    create_parser_httpx_client,
)
from openviking.session.memory.utils.link_renderer import LinkRenderer
from openviking.utils.image_input import MAX_IMAGE_INPUT_DOWNLOAD_BYTES
from openviking.utils.image_search import is_data_image_uri, is_http_url, is_viking_uri
from openviking.utils.multimodal import detect_image_format_or_none
from openviking.utils.network_guard import (
    build_httpx_request_validation_hooks,
    ensure_public_remote_target,
)
from openviking.utils.time_utils import parse_iso_datetime

if TYPE_CHECKING:
    from openviking.server.identity import RequestContext
    from openviking.storage.viking_fs import VikingFS

MEMORY_BUCKET_SUBDIR = "memory"
_HTTP_TIMEOUT_SECONDS = 30.0
_IMAGE_EXT_BY_MIME = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/bmp": "bmp",
    "image/tiff": "tiff",
    "image/ico": "ico",
    "image/x-icon": "ico",
    "image/vnd.microsoft.icon": "ico",
    "image/icns": "icns",
    "image/sgi": "sgi",
    "image/jp2": "jp2",
    "image/heic": "heic",
    "image/heif": "heif",
    "image/avif": "avif",
    "image/svg+xml": "svg",
}
_MEMORY_BUCKET_IMAGE_URI_RE = re.compile(
    rf"{re.escape(BUCKET_USER_ROOT)}/[a-zA-Z0-9_.@-]+/memory/"
    r"[^\s<>\]\)\"'，。；：！？、,;:!?（）【】《》]+"
)


def memory_bucket_root(ctx: "RequestContext") -> str:
    """Return the per-user memory bucket root."""
    return f"{BUCKET_USER_ROOT}/{ctx.user.user_id}/{MEMORY_BUCKET_SUBDIR}"


def is_memory_bucket_image_uri(uri: str, *, user_id: Optional[str] = None) -> bool:
    """Return whether uri points below ``viking://buckets/user/{uid}/memory``."""
    try:
        parts = uri_parts(uri)
    except ValueError:
        return False
    if len(parts) < 5 or parts[:2] != ["buckets", "user"]:
        return False
    if parts[3] != MEMORY_BUCKET_SUBDIR:
        return False
    return user_id is None or parts[2] == user_id


def contains_memory_bucket_image_uri(content: str, *, user_id: Optional[str] = None) -> bool:
    """Return whether text contains a memory bucket image URI.

    When ``user_id`` is given, only URIs owned by that user count; this keeps
    cross-user bucket references out of extraction context.
    """
    text = content or ""
    if user_id is None:
        return bool(_MEMORY_BUCKET_IMAGE_URI_RE.search(text))
    return any(
        is_memory_bucket_image_uri(match.group(0), user_id=user_id)
        for match in _MEMORY_BUCKET_IMAGE_URI_RE.finditer(text)
    )


def keep_owned_memory_image_links(uri: str, content: str) -> str:
    """Keep only the card owner's memory image links, leaving other labels as text."""
    owner = owner_space_for_uri(uri)
    return LinkRenderer.strip_matching_links(
        content, lambda target: not is_memory_bucket_image_uri(target, user_id=owner)
    )


def strip_memory_image_links(content: str) -> str:
    """Replace memory image links with their labels without touching other links."""
    if BUCKET_USER_ROOT not in content:
        return content
    return LinkRenderer.strip_matching_links(content, is_memory_bucket_image_uri)


def memory_bucket_image_uri(
    ctx: "RequestContext",
    *,
    created_at: Any,
    data: bytes,
) -> str:
    """Build the content-addressed calendar path for one stored image."""
    year, month, day = _bucket_date_parts(created_at)
    mime_type = detect_image_format_or_none(data)
    ext = _IMAGE_EXT_BY_MIME.get(mime_type) if mime_type else None
    if ext is None:
        raise ValueError("Unsupported or invalid image data")
    digest = hashlib.sha256(data).hexdigest()[:16]
    return f"{memory_bucket_root(ctx)}/{year}/{month}/{day}/{digest}.{ext}"


def _bucket_date_parts(created_at: Any) -> tuple[str, str, str]:
    dt: Optional[datetime] = None
    if isinstance(created_at, datetime):
        dt = created_at
    elif created_at:
        try:
            dt = parse_iso_datetime(str(created_at))
        except (TypeError, ValueError):
            dt = None
    if dt is None:
        dt = datetime.now(timezone.utc)
    elif dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    else:
        dt = dt.astimezone(timezone.utc)
    return f"{dt.year:04d}", f"{dt.month:02d}", f"{dt.day:02d}"


def _decode_data_image_uri(url: str) -> bytes:
    header, _, payload = url.partition(",")
    if not payload or ";base64" not in header.lower():
        raise ValueError("Unsupported image data URI")
    if len(payload) > (MAX_IMAGE_INPUT_DOWNLOAD_BYTES * 4 // 3) + 4:
        raise ValueError("Image exceeds the image size limit")
    try:
        data = base64.b64decode(payload)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("Invalid base64 image data URI") from exc
    if len(data) > MAX_IMAGE_INPUT_DOWNLOAD_BYTES:
        raise ValueError("Image exceeds the image size limit")
    return data


async def _download_http_image(url: str) -> bytes:
    await asyncio.to_thread(ensure_public_remote_target, url)
    client = create_parser_httpx_client(
        ParserNetworkContext(ParserNetworkOperation.HTTP_RESOURCE, url),
        timeout=_HTTP_TIMEOUT_SECONDS,
        follow_redirects=True,
        event_hooks=build_httpx_request_validation_hooks(ensure_public_remote_target),
        trust_env=False,
    )
    async with client:
        async with client.stream("GET", url) as response:
            response.raise_for_status()
            content_type = response.headers.get("content-type", "")
            media_type = content_type.split(";", 1)[0].strip().lower()
            if not media_type.startswith("image/"):
                raise ValueError("HTTP response is not an image")
            content_length = response.headers.get("content-length")
            if content_length:
                try:
                    declared = int(content_length)
                except ValueError:
                    declared = 0
                if declared > MAX_IMAGE_INPUT_DOWNLOAD_BYTES:
                    raise ValueError("Image exceeds the image size limit")
            chunks: List[bytes] = []
            total = 0
            async for chunk in response.aiter_bytes():
                total += len(chunk)
                if total > MAX_IMAGE_INPUT_DOWNLOAD_BYTES:
                    raise ValueError("Image exceeds the image size limit")
                chunks.append(chunk)
            return b"".join(chunks)


async def _bucket_image_exists(
    viking_fs: "VikingFS", uri: str, ctx: "RequestContext"
) -> bool:
    try:
        return await viking_fs.exists(uri, ctx=ctx)
    except Exception:
        # Existence checks are an optimization; fall back to the idempotent write.
        return False


async def _store_image_part(
    part: ImagePart,
    *,
    message: Message,
    viking_fs: "VikingFS",
    ctx: "RequestContext",
    known_targets: Optional[set[str]] = None,
    allow_http: bool = True,
) -> Optional[str]:
    url = (part.url or "").strip()
    if not url:
        return None
    if is_viking_uri(url):
        if is_memory_bucket_image_uri(url, user_id=ctx.user.user_id):
            return url
        data = await viking_fs.read_file_bytes(
            url, ctx=ctx, max_bytes=MAX_IMAGE_INPUT_DOWNLOAD_BYTES
        )
    elif is_data_image_uri(url):
        data = await asyncio.to_thread(_decode_data_image_uri, url)
    elif is_http_url(url):
        if not allow_http:
            return None
        data = await _download_http_image(url)
    else:
        return None
    if not data:
        raise ValueError("Image data is empty")
    target_uri = await asyncio.to_thread(
        memory_bucket_image_uri, ctx, created_at=message.created_at, data=data
    )
    if known_targets is not None and target_uri in known_targets:
        return target_uri
    if not await _bucket_image_exists(viking_fs, target_uri, ctx):
        await viking_fs.write_file_bytes(target_uri, data, ctx=ctx)
    if known_targets is not None:
        known_targets.add(target_uri)
    return target_uri


def _log_persist_failure(
    logger: Any, message: Message, url: str, exc: Exception, *, dropped: bool = False
) -> None:
    if logger is None:
        return
    scheme = url.split(":", 1)[0] if ":" in url else "unknown"
    logger.info(
        "message image bucket persist failed; %s message_hash=%s "
        "source_hash=%s source_scheme=%s error_type=%s",
        "dropping data URI" if dropped else "keeping original URL",
        short_hash(str(getattr(message, "id", ""))),
        short_hash(url),
        scheme,
        type(exc).__name__,
        extra={"degraded": True, "error_type": type(exc).__name__, "dropped": dropped},
    )


async def persist_message_images(
    messages: List[Message],
    *,
    viking_fs: Optional["VikingFS"],
    ctx: Optional["RequestContext"],
    logger: Any = None,
    allow_http: bool = True,
) -> int:
    """Store message image parts in the user's memory bucket and rewrite their URLs."""
    if viking_fs is None or ctx is None:
        return 0
    stored = 0
    known_targets: set[str] = set()
    failed_sources: set[str] = set()
    for message in messages:
        parts = getattr(message, "parts", None) or []
        replacement_parts: Optional[List[Any]] = None
        for index, part in enumerate(parts):
            if not isinstance(part, ImagePart):
                continue
            source_url = (part.url or "").strip()
            if source_url and source_url in failed_sources:
                if is_data_image_uri(source_url):
                    if replacement_parts is None:
                        replacement_parts = list(parts)
                    replacement_parts[index] = None
                continue
            try:
                target_uri = await _store_image_part(
                    part,
                    message=message,
                    viking_fs=viking_fs,
                    ctx=ctx,
                    known_targets=known_targets,
                    allow_http=allow_http,
                )
            except Exception as exc:
                if source_url:
                    failed_sources.add(source_url)
                drop = bool(source_url and is_data_image_uri(source_url))
                if drop:
                    if replacement_parts is None:
                        replacement_parts = list(parts)
                    replacement_parts[index] = None
                _log_persist_failure(logger, message, part.url or "", exc, dropped=drop)
                continue
            if not target_uri or target_uri == part.url:
                continue
            if replacement_parts is None:
                replacement_parts = list(parts)
            replacement_parts[index] = ImagePart(url=target_uri, detail=part.detail)
            stored += 1
        if replacement_parts is not None:
            message.parts = [part for part in replacement_parts if part is not None]
    return stored
