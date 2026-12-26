from asyncio import Event, wait_for
from asyncio import sleep as asyncio_sleep
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.pyagfs import Leadership
from openviking.server.identity import Role
from openviking.service.rule.cleanup import RuleCleanupScheduler
from openviking.storage.viking_fs import VikingFS
from openviking_cli.utils.config.rules_config import RulesConfig
from tests.utils.mock_agfs import MockLocalAGFS


class _FakeLeaderCandidate:
    def __init__(self, *, acquire: bool) -> None:
        self._acquire = acquire
        self.stop_event = Event()
        self.released = False

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_exc):
        self.released = True

    def __aiter__(self):
        return self

    async def __anext__(self):
        if self._acquire:
            self._acquire = False
            return Leadership(holder_id="leader-1", stop_event=self.stop_event)
        await Event().wait()
        raise StopAsyncIteration


@pytest.mark.asyncio
async def test_rule_cleanup_scheduler_scans_only_existing_rule_libraries(tmp_path):
    agfs = MockLocalAGFS(root_path=tmp_path)
    for path in (
        "/local/acme/user/alice/memories/rules",
        "/local/acme/user/bob/memories",
        "/local/_system/user/ignored/memories/rules",
    ):
        agfs.mkdir(path)
    agfs.write("/local/ignored-file", b"not an account")
    cleanup = AsyncMock(return_value={"scanned": 0, "deleted": [], "failed": []})
    standby_cleanup = AsyncMock(return_value={"scanned": 0, "deleted": [], "failed": []})

    scan_finished = Event()

    async def sleep(_delay):
        scan_finished.set()
        await Event().wait()

    leader_candidate = _FakeLeaderCandidate(acquire=True)
    standby_candidate = _FakeLeaderCandidate(acquire=False)
    scheduler = RuleCleanupScheduler(
        SimpleNamespace(cleanup_archived_rules=cleanup),
        VikingFS(agfs=agfs),
        RulesConfig(),
        sleep=sleep,
        leadership_candidate=leader_candidate,
    )
    standby = RuleCleanupScheduler(
        SimpleNamespace(cleanup_archived_rules=standby_cleanup),
        VikingFS(agfs=agfs),
        RulesConfig(),
        sleep=sleep,
        leadership_candidate=standby_candidate,
    )
    await scheduler.start()
    await standby.start()
    try:
        await wait_for(scan_finished.wait(), 2)
        await asyncio_sleep(0.02)
    finally:
        await wait_for(scheduler.stop(), 2)
        await wait_for(standby.stop(), 2)

    assert leader_candidate.released is True
    assert standby_candidate.released is True
    standby_cleanup.assert_not_awaited()
    cleanup.assert_awaited_once()
    call = cleanup.await_args
    assert call is not None
    ctx = call.kwargs["ctx"]
    assert (ctx.account_id, ctx.user.user_id, ctx.role) == ("acme", "alice", Role.USER)
