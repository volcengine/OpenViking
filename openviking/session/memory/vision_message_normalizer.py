# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Normalize image messages into extraction-friendly text messages."""

import asyncio
from collections.abc import Awaitable, Callable
from typing import Any, Dict, List, Optional

from openviking.message import Message
from openviking.message.part import ImagePart, TextPart
from openviking.observability.log_safety import short_hash
from openviking.session.memory.image_bucket import is_memory_bucket_image_uri
from openviking.utils.image_input import MAX_IMAGE_INPUT_DOWNLOAD_BYTES
from openviking.utils.image_search import image_bytes_to_model_data_uri

IMAGE_DESCRIPTION_PROMPT = (
    "Describe the supplied images for later memory extraction, using the "
    "accompanying text to connect visual details to the entities being discussed. "
    "Preserve specific facts about people, objects, places, activities, and other "
    "entities. Capture membership, grouping, order, relative position, associations, "
    "and changes shown in the images. Keep related facts together so the description "
    "is understandable on its own. For multiple images, describe each in input order "
    "and preserve relationships between them. Return only the description."
)

ImageUrlLoader = Callable[[ImagePart], Awaitable[Optional[str]]]


def message_has_image_part(message: Message) -> bool:
    return any(isinstance(part, ImagePart) for part in getattr(message, "parts", []))


def _image_url_content(url: str, detail: Optional[str]) -> Dict[str, Any]:
    image_url: Dict[str, Any] = {"url": url}
    if detail is not None:
        image_url["detail"] = detail
    return {"type": "image_url", "image_url": image_url}


def image_part_to_openai_content(part: ImagePart) -> Dict[str, Any]:
    return _image_url_content(part.url, part.detail)


def build_vision_description_messages(
    message: Message,
    *,
    image_url_overrides: Optional[Dict[int, str]] = None,
    user_id: Optional[str] = None,
) -> List[Dict[str, Any]]:
    content: List[Dict[str, Any]] = [{"type": "text", "text": IMAGE_DESCRIPTION_PROMPT}]
    for index, part in enumerate(getattr(message, "parts", [])):
        if isinstance(part, TextPart) and part.text:
            content.append({"type": "text", "text": part.text})
        elif isinstance(part, ImagePart):
            url = part.url
            if image_url_overrides is not None and index in image_url_overrides:
                url = image_url_overrides[index]
            elif is_memory_bucket_image_uri(url, user_id=user_id):
                # Owner bucket images are read into model input via overrides.
                continue
            elif is_memory_bucket_image_uri(url):
                # Cross-user bucket URIs are inaccessible and must not be sent
                # to the VLM or promoted into extraction context.
                continue
            content.append(_image_url_content(url, part.detail))
    return [{"role": "user", "content": content}]


def fallback_image_description(message: Message) -> str:
    return ""


def normalize_vision_response(response: Any) -> str:
    content = getattr(response, "content", response)
    return str(content or "").strip()


def _normalized_text_parts(message: Message, *, user_id: Optional[str] = None) -> List[TextPart]:
    parts: List[TextPart] = []
    for part in getattr(message, "parts", []) or []:
        if isinstance(part, TextPart) and part.text:
            parts.append(TextPart(text=part.text))
        elif isinstance(part, ImagePart) and is_memory_bucket_image_uri(part.url, user_id=user_id):
            # Only owner-bound bucket references survive into extraction text;
            # cross-user URIs are dropped instead of becoming [Image](...) links.
            parts.append(TextPart(text=f"[Image]({part.url})"))
    return parts


def _make_bucket_image_loader(
    viking_fs: Any,
    ctx: Any,
    logger: Any = None,
    cache_urls: Optional[set[str]] = None,
) -> Optional[ImageUrlLoader]:
    if viking_fs is None or ctx is None:
        return None

    cache: Dict[str, Optional[str]] = {}

    async def _load(part: ImagePart) -> Optional[str]:
        url = str(part.url)
        if cache_urls and url in cache_urls and url in cache:
            return cache[url]
        try:
            data = await viking_fs.read_file_bytes(
                url,
                ctx=ctx,
                max_bytes=MAX_IMAGE_INPUT_DOWNLOAD_BYTES,
            )
            if not data:
                result = None
            else:
                file_name = url.rstrip("/").rsplit("/", 1)[-1]
                result = await asyncio.to_thread(image_bytes_to_model_data_uri, data, file_name)
        except Exception as exc:
            if logger is not None:
                logger.info(
                    "bucket image load failed; omitting from vision input image_hash=%s "
                    "error_type=%s",
                    short_hash(url),
                    type(exc).__name__,
                    extra={"degraded": True, "error_type": type(exc).__name__},
                )
            result = None
        if cache_urls and url in cache_urls:
            cache[url] = result
        return result

    return _load


async def _resolve_bucket_image_urls(
    message: Message,
    image_loader: Optional[ImageUrlLoader],
    *,
    user_id: Optional[str] = None,
) -> Optional[Dict[int, str]]:
    if image_loader is None:
        return None
    overrides: Dict[int, str] = {}
    for index, part in enumerate(getattr(message, "parts", []) or []):
        if not isinstance(part, ImagePart) or not is_memory_bucket_image_uri(
            part.url, user_id=user_id
        ):
            continue
        loaded_url = await image_loader(part)
        if loaded_url:
            overrides[index] = loaded_url
    return overrides


def _messages_have_image(messages: List[Dict[str, Any]]) -> bool:
    for message in messages:
        for item in message.get("content", []):
            if item.get("type") == "image_url":
                return True
    return False


async def describe_image_message(
    message: Message,
    *,
    vlm: Any,
    logger: Any = None,
    image_loader: Optional[ImageUrlLoader] = None,
    user_id: Optional[str] = None,
) -> str:
    if vlm is None:
        return fallback_image_description(message)

    overrides = await _resolve_bucket_image_urls(message, image_loader, user_id=user_id)
    messages = build_vision_description_messages(
        message, image_url_overrides=overrides, user_id=user_id
    )
    if not _messages_have_image(messages):
        return fallback_image_description(message)

    try:
        response = await vlm.get_vision_completion_async(
            messages=messages,
            thinking=False,
        )
        description = normalize_vision_response(response)
        return description or fallback_image_description(message)
    except Exception as exc:
        if logger is not None:
            logger.info(
                "image description failed; retaining image placeholder message_hash=%s error_type=%s",
                short_hash(str(message.id)),
                type(exc).__name__,
                extra={"degraded": True, "error_type": type(exc).__name__},
            )
        return fallback_image_description(message)


async def replace_image_parts_with_descriptions(
    messages: List[Message],
    *,
    get_vlm: Callable[[], Any],
    logger: Any = None,
    viking_fs: Any = None,
    ctx: Any = None,
) -> List[Message]:
    user_id = getattr(getattr(ctx, "user", None), "user_id", None)
    bucket_uri_counts: Dict[str, int] = {}
    for message in messages:
        for part in getattr(message, "parts", []) or []:
            if isinstance(part, ImagePart) and is_memory_bucket_image_uri(
                part.url, user_id=user_id
            ):
                bucket_uri_counts[part.url] = bucket_uri_counts.get(part.url, 0) + 1
    duplicate_urls = {url for url, count in bucket_uri_counts.items() if count > 1}
    image_loader = _make_bucket_image_loader(
        viking_fs, ctx, logger=logger, cache_urls=duplicate_urls
    )
    prepared_messages: List[Message] = []
    for message in messages:
        if not message_has_image_part(message):
            prepared_messages.append(message)
            continue

        description = await describe_image_message(
            message,
            vlm=get_vlm(),
            logger=logger,
            image_loader=image_loader,
            user_id=user_id,
        )
        parts = _normalized_text_parts(message, user_id=user_id)
        if description:
            parts.append(TextPart(text=f"[Image description]: {description}"))
        if parts:
            prepared_messages.append(
                Message(
                    id=message.id,
                    role=message.role,
                    parts=parts,
                    peer_id=message.peer_id,
                    created_at=message.created_at,
                )
            )
    return prepared_messages
