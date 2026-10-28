from __future__ import annotations

import errno
import json
from pathlib import Path

import httpx
import pytest
from test_dataset_service_cancellation import app_for, case, payload, terminal

from openviking.session.train.components import dataset_service
from openviking.session.train.components.dataset_service import RolloutExecutionStore
from openviking.session.train.domain import Rollout


@pytest.mark.asyncio
@pytest.mark.parametrize("workers", [None, 1])
async def test_disk_full_reports_terminal_failure_instead_of_stale_running(monkeypatch, workers):
    class SuccessExecutor:
        async def execute(self, cases, policy_set, context):
            return [
                Rollout(case=cases[0], messages=[], policy_snapshot_id=context.policy_snapshot_id)
            ]

    app = app_for(SuccessExecutor(), workers)
    write = dataset_service._atomic_write_json

    def disk_full(path, data):
        if path.parent.name in {"completed", "failed"}:
            raise OSError(errno.ENOSPC, "No space left on device")
        write(path, data)

    monkeypatch.setattr(dataset_service, "_atomic_write_json", disk_full)
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client:
            response = await client.post("/v1/rollouts/execute", json=payload())
            execution_id = response.json()["execution_id"]
            failed = await terminal(client, execution_id)
            assert failed["status"] == "failed"
            assert "No space left on device" in failed["error"]
            assert not app.state.rollout_tasks and not app.state.rollout_controls
            health = (await client.get("/health")).json()
            assert health["rollout_executions"] == {"running": 0, "completed": 0, "failed": 1}

            # Persist the same error after space is available; it must not become running again.
            monkeypatch.setattr(dataset_service, "_atomic_write_json", write)
            await app.state.rollout_executions.mark_failed(execution_id, failed["error"])
            store = RolloutExecutionStore(spool_dir=app.state.rollout_executions.spool_dir)
            restored = await store.get(execution_id)
            assert restored.status == "failed"
            assert restored.error == failed["error"]
            assert await store.count_by_status() == health["rollout_executions"]
    finally:
        await app.router.shutdown()


@pytest.mark.asyncio
async def test_unpersisted_failure_is_redacted_and_cleared_after_recovery(tmp_path, monkeypatch):
    store = RolloutExecutionStore(spool_dir=tmp_path)
    execution = await store.create(case_name=case().name)
    write = dataset_service._atomic_write_json

    def disk_full(path, data):
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(dataset_service, "_atomic_write_json", disk_full)
    with pytest.raises(OSError, match="No space left"):
        await store.mark_failed(execution.execution_id, "api_key=secret-key")
    failed = await store.get(execution.execution_id)
    assert failed.status == "failed"
    assert "secret-key" not in failed.error
    assert failed.rollout is None

    monkeypatch.setattr(dataset_service, "_atomic_write_json", write)
    await store.mark_completed(
        execution.execution_id, Rollout(case=case(), messages=[], policy_snapshot_id="test")
    )
    assert (await store.get(execution.execution_id)).status == "completed"
    assert await store.count_by_status() == {"running": 0, "completed": 1, "failed": 0}
    assert not store._unpersisted_failures


@pytest.mark.parametrize("stage", ["write", "rename"])
def test_atomic_write_cleans_partial_file_without_losing_previous_result(
    tmp_path, monkeypatch, stage
):
    path = tmp_path / "result.json"
    path.write_text('{"old": true}')

    if stage == "write":

        def fail_dump(data, fh, **kwargs):
            fh.write('{"partial":')
            raise OSError(errno.ENOSPC, "No space left on device")

        monkeypatch.setattr(json, "dump", fail_dump)
    else:

        def fail_replace(self, target):
            raise OSError(errno.ENOSPC, "No space left on device")

        monkeypatch.setattr(Path, "replace", fail_replace)

    with pytest.raises(OSError, match="No space left"):
        dataset_service._atomic_write_json(path, {"new": True})
    assert json.loads(path.read_text()) == {"old": True}
    assert not path.with_suffix(".json.tmp").exists()
