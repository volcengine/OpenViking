# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import hashlib
import io
import json
import stat
import struct
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import anyio
import httpx
import pytest

from openviking.server.identity import RequestContext, ResolvedIdentity, Role
from openviking.server.routers import pack
from openviking.storage.ovpack import full_dump_archive as archive_module
from openviking_cli.exceptions import FailedPreconditionError, InvalidArgumentError
from openviking_cli.session.user_id import UserIdentifier
from tests.server.test_auth import ROOT_KEY, _build_auth_http_test_app

ROOT_CONTEXT = RequestContext(UserIdentifier("default", "default"), Role.ROOT)


def http_client(app, **kwargs):
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app), base_url="http://testserver", **kwargs
    )


async def restore_upload(client, upload_id, **options):
    return await client.post(
        "/api/v1/pack/full-dump/restore", json={"temp_file_id": upload_id, **options}
    )


def manifest_for(files):
    return json.dumps(
        {
            "kind": "openviking.full-dump",
            "version": 1,
            "accounts": [],
            "files": {
                name: {"size": len(data), "sha256": hashlib.sha256(data).hexdigest()}
                for name, data in files.items()
            },
        }
    )


def app_for(role):
    app = _build_auth_http_test_app(
        ResolvedIdentity(role, account_id="acct", user_id="admin", group_ids=()),
        root_api_key=ROOT_KEY,
    )
    app.include_router(pack.router)
    return app


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("spec", "outcome"),
    [
        ("2.4", "complete"),
        ("2.0", "disconnect"),
        ("2.4", "disconnect"),
        ("2.4", "send_error"),
        ("2.4", "cancel"),
        ("2.4", "scope_cancel"),
    ],
)
async def test_full_dump_download_owns_and_cleans_staging(monkeypatch, spec, outcome):
    async def backup(destination, ctx, **kwargs):
        directory = Path(destination)
        directory.mkdir()
        (directory / "full-dump.json").write_text("{}")
        (directory / "part.ovpack").write_bytes(b"account-data" * 40000)

    monkeypatch.setattr(pack, "_full_dump", lambda: SimpleNamespace(backup=backup))
    response = await pack.backup_full_dump(
        request=SimpleNamespace(app=app_for(Role.ROOT)),
        body=pack.FullDumpBackupRequest(),
        ctx=ROOT_CONTEXT,
    )
    directory = Path(response._directory)
    assert sorted(path.name for path in directory.iterdir()) == ["full-dump.zip"]

    first_chunk = asyncio.Event()
    chunks = []

    async def receive():
        if outcome == "disconnect":
            await first_chunk.wait()
            return {"type": "http.disconnect"}
        await anyio.sleep_forever()

    async def send(message):
        if message["type"] == "http.response.pathsend":
            pytest.fail("Temporary ZIP must be streamed within the response lifetime")
        if message["type"] != "http.response.body":
            return
        assert (directory / "full-dump.zip").is_file()
        assert not (directory / "dump").exists()
        chunks.append(message["body"])
        first_chunk.set()
        if outcome == "send_error":
            raise OSError("client send failed")
        if outcome != "complete":
            await anyio.sleep_forever()

    scope = {
        "type": "http",
        "method": "POST",
        "headers": [],
        "asgi": {"spec_version": spec},
        "extensions": {"http.response.pathsend": {}},
    }
    with anyio.fail_after(5):
        if outcome == "cancel":
            task = asyncio.create_task(response(scope, receive, send))
            await first_chunk.wait()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        elif outcome == "scope_cancel":
            with anyio.CancelScope() as cancel_scope:
                async with anyio.create_task_group() as group:

                    async def cancel_after_chunk():
                        await first_chunk.wait()
                        cancel_scope.cancel()

                    group.start_soon(cancel_after_chunk)
                    await response(scope, receive, send)
        elif outcome == "send_error":
            with pytest.raises(Exception, match="TaskGroup") as caught:
                await response(scope, receive, send)
            assert isinstance(caught.value.exceptions[0], OSError)
        else:
            await response(scope, receive, send)
    assert not directory.exists()
    if outcome == "complete":
        with zipfile.ZipFile(io.BytesIO(b"".join(chunks))) as archive:
            assert archive.read("part.ovpack") == b"account-data" * 40000
    else:
        assert len(chunks) == 1


@pytest.mark.asyncio
async def test_full_dump_restore_validates_before_mutation(tmp_path, monkeypatch):
    service = SimpleNamespace(restore=AsyncMock())
    cleanup = AsyncMock()
    archive = tmp_path / "bad.zip"
    with zipfile.ZipFile(archive, "w") as writer:
        writer.writestr("full-dump.json", "{}")
        writer.writestr("../escape", "bad")
    store = SimpleNamespace(
        resolve_for_consume=AsyncMock(
            return_value=SimpleNamespace(local_path=str(archive), cleanup=cleanup)
        )
    )
    monkeypatch.setattr(pack, "_full_dump", lambda: service)
    monkeypatch.setattr(pack.TempUploadStore, "build", lambda config: store)
    async with http_client(app_for(Role.ROOT)) as client:
        for options in [{}, {"maintenance": False}]:
            assert (await restore_upload(client, "x", **options)).status_code == 422
        store.resolve_for_consume.assert_not_awaited()
        assert (await restore_upload(client, "x", maintenance=True)).status_code == 400
    service.restore.assert_not_awaited()
    cleanup.assert_awaited_once()
    assert not (tmp_path / "escape").exists()


def assert_archive_rejected(source, match):
    destination = source.parent / "extract"
    destination.mkdir()
    with pytest.raises(InvalidArgumentError, match=match):
        archive_module.extract_full_dump_archive(str(source), str(destination))
    assert not list(destination.iterdir())


@pytest.mark.parametrize(
    ("kind", "match"),
    [
        (name, "Unsafe or unsupported")
        for name in [
            "../escape",
            "/escape",
            "a/../escape",
            "a\\escape",
            "a//escape",
            "compressed",
            "symlink",
            "duplicate",
        ]
    ]
    + [("conflict", "conflicting file paths"), ("missing", "missing full-dump.json")],
)
def test_full_dump_archive_rejects_unsupported_entries(tmp_path, kind, match):
    source = tmp_path / "bad.zip"
    with zipfile.ZipFile(source, "w") as archive:
        if kind != "missing":
            archive.writestr("full-dump.json", manifest_for({}))
        if kind == "compressed":
            archive.writestr("data", "x" * 10000, compress_type=zipfile.ZIP_DEFLATED)
        elif kind == "symlink":
            entry = zipfile.ZipInfo("link")
            entry.external_attr = (stat.S_IFLNK | 0o777) << 16
            archive.writestr(entry, "../outside")
        elif kind == "duplicate":
            with pytest.warns(UserWarning, match="Duplicate"):
                archive.writestr("full-dump.json", "{}")
        elif kind == "conflict":
            archive.writestr("file", "x")
            archive.writestr("file/child", "y")
        elif kind != "missing":
            archive.writestr(kind, "bad")
    assert_archive_rejected(source, match)


def forbid_zip_allocation(monkeypatch):
    def unexpected_zip(*args, **kwargs):
        pytest.fail("Reject the central directory before allocating ZipInfo objects")

    monkeypatch.setattr(archive_module.zipfile, "ZipFile", unexpected_zip)


@pytest.mark.parametrize(
    ("kind", "match"),
    [
        ("extras", "match manifest inventory"),
        ("missing", "match manifest inventory"),
        ("size", "Invalid full dump ZIP inventory entry"),
        ("manifest_size", "manifest exceeds size limit"),
        ("forged_count", "ZIP exceeds entry limit"),
        ("central_size", "entry or central-directory limit"),
    ],
)
def test_archive_admission_rejects_before_extracting(tmp_path, monkeypatch, kind, match):
    source = tmp_path / "dump.zip"
    files = {"part": b"x"} if kind in {"missing", "size"} else {}
    with zipfile.ZipFile(source, "w") as archive:
        archive.writestr("full-dump.json", manifest_for(files))
        if kind == "size":
            archive.writestr("part", b"xx")
        if kind in {"extras", "forged_count"}:
            archive.writestr("extra", b"")
    if kind == "forged_count":
        monkeypatch.setattr(archive_module, "MAX_ARCHIVE_ENTRIES", 1)
        data = bytearray(source.read_bytes())
        end = data.rfind(b"PK\x05\x06")
        struct.pack_into("<HH", data, end + 8, 1, 1)
        source.write_bytes(data)
    if kind == "manifest_size":
        monkeypatch.setattr(archive_module, "MAX_MANIFEST_BYTES", 10)
    if kind == "central_size":
        monkeypatch.setattr(archive_module, "MAX_CENTRAL_DIRECTORY_BYTES", 10)
    if kind in {"forged_count", "central_size"}:
        forbid_zip_allocation(monkeypatch)
    assert_archive_rejected(source, match)


def test_archive_default_entry_limit(tmp_path, monkeypatch):
    source = tmp_path / "many-empty.zip"
    with zipfile.ZipFile(source, "w") as archive:
        archive.writestr("full-dump.json", manifest_for({}))
        for index in range(100_000):  # Plus the manifest, one over the supported limit.
            archive.writestr(f"empty/{index}", b"")

    forbid_zip_allocation(monkeypatch)
    assert_archive_rejected(source, "entry or central-directory limit")


def test_archive_zip64_entry_count_roundtrip(tmp_path):
    source = tmp_path / "dump.zip"
    files = {f"parts/{index}": b"" for index in range(65535)}
    with zipfile.ZipFile(source, "w") as archive:
        archive.writestr("full-dump.json", manifest_for(files))
        for name, data in files.items():
            archive.writestr(name, data)
    destination = tmp_path / "extract"
    destination.mkdir()
    archive_module.extract_full_dump_archive(str(source), str(destination))
    assert len(list((destination / "parts").iterdir())) == len(files)


async def real_upload_app(tmp_path, monkeypatch, limit):
    from openviking.server import temp_upload_store
    from openviking.server.config import ServerConfig, TempUploadConfig
    from openviking.server.store_assembly import build_api_key_manager
    from tests.utils.watch_fixtures import local_viking_fs

    vfs = local_viking_fs(tmp_path / "agfs")
    local = tmp_path / "uploads"
    local.mkdir()
    monkeypatch.setattr(temp_upload_store, "get_viking_fs", lambda: vfs)
    monkeypatch.setattr(
        temp_upload_store,
        "get_openviking_config",
        lambda: SimpleNamespace(storage=SimpleNamespace(get_upload_temp_dir=lambda: local)),
    )
    monkeypatch.setattr(temp_upload_store.tempfile, "tempdir", str(tmp_path))
    app = _build_auth_http_test_app(None, root_api_key=ROOT_KEY)
    app.include_router(pack.router)
    app.state.config = ServerConfig(
        auth_mode="api_key",
        root_api_key=ROOT_KEY,
        temp_upload=TempUploadConfig(ttl_seconds=0, shared_max_size_bytes=limit),
    )
    manager = build_api_key_manager(ROOT_KEY, vfs)
    await manager.load()
    app.state.api_key_manager = manager
    assert not app.dependency_overrides
    return app, vfs, local


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["local", "shared"])
async def test_real_root_upload_consume_failure_retry_and_limit(tmp_path, monkeypatch, mode):
    from openviking.server import temp_upload_store

    buffer = io.BytesIO()
    payload = b"portable-data"
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("full-dump.json", manifest_for({"part.ovpack": payload}))
        archive.writestr("part.ovpack", payload)
    data = buffer.getvalue()
    app, vfs, local = await real_upload_app(tmp_path, monkeypatch, len(data))
    attempts, consumed = [], []
    shared = mode == "shared"
    original = temp_upload_store.TempUploadStore.resolve_for_consume

    async def track_resolve(self, temp_file_id, ctx):
        resolved = await original(self, temp_file_id, ctx)
        consumed.append(Path(resolved.local_path))
        return resolved

    async def restore(directory, ctx, *, maintenance):
        assert ctx.role == Role.ROOT and ctx.account_id == "default" and maintenance
        path = Path(directory)
        assert (path / "part.ovpack").read_bytes() == payload
        attempts.append(path)
        if len(attempts) == 3:
            scope.cancel()
            await anyio.lowlevel.checkpoint()
        if len(attempts) == 1:
            raise FailedPreconditionError("retry provider")

    monkeypatch.setattr(temp_upload_store.TempUploadStore, "resolve_for_consume", track_resolve)
    monkeypatch.setattr(pack, "_full_dump", lambda: SimpleNamespace(restore=restore))
    async with http_client(
        app,
        headers={"X-API-Key": ROOT_KEY, "X-OpenViking-Account": "spoofed-tenant"},
    ) as client:

        async def upload(content):
            return await client.post(
                "/api/v1/pack/full-dump/upload",
                files={"file": ("dump.zip", content)},
                data={"upload_mode": mode},
            )

        response = await upload(data)
        assert response.status_code == 200, response.text
        upload_id = response.json()["result"]["temp_file_id"]
        if shared:
            bucket, leaf = upload_id.removeprefix("shared_").split("-", 1)
            source_uri = f"viking://upload/{bucket}/{leaf}"
        for status in [412, 200, None] if shared else [412, 200]:
            with anyio.CancelScope() as scope:
                response = await restore_upload(client, upload_id, maintenance=True)
                assert response.status_code == status, response.text
            assert scope.cancelled_caught == (status is None)
            assert not attempts[-1].exists()
            if shared:
                assert not consumed[-1].exists()
                assert await vfs.read_file_bytes(source_uri + "/content", ctx=ROOT_CONTEXT) == data
            else:
                assert consumed[-1] == local / upload_id
                assert (local / upload_id).read_bytes() == data
        before = set(local.iterdir())
        shared_before = set((tmp_path / "agfs").rglob("*"))
        response = await upload(data + b"x")
        assert response.status_code == 400 and "size limit" in response.text
        assert set(local.iterdir()) == before
        assert set((tmp_path / "agfs").rglob("*")) == shared_before
        assert not list(tmp_path.glob("ov_http_upload_*"))
        assert not list(tmp_path.glob("ov_shared_upload_*"))
        for invalid_id in ["../escape.zip", "/escape.zip"]:
            assert (await restore_upload(client, invalid_id, maintenance=True)).status_code == 403
        if shared:
            meta_uri = source_uri + "/meta"
            meta = json.loads(await vfs.read_file(meta_uri, ctx=ROOT_CONTEXT))
            meta["account"] = "foreign-account"
            await vfs.write_file(meta_uri, json.dumps(meta), ctx=ROOT_CONTEXT, auto_pathlock=False)
            assert (await restore_upload(client, upload_id, maintenance=True)).status_code == 403
    assert len(attempts) == (3 if shared else 2)


@pytest.mark.asyncio
async def test_real_api_keys_enforce_root_permissions(tmp_path, monkeypatch):
    app, _, local = await real_upload_app(tmp_path, monkeypatch, 1024)
    manager = app.state.api_key_manager
    admin_key = await manager.create_account("tenant", "admin")
    user_key = await manager.register_user("tenant", "user")
    service = SimpleNamespace(backup=AsyncMock(), restore=AsyncMock())
    monkeypatch.setattr(pack, "_full_dump", lambda: service)
    async with http_client(app) as client:
        for key, status in [(admin_key, 403), (user_key, 403), ("invalid", 401), (None, 401)]:
            headers = {"X-API-Key": key} if key else {}
            for operation, options in [
                ("backup", {"json": {}}),
                (
                    "upload",
                    {"files": {"file": ("dump.zip", b"zip")}, "data": {"upload_mode": "shared"}},
                ),
                ("restore", {"json": {"temp_file_id": "x", "maintenance": True}}),
            ]:
                response = await client.post(
                    f"/api/v1/pack/full-dump/{operation}", headers=headers, **options
                )
                assert response.status_code == status, response.text
        response = await client.post(
            "/api/v1/pack/export",
            json={"uri": "viking://resources"},
            headers={"X-API-Key": ROOT_KEY},
        )
        assert response.status_code == 403
    service.backup.assert_not_awaited()
    service.restore.assert_not_awaited()
    assert list(local.iterdir()) == []
