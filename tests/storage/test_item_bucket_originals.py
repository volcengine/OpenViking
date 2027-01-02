# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.core.buckets import bucket_file_uri, bucket_root_uri, parse_bucket_uri
from openviking.core.index_metadata import deserialize_index_metadata
from openviking.core.item_search import (
    bucket_uris_description,
    bucket_uris_from_root,
    declare_item,
    item_bucket_file_uri,
    item_bucket_root,
    item_extra_info_from_root,
    original_bucket_uri,
    original_bucket_uri_from_root,
)
from openviking.core.namespace import is_accessible, is_item_bucket_namespace_uri
from openviking.parse.accessors.base import LocalResource, SourceType
from openviking.server.identity import RequestContext, Role
from openviking.storage.index_action import IndexAction
from openviking.storage.queuefs.add_resource_msg import AddResourceMsg
from openviking.storage.queuefs.add_resource_processor import AddResourceProcessor
from openviking.storage.vector_ids import vector_record_id
from openviking.storage.vector_migration import rewrite_vector_record
from openviking.storage.viking_fs import VikingFS
from openviking.utils.embedding_utils import _apply_file_info, _apply_index_description
from openviking.utils.resource_processor import ResourceProcessor
from openviking_cli.exceptions import ConflictError, InvalidArgumentError
from openviking_cli.session.user_id import UserIdentifier


def _ctx(account_id: str = "acct", user_id: str = "alice") -> RequestContext:
    return RequestContext(user=UserIdentifier(account_id, user_id), role=Role.USER)


def test_item_bucket_path_helpers_cover_shared_and_private_scopes():
    assert item_bucket_root("viking://resources/books/mathbook", "uuid-1") == (
        "viking://buckets/items/uuid-1"
    )
    assert item_bucket_root("viking://user/alice/resources/notes", "uuid-1") == (
        "viking://buckets/user/alice/items/uuid-1"
    )
    assert item_bucket_root("viking://user/alice/peers/bob/resources/notes", "uuid-1") == (
        "viking://buckets/user/alice/items/uuid-1"
    )
    assert item_bucket_root("viking://resources", "uuid-1") is None
    assert item_bucket_root("viking://user/alice/memories/notes", "uuid-1") is None
    assert item_bucket_root("viking://user/alice/skills/notes", "uuid-1") is None
    assert item_bucket_root("viking://user/alice/peers/bob/resources", "uuid-1") is None
    assert item_bucket_root("viking://user/alice/peers/bob/memories/notes", "uuid-1") is None

    assert (
        original_bucket_uri("viking://resources/books/mathbook", "uuid-1", "mathbook.pdf")
        == "viking://buckets/items/uuid-1/mathbook.pdf"
    )
    assert (
        item_bucket_file_uri("viking://resources/books/mathbook", "uuid-1", "version/mathbook.pdf")
        == "viking://buckets/items/uuid-1/version/mathbook.pdf"
    )
    with pytest.raises(ValueError):
        original_bucket_uri("viking://resources/books/mathbook", "uuid-1", "dir/mathbook.pdf")
    with pytest.raises(ValueError):
        item_bucket_file_uri("viking://resources/books/mathbook", "uuid-1", "C:notes.pdf")

    shared = parse_bucket_uri("viking://buckets/items/uuid-1/mathbook.pdf")
    assert shared is not None
    assert (shared.kind, shared.scope, shared.bucket_id, shared.relative_path) == (
        "items",
        "shared",
        "uuid-1",
        "mathbook.pdf",
    )
    private = parse_bucket_uri("viking://buckets/user/alice/items/uuid-1/a/b.pdf")
    assert private is not None
    assert (
        private.kind,
        private.scope,
        private.owner_user_id,
        private.bucket_id,
        private.relative_path,
    ) == ("items", "private", "alice", "uuid-1", "a/b.pdf")
    assert parse_bucket_uri("viking://buckets/items") is None
    assert parse_bucket_uri("viking://resources/books/mathbook") is None
    assert parse_bucket_uri("viking://buckets/items/uuid-1/file?x") is None


def test_generic_bucket_uri_parsing_covers_non_item_buckets():
    temp = parse_bucket_uri("viking://buckets/temp/alice/2026/12/21/up-1/content")
    assert temp is not None
    assert (
        temp.kind,
        temp.scope,
        temp.owner_user_id,
        temp.bucket_id,
        temp.bucket_root,
        temp.relative_path,
    ) == (
        "temp",
        "private",
        "alice",
        None,
        "viking://buckets/temp/alice",
        "2026/12/21/up-1/content",
    )

    memory = parse_bucket_uri("viking://buckets/user/alice/memory/2026/12/21/a.png")
    assert memory is not None
    assert (
        memory.kind,
        memory.scope,
        memory.owner_user_id,
        memory.bucket_id,
        memory.bucket_root,
    ) == ("memory", "private", "alice", None, "viking://buckets/user/alice/memory")

    assert bucket_root_uri("temp", owner_user_id="alice") == "viking://buckets/temp/alice"
    assert bucket_root_uri("items", owner_user_id="alice", bucket_id="uuid-1") == (
        "viking://buckets/user/alice/items/uuid-1"
    )
    assert bucket_file_uri("viking://buckets/user/alice/items/uuid-1", "a/b.pdf") == (
        "viking://buckets/user/alice/items/uuid-1/a/b.pdf"
    )


def test_bucket_manifest_filters_invalid_entries_and_projects_extra_info():
    root_uri = "viking://resources/books/mathbook"
    valid = "viking://buckets/items/uuid-1/mathbook.pdf"
    root = {
        "uri": root_uri,
        "item_uuids": ["uuid-1"],
        "description": json.dumps(
            {
                "file_info": {"size": 42},
                "item_extra_info": {
                    "bucket_uris": [
                        valid,
                        valid,
                        "viking://buckets/items/other/mathbook.pdf",
                        "viking://buckets/items/uuid-1/../escape.pdf",
                        "viking://buckets/items/uuid-1/file?x",
                        "viking://resources/books/mathbook/mathbook.pdf",
                        123,
                    ]
                },
            }
        ),
    }

    assert bucket_uris_from_root(root, "uuid-1") == [valid]
    assert (
        bucket_uris_from_root(
            {
                **root,
                "description": json.dumps(
                    {"item_extra_info": {"bucket_uris": ["viking://buckets/items/uuid-1/file?x"]}}
                ),
            },
            "uuid-1",
        )
        == []
    )
    assert item_extra_info_from_root(root, "uuid-1") == {"bucket_uris": [valid]}
    assert original_bucket_uri_from_root(root, "uuid-1") is None
    assert (
        original_bucket_uri_from_root(
            {
                **root,
                "description": bucket_uris_description([valid], original_uri=valid),
            },
            "uuid-1",
        )
        == valid
    )
    assert (
        original_bucket_uri_from_root(
            {
                **root,
                "description": bucket_uris_description(
                    [valid],
                    original_uri="viking://buckets/items/uuid-1/other.pdf",
                ),
            },
            "uuid-1",
        )
        is None
    )
    assert item_extra_info_from_root(root, "uuid-other") is None
    assert (
        bucket_uris_from_root({**root, "description": '{"file_info":{"size":1}}'}, "uuid-1") == []
    )


def test_bucket_manifest_merge_keeps_file_info_and_extra_info():
    class _Msg:
        action = IndexAction.MERGE
        context_data = {"account_id": "acct"}
        payload = SimpleNamespace(field_patch=None)

        @property
        def field_patch(self):
            return self.payload.field_patch

    msg = _Msg()
    _apply_file_info(msg, 123)
    _apply_index_description(
        msg,
        bucket_uris_description(["viking://buckets/items/uuid-1/mathbook.pdf"]),
    )
    assert msg.payload.field_patch is not None
    description = deserialize_index_metadata(msg.payload.field_patch.values["description"])
    assert description["item_extra_info"] == {
        "bucket_uris": ["viking://buckets/items/uuid-1/mathbook.pdf"]
    }
    metadata = deserialize_index_metadata(msg.payload.field_patch.values["metadata"])
    assert metadata["__file_info"]["size"] == 123


@pytest.mark.parametrize(
    ("source_type", "meta", "expected"),
    [
        (SourceType.LOCAL, {"original_filename": "mathbook.pdf"}, "mathbook.pdf"),
        (SourceType.HTTP, {"download_filename": "book.pdf"}, "book.pdf"),
        (SourceType.HTTP, {"original_filename": "fallback.pdf"}, "fallback.pdf"),
        (SourceType.LOCAL, {"original_filename": "archive.zip"}, None),
        (SourceType.GIT, {"original_filename": "repo.zip"}, None),
    ],
)
def test_local_resource_original_file_name(tmp_path, source_type, meta, expected):
    path = tmp_path / "source.bin"
    path.write_bytes(b"data")
    resource = LocalResource(
        path=path,
        source_type=source_type,
        original_source="src",
        meta=meta,
    )
    assert resource.original_file_name == expected


def test_rewrite_vector_record_strips_bucket_manifest_on_copy_and_checks_move_scope():
    root_uri = "viking://resources/books/mathbook"
    bucket_uri = "viking://buckets/items/uuid-1/mathbook.pdf"
    record = {
        "id": "old-id",
        "uri": root_uri,
        "level": 0,
        "item_uuids": ["uuid-1"],
        "item_attrs": ["kind=book"],
        "description": json.dumps(
            {
                "file_info": {"size": 10},
                "item_extra_info": {
                    "bucket_uris": [bucket_uri],
                    "original_uri": bucket_uri,
                },
            }
        ),
    }

    copied = rewrite_vector_record(
        record,
        source_uri=root_uri,
        target_uri="viking://resources/books/copy",
        ctx=_ctx(),
        mode="copy",
        timestamp=123,
    )
    copied_meta = deserialize_index_metadata(copied.get("description"))
    assert copied_meta == {"file_info": {"size": 10}}
    assert "item_uuids" not in copied and "item_attrs" not in copied

    moved = rewrite_vector_record(
        record,
        source_uri=root_uri,
        target_uri="viking://resources/books/renamed",
        ctx=_ctx(),
        mode="move",
        timestamp=123,
    )
    assert deserialize_index_metadata(moved["description"])["item_extra_info"] == {
        "bucket_uris": [bucket_uri],
        "original_uri": bucket_uri,
    }

    with pytest.raises(ValueError):
        rewrite_vector_record(
            record,
            source_uri=root_uri,
            target_uri="viking://user/alice/resources/mathbook",
            ctx=_ctx(),
            mode="move",
            timestamp=123,
        )


@pytest.mark.asyncio
async def test_declare_item_returns_existing_bucket_manifest():
    bucket_uri = "viking://buckets/items/uuid-1/mathbook.pdf"
    storage = SimpleNamespace(
        get_item_roots=AsyncMock(
            return_value={
                "viking://resources/books/mathbook": {
                    "uri": "viking://resources/books/mathbook",
                    "item_uuids": ["uuid-1"],
                    "item_attrs": ["kind=book"],
                    "description": bucket_uris_description([bucket_uri], original_uri=bucket_uri),
                }
            }
        )
    )
    fs = SimpleNamespace(_get_vector_store=lambda: storage, _ensure_access=AsyncMock())

    declaration, pending = await declare_item(
        fs,
        "viking://resources/books/mathbook",
        _ctx(),
        item_attrs={"kind": "book"},
    )

    assert pending is None
    assert declaration["item_uuid"] == "uuid-1"
    assert declaration["bucket_uris"] == [bucket_uri]
    assert declaration["original_uri"] == bucket_uri


@pytest.mark.asyncio
async def test_commit_item_bucket_original_publishes_manifest_and_cleans_stale(tmp_path):
    path = tmp_path / "mathbook.pdf"
    path.write_bytes(b"%PDF-1.7")
    original = LocalResource(
        path=path,
        source_type=SourceType.LOCAL,
        original_source="mathbook.pdf",
        meta={"original_filename": "mathbook.pdf"},
    )
    new_uri = "viking://buckets/items/uuid-1/v2/mathbook.pdf"
    stale_uri = "viking://buckets/items/uuid-1/mathbook.pdf"
    fs = SimpleNamespace(
        _ensure_access=AsyncMock(),
        write_item_bucket_file=AsyncMock(),
        remove_item_bucket_file=AsyncMock(),
    )
    vikingdb = SimpleNamespace(apply_update_fields=AsyncMock(return_value=[]))
    processor = ResourceProcessor(vikingdb=vikingdb)
    ctx = _ctx()

    await processor._commit_item_bucket_original(
        fs=fs,
        root_uri="viking://resources/books/mathbook",
        ctx=ctx,
        original=original,
        bucket_write={
            "uri": new_uri,
            "bucket_uris": [new_uri],
            "stale": [stale_uri],
        },
        is_new_item=False,
    )

    fs._ensure_access.assert_awaited_once()
    fs.write_item_bucket_file.assert_awaited_once_with(
        new_uri,
        b"%PDF-1.7",
        ctx=ctx,
        lease_ref=None,
    )
    vikingdb.apply_update_fields.assert_awaited_once()
    patch = vikingdb.apply_update_fields.await_args.args[0][0][1]
    assert patch.values["description"] == bucket_uris_description([new_uri], original_uri=new_uri)
    fs.remove_item_bucket_file.assert_awaited_once_with(
        stale_uri,
        ctx=ctx,
        lease_ref=None,
    )


@pytest.mark.asyncio
async def test_commit_item_bucket_original_rolls_back_new_file_on_manifest_failure(tmp_path):
    path = tmp_path / "mathbook.pdf"
    path.write_bytes(b"%PDF-1.7")
    original = LocalResource(
        path=path,
        source_type=SourceType.LOCAL,
        original_source="mathbook.pdf",
        meta={"original_filename": "mathbook.pdf"},
    )
    new_uri = "viking://buckets/items/uuid-1/mathbook.pdf"
    fs = SimpleNamespace(
        _ensure_access=AsyncMock(),
        write_item_bucket_file=AsyncMock(),
        remove_item_bucket_file=AsyncMock(),
    )
    vikingdb = SimpleNamespace(
        apply_update_fields=AsyncMock(side_effect=RuntimeError("manifest failed"))
    )
    processor = ResourceProcessor(vikingdb=vikingdb)

    with pytest.raises(RuntimeError, match="manifest failed"):
        await processor._commit_item_bucket_original(
            fs=fs,
            root_uri="viking://resources/books/mathbook",
            ctx=_ctx(),
            original=original,
            bucket_write={
                "uri": new_uri,
                "bucket_uris": [new_uri],
                "stale": [],
            },
            is_new_item=False,
        )

    fs.remove_item_bucket_file.assert_awaited_once()
    assert fs.remove_item_bucket_file.await_args.args[0] == new_uri


def test_plan_item_bucket_original_uses_initial_or_versioned_path(tmp_path):
    path = tmp_path / "mathbook.pdf"
    path.write_bytes(b"%PDF-1.7")
    original = LocalResource(
        path=path,
        source_type=SourceType.LOCAL,
        original_source="mathbook.pdf",
        meta={"original_filename": "mathbook.pdf"},
    )

    initial = ResourceProcessor._plan_item_bucket_original(
        root_uri="viking://resources/books/mathbook",
        item_uuid="uuid-1",
        original=original,
        existing_bucket_uris=[],
        is_new_item=True,
    )
    assert initial == {
        "uri": "viking://buckets/items/uuid-1/mathbook.pdf",
        "bucket_uris": ["viking://buckets/items/uuid-1/mathbook.pdf"],
        "stale": [],
    }

    old_uri = "viking://buckets/items/uuid-1/mathbook.pdf"
    derived_uri = "viking://buckets/items/uuid-1/audio.mp3"
    updated = ResourceProcessor._plan_item_bucket_original(
        root_uri="viking://resources/books/mathbook",
        item_uuid="uuid-1",
        original=original,
        existing_bucket_uris=[old_uri, derived_uri],
        is_new_item=False,
    )
    assert updated is not None
    assert updated["uri"].startswith("viking://buckets/items/uuid-1/")
    assert updated["uri"].endswith("/mathbook.pdf")
    assert updated["uri"] != old_uri
    assert updated["bucket_uris"] == [updated["uri"], derived_uri]
    assert updated["stale"] == [old_uri]

    derived_only = ResourceProcessor._plan_item_bucket_original(
        root_uri="viking://resources/books/mathbook",
        item_uuid="uuid-1",
        original=original,
        existing_bucket_uris=[derived_uri],
        is_new_item=False,
    )
    assert derived_only is not None
    assert derived_only["bucket_uris"] == [derived_only["uri"], derived_uri]
    assert derived_only["stale"] == []

    renamed_path = tmp_path / "renamed.pdf"
    renamed_path.write_bytes(b"%PDF-1.7")
    renamed = LocalResource(
        path=renamed_path,
        source_type=SourceType.LOCAL,
        original_source="renamed.pdf",
        meta={"original_filename": "renamed.pdf"},
    )
    replaced = ResourceProcessor._plan_item_bucket_original(
        root_uri="viking://resources/books/mathbook",
        item_uuid="uuid-1",
        original=renamed,
        existing_bucket_uris=[old_uri, derived_uri],
        existing_original_uri=old_uri,
        is_new_item=False,
    )
    assert replaced is not None
    assert replaced["uri"].endswith("/renamed.pdf")
    assert replaced["bucket_uris"] == [replaced["uri"], derived_uri]
    assert replaced["stale"] == [old_uri]


def test_add_resource_msg_allows_as_item_original_snapshot_with_understanding():
    staged = {
        "temp_uri": "viking://temp/task-1",
        "source_uri": "viking://temp/task-1/source/mathbook.pdf",
        "source_type": SourceType.LOCAL,
        "original_source": "mathbook.pdf",
        "meta": {"original_filename": "mathbook.pdf"},
    }
    fields = {
        "task_id": "task-1",
        "root_uri": "viking://resources/books/mathbook",
        "account_id": "acct",
        "user_id": "alice",
        "role": "user",
        "path": "mathbook.pdf",
    }
    msg = AddResourceMsg(
        **fields,
        as_item=True,
        staged_source=staged,
        understanding_file_id="file-1",
    )
    restored = AddResourceMsg.from_dict(msg.to_dict())
    assert restored.staged_source == staged
    assert restored.understanding_file_id == "file-1"

    with pytest.raises(ValueError, match="multiple source payloads"):
        AddResourceMsg(
            **fields,
            as_item=False,
            staged_source=staged,
            understanding_file_id="file-1",
        )


@pytest.mark.parametrize(
    "uri",
    [
        "viking://buckets/items",
        "viking://buckets/items/uuid-1/mathbook.pdf",
        "viking://buckets/user/alice/items",
        "viking://buckets/user/alice/items/uuid-1/mathbook.pdf",
    ],
)
def test_item_bucket_namespace_is_not_accessible_for_any_role(uri):
    assert is_item_bucket_namespace_uri(uri)
    for role in (Role.USER, Role.ADMIN, Role.ROOT):
        ctx = RequestContext(user=UserIdentifier("acct", "alice"), role=role)
        assert is_accessible(uri, ctx) is False


def test_item_bucket_namespace_excludes_other_bucket_paths():
    assert not is_item_bucket_namespace_uri("viking://buckets")
    assert not is_item_bucket_namespace_uri("viking://buckets/user/alice/temp/x")
    assert not is_item_bucket_namespace_uri("viking://resources/books/mathbook")


def _bucket_fs(record: dict | None) -> VikingFS:
    storage = SimpleNamespace(resolve_item_root_record=AsyncMock(return_value=record))
    acl_manager = SimpleNamespace(
        is_enabled=AsyncMock(return_value=False),
        resolve_many=AsyncMock(return_value={}),
    )
    return VikingFS(agfs=SimpleNamespace(), vector_store=storage, acl_manager=acl_manager)


@pytest.mark.asyncio
async def test_shared_bucket_file_read_follows_item_root_and_denies_root_role():
    root_uri = "viking://resources/books/mathbook"
    bucket_uri = "viking://buckets/items/uuid-1/mathbook.pdf"
    record = {
        "uri": root_uri,
        "item_uuids": ["uuid-1"],
        "description": bucket_uris_description([bucket_uri]),
    }
    fs = _bucket_fs(record)

    assert await fs._can_access_many([bucket_uri], _ctx()) == {bucket_uri: True}
    root_ctx = RequestContext(user=UserIdentifier("acct", "root"), role=Role.ROOT)
    assert await fs._can_access_many([bucket_uri], root_ctx) == {bucket_uri: False}
    unregistered = _bucket_fs({**record, "description": "{}"})
    assert await unregistered._can_access_many([bucket_uri], _ctx()) == {bucket_uri: False}
    wrong_scope = _bucket_fs(
        {
            "uri": "viking://user/alice/resources/notes",
            "item_uuids": ["uuid-1"],
            "description": bucket_uris_description([bucket_uri]),
        }
    )
    assert await wrong_scope._can_access_many([bucket_uri], _ctx()) == {bucket_uri: False}


@pytest.mark.asyncio
async def test_private_bucket_file_requires_matching_owner_and_visibility():
    root_uri = "viking://user/alice/resources/notes"
    bucket_uri = "viking://buckets/user/alice/items/uuid-2/notes.pdf"
    record = {
        "uri": root_uri,
        "item_uuids": ["uuid-2"],
        "description": bucket_uris_description([bucket_uri]),
    }
    fs = _bucket_fs(record)

    assert await fs._can_access_many([bucket_uri], _ctx(user_id="alice")) == {bucket_uri: True}
    assert await fs._can_access_many([bucket_uri], _ctx(user_id="bob")) == {bucket_uri: False}
    mismatched = _bucket_fs(
        {
            "uri": "viking://user/bob/resources/notes",
            "item_uuids": ["uuid-2"],
            "description": bucket_uris_description([bucket_uri]),
        }
    )
    assert await mismatched._can_access_many([bucket_uri], _ctx(user_id="alice")) == {
        bucket_uri: False
    }


@pytest.mark.asyncio
async def test_validate_item_bucket_move_rejects_cross_scope_and_overwrite():
    root_uri = "viking://resources/books/mathbook"
    bucket_uri = "viking://buckets/items/uuid-1/mathbook.pdf"
    source_record = {
        "uri": root_uri,
        "level": 0,
        "item_uuids": ["uuid-1"],
        "description": bucket_uris_description([bucket_uri]),
    }
    fs = VikingFS(agfs=SimpleNamespace(), vector_store=SimpleNamespace())
    ctx = _ctx()

    cross_scope = SimpleNamespace(
        source_records=[source_record],
        source_uri=root_uri,
        target_uri="viking://user/alice/resources/mathbook",
        affected_target_ids=set(),
    )
    with pytest.raises(InvalidArgumentError, match="shared/private"):
        await fs._validate_item_bucket_move(cross_scope, ctx)

    target_uri = "viking://resources/books/other"
    target_record = {
        "uri": target_uri,
        "level": 0,
        "item_uuids": ["uuid-2"],
        "description": bucket_uris_description(["viking://buckets/items/uuid-2/other.pdf"]),
    }
    fs.vector_store = SimpleNamespace(
        get_item_roots=AsyncMock(return_value={target_uri: target_record})
    )
    overwrite = SimpleNamespace(
        source_records=[source_record],
        source_uri=root_uri,
        target_uri=target_uri,
        affected_target_ids={vector_record_id("acct", target_uri, 0)},
    )
    with pytest.raises(ConflictError, match="ov rm -r"):
        await fs._validate_item_bucket_move(overwrite, ctx)

    plain_source = {
        "uri": "viking://resources/books/plain",
        "level": 0,
        "description": "{}",
    }
    plain_overwrite = SimpleNamespace(
        source_records=[plain_source],
        source_uri="viking://resources/books/plain",
        target_uri=target_uri,
        affected_target_ids={vector_record_id("acct", target_uri, 0)},
    )
    with pytest.raises(ConflictError, match="ov rm -r"):
        await fs._validate_item_bucket_move(plain_overwrite, ctx)


@pytest.mark.asyncio
async def test_non_transfer_item_bucket_move_is_rejected():
    root_uri = "viking://resources/books/mathbook"
    bucket_uri = "viking://buckets/items/uuid-1/mathbook.pdf"

    async def _iter_bucket_uris(ctx, uri, *, recursive):
        yield bucket_uri

    fs = VikingFS(
        agfs=SimpleNamespace(),
        vector_store=SimpleNamespace(iter_registered_bucket_uris=_iter_bucket_uris),
    )
    with pytest.raises(InvalidArgumentError, match="transfer move"):
        await fs._reject_non_transfer_item_bucket_move(root_uri, _ctx())

    async def _empty_bucket_uris(ctx, uri, *, recursive):
        if False:
            yield bucket_uri

    fs.vector_store = SimpleNamespace(iter_registered_bucket_uris=_empty_bucket_uris)
    await fs._reject_non_transfer_item_bucket_move(root_uri, _ctx())


@pytest.mark.asyncio
async def test_remove_registered_item_bucket_files_deletes_every_registered_file():
    root_uri = "viking://resources/books/mathbook"
    bucket_uris = [
        "viking://buckets/items/uuid-1/mathbook.pdf",
        "viking://buckets/items/uuid-1/audio.mp3",
    ]

    async def _iter(ctx, uri, *, recursive):
        for bucket_uri in bucket_uris:
            yield bucket_uri

    fs = VikingFS(
        agfs=SimpleNamespace(),
        vector_store=SimpleNamespace(iter_registered_bucket_uris=_iter),
    )
    removed: list[str] = []

    async def _remove(uri, ctx=None, lease_ref=None):
        removed.append(uri)

    fs.remove_item_bucket_file = _remove
    await fs._remove_registered_item_bucket_files(
        fs.vector_store, _ctx(), root_uri, recursive=True
    )
    assert sorted(removed) == sorted(bucket_uris)


@pytest.mark.asyncio
async def test_nested_item_bucket_manifest_uses_matching_inherited_uuid():
    root_uri = "viking://resources/books/mathbook/chapter1"
    bucket_uri = "viking://buckets/items/uuid-child/chapter1.pdf"
    record = {
        "uri": root_uri,
        "item_uuids": ["uuid-parent", "uuid-child"],
        "description": bucket_uris_description([bucket_uri], original_uri=bucket_uri),
    }
    fs = _bucket_fs(record)

    assert bucket_uris_from_root(record, "uuid-child") == [bucket_uri]
    assert bucket_uris_from_root(record, "uuid-parent") == []
    assert await fs._can_access_many([bucket_uri], _ctx()) == {bucket_uri: True}

    moved = rewrite_vector_record(
        {
            "uri": root_uri,
            "level": 0,
            "item_uuids": ["uuid-parent", "uuid-child"],
            "description": bucket_uris_description([bucket_uri], original_uri=bucket_uri),
        },
        source_uri=root_uri,
        target_uri="viking://resources/books/mathbook/chapter-renamed",
        ctx=_ctx(),
        mode="move",
        timestamp=123,
    )
    assert deserialize_index_metadata(moved["description"])["item_extra_info"] == {
        "bucket_uris": [bucket_uri],
        "original_uri": bucket_uri,
    }


@pytest.mark.asyncio
async def test_bucket_authorization_isolates_unsafe_root_uri():
    root_uri = "viking://resources/C:mathbook"
    bucket_uri = "viking://buckets/items/uuid-1/mathbook.pdf"
    record = {
        "uri": root_uri,
        "item_uuids": ["uuid-1"],
        "description": bucket_uris_description([bucket_uri]),
    }
    fs = _bucket_fs(record)

    assert await fs._can_access_many([bucket_uri], _ctx()) == {bucket_uri: False}


@pytest.mark.asyncio
async def test_new_item_cleanup_keeps_bucket_file_referenced_by_root():
    root_uri = "viking://resources/books/mathbook"
    bucket_uri = "viking://buckets/items/uuid-1/mathbook.pdf"
    removed: list[str] = []

    async def _remove(uri, ctx=None, lease_ref=None):
        removed.append(uri)

    fs = SimpleNamespace(
        item_bucket_file_is_registered=AsyncMock(return_value=True),
        remove_item_bucket_file=_remove,
    )
    processor = AddResourceProcessor(
        resource_service=SimpleNamespace(),
        queue_name="AddResource",
        viking_fs=fs,
    )
    msg = AddResourceMsg(
        task_id="task-1",
        root_uri=root_uri,
        account_id="acct",
        user_id="alice",
        role="user",
        path="mathbook.pdf",
        prepared={"root_uri": root_uri, "new_item_bucket_uris": [bucket_uri]},
    )

    await processor._cleanup_new_item_bucket_files(msg, _ctx())
    assert removed == []
    fs.item_bucket_file_is_registered.assert_awaited_once()
    assert fs.item_bucket_file_is_registered.await_args.args == (root_uri, bucket_uri)
