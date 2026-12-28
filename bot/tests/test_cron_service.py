import json
from pathlib import Path
from unittest.mock import Mock

import pytest
from vikingbot.cron.service import CronService
from vikingbot.cron.types import CronJob, CronSchedule, CronStore


def _service(path: Path) -> CronService:
    service = CronService(path)
    service._store = CronStore(jobs=[CronJob(id="new", name="new")])
    return service


def test_save_store_keeps_existing_file_when_write_is_interrupted(tmp_path, monkeypatch):
    path = tmp_path / "cron.json"
    original_data = {"version": 1, "jobs": []}
    path.write_text(json.dumps(original_data))
    original_write_text = Path.write_text

    def interrupted_write(self, data, *args, **kwargs):
        original_write_text(self, data[:10], *args, **kwargs)
        raise OSError("simulated interruption")

    monkeypatch.setattr(Path, "write_text", interrupted_write)

    with pytest.raises(OSError, match="simulated interruption"):
        _service(path)._save_store()

    assert json.loads(path.read_text()) == original_data
    assert not list(tmp_path.glob(".cron.json.*.tmp"))


@pytest.mark.parametrize("operation", ["write_text", "replace"])
def test_failed_removal_is_not_committed_by_next_save(tmp_path, monkeypatch, operation):
    path = tmp_path / "cron.json"
    service = CronService(path)
    service._store = CronStore(
        jobs=[CronJob(id="new", name="new"), CronJob(id="other", name="other")]
    )
    service._save_store()
    before = path.read_bytes()

    def fail(self, *args, **kwargs):
        raise OSError("simulated save failure")

    with monkeypatch.context() as patch:
        patch.setattr(Path, operation, fail)
        with pytest.raises(OSError, match="simulated save failure"):
            service.remove_job("new")

    assert path.read_bytes() == before
    assert not list(tmp_path.glob(".cron.json.*.tmp"))
    assert service.list_jobs() == CronService(path).list_jobs()
    assert service.enable_job("other", enabled=False) is not None
    assert [job.id for job in CronService(path).list_jobs()] == ["new"]
    assert service.remove_job("new") is True
    assert CronService(path).list_jobs() == []


def test_removal_does_not_try_to_unlink_after_successful_replace(tmp_path, monkeypatch):
    path = tmp_path / "cron.json"
    service = _service(path)
    service._save_store()

    def unexpected_unlink(self, *args, **kwargs):
        raise PermissionError("cleanup after commit")

    with monkeypatch.context() as patch:
        patch.setattr(Path, "unlink", unexpected_unlink)
        assert service.remove_job("new") is True

    assert service.list_jobs() == CronService(path).list_jobs() == []


@pytest.mark.parametrize("operation", ["write_text", "replace"])
def test_failed_add_then_retry_saves_only_one_job(tmp_path, monkeypatch, operation):
    path = tmp_path / "cron.json"
    service = CronService(path)
    session = Mock()
    session.model_dump_json.return_value = "{}"
    schedule = CronSchedule(kind="every", every_ms=60_000)

    with monkeypatch.context() as patch:
        patch.setattr(Path, operation, Mock(side_effect=OSError("save failed")))
        with pytest.raises(OSError, match="save failed"):
            service.add_job("A", schedule, "test", session)

    assert not path.exists()
    assert not list(tmp_path.glob(".cron.json.*.tmp"))
    assert service.list_jobs(include_disabled=True) == []
    job = service.add_job("A", schedule, "test", session)
    assert CronService(path).list_jobs(include_disabled=True) == [job]


@pytest.mark.parametrize("enabled", [True, False])
@pytest.mark.parametrize("operation", ["write_text", "replace"])
def test_failed_toggle_does_not_leak_into_next_save(tmp_path, monkeypatch, operation, enabled):
    path = tmp_path / "cron.json"
    service = _service(path)
    job = service.list_jobs()[0]
    job.schedule = CronSchedule(kind="every", every_ms=60_000)
    job.enabled = not enabled
    job.state.next_run_at_ms = None if enabled else 12345
    service._store.jobs.append(CronJob(id="other", name="other"))
    service._save_store()
    before = path.read_bytes()
    expected = CronService(path).list_jobs(include_disabled=True)[0]

    with monkeypatch.context() as patch:
        patch.setattr(Path, operation, Mock(side_effect=OSError("save failed")))
        with pytest.raises(OSError, match="save failed"):
            service.enable_job(job.id, enabled)

    assert path.read_bytes() == before
    assert job == expected
    assert service.list_jobs(include_disabled=True)[0] is job
    assert service.remove_job("other")
    assert CronService(path).list_jobs(include_disabled=True) == [expected]
    assert service.enable_job(job.id, enabled) is job
    assert CronService(path).list_jobs(include_disabled=True)[0].enabled is enabled
