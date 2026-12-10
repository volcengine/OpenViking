"""Tasks of one account commit one after another; tasks of different accounts do not wait."""

import asyncio
from collections import defaultdict

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.service.compile_targets import commit_snapshot
from openviking_cli.session.user_id import UserIdentifier


class LockAgfs:
    def __init__(self):
        self.locks = defaultdict(asyncio.Lock)
        self.held = defaultdict(int)  # path -> holders right now
        self.overlaps = 0

    async def pathlock_acquire_exact(self, path, timeout_secs=None):
        await self.locks[path].acquire()
        self.held[path] += 1
        self.overlaps += self.held[path] > 1
        return {"path": path}

    async def pathlock_release(self, lease):
        self.held[lease["path"]] -= 1
        self.locks[lease["path"]].release()


class CommitFs:
    def __init__(self, agfs):
        self._async_agfs = agfs
        self.commits = 0

    async def commit(self, *, message, paths, ctx, **_):
        self.commits += 1
        await asyncio.sleep(0.02)  # a commit takes long enough for another task to arrive
        return {"commit_oid": f"oid{self.commits}"}


def context(account, user):
    return RequestContext(user=UserIdentifier(account, user), role=Role.USER)


@pytest.mark.asyncio
async def test_tasks_of_one_account_commit_one_after_another():
    agfs = LockAgfs()
    fs = CommitFs(agfs)
    ctx = context("acct", "alice")
    oids = await asyncio.gather(*(commit_snapshot(fs, ["viking://resources/out"], "m", ctx) for _ in range(4)))
    assert sorted(oids) == ["oid1", "oid2", "oid3", "oid4"]
    assert agfs.overlaps == 0  # no two commits of the account ran at the same time


@pytest.mark.asyncio
async def test_tasks_of_different_accounts_do_not_share_the_commit_lock():
    agfs = LockAgfs()
    fs = CommitFs(agfs)
    await asyncio.gather(
        commit_snapshot(fs, ["viking://a/out"], "m", context("acct-a", "alice")),
        commit_snapshot(fs, ["viking://b/out"], "m", context("acct-b", "bob")),
    )
    assert sorted(agfs.held) == ["/local/acct-a/_system/task_locks/compile_commit", "/local/acct-b/_system/task_locks/compile_commit"]
    assert agfs.overlaps == 0  # different locks, so they never overlapped on one lock


@pytest.mark.asyncio
async def test_the_commit_lock_is_released_when_the_commit_fails():
    agfs = LockAgfs()
    seen = []

    async def commit(**_):
        seen.append(1)
        raise RuntimeError("storage is down")

    fs = CommitFs(agfs)
    fs.commit = commit
    with pytest.raises(RuntimeError):
        await commit_snapshot(fs, ["viking://a/out"], "m", context("acct-a", "alice"))
    assert agfs.held["/local/acct-a/_system/task_locks/compile_commit"] == 0
    assert await commit_snapshot(CommitFs(agfs), ["viking://a/out"], "m", context("acct-a", "alice"))  # usable again
