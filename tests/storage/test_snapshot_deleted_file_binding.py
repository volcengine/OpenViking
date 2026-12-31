# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Snapshot commits stay lock-free and never recreate deleted paths (#4966)."""

import os
import uuid

import pytest

from openviking.privacy.data_policy import UserDataPolicyService
from openviking.pyagfs import get_binding_client
from openviking.pyagfs.exceptions import AGFSNotFoundError
from openviking.server.identity import RequestContext, Role
from openviking.service.filesystem.service import FSService
from openviking.storage.viking_fs import VikingFS
from openviking_cli.session.user_id import UserIdentifier


@pytest.fixture(params=["filesystem", "memory", "sqlite", "postgres"])
def snapshot_binding_config(tmp_path, request):
    provider = request.param
    if provider == "postgres" and not os.environ.get("OV_TEST_PG_DSN"):
        pytest.skip("set OV_TEST_PG_DSN to a disposable PostgreSQL database")
    fs_root = tmp_path / "fs"
    fs_root.mkdir()
    config = tmp_path / "ragfs.toml"
    config.write_text(
        f'[git]\nenabled=true\nbackend="local"\n[git.local]\nbase_dir="{tmp_path / "git"}"\n'
        '[git.snapshot.log]\nprovider="none"\n'
    )
    pathlock = {"provider": provider}
    if provider == "sqlite":
        pathlock["sqlite_path"] = str(tmp_path / "pathlock.db")
    elif provider == "postgres":
        pathlock["postgres_dsn_env"] = "OV_TEST_PG_DSN"
    return {
        "git_config_path": str(config),
        "config": {"service_name": f"snapshot-{uuid.uuid4().hex}", "pathlock": pathlock},
    }, fs_root


@pytest.fixture
def snapshot_env(snapshot_binding_config):
    client_type, _ = get_binding_client()
    kwargs, fs_root = snapshot_binding_config
    client = client_type(**kwargs)
    try:
        client.mount("localfs", "/local", {"local_dir": str(fs_root)})
        yield VikingFS(agfs=client), fs_root
    finally:
        client.close()


def _ctx(role):
    return RequestContext(user=UserIdentifier("test", "alice"), role=role)


@pytest.mark.asyncio
@pytest.mark.parametrize("role", [Role.ROOT, Role.USER])
@pytest.mark.parametrize("filename", ["example.md", "extensionless"])
async def test_commit_deleted_file_stays_absent(snapshot_env, role, filename):
    vfs, fs_root = snapshot_env
    ctx = _ctx(role)
    uri = f"viking://user/alice/memories/experiences/{filename}"
    target = fs_root / f"test/user/alice/memories/experiences/{filename}"

    await vfs.write_file(uri, "original experience", ctx=ctx)
    created = await vfs.commit(message="create", paths=[uri], ctx=ctx)
    await vfs.rm(uri, ctx=ctx)
    assert not target.exists()
    entries_after_delete = sorted(p.name for p in target.parent.iterdir())

    deleted = await vfs.commit(message="record deletion", paths=[uri], ctx=ctx)
    assert not target.exists(), "snapshot locking recreated the deleted file as a directory"
    assert sorted(p.name for p in target.parent.iterdir()) == entries_after_delete
    assert deleted["result"] == "created"
    assert deleted["commit_oid"] != created["commit_oid"]
    assert await vfs.show(created["commit_oid"], path=uri, ctx=ctx) == b"original experience"
    with pytest.raises(AGFSNotFoundError):
        await vfs.show(deleted["commit_oid"], path=uri, ctx=ctx)
    repeated = await vfs.commit(message="repeat deletion", paths=[uri], ctx=ctx)
    assert repeated["result"] == "noop"
    assert not target.exists()

    await vfs.write_file(uri, "replacement", ctx=ctx)
    assert target.is_file()
    assert target.read_text() == "replacement"


@pytest.mark.asyncio
async def test_commit_deleted_directory_stays_absent(snapshot_env):
    vfs, fs_root = snapshot_env
    ctx = _ctx(Role.USER)
    directory = "viking://user/alice/memories/experiences/topic"
    child = f"{directory}/note.md"
    target = fs_root / "test/user/alice/memories/experiences/topic"

    await vfs.write_file(child, "content", ctx=ctx)
    first = await vfs.commit(message="dir", paths=[directory], ctx=ctx)
    await vfs.rm(directory, recursive=True, ctx=ctx)
    assert not target.exists()

    deleted = await vfs.commit(message="drop dir", paths=[directory], ctx=ctx)
    assert not target.exists(), "snapshot locking recreated the deleted directory"
    assert deleted["result"] == "created"
    assert await vfs.show(first["commit_oid"], path=child, ctx=ctx) == b"content"
    with pytest.raises(AGFSNotFoundError):
        await vfs.show(deleted["commit_oid"], path=child, ctx=ctx)


@pytest.mark.asyncio
async def test_commit_does_not_acquire_pathlock(snapshot_env, monkeypatch):
    vfs, _fs_root = snapshot_env
    ctx = _ctx(Role.USER)
    base = "viking://user/alice/memories/experiences"
    await vfs.write_file(f"{base}/dir/a.md", "a", ctx=ctx)
    await vfs.write_file(f"{base}/file.md", "f", ctx=ctx)
    await vfs.commit(message="seed", paths=[base], ctx=ctx)

    called = False

    async def fail_acquire(*args, **kwargs):
        nonlocal called
        called = True
        raise AssertionError("snapshot commit must not acquire PathLock")

    monkeypatch.setattr(vfs._async_agfs, "pathlock_acquire_batch", fail_acquire)
    targets = [f"{base}/dir", f"{base}/file.md", f"{base}/missing.md"]

    await vfs.commit(message="unlocked commit", paths=targets, ctx=ctx)
    assert not called
    assert not (_fs_root / "test/user/alice/memories/experiences/missing.md").exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("snapshot_binding_config", ["memory", "sqlite", "postgres"], indirect=True)
async def test_commit_does_not_block_concurrent_writer_lock(
    snapshot_env, snapshot_binding_config, monkeypatch
):
    vfs, fs_root = snapshot_env
    kwargs, _ = snapshot_binding_config
    provider = kwargs["config"]["pathlock"]["provider"]
    if provider == "memory":
        peer = vfs._async_agfs  # Memory coordinates only users of the same client.
    else:
        client_type, _ = get_binding_client()
        client = client_type(**kwargs)
        client.mount("localfs", "/local", {"local_dir": str(fs_root)})
        peer = VikingFS(agfs=client)._async_agfs

    ctx = _ctx(Role.USER)
    uri = "viking://user/alice/memories/experiences/topic"
    child_uri = f"{uri}/note.md"
    child_path = "/local/test/user/alice/memories/experiences/topic/note.md"
    await vfs.write_file(child_uri, "old content", ctx=ctx)
    run = vfs._async_agfs.run
    checked = False

    async def check_unblocked(method, *args, **kwargs):
        nonlocal checked
        if method == "git_commit":
            lease = await peer.pathlock_acquire_exact(child_path)
            await peer.pathlock_release(lease)
            checked = True
        return await run(method, *args, **kwargs)

    monkeypatch.setattr(vfs._async_agfs, "run", check_unblocked)
    result = await vfs.commit(message="commit dir", paths=[uri], ctx=ctx)
    assert checked and result["result"] == "created"


async def test_global_snapshot_shows_only_shared_changes(snapshot_env):
    vfs, fs_root = snapshot_env
    ctx = _ctx(Role.GLOBAL)
    uri = "viking://user/bob/resources"
    home = fs_root / "test/user/bob"
    (home / "resources").mkdir(parents=True)
    for name in ("shared.md", "private.md"):
        (home / "resources" / name).write_text(name)
    (home / "GLOBAL_POLICY.md").write_text(
        "---\ntype: global-access-policy\nschema_version: 1\ndefault: deny\nrules:\n"
        "  - effect: allow\n    path: resources/shared.md\n    recursive: false\n---\n"
    )
    vfs.set_data_policy_service(UserDataPolicyService(vfs))
    assert (await vfs.commit(message="snapshot", paths=[uri], ctx=ctx))["changed"] == 2
    page = await FSService(viking_fs=vfs).diff_paths([uri], from_ref=None, to_ref="main", ctx=ctx)
    assert page["changes"] == [{"uri": f"{uri}/shared.md", "change_type": "added"}]
