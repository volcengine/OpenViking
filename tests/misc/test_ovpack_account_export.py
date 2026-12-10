# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Account OVPack portability, authorization, batching, and HTTP/task contracts."""

import asyncio
import json
import random
import string
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
import pytest_asyncio

from openviking.server.identity import RequestContext, Role
from openviking.server.store_assembly import build_api_key_manager
from openviking.service.pack_service import PackService
from openviking.storage.ovpack import operations
from openviking.storage.ovpack.accounts import (
    validate_account_snapshot,
)
from openviking.storage.ovpack.format import sha256_hex
from openviking.storage.ovpack.operations import _PartArchiveBuilder, _write_bundle_archive
from openviking_cli.exceptions import (
    ConflictError,
    FailedPreconditionError,
    InvalidArgumentError,
    PermissionDeniedError,
    UnimplementedError,
)
from openviking_cli.session.user_id import UserIdentifier
from tests.misc.test_ovpack_import_policy import FakeBackupVikingFS, FakeExportVikingFS
from tests.server.account_store_fakes import InMemoryAGFS
from tests.storage import test_transfer_merge_binding as transfer_fixtures

binding_fs = transfer_fixtures.binding_fs
indexed_fs = transfer_fixtures.indexed_fs
MANIFEST = "openviking-backup/_ovpack/manifest.json"


def context(account="default", user="operator", role=Role.ADMIN):
    return RequestContext(user=UserIdentifier(account, user), role=role)


@pytest.fixture
def registry_fs():
    return SimpleNamespace(agfs=InMemoryAGFS())


@pytest_asyncio.fixture
async def manager(registry_fs):
    mgr = build_api_key_manager(root_key="root-secret", viking_fs=registry_fs)
    await mgr.load()
    await mgr.register_user("default", "operator", Role.ADMIN)
    yield mgr
    await mgr.close()


async def seed_registry(mgr):
    await mgr.register_user("default", "userA", Role.ADMIN)
    await mgr.register_user("default", "reader", Role.USER)
    await mgr.create_group("default", "team")
    await mgr.add_group_members("default", "team", ["userA", "reader"])
    await mgr.create_group("default", "empty")
    await mgr.set_frozen_file("default", "reader", "settings/locked.md", True)


def pack_service(fs, mgr, backend=None):
    service = PackService(fs, vector_store=backend)
    service.set_account_manager(mgr)
    return service


async def account_archive(service, directory, bundle=False):
    if bundle:
        directory = directory / "bundle"
        await service.backup_ovpack_bundle(
            context(), backup_type="account", max_part_size=1600, output_dir=str(directory)
        )
        return str(directory / "manifest.json")
    return await service.backup_ovpack(
        str(directory / "account.ovpack"), context(), backup_type="account"
    )


@pytest.mark.parametrize(
    "snapshot",
    [
        {},
        {"version": 2, "account_id": "default", "users": [], "groups": []},
        {"version": 1, "account_id": "default", "users": {}, "groups": []},
        {
            "version": 1,
            "account_id": "default",
            "users": [],
            "groups": [{"group_id": "g", "members": ["missing"]}],
        },
    ],
)
def test_invalid_export_snapshot(snapshot):
    with pytest.raises(InvalidArgumentError):
        validate_account_snapshot(snapshot)


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["size", "finalize", "cancel"])
async def test_failed_backup_preserves_previous_archive(manager, tmp_path, monkeypatch, failure):
    service = pack_service(None, manager)
    path = await account_archive(service, tmp_path)
    original = Path(path).read_bytes()
    await seed_registry(manager)
    error = InvalidArgumentError
    if failure == "size":
        service.max_single_file_bytes = 1
    else:
        error = RuntimeError if failure == "finalize" else asyncio.CancelledError
        monkeypatch.setattr(_PartArchiveBuilder, "finalize", AsyncMock(side_effect=error()))
    with pytest.raises(error):
        await service.backup_ovpack(path, context(), backup_type="account")
    assert Path(path).read_bytes() == original
    assert sorted(p.name for p in tmp_path.iterdir()) == ["account.ovpack"]


@pytest.mark.asyncio
async def test_bundle_rejects_overwrite_and_preserves_backup(manager, tmp_path, monkeypatch):
    await seed_registry(manager)
    service = pack_service(None, manager)
    archive = await account_archive(service, tmp_path, bundle=True)
    directory = Path(archive).parent
    original = {path.name: path.read_bytes() for path in directory.iterdir()}
    assert len(original) >= 2  # Manifest and account fragments.
    await manager.register_user("default", "new-user", Role.USER)
    with monkeypatch.context() as patch:
        open_part = Mock()
        patch.setattr(_PartArchiveBuilder, "__init__", open_part)
        with pytest.raises(ConflictError, match="Choose a new directory"):
            await account_archive(service, tmp_path, bundle=True)
        open_part.assert_not_called()
    assert {path.name: path.read_bytes() for path in directory.iterdir()} == original


@pytest.mark.asyncio
@pytest.mark.parametrize("existing", ["directory", "file", "symlink"])
async def test_bundle_rejects_existing_output_path(manager, tmp_path, existing):
    directory = tmp_path / "bundle"
    if existing == "directory":
        directory.mkdir()
        (directory / "keep.txt").write_bytes(b"existing file")
    elif existing == "file":
        directory.write_bytes(b"existing file")
    else:
        directory.symlink_to(tmp_path, target_is_directory=True)
    with pytest.raises(ConflictError, match="Choose a new directory"):
        await pack_service(None, manager).backup_ovpack_bundle(
            context(), backup_type="account", output_dir=str(directory)
        )
    if existing == "directory":
        assert {path.name: path.read_bytes() for path in directory.iterdir()} == {
            "keep.txt": b"existing file"
        }
    elif existing == "file":
        assert directory.read_bytes() == b"existing file"
    else:
        assert directory.is_symlink()
        assert list(tmp_path.iterdir()) == [directory]


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["account", "data", "export"])
async def test_bundle_accepts_precreated_empty_directory(manager, tmp_path, operation):
    directory = tmp_path / "bundle"
    directory.mkdir()
    service = pack_service(FakeBackupVikingFS(), manager)
    if operation == "export":
        service = pack_service(FakeExportVikingFS(), manager)
        manifest = await service.export_ovpack_bundle(
            "viking://resources/demo", context(), output_dir=str(directory)
        )
    else:
        manifest = await service.backup_ovpack_bundle(
            context(), backup_type=operation, output_dir=str(directory)
        )
    assert (directory / "manifest.json").is_file()
    assert len(list(directory.iterdir())) == manifest["total_parts"] + 1


@pytest.mark.asyncio
@pytest.mark.parametrize("precreated", [False, True])
@pytest.mark.parametrize(
    "failure", ["write", "finalize", "cancel", "callback", "publish", "manifest", "vectors"]
)
async def test_failed_bundle_cleans_artifacts_and_allows_retry(
    manager, tmp_path, monkeypatch, precreated, failure
):
    directory = tmp_path / "bundle"
    if precreated:
        directory.mkdir()
    service = pack_service(FakeBackupVikingFS(), manager)
    error = asyncio.CancelledError if failure == "cancel" else OSError
    backup_type = "data" if failure == "vectors" else "account"
    kwargs = {}
    with monkeypatch.context() as patch:
        if failure == "write":
            add = _PartArchiveBuilder.add_account

            def fail_write(builder, chunk):
                add(builder, chunk)
                raise OSError("disk write failed")

            patch.setattr(_PartArchiveBuilder, "add_account", fail_write)
        elif failure in {"finalize", "cancel"}:
            patch.setattr(
                _PartArchiveBuilder, "finalize", AsyncMock(side_effect=error("finalize failed"))
            )
        elif failure == "callback":
            kwargs["on_part_ready"] = AsyncMock(side_effect=OSError("callback failed"))
        elif failure == "publish":
            replace = operations.os.replace

            def fail_publish(source, target):
                if Path(target) == directory / "manifest.json":
                    raise OSError("manifest publication failed")
                return replace(source, target)

            patch.setattr(operations.os, "replace", fail_publish)
        elif failure == "manifest":
            import builtins

            original_open = builtins.open

            def fail_manifest(path, mode="r", *args, **kw):
                if str(path).endswith("/manifest.json") and mode == "wb":
                    raise OSError("manifest write failed")
                return original_open(path, mode, *args, **kw)

            patch.setattr(builtins, "open", fail_manifest)
        else:
            kwargs["include_vectors"] = True
            patch.setattr(
                operations,
                "ensure_dense_snapshot_supported",
                AsyncMock(side_effect=OSError("vector validation failed")),
            )
        with pytest.raises(error):
            await service.backup_ovpack_bundle(
                context(), backup_type=backup_type, output_dir=str(directory), **kwargs
            )
    if precreated:
        assert directory.is_dir()
        assert list(directory.iterdir()) == []
    else:
        assert not directory.exists()
    manifest = await service.backup_ovpack_bundle(
        context(), backup_type=backup_type, output_dir=str(directory)
    )
    assert len(list(directory.iterdir())) == manifest["total_parts"] + 1


@pytest.mark.asyncio
@pytest.mark.parametrize("bundle", [False, True])
async def test_restore_reads_manifest_once_and_validates_type_in_operations(
    manager, tmp_path, monkeypatch, bundle
):
    service = pack_service(None, manager)
    path = await account_archive(service, tmp_path, bundle)
    name = "parse_bundle_manifest" if bundle else "read_manifest"
    reader = Mock(wraps=getattr(operations, name))
    validation = Mock(side_effect=InvalidArgumentError("type validation reached"))
    monkeypatch.setattr(operations, name, reader)
    monkeypatch.setattr(operations, "restore_type", validation)
    opened = Mock(wraps=zipfile.ZipFile)
    if not bundle:
        monkeypatch.setattr(zipfile, "ZipFile", opened)
    method = service.restore_ovpack_bundle if bundle else service.restore_ovpack
    with pytest.raises(InvalidArgumentError, match="type validation reached"):
        await method(path, context())
    assert reader.call_count == validation.call_count == 1
    if not bundle:
        assert opened.call_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("bundle", [False, True])
@pytest.mark.parametrize("missing", [False, True])
async def test_restore_preserves_operations_error_order(manager, tmp_path, bundle, missing):
    path = tmp_path / ("manifest.json" if bundle else "bad.ovpack")
    if not missing:
        path.write_bytes(b"invalid archive")
    method = (
        pack_service(None, manager).restore_ovpack_bundle
        if bundle
        else pack_service(None, manager).restore_ovpack
    )
    error = FileNotFoundError if missing else InvalidArgumentError
    message = "File not found" if missing else "on_conflict"
    with pytest.raises(error, match=message):
        await method(str(path), context(), on_conflict="invalid")


@pytest.mark.asyncio
@pytest.mark.parametrize("precreated", [False, True])
async def test_concurrent_bundle_backups_claim_output_directory_once(manager, tmp_path, precreated):
    if precreated:
        (tmp_path / "bundle").mkdir()
    service = pack_service(None, manager)
    results = await asyncio.gather(
        account_archive(service, tmp_path, bundle=True),
        account_archive(service, tmp_path, bundle=True),
        return_exceptions=True,
    )
    archives = [result for result in results if isinstance(result, str)]
    assert len(archives) == 1
    assert sum(isinstance(result, ConflictError) for result in results) == 1


@pytest.mark.asyncio
async def test_backup_creates_parent_and_replaces_completed_archive(manager, tmp_path):
    service = pack_service(None, manager)
    directory = tmp_path / "new"
    path = await account_archive(service, directory)
    original = Path(path).read_bytes()
    await seed_registry(manager)
    assert await service.backup_ovpack(path, context(), backup_type="account") == path
    assert Path(path).read_bytes() != original


@pytest.mark.asyncio
@pytest.mark.parametrize("large_record", [False, True])
@pytest.mark.parametrize("local_output", [False, True])
async def test_account_bundle_resplits_actual_zip_and_preserves_bytes(
    tmp_path, monkeypatch, large_record, local_output
):
    rng = random.Random(42)
    records = [
        json.dumps(
            {"name": "账号", "value": "".join(rng.choices(string.ascii_letters, k=length))},
            ensure_ascii=False,
        ).encode()
        + b"\n"
        for length in ([20000] if large_record else [200] * 100)
    ]
    payload = b"".join(records)
    source = tmp_path / "account.jsonl"
    source.write_bytes(payload)
    directory = tmp_path / "bundle"
    published = []
    candidates = []
    original_add_account = _PartArchiveBuilder.add_account

    def add_account(builder, chunk):
        candidates.append(chunk)
        original_add_account(builder, chunk)

    monkeypatch.setattr(_PartArchiveBuilder, "add_account", add_account)

    async def ready(record, path):
        published.append((record, Path(path).read_bytes()))

    async def entries():
        if False:
            yield

    manifest = await _write_bundle_archive(
        None,
        "viking://",
        "openviking-backup",
        entries(),
        context(),
        None,
        None,
        account_path=str(source),
        backup_type="account",
        package_type="backup",
        max_part_size=4096,
        output_dir=str(directory) if local_output else None,
        on_part_ready=ready,
    )
    fragments = []
    for part, archive_bytes in published:
        path = tmp_path / part["filename"]
        path.write_bytes(archive_bytes)
        assert path.stat().st_size == part["size"] <= 4096
        assert sha256_hex(path.read_bytes()) == part["sha256"]
        with zipfile.ZipFile(path) as archive:
            fragment = archive.read("openviking-backup/_ovpack/account.jsonl")
            part_manifest = json.loads(archive.read(MANIFEST))
            assert part_manifest["account"] == {
                "size": len(fragment),
                "sha256": sha256_hex(fragment),
            }
            fragments.append(fragment)
    assert len(fragments) > 1
    assert b"".join(fragments) == payload
    if large_record:
        assert len(candidates) > len(published)  # Oversized candidates were rebuilt.
    else:
        assert 4096 * 0.8 <= len(candidates[0]) < 4096 * 0.8 + len(records[0])
        assert all(fragment.endswith(b"\n") for fragment in fragments)
        assert all(fragment.decode("utf-8") for fragment in fragments)
    assert manifest["account"] == {"size": len(payload), "sha256": sha256_hex(payload)}
    assert manifest["max_part_size"] == 4096
    assert [record for record, _ in published] == manifest["parts"]
    assert all(len(archive_bytes) <= 4096 for _, archive_bytes in published)
    if local_output:
        assert len(list(directory.glob("*.ovpack"))) == manifest["total_parts"]


@pytest.mark.asyncio
async def test_account_bundle_rejects_limit_below_zip_overhead(manager, tmp_path):
    directory = tmp_path / "bundle"
    with pytest.raises(InvalidArgumentError, match="too small"):
        await pack_service(None, manager).backup_ovpack_bundle(
            context(), backup_type="account", max_part_size=128, output_dir=str(directory)
        )
    assert not directory.exists()
    await pack_service(None, manager).backup_ovpack_bundle(
        context(), backup_type="account", output_dir=str(directory)
    )
    assert (directory / "manifest.json").is_file()


@pytest.mark.asyncio
@pytest.mark.parametrize("bundle", [False, True])
async def test_account_export_contains_registry_without_credentials_or_data(
    manager, tmp_path, bundle
):
    await seed_registry(manager)
    service = pack_service(None, manager)
    path = await account_archive(service, tmp_path, bundle)
    if bundle:
        manifest = json.loads(Path(path).read_bytes())
        archives = [Path(path).parent / part["filename"] for part in manifest["parts"]]
    else:
        archives = [Path(path)]
    payload = bytearray()
    for archive in archives:
        with zipfile.ZipFile(archive) as zf:
            manifest = json.loads(zf.read(MANIFEST))
            assert manifest["type"] == "account"
            assert manifest["scopes"] == []
            assert manifest["index"]["records"]["count"] == 0
            assert not any(
                "/files/" in item.filename and not item.is_dir() for item in zf.infolist()
            )
            payload.extend(zf.read("openviking-backup/_ovpack/account.jsonl"))
    records = [json.loads(line) for line in payload.splitlines()]
    assert records[0] == {"kind": "openviking.account", "version": 1, "account_id": "default"}
    users = [record for record in records if record.get("type") == "user"]
    assert [user["user_id"] for user in users] == ["operator", "reader", "userA"]
    assert [record for record in records if record.get("type") == "group"] == [
        {"type": "group", "group_id": "empty"},
        {"type": "group", "group_id": "team"},
    ]
    assert [record["user_id"] for record in records if record.get("type") == "membership"] == [
        "reader",
        "userA",
    ]
    assert users[1]["frozen_files"] == ["viking://user/reader/settings/locked.md"]
    assert b"root-secret" not in payload
    assert b"api_key" not in payload


@pytest.mark.asyncio
@pytest.mark.parametrize("bundle", [False, True])
async def test_account_backup_requires_admin_store_and_rejects_vector_options(
    manager, tmp_path, bundle
):
    service = pack_service(None, manager)
    operation = service.backup_ovpack_bundle if bundle else service.backup_ovpack
    kwargs = (
        {"output_dir": str(tmp_path / "bundle")}
        if bundle
        else {"to": str(tmp_path / "account.ovpack")}
    )
    with pytest.raises(PermissionDeniedError):
        await operation(ctx=context(role=Role.USER), backup_type="account", **kwargs)
    with pytest.raises(InvalidArgumentError, match="include_vectors"):
        await operation(ctx=context(), backup_type="account", include_vectors=False, **kwargs)
    service.set_account_manager(None)
    with pytest.raises(FailedPreconditionError, match="configured account store"):
        await operation(ctx=context(), backup_type="account", **kwargs)


@pytest.mark.asyncio
@pytest.mark.parametrize("bundle", [False, True])
async def test_account_restore_is_explicitly_unsupported_before_restore_feature(
    manager, tmp_path, bundle
):
    service = pack_service(None, manager)
    path = await account_archive(service, tmp_path, bundle)
    operation = service.restore_ovpack_bundle if bundle else service.restore_ovpack
    with pytest.raises(UnimplementedError, match="account restore is not implemented"):
        await operation(path, context())
