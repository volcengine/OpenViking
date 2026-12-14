# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import hashlib
import io
import json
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
from openviking_cli.client.http import AsyncHTTPClient
from openviking_cli.session.user_id import UserIdentifier
from tests.server.test_auth import ROOT_KEY, _build_auth_http_test_app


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
@pytest.mark.parametrize("spec", ["2.0", "2.4"])
@pytest.mark.parametrize(
    "outcome", ["complete", "disconnect", "send_error", "cancel", "scope_cancel"]
)
async def test_full_dump_download_owns_and_cleans_staging(tmp_path, monkeypatch, spec, outcome):
    async def backup(destination, ctx, **kwargs):
        directory = Path(destination)
        directory.mkdir()
        (directory / "full-dump.json").write_text("{}")
        (directory / "part.ovpack").write_bytes(b"account-data" * 40000)

    monkeypatch.setattr(pack, "_full_dump", lambda: SimpleNamespace(backup=backup))
    response = await pack.backup_full_dump(
        request=SimpleNamespace(app=app_for(Role.ROOT)),
        body=pack.FullDumpBackupRequest(),
        ctx=RequestContext(UserIdentifier("default", "default"), Role.ROOT),
    )
    directory = Path(response._directory)
    assert not (directory / "dump").exists()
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
async def test_full_dump_sdk_http_roundtrip(tmp_path, monkeypatch):
    generated = []
    restored = []
    upload_path = tmp_path / "upload.zip"
    cleanup = AsyncMock()

    async def backup(destination, ctx, **options):
        assert ctx.role == Role.ROOT
        assert options == {"include_vectors": True, "max_part_size": 2048}
        root = Path(destination)
        root.mkdir()
        (root / "full-dump.json").write_text(
            manifest_for({"accounts/part.ovpack": b"portable-account-data"})
        )
        (root / "accounts").mkdir()
        (root / "accounts/part.ovpack").write_bytes(b"portable-account-data")
        generated.append(root.parent)

    async def restore(directory, ctx, *, maintenance):
        assert maintenance is True and ctx.role == Role.ROOT
        assert (Path(directory) / "accounts/part.ovpack").read_bytes() == b"portable-account-data"
        restored.append(Path(directory))

    async def save(file, mode, ctx):
        assert ctx.role == Role.ROOT
        upload_path.write_bytes(await file.read())
        return "uploaded-dump"

    store = SimpleNamespace(
        save_upload=save,
        resolve_for_consume=AsyncMock(
            return_value=SimpleNamespace(local_path=str(upload_path), cleanup=cleanup)
        ),
    )
    monkeypatch.setattr(pack.TempUploadStore, "build", lambda config: store)
    monkeypatch.setattr(pack, "_full_dump", lambda: SimpleNamespace(backup=backup, restore=restore))
    app = app_for(Role.ROOT)
    client = AsyncHTTPClient(url="http://testserver", api_key=ROOT_KEY)
    client._http = httpx.AsyncClient(
        transport=httpx.ASGITransport(app), base_url="http://testserver"
    )
    try:
        archive = await client.backup_full_dump(str(tmp_path / "dump.zip"), max_part_size=2048)
        with zipfile.ZipFile(archive) as saved:
            assert saved.read("accounts/part.ovpack") == b"portable-account-data"
        assert not generated[0].exists()
        assert await client.restore_full_dump(archive, maintenance=True) == {"restored": True}
        assert not restored[0].exists()
        cleanup.assert_awaited_once()
        store.resolve_for_consume.assert_awaited_once()
    finally:
        await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("role", [Role.ADMIN, Role.USER])
async def test_full_dump_rejects_tenant_roles(role, monkeypatch):
    service = AsyncMock()
    store = AsyncMock()
    monkeypatch.setattr(pack, "_full_dump", lambda: service)
    monkeypatch.setattr(pack.TempUploadStore, "build", lambda config: store)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app_for(role)), base_url="http://testserver"
    ) as client:
        responses = [
            await client.post("/api/v1/pack/full-dump/backup", json={}),
            await client.post(
                "/api/v1/pack/full-dump/upload", files={"file": ("dump.zip", b"zip")}
            ),
            await client.post(
                "/api/v1/pack/full-dump/restore", json={"temp_file_id": "x", "maintenance": True}
            ),
        ]
    assert [response.status_code for response in responses] == [403, 403, 403]
    assert not service.mock_calls and not store.mock_calls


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
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app_for(Role.ROOT)), base_url="http://testserver"
    ) as client:
        for body in [{"temp_file_id": "x"}, {"temp_file_id": "x", "maintenance": False}]:
            assert (
                await client.post("/api/v1/pack/full-dump/restore", json=body)
            ).status_code == 422
        store.resolve_for_consume.assert_not_awaited()
        response = await client.post(
            "/api/v1/pack/full-dump/restore", json={"temp_file_id": "x", "maintenance": True}
        )
        assert response.status_code == 400
    service.restore.assert_not_awaited()
    cleanup.assert_awaited_once()
    assert not (tmp_path / "escape").exists()


@pytest.mark.asyncio
async def test_root_admission_stays_scoped_to_full_dump():
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app_for(Role.ROOT)), base_url="http://testserver"
    ) as client:
        response = await client.post("/api/v1/pack/export", json={"uri": "viking://resources"})
        assert response.status_code == 403


@pytest.mark.parametrize(
    "filename", ["../escape", "/escape", "a/../escape", "a\\escape", "a//escape"]
)
def test_full_dump_archive_rejects_unsafe_paths(tmp_path, filename):
    from openviking.storage.ovpack.full_dump_archive import extract_full_dump_archive
    from openviking_cli.exceptions import InvalidArgumentError

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("full-dump.json", "{}")
        archive.writestr(filename, "bad")
    source = tmp_path / "bad.zip"
    source.write_bytes(buffer.getvalue())
    destination = tmp_path / "restored"
    destination.mkdir()
    with pytest.raises(InvalidArgumentError):
        extract_full_dump_archive(str(source), str(destination))
    assert list(destination.iterdir()) == []


@pytest.mark.parametrize("kind", ["compressed", "symlink", "duplicate", "conflict", "missing"])
def test_full_dump_archive_rejects_unsupported_entries(tmp_path, kind):
    import stat

    from openviking.storage.ovpack.full_dump_archive import extract_full_dump_archive
    from openviking_cli.exceptions import InvalidArgumentError

    source = tmp_path / "bad.zip"
    with zipfile.ZipFile(source, "w") as archive:
        if kind != "missing":
            archive.writestr("full-dump.json", "{}")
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
    directory = tmp_path / "extract"
    directory.mkdir()
    with pytest.raises(InvalidArgumentError):
        extract_full_dump_archive(str(source), str(directory))
    assert list(directory.iterdir()) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["backup", "restore"])
async def test_full_dump_cleans_staging_on_provider_failure(tmp_path, monkeypatch, operation):
    from openviking_cli.exceptions import FailedPreconditionError

    staging = []
    cleanup = AsyncMock()
    archive = tmp_path / "dump.zip"
    with zipfile.ZipFile(archive, "w") as writer:
        writer.writestr("full-dump.json", manifest_for({}))

    async def fail(directory, ctx, **kwargs):
        path = Path(directory)
        staging.append(path.parent if operation == "backup" else path)
        raise FailedPreconditionError("provider unavailable")

    store = SimpleNamespace(
        resolve_for_consume=AsyncMock(
            return_value=SimpleNamespace(local_path=str(archive), cleanup=cleanup)
        )
    )
    monkeypatch.setattr(pack.TempUploadStore, "build", lambda config: store)
    monkeypatch.setattr(pack, "_full_dump", lambda: SimpleNamespace(backup=fail, restore=fail))
    body = {} if operation == "backup" else {"temp_file_id": "dump", "maintenance": True}
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app_for(Role.ROOT)), base_url="http://testserver"
    ) as client:
        response = await client.post(f"/api/v1/pack/full-dump/{operation}", json=body)
        assert response.status_code == 412
    assert len(staging) == 1 and not staging[0].exists()
    if operation == "restore":
        cleanup.assert_awaited_once()


@pytest.mark.parametrize(
    "kind", ["extras", "missing", "size", "manifest_size", "count", "forged_count", "central_size"]
)
def test_archive_admission_rejects_before_extracting(tmp_path, monkeypatch, kind):
    from openviking.storage.ovpack import full_dump_archive as module
    from openviking_cli.exceptions import InvalidArgumentError

    source = tmp_path / "dump.zip"
    files = {"part": b"x"} if kind in {"missing", "size"} else {}
    with zipfile.ZipFile(source, "w") as archive:
        archive.writestr("full-dump.json", manifest_for(files))
        if kind == "size":
            archive.writestr("part", b"xx")
        if kind in {"extras", "count", "forged_count"}:
            for index in range(2000):
                archive.writestr(f"empty/{index}", b"")
    if kind in {"count", "forged_count"}:
        monkeypatch.setattr(module, "MAX_ARCHIVE_ENTRIES", 1000)
    if kind == "forged_count":
        data = bytearray(source.read_bytes())
        end = data.rfind(b"PK\x05\x06")
        struct.pack_into("<HH", data, end + 8, 1, 1)
        source.write_bytes(data)
    if kind == "manifest_size":
        monkeypatch.setattr(module, "MAX_MANIFEST_BYTES", 10)
    if kind == "central_size":
        monkeypatch.setattr(module, "MAX_CENTRAL_DIRECTORY_BYTES", 10)
    if kind in {"count", "forged_count", "central_size"}:

        def no_zipfile(*args, **kwargs):
            pytest.fail("Oversized central directory must be rejected before ZipFile allocation")

        monkeypatch.setattr(module.zipfile, "ZipFile", no_zipfile)
    destination = tmp_path / "extract"
    destination.mkdir()
    with pytest.raises(InvalidArgumentError):
        module.extract_full_dump_archive(str(source), str(destination))
    assert list(destination.iterdir()) == []


def test_archive_default_entry_limit(tmp_path, monkeypatch):
    from openviking.storage.ovpack import full_dump_archive as module
    from openviking_cli.exceptions import InvalidArgumentError

    source = tmp_path / "many-empty.zip"
    with zipfile.ZipFile(source, "w") as archive:
        archive.writestr("full-dump.json", manifest_for({}))
        for index in range(module.MAX_ARCHIVE_ENTRIES):
            archive.writestr(f"empty/{index}", b"")

    def no_zipfile(*args, **kwargs):
        pytest.fail("Entry limit must be checked before ZipFile allocation")

    monkeypatch.setattr(module.zipfile, "ZipFile", no_zipfile)
    destination = tmp_path / "extract"
    destination.mkdir()
    with pytest.raises(InvalidArgumentError, match="entry or central-directory limit"):
        module.extract_full_dump_archive(str(source), str(destination))
    assert list(destination.iterdir()) == []


def test_archive_zip64_entry_count_roundtrip(tmp_path):
    from openviking.storage.ovpack.full_dump_archive import extract_full_dump_archive

    source = tmp_path / "dump.zip"
    files = {f"parts/{index}": b"" for index in range(65535)}
    with zipfile.ZipFile(source, "w") as archive:
        archive.writestr("full-dump.json", manifest_for(files))
        for name, data in files.items():
            archive.writestr(name, data)
    destination = tmp_path / "extract"
    destination.mkdir()
    extract_full_dump_archive(str(source), str(destination))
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
    from openviking_cli.exceptions import FailedPreconditionError

    buffer = io.BytesIO()
    payload = b"portable-data"
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("full-dump.json", manifest_for({"part.ovpack": payload}))
        archive.writestr("part.ovpack", payload)
    data = buffer.getvalue()
    app, vfs, local = await real_upload_app(tmp_path, monkeypatch, len(data))
    attempts, consumed = [], []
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
        if len(attempts) == 1:
            raise FailedPreconditionError("retry provider")

    monkeypatch.setattr(temp_upload_store.TempUploadStore, "resolve_for_consume", track_resolve)
    monkeypatch.setattr(pack, "_full_dump", lambda: SimpleNamespace(restore=restore))
    ctx = RequestContext(UserIdentifier("default", "default"), Role.ROOT)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app),
        base_url="http://testserver",
        headers={"X-API-Key": ROOT_KEY, "X-OpenViking-Account": "spoofed-tenant"},
    ) as client:
        response = await client.post(
            "/api/v1/pack/full-dump/upload",
            files={"file": ("dump.zip", data)},
            data={"upload_mode": mode},
        )
        assert response.status_code == 200, response.text
        upload_id = response.json()["result"]["temp_file_id"]
        if mode == "shared":
            bucket, leaf = upload_id.removeprefix("shared_").split("-", 1)
            source_uri = f"viking://upload/{bucket}/{leaf}/content"
            assert await vfs.read_file_bytes(source_uri, ctx=ctx) == data
        else:
            assert (local / upload_id).read_bytes() == data
        for status in [412, 200]:
            response = await client.post(
                "/api/v1/pack/full-dump/restore",
                json={"temp_file_id": upload_id, "maintenance": True},
            )
            assert response.status_code == status, response.text
            assert not attempts[-1].exists()
            if mode == "shared":
                assert not consumed[-1].exists()
                assert await vfs.read_file_bytes(source_uri, ctx=ctx) == data
            else:
                assert consumed[-1].read_bytes() == data
        before = set(local.iterdir())
        shared_before = set((tmp_path / "agfs").rglob("*"))
        response = await client.post(
            "/api/v1/pack/full-dump/upload",
            files={"file": ("oversize.zip", data + b"x")},
            data={"upload_mode": mode},
        )
        assert response.status_code == 400 and "size limit" in response.text
        assert set(local.iterdir()) == before
        assert set((tmp_path / "agfs").rglob("*")) == shared_before
        assert not list(tmp_path.glob("ov_http_upload_*"))
        assert not list(tmp_path.glob("ov_shared_upload_*"))
        for invalid_id in ["../escape.zip", "/escape.zip"]:
            response = await client.post(
                "/api/v1/pack/full-dump/restore",
                json={"temp_file_id": invalid_id, "maintenance": True},
            )
            assert response.status_code == 403
        if mode == "shared":
            meta_uri = f"viking://upload/{bucket}/{leaf}/meta"
            meta = json.loads(await vfs.read_file(meta_uri, ctx=ctx))
            meta["account"] = "foreign-account"
            await vfs.write_file(meta_uri, json.dumps(meta), ctx=ctx, auto_pathlock=False)
            response = await client.post(
                "/api/v1/pack/full-dump/restore",
                json={"temp_file_id": upload_id, "maintenance": True},
            )
            assert response.status_code == 403
    assert len(attempts) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["local", "shared"])
async def test_real_api_keys_enforce_root_permissions(tmp_path, monkeypatch, mode):
    app, _, local = await real_upload_app(tmp_path, monkeypatch, 1024)
    manager = app.state.api_key_manager
    admin_key = await manager.create_account("tenant", "admin")
    user_key = await manager.register_user("tenant", "user")
    service = SimpleNamespace(backup=AsyncMock(), restore=AsyncMock())
    monkeypatch.setattr(pack, "_full_dump", lambda: service)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app), base_url="http://testserver"
    ) as client:
        for key, status in [(admin_key, 403), (user_key, 403), ("invalid", 401), (None, 401)]:
            headers = {"X-API-Key": key} if key else {}
            for operation, options in [
                ("backup", {"json": {}}),
                (
                    "upload",
                    {"files": {"file": ("dump.zip", b"zip")}, "data": {"upload_mode": mode}},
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
