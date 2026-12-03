# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from unittest.mock import AsyncMock, MagicMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.session.memory.dataclass import (
    DirectoryOperation,
    MemoryField,
    MemoryFile,
    ResolvedOperation,
    ResolvedOperations,
)
from openviking.session.memory.memory_type_registry import MemoryTypeRegistry
from openviking.session.memory.memory_updater import MemoryUpdater
from openviking.session.memory.merge_op import FieldType, SearchReplaceBlock, StrPatch
from openviking.session.memory.utils import MemoryFileUtils
from openviking.system_assets import builtin_memory_templates_dir
from openviking_cli.session.user_id import UserIdentifier


@pytest.fixture(params=["entities", "preferences"])
def case_only_cards(request):
    kind = request.param
    if kind == "entities":
        source_name, target_name, identity = "Tools", "tools", {"name": "probe"}
        directory_field, filename = "category", "probe.md"
    else:
        source_name, target_name, identity = "Alice", "alice", {"topic": "coffee"}
        directory_field, filename = "user", "coffee.md"
    root = f"viking://user/u/memories/{kind}"
    source = MemoryFile(
        uri=f"{root}/{source_name}/{filename}",
        memory_type=kind,
        content="Shared fact.",
        extra_fields={**identity, directory_field: source_name},
    )
    target = MemoryFile(
        uri=f"{root}/{target_name}/{filename}",
        memory_type=kind,
        content=source.content,
        extra_fields={**identity, directory_field: target_name},
    )
    return source, target


def _case_only_writer(source, target, *, aliases=False, lease=True):
    source_dir = source.uri.rsplit("/", 1)[0]
    target_dir = target.uri.rsplit("/", 1)[0]
    registry = MemoryTypeRegistry(load_schemas=False)
    registry.load_from_yaml(str(builtin_memory_templates_dir() / f"{source.memory_type}.yaml"))
    ctx = RequestContext(user=UserIdentifier("acc", "u"), role=Role.USER)
    fs = MagicMock()
    files = {target.uri: MemoryFileUtils.write(target)}
    if not aliases:
        files[source.uri] = MemoryFileUtils.write(source)

    def storage_uri(uri):
        return uri.casefold() if aliases else uri

    def read_file(uri, **kwargs):
        path = storage_uri(uri)
        if path not in files:
            raise FileNotFoundError(uri)
        return files[path]

    fs._uri_to_path.side_effect = lambda uri, **_: uri
    fs._normalize_ls_entry.side_effect = lambda entry: entry
    fs._ls_entries = AsyncMock(
        return_value=[
            {"name": uri.rsplit("/", 1)[-1], "isDir": True}
            for uri in ([target_dir] if aliases else [source_dir, target_dir])
        ]
    )
    fs.read_file = AsyncMock(side_effect=read_file)
    fs.write_file = AsyncMock(
        side_effect=lambda uri, content, **_: files.__setitem__(storage_uri(uri), content)
    )
    fs.rm = AsyncMock(side_effect=lambda uri, **_: files.pop(storage_uri(uri)))
    updater = MemoryUpdater(registry=registry, transaction_handle=object() if lease else None)
    updater._viking_fs = fs
    updater._submit_directory_changes = AsyncMock()
    operations = ResolvedOperations(
        upsert_operations=[],
        delete_file_contents=[source],
        delete_replacements={source.uri: target.uri},
        directory_merges=[DirectoryOperation(source_uri=source_dir, target_uri=target_dir)],
        errors=[],
    )
    return updater, operations, ctx, fs, files


@pytest.mark.asyncio
async def test_case_only_merge_reuses_identical_target(case_only_cards):
    source, target = case_only_cards
    updater, operations, ctx, fs, files = _case_only_writer(source, target)
    target_before = files[target.uri]

    result = await updater.apply_operations(operations, ctx)

    assert result.errors == []
    assert result.deleted_uris == [source.uri]
    assert files == {target.uri: target_before}
    fs.write_file.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("unsafe_reason", ["aliases", "different_content", "no_lease"])
async def test_case_only_merge_keeps_source_when_replacement_is_unverified(
    case_only_cards, unsafe_reason
):
    source, target = case_only_cards
    aliases = unsafe_reason == "aliases"
    if unsafe_reason == "different_content":
        source = source.model_copy(update={"content": "A distinct fact."})
    updater, operations, ctx, fs, files = _case_only_writer(
        source, target, aliases=aliases, lease=unsafe_reason != "no_lease"
    )
    before = files.copy()
    if aliases:
        assert await fs.read_file(source.uri) == await fs.read_file(target.uri)

    result = await updater.apply_operations(operations, ctx)

    assert result.deleted_uris == []
    assert files == before
    fs.rm.assert_not_awaited()
    fs.write_file.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("patch_matches", [True, False], ids=["written", "failed"])
async def test_case_only_merge_deletes_source_only_after_destination_patch(
    case_only_cards, patch_matches
):
    source, target = case_only_cards
    source = source.model_copy(update={"content": "A distinct fact."})
    updater, operations, ctx, fs, files = _case_only_writer(source, target)
    before = files.copy()
    merged_content = f"{target.content}\n{source.content}"
    operations.upsert_operations = [
        ResolvedOperation(
            old_memory_file_content=target,
            memory_type=target.memory_type,
            uris=[target.uri],
            memory_fields={
                "content": StrPatch(
                    blocks=[
                        SearchReplaceBlock(
                            search=target.content if patch_matches else "Missing text.",
                            replace=merged_content,
                        )
                    ]
                )
            },
        )
    ]

    result = await updater.apply_operations(operations, ctx)

    if patch_matches:
        assert result.errors == []
        assert result.edited_uris == [target.uri]
        assert result.deleted_uris == [source.uri]
        assert set(files) == {target.uri}
        assert MemoryFileUtils.read(files[target.uri], uri=target.uri).content == merged_content
        return

    assert result.edited_uris == []
    assert result.deleted_uris == []
    assert {uri for uri, _error in result.errors} == {source.uri, target.uri}
    assert files == before
    fs.rm.assert_not_awaited()
    fs.write_file.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.xfail(
    strict=True,
    raises=AssertionError,
    reason="Case-only replacement checks the source body but misses changed schema fields.",
)
async def test_case_only_merge_keeps_source_when_schema_field_changes(case_only_cards):
    source, target = case_only_cards
    source.extra_fields["source_reference"] = "original reference"
    updater, operations, ctx, fs, files = _case_only_writer(source, target)
    updater._registry.get(source.memory_type).fields.append(
        MemoryField(name="source_reference", field_type=FieldType.STRING)
    )
    updated_source = source.model_copy(
        update={"extra_fields": {**source.extra_fields, "source_reference": "new reference"}}
    )
    files[source.uri] = MemoryFileUtils.write(updated_source)
    before = files.copy()
    operations.upsert_operations = [
        ResolvedOperation(
            old_memory_file_content=target,
            memory_type=target.memory_type,
            uris=[target.uri],
            memory_fields={"content": "Combined facts.", "source_reference": "original reference"},
        )
    ]

    result = await updater.apply_operations(operations, ctx)

    assert result.deleted_uris == []
    assert files == before
    fs.rm.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.xfail(
    strict=True,
    raises=AssertionError,
    reason="Rejected case-only replacement aborts ordinary writes in the same batch.",
)
async def test_unverified_superset_replacement_does_not_block_ordinary_write(case_only_cards):
    source, target = case_only_cards
    target = target.model_copy(update={"content": f"{source.content}\nAdditional fact."})
    updater, operations, ctx, _, files = _case_only_writer(source, target)
    if source.memory_type == "entities":
        ordinary_root = "viking://user/u/memories/entities/products"
        directory_fields, name_field = {"category": "products"}, "name"
    else:
        ordinary_root = "viking://user/u/memories/preferences/bob"
        directory_fields, name_field = {"user": "bob"}, "topic"
    new_uri = f"{ordinary_root}/planning.md"
    existing_uri = f"{ordinary_root}/review.md"
    existing = MemoryFile(
        uri=existing_uri,
        memory_type=source.memory_type,
        content="An existing fact.",
        extra_fields={**directory_fields, name_field: "review"},
    )
    files[existing_uri] = MemoryFileUtils.write(existing)
    operations.upsert_operations = [
        ResolvedOperation(
            memory_type=source.memory_type,
            uris=[new_uri],
            memory_fields={**directory_fields, name_field: "planning", "content": "New fact."},
        ),
        ResolvedOperation(
            old_memory_file_content=existing,
            memory_type=source.memory_type,
            uris=[existing_uri],
            memory_fields={"content": "Updated fact."},
        ),
    ]

    result = await updater.apply_operations(operations, ctx)

    assert new_uri in result.written_uris
    assert existing_uri in result.edited_uris
    assert MemoryFileUtils.read(files[new_uri], uri=new_uri).content == "New fact."
    assert MemoryFileUtils.read(files[existing_uri], uri=existing_uri).content == "Updated fact."
