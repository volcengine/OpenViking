# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""A move queues the index job of files whose record is missing or out of date."""

from __future__ import annotations

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.session.memory.memory_updater import MemoryUpdater
from openviking.storage.viking_fs import VikingFS
from openviking.utils.summarizer import Summarizer
from openviking_cli.session.user_id import UserIdentifier
from tests.storage.test_vector_transfer import _RealAclMemoryTransferBackend, _record
from tests.storage.test_viking_fs_cp import _DirectoryCopyAGFS, _real_viking_fs

MEMORIES = "viking://user/alice/memories"


class _AGFS(_DirectoryCopyAGFS):
    def __init__(self, files: dict[str, bytes]):
        super().__init__()
        self.files = {f"/local/acct/{uri.removeprefix('viking://')}": b for uri, b in files.items()}
        self.directories = {
            "/local/acct/resources",
            "/local/acct/user/alice/resources",
            "/local/acct/user/bob/memories",
        }
        for path in self.files:
            while (path := path.rpartition("/")[0]) != "/local/acct":
                self.directories.add(path)

    async def read(self, path, offset=0, size=-1, stream=False, fs_ctx=None):
        return await self.cat(path, offset, size, stream, fs_ctx)


@pytest.fixture
def queued(monkeypatch):
    """Collect (memory or vector action, uri, owner) of queued index jobs, and check the source still exists."""
    jobs = []

    async def memory_job(*, viking_fs, uri, ctx, **_kwargs):
        assert not any(e[0] == "rm" for e in viking_fs._async_agfs.events)
        jobs.append(("memory", uri, ctx.user.user_id))
        return True

    async def file_job(self, *, changes, ctx, **_kwargs):
        jobs.extend((c.vector_action, c.file_uri, ctx.user.user_id) for c in changes)

    monkeypatch.setattr(MemoryUpdater, "refresh_file_embedding", memory_job)
    monkeypatch.setattr(Summarizer, "refresh_file_parents", file_job)
    return jobs


def _fs(files: dict[str, bytes], records=()) -> VikingFS:
    return _real_viking_fs(_AGFS(files), backend=_RealAclMemoryTransferBackend(list(records)))


def _ctx(role: Role = Role.USER) -> RequestContext:
    return RequestContext(user=UserIdentifier("acct", "alice"), role=role)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("target", "job"),
    [
        (f"{MEMORIES}/new.md", ("memory", f"{MEMORIES}/new.md", "alice")),
        (f"{MEMORIES}/soul.md", ("memory", f"{MEMORIES}/soul.md", "alice")),
        (
            "viking://user/bob/memories/new.md",
            ("memory", "viking://user/bob/memories/new.md", "bob"),
        ),
        (
            "viking://user/alice/resources/new.md",
            ("upsert", "viking://user/alice/resources/new.md", "alice"),
        ),
        ("viking://resources/new.md", ("upsert", "viking://resources/new.md", "alice")),
    ],
)
async def test_mv_indexes_a_file_that_has_no_record_yet(monkeypatch, queued, target, job):
    fs = _fs({f"{MEMORIES}/old.md": b"text"})
    monkeypatch.setattr(VikingFS, "_is_accessible", lambda *_args: True)

    await fs.mv(f"{MEMORIES}/old.md", target, ctx=_ctx())

    assert queued == [job]


@pytest.mark.asyncio
async def test_second_mv_indexes_the_file_under_its_last_name(queued):
    fs = _fs({f"{MEMORIES}/a.md": b"text"})

    await fs.mv(f"{MEMORIES}/a.md", f"{MEMORIES}/b.md", ctx=_ctx())
    fs._async_agfs.events.clear()
    await fs.mv(f"{MEMORIES}/b.md", f"{MEMORIES}/c.md", ctx=_ctx())

    assert [uri for _, uri, _ in queued] == [f"{MEMORIES}/b.md", f"{MEMORIES}/c.md"]


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["soul.md", ".note.md", "note.md"])
async def test_memory_moved_away_and_back_is_indexed_again(queued, name):
    fs = _fs({f"{MEMORIES}/{name}": b"text"})

    await fs.mv(f"{MEMORIES}/{name}", f"{MEMORIES}/kept.md", ctx=_ctx())
    fs._async_agfs.events.clear()
    await fs.mv(f"{MEMORIES}/kept.md", f"{MEMORIES}/{name}", ctx=_ctx())

    # Both older index jobs may already have found their file gone.
    assert [uri for _, uri, _ in queued] == [f"{MEMORIES}/kept.md", f"{MEMORIES}/{name}"]


@pytest.mark.asyncio
async def test_mv_directory_indexes_only_files_without_a_current_record(queued):
    names = ("current", "linked", "reindexed", "stale", "missing")
    fs = _fs(
        {f"{MEMORIES}/old/{name}.md": f"new {name}".encode() for name in names}
        | {
            f"{MEMORIES}/old/linked.md": b"new [linked](./current.md)",
            f"{MEMORIES}/old/reindexed.md": b"new [link](./current.md)",
        },
        [
            _record("c", f"{MEMORIES}/old/current.md", abstract="new current"),
            _record("l", f"{MEMORIES}/old/linked.md", abstract="new linked"),
            _record("r", f"{MEMORIES}/old/reindexed.md", abstract="new [link](./current.md)"),
            _record("s", f"{MEMORIES}/old/stale.md", abstract="old stale"),
        ],
    )

    await fs.mv(f"{MEMORIES}/old", f"{MEMORIES}/new", ctx=_ctx())

    assert sorted(uri for _, uri, _ in queued) == [
        f"{MEMORIES}/new/missing.md",
        f"{MEMORIES}/new/stale.md",
    ]


@pytest.mark.asyncio
async def test_mv_of_a_rewritten_memory_to_resources_keeps_its_tags(queued):
    fs = _fs(
        {f"{MEMORIES}/a.md": b"new"},
        [_record("a", f"{MEMORIES}/a.md", abstract="old", search_tags=["team=x"])],
    )
    target = "viking://user/alice/resources/a.md"

    await fs.mv(f"{MEMORIES}/a.md", target, ctx=_ctx())

    # An upsert would drop the tags of the moved record.
    assert queued == [("merge", target, "alice")]


@pytest.mark.asyncio
async def test_mv_keeps_the_summary_record_of_a_resource(queued):
    uri = "viking://user/alice/resources"
    fs = _fs({f"{uri}/a.md": b"text"}, [_record("a", f"{uri}/a.md", abstract="summary")])

    await fs.mv(f"{uri}/a.md", f"{uri}/b.md", ctx=_ctx())

    assert queued == []


@pytest.mark.asyncio
async def test_mv_out_of_a_temp_folder_queues_nothing(monkeypatch, queued):
    fs = _fs({"viking://temp/alice/a.md": b"text"})
    fs._async_agfs.directories.add("/local/acct/user/alice/memories")
    monkeypatch.setattr(VikingFS, "_is_accessible", lambda *_args: True)

    await fs.mv("viking://temp/alice/a.md", f"{MEMORIES}/a.md", ctx=_ctx())

    # The caller indexes imported files itself.
    assert queued == []


@pytest.mark.asyncio
async def test_mv_succeeds_when_queueing_the_index_job_fails(monkeypatch):
    async def fail(**_kwargs):
        raise RuntimeError("queue down")

    monkeypatch.setattr(MemoryUpdater, "refresh_file_embedding", fail)
    fs = _fs({f"{MEMORIES}/a.md": b"text"})

    result = await fs.mv(f"{MEMORIES}/a.md", f"{MEMORIES}/b.md", ctx=_ctx())

    assert result["phase"] == "completed"
    assert set(fs._async_agfs.files) == {"/local/acct/user/alice/memories/b.md"}
