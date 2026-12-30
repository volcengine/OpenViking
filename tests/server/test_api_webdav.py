# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Tests for the resources-only WebDAV adapter."""

import asyncio
import threading
import xml.etree.ElementTree as ET
from unittest.mock import AsyncMock

import httpx
import pytest

from openviking.server.identity import RequestContext, Role
from openviking.utils import embedding_utils
from openviking.utils.summarizer import Summarizer


def _dav_display_names(xml_bytes: bytes) -> list[str]:
    root = ET.fromstring(xml_bytes)
    return [node.text or "" for node in root.findall(".//{DAV:}displayname")]


def _webdav_path_from_uri(uri: str) -> str:
    prefix = "viking://resources"
    assert uri.startswith(prefix)
    return uri[len(prefix) :].lstrip("/")


async def test_webdav_get_content_length_uses_delivered_body_size(client, service, monkeypatch):
    uri = "viking://resources/scratch/notes.md"
    body = "Hello 你好".encode()
    await service.viking_fs.write_file_bytes(uri, body)
    stat = service.fs.stat

    async def stale_stat(*args, **kwargs):
        return {**await stat(*args, **kwargs), "size": 105}

    monkeypatch.setattr(service.fs, "stat", stale_stat)
    reader = AsyncMock(wraps=service.fs.read_file_bytes)
    monkeypatch.setattr(service.fs, "read_file_bytes", reader)
    path = "/webdav/resources/scratch/notes.md"

    head = await client.head(path)
    assert head.status_code == 200
    assert head.content == b""
    assert head.headers["content-length"] == "105"
    reader.assert_not_awaited()

    fetched = await client.get(path)
    assert fetched.status_code == 200
    assert fetched.content == body
    assert fetched.headers["content-length"] == str(len(body))
    assert fetched.headers["last-modified"] == head.headers["last-modified"]


async def test_webdav_options_advertises_dav(client: httpx.AsyncClient):
    resp = await client.request("OPTIONS", "/webdav/resources")
    assert resp.status_code == 204
    assert resp.headers["DAV"] == "1"
    assert "PROPFIND" in resp.headers["Allow"]


async def test_webdav_hides_internal_files_and_keeps_user_dotdirs(
    client_with_resource, service, request_context
):
    client, uri = client_with_resource
    path = f"/webdav/resources/{_webdav_path_from_uri(uri)}"
    hidden_names = (
        ".abstract.md",
        ".overview.md",
        ".relations.json",
        ".path.ovlock",
        ".exact.ovlock.notes.md.0123abcd",
        ".sync_log.json",
        ".redirect.json",
    )
    assert (await client.request("MKCOL", f"{path}/.obsidian")).status_code == 201
    config = b'{"theme":"light"}'
    assert (await client.put(f"{path}/.obsidian/config.json", content=config)).status_code == 201

    # Stage real directory entries after the WebDAV writes that acquire content locks.
    physical_dir = service.viking_fs._uri_to_path(uri, ctx=request_context)
    for name in hidden_names:
        if name not in {".path.ovlock", ".exact.ovlock.notes.md.0123abcd"}:
            await service.viking_fs._async_agfs.write(f"{physical_dir}/{name}", b"internal")
    # The local lock backend uses its own token format and manages the marker.
    lease = await service.viking_fs._async_agfs.pathlock_acquire_tree(physical_dir)

    try:
        response = await client.request("PROPFIND", path, headers={"Depth": "1"})
        assert response.status_code == 207
        names = _dav_display_names(response.content)
        assert ".obsidian" in names
        assert "sample.md" in names
        assert set(hidden_names).isdisjoint(names)

        for name in hidden_names:
            assert (await client.get(f"{path}/{name}")).status_code == 404, name
        assert (await client.get(f"{path}/.obsidian/config.json")).content == config
    finally:
        await service.viking_fs._async_agfs.pathlock_release(lease)


async def test_webdav_put_create_get_and_replace_text_file(
    client: httpx.AsyncClient, service, monkeypatch
):
    mkcol_resp = await client.request("MKCOL", "/webdav/resources/scratch")
    assert mkcol_resp.status_code == 201

    create_resp = await client.request(
        "PUT",
        "/webdav/resources/scratch/notes.md",
        content="# Notes\n\nhello".encode("utf-8"),
    )
    assert create_resp.status_code == 201

    get_resp = await client.get("/webdav/resources/scratch/notes.md")
    assert get_resp.status_code == 200
    assert get_resp.text == "# Notes\n\nhello"
    assert get_resp.headers["content-length"] == str(len(get_resp.content))

    refresh = Summarizer.refresh_file_parent
    scheduled_refresh = False

    async def check_persisted_before_refresh(summarizer, *, file_uri, ctx, **kwargs):
        nonlocal scheduled_refresh
        assert file_uri == "viking://resources/scratch/notes.md"
        assert await service.viking_fs.read_file(file_uri, ctx=ctx) == "# Notes\n\nupdated"
        scheduled_refresh = True
        return await refresh(summarizer, file_uri=file_uri, ctx=ctx, **kwargs)

    monkeypatch.setattr(Summarizer, "refresh_file_parent", check_persisted_before_refresh)

    replace_resp = await client.request(
        "PUT",
        "/webdav/resources/scratch/notes.md",
        content="# Notes\n\nupdated".encode("utf-8"),
    )
    assert replace_resp.status_code == 204
    assert scheduled_refresh

    get_resp = await client.get("/webdav/resources/scratch/notes.md")
    assert get_resp.status_code == 200
    assert get_resp.text == "# Notes\n\nupdated"
    assert get_resp.headers["content-length"] == str(len(get_resp.content))
    await service.resources.wait_processed()
    overview = await service.viking_fs.read_file("viking://resources/scratch/.overview.md")
    assert "notes.md" in overview


async def test_webdav_put_rejects_non_utf8_content(client: httpx.AsyncClient):
    assert (await client.request("MKCOL", "/webdav/resources/binary-space")).status_code == 201

    resp = await client.request(
        "PUT",
        "/webdav/resources/binary-space/blob.bin",
        content=b"\xff\xfe\xfd",
    )

    assert resp.status_code == 415
    assert "UTF-8" in resp.text
    assert (await client.get("/webdav/resources/binary-space/blob.bin")).status_code == 404


async def test_webdav_move_and_delete_text_file(client: httpx.AsyncClient):
    assert (await client.request("MKCOL", "/webdav/resources/move-space")).status_code == 201
    assert (
        await client.request(
            "PUT",
            "/webdav/resources/move-space/source.md",
            content="source body".encode("utf-8"),
        )
    ).status_code == 201

    move_resp = await client.request(
        "MOVE",
        "/webdav/resources/move-space/source.md",
        headers={"Destination": "http://testserver/webdav/resources/move-space/renamed.md"},
    )
    assert move_resp.status_code == 201

    missing_resp = await client.get("/webdav/resources/move-space/source.md")
    assert missing_resp.status_code == 404

    moved_resp = await client.get("/webdav/resources/move-space/renamed.md")
    assert moved_resp.status_code == 200
    assert moved_resp.text == "source body"

    delete_resp = await client.request("DELETE", "/webdav/resources/move-space/renamed.md")
    assert delete_resp.status_code == 204

    deleted_resp = await client.get("/webdav/resources/move-space/renamed.md")
    assert deleted_resp.status_code == 404


@pytest.mark.parametrize("method", ["PUT", "DELETE", "MOVE"])
async def test_webdav_invalid_processing_mode_preserves_existing_files(
    client, service, method
):
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    for name in ("source", "target"):
        await service.viking_fs.write_file(
            f"viking://resources/mode-guard/{name}.md", name, ctx=ctx
        )
    response = await client.request(
        method,
        "/webdav/resources/mode-guard/source.md",
        content="replacement",
        headers={
            "X-OpenViking-Processing-Mode": "invalid",
            "Destination": "http://testserver/webdav/resources/mode-guard/target.md",
        },
    )
    assert response.status_code == 400
    for name in ("source", "target"):
        assert (
            await service.viking_fs.read_file(f"viking://resources/mode-guard/{name}.md", ctx=ctx)
            == name
        )


@pytest.mark.parametrize(
    ("name", "body"),
    [("notes.md", "vectors only body"), ("notes.unknown", "hello unknown")],
)
async def test_webdav_put_vectors_only_writes_without_semantic_refresh(
    client: httpx.AsyncClient, service, monkeypatch, name, body
):
    assert (await client.request("MKCOL", "/webdav/resources/mode-put")).status_code == 201

    async def unexpected_refresh(*args, **kwargs):
        raise AssertionError("vectors_only PUT must not schedule semantic refresh")

    monkeypatch.setattr(Summarizer, "refresh_file_parent", unexpected_refresh)

    response = await client.request(
        "PUT",
        f"/webdav/resources/mode-put/{name}",
        content=body.encode("utf-8"),
        headers={"X-OpenViking-Processing-Mode": "vectors_only"},
    )
    assert response.status_code == 201, response.text
    assert await service.viking_fs.read_file(f"viking://resources/mode-put/{name}") == body


async def test_webdav_put_vectors_only_serializes_concurrent_writes(
    client, service, monkeypatch
):
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    assert (await client.request("MKCOL", "/webdav/resources/mode-race")).status_code == 201
    uri = "viking://resources/mode-race/a.md"

    original_vectorize = embedding_utils.vectorize_file
    first_started = threading.Event()
    release_first = threading.Event()
    calls = 0

    async def controlled_vectorize(*args, **kwargs):
        nonlocal calls
        calls += 1
        if calls == 1:
            first_started.set()
            await asyncio.to_thread(release_first.wait, 10)
        return await original_vectorize(*args, **kwargs)

    monkeypatch.setattr(embedding_utils, "vectorize_file", controlled_vectorize)

    upserted_contents = []
    store = service.viking_fs.vector_store
    original_upsert = store.upsert

    async def recording_upsert(data, *args, **kwargs):
        if data.get("uri") == uri:
            upserted_contents.append(data.get("content"))
        return await original_upsert(data, *args, **kwargs)

    monkeypatch.setattr(store, "upsert", recording_upsert)

    async def put(body: bytes):
        return await client.request(
            "PUT",
            "/webdav/resources/mode-race/a.md",
            content=body,
            headers={"X-OpenViking-Processing-Mode": "vectors_only"},
        )

    response_a = await asyncio.wait_for(asyncio.create_task(put(b"earlier body")), timeout=5)
    assert response_a.status_code == 201
    assert await asyncio.to_thread(first_started.wait, 10)

    response_b = await asyncio.wait_for(put(b"later body"), timeout=5)
    assert response_b.status_code == 409
    assert await service.viking_fs.read_file(uri, ctx=ctx) == "earlier body"

    release_first.set()
    await service.resources.wait_processed()

    assert await service.viking_fs.read_file(uri, ctx=ctx) == "earlier body"
    assert upserted_contents and upserted_contents[-1] == "earlier body"
