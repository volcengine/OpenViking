# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for persisting session images into the per-user memory bucket."""

import base64
import hashlib
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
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


def test_memory_bucket_uri_helpers():
    uri = "viking://buckets/user/alice/memory/2026/12/21/0123456789abcdef.png"

    assert is_memory_bucket_image_uri(uri)
    assert is_memory_bucket_image_uri(uri, user_id="alice")
    assert not is_memory_bucket_image_uri(uri, user_id="bob")
    assert not is_memory_bucket_image_uri("viking://buckets/user/alice/memory")
    assert not is_memory_bucket_image_uri("viking://buckets/temp/alice/2026/12/21/a.png")
    assert contains_memory_bucket_image_uri(f"See [Image]({uri}).")
    assert contains_memory_bucket_image_uri(f"See [Image]({uri}).", user_id="alice")
    assert not contains_memory_bucket_image_uri(f"See [Image]({uri}).", user_id="bob")
    assert not contains_memory_bucket_image_uri("viking://user/alice/resources/image.png")


def test_contains_memory_bucket_image_uri_binds_each_match_owner():
    alice_uri = "viking://buckets/user/alice/memory/2026/12/21/aaaaaaaaaaaaaaaa.png"
    bob_uri = "viking://buckets/user/bob/memory/2026/12/21/bbbbbbbbbbbbbbbb.png"
    text = f"alice: [Image]({alice_uri}) bob: [Image]({bob_uri})"

    assert contains_memory_bucket_image_uri(text, user_id="alice")
    assert contains_memory_bucket_image_uri(text, user_id="bob")
    assert not contains_memory_bucket_image_uri(f"bob only: [Image]({bob_uri})", user_id="alice")


@pytest.mark.parametrize(
    ("data", "ext"),
    [
        (b"\x89PNG\r\n\x1a\n" + b"png-data", "png"),
        (b"\xff\xd8\xff\xe0" + b"jpeg-data", "jpg"),
        (b"GIF89a" + b"gif-data", "gif"),
        (b"RIFF\x00\x00\x00\x00WEBP" + b"webp-data", "webp"),
        (b"BM" + b"bmp-data", "bmp"),
        (b"II*\x00" + b"tiff-data", "tiff"),
        (b"\x00\x00\x01\x00" + b"ico-data", "ico"),
        (b"icns" + b"icns-data", "icns"),
        (b"\x01\xda" + b"sgi-data", "sgi"),
        (b"\x00\x00\x00\x0cjP  " + b"jp2-data", "jp2"),
        (b"\x00\x00\x00\x18ftypheic" + b"heic-data", "heic"),
        (b"\x00\x00\x00\x18ftypheif" + b"heif-data", "heif"),
        (b"\x00\x00\x00\x18ftypavif" + b"avif-data", "avif"),
        (b"<svg xmlns='http://www.w3.org/2000/svg'></svg>", "svg"),
        (b"\xef\xbb\xbf<svg xmlns='http://www.w3.org/2000/svg'></svg>", "svg"),
    ],
)
def test_memory_bucket_image_uri_uses_detected_extension(data, ext):
    uri = memory_bucket_image_uri(
        _ctx(),
        created_at="2026-12-21T08:00:00Z",
        data=data,
    )

    assert uri.endswith(f"/{hashlib.sha256(data).hexdigest()[:16]}.{ext}")


def test_memory_bucket_image_uri_rejects_unknown_bytes():
    with pytest.raises(ValueError, match="Unsupported or invalid image data"):
        memory_bucket_image_uri(
            _ctx(),
            created_at="2026-12-21T08:00:00Z",
            data=b"not-an-image",
        )


@pytest.mark.asyncio
async def test_persist_message_images_stores_data_uri_under_calendar_path(tmp_path):
    vfs = local_viking_fs(tmp_path / "agfs")
    ctx = _ctx()
    data_uri = _data_uri(PNG_BYTES)
    original_image = ImagePart(url=data_uri, detail="high")
    message = Message(
        id="m1",
        role="user",
        parts=[TextPart("Remember this"), original_image],
        created_at="2026-12-20T23:30:00-02:00",
    )

    stored = await persist_message_images([message], viking_fs=vfs, ctx=ctx)

    digest = hashlib.sha256(PNG_BYTES).hexdigest()[:16]
    expected_uri = (
        f"viking://buckets/user/alice/memory/2026/12/21/{digest}.png"
    )
    assert stored == 1
    assert isinstance(message.parts[1], ImagePart)
    assert message.parts[1] is not original_image
    assert message.parts[1].url == expected_uri
    assert message.parts[1].detail == "high"
    assert original_image.url == data_uri
    assert await vfs.read_file_bytes(expected_uri, ctx=ctx) == PNG_BYTES


@pytest.mark.asyncio
async def test_persist_message_images_copies_viking_resource_image(tmp_path):
    vfs = local_viking_fs(tmp_path / "agfs")
    ctx = _ctx()
    source_uri = "viking://user/alice/resources/images/photo.jpg"
    await vfs.write_file_bytes(source_uri, JPEG_BYTES, ctx=ctx)
    message = Message(
        id="m1",
        role="user",
        parts=[ImagePart(url=source_uri)],
        created_at="2026-12-21T08:00:00Z",
    )

    stored = await persist_message_images([message], viking_fs=vfs, ctx=ctx)

    digest = hashlib.sha256(JPEG_BYTES).hexdigest()[:16]
    expected_uri = f"viking://buckets/user/alice/memory/2026/12/21/{digest}.jpg"
    assert stored == 1
    assert message.parts[0].url == expected_uri
    assert await vfs.read_file_bytes(expected_uri, ctx=ctx) == JPEG_BYTES
    assert await vfs.read_file_bytes(source_uri, ctx=ctx) == JPEG_BYTES


@pytest.mark.asyncio
async def test_persist_message_images_keeps_existing_bucket_uri_and_skips_unknown_scheme(
    tmp_path,
):
    vfs = local_viking_fs(tmp_path / "agfs")
    ctx = _ctx()
    existing_uri = "viking://buckets/user/alice/memory/2026/12/21/0123456789abcdef.png"
    message = Message(
        id="m1",
        role="user",
        parts=[
            ImagePart(url=existing_uri),
            ImagePart(url="ftp://example.com/photo.png"),
        ],
        created_at="2026-12-21T08:00:00Z",
    )

    stored = await persist_message_images([message], viking_fs=vfs, ctx=ctx)

    assert stored == 0
    assert message.parts[0].url == existing_uri
    assert message.parts[1].url == "ftp://example.com/photo.png"


@pytest.mark.asyncio
async def test_persist_message_images_keeps_original_url_when_write_fails(tmp_path, monkeypatch):
    vfs = local_viking_fs(tmp_path / "agfs")
    ctx = _ctx()
    monkeypatch.setattr(
        vfs,
        "write_file_bytes",
        AsyncMock(side_effect=OSError("disk full")),
    )
    data_uri = _data_uri(PNG_BYTES)
    message = Message(
        id="m1",
        role="user",
        parts=[ImagePart(url=data_uri)],
        created_at="2026-12-21T08:00:00Z",
    )
    warnings = []
    logger = SimpleNamespace(warning=lambda *args, **kwargs: warnings.append((args, kwargs)))

    stored = await persist_message_images(
        [message], viking_fs=vfs, ctx=ctx, logger=logger
    )

    assert stored == 0
    assert message.parts[0].url == data_uri
    assert len(warnings) == 1
    assert data_uri not in str(warnings[0])


@pytest.mark.asyncio
async def test_persist_message_images_noop_without_viking_fs():
    data_uri = _data_uri(PNG_BYTES)
    message = Message(id="m1", role="user", parts=[ImagePart(url=data_uri)])

    assert await persist_message_images([message], viking_fs=None, ctx=_ctx()) == 0
    assert message.parts[0].url == data_uri


@pytest.mark.asyncio
async def test_persist_message_images_keeps_invalid_image_data_uri(tmp_path):
    vfs = local_viking_fs(tmp_path / "agfs")
    data_uri = _data_uri(b"not-an-image")
    message = Message(id="m1", role="user", parts=[ImagePart(url=data_uri)])

    stored = await persist_message_images([message], viking_fs=vfs, ctx=_ctx())

    assert stored == 0
    assert message.parts[0].url == data_uri


@pytest.mark.asyncio
async def test_persist_message_images_rejects_image_over_size_limit(tmp_path, monkeypatch):
    import openviking.session.memory.image_bucket as image_bucket

    monkeypatch.setattr(image_bucket, "MAX_IMAGE_INPUT_DOWNLOAD_BYTES", 16)
    vfs = local_viking_fs(tmp_path / "agfs")
    data_uri = _data_uri(PNG_BYTES)
    message = Message(id="m1", role="user", parts=[ImagePart(url=data_uri)])

    stored = await persist_message_images([message], viking_fs=vfs, ctx=_ctx())

    assert stored == 0
    assert message.parts[0].url == data_uri


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("content_type", "body", "expected_ext"),
    [
        ("text/html", b"<html></html>", None),
        ("image/png", b"not-an-image", None),
        ("image/png", PNG_BYTES, "png"),
    ],
)
async def test_persist_message_images_validates_http_image_response(
    tmp_path, monkeypatch, content_type, body, expected_ext
):
    import openviking.session.memory.image_bucket as image_bucket

    monkeypatch.setattr(image_bucket, "ensure_public_remote_target", lambda url: None)

    async def handler(request):
        return httpx.Response(200, headers={"content-type": content_type}, content=body)

    def make_client(context, **kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return httpx.AsyncClient(**kwargs)

    monkeypatch.setattr(image_bucket, "create_parser_httpx_client", make_client)
    vfs = local_viking_fs(tmp_path / "agfs")
    url = "https://example.com/photo"
    message = Message(id="m1", role="user", parts=[ImagePart(url=url)])

    stored = await persist_message_images([message], viking_fs=vfs, ctx=_ctx())

    if expected_ext is None:
        assert stored == 0
        assert message.parts[0].url == url
    else:
        assert stored == 1
        assert message.parts[0].url.endswith(f".{expected_ext}")
