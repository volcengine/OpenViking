# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Transfer regressions using real RAGFS locking and local filesystem I/O."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio

from openviking.pyagfs import get_binding_client
from openviking.pyagfs.exceptions import AGFSNotADirectoryError, AGFSNotFoundError
from openviking.resource.watch_store_file import FileWatchStore
from openviking.resource.watch_types import WatchAuthority, WatchPatch, WatchTask
from openviking.server.identity import RequestContext, Role
from openviking.service.deletion import DeletionService
from openviking.storage.acl import AclAction, AclManager
from openviking.storage.collection_schemas import CollectionSchemas
from openviking.storage.queuefs.process_result import ProcessOutcome
from openviking.storage.transfer_backups import (
    reserve_transfer_backup,
    transfer_backup_account_bucket,
)
from openviking.storage.vector_ids import vector_record_id
from openviking.storage.vectordb import engine as vectordb_engine
from openviking.storage.viking_fs import VikingFS
from openviking.storage.viking_vector_index_backend import VectorTransferRollbackError
from openviking.utils.agfs_utils import RagfsBindingConfig, mount_agfs_backend
from openviking_cli.exceptions import InvalidArgumentError, NotFoundError, PermissionDeniedError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.agfs_config import AGFSConfig
from openviking_cli.utils.config.vectordb_config import VectorDBBackendConfig


class _EnabledAclConfig:
    async def get_account(self, account_id: str, field: str):
        del account_id, field
        return SimpleNamespace(enabled=True)


@pytest.fixture
def binding_fs(tmp_path):
    client_type, _ = get_binding_client()
    if client_type is None:
        pytest.skip("RAGFS native extension is unavailable")
    config = RagfsBindingConfig(agfs=AGFSConfig(path=str(tmp_path), backend="local"))
    client = client_type(None, config=config.to_binding_dict())
    mount_agfs_backend(client, config)
    return VikingFS(agfs=client)


def root_ctx():
    return RequestContext(user=UserIdentifier.the_default_user(), role=Role(Role.ROOT))


@pytest_asyncio.fixture
async def indexed_fs(vector_backend_factory, binding_fs, tmp_path):
    if not getattr(vectordb_engine, "PersistStore", None):
        pytest.skip("local persistent vectordb engine is unavailable")
    backend = vector_backend_factory(
        config=VectorDBBackendConfig(
            backend="local", name="context", dimension=4, path=str(tmp_path / "vectors")
        )
    )
    try:
        assert await backend.create_collection(
            "context", CollectionSchemas.context_collection("context", 4)
        )
        binding_fs.vector_store = backend
        yield binding_fs, backend
    finally:
        await backend.close()


async def seed_vector(backend, uri, content):
    return await backend.upsert(
        {
            "id": uri,
            "uri": uri,
            "level": 2,
            "vector": [0.1, 0.2, 0.3, 0.4],
            "abstract": content,
            "account_id": root_ctx().account_id,
        },
        ctx=root_ctx(),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cp", "mv"])
@pytest.mark.parametrize("directory", [False, True])
async def test_transfer_uses_complete_directory_scan_and_legacy_file_reads(
    indexed_fs, monkeypatch, operation, directory
):
    fs, backend = indexed_fs
    ctx = root_ctx()
    source, target = "viking://resources/source", "viking://resources/target"
    source_file = source + "/a.md" if directory else source
    target_file = target + "/a.md" if directory else target
    await fs.write_file_bytes(source_file, b"new", ctx=ctx)
    await fs.write_file_bytes(target_file, b"old", ctx=ctx)
    await seed_vector(backend, source_file, "new")
    await seed_vector(backend, target_file, "old")
    adapter = (await backend._get_backend_for_context(ctx))._adapter
    original_query = adapter.query
    queries = []
    copy_name = "_copy_agfs_entry" if operation == "cp" else "_copy_for_mv"
    copy = getattr(fs, copy_name)
    copying = False

    async def start_copy(*args, **kwargs):
        nonlocal copying
        copying = True
        return await copy(*args, **kwargs)

    def query(**kwargs):
        assert not copying, "inventory must not be queried after copying starts"
        queries.append(kwargs)
        return original_query(**kwargs)

    monkeypatch.setattr(
        backend, "_strict_transfer_count", AsyncMock(side_effect=RuntimeError("count unavailable"))
    )
    monkeypatch.setattr(adapter, "query", query)
    monkeypatch.setattr(fs, copy_name, start_copy)
    await getattr(fs, operation)(
        source, target, ctx=ctx, **({"recursive": directory} if operation == "cp" else {})
    )

    assert len(queries) >= 2  # Both source reads and target replacement use this path.
    assert all(
        q.get("order_by") == ("updated_at" if directory else None)
        and q["offset"] == 0
        and q["limit"] == 100
        for q in queries
    )
    assert await fs.read_file_bytes(target_file, ctx=ctx) == b"new"
    records = await backend.get([vector_record_id(ctx.account_id, target_file, 2)], ctx=ctx)
    assert [record["abstract"] for record in records] == ["new"]
    assert await fs.exists(source, ctx=ctx) == (operation == "cp")


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cp", "mv"])
@pytest.mark.parametrize("disappear_all", [False, True])
async def test_directory_transfer_skips_source_record_disappearing_before_fetch(
    indexed_fs, monkeypatch, operation, disappear_all
):
    fs, backend = indexed_fs
    ctx = root_ctx()
    source, target = "viking://resources/source", "viking://resources/target"
    a, b = source + "/a.md", source + "/b.md"
    for uri in [a, b]:
        await fs.write_file_bytes(uri, b"new", ctx=ctx)
        await seed_vector(backend, uri, "new")
    await fs.write_file_bytes(target + "/keep.md", b"important old data", ctx=ctx)
    await seed_vector(backend, target + "/keep.md", "keep old index")
    await seed_vector(backend, target + "/b.md", "old target index")
    original_get = backend._strict_transfer_get

    async def get_after_delete(ctx, ids):
        missing = [uri for uri in ids if uri == b or (disappear_all and uri == a)]
        if missing:
            await (await backend._get_backend_for_context(ctx)).strict_delete(missing)
        return await original_get(ctx, ids)

    monkeypatch.setattr(backend, "_strict_transfer_get", get_after_delete)
    result = await getattr(fs, operation)(
        source, target, ctx=ctx, **({"recursive": True} if operation == "cp" else {})
    )
    assert result["vectors"]["written"] == (0 if disappear_all else 1)
    assert await fs.exists(source, ctx=ctx) == (operation == "cp")
    assert await fs.read_file_bytes(target + "/keep.md", ctx=ctx) == b"important old data"
    assert await fs.read_file_bytes(target + "/b.md", ctx=ctx) == b"new"
    records = await backend.get([target + "/b.md"], ctx=ctx)
    assert [record["abstract"] for record in records] == ["old target index"]
    assert bool(
        await backend.get([vector_record_id(ctx.account_id, target + "/a.md", 2)], ctx=ctx)
    ) == (not disappear_all)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path",
    [
        "_ovt/0123456789abcdef0123456789abcdef",
        "_ov_bak/transfer-backups/0123456789abcdef0123456789abcdef/file.bin",
        "_ov_bak2/transfer-backups/0123456789abcdef0123456789abcdef/file.bin",
    ],
)
async def test_historical_backup_shaped_paths_are_regular_snapshot_inputs(binding_fs, path):
    ctx = root_ctx()
    uri = f"viking://{path}"
    await binding_fs.write_file_bytes(uri, b"ordinary customer file", ctx=ctx)
    assert await binding_fs.read_file_bytes(uri, ctx=ctx) == b"ordinary customer file"
    assert binding_fs._uri_to_tree_path(uri, ctx=ctx) == path


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cp", "mv"])
@pytest.mark.parametrize(
    "directory,failure",
    [(False, "source_fetch"), (True, "target_query"), (True, "cancel")],
)
async def test_transfer_read_failure_preserves_files_and_indexes(
    indexed_fs, monkeypatch, operation, directory, failure
):
    fs, backend = indexed_fs
    ctx = root_ctx()
    source, target = "viking://resources/source", "viking://resources/target"
    source_file = f"{source}/a.md" if directory else source
    target_file = f"{target}/a.md" if directory else target
    keep = f"{target}/keep.md" if directory else "viking://resources/keep.md"
    files = {source_file: b"new", target_file: b"old", keep: b"keep"}
    for uri, content in files.items():
        await fs.write_file_bytes(uri, content, ctx=ctx)
        await seed_vector(backend, uri, uri)
    indexes = await backend.get(list(files), ctx=ctx)
    kwargs = {"recursive": directory} if operation == "cp" else {}
    transfer = getattr(fs, operation)

    account = await backend._get_backend_for_context(ctx)
    if failure == "cancel":
        entered = asyncio.Event()

        async def pause_query(**kwargs):
            entered.set()
            await asyncio.Event().wait()

        monkeypatch.setattr(account, "strict_query", pause_query)
        task = asyncio.create_task(transfer(source, target, ctx=ctx, **kwargs))
        try:
            await asyncio.wait_for(entered.wait(), timeout=5)
        finally:
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
    elif failure == "source_fetch":
        monkeypatch.setattr(
            backend, "_strict_transfer_get", AsyncMock(side_effect=TimeoutError("source fetch"))
        )
        with pytest.raises(TimeoutError, match="source fetch"):
            await transfer(source, target, ctx=ctx, **kwargs)
    else:
        query = account.strict_query

        async def fail_target_query(**kwargs):
            page = await query(**kwargs)
            if any(record["uri"] == target_file for record in page):
                raise TimeoutError("target query")
            return page

        monkeypatch.setattr(account, "strict_query", fail_target_query)
        with pytest.raises(TimeoutError, match="target query"):
            await transfer(source, target, ctx=ctx, **kwargs)

    for uri, content in files.items():
        assert await fs.read_file_bytes(uri, ctx=ctx) == content
    assert await backend.get(list(files), ctx=ctx) == indexes
    for uri in (source, target):
        path = fs._uri_to_path(uri, ctx=ctx)
        lease = await fs._async_agfs.pathlock_acquire_exact(path, timeout_secs=0)
        await fs._async_agfs.pathlock_release(lease)


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cp", "mv"])
@pytest.mark.parametrize("directory", [False, True])
@pytest.mark.parametrize("phase", ["source", "target"])
@pytest.mark.parametrize("mutation", ["add", "delete"])
async def test_transfer_ignores_concurrent_sibling_index_changes(
    indexed_fs, monkeypatch, operation, directory, phase, mutation
):
    fs, backend = indexed_fs
    ctx = root_ctx()
    source, target = "viking://resources/source", "viking://resources/target"
    source_file = source + "/file.md" if directory else source
    target_file = target + "/file.md" if directory else target
    sibling = "viking://resources/unrelated.md"
    await fs.write_file_bytes(source_file, b"new", ctx=ctx)
    await fs.write_file_bytes(target_file, b"old", ctx=ctx)
    await seed_vector(backend, source_file, "new")
    await seed_vector(backend, target_file, "old")
    if directory:
        await seed_vector(backend, source, "source summary")
        await seed_vector(backend, target, "target summary")
        await fs.write_file_bytes(target + "/keep.md", b"keep", ctx=ctx)
    if mutation == "delete":
        await fs.write_file_bytes(sibling, b"unrelated", ctx=ctx)
        await seed_vector(backend, sibling, "unrelated")

    account_backend = await backend._get_backend_for_context(ctx)
    original_query = account_backend.strict_query
    trigger_uri = source_file if phase == "source" else target_file
    changed = False

    async def query_with_sibling_change(*args, **kwargs):
        nonlocal changed
        records = await original_query(*args, **kwargs)
        if not changed and any(record["uri"] == trigger_uri for record in records):
            changed = True
            # No transfer lease is supplied: this is an independent writer.
            if mutation == "add":
                await fs.write_file_bytes(sibling, b"unrelated", ctx=ctx)
                await seed_vector(backend, sibling, "unrelated")
            else:
                await fs.rm(sibling, ctx=ctx)
        return records

    monkeypatch.setattr(account_backend, "strict_query", query_with_sibling_change)
    await getattr(fs, operation)(
        source, target, ctx=ctx, **({"recursive": directory} if operation == "cp" else {})
    )

    assert changed
    assert await fs.read_file_bytes(target_file, ctx=ctx) == b"new"
    copied = await backend.get_context_by_uri(target_file, ctx=ctx)
    copied = await backend.get([record["id"] for record in copied], ctx=ctx)
    assert [record["abstract"] for record in copied] == ["new"]
    assert await fs.exists(source, ctx=ctx) == (operation == "cp")
    assert await fs.exists(sibling, ctx=ctx) == (mutation == "add")
    if directory:
        assert await fs.read_file_bytes(target + "/keep.md", ctx=ctx) == b"keep"


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cp", "mv"])
@pytest.mark.parametrize("directory", [False, True])
async def test_transfer_preserves_legacy_independent_chunk_records(
    indexed_fs, operation, directory
):
    fs, backend = indexed_fs
    ctx = root_ctx()
    source, target = "viking://resources/source", "viking://resources/target"
    source_file = source + "/file.md" if directory else source
    target_file = target + "/file.md" if directory else target
    await fs.write_file_bytes(source_file, b"new", ctx=ctx)
    await fs.write_file_bytes(target_file, b"old", ctx=ctx)
    await seed_vector(backend, source_file, "new")
    await seed_vector(backend, target_file, "old")
    source_chunk = source_file + "#chunk_0001"
    target_chunk = target_file + "#chunk_old"
    await seed_vector(backend, source_chunk, "source chunk")
    await seed_vector(backend, target_chunk, "old target chunk")

    await getattr(fs, operation)(
        source, target, ctx=ctx, **({"recursive": directory} if operation == "cp" else {})
    )

    assert await fs.read_file_bytes(target_file, ctx=ctx) == b"new"
    assert await backend.get_context_by_uri(source_chunk, ctx=ctx)
    assert await backend.get_context_by_uri(target_chunk, ctx=ctx)
    assert not await backend.get_context_by_uri(target_file + "#chunk_0001", ctx=ctx)


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cp", "mv"])
async def test_directory_transfer_reads_all_exact_entries_with_native_storage(
    indexed_fs, monkeypatch, operation
):
    fs, backend = indexed_fs
    ctx = root_ctx()
    source, target = "viking://resources/source", "viking://resources/target"
    names = [f"file-{i:03d}.md" for i in range(205)] + ["literal.md#chunk_0001"]
    for name in names:
        await fs.write_file_bytes(f"{source}/{name}", b"new", ctx=ctx)
    await fs.write_file_bytes(f"{target}/keep.md", b"keep", ctx=ctx)
    source_uris = [f"{source}/{name}" for name in names]
    old_targets = [f"{target}/{name}" for name in names]
    untouched = [
        f"{source}/missing.md",  # Orphan index, absent from the filesystem manifest.
        f"{source}/file-000.md#chunk_0001",
        f"{target}/file-000.md#chunk_old",
        f"{target}/keep.md",
        f"{target}/unrelated/deep.md",
    ]
    await backend._upsert_many_raw(
        [
            {"id": uri, "uri": uri, "level": 2, "vector": [0.1] * 4, "account_id": ctx.account_id}
            for uri in source_uris + old_targets + untouched
        ],
        ctx=ctx,
    )
    read_ids: set[str] = set()
    account_backend = await backend._get_backend_for_context(ctx)
    original_query = account_backend.strict_query

    async def tracked_query(*args, **kwargs):
        page = await original_query(*args, **kwargs)
        read_ids.update(record["id"] for record in page)
        return page

    monkeypatch.setattr(account_backend, "strict_query", tracked_query)
    result = await getattr(fs, operation)(
        source, target, ctx=ctx, **({"recursive": True} if operation == "cp" else {})
    )

    assert result["vectors"]["scanned"] == result["vectors"]["written"] == len(names)
    assert result["vectors"]["batches"] >= 3
    assert set(source_uris + old_targets).issubset(read_ids)
    # Source prefix inventory sees orphan IDs; target-only URIs stay out of the query.
    assert not set(untouched[2:]).intersection(read_ids)
    target_ids = [vector_record_id(ctx.account_id, uri, 2) for uri in old_targets]
    assert {record["uri"] for record in await backend.get(target_ids, ctx=ctx)} == set(old_targets)
    assert not await backend.get(old_targets, ctx=ctx)
    assert {record["uri"] for record in await backend.get(untouched, ctx=ctx)} == set(untouched)
    assert len(await backend.get(source_uris, ctx=ctx)) == (len(names) if operation == "cp" else 0)
    assert await fs.read_file_bytes(f"{target}/keep.md", ctx=ctx) == b"keep"
    assert await fs.read_file_bytes(f"{target}/literal.md#chunk_0001", ctx=ctx) == b"new"


@pytest.mark.asyncio
@pytest.mark.parametrize("operation,indexed_source", [("cp", False), ("cp", True), ("mv", False)])
async def test_overwrite_preserves_target_acl_with_real_storage(
    indexed_fs, operation, indexed_source
):
    fs, backend = indexed_fs
    ctx = root_ctx()
    source, target = "viking://resources/source.txt", "viking://resources/target.txt"
    await fs.write_file_bytes(source, b"new", ctx=ctx)
    await fs.write_file_bytes(target, b"old private", ctx=ctx)
    if indexed_source:
        await seed_vector(backend, source, "new")
    await backend._upsert_many_raw(
        [
            {
                "id": "private-target",
                "uri": target,
                "account_id": ctx.account_id,
                "level": 2,
                "abstract": "old private",
                "vector": [0.9, 0.8, 0.7, 0.6],
                "acl_mode": "restricted",
                "acl_direct_grants": [f"3:user:{ctx.user.user_id}"],
                "acl_inherited_grants": [],
            }
        ],
        ctx=ctx,
    )
    acl = AclManager(backend, _EnabledAclConfig())
    fs.acl_manager = backend.acl_manager = acl

    await getattr(fs, operation)(source, target, ctx=ctx)

    assert await fs.read_file_bytes(target, ctx=ctx) == b"new"
    effective = await acl.resolve(target, ctx)
    assert effective.enabled
    assert effective.direct.principals_for(AclAction.WRITE) == {f"user:{ctx.user.user_id}"}
    records = await backend.get_context_by_uri(target, ctx=ctx)
    records = await backend.get([record["id"] for record in records], ctx=ctx)
    if indexed_source:
        assert [record["abstract"] for record in records] == ["new"]
    else:
        assert [record["id"] for record in records] == ["private-target"]
        assert [record["abstract"] for record in records] == ["old private"]
        assert records[0]["vector"] == pytest.approx([0.9, 0.8, 0.7, 0.6])


@pytest.mark.asyncio
async def test_chunk_only_copy_preserves_private_target_main_record(indexed_fs):
    fs, backend = indexed_fs
    ctx = root_ctx()
    source, target = "viking://resources/source", "viking://resources/target"
    target_file = f"{target}/file.md"
    await fs.write_file_bytes(f"{source}/file.md", b"new", ctx=ctx)
    await fs.write_file_bytes(target_file, b"old", ctx=ctx)
    await seed_vector(backend, f"{source}/file.md#chunk_0000", "new chunk")
    await seed_vector(backend, f"{target_file}#chunk_old", "obsolete chunk")
    old_main = {
        "id": "private-target",
        "uri": target_file,
        "account_id": ctx.account_id,
        "level": 2,
        "abstract": "old",
        "vector": [0.1] * 4,
        "acl_mode": "restricted",
        "acl_direct_grants": [f"7:user:{ctx.user.user_id}"],
        "acl_inherited_grants": [],
    }
    await backend._upsert_many_raw([old_main], ctx=ctx)
    acl = AclManager(backend, _EnabledAclConfig())
    fs.acl_manager = backend.acl_manager = acl
    outsider = RequestContext(user=UserIdentifier(ctx.account_id, "outsider"), role=Role(Role.USER))
    with pytest.raises(PermissionDeniedError):
        await fs.read_file_bytes(target_file, ctx=outsider)

    await fs.cp(source, target, recursive=True, ctx=ctx)

    assert await fs.read_file_bytes(target_file, ctx=ctx) == b"new"
    with pytest.raises(PermissionDeniedError):
        await fs.read_file_bytes(target_file, ctx=outsider)
    main = await backend.get(["private-target"], ctx=ctx)
    assert main[0]["abstract"] == "old"
    assert main[0]["acl_direct_grants"] == old_main["acl_direct_grants"]
    assert not await backend.get_context_by_uri(f"{target_file}#chunk_0000", ctx=ctx)
    assert await backend.get_context_by_uri(f"{target_file}#chunk_old", ctx=ctx)


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cp", "mv"])
@pytest.mark.parametrize("directory", [False, True])
@pytest.mark.parametrize("filename", ["C#notes.md", "file.md#chunk_0001"])
async def test_transfer_preserves_literal_hash_filenames(
    indexed_fs, operation, directory, filename
):
    fs, backend = indexed_fs
    ctx = root_ctx()
    source_dir, target_dir = "viking://resources/source", "viking://resources/target"
    source_file, target_file = f"{source_dir}/{filename}", f"{target_dir}/{filename}"
    await fs.write_file_bytes(source_file, b"new", ctx=ctx)
    await fs.write_file_bytes(target_file, b"old", ctx=ctx)
    await seed_vector(backend, source_file, "new")
    await seed_vector(backend, target_file, "old")
    source, target = (source_dir, target_dir) if directory else (source_file, target_file)

    kwargs = {"recursive": directory} if operation == "cp" else {}
    await getattr(fs, operation)(source, target, ctx=ctx, **kwargs)

    assert await fs.read_file_bytes(target_file, ctx=ctx) == b"new"
    copied = await backend.get_context_by_uri(target_file, ctx=ctx)
    copied = await backend.get([record["id"] for record in copied], ctx=ctx)
    assert [record["abstract"] for record in copied] == ["new"]
    assert bool(await backend.get_context_by_uri(source_file, ctx=ctx)) == (operation == "cp")
    if operation == "cp":
        assert await fs.read_file_bytes(source_file, ctx=ctx) == b"new"


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cp", "mv"])
@pytest.mark.parametrize("directory,incoming_chunk", [(False, False), (True, False), (True, True)])
async def test_transfer_protects_chunk_shaped_target_file(
    indexed_fs, operation, directory, incoming_chunk
):
    fs, backend = indexed_fs
    ctx = root_ctx()
    source, target = "viking://resources/source", "viking://resources/target"
    source_file = f"{source}/file.md" if directory else source
    target_file = f"{target}/file.md" if directory else target
    sibling = target_file + "#chunk_0001"
    await fs.write_file_bytes(source_file, b"new", ctx=ctx)
    await fs.write_file_bytes(sibling, b"private sibling", ctx=ctx)
    await seed_vector(backend, source_file, "new")
    if directory:
        await seed_vector(backend, source, "source directory")
    if incoming_chunk:
        await seed_vector(backend, source_file + "#chunk_0001", "incoming chunk")
    sibling_id = vector_record_id(ctx.account_id, sibling, 2)
    await backend._upsert_many_raw(
        [
            {
                "id": sibling_id,
                "uri": sibling,
                "account_id": ctx.account_id,
                "level": 2,
                "abstract": "private sibling",
                "vector": [0.1] * 4,
                "acl_mode": "restricted",
                "acl_direct_grants": [f"7:user:{ctx.user.user_id}"],
                "acl_inherited_grants": [],
            }
        ],
        ctx=ctx,
    )
    acl = AclManager(backend, _EnabledAclConfig())
    fs.acl_manager = backend.acl_manager = acl
    outsider = RequestContext(user=UserIdentifier(ctx.account_id, "outsider"), role=Role(Role.USER))
    with pytest.raises(PermissionDeniedError):
        await fs.read_file_bytes(sibling, ctx=outsider)
    kwargs = {"recursive": directory} if operation == "cp" else {}
    await getattr(fs, operation)(source, target, ctx=ctx, **kwargs)
    assert await fs.read_file_bytes(target_file, ctx=ctx) == b"new"
    assert await fs.read_file_bytes(sibling, ctx=ctx) == b"private sibling"
    with pytest.raises(PermissionDeniedError):
        await fs.read_file_bytes(sibling, ctx=outsider)
    saved = await backend.get([sibling_id], ctx=ctx)
    assert saved[0]["abstract"] == "private sibling"
    assert saved[0]["acl_direct_grants"] == [f"7:user:{ctx.user.user_id}"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("operation", "outcome", "copy_sidecars"),
    [
        ("cp", "success", True),
        ("mv", "success", True),
        ("cp", "vector_write_failure", True),
        ("mv", "vector_write_failure", True),
        ("mv", "source_vector_delete_failure", True),
        ("mv", "delete_only_failure", True),
        ("cp", "vector_write_failure", False),
        ("mv", "vector_write_failure", False),
    ],
)
async def test_directory_merge_rolls_back_only_transferred_entries(
    indexed_fs, monkeypatch, operation, outcome, copy_sidecars
):
    fs, backend = indexed_fs
    ctx = root_ctx()
    source, target = "viking://resources/source", "viking://resources/target"
    backup_parent = transfer_backup_account_bucket(ctx.account_id)
    source_files = {
        "shared.bin": b"\x00\xffnew",
        "added.bin": b"added",
        "new/deep/file.bin": b"nested",
        ".abstract.md": b"new abstract",
        ".overview.md": b"new overview",
    }
    target_files = {
        "shared.bin": b"\xff\x00old",
        "only.bin": b"keep",
        ".abstract.md": b"old abstract\r\n",
        ".overview.md": b"old overview\r\n",
    }
    for base, files in ((source, source_files), (target, target_files)):
        for name, content in files.items():
            await fs.write_file_bytes(f"{base}/{name}", content, ctx=ctx)
        await fs.mkdir(f"{base}/existing-empty", ctx=ctx)
    await fs.mkdir(f"{source}/new-empty", ctx=ctx)
    await fs.mkdir(f"{target}/only-empty", ctx=ctx)
    source_id = await seed_vector(backend, f"{source}/shared.bin", "new")
    target_uri = f"{target}/shared.bin"
    target_id = vector_record_id(ctx.account_id, target_uri, 2)
    await backend._upsert_many_raw(
        [
            {
                "id": target_id,
                "uri": target_uri,
                "account_id": ctx.account_id,
                "level": 2,
                "abstract": "old",
                "vector": [0.1] * 4,
                "acl_mode": "restricted",
                "acl_direct_grants": [f"7:user:{ctx.user.user_id}"],
                "acl_inherited_grants": [],
            }
        ],
        ctx=ctx,
    )
    original_target = await backend.get([target_id], ctx=ctx)
    acl = AclManager(backend, _EnabledAclConfig())
    fs.acl_manager = backend.acl_manager = acl
    outsider = RequestContext(user=UserIdentifier(ctx.account_id, "outsider"), role=Role.USER)
    with pytest.raises(PermissionDeniedError):
        await fs.read_file_bytes(target_uri, ctx=outsider)

    kwargs = {"recursive": True} if operation == "cp" else {}
    kwargs["copy_semantic_sidecars"] = copy_sidecars
    if outcome == "delete_only_failure":
        kwargs["vector_mode"] = "delete_source"
        vector_method = "delete_uris"
    else:
        vector_method = (
            "_copy_prepared_uri_mapping" if operation == "cp" else "_move_prepared_uri_mapping"
        )
    apply_vectors = getattr(backend, vector_method)
    error = RuntimeError("injected synchronous vector failure")
    copied_files = source_files.copy()
    if not copy_sidecars:
        del copied_files[".abstract.md"], copied_files[".overview.md"]
    merged_files = target_files | copied_files

    async def finish_vector_phase(*args, **kwargs):
        for name, content in merged_files.items():
            assert await fs.read_file_bytes(f"{target}/{name}", ctx=ctx) == content
        assert (await fs.stat(f"{target}/new-empty", ctx=ctx))["isDir"]
        (operation_backup,) = await fs._async_agfs.ls(backup_parent)
        backup = f"{backup_parent}/{operation_backup['name']}"
        saved = await fs._async_agfs.ls(f"{backup}/d")
        saved_bytes = {await fs._async_agfs.read(f"{backup}/d/{entry['name']}") for entry in saved}
        assert saved_bytes == {
            target_files[name] for name in target_files.keys() & copied_files.keys()
        }
        if outcome == "delete_only_failure":
            raise error
        return await apply_vectors(*args, **kwargs)

    if outcome == "vector_write_failure":
        upsert = backend._upsert_many_raw

        async def fail_write_after_mutation(records, *, ctx):
            if records[0]["abstract"] == "new":
                assert await backend.get([target_id], ctx=ctx) == original_target
                await upsert(records, ctx=ctx)
                raise error
            return await upsert(records, ctx=ctx)

        monkeypatch.setattr(backend, "_upsert_many_raw", fail_write_after_mutation)
    if outcome == "source_vector_delete_failure":
        delete = backend._strict_transfer_delete

        async def fail_source_delete_after_mutation(ctx, ids):
            removed = await delete(ctx, ids)
            if source_id in ids:
                assert removed == 1
                raise error
            return removed

        monkeypatch.setattr(backend, "_strict_transfer_delete", fail_source_delete_after_mutation)

    monkeypatch.setattr(backend, vector_method, finish_vector_phase)
    transfer = getattr(fs, operation)
    if outcome == "success":
        result = await transfer(source, target, ctx=ctx, **kwargs)
        assert result["vectors"]["written"] == 1
        for name, content in merged_files.items():
            assert await fs.read_file_bytes(f"{target}/{name}", ctx=ctx) == content
        assert (await fs.stat(f"{target}/new/deep", ctx=ctx))["isDir"]
    else:
        with pytest.raises(RuntimeError) as exc_info:
            await transfer(source, target, ctx=ctx, **kwargs)
        assert exc_info.value is error
        for name, content in target_files.items():
            assert await fs.read_file_bytes(f"{target}/{name}", ctx=ctx) == content
        for name in ("added.bin", "new", "new-empty"):
            assert not await fs.exists(f"{target}/{name}", ctx=ctx)
        assert await backend.get([target_id], ctx=ctx) == original_target
        assert await backend.get([source_id], ctx=ctx)
        with pytest.raises(PermissionDeniedError):
            await fs.read_file_bytes(target_uri, ctx=outsider)

    for name in ("existing-empty", "only-empty"):
        assert (await fs.stat(f"{target}/{name}", ctx=ctx))["isDir"]
    if operation == "mv" and outcome == "success":
        assert not await fs.exists(source, ctx=ctx)
    else:
        for name, content in source_files.items():
            assert await fs.read_file_bytes(f"{source}/{name}", ctx=ctx) == content
        for name in ("existing-empty", "new/deep", "new-empty"):
            assert (await fs.stat(f"{source}/{name}", ctx=ctx))["isDir"]

    assert await fs._async_agfs.ls(backup_parent) == []
    for uri in (source, target):
        lease = await fs._async_agfs.pathlock_acquire_tree(fs._uri_to_path(uri, ctx=ctx))
        await fs._async_agfs.pathlock_release(lease)


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cp", "mv"])
async def test_file_overwrite_uses_legacy_vector_failure_cleanup(
    indexed_fs, monkeypatch, operation
):
    fs, backend = indexed_fs
    ctx = root_ctx()
    source, target = "viking://resources/source.bin", "viking://resources/target.bin"
    await fs.write_file_bytes(source, b"new", ctx=ctx)
    await fs.write_file_bytes(target, b"old", ctx=ctx)
    await seed_vector(backend, source, "new")
    target_id = await seed_vector(backend, target, "old")
    error = RuntimeError("injected vector failure")
    monkeypatch.setattr(backend, "upsert_many", AsyncMock(side_effect=error))

    with pytest.raises(RuntimeError) as exc_info:
        await getattr(fs, operation)(source, target, ctx=ctx)

    assert exc_info.value is error
    assert await fs.read_file_bytes(source, ctx=ctx) == b"new"
    assert not await fs.exists(target, ctx=ctx)
    assert not await backend.get([target_id], ctx=ctx)


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cp", "mv"])
@pytest.mark.parametrize("restore_old_records", [False, True])
async def test_directory_rollback_separates_acl_restore_and_index_cleanup(
    indexed_fs, monkeypatch, operation, restore_old_records
):
    fs, backend = indexed_fs
    ctx = root_ctx()
    source, target = "viking://resources/source", "viking://resources/target"
    source_uri, target_uri = f"{source}/file.bin", f"{target}/file.bin"
    added_uri = f"{target}/added/file.bin"
    await fs.write_file_bytes(source_uri, b"replacement", ctx=ctx)
    await fs.write_file_bytes(f"{source}/added/file.bin", b"added", ctx=ctx)
    await fs.write_file_bytes(target_uri, b"private original", ctx=ctx)
    source_id = await seed_vector(backend, source_uri, "replacement")
    await seed_vector(backend, f"{source}/added/file.bin", "new file")
    await backend._upsert_many_raw(
        [
            {
                "id": vector_record_id(ctx.account_id, f"{source}/added", 0),
                "uri": f"{source}/added",
                "account_id": ctx.account_id,
                "level": 0,
                "abstract": "new directory summary",
                "vector": [0.1] * 4,
            }
        ],
        ctx=ctx,
    )
    (legacy_target_id,) = await backend._upsert_many_raw(
        [
            {
                "id": "legacy-target",
                "uri": target_uri,
                "account_id": ctx.account_id,
                "level": 2,
                "abstract": "private original",
                "vector": [0.1] * 4,
                "acl_mode": "restricted",
                "acl_direct_grants": [f"7:user:{ctx.user.user_id}"],
                "acl_inherited_grants": [],
            }
        ],
        ctx=ctx,
    )
    original_records = await backend.get([legacy_target_id], ctx=ctx)
    fs.acl_manager = backend.acl_manager = AclManager(backend, _EnabledAclConfig())
    outsider = RequestContext(user=UserIdentifier(ctx.account_id, "outsider"), role=Role.USER)
    with pytest.raises(PermissionDeniedError):
        await fs.read_file_bytes(target_uri, ctx=outsider)

    delete = backend._strict_transfer_delete
    error = RuntimeError("injected failure after deleting old target")
    new_file_id = vector_record_id(ctx.account_id, added_uri, 2)
    new_summary_id = vector_record_id(ctx.account_id, f"{target}/added", 0)
    replacement_id = vector_record_id(ctx.account_id, target_uri, 2)

    async def fail_delete(ctx, ids):
        if restore_old_records and new_file_id in ids:
            assert new_summary_id in ids
            await delete(ctx, [record_id for record_id in ids if record_id != new_file_id])
            raise RuntimeError("injected failure cleaning one new record")
        removed = await delete(ctx, ids)
        if legacy_target_id in ids:
            assert removed == 1
            # The replacement ACL is already effective before the old ID is removed.
            with pytest.raises(PermissionDeniedError):
                await fs.read_file_bytes(target_uri, ctx=outsider)
            if not restore_old_records:
                monkeypatch.setattr(
                    backend, "_upsert_many_raw", AsyncMock(side_effect=OSError("offline"))
                )
            raise error
        return removed

    monkeypatch.setattr(backend, "_strict_transfer_delete", fail_delete)
    kwargs = {"recursive": True} if operation == "cp" else {}
    with pytest.raises(VectorTransferRollbackError) as exc_info:
        await getattr(fs, operation)(source, target, ctx=ctx, **kwargs)

    assert exc_info.value.__cause__ is error
    assert exc_info.value.target_restore_failed is not restore_old_records
    assert exc_info.value.target_cleanup_failed is restore_old_records
    assert not await fs.exists(f"{target}/added", ctx=ctx)
    assert not await backend.get([new_summary_id], ctx=ctx)
    assert bool(await backend.get([new_file_id], ctx=ctx)) is restore_old_records
    assert await backend.get([source_id], ctx=ctx)

    if restore_old_records:
        assert await backend.get([legacy_target_id], ctx=ctx) == original_records
        assert not await backend.get([replacement_id], ctx=ctx)
        assert await fs.read_file_bytes(target_uri, ctx=ctx) == b"private original"
        with pytest.raises(PermissionDeniedError):
            await fs.read_file_bytes(target_uri, ctx=outsider)
        assert await fs._async_agfs.ls(transfer_backup_account_bucket(ctx.account_id)) == []
        return

    assert not await backend.get([legacy_target_id], ctx=ctx)
    assert await backend.get([replacement_id], ctx=ctx)
    assert not await fs.exists(target_uri, ctx=ctx)
    with pytest.raises((PermissionDeniedError, NotFoundError)):
        await fs.read_file_bytes(target_uri, ctx=outsider)
    bucket = transfer_backup_account_bucket(ctx.account_id)
    (operation_backup,) = await fs._async_agfs.ls(bucket)
    backup = f"{bucket}/{operation_backup['name']}"
    (file,) = await fs._async_agfs.ls(f"{backup}/d")
    backup_path = f"{backup}/d/{file['name']}"
    assert await fs._async_agfs.read(backup_path) == b"private original"
    with pytest.raises(NotFoundError):
        await fs.read_file_bytes(fs._path_to_uri(backup_path, ctx=ctx), ctx=ctx)

    agfs = fs._async_agfs
    original_owner = await agfs.cat(f"{backup}/o")
    operation_id = json.loads(original_owner)["operation_id"]
    # Changing the last UUID bit preserves the short job key.
    colliding_id = f"{int(operation_id, 16) ^ 1:032x}"
    reservation = await reserve_transfer_backup(agfs, ctx.account_id, colliding_id)
    try:
        assert reservation.path != backup
        assert await agfs.read(backup_path) == b"private original"
    finally:
        await agfs.pathlock_release(reservation.lease)

    # A short bucket may be shared. Only the recorded owner is eligible for cleanup.
    other_backup = f"{bucket}/other"
    await agfs.ensure_parent_dirs(f"{other_backup}/d/body")
    await agfs.write(f"{other_backup}/o", b'{"account_id":"other"}')
    await agfs.write(f"{other_backup}/d/body", b"other account")
    deletion = DeletionService(
        service=SimpleNamespace(viking_fs=fs), manager=None, service_loop=asyncio.get_running_loop()
    )
    rm = agfs.rm

    async def skip_backup_body(path, *args, **kwargs):
        if path != f"{backup}/d":
            return await rm(path, *args, **kwargs)

    with monkeypatch.context() as override:
        override.setattr(agfs, "rm", skip_backup_body)
        with pytest.raises(RuntimeError, match="Transfer backup directory still exists"):
            await deletion._delete_account_files(ctx.account_id)
    with pytest.raises(AGFSNotFoundError):
        await agfs.stat(f"/local/{ctx.account_id}", bypass_cache=True)
    assert await agfs.read(backup_path) == b"private original"
    assert await agfs.cat(f"{backup}/o") == original_owner

    await deletion._delete_account_files(ctx.account_id)
    with pytest.raises(AGFSNotFoundError):
        await agfs.stat(backup, bypass_cache=True)
    assert await agfs.read(f"{other_backup}/d/body") == b"other account"


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cp", "mv"])
async def test_directory_merge_with_empty_vector_plan_skips_backups(
    indexed_fs, monkeypatch, operation
):
    fs, backend = indexed_fs
    ctx = root_ctx()
    source, target = "viking://resources/source", "viking://resources/target"
    await fs.write_file_bytes(f"{source}/shared.bin", b"new", ctx=ctx)
    await fs.write_file_bytes(f"{target}/shared.bin", b"old" * 4096, ctx=ctx)
    old_id = await seed_vector(backend, f"{target}/shared.bin", "old index")
    monkeypatch.setattr(
        fs._async_agfs,
        "pathlock_acquire_tree",
        AsyncMock(side_effect=OSError("no space for backup")),
    )

    kwargs = {"recursive": True} if operation == "cp" else {}
    result = await getattr(fs, operation)(source, target, ctx=ctx, **kwargs)

    assert result["vectors"]["written"] == result["vectors"]["deleted"] == 0
    assert await fs.read_file_bytes(f"{target}/shared.bin", ctx=ctx) == b"new"
    assert (await backend.get([old_id], ctx=ctx))[0]["abstract"] == "old index"
    with pytest.raises(AGFSNotFoundError):
        await fs._async_agfs.stat(transfer_backup_account_bucket(ctx.account_id))
    assert await fs.exists(source, ctx=ctx) == (operation == "cp")


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cp", "mv"])
@pytest.mark.parametrize(
    ("source", "target"),
    [
        ("viking://resources/input", "viking://_system"),
        ("viking://_system", "viking://resources/input"),
    ],
)
@pytest.mark.parametrize("fail_vectors", [True, False])
async def test_root_directory_merge_backs_up_outside_locked_trees(
    binding_fs, monkeypatch, operation, source, target, fail_vectors
):
    fs = binding_fs
    ctx = root_ctx()
    await fs.write_file_bytes("viking://_ovt", b"ordinary customer file", ctx=ctx)
    await fs.write_file_bytes(f"{source}/shared.bin", b"new", ctx=ctx)
    await fs.write_file_bytes(f"{target}/shared.bin", b"old", ctx=ctx)
    monkeypatch.setattr(
        fs, "_prepare_vector_store_uris", AsyncMock(return_value=SimpleNamespace(has_changes=True))
    )
    vector_error = RuntimeError("injected vector failure")
    method = "_copy_vector_store_uris" if operation == "cp" else "_update_vector_store_uris"
    backup_parent = transfer_backup_account_bucket(ctx.account_id)

    async def apply_vectors(*args, **kwargs):
        (operation_backup,) = await fs._async_agfs.ls(backup_parent)
        backup = f"{backup_parent}/{operation_backup['name']}"
        (file,) = await fs._async_agfs.ls(f"{backup}/d")
        path = f"{backup}/d/{file['name']}"
        assert await fs._async_agfs.read(path) == b"old"
        with pytest.raises(NotFoundError):
            await fs.read_file_bytes(fs._path_to_uri(path, ctx=ctx), ctx=ctx)
        if fail_vectors:
            raise vector_error

    monkeypatch.setattr(fs, method, apply_vectors)

    kwargs = {"recursive": True} if operation == "cp" else {}
    transfer = getattr(fs, operation)
    if fail_vectors:
        with pytest.raises(RuntimeError) as exc_info:
            await transfer(source, target, ctx=ctx, **kwargs)
        assert exc_info.value is vector_error
    else:
        await transfer(source, target, ctx=ctx, **kwargs)

    assert await fs.read_file_bytes(f"{target}/shared.bin", ctx=ctx) == (
        b"old" if fail_vectors else b"new"
    )
    assert await fs._async_agfs.ls(backup_parent) == []
    assert await fs.read_file_bytes("viking://_ovt", ctx=ctx) == b"ordinary customer file"


@pytest.mark.asyncio
async def test_independent_directory_transfers_hold_private_backups_through_rollback(
    binding_fs, monkeypatch
):
    fs = binding_fs
    ctx = root_ctx()
    await fs.mkdir("viking://resources", ctx=ctx)
    a_source, a_target = "viking://_system", "viking://_ov_bak"
    b_source, b_target = "viking://_ov_bak2", "viking://resources/other"
    for base, content in (
        (a_source, b"first new"),
        (a_target, b"first old"),
        (b_source, b"second new"),
        (b_target, b"second old"),
    ):
        await fs.write_file_bytes(f"{base}/file.bin", content, ctx=ctx)

    monkeypatch.setattr(
        fs, "_prepare_vector_store_uris", AsyncMock(return_value=SimpleNamespace(has_changes=True))
    )
    entered, proceed = asyncio.Event(), asyncio.Event()
    count = 0
    vector_error = RuntimeError("injected vector failure")

    async def apply_vectors(*args, **kwargs):
        nonlocal count
        count += 1
        if count == 2:
            entered.set()
        await proceed.wait()
        if kwargs["ctx"].bypass_acl:
            raise vector_error

    monkeypatch.setattr(fs, "_copy_vector_store_uris", apply_vectors)
    monkeypatch.setattr(fs, "_update_vector_store_uris", apply_vectors)
    copy = asyncio.create_task(fs.cp(a_source, a_target, recursive=True, ctx=ctx))
    move = asyncio.create_task(fs.mv(b_source, b_target, ctx=ctx))
    try:
        await asyncio.wait_for(entered.wait(), timeout=10)
        backup_dir = fs._path_to_uri(transfer_backup_account_bucket(ctx.account_id), ctx=ctx)
        parent = transfer_backup_account_bucket(ctx.account_id)
        backups = await fs._async_agfs.ls(parent)
        assert len(backups) == 2
        for entry in backups:
            backup = f"{parent}/{entry['name']}"
            with pytest.raises(FileNotFoundError):
                await fs.mv(f"{backup_dir}/{entry['name']}", "viking://resources/moved", ctx=ctx)
            with pytest.raises(Exception, match="lock|timed out"):
                await fs._async_agfs.pathlock_acquire_tree(backup)
    finally:
        proceed.set()
        copy_result, move_result = await asyncio.gather(copy, move, return_exceptions=True)

    assert copy_result is vector_error
    assert move_result["phase"] == "completed"
    assert await fs.read_file_bytes(f"{a_target}/file.bin", ctx=ctx) == b"first old"
    assert await fs.read_file_bytes(f"{b_target}/file.bin", ctx=ctx) == b"second new"
    assert await fs._async_agfs.ls(parent) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cp", "mv"])
async def test_encrypted_transfer_restores_from_system_backup(tmp_path, monkeypatch, operation):
    client_type, _ = get_binding_client()
    if client_type is None:
        pytest.skip("RAGFS native extension is unavailable")
    client = client_type(
        None,
        config={
            "service_name": "transfer-test",
            "encryption": {"root_key": b"k" * 32, "provider_type": 1},
        },
    )
    client.mount("localfs", "/local", {"local_dir": str(tmp_path)})
    fs = VikingFS(agfs=client)
    ctx = root_ctx()
    source, target = "viking://resources/source", "viking://resources/target"
    error = RuntimeError("injected vector failure")

    async def check_backup_and_fail(*args, **kwargs):
        (entry,) = await fs._async_agfs.ls(transfer_backup_account_bucket(ctx.account_id))
        backup = f"{transfer_backup_account_bucket(ctx.account_id)}/{entry['name']}"
        (file,) = await fs._async_agfs.ls(f"{backup}/d")
        assert await fs._async_agfs.read(f"{backup}/d/{file['name']}") == b"original"
        raise error

    monkeypatch.setattr(
        fs, "_prepare_vector_store_uris", AsyncMock(return_value=SimpleNamespace(has_changes=True))
    )
    method = "_copy_vector_store_uris" if operation == "cp" else "_update_vector_store_uris"
    monkeypatch.setattr(fs, method, check_backup_and_fail)
    try:
        await fs.write_file_bytes(f"{source}/file", b"replacement", ctx=ctx)
        await fs.write_file_bytes(f"{target}/file", b"original", ctx=ctx)
        kwargs = {"recursive": True} if operation == "cp" else {}
        with pytest.raises(RuntimeError) as exc_info:
            await getattr(fs, operation)(source, target, ctx=ctx, **kwargs)

        assert exc_info.value is error
        assert await fs.read_file_bytes(f"{target}/file", ctx=ctx) == b"original"
        assert await fs._async_agfs.ls(transfer_backup_account_bucket(ctx.account_id)) == []
    finally:
        client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cp", "mv"])
async def test_directory_transfer_rollback_keeps_new_target_root(
    indexed_fs, monkeypatch, operation
):
    fs, backend = indexed_fs
    ctx = root_ctx()
    source, target = "viking://resources/source", "viking://resources/target"
    await fs.write_file_bytes(f"{source}/new/file.bin", b"payload", ctx=ctx)
    await seed_vector(backend, f"{source}/new/file.bin", "payload")
    assert not await fs.exists(target, ctx=ctx)

    async def fail_vector_phase(*args, **kwargs):
        assert await fs.read_file_bytes(f"{target}/new/file.bin", ctx=ctx) == b"payload"
        raise RuntimeError("injected vector failure")

    method = "_copy_prepared_uri_mapping" if operation == "cp" else "_move_prepared_uri_mapping"
    monkeypatch.setattr(backend, method, fail_vector_phase)
    kwargs = {"recursive": True} if operation == "cp" else {}
    with pytest.raises(RuntimeError, match="injected vector failure"):
        await getattr(fs, operation)(source, target, ctx=ctx, **kwargs)

    assert (await fs.stat(target, ctx=ctx))["isDir"]
    assert await fs.ls(target, ctx=ctx, show_all_hidden=True) == []
    assert await fs.read_file_bytes(f"{source}/new/file.bin", ctx=ctx) == b"payload"
    with pytest.raises(AGFSNotFoundError):
        await fs._async_agfs.stat(transfer_backup_account_bucket(ctx.account_id))


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cp", "mv"])
async def test_directory_merge_replaces_only_affected_file_vectors(
    indexed_fs, operation, monkeypatch
):
    fs, backend = indexed_fs
    ctx = root_ctx()
    source, target = "viking://resources/source", "viking://resources/target"
    for base, name, content in (
        (source, "indexed.txt", b"new"),
        (source, "unindexed.txt", b"new raw"),
        (source, "tasks/indexed.txt", b"new task"),
        (target, "indexed.txt", b"old"),
        (target, "unindexed.txt", b"old raw"),
        (target, "tasks/indexed.txt", b"old task"),
        (target, "only.txt", b"keep"),
    ):
        await fs.write_file_bytes(f"{base}/{name}", content, ctx=ctx)
    await seed_vector(backend, f"{source}/indexed.txt", "new")
    await seed_vector(backend, f"{source}/tasks/indexed.txt", "new task")
    await seed_vector(backend, f"{target}/indexed.txt", "old")
    await seed_vector(backend, f"{target}/indexed.txt#chunk-9", "old chunk")
    await seed_vector(backend, f"{target}/unindexed.txt", "old raw")
    await seed_vector(backend, f"{target}/tasks/indexed.txt", "old task")
    await seed_vector(backend, f"{target}/only.txt", "keep")
    summary_ids = await backend._upsert_many_raw(
        [
            {
                "id": vector_record_id(ctx.account_id, source, level),
                "uri": source,
                "level": level,
                "vector": [0.1] * 4,
                "account_id": ctx.account_id,
            }
            for level in (0, 1)
        ],
        ctx=ctx,
    )
    account = await backend._get_backend_for_context(ctx)
    query = account.strict_query
    omitted = False

    async def query_without_one_initial_summary(**kwargs):
        nonlocal omitted
        records = await query(**kwargs)
        if not omitted and any(record["id"] == summary_ids[1] for record in records):
            omitted = True
            return [record for record in records if record["id"] != summary_ids[1]]
        return records

    monkeypatch.setattr(account, "strict_query", query_without_one_initial_summary)

    fetched_ids: list[str] = []
    original_get = backend._strict_transfer_get

    async def counted_get(ctx, ids):
        fetched_ids.extend(ids)
        return await original_get(ctx, ids)

    monkeypatch.setattr(backend, "_strict_transfer_get", counted_get)
    kwargs = {"recursive": True} if operation == "cp" else {}
    await getattr(fs, operation)(source, target, ctx=ctx, **kwargs)

    assert omitted
    target_summaries = [vector_record_id(ctx.account_id, target, level) for level in (0, 1)]
    assert {record["level"] for record in await backend.get(target_summaries, ctx=ctx)} == {0, 1}
    # Exact entry queries must not load vectors for destination-only files.
    assert f"{target}/only.txt" not in fetched_ids
    assert f"{target}/unindexed.txt" not in fetched_ids
    copied = await backend.get_context_by_uri(f"{target}/indexed.txt", ctx=ctx)
    copied = await backend.get([record["id"] for record in copied], ctx=ctx)
    assert [record["abstract"] for record in copied] == ["new"]
    tasks = await backend.get_context_by_uri(f"{target}/tasks/indexed.txt", ctx=ctx)
    tasks = await backend.get([record["id"] for record in tasks], ctx=ctx)
    assert [record["abstract"] for record in tasks] == ["new task"]
    assert await backend.get_context_by_uri(f"{target}/indexed.txt#chunk-9", ctx=ctx)
    stale = await backend.get_context_by_uri(f"{target}/unindexed.txt", ctx=ctx)
    stale = await backend.get([record["id"] for record in stale], ctx=ctx)
    assert [record["abstract"] for record in stale] == ["old raw"]
    assert await fs.read_file_bytes(f"{target}/unindexed.txt", ctx=ctx) == b"new raw"
    kept = await backend.get_context_by_uri(f"{target}/only.txt", ctx=ctx)
    kept = await backend.get([record["id"] for record in kept], ctx=ctx)
    assert [record["abstract"] for record in kept] == ["keep"]
    assert await fs.read_file_bytes(f"{target}/only.txt", ctx=ctx) == b"keep"
    assert bool(await backend.get_context_by_uri(f"{source}/indexed.txt", ctx=ctx)) == (
        operation == "cp"
    )
    assert bool(await backend.get_context_by_uri(f"{source}/tasks/indexed.txt", ctx=ctx)) == (
        operation == "cp"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cp", "mv"])
@pytest.mark.parametrize("kind", ["same_file", "child_directory", "ancestor_directory"])
async def test_transfer_rejects_overlapping_backend_paths(binding_fs, operation, kind):
    fs, ctx = binding_fs, root_ctx()
    file_uri = "viking://resources/source/file.txt"
    await fs.write_file_bytes(file_uri, b"must survive", ctx=ctx)
    if kind == "same_file":
        source, target = file_uri, "viking://resources//source/file.txt"
    elif kind == "child_directory":
        source, target = "viking://resources/source", "viking://resources//source/child"
    else:
        source, target = "viking://resources/source", "viking://resources/"
    kwargs = {"recursive": True} if operation == "cp" else {}
    with pytest.raises(InvalidArgumentError):
        await getattr(fs, operation)(source, target, ctx=ctx, **kwargs)
    assert await fs.read_file_bytes(file_uri, ctx=ctx) == b"must survive"


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cp", "mv"])
@pytest.mark.parametrize("alias_side", ["source", "target"])
async def test_transfer_normalizes_uri_for_files_and_vectors(indexed_fs, operation, alias_side):
    fs, backend = indexed_fs
    ctx = root_ctx()
    source, target = "viking://resources/source.txt", "viking://resources/target.txt"
    await fs.write_file_bytes(source, b"new", ctx=ctx)
    await fs.write_file_bytes(target, b"old", ctx=ctx)
    await seed_vector(backend, source, "new")
    await seed_vector(backend, target, "old")
    source_arg = source.replace("resources/", "resources//") if alias_side == "source" else source
    target_arg = target.replace("resources/", "resources//") if alias_side == "target" else target

    result = await getattr(fs, operation)(source_arg, target_arg, ctx=ctx)

    assert len(result["operation_id"]) == 32
    assert result["operation"] == ("copy" if operation == "cp" else "move")
    assert result["phase"] == "completed"
    assert result["files_created"] == 1
    assert result["vectors"]["scanned"] == result["vectors"]["written"] == 1
    assert result["vectors"]["batches"] == 1
    assert result["vectors"]["restored"] == 0
    if operation == "mv":
        assert result["files_deleted"] == 1
        assert result["vectors"]["deleted"] >= 1

    assert await fs.read_file_bytes(target, ctx=ctx) == b"new"
    assert await fs.exists(source, ctx=ctx) == (operation == "cp")
    records = await backend.get_context_by_uri(target, ctx=ctx)
    assert records
    records = await backend.get([record["id"] for record in records], ctx=ctx)
    assert [record["abstract"] for record in records] == ["new"]
    alias_id = vector_record_id(ctx.account_id, target.replace("resources/", "resources//"), 2)
    assert not await backend.get([alias_id], ctx=ctx)
    assert bool(await backend.get_context_by_uri(source, ctx=ctx)) == (operation == "cp")


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cp", "mv"])
@pytest.mark.parametrize("target_exists", [False, True])
async def test_directory_transfer_allows_sibling_lock_and_releases_own_locks(
    binding_fs, operation, target_exists
):
    fs = binding_fs
    ctx = root_ctx()
    source = "viking://resources/source"
    target = "viking://resources/target"
    await fs.write_file_bytes(f"{source}/file.bin", b"\x00\xff", ctx=ctx)
    await fs.write_file_bytes(f"{source}/.hidden", b"hidden", ctx=ctx)
    await fs.mkdir(f"{source}/empty", ctx=ctx)
    if target_exists:
        await fs.write_file_bytes(f"{target}/file.bin", b"old", ctx=ctx)
        await fs.write_file_bytes(f"{target}/only.bin", b"keep", ctx=ctx)
    sibling = fs._uri_to_path("viking://resources/sibling", ctx=ctx)
    sibling_lease = await fs._async_agfs.pathlock_acquire_tree(sibling)
    try:
        kwargs = {"recursive": True} if operation == "cp" else {}
        await getattr(fs, operation)(source, target, ctx=ctx, **kwargs)
        assert await fs.read_file_bytes(f"{target}/file.bin", ctx=ctx) == b"\x00\xff"
        assert await fs.read_file_bytes(f"{target}/.hidden", ctx=ctx) == b"hidden"
        assert (await fs.stat(f"{target}/empty", ctx=ctx))["isDir"]
        if target_exists:
            assert await fs.read_file_bytes(f"{target}/only.bin", ctx=ctx) == b"keep"
        assert await fs.exists(source, ctx=ctx) == (operation == "cp")
        # A new owner can lock the completed target; no lease is leaked.
        lease = await fs._async_agfs.pathlock_acquire_tree(fs._uri_to_path(target, ctx=ctx))
        await fs._async_agfs.pathlock_release(lease)
    finally:
        await fs._async_agfs.pathlock_release(sibling_lease)


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cp", "mv"])
async def test_directory_transfer_holds_both_subtrees_through_vector_phase(binding_fs, operation):
    fs = binding_fs
    ctx = root_ctx()
    source = "viking://resources/source"
    target = "viking://resources/target"
    await fs.write_file_bytes(f"{source}/file.bin", b"new", ctx=ctx)

    class VectorBoundary:
        async def _prepare_uri_transfer(self, *args, **kwargs):
            await self.check_locks()
            return SimpleNamespace(has_changes=True)

        async def _copy_prepared_uri_mapping(self, *args, **kwargs):
            await self.check_locks()

        async def _move_prepared_uri_mapping(self, *args, **kwargs):
            await self.check_locks()

        async def check_locks(self):
            for uri in (f"{source}/file.bin", f"{target}/file.bin"):
                # No owner lease is supplied: this represents a concurrent writer.
                with pytest.raises(Exception, match="lock|timed out"):
                    await fs._async_agfs.pathlock_acquire_exact(fs._uri_to_path(uri, ctx=ctx))
            lease = await fs._async_agfs.pathlock_acquire_exact(
                fs._uri_to_path("viking://resources/unrelated.txt", ctx=ctx)
            )
            await fs._async_agfs.pathlock_release(lease)

    fs.vector_store = VectorBoundary()
    kwargs = {"recursive": True} if operation == "cp" else {}
    await getattr(fs, operation)(source, target, ctx=ctx, **kwargs)
    assert await fs.read_file_bytes(f"{target}/file.bin", ctx=ctx) == b"new"


@pytest.mark.asyncio
async def test_watch_persistence_overwrites_after_backup_removal_failure(binding_fs, monkeypatch):
    fs = binding_fs
    store = FileWatchStore(fs)
    await store.initialize()
    ctx = root_ctx()
    task = WatchTask.from_dict(
        {"path": "https://example.com/doc", "to_uri": "viking://resources/doc"}
    )
    await store.create_task(task)
    await store.patch_task(task.task_id, WatchPatch({"reason": "before"}), WatchAuthority())
    assert await fs.exists(store.STORAGE_BAK_URI, ctx=ctx)
    real_rm = fs.rm

    async def fail_backup_removal(uri, **kwargs):
        if uri == store.STORAGE_BAK_URI:
            raise RuntimeError("injected backup removal failure")
        return await real_rm(uri, **kwargs)

    monkeypatch.setattr(fs, "rm", fail_backup_removal)
    await store.patch_task(task.task_id, WatchPatch({"reason": "after"}), WatchAuthority())
    stored = json.loads(await fs.read_file(store.STORAGE_URI, ctx=ctx))
    assert stored["tasks"][0]["reason"] == "after"
    backup = json.loads(await fs.read_file(store.STORAGE_BAK_URI, ctx=ctx))
    assert backup["tasks"][0]["reason"] == "before"
    assert not await fs.exists(store.STORAGE_TMP_URI, ctx=ctx)


@pytest.mark.asyncio
@pytest.mark.parametrize("semantic", [False, True], ids=["sync-tree", "semantic-sync"])
@pytest.mark.parametrize(
    "source_files,target_files,operation",
    [
        (["item.md"], [], "mv"),
        (["item/file.md"], [], "mv"),
        (["item.md"], ["item.md"], "mv"),
        (["item.md"], ["item.md"], "rm"),
        ([], ["item.md"], "rm"),
        ([], ["item/file.md"], "rm"),
        (["item"], ["item/file.md"], "rm"),
        (["item/file.md"], ["item"], "rm"),
    ],
    ids=[
        "add-file",
        "add-dir",
        "update-move",
        "update-remove",
        "delete-file",
        "delete-dir",
        "file-over-dir",
        "dir-over-file",
    ],
)
async def test_sync_failure_preserves_staged_content(
    binding_fs, monkeypatch, semantic, source_files, target_files, operation
):
    from openviking.storage.queuefs.semantic_processor import SemanticProcessor

    fs, ctx = binding_fs, root_ctx()
    source, target = "viking://temp/import", "viking://resources/target"
    await fs.mkdir(source, ctx=ctx)
    await fs.mkdir(target, ctx=ctx)
    for name in source_files:
        await fs.write_file_bytes(f"{source}/{name}", b"new payload", ctx=ctx)
    for name in target_files:
        await fs.write_file_bytes(f"{target}/{name}", b"old", ctx=ctx)
    sidecar = f"{source}/.image_mappings.json"
    await fs.write_file_bytes(sidecar, b"{}", ctx=ctx)
    error = OSError("injected storage failure")
    monkeypatch.setattr(fs, operation, AsyncMock(side_effect=error))
    monkeypatch.setattr("openviking.storage.queuefs.semantic_processor.get_viking_fs", lambda: fs)

    with pytest.raises(OSError) as caught:
        if semantic:
            await SemanticProcessor()._sync_topdown_recursive(source, target, ctx=ctx)
        else:
            await fs.sync_tree(source, target, ctx=ctx, delete_temp_after=True)

    assert caught.value is error
    assert await fs.read_file_bytes(sidecar, ctx=ctx) == b"{}"
    for name in source_files:
        assert await fs.read_file_bytes(f"{source}/{name}", ctx=ctx) == b"new payload"


@pytest.mark.asyncio
async def test_sync_requires_directory_before_applying_changes_and_cleaning_temp(binding_fs):
    fs, ctx = binding_fs, root_ctx()
    source, target = "viking://temp/import", "viking://resources/target"
    for name in ("added.md", "updated.md", "newdir/file.md"):
        await fs.write_file_bytes(f"{source}/{name}", b"new payload", ctx=ctx)
    for name in ("updated.md", "removed.md", "olddir/file.md"):
        await fs.write_file_bytes(f"{target}/{name}", b"old", ctx=ctx)

    with pytest.raises(AGFSNotADirectoryError):
        await fs.sync_tree(f"{source}/updated.md", target, ctx=ctx)
    assert await fs.read_file_bytes(f"{target}/updated.md", ctx=ctx) == b"old"

    diff = await fs.sync_tree(source, target, ctx=ctx, delete_temp_after=True)

    assert diff.to_changes() == {
        "added": [f"{target}/added.md", f"{target}/newdir"],
        "modified": [f"{target}/updated.md"],
        "deleted": [f"{target}/removed.md", f"{target}/olddir"],
    }
    assert not await fs.exists(source, ctx=ctx)
    for name in ("added.md", "updated.md", "newdir/file.md"):
        assert await fs.read_file_bytes(f"{target}/{name}", ctx=ctx) == b"new payload"
    for name in ("removed.md", "olddir"):
        assert not await fs.exists(f"{target}/{name}", ctx=ctx)


@pytest.mark.asyncio
@pytest.mark.parametrize("lock_error", [False, True], ids=["storage-error", "lock-error"])
async def test_partial_source_sync_fails_task_without_replaying_moves(
    binding_fs, monkeypatch, lock_error
):
    from openviking.storage.errors import LockAcquisitionError
    from openviking.storage.queuefs.semantic_msg import SemanticMsg
    from openviking.storage.queuefs.semantic_processor import SemanticProcessor

    fs, ctx = binding_fs, root_ctx()
    source, target = "viking://temp/import", "viking://resources/target"
    await fs.mkdir(target, ctx=ctx)
    for name in ("a.md", "z.md"):
        await fs.write_file_bytes(f"{source}/{name}", b"payload", ctx=ctx)
    real_mv = fs.mv
    error = (
        LockAcquisitionError("injected lock failure") if lock_error else OSError("storage failed")
    )

    async def fail_second_move(src, dst, **kwargs):
        if src == f"{source}/z.md":
            raise error
        return await real_mv(src, dst, **kwargs)

    monkeypatch.setattr(fs, "mv", fail_second_move)
    monkeypatch.setattr("openviking.storage.queuefs.semantic_processor.get_viking_fs", lambda: fs)
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_processor.SemanticLockScope.resolve",
        AsyncMock(return_value=SimpleNamespace(lock=None, close=AsyncMock())),
    )
    resolver = SimpleNamespace(get_vlm=AsyncMock(return_value=SimpleNamespace()))
    processor = SemanticProcessor(vlm_resolver=resolver)
    reenqueue = AsyncMock()
    monkeypatch.setattr(processor, "_reenqueue_semantic_msg", reenqueue)
    msg = SemanticMsg(
        uri=source, target_uri=target, context_type="resource", telemetry_id="sync-fail"
    )

    result = await processor.on_dequeue(msg.to_dict())

    assert result.outcome is ProcessOutcome.FAILED
    assert result.error == str(error)
    reenqueue.assert_not_awaited()
    assert await fs.read_file_bytes(f"{target}/a.md", ctx=ctx) == b"payload"
    assert await fs.read_file_bytes(f"{source}/z.md", ctx=ctx) == b"payload"
