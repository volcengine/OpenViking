# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""OVPack overwrite failure recovery with real RAGFS and local vector storage."""

import asyncio
import json
from unittest.mock import AsyncMock

import pytest

from openviking.storage.errors import ResourceBusyError
from openviking.storage.ovpack import operations
from tests.misc.test_ovpack_import_policy import _write_ovpack_with_manifest
from tests.storage.test_transfer_merge_binding import binding_fs as binding_fs
from tests.storage.test_transfer_merge_binding import indexed_fs as indexed_fs
from tests.storage.test_transfer_merge_binding import root_ctx

ROOT = "viking://resources/demo"
OLD_FILES = {
    "a.md": b"original body",
    "old-only.txt": b"must survive failed overwrite",
    ".abstract.md": b"original abstract",
    ".hidden/control.json": b'{"owner":"original"}',
}


async def seed_target(fs, backend):
    ctx = root_ctx()
    for name, data in OLD_FILES.items():
        await fs.write_file_bytes(ROOT + "/" + name, data, ctx=ctx)
    for name in ("a.md", "old-only.txt"):
        await backend.upsert(
            {
                "id": ROOT + "/" + name,
                "uri": ROOT + "/" + name,
                "level": 2,
                "vector": [0.1, 0.2, 0.3, 0.4],
                "sparse_vector": {"1": 0.5},
                "abstract": "original abstract",
                "tags": '["original"]',
                "search_tags": ["source=original"],
                "account_id": ctx.account_id,
            },
            ctx=ctx,
        )
    records, _ = await backend._scan_uri_transfer_scope(
        ctx, ROOT, recursive=True, include_full_records=True
    )
    return records


async def assert_original(fs, backend, records):
    for name, data in OLD_FILES.items():
        assert await fs.read_file_bytes(ROOT + "/" + name, ctx=root_ctx()) == data
    assert not await fs.exists(ROOT + "/new-only.txt", ctx=root_ctx())
    restored, _ = await backend._scan_uri_transfer_scope(
        root_ctx(), ROOT, recursive=True, include_full_records=True
    )
    assert sorted(restored, key=lambda r: r["id"]) == sorted(records, key=lambda r: r["id"])
    # The lease must be released even after failure or cancellation.
    lease = await fs._async_agfs.pathlock_acquire_tree(fs._uri_to_path(ROOT, ctx=root_ctx()))
    await fs._async_agfs.pathlock_release(lease)


async def make_package(fs, tmp_path, bundle):
    files = {".abstract.md": "new abstract", "a.md": "new body", "new-only.txt": "new"}
    if not bundle:
        archive = tmp_path / "demo.ovpack"
        _write_ovpack_with_manifest(archive, "demo", files)
        return str(archive), operations.import_ovpack
    source = "viking://resources/incoming/demo"
    for name, data in files.items():
        await fs.write_file_bytes(source + "/" + name, data.encode(), ctx=root_ctx())
    directory = tmp_path / "bundle"
    manifest = await operations.export_ovpack_bundle(
        fs, source, root_ctx(), max_part_size=1, output_dir=str(directory)
    )
    assert manifest["total_parts"] >= 2
    return str(directory), operations.import_ovpack_bundle


@pytest.mark.asyncio
@pytest.mark.parametrize("bundle", [False, True])
@pytest.mark.parametrize("failure", ["write", "cancel", "vector"])
async def test_overwrite_restores_complete_original(
    indexed_fs, tmp_path, monkeypatch, bundle, failure
):
    fs, backend = indexed_fs
    path, import_fn = await make_package(fs, tmp_path, bundle)
    records = await seed_target(fs, backend)
    enqueue = AsyncMock()
    monkeypatch.setattr(operations, "_enqueue_direct_vectorization", enqueue)
    on_write = AsyncMock()
    if failure == "vector":
        monkeypatch.setattr(
            operations, "choose_vector_restore_action", AsyncMock(return_value="restore")
        )

        async def fail_restore(*args, **kwargs):
            await backend.upsert(
                {"uri": ROOT + "/new-only.txt", "level": 2, "vector": [1.0] * 4},
                ctx=root_ctx(),
            )
            raise OSError("injected vector restore failure")

        monkeypatch.setattr(operations, "restore_vector_snapshot_from_zip", fail_restore)
    else:
        write = fs.write_file_bytes
        writes = 0

        async def fail_write(uri, data, **kwargs):
            nonlocal writes
            if uri.startswith(ROOT + "/"):
                writes += 1
                if writes == 2:
                    if failure == "cancel":
                        raise asyncio.CancelledError()
                    raise OSError("injected second file write failure")
            return await write(uri, data, **kwargs)

        monkeypatch.setattr(fs, "write_file_bytes", fail_write)
    error = asyncio.CancelledError if failure == "cancel" else OSError
    with pytest.raises(error):
        await import_fn(
            fs,
            path,
            "viking://resources",
            root_ctx(),
            on_conflict="overwrite",
            vector_store=backend,
            vector_mode="recompute",
            on_write=on_write,
        )
    await assert_original(fs, backend, records)
    enqueue.assert_not_awaited()
    assert on_write.await_args_list == [((ROOT, False), {})]


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["scan", "copy", "recovery_write"])
async def test_backup_failure_never_deletes_original(indexed_fs, tmp_path, monkeypatch, failure):
    fs, backend = indexed_fs
    path, import_fn = await make_package(fs, tmp_path, False)
    records = await seed_target(fs, backend)
    remove = AsyncMock(wraps=fs.rm)
    monkeypatch.setattr(fs, "rm", remove)
    if failure == "scan":
        scan = backend._scan_uri_transfer_scope

        async def fail_scan(*args, **kwargs):
            raise OSError("injected incomplete index backup")

        monkeypatch.setattr(backend, "_scan_uri_transfer_scope", fail_scan)
    elif failure == "copy":
        monkeypatch.setattr(fs._async_agfs, "cp", AsyncMock(side_effect=OSError("backup full")))
    else:
        monkeypatch.setattr(fs, "write_file_bytes", AsyncMock(side_effect=OSError("backup full")))
    with pytest.raises(OSError):
        await import_fn(
            fs,
            path,
            "viking://resources",
            root_ctx(),
            on_conflict="overwrite",
            vector_store=backend,
            vector_mode="recompute",
        )
    remove.assert_not_awaited()
    if failure == "scan":
        monkeypatch.setattr(backend, "_scan_uri_transfer_scope", scan)
    await assert_original(fs, backend, records)


@pytest.mark.asyncio
@pytest.mark.parametrize("bundle", [False, True])
async def test_success_commits_replacement_before_vectorization(
    indexed_fs, tmp_path, monkeypatch, bundle
):
    fs, backend = indexed_fs
    path, import_fn = await make_package(fs, tmp_path, bundle)
    await seed_target(fs, backend)
    recoveries = []
    create_temp = fs.create_temp_uri

    def capture_temp(**kwargs):
        uri = create_temp(**kwargs)
        recoveries.append(uri)
        return uri

    monkeypatch.setattr(fs, "create_temp_uri", capture_temp)

    async def enqueue(*args, **kwargs):
        assert await fs.read_file_bytes(ROOT + "/a.md", ctx=root_ctx()) == b"new body"
        assert await fs.read_file_bytes(ROOT + "/new-only.txt", ctx=root_ctx()) == b"new"
        assert not await fs.exists(ROOT + "/old-only.txt", ctx=root_ctx())
        lease = await fs._async_agfs.pathlock_acquire_tree(fs._uri_to_path(ROOT, ctx=root_ctx()))
        await fs._async_agfs.pathlock_release(lease)

    vectorization = AsyncMock(side_effect=enqueue)
    monkeypatch.setattr(operations, "_enqueue_direct_vectorization", vectorization)
    await import_fn(
        fs,
        path,
        "viking://resources",
        root_ctx(),
        on_conflict="overwrite",
        vector_store=backend,
        vector_mode="recompute",
    )
    assert vectorization.await_count >= 1
    assert not await fs.exists(ROOT + "/.hidden/control.json", ctx=root_ctx())
    assert len(recoveries) == 1
    assert not await fs.exists(recoveries[0], ctx=root_ctx())


@pytest.mark.asyncio
async def test_failed_rollback_retains_files_and_full_vector_recovery(
    indexed_fs, tmp_path, monkeypatch
):
    fs, backend = indexed_fs
    path, import_fn = await make_package(fs, tmp_path, False)
    records = await seed_target(fs, backend)
    recovery = fs.create_temp_uri(ctx=root_ctx())
    monkeypatch.setattr(fs, "create_temp_uri", lambda **kwargs: recovery)
    copy = fs._async_agfs.cp
    write = fs.write_file_bytes
    copies = 0

    async def fail_rollback_copy(*args, **kwargs):
        nonlocal copies
        copies += 1
        if copies == 2:
            raise OSError("disk remains full")
        return await copy(*args, **kwargs)

    async def fail_import(uri, data, **kwargs):
        if uri == ROOT + "/a.md":
            raise OSError("disk full")
        return await write(uri, data, **kwargs)

    monkeypatch.setattr(fs._async_agfs, "cp", fail_rollback_copy)
    monkeypatch.setattr(fs, "write_file_bytes", fail_import)
    with pytest.raises(RuntimeError, match="Recovery data retained at") as exc:
        await import_fn(
            fs,
            path,
            "viking://resources",
            root_ctx(),
            on_conflict="overwrite",
            vector_store=backend,
            vector_mode="recompute",
        )
    assert recovery in str(exc.value)
    for name, data in OLD_FILES.items():
        assert await fs.read_file_bytes(recovery + "/files/" + name, ctx=root_ctx()) == data
    assert (
        json.loads(await fs.read_file_bytes(recovery + "/vectors.json", ctx=root_ctx())) == records
    )


@pytest.mark.asyncio
async def test_delete_failure_after_vector_and_file_removal_is_recovered(
    indexed_fs, tmp_path, monkeypatch
):
    fs, backend = indexed_fs
    path, import_fn = await make_package(fs, tmp_path, False)
    records = await seed_target(fs, backend)
    remove = fs.rm

    async def fail_delete(*args, **kwargs):
        await remove(*args, **kwargs)
        raise OSError("delete failed after mutation")

    monkeypatch.setattr(fs, "rm", fail_delete)
    with pytest.raises(OSError, match="delete failed"):
        await import_fn(
            fs,
            path,
            "viking://resources",
            root_ctx(),
            on_conflict="overwrite",
            vector_mode="recompute",
        )
    # Also exercises fallback to the filesystem's index store.
    await assert_original(fs, backend, records)


@pytest.mark.asyncio
async def test_repeated_task_cancellation_waits_for_rollback(indexed_fs, tmp_path, monkeypatch):
    fs, backend = indexed_fs
    path, import_fn = await make_package(fs, tmp_path, False)
    records = await seed_target(fs, backend)
    writing = asyncio.Event()
    rolling_back = asyncio.Event()
    finish_rollback = asyncio.Event()
    write = fs.write_file_bytes
    copy = fs._async_agfs.cp

    async def block_write(uri, data, **kwargs):
        await write(uri, data, **kwargs)
        if uri == ROOT + "/a.md":
            writing.set()
            await asyncio.Event().wait()

    async def block_rollback(src, dst, **kwargs):
        if dst == fs._uri_to_path(ROOT, ctx=root_ctx()):
            rolling_back.set()
            await finish_rollback.wait()
        return await copy(src, dst, **kwargs)

    monkeypatch.setattr(fs, "write_file_bytes", block_write)
    monkeypatch.setattr(fs._async_agfs, "cp", block_rollback)
    task = asyncio.create_task(
        import_fn(
            fs,
            path,
            "viking://resources",
            root_ctx(),
            on_conflict="overwrite",
            vector_store=backend,
            vector_mode="recompute",
        )
    )
    try:
        await asyncio.wait_for(writing.wait(), timeout=5)
        task.cancel()
        await asyncio.wait_for(rolling_back.wait(), timeout=5)
        task.cancel()
    finally:
        finish_rollback.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    await assert_original(fs, backend, records)


@pytest.mark.asyncio
async def test_overwrite_without_index_store_recovers_files(binding_fs, tmp_path, monkeypatch):
    fs = binding_fs
    path, import_fn = await make_package(fs, tmp_path, False)
    await fs.write_file_bytes(ROOT + "/old-only.txt", b"original", ctx=root_ctx())
    write = fs.write_file_bytes

    async def fail_write(uri, data, **kwargs):
        if uri == ROOT + "/a.md":
            raise OSError("write failed")
        return await write(uri, data, **kwargs)

    monkeypatch.setattr(fs, "write_file_bytes", fail_write)
    with pytest.raises(OSError):
        await import_fn(
            fs,
            path,
            "viking://resources",
            root_ctx(),
            on_conflict="overwrite",
            vector_mode="recompute",
        )
    assert await fs.read_file_bytes(ROOT + "/old-only.txt", ctx=root_ctx()) == b"original"
    assert not await fs.exists(ROOT + "/.abstract.md", ctx=root_ctx())


@pytest.mark.asyncio
async def test_busy_target_fails_before_mutation(indexed_fs, tmp_path, monkeypatch):
    fs, backend = indexed_fs
    path, import_fn = await make_package(fs, tmp_path, False)
    records = await seed_target(fs, backend)
    remove = AsyncMock(wraps=fs.rm)
    monkeypatch.setattr(fs, "rm", remove)
    lease = await fs._async_agfs.pathlock_acquire_tree(fs._uri_to_path(ROOT, ctx=root_ctx()))
    try:
        with pytest.raises(ResourceBusyError):
            await import_fn(
                fs,
                path,
                "viking://resources",
                root_ctx(),
                on_conflict="overwrite",
                vector_store=backend,
                vector_mode="recompute",
            )
    finally:
        await fs._async_agfs.pathlock_release(lease)
    remove.assert_not_awaited()
    await assert_original(fs, backend, records)
