# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Security tests for HTTP server local input handling."""

import asyncio
import io
import json
import threading
import zipfile
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import httpx
import pytest

from openviking.parse.accessors.http_accessor import URLTypeDetector
from openviking.server.identity import RequestContext, Role
from openviking.server.temp_upload_store import TempUploadStore
from openviking.service.core import OpenVikingService
from openviking.service.task_tracker import get_task_tracker
from openviking.utils.network_guard import ensure_public_remote_target
from openviking_cli.exceptions import ConflictError, PermissionDeniedError
from openviking_cli.session.user_id import UserIdentifier
from tests.server.conftest import listed_child_uri, post_api_result, write_searchable_file
from tests.server.ovpack_test_helpers import build_ovpack_bytes


def _allow_admin_api_in_dev_mode(client: httpx.AsyncClient) -> None:
    # Admin routes require the app to have an API key manager, even in dev-mode tests.
    client._transport.app.state.api_key_manager = object()


async def test_add_skill_accepts_temp_uploaded_non_skill_filename(
    client: httpx.AsyncClient,
    upload_temp_dir,
):
    content = """---
name: uploaded-arbitrary-name
description: temp uploaded skill
---

# Uploaded Skill
"""
    upload = await client.post(
        "/api/v1/resources/temp_upload",
        files={"file": ("original-skill.md", content, "text/markdown")},
    )
    assert upload.status_code == 200, upload.text
    upload_id = upload.json()["result"]["temp_file_id"]

    resp = await client.post(
        "/api/v1/skills",
        json={"temp_file_id": upload_id, "wait": True},
    )
    assert resp.status_code == 200, resp.text
    root = resp.json()["result"]["root_uri"]
    assert root == "viking://user/default/skills/uploaded-arbitrary-name"
    read = await client.get("/api/v1/content/read", params={"uri": f"{root}/SKILL.md"})
    assert read.status_code == 200, read.text
    assert "# Uploaded Skill" in read.json()["result"]


async def test_add_skill_accepts_uploaded_zip_with_windows_separators(
    client: httpx.AsyncClient,
    upload_temp_dir,
):
    skill_zip = upload_temp_dir / "windows-skill.zip"
    with zipfile.ZipFile(skill_zip, "w") as zf:
        zf.writestr(
            "SKILL.md",
            """---
name: windows-skill
description: uploaded skill with Windows-style zip paths
---

# Windows Skill
""",
        )
        zf.writestr("scripts\\check_bounding_boxes.py", "print('ok')\n")

    resp = await client.post(
        "/api/v1/skills",
        json={"temp_file_id": skill_zip.name, "wait": True},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["status"] == "ok"

    script_uri = f"{body['result']['uri']}/scripts/check_bounding_boxes.py"
    read_resp = await client.get("/api/v1/content/read", params={"uri": script_uri})
    assert read_resp.status_code == 200, read_resp.text
    assert read_resp.json()["result"] == "print('ok')\n"


async def test_add_skill_rejects_direct_local_path(client: httpx.AsyncClient):
    resp = await client.post(
        "/api/v1/skills",
        json={"data": "/app/ov.conf"},
    )
    assert resp.status_code == 403
    body = resp.json()
    assert body["status"] == "error"
    assert body["error"]["code"] == "PERMISSION_DENIED"


async def test_add_skill_rejects_legacy_temp_path_field(client: httpx.AsyncClient):
    resp = await client.post(
        "/api/v1/skills",
        json={"temp_path": "upload_skill.md"},
    )
    assert resp.status_code == 400
    body = resp.json()
    assert body["error"]["code"] == "INVALID_ARGUMENT"


async def test_add_skill_accepts_raw_skill_content(client: httpx.AsyncClient):
    text = "Check the service status before changing its configuration. " * 10
    data = f"---\nname: inline-skill\ndescription: inline\n---\n\n# Inline Skill\n\n{text}\n"
    response = await client.post("/api/v1/skills", json={"data": data, "wait": True})

    assert response.status_code == 200, response.text
    root = response.json()["result"]["root_uri"]
    assert root == "viking://user/default/skills/inline-skill"
    read = await client.get("/api/v1/content/read", params={"uri": f"{root}/SKILL.md"})
    assert read.status_code == 200, read.text
    assert text.strip() in read.json()["result"]


@pytest.fixture
def loopback_http_url():
    body = b"<html><body>loopback secret</body></html>"

    class Handler(BaseHTTPRequestHandler):
        def _write_headers(self) -> None:
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()

        def do_HEAD(self):
            self._write_headers()

        def do_GET(self):
            self._write_headers()
            self.wfile.write(body)

        def log_message(self, format, *args):
            return

    server = HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    try:
        host, port = server.server_address
        yield f"http://{host}:{port}/"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)


async def test_ovpack_http_round_trip(
    client: httpx.AsyncClient,
    service,
    monkeypatch,
):
    _allow_admin_api_in_dev_mode(client)
    uploaded = await client.post(
        "/api/v1/resources/temp_upload",
        files={"file": ("demo.ovpack", build_ovpack_bytes(), "application/octet-stream")},
        data={"upload_mode": "shared"},
    )
    assert uploaded.status_code == 200, uploaded.text
    upload_id = uploaded.json()["result"]["temp_file_id"]
    assert upload_id.startswith("shared_")

    materialized: list[Path] = []
    original_resolve = TempUploadStore.resolve_for_consume

    async def record_local_copy(store, temp_file_id, ctx):
        resolved = await original_resolve(store, temp_file_id, ctx)
        path = Path(resolved.local_path)
        assert path.is_file()
        materialized.append(path)
        return resolved

    monkeypatch.setattr(TempUploadStore, "resolve_for_consume", record_local_copy)
    rejected = await client.post(
        "/api/v1/pack/import",
        json={"temp_file_id": upload_id, "parent": ""},
    )
    assert rejected.status_code == 400, rejected.text
    assert materialized == []

    imported = await client.post(
        "/api/v1/pack/import",
        json={"temp_file_id": upload_id, "parent": "viking://resources/imported"},
    )
    assert imported.status_code == 200, imported.text
    root = imported.json()["result"]["uri"]
    assert root == "viking://resources/imported/pkg"
    [local_copy] = materialized
    assert not local_copy.exists()
    read = await client.get("/api/v1/content/read", params={"uri": f"{root}/content.md"})
    assert read.status_code == 200, read.text
    assert read.json()["result"] == "# Demo\n"

    async def wait_for_task(submission):
        assert submission.status_code == 200, submission.text
        task_id = submission.json()["result"]["task_id"]
        async with asyncio.timeout(10):
            while True:
                response = await client.get(f"/api/v1/tasks/{task_id}")
                assert response.status_code == 200, response.text
                task = response.json()["result"]
                if task["status"] not in {"pending", "running"}:
                    return task
                await asyncio.sleep(0.05)

    monkeypatch.setattr("openviking.service.pack_tasks._CHUNK_SIZE", 512)
    exported = await wait_for_task(
        await client.post("/api/v1/pack/export", json={"uri": root, "wait": False})
    )
    assert exported["status"] == "completed", exported
    download = await client.get(exported["result"]["download_path"])
    assert download.status_code == 200, download.text
    assert len(download.content) == exported["result"]["size"] > 512
    with zipfile.ZipFile(io.BytesIO(download.content)) as archive:
        assert archive.read("pkg/files/content.md") == b"# Demo\n"
    foreign = await client.get(
        exported["result"]["download_path"], headers={"X-OpenViking-Account": "another-account"}
    )
    assert foreign.status_code == 404, foreign.text

    async_import = {"temp_file_id": upload_id, "parent": "viking://resources/async", "wait": False}
    imported = await wait_for_task(await client.post("/api/v1/pack/import", json=async_import))
    assert imported["status"] == "completed", imported
    assert imported["result"]["uri"] == "viking://resources/async/pkg"
    assert imported["result"]["files_written"] is True
    conflict = await wait_for_task(await client.post("/api/v1/pack/import", json=async_import))
    assert conflict["status"] == "failed", conflict
    assert conflict["result"]["code"] == "CONFLICT"

    backup = await wait_for_task(await client.post("/api/v1/pack/backup", json={"wait": False}))
    assert backup["status"] == "completed", backup
    backup_file = await client.get(backup["result"]["download_path"])
    assert backup_file.status_code == 200, backup_file.text
    uploaded_backup = await client.post(
        "/api/v1/resources/temp_upload",
        files={"file": ("backup.ovpack", backup_file.content, "application/octet-stream")},
        data={"upload_mode": "shared"},
    )
    assert uploaded_backup.status_code == 200, uploaded_backup.text
    restored = await wait_for_task(
        await client.post(
            "/api/v1/pack/restore",
            json={
                "temp_file_id": uploaded_backup.json()["result"]["temp_file_id"],
                "on_conflict": "overwrite",
                "wait": False,
            },
        )
    )
    assert restored["status"] == "completed", restored
    assert restored["result"]["uri"] == "viking://"

    # Multi-part HTTP export, streaming manifest/part download, and multi-part import/restore.
    user = UserIdentifier.the_default_user()
    ctx = RequestContext(user=user, role=Role.ROOT)
    await service.viking_fs.write_file_bytes(f"{root}/extra.txt", b"extra payload 123456", ctx=ctx)
    bundle_export = await wait_for_task(
        await client.post(
            "/api/v1/pack/export",
            json={"uri": root, "max_part_size": 10, "wait": False},
        )
    )
    assert bundle_export["status"] == "completed", bundle_export
    bundle_result = bundle_export["result"]
    assert bundle_result["kind"] == "openviking.ovpack.bundle"
    assert bundle_result["format_version"] == 3
    assert bundle_result["total_parts"] >= 2

    manifest_resp = await client.get(bundle_result["manifest"]["download_path"])
    assert manifest_resp.status_code == 200, manifest_resp.text
    manifest_upload = await client.post(
        "/api/v1/resources/temp_upload",
        files={"file": ("manifest.json", manifest_resp.content, "application/json")},
        data={"upload_mode": "shared"},
    )
    assert manifest_upload.status_code == 200, manifest_upload.text
    manifest_temp_id = manifest_upload.json()["result"]["temp_file_id"]

    part_temp_ids = []
    for part in bundle_result["parts"]:
        part_resp = await client.get(part["download_path"])
        assert part_resp.status_code == 200, part_resp.text
        assert len(part_resp.content) == part["size"]
        part_upload = await client.post(
            "/api/v1/resources/temp_upload",
            files={"file": (part["filename"], part_resp.content, "application/octet-stream")},
            data={"upload_mode": "shared"},
        )
        assert part_upload.status_code == 200, part_upload.text
        part_temp_ids.append(part_upload.json()["result"]["temp_file_id"])

    bundle_import = await wait_for_task(
        await client.post(
            "/api/v1/pack/import",
            json={
                "manifest_temp_file_id": manifest_temp_id,
                "part_temp_file_ids": part_temp_ids,
                "parent": "viking://resources/bundle_imported",
                "wait": False,
            },
        )
    )
    assert bundle_import["status"] == "completed", bundle_import
    assert bundle_import["result"]["uri"] == "viking://resources/bundle_imported/pkg"
    extra_read = await client.get(
        "/api/v1/content/read",
        params={"uri": "viking://resources/bundle_imported/pkg/extra.txt"},
    )
    assert extra_read.status_code == 200, extra_read.text
    assert extra_read.json()["result"] == "extra payload 123456"

    # Single-file export exceeding max_single_file_bytes rejects and guides callers to max_part_size.
    monkeypatch.setattr(service.pack, "max_single_file_bytes", 5)
    oversized_single = await client.post("/api/v1/pack/export", json={"uri": root})
    assert oversized_single.status_code == 400, oversized_single.text
    assert (
        oversized_single.json()["error"]["details"]["reason"] == "single_file_size_limit_exceeded"
    )
    monkeypatch.setattr(service.pack, "max_single_file_bytes", 256 * 1024 * 1024)

    tracker = get_task_tracker()
    user = UserIdentifier.the_default_user()
    ctx = RequestContext(user=user, role=Role.ROOT)
    archive_uri = f"viking://temp/{user.user_space_name()}/ovpack/{exported['task_id']}"
    bundle_archive_uri = f"viking://temp/{user.user_space_name()}/ovpack/{bundle_export['task_id']}"
    assert await service.viking_fs.exists(f"{archive_uri}/0", ctx=ctx)
    assert await service.viking_fs.exists(f"{bundle_archive_uri}/manifest.json", ctx=ctx)
    monkeypatch.setattr(tracker, "TTL_COMPLETED", 0)
    await tracker.delete_expired()
    expired = await client.get(exported["result"]["download_path"])
    assert expired.status_code == 404, expired.text
    expired_bundle = await client.get(bundle_result["manifest"]["download_path"])
    assert expired_bundle.status_code == 404, expired_bundle.text
    assert not await service.viking_fs.exists(archive_uri, ctx=ctx)
    assert not await service.viking_fs.exists(bundle_archive_uri, ctx=ctx)


async def test_import_ovpack_conflict_returns_structured_conflict(
    client: httpx.AsyncClient,
    upload_temp_dir,
):
    _allow_admin_api_in_dev_mode(client)
    ovpack_file = upload_temp_dir / "demo_conflict.ovpack"
    ovpack_file.write_bytes(build_ovpack_bytes())

    first = await client.post(
        "/api/v1/pack/import",
        json={
            "temp_file_id": ovpack_file.name,
            "parent": "viking://resources/imported",
        },
    )
    assert first.status_code == 200

    ovpack_file.write_bytes(build_ovpack_bytes())
    resp = await client.post(
        "/api/v1/pack/import",
        json={
            "temp_file_id": ovpack_file.name,
            "parent": "viking://resources/imported",
        },
    )

    assert resp.status_code == 409
    body = resp.json()
    assert body["status"] == "error"
    assert body["error"]["code"] == "CONFLICT"
    assert "Use on_conflict='overwrite'" in body["error"]["message"]
    assert body["error"]["details"]["resource"] == "viking://resources/imported/pkg"


async def test_import_ovpack_rejects_direct_file_path_field(client: httpx.AsyncClient):
    resp = await client.post(
        "/api/v1/pack/import",
        json={
            "file_path": "/tmp/demo.ovpack",
            "parent": "viking://resources/imported",
        },
    )
    assert resp.status_code == 400
    body = resp.json()
    assert body["error"]["code"] == "INVALID_ARGUMENT"


async def test_import_ovpack_rejects_legacy_temp_path_field(client: httpx.AsyncClient):
    resp = await client.post(
        "/api/v1/pack/import",
        json={
            "temp_path": "upload_pack.ovpack",
            "parent": "viking://resources/imported",
        },
    )
    assert resp.status_code == 400
    body = resp.json()
    assert body["error"]["code"] == "INVALID_ARGUMENT"


async def test_import_ovpack_rejects_removed_fields(client: httpx.AsyncClient):
    resp = await client.post(
        "/api/v1/pack/import",
        json={
            "temp_file_id": "demo.ovpack",
            "parent": "viking://resources/imported",
            "vectorize": False,
            "force": True,
        },
    )
    assert resp.status_code == 400
    body = resp.json()
    assert body["error"]["code"] == "INVALID_ARGUMENT"
    validation_errors = body["error"]["details"]["validation_errors"]
    assert any("vectorize" in error["loc"] for error in validation_errors)
    assert any("force" in error["loc"] for error in validation_errors)


async def test_import_ovpack_rejects_forged_temp_file_id(
    client: httpx.AsyncClient,
    upload_temp_dir,
):
    outside_file = upload_temp_dir.parent / "outside.ovpack"
    outside_file.write_bytes(build_ovpack_bytes())

    resp = await client.post(
        "/api/v1/pack/import",
        json={
            "temp_file_id": "../outside.ovpack",
            "parent": "viking://resources/imported",
        },
    )
    assert resp.status_code == 403
    body = resp.json()
    assert body["status"] == "error"
    assert body["error"]["code"] == "PERMISSION_DENIED"


async def test_add_resource_rejects_legacy_temp_path_field(client: httpx.AsyncClient):
    resp = await client.post(
        "/api/v1/resources",
        json={"temp_path": "upload_resource.md", "reason": "legacy field"},
    )
    assert resp.status_code == 400
    body = resp.json()
    assert body["error"]["code"] == "INVALID_ARGUMENT"


async def test_add_resource_rejects_loopback_remote_url(client: httpx.AsyncClient):
    resp = await client.post(
        "/api/v1/resources",
        json={"path": "http://127.0.0.1:8765/", "reason": "ssrf probe"},
    )
    assert resp.status_code == 403
    body = resp.json()
    assert body["status"] == "error"
    assert body["error"]["code"] == "PERMISSION_DENIED"


async def test_add_resource_rejects_private_git_ssh_url(client: httpx.AsyncClient):
    resp = await client.post(
        "/api/v1/resources",
        json={"path": "git@127.0.0.1:org/repo.git", "reason": "internal git"},
    )
    assert resp.status_code == 403
    body = resp.json()
    assert body["status"] == "error"
    assert body["error"]["code"] == "PERMISSION_DENIED"


async def test_add_resource_rejects_unverifiable_remote_dns(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(
        "openviking.utils.network_guard._resolve_host_addresses",
        lambda _host: set(),
    )

    resp = await client.post(
        "/api/v1/resources",
        json={"path": "http://new-host.example.com/doc.md", "reason": "ssrf probe"},
    )

    assert resp.status_code == 403
    body = resp.json()
    assert body["status"] == "error"
    assert body["error"]["code"] == "PERMISSION_DENIED"
    assert "could not be resolved" in body["error"]["message"]


async def test_url_detector_request_validator_blocks_loopback_head(loopback_http_url: str):
    detector = URLTypeDetector()

    with pytest.raises(PermissionDeniedError):
        await detector.detect(
            loopback_http_url,
            timeout=2.0,
            request_validator=ensure_public_remote_target,
        )


@pytest.mark.parametrize("vector_mode", ["recompute", "require"])
async def test_ovpack_refuses_overwrite_of_local_item_subtree(client, service, vector_mode):
    _allow_admin_api_in_dev_mode(client)
    source = "viking://resources/pack-source"
    parent = "viking://resources/pack-target"
    target = f"{parent}/pack-source"
    item_uri = f"{target}/child"
    await post_api_result(client, "fs/mkdir", uri=source)
    await write_searchable_file(client, f"{source}/incoming.md")
    await post_api_result(client, "fs/mkdir", uri=parent)
    await post_api_result(client, "fs/mkdir", uri=target)
    item = await post_api_result(
        client, "fs/mkdir", uri=item_uri, as_item=True, item_attrs={"kind": "keep"}
    )
    await write_searchable_file(client, f"{item_uri}/original.md", "original content")
    await service.resources.wait_processed()

    exported = await client.post(
        "/api/v1/pack/export", json={"uri": source, "include_vectors": vector_mode == "require"}
    )
    assert exported.status_code == 200, exported.text
    uploaded = await client.post(
        "/api/v1/resources/temp_upload",
        files={"file": ("pack-source.ovpack", exported.content, "application/octet-stream")},
        data={"upload_mode": "shared"},
    )
    assert uploaded.status_code == 200, uploaded.text
    imported = await client.post(
        "/api/v1/pack/import",
        json={
            "temp_file_id": uploaded.json()["result"]["temp_file_id"],
            "parent": parent,
            "on_conflict": "overwrite",
            "vector_mode": vector_mode,
        },
    )
    assert imported.status_code == 409, imported.text
    assert "subtree containing Item declarations" in imported.text
    assert not await service.viking_fs.exists(f"{target}/incoming.md")
    original = await client.get("/api/v1/content/read", params={"uri": f"{item_uri}/original.md"})
    assert original.status_code == 200, original.text
    assert original.json()["result"] == "original content"
    (hit,) = (
        await post_api_result(
            client,
            "search/find",
            query="original",
            target_uri=target,
            level=[2],
            search_as_item=True,
        )
    )["resources"]
    assert hit["item_uuid"] == item["item_uuid"]
    assert hit["item_attrs"] == {"kind": "keep"}


@pytest.mark.parametrize(
    ("backup", "bundle", "vector_mode"),
    [
        (False, False, "recompute"),
        (False, True, "require"),
        (True, False, "require"),
        (True, True, "recompute"),
    ],
    ids=["single-resource", "bundle-resource", "single-backup", "bundle-backup"],
)
async def test_ovpack_restores_item_identity_into_empty_store(
    client, service, tmp_path, vector_mode, bundle, backup
):
    root = "viking://resources/pack-items"
    nested = "树" * 90
    attrs = {"": {"asset_id": "parent"}, nested: {"asset_id": "nested"}, "empty": {}}
    items = {}
    for rel, fields in attrs.items():
        uri = f"{root}/{rel}" if rel else root
        item = await post_api_result(client, "fs/mkdir", uri=uri, as_item=True, item_attrs=fields)
        items[rel] = item["item_uuid"]
    listed = (await client.get("/api/v1/fs/ls", params={"uri": root})).json()["result"]
    short = next(entry["uri"] for entry in listed if not entry["uri"].endswith("/empty"))
    assert short != f"{root}/{nested}"
    nested_entry = short.rsplit("/", 1)[1]
    await post_api_result(
        client,
        "content/write",
        uri=f"{short}/a.md",
        content="tagged content",
        tags=["kind=evidence"],
        wait=True,
        processing_mode="vectors_only",
    )
    await write_searchable_file(client, f"{root}/{nested}/b.md")
    await service.resources.wait_processed()

    ctx = replace(service.viking_fs._ctx_or_default(None), role=Role.ROOT)
    include_vectors = vector_mode == "require"
    if not include_vectors:
        # The empty Item's declaration must survive without any index rows.
        store = service.viking_fs._get_vector_store()
        await store.delete_uris(ctx, [f"{root}/empty"], recursive=True)
    if bundle:
        package_path = str(tmp_path / "bundle")
        options = {
            "ctx": ctx,
            "output_dir": package_path,
            "max_part_size": 1,
            "include_vectors": include_vectors,
        }
        manifest = (
            await service.pack.backup_ovpack_bundle(**options)
            if backup
            else await service.pack.export_ovpack_bundle(root, **options)
        )
        assert manifest["format_version"] == 4
        assert manifest["total_parts"] > 1
        paths = [tmp_path / "bundle" / part["filename"] for part in manifest["parts"]]
    else:
        package_path = str(tmp_path / "item.ovpack")
        if backup:
            await service.pack.backup_ovpack(package_path, ctx=ctx, include_vectors=include_vectors)
        else:
            await service.pack.export_ovpack(
                root, package_path, ctx=ctx, include_vectors=include_vectors
            )
        paths = [package_path]

    packaged_items = {}
    for path in paths:
        with zipfile.ZipFile(path) as zf:
            manifest_name = next(name for name in zf.namelist() if name.endswith("/manifest.json"))
            manifest = json.loads(zf.read(manifest_name))
        if not bundle:
            assert manifest["format_version"] == 4
        for entry in manifest["entries"]:
            if "item_uuid" in entry:
                assert entry["item_uuid"] not in packaged_items
                packaged_items[entry["item_uuid"]] = entry["item_attrs"]
    assert packaged_items == {items[rel]: fields for rel, fields in attrs.items()}

    parent = "viking://resources/copied/" + "竹" * 90
    parent_uuid = None
    import_name = "import_ovpack_bundle" if bundle else "import_ovpack"
    if not backup:
        with pytest.raises(ConflictError, match="existing declaration"):
            await getattr(service.pack, import_name)(
                package_path, parent, ctx=ctx, vector_mode=vector_mode
            )
        assert not await service.viking_fs.exists(parent, ctx=ctx)

    await service.close()
    destination_path = str(tmp_path / "destination")
    destination = OpenVikingService(path=destination_path, user=ctx.user)
    try:
        await destination.initialize()
        await destination.recover()
        await destination.start_background()
        if backup:
            restore_name = "restore_ovpack_bundle" if bundle else "restore_ovpack"
            restore = getattr(destination.pack, restore_name)
            await restore(package_path, ctx=ctx, on_conflict="overwrite", vector_mode=vector_mode)
            target = root
        else:
            parent_uuid = (await destination.fs.mkdir(parent, ctx, as_item=True))["item_uuid"]
            (parent_entry,) = await destination.viking_fs.ls("viking://resources/copied", ctx=ctx)
            assert parent_entry["uri"] != parent
            target = await getattr(destination.pack, import_name)(
                package_path, parent_entry["uri"], ctx=ctx, vector_mode=vector_mode
            )
            assert target == f"{parent}/pack-items"
        await destination.resources.wait_processed()
    finally:
        await destination.close()

    reopened = OpenVikingService(path=destination_path, user=ctx.user)
    try:
        await reopened.initialize()
        reopened.viking_fs.query_embedder = reopened._config.embedding.get_embedder()
        catalog = await reopened.viking_fs._get_vector_store().catalog_execute(
            {"op": "list_item_roots", "uri": target}, ctx=ctx
        )
        assert {item["item_uuid"] for item in catalog["items"]} == set(items.values())
        result = await reopened.viking_fs.find(
            "test", target_uri=target, level=[2], search_as_item=True, ctx=ctx
        )
        by_uuid = {hit.item_uuid: hit for hit in result.resources}
        expected_groups = {items[""], items[nested]}
        if parent_uuid:
            expected_groups.add(parent_uuid)
        assert set(by_uuid) == expected_groups
        if parent_uuid:
            assert by_uuid[parent_uuid].item_extra_info["candidate_members_count"] == 2
        for rel in ("", nested):
            hit = by_uuid[items[rel]]
            assert hit.item_attrs == attrs[rel]
            assert set(hit.item_extra_info["candidate_members_uri"]) == {
                f"{target}/{nested_entry}/a.md",
                f"{target}/{nested_entry}/b.md",
            }
        tagged = await reopened.viking_fs.find(
            "",
            target_uri=target,
            level=[2],
            search_as_item=True,
            item_tags=["kind=evidence"],
            ctx=ctx,
        )
        assert {hit.item_uuid for hit in tagged.resources} == set(by_uuid)
        assert all(
            hit.item_extra_info["candidate_members_uri"] == [f"{target}/{nested_entry}/a.md"]
            for hit in tagged.resources
        )
    finally:
        await reopened.close()


@pytest.mark.parametrize("bundle", [False, True], ids=["single-recompute", "bundle-dense"])
async def test_ovpack_short_path_preserves_single_item_identity(client, service, tmp_path, bundle):
    parent = "viking://resources/pack-alias"
    await post_api_result(client, "fs/mkdir", uri=parent)
    logical_uri = f"{parent}/" + "树" * 90
    original = await post_api_result(client, "fs/mkdir", uri=logical_uri, as_item=True)
    short_uri = await listed_child_uri(client, parent)
    assert short_uri != logical_uri
    ctx = replace(service.viking_fs._ctx_or_default(None), role=Role.ROOT)
    exported = await service.pack.export_ovpack(short_uri, str(tmp_path / "short.ovpack"), ctx=ctx)
    with zipfile.ZipFile(exported) as zf:
        manifest_name = next(name for name in zf.namelist() if name.endswith("/manifest.json"))
        manifest = json.loads(zf.read(manifest_name))
    root_entry = next(entry for entry in manifest["entries"] if entry["path"] == "")
    assert root_entry["item_uuid"] == original["item_uuid"]

    await post_api_result(
        client,
        "content/write",
        uri=f"{short_uri}/tagged.md",
        content="evidence",
        tags=["kind=portable"],
        wait=True,
        processing_mode="vectors_only",
    )
    await service.resources.wait_processed()
    if bundle:
        backup = str(tmp_path / "bundle")
        await service.pack.backup_ovpack_bundle(
            output_dir=backup, ctx=ctx, max_part_size=1, include_vectors=True
        )
        restore = service.pack.restore_ovpack_bundle
    else:
        backup = await service.pack.backup_ovpack(str(tmp_path / "backup.ovpack"), ctx=ctx)
        restore = service.pack.restore_ovpack
    options = {
        "ctx": ctx,
        "on_conflict": "overwrite",
        "vector_mode": "require" if bundle else "recompute",
    }
    await restore(backup, **options)
    await service.resources.wait_processed()
    (hit,) = (
        await post_api_result(
            client,
            "search/find",
            query="",
            target_uri=short_uri,
            search_as_item=True,
            tags=["kind=portable"],
            level=[2],
        )
    )["resources"]
    assert hit["item_uuid"] == original["item_uuid"]
    assert hit["item_extra_info"]["candidate_members_uri"] == [f"{logical_uri}/tagged.md"]
    await service.viking_fs.rm(logical_uri, recursive=True, ctx=ctx)
    latest = await post_api_result(client, "fs/mkdir", uri=logical_uri, as_item=True)
    await write_searchable_file(client, f"{logical_uri}/latest.md")
    with pytest.raises(ConflictError, match="existing declaration"):
        await restore(backup, **options)
    items = await service.viking_fs._get_vector_store().catalog_execute(
        {"op": "list_item_roots", "uri": parent}, ctx=ctx
    )
    assert [item["item_uuid"] for item in items["items"]] == [latest["item_uuid"]]
    assert await service.viking_fs.exists(f"{logical_uri}/latest.md", ctx=ctx)


@pytest.mark.parametrize(
    ("bundle", "dense", "replacement"),
    [
        (False, False, "files"),
        (False, True, "files"),
        (True, False, "files"),
        (True, True, "files"),
        (False, True, "upsert"),
        (False, True, "alias"),
        (False, True, "removed"),
    ],
    ids=[
        "single-recompute",
        "single-dense",
        "bundle-recompute",
        "bundle-dense",
        "during-dense-write",
        "short-alias",
        "removed",
    ],
)
async def test_ovpack_rechecks_item_alias_when_publishing(
    client, service, tmp_path, monkeypatch, bundle, dense, replacement
):
    fs = service.viking_fs
    ctx = replace(fs._ctx_or_default(None), role=Role.ROOT)
    source = "viking://resources/source"
    logical_name = "树" * 90 if replacement == "alias" else "asset"
    await post_api_result(client, "fs/mkdir", uri=source)
    await post_api_result(client, "fs/mkdir", uri=f"{source}/{logical_name}", as_item=True)
    listed_name = (await listed_child_uri(client, source)).rsplit("/", 1)[1]
    if replacement == "alias":
        assert logical_name != listed_name

    async def write_tagged(uri, tag):
        await post_api_result(
            client,
            "content/write",
            uri=uri,
            content=tag,
            tags=[tag],
            wait=True,
            processing_mode="vectors_only",
        )

    await write_tagged(f"{source}/{logical_name}/incoming.md", "origin=package")
    await service.resources.wait_processed()
    if bundle:
        archive = str(tmp_path / "bundle")
        await service.pack.export_ovpack_bundle(
            source, ctx=ctx, output_dir=archive, max_part_size=1, include_vectors=dense
        )
        restore = service.pack.import_ovpack_bundle
    else:
        archive = await service.pack.export_ovpack(
            source, str(tmp_path / "source.ovpack"), ctx, include_vectors=dense
        )
        restore = service.pack.import_ovpack
    await fs.rm(source, recursive=True, ctx=ctx)

    winner = None

    async def replace_directory(root, files_written):
        nonlocal winner
        if files_written:
            await fs.rm(f"{root}/{listed_name}", recursive=True, ctx=ctx)
            if replacement == "removed":
                return
            winner = await service.fs.mkdir(
                f"{root}/{logical_name}", ctx, as_item=True, item_attrs={"owner": "new"}
            )
            await write_tagged(f"{root}/{logical_name}/winner.md", "origin=winner")

    parent = "viking://resources/imports"
    if replacement == "upsert":
        from openviking.storage.ovpack import vectors

        upsert = vectors.upsert_restored_item_member

        async def replace_before_upsert(*args, **kwargs):
            if winner is None:
                await replace_directory(f"{parent}/source", True)
            return await upsert(*args, **kwargs)

        monkeypatch.setattr(vectors, "upsert_restored_item_member", replace_before_upsert)
    with pytest.raises(ConflictError):
        await restore(
            archive,
            parent,
            ctx,
            on_write=None if replacement == "upsert" else replace_directory,
            vector_mode="require" if dense else "recompute",
        )
    await service.resources.wait_processed()
    store = fs._get_vector_store()
    store._shared_adapter.close()
    items = (await store.catalog_execute({"op": "list_item_roots", "uri": parent}, ctx=ctx))[
        "items"
    ]
    target = f"{parent}/source/{logical_name}"
    if replacement == "removed":
        assert items == []
        assert not await fs.exists(target, ctx)
        return
    (item,) = items
    assert item["item_uuid"] == winner["item_uuid"]
    assert item["item_attrs"] == ["owner=new"]
    from openviking.storage.expr import Eq

    for name in {logical_name, listed_name}:
        assert (
            await store.filter(filter=Eq("uri", f"{parent}/source/{name}/incoming.md"), ctx=ctx)
            == []
        )
    assert not await fs.exists(f"{target}/incoming.md", ctx)
    assert await fs.exists(f"{target}/winner.md", ctx)
    for tags in ([], ["origin=winner"], ["origin=package"]):
        hits = (
            await post_api_result(
                client,
                "search/find",
                query="winner",
                target_uri=parent,
                level=[2],
                search_as_item=True,
                tags=tags,
            )
        )["resources"]
        if tags == ["origin=package"]:
            assert hits == []
        else:
            (hit,) = hits
            assert hit["item_uuid"] == winner["item_uuid"]
            assert hit["item_extra_info"]["candidate_members_count"] == 1
            assert hit["item_extra_info"]["candidate_members_uri"] == [f"{target}/winner.md"]
    for name in (logical_name, listed_name):
        assert await service.fs.mkdir(f"{parent}/source/{name}", ctx, as_item=True) == winner


async def test_replaced_item_discards_deferred_ovpack_embeddings(
    client, service, tmp_path, monkeypatch
):
    from openviking.storage.queuefs.queue_manager import get_queue_manager

    fs = service.viking_fs
    ctx = replace(fs._ctx_or_default(None), role=Role.ROOT)
    source = "viking://resources/source"
    await post_api_result(client, "fs/mkdir", uri=source, as_item=True)
    for name in ("shared.md", "incoming.md"):
        await post_api_result(
            client,
            "content/write",
            uri=f"{source}/{name}",
            content="incoming",
            tags=["origin=package"],
            wait=True,
            processing_mode="vectors_only",
        )
    await service.resources.wait_processed()
    archive = await service.pack.export_ovpack(source, str(tmp_path / "source.ovpack"), ctx)
    await fs.rm(source, recursive=True, ctx=ctx)
    messages = []

    async def defer(message):
        messages.append(message.to_json())
        return True

    from openviking.storage.ovpack import operations

    monkeypatch.setattr(operations, "queued_embedding_writer", lambda: defer)
    target = await service.pack.import_ovpack(
        archive, "viking://resources/imports", ctx, vector_mode="recompute"
    )
    assert len(messages) >= 2
    manager = get_queue_manager()
    queue = manager.get_queue(manager.EMBEDDING)

    async def replay_stale(deliveries):
        for message in deliveries:
            result = await queue.process_dequeued({"data": message})
            assert result.outcome == "success", result.error
            assert result.value == {"vector_written": False}

    await fs.rm(target, recursive=True, ctx=ctx)
    await replay_stale(messages)
    assert not await fs.exists(target, ctx)

    winner = await service.fs.mkdir(target, ctx, as_item=True)
    await post_api_result(
        client,
        "content/write",
        uri=f"{target}/shared.md",
        content="winner",
        tags=["origin=winner"],
        wait=True,
        processing_mode="vectors_only",
    )
    await replay_stale(messages)
    await service.resources.wait_processed()
    fs._get_vector_store()._shared_adapter.close()
    assert not await fs.exists(f"{target}/incoming.md", ctx)
    for tag in (None, "origin=winner", "origin=package"):
        hits = (
            await post_api_result(
                client,
                "search/find",
                query="winner",
                target_uri=target,
                level=[2],
                search_as_item=True,
                tags=[tag] if tag else [],
            )
        )["resources"]
        if tag == "origin=package":
            assert hits == []
        else:
            (hit,) = hits
            assert hit["item_uuid"] == winner["item_uuid"]
            assert hit["item_extra_info"]["candidate_members_count"] == 1
            assert hit["item_extra_info"]["candidate_members_uri"] == [f"{target}/shared.md"]


@pytest.mark.parametrize("bundle", [False, True], ids=["single", "bundle"])
async def test_ovpack_account_restore_checks_item_conflicts_before_writing(
    client, service, tmp_path, bundle
):
    fs = service.viking_fs
    ctx = replace(fs._ctx_or_default(None), role=Role.ROOT)
    root = "viking://resources/restore-conflict"
    marker, conflict = f"{root}/a.md", f"{root}/z.md"
    new_directory = f"{root}/incoming"
    await fs.mkdir(new_directory, ctx=ctx)
    await fs.write_file_bytes(marker, b"old content", ctx=ctx)
    await fs.write_file_bytes(conflict, b"backup file", ctx=ctx)
    archive = str(tmp_path / ("bundle" if bundle else "backup.ovpack"))
    if bundle:
        await service.pack.backup_ovpack_bundle(ctx=ctx, output_dir=archive, max_part_size=1)
        restore = service.pack.restore_ovpack_bundle
    else:
        await service.pack.backup_ovpack(archive, ctx=ctx)
        restore = service.pack.restore_ovpack

    await fs.rm(new_directory, recursive=True, ctx=ctx)
    await fs.rm(conflict, ctx=ctx)
    await fs.mkdir(conflict, ctx=ctx)
    item_uri = f"{conflict}/item"
    item = await post_api_result(client, "fs/mkdir", uri=item_uri, as_item=True)
    await fs.write_file_bytes(marker, b"latest content", ctx=ctx)
    with pytest.raises(ConflictError, match="subtree containing Item declarations"):
        await restore(archive, ctx=ctx, on_conflict="overwrite")
    assert await fs.read_file_bytes(marker, ctx=ctx) == b"latest content"
    assert not await fs.exists(new_directory, ctx=ctx)
    assert await post_api_result(client, "fs/mkdir", uri=item_uri, as_item=True) == item
