# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Portable JSONL mounts for subtree export/import."""

import asyncio
import json
import zipfile
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.service.mcp.service import MCPService
from openviking.service.pack.service import PackService
from openviking.storage.live_context_mount_store import SQLiteLiveContextMountStore
from openviking.storage.ovpack import operations
from openviking.storage.ovpack.backup_files import LIVE_CONTEXT_PATH, read_backup_files
from openviking.storage.ovpack.format import sha256_hex
from openviking.storage.ovpack.live_context import parse_mounts, serialize_mounts
from openviking_cli.exceptions import ConflictError, InvalidArgumentError
from openviking_cli.session.user_id import UserIdentifier
from tests.misc.test_ovpack_full_dump import mount_record
from tests.misc.test_ovpack_import_policy import account_pack
from tests.storage.test_transfer_merge_binding import binding_fs as binding_fs

CTX = RequestContext(UserIdentifier("acct", "alice"), Role.ROOT)
SOURCE = "viking://resources/demo"
PARENT = "viking://resources/imported"
TARGET = f"{PARENT}/demo"
CONTENT = b"---\nnot valid live context frontmatter\n---\n" + b"x" * 900


@pytest.fixture
def pack(binding_fs, tmp_path, monkeypatch):
    monkeypatch.setattr(operations, "_enqueue_direct_vectorization", AsyncMock())
    monkeypatch.setattr(MCPService, "_tool", AsyncMock(side_effect=AssertionError("tool lookup")))
    return PackService(binding_fs, mount_store=SQLiteLiveContextMountStore(tmp_path / "mounts.db"))


async def export(pack, tmp_path, bundle):
    path = tmp_path / ("bundle" if bundle else "demo.ovpack")
    if bundle:
        await pack.export_ovpack_bundle(SOURCE, CTX, output_dir=str(path), max_part_size=1500)
    else:
        await pack.export_ovpack(SOURCE, str(path), CTX)
    return path


async def apply(pack, path, bundle, **kwargs):
    method = pack.import_ovpack_bundle if bundle else pack.import_ovpack
    return await method(str(path), PARENT, CTX, vector_mode="recompute", **kwargs)


def rewrite_metadata(path, bundle, raw, *, integrity=True, part_index=0):
    """Change metadata while retaining all unrelated archive integrity checks."""
    if bundle:
        manifest_path = path / "manifest.json"
        bundle_manifest = json.loads(manifest_path.read_bytes())
        part = bundle_manifest["parts"][part_index]
        archive = path / part["filename"]
    else:
        archive = path
    with zipfile.ZipFile(archive) as zf:
        files = {name: zf.read(name) for name in zf.namelist()}
    key = "demo/_ovpack/manifest.json"
    manifest = json.loads(files[key])
    files[f"demo/_ovpack/{LIVE_CONTEXT_PATH}"] = raw
    if integrity:
        manifest["backup_files"] = [
            {"path": LIVE_CONTEXT_PATH, "size": len(raw), "sha256": sha256_hex(raw)}
        ]
    files[key] = json.dumps(manifest).encode()
    with zipfile.ZipFile(archive, "w") as zf:
        for name, content in files.items():
            zf.writestr(name, content)
    if bundle:
        part.update(size=archive.stat().st_size, sha256=sha256_hex(archive.read_bytes()))
        manifest_path.write_text(json.dumps(bundle_manifest))


@pytest.mark.parametrize("bundle", [False, True])
async def test_export_import_preserves_records_and_updates_identical_files(pack, tmp_path, bundle):
    fs, store = pack._viking_fs, pack._mount_store
    record = replace(mount_record(f"{SOURCE}/z.md"), user_id="former-member")
    await fs.write_file_bytes(record.node_uri, CONTENT, ctx=CTX)
    await fs.write_file_bytes(f"{SOURCE}/ordinary.md", CONTENT, ctx=CTX)
    await store.upsert(record, CTX)
    for uri in (f"{SOURCE}/orphan.md", "viking://resources/outside/node.md"):
        await store.upsert(replace(record, node_uri=uri), CTX)
    foreign = RequestContext(UserIdentifier("foreign", "alice"), Role.ROOT)
    await store.upsert(replace(record, input_revision="foreign"), foreign)
    path = await export(pack, tmp_path, bundle)

    archives = sorted(path.glob("*.ovpack")) if bundle else [path]
    if bundle:
        assert len(archives) > 1
    for index, archive in enumerate(archives):
        with zipfile.ZipFile(archive) as zf:
            manifest = json.loads(zf.read("demo/_ovpack/manifest.json"))
            assert all("live_context_mount" not in entry for entry in manifest["entries"])
            files = read_backup_files(zf, "demo", manifest)
            if index == 0:
                assert set(files) == {LIVE_CONTEXT_PATH}
                assert parse_mounts(files[LIVE_CONTEXT_PATH]) == [record]
            else:
                assert files is None
    # Account backup uses the same serialized record, including historical fields.
    backup = account_pack(fs, tmp_path / "backup", mount_store=store)
    metadata = await backup._backup_metadata(CTX)
    backup_files = await metadata.snapshot()
    assert serialize_mounts([record]) in backup_files[LIVE_CONTEXT_PATH]

    imported = replace(record, node_uri=f"{TARGET}/z.md")
    await fs.write_file_bytes(imported.node_uri, CONTENT, ctx=CTX)
    await store.upsert(replace(imported, user_id="old-target", input_revision="old"), CTX)
    ordinary = replace(imported, node_uri=f"{TARGET}/ordinary.md")
    await fs.write_file_bytes(ordinary.node_uri, CONTENT, ctx=CTX)
    await store.upsert(ordinary, CTX)
    stale = replace(
        imported,
        node_uri=f"{TARGET}/stale.md",
        tool_uri="viking://user/bob/tools/test/tool.json",
        user_id="bob",
    )
    await fs.write_file_bytes(stale.node_uri, b"old", ctx=CTX)
    await store.upsert(stale, CTX)
    orphan = replace(stale, node_uri=f"{TARGET}/orphan.md")
    await store.upsert(orphan, CTX)
    sibling = replace(stale, node_uri=f"{PARENT}/sibling.md")
    await store.upsert(sibling, CTX)

    write = AsyncMock(wraps=fs.write_file_bytes)
    fs.write_file_bytes = write
    assert await apply(pack, path, bundle, on_conflict="overwrite") == TARGET
    write.assert_not_awaited()
    assert await store.get(imported.node_uri, CTX) == imported
    for removed in (ordinary, stale, orphan):
        assert await store.get(removed.node_uri, CTX) is None
    assert await store.get(sibling.node_uri, CTX) == sibling
    assert await fs.read_file_bytes(imported.node_uri, ctx=CTX) == CONTENT


@pytest.mark.parametrize("bundle", [False, True])
@pytest.mark.parametrize(
    "error", ["checksum", "duplicate", "outside", "missing", "private", "json"]
)
async def test_invalid_metadata_fails_before_any_write(pack, tmp_path, bundle, error):
    record = mount_record(f"{SOURCE}/live.md")
    await pack._viking_fs.write_file_bytes(record.node_uri, CONTENT, ctx=CTX)
    await pack._mount_store.upsert(record, CTX)
    path = await export(pack, tmp_path, bundle)
    raw = serialize_mounts([record])
    if error == "checksum":
        raw += b" "
    elif error == "duplicate":
        raw *= 2
    elif error in {"outside", "missing"}:
        uri = "viking://resources/other/live.md" if error == "outside" else f"{SOURCE}/absent.md"
        raw = serialize_mounts([replace(record, node_uri=uri)])
    elif error == "private":
        raw = serialize_mounts(
            [replace(record, tool_uri="viking://user/bob/tools/test/tool.json", user_id="bob")]
        )
    else:
        raw = b"not-json\n"
    rewrite_metadata(path, bundle, raw, integrity=error != "checksum")
    on_write = AsyncMock()
    with pytest.raises(InvalidArgumentError):
        await apply(pack, path, bundle, on_write=on_write)
    on_write.assert_not_awaited()
    assert not await pack._viking_fs.exists(TARGET, ctx=CTX)
    assert await pack._mount_store.snapshot(CTX) == [record]


async def test_metadata_only_in_first_part(pack, tmp_path):
    record = mount_record(f"{SOURCE}/z.md")
    for name in ("a.md", "z.md"):
        await pack._viking_fs.write_file_bytes(f"{SOURCE}/{name}", CONTENT, ctx=CTX)
    await pack._mount_store.upsert(record, CTX)
    path = await export(pack, tmp_path, True)
    rewrite_metadata(path, True, b"", part_index=1)
    with pytest.raises(InvalidArgumentError, match="first part"):
        await apply(pack, path, True)
    assert not await pack._viking_fs.exists(TARGET, ctx=CTX)


@pytest.mark.parametrize("fault", [OSError, asyncio.CancelledError])
async def test_file_failure_restores_previous_record(pack, tmp_path, monkeypatch, fault):
    record = mount_record(f"{SOURCE}/live.md")
    await pack._viking_fs.write_file_bytes(record.node_uri, CONTENT, ctx=CTX)
    await pack._mount_store.upsert(record, CTX)
    path = await export(pack, tmp_path, False)
    previous = replace(
        record, node_uri=f"{TARGET}/live.md", user_id="previous", input_revision="old"
    )
    await pack._mount_store.upsert(previous, CTX)
    monkeypatch.setattr(pack._viking_fs, "write_file_bytes", AsyncMock(side_effect=fault("write")))
    with pytest.raises(fault):
        await apply(pack, path, False)
    assert await pack._mount_store.get(previous.node_uri, CTX) == previous


@pytest.mark.parametrize("action", ["skip", "fail"])
async def test_conflict_preserves_mounts(pack, tmp_path, action):
    record = mount_record(f"{SOURCE}/live.md")
    fs, store = pack._viking_fs, pack._mount_store
    await fs.write_file_bytes(record.node_uri, CONTENT, ctx=CTX)
    await store.upsert(record, CTX)
    path = await export(pack, tmp_path, False)
    previous = replace(record, node_uri=f"{TARGET}/live.md", input_revision="old")
    await fs.write_file_bytes(previous.node_uri, b"old", ctx=CTX)
    await store.upsert(previous, CTX)
    if action == "skip":
        await apply(pack, path, False, on_conflict=action)
    else:
        with pytest.raises(ConflictError):
            await apply(pack, path, False, on_conflict=action)
    assert await store.get(previous.node_uri, CTX) == previous
    assert await fs.read_file_bytes(previous.node_uri, ctx=CTX) == b"old"
