# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Helpers for handling multimodal request data safely."""

from __future__ import annotations

import base64
from pathlib import Path
from typing import Any, Callable

IMAGE_MIME_BY_EXTENSION = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".dib": "image/bmp",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
    ".ico": "image/x-icon",
    ".icns": "image/icns",
    ".sgi": "image/sgi",
    ".jp2": "image/jp2",
    ".heic": "image/heic",
    ".heif": "image/heif",
    ".avif": "image/avif",
    ".svg": "image/svg+xml",
}


def detect_image_format_or_none(data: bytes) -> str | None:
    """Return the image MIME type detected from magic bytes, or None when unknown."""
    if len(data) < 8:
        return None

    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:2] == b"\xff\xd8":
        return "image/jpeg"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if data[:4] == b"RIFF" and len(data) >= 12 and data[8:12] == b"WEBP":
        return "image/webp"
    if data[:2] == b"BM":
        return "image/bmp"
    if data[:4] in (b"II*\x00", b"MM\x00*"):
        return "image/tiff"
    if data[:4] == b"\x00\x00\x01\x00":
        return "image/ico"
    if data[:4] == b"icns":
        return "image/icns"
    if data[:2] == b"\x01\xda":
        return "image/sgi"
    if data[:8] == b"\x00\x00\x00\x0cjP  " or data[:4] == b"\xff\x4f\xff\x51":
        return "image/jp2"
    if len(data) >= 12 and data[4:8] == b"ftyp":
        brand = data[8:12]
        if brand in (b"heic", b"heix", b"hevc", b"hevx", b"heim", b"heis", b"hevm", b"hevs"):
            return "image/heic"
        if brand in (b"heif", b"mif1", b"msf1"):
            return "image/heif"
        if brand in (b"avif", b"avis"):
            return "image/avif"
    svg_sample = _svg_probe_sample(data[:512])
    if svg_sample.startswith(b"<svg") or (
        svg_sample.startswith(b"<?xml") and b"<svg" in svg_sample
    ):
        return "image/svg+xml"
    return None


def _svg_probe_sample(sample: bytes) -> bytes:
    """Normalize a leading Unicode BOM so SVG prefix sniffing sees the markup."""
    if sample.startswith(b"\xef\xbb\xbf"):
        return sample[len(b"\xef\xbb\xbf") :].lstrip()
    if sample.startswith((b"\xff\xfe", b"\xfe\xff")):
        # UTF-16 SVG documents encode "<svg" as interleaved zero bytes; decode
        # a bounded prefix (ignoring a truncated trailing code unit) to UTF-8.
        try:
            return sample.decode("utf-16", errors="ignore").encode("utf-8").lstrip()
        except UnicodeError:
            return b""
    return sample.lstrip()


def detect_image_format(data: bytes, logger: Any) -> str:
    """Detect image MIME type from magic bytes, logging PNG fallbacks through the caller."""
    detected = detect_image_format_or_none(data)
    if detected is not None:
        return detected
    if len(data) < 8:
        logger.info(
            "image input too small; using png format total=%d degraded=true",
            len(data),
            extra={"total": len(data), "degraded": True},
        )
    else:
        logger.info(
            "image format unknown; using png format degraded=true", extra={"degraded": True}
        )
    return "image/png"


def prepare_image(
    image: str | Path | bytes, detect_format: Callable[[bytes], str]
) -> dict[str, Any]:
    """Encode bytes or a local file as an image_url part; pass HTTP URLs through."""
    if isinstance(image, bytes):
        b64 = base64.b64encode(image).decode("utf-8")
        mime_type = detect_format(image)
    elif isinstance(image, Path) or (
        isinstance(image, str) and not image.startswith(("http://", "https://"))
    ):
        path = Path(image)
        mime_type = IMAGE_MIME_BY_EXTENSION.get(path.suffix.lower(), "image/png")
        with open(path, "rb") as f:
            data = f.read()
        b64 = base64.b64encode(data).decode("utf-8")
    else:
        return {"type": "image_url", "image_url": {"url": image}}
    return {"type": "image_url", "image_url": {"url": f"data:{mime_type};base64,{b64}"}}


def redact_image_data_urls(value: Any) -> Any:
    """Return a copy with inline image payloads replaced by compact placeholders."""
    if isinstance(value, str):
        if value.lower().startswith("data:image/") and ";base64," in value.lower():
            header, payload = value.split(",", 1)
            return f"{header},[redacted {len(payload)} base64 chars]"
        return value
    if isinstance(value, list):
        return [redact_image_data_urls(item) for item in value]
    if isinstance(value, tuple):
        return tuple(redact_image_data_urls(item) for item in value)
    if isinstance(value, dict):
        return {key: redact_image_data_urls(item) for key, item in value.items()}
    return value
