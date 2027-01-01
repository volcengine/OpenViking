# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from openviking_sdk.arranger import (
    AsyncContextArranger,
    ContextArranger,
    ContextChangeAction,
    ContextFile,
    ContextResourceKind,
)
from openviking_sdk.errors import FailedPreconditionError, NotFoundError

ROOT = "viking://resources/docs"
URI = f"{ROOT}/guide.txt"


@pytest.fixture(params=[ContextArranger, AsyncContextArranger])
def arranger_type(request):
    return request.param


@pytest.fixture
def client():
    return SimpleNamespace(
        tree=AsyncMock(return_value=[]),
        stat=AsyncMock(side_effect=NotFoundError("missing")),
        read_raw=AsyncMock(),
        write=AsyncMock(),
        rm=AsyncMock(),
        batch_mount_mcp_tools=AsyncMock(),
        batch_unmount_mcp_tools=AsyncMock(),
    )


def apply(arranger, **kwargs):
    result = arranger.apply(**kwargs)
    return asyncio.run(result) if isinstance(arranger, AsyncContextArranger) else result


@pytest.mark.parametrize(
    "path,content",
    [("guide.txt", "plain text\n"), ("guide.md", "# 指南\n"), ("empty.json", "")],
)
def test_file_declares_text_and_supports_chaining(arranger_type, client, path, content):
    arranger = arranger_type(client, "docs", ROOT)
    assert arranger.file(path, content, tags=[" env=prod ", "team=search"]) is arranger
    assert arranger.resources == (
        ContextFile(f"{ROOT}/{path}", content, ("env=prod", "team=search")),
    )
    assert arranger.resources[0].kind == ContextResourceKind.FILE
    client.write.assert_not_awaited()


@pytest.mark.parametrize(
    "path,content,tags,message",
    [
        ("", "text", [], "must not be empty"),
        ("../guide.txt", "text", [], "Invalid context resource path"),
        (ROOT, "text", [], "must be below"),
        ("viking://resources/docs-other/guide.txt", "text", [], "must be below"),
        ("guide.txt", b"text", [], "must be a string"),
        ("guide.txt", None, [], "must be a string"),
        ("guide.txt", "text", ["env"], "key=value"),
        ("guide.txt", "text", ["ov-cac-owner=other"], "reserved"),
    ],
)
def test_file_rejects_invalid_declarations(arranger_type, client, path, content, tags, message):
    arranger = arranger_type(client, "docs", ROOT)
    with pytest.raises(ValueError, match=message):
        arranger.file(path, content, tags=tags)
    assert arranger.resources == ()
    client.write.assert_not_awaited()


def test_file_rejects_duplicate_normalized_uri(arranger_type, client):
    arranger = arranger_type(client, "docs", ROOT).file("guide.txt", "first")
    with pytest.raises(ValueError, match="declared more than once"):
        arranger.file(URI, "second")
    assert arranger.resources == (ContextFile(URI, "first"),)


def test_file_apply_creates_updates_and_detects_content_drift(arranger_type, client):
    arranger = arranger_type(client, "docs", ROOT).file("guide.txt", "first", tags=["env=prod"])
    result = apply(arranger, wait=True)
    assert [change.action for change in result.applied] == [ContextChangeAction.CREATE]
    assert result.applied[0].kind == ContextResourceKind.FILE
    assert result.applied[0].uri == URI
    tags = client.write.await_args.kwargs["options"]["tags"]
    tag_map = dict(tag.split("=", 1) for tag in tags)
    assert tag_map["ov-cac-owner"] == "docs"
    assert tag_map["ov-cac-kind"] == "file"
    assert tag_map["env"] == "prod"
    assert tag_map["ov-cac-spec"]
    client.write.assert_awaited_once_with(
        URI,
        "first",
        mode="replace",
        wait=True,
        options={"tags": tags, "tag_mode": "replace"},
    )
    client.tree.return_value = [{"uri": URI, "isDir": False, "tags": tags}]
    client.read_raw.return_value = "first"
    client.write.reset_mock()

    unchanged = apply(arranger)
    assert unchanged.applied == ()
    assert unchanged.plan.changes[0].action == ContextChangeAction.UNCHANGED
    client.read_raw.assert_awaited_once_with(URI)
    client.write.assert_not_awaited()

    # An external edit must be repaired even when the managed tags are unchanged.
    client.read_raw.return_value = "external edit"
    repaired = apply(arranger)
    assert repaired.applied[0].action == ContextChangeAction.UPDATE
    assert client.write.await_args.args == (URI, "first")
    client.write.reset_mock()

    updated = arranger_type(client, "docs", ROOT).file("guide.txt", "second", tags=["env=prod"])
    result = apply(updated)
    assert result.applied[0].action == ContextChangeAction.UPDATE
    assert client.write.await_args.args == (URI, "second")
    new_tags = client.write.await_args.kwargs["options"]["tags"]
    assert new_tags != tags
    assert client.write.await_args.kwargs["options"]["tag_mode"] == "replace"
    client.batch_mount_mcp_tools.assert_not_awaited()
    client.batch_unmount_mcp_tools.assert_not_awaited()


def test_file_dry_run_does_not_write(arranger_type, client):
    arranger = arranger_type(client, "docs", ROOT).file("guide.txt", "text")
    result = apply(arranger, dry_run=True)
    assert result.dry_run is True
    assert result.plan.changes[0].action == ContextChangeAction.CREATE
    assert result.applied == ()
    client.write.assert_not_awaited()
    client.rm.assert_not_awaited()


@pytest.mark.parametrize("existing_kind", [None, "live_context"])
def test_file_apply_rejects_unmanaged_or_live_context_collision(
    arranger_type, client, existing_kind
):
    client.stat.side_effect = None
    if existing_kind:
        client.tree.return_value = [
            {"uri": URI, "tags": ["ov-cac-owner=docs", f"ov-cac-kind={existing_kind}"]}
        ]
    arranger = arranger_type(client, "docs", ROOT).file("guide.txt", "text")
    with pytest.raises(FailedPreconditionError, match="conflicts"):
        apply(arranger)
    client.write.assert_not_awaited()
    client.rm.assert_not_awaited()


@pytest.mark.parametrize("prune,dry_run", [(False, False), (True, False), (True, True)])
def test_file_prune_uses_file_removal(arranger_type, client, prune, dry_run):
    client.tree.return_value = [{"uri": URI, "tags": ["ov-cac-owner=docs", "ov-cac-kind=file"]}]
    arranger = arranger_type(client, "docs", ROOT)
    result = apply(arranger, prune=prune, dry_run=dry_run, wait=True)
    assert result.plan.changes[0].action == ContextChangeAction.DELETE
    assert result.plan.changes[0].kind == ContextResourceKind.FILE
    if prune and not dry_run:
        assert result.applied == result.plan.changes
        client.rm.assert_awaited_once_with(URI, wait=True)
    else:
        assert result.applied == ()
        client.rm.assert_not_awaited()
    client.write.assert_not_awaited()
    client.batch_unmount_mcp_tools.assert_not_awaited()
