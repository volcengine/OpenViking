# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""AGFS Python Binding Tests for VikingFS interface with S3 backend

Tests the python binding mode of VikingFS with S3 backend (MinIO/TOS).
"""

import json
import os
import uuid
from hashlib import sha1
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.pyagfs.exceptions import AGFSNotFoundError
from openviking.server.identity import RequestContext, Role
from openviking.service.deletion import DeletionService
from openviking.storage.transfer_backups import (
    reserve_transfer_backup,
    transfer_backup_account_bucket,
)
from openviking.storage.viking_fs import VikingFS
from openviking.utils.agfs_utils import RagfsBindingConfig, create_agfs_client
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config import OPENVIKING_CONFIG_ENV
from openviking_cli.utils.config.agfs_config import AGFSConfig

CONFIG_FILE = os.getenv(OPENVIKING_CONFIG_ENV)
if not CONFIG_FILE:
    default_conf = Path(__file__).parent / "ov.conf"
    if default_conf.exists():
        CONFIG_FILE = str(default_conf)


def load_agfs_config() -> AGFSConfig:
    """Load only AGFS configuration from the config file."""
    if not CONFIG_FILE or not Path(CONFIG_FILE).exists():
        return None

    try:
        with open(CONFIG_FILE, "r") as f:
            full_config = json.load(f)

        agfs_data = full_config.get("storage", {}).get("agfs") or full_config.get("agfs")
        if not agfs_data:
            return None

        return AGFSConfig(**agfs_data)
    except Exception:
        return None


AGFS_CONF = load_agfs_config()

pytestmark = pytest.mark.skipif(
    AGFS_CONF is None or AGFS_CONF.backend != "s3",
    reason="AGFS binding client install failed or S3 configuration not available",
)


@pytest.fixture(scope="module")
def viking_fs_binding_s3_instance(tmp_path_factory):
    """Initialize VikingFS with binding mode for S3 backend."""
    config = AGFS_CONF.model_copy(update={"path": str(tmp_path_factory.mktemp("agfs-s3"))})
    client = create_agfs_client(RagfsBindingConfig(agfs=config))
    try:
        yield VikingFS(agfs=client)
    finally:
        client.close()


@pytest.fixture
def s3_writer(tmp_path):
    config = AGFS_CONF.model_copy(update={"path": str(tmp_path)})
    client = create_agfs_client(RagfsBindingConfig(agfs=config))
    try:
        yield VikingFS(agfs=client)
    finally:
        client.close()


@pytest.fixture(scope="module")
def s3_long_prefix_fs(tmp_path_factory):
    prefix = (AGFS_CONF.s3.prefix or "").rstrip("/")
    remaining = 968 - len(prefix.encode("utf-8")) - bool(prefix)
    if remaining < 64:
        pytest.skip("configured prefix leaves too little space for an isolated 968-byte prefix")
    isolated = uuid.uuid4().hex + "a" * (remaining - 32)
    suffix = "/".join(isolated[start : start + 180] for start in range(0, remaining, 180))
    suffix = suffix[:remaining]
    if suffix.endswith("/"):
        suffix = suffix[:-1] + "a"
    prefix = "/".join(filter(None, (prefix, suffix)))
    assert len(prefix.encode("utf-8")) == 968
    s3 = AGFS_CONF.s3.model_copy(update={"prefix": prefix})
    config = AGFS_CONF.model_copy(
        update={"path": str(tmp_path_factory.mktemp("agfs-s3-long-prefix")), "s3": s3}
    )
    client = create_agfs_client(RagfsBindingConfig(agfs=config))
    try:
        yield VikingFS(agfs=client), prefix
    finally:
        client.close()


def prepare_vector_phase(fs, monkeypatch, operation, error=None):
    monkeypatch.setattr(
        fs, "_prepare_vector_store_uris", AsyncMock(return_value=SimpleNamespace(has_changes=True))
    )
    method = "_copy_vector_store_uris" if operation == "cp" else "_update_vector_store_uris"
    monkeypatch.setattr(fs, method, AsyncMock(return_value=None, side_effect=error))


@pytest.mark.asyncio
class TestVikingFSBindingS3:
    """Test VikingFS operations with binding mode (S3 backend)."""

    async def test_s3_nested_directory_lifecycle_preserves_file_bytes(
        self, viking_fs_binding_s3_instance
    ):
        vfs = viking_fs_binding_s3_instance
        root_name = f"s3_binding_{uuid.uuid4().hex}"
        root = f"viking://temp/{root_name}/"
        sub_dir = f"{root}nested/deep/"
        text_uri = f"{sub_dir}note.txt"
        binary_uri = f"{sub_dir}data.bin"
        text = "Hello VikingFS S3 — 内容"
        binary = bytes(range(256))

        await vfs.mkdir(sub_dir)
        try:
            info = await vfs.stat(sub_dir)
            assert info["isDir"] and info["name"] == "deep"
            root_entries = await vfs.ls("viking://temp/")
            assert any(e["name"] == root_name and e["isDir"] for e in root_entries)

            await vfs.write(text_uri, text)
            await vfs.write(binary_uri, binary)
            tree = await vfs.tree(root, output="original")
            assert {entry["uri"] for entry in tree if not entry["isDir"]} == {text_uri, binary_uri}

            info = await vfs.stat(text_uri)
            assert info["name"] == "note.txt" and not info["isDir"]
            assert await vfs.read(text_uri) == text.encode("utf-8")
            assert await vfs.read(binary_uri) == binary

            await vfs.rm(text_uri)
            assert [entry["name"] for entry in await vfs.ls(sub_dir)] == ["data.bin"]
        finally:
            await vfs.rm(root, recursive=True)

        assert all(e["name"] != root_name for e in await vfs.ls("viking://temp/"))

    @pytest.mark.parametrize("operation", ["cp", "mv"])
    @pytest.mark.parametrize("fail_vectors", [False, True])
    async def test_merge_with_long_storage_prefix(
        self, s3_long_prefix_fs, monkeypatch, operation, fail_vectors
    ):
        fs, prefix = s3_long_prefix_fs
        account = "t" + uuid.uuid4().hex[:10]
        ctx = RequestContext(user=UserIdentifier(account, "root"), role=Role.ROOT)
        source, target = "viking://s", "viking://t"
        error = RuntimeError("vector write failed")
        prepare_vector_phase(fs, monkeypatch, operation)
        method = "_copy_vector_store_uris" if operation == "cp" else "_update_vector_store_uris"

        async def check_backup_keys(*args, **kwargs):
            agfs = fs._async_agfs
            bucket = transfer_backup_account_bucket(account)
            (job,) = await agfs.ls(bucket)
            path = f"{bucket}/{job['name']}"
            (body,) = await agfs.ls(f"{path}/d")
            body_path = f"{path}/d/{body['name']}"
            # Tree acquisition uses the exact-style sidecar in the parent.
            digest = sha1(path.encode()).hexdigest()[:16]
            lock_path = f"{bucket}/.exact.ovlock.{job['name']}.{digest}"
            for key in (body_path, lock_path):
                assert len(f"{prefix}/{key.removeprefix('/local/')}".encode()) <= 1024
            assert await agfs.read(body_path) == b"old"
            await agfs.stat(lock_path, bypass_cache=True)
            if fail_vectors:
                raise error

        monkeypatch.setattr(fs, method, check_backup_keys)
        kwargs = {"recursive": True} if operation == "cp" else {}
        try:
            await fs.write_file_bytes(f"{source}/f", b"new", ctx=ctx)
            await fs.write_file_bytes(f"{target}/f", b"old", ctx=ctx)
            if fail_vectors:
                with pytest.raises(RuntimeError) as exc_info:
                    await getattr(fs, operation)(source, target, ctx=ctx, **kwargs)
                assert exc_info.value is error
            else:
                await getattr(fs, operation)(source, target, ctx=ctx, **kwargs)
            assert await fs.read_file_bytes(f"{target}/f", ctx=ctx) == (
                b"old" if fail_vectors else b"new"
            )
        finally:
            for uri in (source, target):
                if await fs.exists(uri, ctx=ctx):
                    await fs.rm(uri, recursive=True, ctx=ctx)

    @pytest.mark.parametrize("operation", ["cp", "mv"])
    @pytest.mark.parametrize("cached_exists", [False, True])
    async def test_merge_uses_fresh_target_stat(
        self, viking_fs_binding_s3_instance, s3_writer, monkeypatch, operation, cached_exists
    ):
        fs = viking_fs_binding_s3_instance
        ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
        root = f"viking://resources/transfer-{uuid.uuid4().hex}"
        source, target = f"{root}/source", f"{root}/target"
        source_file, target_file = f"{source}/shared.bin", f"{target}/shared.bin"
        error = RuntimeError("vector write failed")
        prepare_vector_phase(fs, monkeypatch, operation, None if cached_exists else error)
        kwargs = {"recursive": True} if operation == "cp" else {}
        try:
            await fs.write_file_bytes(source_file, b"new", ctx=ctx)
            await fs.mkdir(target, ctx=ctx)
            if cached_exists:
                await fs.write_file_bytes(target_file, b"old", ctx=ctx)
                assert await fs.exists(target_file, ctx=ctx)
                await s3_writer.rm(target_file, ctx=ctx)
            else:
                assert not await fs.exists(target_file, ctx=ctx)
                await s3_writer.write_file_bytes(target_file, b"old", ctx=ctx)
            assert await fs.exists(target_file, ctx=ctx) is cached_exists

            if cached_exists:
                await getattr(fs, operation)(source, target, ctx=ctx, **kwargs)
                assert await fs.read_file_bytes(target_file, ctx=ctx) == b"new"
            else:
                with pytest.raises(RuntimeError) as exc_info:
                    await getattr(fs, operation)(source, target, ctx=ctx, **kwargs)
                assert exc_info.value is error
                assert await fs.read_file_bytes(target_file, ctx=ctx) == b"old"
        finally:
            await fs.rm(root, recursive=True, ctx=ctx)

    async def test_account_deletion_lists_retained_backups_from_other_s3_client(
        self, viking_fs_binding_s3_instance, s3_writer
    ):
        fs = viking_fs_binding_s3_instance
        reader = fs._async_agfs
        writer = s3_writer._async_agfs
        account = f"t{uuid.uuid4().hex[:10]}"
        bucket = transfer_backup_account_bucket(account)
        deletion = DeletionService(
            service=SimpleNamespace(viking_fs=fs), manager=None, service_loop=None
        )

        async def retain_backup():
            backup = await reserve_transfer_backup(writer, account, uuid.uuid4().hex)
            try:
                body = f"{backup.data_path}/file"
                await writer.ensure_parent_dirs(body, fs_ctx=backup.fs_ctx())
                await backup.write_owner(writer, account)
                await writer.write(body, b"retained original", fs_ctx=backup.fs_ctx())
            finally:
                await writer.pathlock_release(backup.lease)
            return backup.path

        # Cache the first job, then write a second job through another instance.
        first = await retain_backup()
        try:
            assert {entry["name"] for entry in await reader.ls(bucket)} == {first.rsplit("/", 1)[1]}
            second = await retain_backup()
            assert {entry["name"] for entry in await reader.ls(bucket)} == {first.rsplit("/", 1)[1]}
            await deletion._delete_account_files(account)
            for path in (first, second):
                with pytest.raises(AGFSNotFoundError):
                    await writer.stat(path, bypass_cache=True)
        finally:
            await writer.rm(bucket, recursive=True)

    @pytest.mark.parametrize("operation", ["cp", "mv"])
    @pytest.mark.parametrize("fail_vectors", [False, True])
    async def test_merge_backs_up_near_limit_keys(
        self, viking_fs_binding_s3_instance, monkeypatch, operation, fail_vectors
    ):
        fs = viking_fs_binding_s3_instance
        ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
        name = uuid.uuid4().hex[:12]
        source, target = f"viking://resources/{name}-src", f"viking://resources/{name}-dst"
        prefix = (AGFS_CONF.s3.prefix or "").strip("/")
        target_key = fs._uri_to_path(target, ctx=ctx).removeprefix("/local/")
        key_prefix = "/".join(part for part in (prefix, target_key) if part) + "/"
        available = 1024 - len(key_prefix.encode("utf-8"))
        if available < 256:
            pytest.skip("configured S3 prefix leaves too little room for the test fixture")
        # Leave room for the exact-lock sidecar, which truncates the filename it embeds.
        directories, leaf_padding = divmod(available - 128, 128)
        suffix = "/".join(["a" * 127] * directories + ["b" * (128 + leaf_padding)])
        assert len((key_prefix + suffix).encode("utf-8")) == 1024
        source_file, target_file = f"{source}/{suffix}", f"{target}/{suffix}"
        error = RuntimeError("vector write failed")
        prepare_vector_phase(fs, monkeypatch, operation, error if fail_vectors else None)
        kwargs = {"recursive": True} if operation == "cp" else {}
        try:
            await fs.write_file_bytes(source_file, b"new", ctx=ctx)
            await fs.write_file_bytes(target_file, b"old", ctx=ctx)
            if fail_vectors:
                with pytest.raises(RuntimeError) as exc_info:
                    await getattr(fs, operation)(source, target, ctx=ctx, **kwargs)
                assert exc_info.value is error
            else:
                await getattr(fs, operation)(source, target, ctx=ctx, **kwargs)
            assert await fs.read_file_bytes(target_file, ctx=ctx) == (
                b"old" if fail_vectors else b"new"
            )
        finally:
            for uri in (source, target):
                if await fs.exists(uri, ctx=ctx):
                    await fs.rm(uri, recursive=True, ctx=ctx)
