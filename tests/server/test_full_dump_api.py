# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import io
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
        (root / "full-dump.json").write_bytes(b'{"kind":"openviking.full-dump"}')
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
        writer.writestr("full-dump.json", "{}")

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
