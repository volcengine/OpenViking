# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Helpers for handling multimodal request data safely."""

from __future__ import annotations

import base64
from pathlib import Path
from typing import Any, Callable


def detect_image_format(data: bytes, logger: Any) -> str:
    """Detect PNG, JPEG, GIF or WebP, logging PNG fallbacks through the caller."""
    if len(data) < 8:
        logger.info(
            "image input too small; using png format total=%d degraded=true",
            len(data),
            extra={"total": len(data), "degraded": True},
        )
        return "image/png"

    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:2] == b"\xff\xd8":
        return "image/jpeg"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if data[:4] == b"RIFF" and len(data) >= 12 and data[8:12] == b"WEBP":
        return "image/webp"

    logger.info("image format unknown; using png format degraded=true", extra={"degraded": True})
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
        mime_type = {
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".gif": "image/gif",
            ".webp": "image/webp",
        }.get(path.suffix.lower(), "image/png")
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
