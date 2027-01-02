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
@pytest.mark.parametrize("edit", ["add", "remove", "disable"])
def test_failed_edit_is_not_kept_in_memory(tmp_path, monkeypatch, operation, edit):
    path = tmp_path / "cron.json"
    service = CronService(path)
    schedule = CronSchedule(kind="every", every_ms=60_000)
    session = Mock(model_dump_json=Mock(return_value="{}"))
    job = service.add_job("kept", schedule, "test", session)
    before = path.read_bytes()

    with monkeypatch.context() as patch:
        patch.setattr(Path, operation, Mock(side_effect=OSError("save failed")))
        with pytest.raises(OSError, match="save failed"):
            if edit == "add":
                service.add_job("new", schedule, "test", session)
            elif edit == "remove":
                service.remove_job(job.id)
            else:
                service.enable_job(job.id, enabled=False)

    assert path.read_bytes() == before
    assert not list(tmp_path.glob(".cron.json.*.tmp"))
    on_disk = CronService(path).list_jobs(include_disabled=True)
    assert service.list_jobs(include_disabled=True) == on_disk


def test_successful_save_does_not_unlink_the_replaced_file(tmp_path, monkeypatch):
    path = tmp_path / "cron.json"
    service = _service(path)
    monkeypatch.setattr(Path, "unlink", Mock(side_effect=PermissionError("cleanup")))
    assert service.remove_job("new") is True
    assert CronService(path).list_jobs() == []
