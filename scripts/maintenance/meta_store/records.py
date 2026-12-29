# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Copy Watch and Compile records, verifying the public SQLite read paths."""

from functools import partial
from pathlib import Path

from openviking.resource.watch_store_file import normalize_file_schedule
from openviking.resource.watch_store_sqlite import SQLiteWatchStore
from openviking.resource.watch_types import WatchTask
from openviking.service.compile.store_sql import _config_values
from openviking.service.compile.store_sqlite import SQLiteCompileStore
from openviking.service.compile.targets import STATE_FIELDS, CompileStateStore
from scripts.maintenance.meta_store import MigrationError
from scripts.maintenance.task_store.migrate_file_to_sqlite import SourceReader


async def migrate_watches(
    root: Path, reader: SourceReader, store: SQLiteWatchStore, *, existing: bool
) -> dict[str, int]:
    # FileWatchStore uses a single document under the default root identity.
    path = root / "default/resources/.watch_tasks.json"
    if not path.exists():
        path = path.with_suffix(".json.bak")
    items = (await reader.read_json(path, "default"))["tasks"] if path.is_file() else []
    seen = set()
    for item in items:
        if item.get("deleted"):
            continue
        if not item.get("task_id") or item["task_id"] in seen:
            raise MigrationError("Missing or duplicate Watch task ID")
        seen.add(item["task_id"])
        for key in ("auth_state", "connector_states", "source_checkpoint"):
            if item.get(key) is not None and not isinstance(item[key], dict):
                raise MigrationError("Invalid private Watch state")
        task = WatchTask.from_dict({**item, "run_source_checkpoint_version": None})
        normalize_file_schedule(task)
        # The SQL adapter stores instants as Unix timestamps and returns local datetimes.
        for field in ("created_at", "last_execution_time", "next_execution_time"):
            value = getattr(task, field)
            if value is not None and value.tzinfo is not None:
                setattr(task, field, value.astimezone().replace(tzinfo=None))
        if not existing:
            await store.create_task(task)
        # Compare decrypted records. Re-encryption uses a fresh nonce each time.
        saved = await store.get_task(task.task_id)
        if saved != task:
            raise MigrationError("Watch readback mismatch")
    return {store._tasks.name: len(seen)}


async def migrate_compile(
    root: Path, reader: SourceReader, store: SQLiteCompileStore
) -> dict[str, int]:
    configs = runs = 0
    for folder in sorted(root.glob("*/_system/compile/tasks/*/*")):
        if not folder.is_dir() or folder.name.startswith("."):
            continue
        account = folder.relative_to(root).parts[0]
        user = folder.parent.name
        name = CompileStateStore._segment_name(folder.name)
        if name is None:
            raise MigrationError("Unrecognized Compile directory")
        record = await reader.read_json(folder / "state.json", account)
        record.setdefault("exclude", [])
        record.setdefault("last_task_id", None)
        record.setdefault("last_task_status", None)
        if record.keys() != STATE_FIELDS or (
            record["auto_update"] and record["update_schedule"] is None
        ):
            raise MigrationError("Unexpected Compile configuration fields")
        # create_config replaces creation time and updated_by. Use the same SQL
        # conversion but retain the original File publication metadata.
        key = store._key(account, user, name)
        values = {**key, **_config_values(record, user)}
        if not await store._sql_runtime.run(partial(store._insert, store._configs, values)):
            raise MigrationError("Duplicate Compile configuration")
        saved = [entry async for entry in store.list_configs(account, user, name)]
        if saved != [(account, name, record)]:
            raise MigrationError("Compile configuration mismatch")
        configs += 1
        for path in sorted((folder / "runs").glob("*.json")):
            run = await reader.read_json(path, account)
            if run["task_id"] != path.stem or not await store.create_run(account, user, name, run):
                raise MigrationError("Invalid or duplicate Compile run")
            saved_runs = await store.list_runs(account, user, name, task_id=path.stem)
            if len(saved_runs) != 1 or any(
                saved_runs[0][k] != v for k, v in run.items() if k != "meta"
            ):
                raise MigrationError("Compile run mismatch")
            if any(saved_runs[0]["meta"].get(k) != v for k, v in run["meta"].items()):
                raise MigrationError("Compile run metadata mismatch")
            runs += 1
    return {store._configs.name: configs, store._runs.name: runs}
