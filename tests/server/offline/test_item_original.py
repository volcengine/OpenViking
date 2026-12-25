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
from openviking.server.identity import RequestContext, Role
from openviking.storage.acl import AclMode
from openviking.storage.collection_schemas import CollectionSchemas
from openviking_cli.exceptions import PermissionDeniedError
from openviking_cli.session.user_id import UserIdentifier
from tests.parse.test_parser_config_wiring import write_text_pdf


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
        source = {"path": "https://example.com/download-123.pdf"}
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
    if mode == "shared":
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
