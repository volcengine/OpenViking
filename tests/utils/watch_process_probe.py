# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Bounded subprocess probe used only by Watch persistence tests."""

import asyncio
import json
import sys
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

from openviking.resource.watch_manager import WatchManager
from openviking.resource.watch_runtime import WatchRuntime
from openviking.resource.watch_store_file import FileWatchStore
from openviking.resource.watch_store_mysql import MySQLWatchStore
from openviking.resource.watch_store_postgres import PostgresWatchStore
from openviking.resource.watch_store_sqlite import SQLiteWatchStore
from openviking.resource.watch_types import WatchRunResult, WatchTask
from openviking.service.task_store import PersistentTaskStore
from openviking.service.task_tracker import TaskTracker
from tests.utils.watch_fixtures import local_viking_fs

TARGET = "viking://resources/probe"
OWNER = {"account_id": "default", "user_id": "default"}


async def main():
    mode, material = sys.argv[1:3]
    if mode in {"mysql", "postgres", "sqlite"}:
        config = json.loads(material)
        cls = {
            "mysql": MySQLWatchStore,
            "postgres": PostgresWatchStore,
            "sqlite": SQLiteWatchStore,
        }[mode]
        store = cls(service_name=config["service_name"], params=config["params"])
        await store.initialize()
        try:
            operation = config.get("operation", "claim")
            if operation == "inspect":
                state = await store.get_state(config["watch_id"])
                candidate = await store.get_candidate(config["watch_id"])
                return {
                    "current_run_id": state.current_run_id,
                    "run_started_at": state.run_started_at,
                    "connector": candidate.connector,
                    "running": [run.task_id for run in await store.running()],
                    "overlap": await store.has_running_overlap(
                        state.task.account_id, [state.task.to_uri + "/sibling"]
                    ),
                    "due": [candidate.task_id for candidate in await store.due_candidates(10)],
                    "won": await store.begin_run(candidate, manual=True) is not None,
                }
            if operation == "settle":
                settled = await store.finish_run(
                    config["watch_id"],
                    config["run_id"],
                    WatchRunResult(status="completed"),
                    started_at=config.get("started_at"),
                )
                return {"settled": settled}
            candidate = await store.get_candidate(config["watch_id"])
            run = (
                await store.begin_run(candidate, manual=config.get("manual", False))
                if candidate
                else None
            )
            return {"won": run is not None}
        finally:
            await store.close()

    root = Path(material)
    fs = local_viking_fs(root / "agfs")
    tracker = TaskTracker(PersistentTaskStore(fs._async_agfs))
    seen = []

    async def refresh(**kwargs):
        task = await tracker.create("add_resource", resource_id=TARGET, **OWNER)
        seen.append(task.task_id)
        await kwargs["on_task_created"](task)
        if mode == "run":
            await tracker.complete(task.task_id, {"root_uri": TARGET}, **OWNER)
        return {"status": "success", "task_id": task.task_id}

    service = WatchManager(
        FileWatchStore(fs),
        viking_fs=fs,
        tracker=tracker,
        resource_service=SimpleNamespace(refresh_resource=refresh, _connector=None),
    )
    await service.initialize()
    if mode == "seed":
        await fs.mkdir(TARGET, exist_ok=True)
        task = WatchTask(
            path="https://example.org/probe",
            to_uri=TARGET,
            watch_interval=1,
            created_at=datetime.now() - timedelta(minutes=5),
        )
        task.next_execution_time = task.calculate_next_execution_time()
        await service.store.create_task(task)
        receipt = await service.trigger(task.task_id)
        result = {"watch_id": task.task_id, "task_id": receipt.task_id}
    else:
        tasks = await service.get_all_tasks("default", "default", "root")
        state = await service.store.get_state(tasks[0].task_id)
        assert state.current_run_id is None
        runtime = WatchRuntime(service, leader_enabled=False)
        await runtime.start()
        try:
            await runtime.sweep()
            await runtime.dispatch_due()
            await asyncio.gather(*list(runtime._submissions.values()))
            await runtime.sweep()
            tasks = await service.get_all_tasks("default", "default", "root")
            state = await service.store.get_state(tasks[0].task_id)
            result = {
                "submitted": seen,
                "current_run_id": state.current_run_id,
                "last_task_id": state.task.last_task_id,
                "status": state.task.last_status,
            }
        finally:
            await runtime.stop()
    await service.close()
    return result


if __name__ == "__main__":
    print("WATCH_PROBE_RESULT " + json.dumps(asyncio.run(main())), flush=True)
