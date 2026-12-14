from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.service.compile_service import CompileService
from openviking_cli.utils.config.open_viking_config import CompileApiConfig


def test_worker_local_admission_and_transport_are_independent():
    with pytest.raises(ValueError, match="base_url"):
        CompileApiConfig(worker_local=True, base_url="https://external.invalid")
    service = CompileService(CompileApiConfig(worker_local=True), None, None)
    assert not service.capabilities(SimpleNamespace(api_key=None))["can_create"]
    assert service.capabilities(SimpleNamespace(api_key="test-user"))["can_create"]
    with pytest.raises(ValueError, match="token"):
        service.configure_local_backend("http://127.0.0.1:18790", "")
    service.configure_local_backend("http://127.0.0.1:18790", "test-token")
    assert service._client()._endpoint.local
    assert not service.capabilities(SimpleNamespace(api_key=None))["can_create"]


@pytest.mark.asyncio
async def test_worker_local_unknown_submission_is_not_replayed():
    service = CompileService(CompileApiConfig(worker_local=True), None, None)
    service.submit = AsyncMock()
    snapshot = await service.on_start(SimpleNamespace(stage="submitting", auth={}))
    assert snapshot.status == "failed" and snapshot.error_code == "SUBMISSION_UNKNOWN"
    service.submit.assert_not_awaited()


@pytest.mark.asyncio
async def test_worker_local_relays_persisted_cancel_to_original_session(monkeypatch):
    service = CompileService(CompileApiConfig(worker_local=True), None, None)
    requested = AsyncMock(return_value=True)
    monkeypatch.setattr("openviking.service.task_tracker.get_task_tracker",
                        lambda: SimpleNamespace(is_cancellation_requested=requested))
    service.cancel = AsyncMock()
    connection = {"account_id": "test-account", "user_id": "executor", "task_owner_user_id": "owner"}
    await service.get("cmp_original", connection)
    requested.assert_awaited_once_with("cmp_original", account_id="test-account", user_id="owner")
    service.cancel.assert_awaited_once_with("cmp_original", connection, payload=None, private_payload=None)
