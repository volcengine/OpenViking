# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for persisting session images into the per-user memory bucket."""

import base64
import hashlib
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.message import ImagePart, Message, TextPart
from openviking.server.identity import RequestContext, Role
from openviking.session.memory.image_bucket import (
    contains_memory_bucket_image_uri,
    is_memory_bucket_image_uri,
    memory_bucket_image_uri,
    persist_message_images,
)
from openviking_cli.session.user_id import UserIdentifier
from tests.utils.watch_fixtures import local_viking_fs

PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"tiny-image"
JPEG_BYTES = b"\xff\xd8\xff\xe0" + b"jpeg-image"


def _ctx(user_id: str = "alice") -> RequestContext:
    return RequestContext(user=UserIdentifier("account-a", user_id), role=Role.USER)


def _data_uri(data: bytes, mime: str = "image/png") -> str:
    return f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}"


@pytest.mark.asyncio
async def test_memory_bucket_image_uri_and_persist_bind_owner(tmp_path, monkeypatch):
    alice_uri = "viking://buckets/user/alice/memory/2026/12/21/0123456789abcdef.png"
    bob_uri = "viking://buckets/user/bob/memory/2026/12/21/bbbbbbbbbbbbbbbb.png"
    assert is_memory_bucket_image_uri(alice_uri, user_id="alice")
    assert not is_memory_bucket_image_uri(alice_uri, user_id="bob")
    assert not is_memory_bucket_image_uri("viking://buckets/user/alice/memory")
    text = f"alice: [Image]({alice_uri}) bob: [Image]({bob_uri})"
    assert contains_memory_bucket_image_uri(text, user_id="alice")
    assert not contains_memory_bucket_image_uri(f"only [Image]({bob_uri})", user_id="alice")

    for data, ext in ((PNG_BYTES, "png"), (JPEG_BYTES, "jpg")):
        uri = memory_bucket_image_uri(_ctx(), created_at="2026-12-21T08:00:00Z", data=data)
        assert uri.endswith(f"/{hashlib.sha256(data).hexdigest()[:16]}.{ext}")
    with pytest.raises(ValueError, match="Unsupported or invalid image data"):
        memory_bucket_image_uri(_ctx(), created_at="2026-12-21T08:00:00Z", data=b"not-an-image")

    vfs = local_viking_fs(tmp_path / "agfs")
    ctx = _ctx()
    data_uri = _data_uri(PNG_BYTES)
    original_image = ImagePart(url=data_uri, detail="high")
    data_message = Message(
        id="m1",
        role="user",
        parts=[TextPart("Remember this"), original_image],
        created_at="2026-12-20T23:30:00-02:00",
    )
    source_uri = "viking://user/alice/resources/images/photo.jpg"
    await vfs.write_file_bytes(source_uri, JPEG_BYTES, ctx=ctx)
    resource_message = Message(
        id="m2",
        role="user",
        parts=[ImagePart(url=source_uri)],
        created_at="2026-12-21T08:00:00Z",
    )

    stored = await persist_message_images([data_message, resource_message], viking_fs=vfs, ctx=ctx)

    assert stored == 2
    expected_uri = (
        "viking://buckets/user/alice/memory/2026/12/21/"
        f"{hashlib.sha256(PNG_BYTES).hexdigest()[:16]}.png"
    )
    assert data_message.parts[1].url == expected_uri
    assert data_message.parts[1].detail == "high"
    assert original_image.url == data_uri
    assert await vfs.read_file_bytes(expected_uri, ctx=ctx) == PNG_BYTES
    resource_uri = (
        "viking://buckets/user/alice/memory/2026/12/21/"
        f"{hashlib.sha256(JPEG_BYTES).hexdigest()[:16]}.jpg"
    )
    assert resource_message.parts[0].url == resource_uri
    assert await vfs.read_file_bytes(resource_uri, ctx=ctx) == JPEG_BYTES

    writes = 0
    original_write = vfs.write_file_bytes

    async def counting_write(*args, **kwargs):
        nonlocal writes
        writes += 1
        return await original_write(*args, **kwargs)

    monkeypatch.setattr(vfs, "write_file_bytes", counting_write)
    duplicate = Message(
        id="m3",
        role="user",
        parts=[ImagePart(url=data_uri)],
        created_at="2026-12-20T23:30:00-02:00",
    )
    assert await persist_message_images([duplicate], viking_fs=vfs, ctx=ctx) == 1
    assert writes == 0
    assert duplicate.parts[0].url == expected_uri


@pytest.mark.asyncio
async def test_persist_message_images_drops_data_uri_on_failure(tmp_path, monkeypatch):
    import openviking.session.memory.image_bucket as image_bucket

    monkeypatch.setattr(image_bucket, "MAX_IMAGE_INPUT_DOWNLOAD_BYTES", 16)
    vfs = local_viking_fs(tmp_path / "agfs")
    ctx = _ctx()
    existing_uri = "viking://buckets/user/alice/memory/2026/12/21/0123456789abcdef.png"
    kept_uris = [existing_uri, "ftp://example.com/photo.png"]
    skipped = Message(
        id="m1",
        role="user",
        parts=[
            ImagePart(url=url)
            for url in [
                *kept_uris,
                _data_uri(b"not-an-image"),
                _data_uri(PNG_BYTES),
            ]
        ],
    )
    assert await persist_message_images([skipped], viking_fs=vfs, ctx=ctx) == 0
    assert [part.url for part in skipped.parts] == kept_uris

    monkeypatch.setattr(image_bucket, "MAX_IMAGE_INPUT_DOWNLOAD_BYTES", 1024)
    monkeypatch.setattr(vfs, "write_file_bytes", AsyncMock(side_effect=OSError("disk full")))
    data_uri = _data_uri(PNG_BYTES)
    failing = Message(id="m2", role="user", parts=[ImagePart(url=data_uri), TextPart("hi")])
    infos = []
    logger = SimpleNamespace(info=lambda *args, **kwargs: infos.append((args, kwargs)))

    assert await persist_message_images([failing], viking_fs=vfs, ctx=ctx, logger=logger) == 0
    assert [part.type for part in failing.parts] == ["text"]
    assert len(infos) == 1
    assert data_uri not in str(infos[0])

    async def unexpected_download(url):
        raise AssertionError("http download must be skipped")

    monkeypatch.setattr(image_bucket, "_download_http_image", unexpected_download)
    http_message = Message(
        id="m3",
        role="user",
        parts=[ImagePart(url="https://example.com/photo.png")],
    )
    assert (
        await persist_message_images(
            [http_message], viking_fs=vfs, ctx=ctx, allow_http=False
        )
        == 0
    )
    assert http_message.parts[0].url == "https://example.com/photo.png"
