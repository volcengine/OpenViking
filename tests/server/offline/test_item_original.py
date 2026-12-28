# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json
import zipfile
from dataclasses import replace
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from openviking.core.item_search import item_bucket_uri
from openviking.parse.parser_router import ParserRouter
from openviking.parse.understanding_api import UnderstandingAPI
from openviking.server.auth import get_request_context
from openviking.server.identity import RequestContext, Role
from openviking.storage.acl import AclMode
from openviking.storage.collection_schemas import CollectionSchemas
from openviking_cli.exceptions import PermissionDeniedError
from openviking_cli.session.user_id import UserIdentifier
from tests.parse.test_parser_config_wiring import write_text_pdf
from tests.server.test_api_resources import _wait_task_terminal


@pytest.fixture(autouse=True)
def item_schema(monkeypatch):
    make_schema = CollectionSchemas.context_collection

    def with_item_fields(*args, **kwargs):
        schema = make_schema(*args, **kwargs)
        schema["Fields"].extend(
            {"FieldName": name, "FieldType": "list<string>"}
            for name in ("item_uuids", "item_attrs")
        )
        return schema

    monkeypatch.setattr(CollectionSchemas, "context_collection", staticmethod(with_item_fields))


async def upload(client, filename, data):
    response = await client.post("/api/v1/resources/temp_upload", files={"file": (filename, data)})
    assert response.status_code == 200, response.text
    return {"temp_file_id": response.json()["result"]["temp_file_id"]}


@pytest.mark.parametrize("mode", ["local", "shared", "http", "shared_understanding"])
async def test_uploaded_item_original_round_trip(
    client, service, app, upload_temp_dir, monkeypatch, tmp_path, public_resource_dns, mode
):
    # Use the real queues and local index for writes and exact root reads. Only
    # platform capability detection and native Item aggregation are substituted.
    storage = service.viking_fs._get_vector_store()
    monkeypatch.setattr(storage, "_get_item_backend", storage._get_backend_for_context)
    sample = tmp_path / "mathbook.pdf"
    write_text_pdf(sample, ["Mathematics", "An introduction to algebra."])
    data = sample.read_bytes()
    gets = []
    if mode == "http":

        def download(request):
            gets.append(request.method)
            return httpx.Response(
                200,
                content=data,
                headers={
                    "Content-Disposition": 'attachment; filename="mathbook.pdf"',
                    "Content-Type": "application/pdf",
                },
            )

        monkeypatch.setattr(
            "openviking.parse.accessors.http_accessor.create_parser_httpx_client",
            lambda *a, **kw: httpx.AsyncClient(transport=httpx.MockTransport(download)),
        )
        source = {"path": "https://example.com/download-123.pdf", "watch_interval": 1440}
    else:
        app.state.config.temp_upload.default_mode = (
            "shared" if mode == "shared_understanding" else mode
        )
        source = await upload(client, sample.name, data)
    if mode == "shared_understanding":
        artifact = tmp_path / "parsed.zip"
        with zipfile.ZipFile(artifact, "w") as archive:
            archive.writestr("mathbook/chapters/algebra.md", "# Algebra\n\nIntroduction.")

        async def upload_file(path, **kwargs):
            assert Path(path).read_bytes() == data
            return "file-prepared"

        async def parse(source, **kwargs):
            assert kwargs["understanding_file_id"] == "file-prepared"
            assert not Path(source).is_file()
            return await UnderstandingAPI.import_artifact(
                artifact,
                source_name=sample.name,
                parse_output_store=kwargs.get("parse_output_store"),
            )

        api = Mock(
            upload_file=AsyncMock(side_effect=upload_file), parse=AsyncMock(side_effect=parse)
        )
        monkeypatch.setattr(ParserRouter, "should_use_understanding_api", lambda *a, **kw: True)
        monkeypatch.setattr(ParserRouter, "_get_understanding_api", lambda *a, **kw: api)
    root = (
        "viking://resources/algebra"
        if mode != "shared"
        else "viking://user/default/peers/library/resources/algebra"
    )
    imported = await client.post(
        "/api/v1/resources",
        json={
            **source,
            "source_name": "alternate.pdf",
            "to": root,
            "create_parent": True,
            "as_item": True,
            "wait": True,
        },
    )
    assert imported.status_code == 200, imported.text
    assert imported.json()["result"]["root_uri"] == root
    if mode == "http":
        assert gets == ["GET"]
    if mode == "shared_understanding":
        api.upload_file.assert_awaited_once()
        api.parse.assert_awaited_once()
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.USER)
    row = (await storage.get_item_roots(ctx, [root]))[root]
    uri = "viking://buckets/" + root.removeprefix("viking://") + "/mathbook.pdf"
    assert json.loads(row["description"])["item_extra_info"] == {"bucket_uri": uri}
    item_id = row["item_uuids"][0]
    assert item_bucket_uri(row, item_id) == uri
    assert await service.fs.read_file_bytes(uri, ctx) == data
    if mode == "http":
        watch = await service.watch_manager.get_task_by_uri(
            root, ctx.account_id, ctx.user.user_id, "root"
        )
        assert watch.processor_kwargs["as_item"] is True
        # Different bytes, identical extracted pages. The refresh must still replace the PDF.
        data += b"\n% refreshed\n"
        receipt = await service.watch_manager.trigger(watch.task_id)
        assert receipt is not None and not receipt.reused
        task = await _wait_task_terminal(client, receipt.task_id)
        assert task["status"] == "completed", task
        assert gets == ["GET", "GET"]
        assert await service.fs.read_file_bytes(uri, ctx) == data
        assert item_bucket_uri((await storage.get_item_roots(ctx, [root]))[root], item_id) == uri
    if mode == "shared":
        peer = replace(ctx, actor_peer_id="library")
        other_peer = replace(ctx, actor_peer_id="other")
        assert await service.fs.read_file_bytes(uri, peer) == data
        peers_uri = "viking://buckets/user/default/peers"
        assert "library" in {e["name"] for e in await service.viking_fs.ls(peers_uri, ctx=peer)}
        assert "library" not in {
            e["name"] for e in await service.viking_fs.ls(peers_uri, ctx=other_peer)
        }
        with pytest.raises(PermissionDeniedError):
            await service.fs.read_file_bytes(uri, other_peer)
        with pytest.raises(PermissionDeniedError):
            await service.fs.read_file_bytes(
                uri, RequestContext(user=UserIdentifier(ctx.account_id, "other"), role=Role.USER)
            )
    monkeypatch.setattr(
        storage,
        "search_items_in_tenant",
        AsyncMock(
            return_value=[
                {"item_uri": root, "item_id": item_id, "item_score": 1.0, "item_attrs": {}}
            ]
        ),
    )
    for endpoint in ("find", "search"):
        response = await client.post(
            f"/api/v1/search/{endpoint}", json={"query": "algebra", "search_as_item": True}
        )
        assert response.status_code == 200, response.text
        (hit,) = response.json()["result"]["resources"]
        assert hit["uri"] == root and hit["item_extra_info"] == {"bucket_uri": uri}
    if mode == "local":
        # The parsed pages are identical; a content-tree no-op must not skip the original.
        updated = data + b"\n% second upload\n"
        response = await client.post(
            "/api/v1/resources",
            json={
                **await upload(client, sample.name, updated),
                "to": root,
                "source_name": "alternate.pdf",
                "as_item": True,
                "wait": True,
            },
        )
        assert response.status_code == 200, response.text
        row = (await storage.get_item_roots(ctx, [root]))[root]
        assert item_bucket_uri(row, item_id) == uri
        assert await service.fs.read_file_bytes(uri, ctx) == updated

        fs = service.viking_fs
        monkeypatch.setattr(fs.acl_manager, "is_enabled", AsyncMock(return_value=True))
        await fs.set_acl(root, [], replace(ctx, role=Role.ROOT), acl_mode=AclMode.RESTRICTED)
        with pytest.raises(PermissionDeniedError):
            await service.fs.read_file_bytes(uri, ctx)


@pytest.fixture
def original_store(service, monkeypatch):
    storage = service.viking_fs._get_vector_store()
    monkeypatch.setattr(storage, "_get_item_backend", storage._get_backend_for_context)
    return storage


async def import_chapter(client, root, text, **kwargs):
    return await client.post(
        "/api/v1/resources",
        json={
            **await upload(client, "book.md", text),
            "to": root,
            "create_parent": True,
            "as_item": True,
            "wait": True,
            **kwargs,
        },
    )


async def test_existing_original_cannot_be_republished_with_acl(
    client, service, original_store, upload_temp_dir, monkeypatch
):
    fs = service.viking_fs
    monkeypatch.setattr(fs.acl_manager, "is_enabled", AsyncMock(return_value=True))
    root = "viking://resources/manual"
    original = "viking://buckets/resources/manual/book.md"
    user = RequestContext(user=UserIdentifier.the_default_user(), role=Role.USER)
    admin = replace(user, role=Role.ROOT)
    before = b"# First edition\n\nFirst chapter."
    response = await import_chapter(
        client, root, before, acl={"acl_mode": "restricted", "entries": []}
    )
    assert response.status_code == 200, response.text
    assert await fs.read_file_bytes(original, admin) == before
    with pytest.raises(PermissionDeniedError):
        await fs.read_file_bytes(original, user)
    chapter = next(e["uri"] for e in await fs.tree(root, ctx=admin) if not e["isDir"])
    chapter_before = await fs.read_file_bytes(chapter, admin)
    acl_before = await fs.get_acl(root, admin)

    response = await import_chapter(
        client, root, b"# Next edition\n\nNew chapter.", acl={"acl_mode": "inherit"}
    )
    assert response.status_code >= 400 and "in the same import" in response.text, response.text
    assert await fs.get_acl(root, admin) == acl_before
    assert await fs.read_file_bytes(chapter, admin) == chapter_before
    assert await fs.read_file_bytes(original, admin) == before
    with pytest.raises(PermissionDeniedError):
        await fs.read_file_bytes(original, user)


async def test_item_original_download_follows_current_root_acl_not_chapter_acl(
    client, app, service, original_store, upload_temp_dir, monkeypatch
):
    fs = service.viking_fs
    user = RequestContext(user=UserIdentifier.the_default_user(), role=Role.USER)
    admin = replace(user, role=Role.ROOT)
    monkeypatch.setattr(fs.acl_manager, "is_enabled", AsyncMock(return_value=True))
    roots = ["viking://resources/manual", "viking://resources/manual-other"]
    for root in roots:
        response = await import_chapter(client, root, b"# Manual\n\nChapter one.")
        assert response.status_code == 200, response.text
    rows = await original_store.get_item_roots(user, roots)
    groups = [
        {"item_uri": r, "item_id": rows[r]["item_uuids"][0], "item_attrs": {}, "item_score": 1.0}
        for r in roots
    ]
    originals = [item_bucket_uri(rows[g["item_uri"]], g["item_id"]) for g in groups]
    monkeypatch.setattr(original_store, "search_items_in_tenant", AsyncMock(return_value=groups))
    chapter = next(e["uri"] for e in await fs.tree(roots[0], ctx=admin) if not e["isDir"])
    await fs.set_acl(chapter, [], admin, acl_mode=AclMode.RESTRICTED)
    # Conversely, a readable member can match even when its Item's original is private.
    public_chapter = next(e["uri"] for e in await fs.tree(roots[1], ctx=admin) if not e["isDir"])
    await fs.set_acl(roots[1], [], admin, acl_mode=AclMode.RESTRICTED)
    await fs.set_acl(
        public_chapter,
        [{"principal": "user:*", "level": "read"}],
        admin,
        acl_mode=AclMode.RESTRICTED,
    )
    assert await fs.read_file_bytes(public_chapter, user)
    lookup = AsyncMock(wraps=original_store.get_item_roots)
    monkeypatch.setattr(original_store, "get_item_roots", lookup)
    monkeypatch.setitem(app.dependency_overrides, get_request_context, lambda: user)
    for endpoint in ("find", "search"):
        response = await client.post(
            f"/api/v1/search/{endpoint}", json={"query": "manual", "search_as_item": True}
        )
        assert response.status_code == 200, response.text
        hits = response.json()["result"]["resources"]
        assert [hit["item_extra_info"]["bucket_uri"] for hit in hits] == originals
        lookup.assert_awaited_once_with(user, roots)
        lookup.reset_mock()
    with pytest.raises(PermissionDeniedError):
        await fs.read_file_bytes(chapter, user)
    scan = Mock(side_effect=AssertionError("Original downloads must not scan chapters"))
    monkeypatch.setattr(fs.acl_manager, "iter_denied_uris", scan)
    assert await fs.read_file_bytes(originals[0], user) == b"# Manual\n\nChapter one."
    lookup.assert_awaited_once_with(user, [roots[0]])
    # A URI already returned by search is not a grant if the root ACL changes.
    await fs.set_acl(roots[0], [], admin, acl_mode=AclMode.RESTRICTED)
    with pytest.raises(PermissionDeniedError):
        await fs.read_file_bytes(originals[0], user)
    with pytest.raises(PermissionDeniedError):
        await fs.read_file_bytes(originals[1], user)
    scan.assert_not_called()


@pytest.mark.parametrize(
    ("scope", "delete_parent"),
    [("resources", False), ("user/default/peers/library/resources", True)],
)
async def test_delete_only_registered_originals_and_retry(
    client, service, original_store, upload_temp_dir, monkeypatch, scope, delete_parent
):
    fs = service.viking_fs
    user = RequestContext(user=UserIdentifier.the_default_user(), role=Role.USER)
    admin = replace(user, role=Role.ROOT)
    parent = f"viking://{scope}/books"
    roots = [parent + "/algebra", parent + "/geometry"]
    originals = []
    for root in roots:
        response = await import_chapter(client, root, b"# Book\n\nMathematics.")
        assert response.status_code == 200, response.text
        row = (await original_store.get_item_roots(user, [root]))[root]
        originals.append(item_bucket_uri(row, row["item_uuids"][0]))
    unrelated = originals[0].rsplit("/", 1)[0] + "/other.txt"
    await fs.write_file_bytes(unrelated, b"not an Item original", ctx=admin)
    target = parent if delete_parent else roots[0]
    removed = []
    remove_file = fs.remove_files

    async def fail_during_cleanup(uri, *, ctx):
        if not delete_parent or removed:
            raise OSError("storage unavailable")
        await remove_file(uri, ctx=ctx)
        removed.append(uri)

    with monkeypatch.context() as m:
        m.setattr(fs, "remove_files", fail_during_cleanup)
        with pytest.raises(OSError, match="storage unavailable"):
            await fs.rm(target, recursive=True, ctx=user)
    assert set(await original_store.get_item_roots(user, roots)) == set(roots)
    if delete_parent:
        assert len(removed) == 1 and not await fs.exists(removed[0], ctx=admin, bypass_cache=True)
    else:
        assert await fs.read_file_bytes(originals[0], user) == b"# Book\n\nMathematics."
        # Even if the semantic files have disappeared, the indexed registration
        # must be cleaned up under the filesystem service's existing lease.
        await fs.remove_files(target, recursive=True, ctx=admin)
    await service.fs._rm(target, recursive=True, ctx=user)
    assert not await fs.exists(originals[0], ctx=admin, bypass_cache=True)
    assert await fs.exists(originals[1], ctx=admin, bypass_cache=True) is not delete_parent
    assert await fs.read_file_bytes(unrelated, admin) == b"not an Item original"
    remaining = await original_store.get_item_roots(user, roots)
    assert set(remaining) == (set() if delete_parent else {roots[1]})
    await fs.rm(target, recursive=True, ctx=user)


@pytest.mark.parametrize("move_parent", [False, True], ids=["rename", "move-parent-to-peer"])
async def test_mv_transfers_item_originals(
    client, app, service, original_store, upload_temp_dir, monkeypatch, move_parent
):
    fs = service.viking_fs
    user = RequestContext(user=UserIdentifier.the_default_user(), role=Role.USER)
    admin = replace(user, role=Role.ROOT)
    old = "viking://resources/reading"
    new = (
        "viking://user/default/peers/library/resources/shelf"
        if move_parent
        else "viking://resources/renamed"
    )
    suffixes = ["/algebra", "/geometry"] if move_parent else [""]
    await fs.mkdir(new.rsplit("/", 1)[0], exist_ok=True, ctx=admin)
    ids = {}
    for suffix in suffixes:
        root = old + suffix
        response = await import_chapter(client, root, b"# Mathematics\n" + suffix.encode())
        assert response.status_code == 200, response.text
        ids[suffix] = (await original_store.get_item_roots(user, [root]))[root]["item_uuids"][0]
    old_bucket = old.replace("viking://", "viking://buckets/")
    new_bucket = new.replace("viking://", "viking://buckets/")
    unrelated = old_bucket + suffixes[0] + "/extra.pdf"
    await fs.write_file_bytes(unrelated, b"separate file", ctx=admin)
    monkeypatch.setitem(app.dependency_overrides, get_request_context, lambda: user)
    if move_parent:
        # Managing the parent does not grant access to a nested Item's original.
        monkeypatch.setattr(fs.acl_manager, "is_enabled", AsyncMock(return_value=True))
        nested_item = old + suffixes[0]
        await fs.set_acl(nested_item, [], admin, acl_mode=AclMode.RESTRICTED)
        denied = await client.post("/api/v1/fs/mv", json={"from_uri": old, "to_uri": new})
        assert denied.status_code == 403, denied.text
        assert not await fs.exists(new, ctx=admin, bypass_cache=True)
        await fs.set_acl(nested_item, [], admin, acl_mode=AclMode.INHERIT)
    moved = await client.post("/api/v1/fs/mv", json={"from_uri": old, "to_uri": new})
    assert moved.status_code == 200, moved.text
    assert not await original_store.get_item_roots(user, [old + s for s in suffixes])
    assert await fs.read_file_bytes(unrelated, admin) == b"separate file"
    assert not await fs.exists(
        new_bucket + suffixes[0] + "/extra.pdf", ctx=admin, bypass_cache=True
    )
    groups = []
    for suffix in suffixes:
        root = new + suffix
        original = new_bucket + suffix + "/book.md"
        row = (await original_store.get_item_roots(user, [root]))[root]
        assert row["item_uuids"][0] == ids[suffix] and item_bucket_uri(row, ids[suffix]) == original
        assert await fs.read_file_bytes(original, user) == b"# Mathematics\n" + suffix.encode()
        assert not await fs.exists(old_bucket + suffix + "/book.md", ctx=admin, bypass_cache=True)
        groups.append(
            {"item_uri": root, "item_id": ids[suffix], "item_score": 1.0, "item_attrs": {}}
        )
    monkeypatch.setattr(original_store, "search_items_in_tenant", AsyncMock(return_value=groups))
    for endpoint in ("find", "search"):
        response = await client.post(
            f"/api/v1/search/{endpoint}", json={"query": "math", "search_as_item": True}
        )
        assert response.status_code == 200, response.text
        assert [
            h["item_extra_info"]["bucket_uri"] for h in response.json()["result"]["resources"]
        ] == [new_bucket + s + "/book.md" for s in suffixes]
    await fs.rm(new, recursive=True, ctx=user)
    for suffix in suffixes:
        assert not await fs.exists(new_bucket + suffix + "/book.md", ctx=admin, bypass_cache=True)


async def test_mv_original_conflict_and_vector_failure_leave_source_intact(
    client, service, original_store, upload_temp_dir, monkeypatch
):
    fs = service.viking_fs
    admin = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    old, new = "viking://resources/manual", "viking://resources/moved"
    old_file, new_file = [
        r.replace("viking://", "viking://buckets/") + "/book.md" for r in (old, new)
    ]
    data = b"# Original\n\nFirst edition."
    response = await import_chapter(client, old, data)
    assert response.status_code == 200, response.text
    initial = (await original_store.get_item_roots(admin, [old]))[old]
    await fs.write_file_bytes(new_file, b"not part of this move", ctx=admin)
    response = await client.post("/api/v1/fs/mv", json={"from_uri": old, "to_uri": new})
    assert response.status_code == 409, response.text
    assert "ov rm" not in response.json()["error"]["message"]
    assert await fs.read_file_bytes(new_file, admin) == b"not part of this move"
    assert not await fs.exists(new, ctx=admin, bypass_cache=True)
    await fs.remove_files(new_file, ctx=admin)
    with monkeypatch.context() as m:
        m.setattr(
            fs, "_update_vector_store_uris", AsyncMock(side_effect=RuntimeError("vector failure"))
        )
        with pytest.raises(RuntimeError, match="vector failure"):
            await fs.mv(old, new, ctx=admin)
    assert await fs.read_file_bytes(old_file, admin) == data
    assert not await fs.exists(new_file, ctx=admin, bypass_cache=True)
    assert not await fs.exists(new, ctx=admin, bypass_cache=True)
    assert (await original_store.get_item_roots(admin, [old, new])) == {old: initial}
    # A different source filename still cannot displace a registered destination Item.
    response = await client.post(
        "/api/v1/resources",
        json={
            **await upload(client, "other.md", b"# Another book"),
            "to": new,
            "as_item": True,
            "wait": True,
        },
    )
    assert response.status_code == 200, response.text
    response = await client.post("/api/v1/fs/mv", json={"from_uri": old, "to_uri": new})
    assert response.status_code == 409, response.text
    assert (
        await fs.read_file_bytes(new_file.rsplit("/", 1)[0] + "/other.md", admin)
        == b"# Another book"
    )
    raw_target = "viking://buckets/user/default/export/manual"
    await fs.mkdir(raw_target.rsplit("/", 1)[0], ctx=admin, exist_ok=True)
    response = await client.post("/api/v1/fs/mv", json={"from_uri": old, "to_uri": raw_target})
    assert response.status_code == 400, response.text
    assert not await fs.exists(raw_target, ctx=admin, bypass_cache=True)
    assert await fs.read_file_bytes(old_file, admin) == data


async def test_mv_ordinary_directory_over_item_requires_explicit_rm(
    client, service, original_store, upload_temp_dir
):
    fs = service.viking_fs
    user = RequestContext(user=UserIdentifier.the_default_user(), role=Role.USER)
    old, new = "viking://resources/incoming", "viking://resources/library"
    source, target = old + "/book", new + "/book"
    source_data, target_data = b"# Guide\n\nNew edition.", b"# Guide\n\nFirst edition."
    for root, data, as_item in [(source, source_data, False), (target, target_data, True)]:
        response = await import_chapter(client, root, data, as_item=as_item)
        assert response.status_code == 200, response.text
    roots = await original_store.get_item_roots(user, [source, target])
    original = item_bucket_uri(roots[target], roots[target]["item_uuids"][0])
    source_page = next(e["uri"] for e in await fs.tree(source, ctx=user) if not e["isDir"])
    target_page = target + source_page.removeprefix(source)
    before_source = await fs.read_file_bytes(source_page, user)
    before_target = await fs.read_file_bytes(target_page, user)
    assert before_target != before_source

    move = {"from_uri": old, "to_uri": new}
    response = await client.post("/api/v1/fs/mv", json=move)
    assert response.status_code == 409, response.text
    assert f"`ov rm -r {target} --wait`" in response.json()["error"]["message"]
    assert await fs.read_file_bytes(source_page, user) == before_source
    assert await fs.read_file_bytes(target_page, user) == before_target
    assert await original_store.get_item_roots(user, [source, target]) == roots
    assert await fs.read_file_bytes(original, user) == target_data

    response = await client.delete(
        "/api/v1/fs", params={"uri": target, "recursive": True, "wait": True}
    )
    assert response.status_code == 200, response.text
    assert not await fs.exists(original, ctx=user, bypass_cache=True)
    response = await client.post("/api/v1/fs/mv", json=move)
    assert response.status_code == 200, response.text
    assert not await fs.exists(old, ctx=user, bypass_cache=True)
    assert await fs.read_file_bytes(target_page, user) == before_source


async def test_mv_ordinary_directory_merge_does_not_require_item_support(
    client, service, upload_temp_dir, monkeypatch
):
    old, new = "viking://resources/incoming", "viking://resources/library"
    for root in [old, new]:
        response = await import_chapter(client, root, b"# Guide", as_item=False)
        assert response.status_code == 200, response.text
    store = service.viking_fs._get_vector_store()
    lookup = AsyncMock(wraps=store.get_item_roots)
    monkeypatch.setattr(store, "get_item_roots", lookup)
    response = await client.post("/api/v1/fs/mv", json={"from_uri": old, "to_uri": new})
    assert response.status_code == 200, response.text
    lookup.assert_not_awaited()


@pytest.mark.parametrize("parse_mode", ["default", "no_split"])
async def test_ordinary_upload_does_not_write_bucket(client, service, upload_temp_dir, parse_mode):
    response = await client.post(
        "/api/v1/resources",
        json={
            **await upload(client, "guide.md", b"# Guide\n\nGetting started."),
            "args": {"parse_mode": parse_mode},
            "wait": True,
        },
    )
    assert response.status_code == 200, response.text
    root = response.json()["result"]["root_uri"]
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    assert (await service.viking_fs.stat_raw(root, ctx=ctx))["isDir"] == (parse_mode == "default")
    bucket = "viking://buckets/" + root.removeprefix("viking://")
    assert not await service.viking_fs.exists(bucket, ctx=ctx, bypass_cache=True)


async def test_file_root_is_not_published_as_an_item(client, service, upload_temp_dir, monkeypatch):
    storage = service.viking_fs._get_vector_store()
    monkeypatch.setattr(storage, "_get_item_backend", storage._get_backend_for_context)
    response = await client.post(
        "/api/v1/resources",
        json={
            **await upload(client, "flat.md", b"# Single page"),
            "as_item": True,
            "args": {"parse_mode": "no_split"},
            "wait": True,
        },
    )
    assert response.status_code >= 400 and "require a directory root" in response.text, (
        response.text
    )
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    assert not await service.viking_fs.exists(
        "viking://buckets/resources/flat.md", ctx=ctx, bypass_cache=True
    )
