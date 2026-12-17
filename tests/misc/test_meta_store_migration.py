# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Offline migration tests using actual File layouts and SQLite backends."""

import base64
import hashlib
import json
import sqlite3
import subprocess
import sys
from contextlib import AsyncExitStack, closing
from pathlib import Path

import pytest
from argon2 import PasswordHasher

from openviking.resource.watch_types import WatchTask
from openviking.server.account_stores.sqlite import SQLiteAccountStore
from openviking.server.api_keys.key_mgr import generate_api_key
from openviking.server.config import load_server_config
from openviking.service.compile.targets import CompileStateStore, new_record
from openviking_cli.utils.config.open_viking_config import OpenVikingConfig
from scripts.maintenance.meta_store.migrate_file_to_sqlite import migrate


def write(path: Path, payload):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload))


@pytest.fixture
def source(tmp_path):
    data = tmp_path / "viking"
    system = data / "acme/_system"
    write(
        data / "_system/accounts.json",
        {"accounts": {"acme": {"created_at": "2025-04-01T00:00:00Z"}}},
    )
    write(
        system / "users.json",
        {
            "users": {
                "alice": {"role": "admin", "key": "original-user-token"},
                "bob": {"role": "user"},
            }
        },
    )
    write(system / "groups.json", {"groups": {"team": {"members": ["alice", "bob"]}}})
    watch = WatchTask(
        task_id="watch-1",
        account_id="acme",
        user_id="alice",
        path="https://example.org",
        to_uri="viking://resources/docs",
        auth_state={"key": "watch-secret"},
        source_checkpoint={"seq": 3},
    )
    write(data / "default/resources/.watch_tasks.json", {"tasks": [watch.to_storage_dict()]})
    folder = system / "compile/tasks/alice" / CompileStateStore._name_segment("中文")
    record = new_record(
        {"from": ["viking://resources/docs"], "to": "viking://resources/out", "skill": "wiki"},
        {"owner_user_id": "alice"},
    )
    record.update(updated_by="bob", task_first_create_time=123.5)
    write(folder / "state.json", record)
    task_id = "cmp_" + "1" * 32
    write(
        folder / "runs" / f"{task_id}.json",
        {
            "task_id": task_id,
            "actor": "alice",
            "status": "completed",
            "created_at": 124.0,
            "started_at": 125.0,
            "finished_at": 126.0,
            "params": {},
            "result": {"ok": True},
            "error": None,
            "meta": {"trigger": "manual", "noop_reason": "no_changes"},
        },
    )
    write(
        system / "tasks/alice/t1.json",
        {
            "task_id": "t1",
            "task_type": "add_resource",
            "status": "pending",
            "created_at": 100.0,
            "execution_events": {
                "items": [
                    {
                        "seq": 1,
                        "recorded_at": "2025-01-01T00:00:00Z",
                        "kind": "status",
                        "status": "pending",
                    }
                ]
            },
        },
    )
    queue = tmp_path / "_system/queue/queue.db"
    queue.parent.mkdir(parents=True)
    with closing(sqlite3.connect(queue)) as db:
        db.execute(
            "CREATE TABLE queue_messages(id INTEGER, queue_name TEXT, message_id TEXT, data TEXT, timestamp REAL, status TEXT)"
        )
        payload = {"task_id": "t1", "work_id": "w1", "account_id": "acme", "user_id": "alice"}
        db.execute(
            "INSERT INTO queue_messages VALUES (1, 'Semantic', 'q1', ?, 123, 'pending')",
            (json.dumps(payload),),
        )
        db.commit()
    return {
        "service_name": "migration-test",
        "storage": {
            "workspace": str(tmp_path),
            "meta_store": {
                "provider": "sqlite",
                "params": {"encryption_key": base64.b64encode(b"x" * 32).decode()},
            },
        },
    }


def databases(tmp_path):
    return {path.relative_to(tmp_path): path.read_bytes() for path in tmp_path.rglob("*.db")}


@pytest.mark.asyncio
@pytest.mark.parametrize("argon2", [False, True])
async def test_preflight_execute_rerun_and_reopen(tmp_path, source, argon2):
    key = "original-user-token"
    material = None
    if argon2:
        key = generate_api_key("acme", "alice")
        material = PasswordHasher(time_cost=1, memory_cost=1024, parallelism=2).hash(key)
        write(
            tmp_path / "viking/acme/_system/users.json",
            {
                "users": {
                    "alice": {"role": "admin", "key": material, "key_prefix": key[:8]},
                    "bob": {"role": "user", "key": "bob-original-token"},
                }
            },
        )
    originals = {p: p.read_bytes() for p in tmp_path.rglob("*.json")}
    before = databases(tmp_path)
    result = await migrate(source)
    assert result["task"]["counts"]["ov_tasks_works"] == 1
    assert databases(tmp_path) == before
    await migrate(source, execute=True)
    after = databases(tmp_path)
    assert len(after) == 5
    assert all(after[path] == data for path, data in before.items())
    assert b"original-user-token" not in after[Path("_system/accounts.db")]
    assert b"watch-secret" not in after[Path("_system/watch/watch.db")]
    result = await migrate(source, execute=True)
    assert all(item["reused"] for item in result.values())
    assert databases(tmp_path) == after
    assert all(p.read_bytes() == data for p, data in originals.items())
    assert not list(tmp_path.glob(".ov-migrate-*"))

    write(tmp_path / "ov.conf", source)
    storage = OpenVikingConfig.from_dict(source).storage
    service = source["service_name"]
    account = load_server_config(str(tmp_path / "ov.conf")).account_store
    async with AsyncExitStack() as stack:
        accounts = SQLiteAccountStore(service_name=service, params=account.params)
        tasks = storage.build_task_tracker(None, service_name=service)._store
        watch = storage.build_watch_store(service_name=service, viking_fs=None)
        compile_store = storage.build_compile_store(service)
        for store in (accounts, tasks, watch, compile_store):
            stack.push_async_callback(store.close)
            if store is watch:
                await store.initialize()
            else:
                await store.load()
        assert await accounts.verify_api_key(key) == ("acme", "alice")
        if argon2:
            assert (
                await accounts.verify_api_key(
                    material, account_id_hint="acme", user_id_hint="alice"
                )
                is None
            )
            assert await accounts.verify_api_key("bob-original-token") == ("acme", "bob")
            assert (
                await accounts.get_user_key_fingerprint("acme", "alice")
                == hashlib.sha256(material.encode()).hexdigest()
            )
            with sqlite3.connect(account.params["path"]) as db:
                assert db.execute(
                    "SELECT material FROM ov_accounts_credentials WHERE material LIKE '$argon2%'"
                ).fetchall() == [(material,)]
        assert await accounts.get_group_members("acme", "team") == ["alice", "bob"]
        assert (await watch.get_task("watch-1")).auth_state == {"key": "watch-secret"}
        assert (await tasks.get_task_with_events("t1")).execution_events
        work = await tasks.get_work("t1", "w1", account_id="acme", user_id="alice")
        assert work.state == "pending"
        record = [r async for _, _, r in compile_store.list_configs("acme", "alice", "中文")][0]
        assert record["updated_by"] == "bob" and record["task_first_create_time"] == 123.5
        runs = await compile_store.list_runs("acme", "alice", "中文")
        assert runs[0]["meta"]["noop_reason"] == "no_changes"


@pytest.mark.asyncio
async def test_changed_source_does_not_overwrite_existing_databases(tmp_path, source):
    await migrate(source, execute=True)
    before = databases(tmp_path)
    write(tmp_path / "viking/acme/_system/groups.json", {"groups": {}})
    with pytest.raises(ValueError, match="differs"):
        await migrate(source, execute=True)
    assert databases(tmp_path) == before


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "file",
    [
        "acme/_system/tasks/alice/t1.json",
        "default/resources/.watch_tasks.json",
        "acme/_system/users.json",
    ],
)
async def test_corruption_blocks_all_publication(tmp_path, source, file):
    before = databases(tmp_path)
    (tmp_path / "viking" / file).write_bytes(b"{malformed")
    with pytest.raises(ValueError):
        await migrate(source, execute=True)
    assert databases(tmp_path) == before


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "material",
    [
        "$argon2id$unavailable",
        "$argon2id$v=19$m=65537,t=3,p=2$c2FsdC1mb3ItdGVzdA$aGFzaC1mb3ItdGVzdC1vbmx5",
        "$argon2id$v=19$m=65536,t=3,p=2$!!!!!!!!!!!!!!!!!!!!!!$!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!",
    ],
)
async def test_invalid_argon2_prevents_publication(tmp_path, source, material):
    write(
        tmp_path / "viking/acme/_system/users.json",
        {"users": {"alice": {"key": material}}},
    )
    with pytest.raises(ValueError, match="Argon2"):
        await migrate(source, execute=True)
    assert len(databases(tmp_path)) == 1


@pytest.mark.asyncio
async def test_legacy_automatic_sqlite_tasks_are_preserved(tmp_path, source):
    from openviking.service.task.domain import TaskRecord
    from openviking_cli.utils.config.storage_config import StorageConfig

    task_folder = tmp_path / "viking/acme/_system/tasks"
    (task_folder / "alice/t1.json").unlink()
    (task_folder / "alice").rmdir()
    task_folder.rmdir()
    storage = StorageConfig(workspace=str(tmp_path), task_store={"provider": "sqlite"})
    store = storage.build_task_tracker(None, service_name=source["service_name"])._store
    await store.load()
    try:
        await store.create(
            TaskRecord(task_id="existing", task_type="compile", account_id="acme", user_id="alice")
        )
    finally:
        await store.close()
    path = tmp_path / "task_store/tasks.db"
    original = path.read_bytes()
    result = await migrate(source, execute=True)
    assert result["task"]["reused"]
    assert result["task"]["counts"]["ov_tasks"] == 1
    assert path.read_bytes() == original


@pytest.mark.asyncio
async def test_failed_publication_rolls_back_only_this_attempt(tmp_path, source, monkeypatch):
    import os

    link = os.link

    def racing_write(stage, target):
        if target.name == "watch.db":
            target.write_bytes(b"other writer")
        link(stage, target)

    monkeypatch.setattr(os, "link", racing_write)
    with pytest.raises(FileExistsError):
        await migrate(source, execute=True)
    assert not (tmp_path / "_system/accounts.db").exists()
    assert (tmp_path / "_system/watch/watch.db").read_bytes() == b"other writer"
    assert not (tmp_path / "compile_store/compile.db").exists()


@pytest.mark.asyncio
async def test_watch_key_mismatch_fails_without_overwrite(tmp_path, source):
    await migrate(source, execute=True)
    original = databases(tmp_path)
    source["storage"]["meta_store"]["params"]["encryption_key"] = base64.b64encode(
        b"y" * 32
    ).decode()
    with pytest.raises(ValueError, match="watch"):
        await migrate(source, execute=True)
    assert databases(tmp_path) == original


@pytest.mark.asyncio
async def test_missing_queue_requires_explicit_opt_out(tmp_path, source):
    (tmp_path / "_system/queue/queue.db").unlink()
    with pytest.raises(ValueError, match="skip-queue-works"):
        await migrate(source, execute=True)
    assert databases(tmp_path) == {}
    result = await migrate(source, execute=True, skip_queue_works=True)
    assert result["task"]["counts"]["ov_tasks_works"] == 0


@pytest.mark.asyncio
async def test_account_deletion_and_watch_backup(tmp_path, source):
    system = tmp_path / "viking/acme/_system"
    deletion = {"task_id": "del-1", "owner_account_id": "acme", "owner_user_id": "alice"}
    write(
        system / "users.json",
        {"users": {"alice": {"role": "admin"}, "bob": {"role": "user", "deletion": deletion}}},
    )
    watch = tmp_path / "viking/default/resources/.watch_tasks.json"
    watch.rename(watch.with_suffix(".json.bak"))
    result = await migrate(source, execute=True)
    assert sum(result["watch"]["counts"].values()) == 1
    accounts = SQLiteAccountStore(
        service_name=source["service_name"], params={"path": str(tmp_path / "_system/accounts.db")}
    )
    await accounts.load()
    try:
        assert await accounts.get_deletion("acme", "bob") == deletion
    finally:
        await accounts.close()


@pytest.mark.parametrize("argon2", [False, True])
def test_cli_result_and_redacted_failure(tmp_path, source, argon2):
    if argon2:
        write(
            tmp_path / "viking/acme/_system/users.json",
            {"users": {"alice": {"key": "$argon2id$secret-material"}}},
        )
    path = tmp_path / "candidate.conf"
    write(path, source)
    before = databases(tmp_path)
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "scripts.maintenance.meta_store.migrate_file_to_sqlite",
            "--config",
            str(path),
        ],
        cwd=Path(__file__).resolve().parents[2],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == (1 if argon2 else 0)
    if argon2:
        assert result.stdout == "" and "Argon2" in result.stderr
    else:
        assert json.loads(result.stdout)["stores"]["task"]["counts"]["ov_tasks_works"] == 1
    assert databases(tmp_path) == before
    assert "secret-material" not in result.stderr + result.stdout
    assert (
        source["storage"]["meta_store"]["params"]["encryption_key"]
        not in result.stderr + result.stdout
    )


@pytest.mark.asyncio
async def test_wrong_empty_workspace_cannot_publish(tmp_path, source):
    empty = tmp_path / "wrong-workspace"
    empty.mkdir()
    source["storage"]["workspace"] = str(empty)
    with pytest.raises(ValueError, match="No metadata"):
        await migrate(source, execute=True, skip_queue_works=True)
    assert databases(empty) == {}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("section", "settings", "message"),
    [
        ("storage", {"task_store": {"provider": "file"}}, "separate store"),
        ("server", {"account_store": {"provider": "file"}}, "account policy"),
        ("server", {"account_store": {"params": {"read_only": True}}}, "read_only"),
    ],
)
async def test_candidate_rejects_incompatible_stores(tmp_path, source, section, settings, message):
    source.setdefault(section, {}).update(settings)
    with pytest.raises(ValueError, match=message):
        await migrate(source, execute=True)
    assert len(databases(tmp_path)) == 1
