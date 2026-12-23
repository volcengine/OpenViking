# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Small helpers for image search inputs."""

from __future__ import annotations

import base64
import io
import mimetypes
import os
from pathlib import Path
from typing import Any, Dict, List

from PIL import Image, UnidentifiedImageError

from openviking.utils.image_input import encode_image_jpeg
from openviking.utils.media_limits import is_large_image_by_size
from openviking.utils.multimodal import IMAGE_MIME_BY_EXTENSION
from openviking_cli.utils.config.parser_config import ImageConfig


def image_mime_type(file_name: str = "") -> str:
    suffix = Path(file_name or "").suffix.lower()
    if suffix in IMAGE_MIME_BY_EXTENSION:
        return IMAGE_MIME_BY_EXTENSION[suffix]
    mime_type, _ = mimetypes.guess_type(file_name or "")
    if mime_type and mime_type.startswith("image/"):
        return mime_type
    return "image/png"


def image_bytes_to_data_uri(data: bytes | bytearray | memoryview, file_name: str = "") -> str:
    encoded = base64.b64encode(bytes(data)).decode("ascii")
    return f"data:{image_mime_type(file_name)};base64,{encoded}"


_UNIVERSAL_IMAGE_FORMATS = {"PNG", "JPEG", "GIF", "WEBP"}


def _encode_image_png(image: Image.Image) -> bytes:
    if image.mode in {"RGB", "RGBA", "L", "LA", "P", "1"}:
        prepared = image
    elif "A" in image.mode or "transparency" in image.info:
        prepared = image.convert("RGBA")
    else:
        prepared = image.convert("RGB")
    with io.BytesIO() as output:
        prepared.save(output, format="PNG")
        return output.getvalue()


def _convert_svg_for_model(content: bytes) -> bytes | None:
    sample = content[:512].lstrip()
    if not (
        sample.startswith(b"<svg")
        or (sample.startswith(b"<?xml") and b"<svg" in sample)
    ):
        return None
    try:
        from openviking.parse.parsers.media.utils import _convert_svg_to_png

        return _convert_svg_to_png(content)
    except Exception:
        return None


def _prepare_image_bytes_for_model(
    data: bytes | bytearray | memoryview,
    config: ImageConfig | None = None,
) -> tuple[bytes, str | None]:
    """Return model-ready image bytes and the output MIME type when converted.

    Universal formats stay byte-identical unless they exceed the large-image
    limits. Other decodable formats are normalized to PNG (or JPEG when large)
    for the model request only; stored bytes are never modified.
    """
    content = bytes(data)
    image_config = config or ImageConfig()
    try:
        with Image.open(io.BytesIO(content)) as img:
            width, height = img.size
            is_large = is_large_image_by_size(
                file_size_bytes=len(content),
                width=width,
                height=height,
                config=image_config,
            )
            if not is_large and (img.format or "").upper() in _UNIVERSAL_IMAGE_FORMATS:
                return content, None
            if is_large:
                return (
                    encode_image_jpeg(img.convert("RGB"), image_config.preview_max_dimension),
                    "image/jpeg",
                )
            return _encode_image_png(img), "image/png"
    except (UnidentifiedImageError, OSError, ValueError):
        pass

    converted_svg = _convert_svg_for_model(content)
    if converted_svg is None:
        return content, None
    try:
        with Image.open(io.BytesIO(converted_svg)) as img:
            width, height = img.size
            if is_large_image_by_size(
                file_size_bytes=len(converted_svg),
                width=width,
                height=height,
                config=image_config,
            ):
                return (
                    encode_image_jpeg(img.convert("RGB"), image_config.preview_max_dimension),
                    "image/jpeg",
                )
            return converted_svg, "image/png"
    except (UnidentifiedImageError, OSError, ValueError):
        return content, None


def prepare_image_bytes_for_model(
    data: bytes | bytearray | memoryview,
    config: ImageConfig | None = None,
) -> bytes:
    """Prepare model-ready image bytes without changing stored originals."""
    model_bytes, _ = _prepare_image_bytes_for_model(data, config=config)
    return model_bytes


def image_bytes_to_model_data_uri(
    data: bytes | bytearray | memoryview,
    file_name: str = "",
    config: ImageConfig | None = None,
) -> str:
    model_bytes, mime_type = _prepare_image_bytes_for_model(data, config=config)
    if mime_type is not None:
        encoded = base64.b64encode(model_bytes).decode("ascii")
        return f"data:{mime_type};base64,{encoded}"
    return image_bytes_to_data_uri(model_bytes, file_name)


def is_data_image_uri(value: str) -> bool:
    return value.startswith("data:image/") and ";base64," in value


def is_http_url(value: str) -> bool:
    return value.startswith(("http://", "https://"))


def is_viking_uri(value: str) -> bool:
    return value.startswith("viking://")


def build_multimodal_embedding_input(
    text: str = "",
    image_url: str | list[str] | None = None,
) -> List[Dict[str, Any]]:
    parts: List[Dict[str, Any]] = []
    if text.strip():
        parts.append({"type": "text", "text": text})
    for url in image_url if isinstance(image_url, list) else [image_url]:
        if url:
            parts.append({"type": "image_url", "image_url": {"url": url}})
    return parts


def normalize_client_image_input(image: Any) -> str | list[str] | None:
    if image is None:
        return None
    if isinstance(image, list):
        return [normalize_client_image_input(item) for item in image]
    if isinstance(image, (bytes, bytearray, memoryview)):
        return image_bytes_to_data_uri(image)

    value = os.fspath(image) if isinstance(image, os.PathLike) else str(image)
    if is_data_image_uri(value) or is_http_url(value) or is_viking_uri(value):
        return value

    path = Path(value).expanduser()
    if path.is_file():
        return image_bytes_to_data_uri(path.read_bytes(), path.name)
    return value
