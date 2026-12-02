import asyncio
import os

import pytest

from openviking.pyagfs import AGFSNotFoundError, AsyncAGFSClient
from openviking.utils.agfs_utils import RagfsBindingConfig, create_agfs_client
from openviking_cli.utils.config.agfs_config import AGFSConfig


@pytest.mark.asyncio
@pytest.mark.skipif(os.name != "posix", reason="versioned LocalFS requires Unix namespace locking")
@pytest.mark.parametrize("encrypted", [False, True])
async def test_versioned_local_file_is_a_coherent_cas_snapshot(tmp_path, encrypted):
    client = create_agfs_client(
        RagfsBindingConfig(
            agfs=AGFSConfig(path=str(tmp_path), backend="local"),
            root_key=b"k" * 32 if encrypted else None,
            provider_type=1 if encrypted else None,
        )
    )
    agfs = AsyncAGFSClient(client)
    path = "/local/atomic/_system/tasks_bucketed/running/user/task.json"
    try:
        await agfs.ensure_parent_dirs(path)
        with pytest.raises(AGFSNotFoundError):
            await agfs.read_versioned(path)
        assert not await agfs.remove_versioned(path, b"not-a-version")
        assert not await agfs.write_atomic(path, b"missing", expected_version=b"not-a-version")

        assert (
            sum(
                await asyncio.gather(
                    *(
                        agfs.write_atomic(path, b"long original task body", create_only=True)
                        for _ in range(8)
                    )
                )
            )
            == 1
        )
        original = await agfs.read_versioned(path)
        assert original["data"] == b"long original task body"
        assert isinstance(original["version"], bytes) and original["version"]
        contents = next(tmp_path.rglob("task.json")).read_bytes()
        assert (contents == original["data"]) is not encrypted

        contenders = [str(index).encode() for index in range(8)]
        won = await asyncio.gather(
            *(
                agfs.write_atomic(path, body, expected_version=original["version"])
                for body in contenders
            )
        )
        assert sum(won) == 1
        winner = await agfs.read_versioned(path)
        assert winner["data"] == contenders[won.index(True)]
        assert not await agfs.remove_versioned(path, original["version"])

        assert await agfs.write_atomic(path, winner["data"])
        assert not await agfs.remove_versioned(path, winner["version"])
        assert await agfs.remove_versioned(path, (await agfs.read_versioned(path))["version"])
        with pytest.raises(AGFSNotFoundError):
            await agfs.read_versioned(path)
    finally:
        client.close()


@pytest.mark.asyncio
async def test_regular_stage_like_filename_remains_visible(tmp_path):
    client = create_agfs_client(
        RagfsBindingConfig(agfs=AGFSConfig(path=str(tmp_path), backend="local"))
    )
    agfs = AsyncAGFSClient(client)
    name = ".ragfs.atomic.pre-existing-user-file"
    path = f"/local/atomic/{name}"
    try:
        await agfs.ensure_parent_dirs(path)
        await agfs.write(path, b"ordinary file", auto_pathlock=False)
        assert name in {entry["name"] for entry in await agfs.ls("/local/atomic")}
    finally:
        client.close()


@pytest.mark.asyncio
async def test_legacy_rename_cannot_be_deleted_by_stale_versioned_remove(tmp_path):
    import sys
    import time

    if sys.platform != "linux":
        pytest.skip("deterministic race uses Linux /proc/self/fdinfo")

    client = create_agfs_client(
        RagfsBindingConfig(agfs=AGFSConfig(path=str(tmp_path), backend="local"))
    )
    agfs = AsyncAGFSClient(client)
    target = "/local/atomic/task.json"
    replacement = "/local/atomic/replacement.json"
    try:
        await agfs.ensure_parent_dirs(target)
        await agfs.write(target, b"a" * (64 * 1024 * 1024), auto_pathlock=False)
        await agfs.write(replacement, b"replacement", auto_pathlock=False)
        snapshot = await agfs.read_versioned(target)
        inode = next(tmp_path.rglob("task.json")).stat().st_ino

        def wait_until_compare_reads_target():
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                for fd in os.listdir("/proc/self/fd"):
                    try:
                        if os.stat(f"/proc/self/fd/{fd}").st_ino != inode:
                            continue
                        with open(f"/proc/self/fdinfo/{fd}") as info:
                            if int(info.readline().split()[1]) > 0:
                                return True
                    except FileNotFoundError:
                        continue
                time.sleep(0.001)
            return False

        deletion = asyncio.create_task(agfs.remove_versioned(target, snapshot["version"]))
        try:
            assert await asyncio.to_thread(wait_until_compare_reads_target)
            await agfs.mv(replacement, target, auto_pathlock=False)
        finally:
            await deletion
        try:
            data = await agfs.read(target)
        except AGFSNotFoundError:
            data = None
        assert data == b"replacement"
    finally:
        client.close()


@pytest.mark.asyncio
async def test_recover_directory_removals_is_noop_for_absent_status_parent(tmp_path):
    client = create_agfs_client(
        RagfsBindingConfig(agfs=AGFSConfig(path=str(tmp_path), backend="local"))
    )
    try:
        agfs = AsyncAGFSClient(client)
        path = "/local/tenant/_system/tasks_bucketed/completed"
        assert await agfs.recover_directory_removals(path) == 0
    finally:
        client.close()
