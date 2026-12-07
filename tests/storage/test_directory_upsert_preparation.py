# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import threading
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.storage.acl import ACL_CONTEXT_FIELDS, ACL_GRANT_FIELDS, EMPTY_ACL_GRANT
from openviking.storage.viking_vector_index_backend import (
    UpsertOptions,
    VikingVectorIndexBackend,
    _SingleAccountBackend,
)
from openviking_cli.utils.config.vectordb_config import VectorDBBackendConfig


def make_backend(adapter):
    bound = _SingleAccountBackend(
        VectorDBBackendConfig(backend="local", dimension=2),
        bound_account_id="acct",
        shared_adapter=adapter,
    )
    backend = object.__new__(VikingVectorIndexBackend)
    backend._get_backend_for_context = AsyncMock(return_value=bound)
    return backend, bound


@pytest.mark.asyncio
@pytest.mark.parametrize("partial_update", [False, True])
async def test_directory_acl_updates_and_partial_writes_keep_original_locked_path(
    monkeypatch, partial_update
):
    from openviking.storage.acl import AclSpec, AclUpdate
    from openviking.storage.collection_schemas import TextEmbeddingHandler

    events = []
    uri = "viking://resources/team"
    options = UpsertOptions(
        partial_update=partial_update,
        acl_update=None if partial_update else AclUpdate(uri=uri, acl=AclSpec(entries=())),
    )

    async def acquire(path, *, timeout_secs):
        events.append("lock")
        return "lease"

    async def release(lease):
        assert lease == "lease"
        events.append("unlock")

    async def upsert(data, *, ctx, options):
        assert events == ["lock"]
        events.append("write")
        return data["id"]

    fs = SimpleNamespace(
        _uri_to_path=lambda uri, ctx: "/resources/team",
        _async_agfs=SimpleNamespace(pathlock_acquire_exact=acquire, pathlock_release=release),
    )
    # Patch the wrapped module directly: VikingFS exposes a module proxy.
    import openviking.storage.viking_fs as fs_module

    monkeypatch.setattr(getattr(fs_module, "_wrapped", fs_module), "get_viking_fs", lambda: fs)
    handler = object.__new__(TextEmbeddingHandler)
    handler._vikingdb = SimpleNamespace(upsert=upsert)
    assert (
        await handler._upsert_directory_refresh(
            {"id": "record", "uri": uri}, SimpleNamespace(account_id="acct"), options
        )
        == "record"
    )
    assert events == ["lock", "write", "unlock"]


@pytest.mark.asyncio
@pytest.mark.parametrize("sql_preparation", [False, True])
@pytest.mark.parametrize("failure", [None, "prepare", "acl", "commit"])
async def test_preparation_precedes_lock_and_acl_is_resolved_inside_it(sql_preparation, failure):
    events = []
    locked = False
    grants = ["old"]
    written = {}
    loop_thread = threading.get_ident()

    class Adapter:
        mode = "local"
        USE_CONTENT_FIELD = False

        def get_collection(self):
            assert threading.get_ident() != loop_thread

            def metadata():
                assert not locked
                events.append("payload")
                return {
                    "Fields": [
                        {"FieldName": name}
                        for name in ["id", "uri", "account_id", "vector", *ACL_CONTEXT_FIELDS]
                    ]
                }

            return SimpleNamespace(get_meta_data=metadata)

        def upsert(self, data):
            assert locked
            events.append("commit")
            if failure == "commit":
                raise RuntimeError("commit")
            written.update(data)
            return [data["id"]]

    adapter = Adapter()
    if sql_preparation:

        def prepare(data):
            assert not locked
            assert threading.get_ident() != loop_thread
            assert not (ACL_CONTEXT_FIELDS & data.keys())
            events.append("prepare")
            if failure == "prepare":
                raise RuntimeError("prepare")
            return data

        adapter.prepare_upsert = prepare
        adapter.upsert_prepared = lambda data, fields: adapter.upsert({**data, **fields})
    elif failure == "prepare":
        # The common vector-dimension validation is also outside the lease.
        failure = "dimension"

    backend, bound = make_backend(adapter)

    @asynccontextmanager
    async def guard():
        nonlocal locked, grants
        assert bound._operations
        events.append("lock")
        locked = True
        grants = ["new"]
        try:
            yield
        finally:
            locked = False
            events.append("unlock")

    async def acl(data, ctx):
        assert locked
        assert not (ACL_CONTEXT_FIELDS & data[0].keys())
        events.append("acl")
        if failure == "acl":
            raise RuntimeError("acl")
        return [
            {
                **data[0],
                "acl_mode": "restricted",
                ACL_GRANT_FIELDS[0]: grants,
                ACL_GRANT_FIELDS[1]: [],
            }
        ]

    backend._materialize_acl_fields = acl
    data = {
        "id": "record",
        "uri": "viking://resources/team",
        "account_id": "acct",
        "vector": [1] if failure == "dimension" else [1, 0],
        ACL_GRANT_FIELDS[0]: ["untrusted"],
    }
    call = backend.upsert(data, ctx=SimpleNamespace(account_id="acct"), _commit_guard=guard)
    if failure:
        with pytest.raises(
            (RuntimeError, ValueError), match=failure if failure != "dimension" else "dimension"
        ):
            await call
    else:
        assert await call == "record"
        assert written[ACL_GRANT_FIELDS[0]] == ["new"]
        assert written[ACL_GRANT_FIELDS[1]] == [EMPTY_ACL_GRANT]
    assert not bound._operations and not locked
    if failure in {"prepare", "dimension"}:
        assert "lock" not in events
    else:
        assert events[-1] == "unlock"
        assert events.index("payload") < events.index("lock") < events.index("acl")


@pytest.mark.asyncio
async def test_cancelled_commit_finishes_before_directory_lease_is_released():
    started = threading.Event()
    finish = threading.Event()
    events = []

    class Adapter:
        mode = "local"
        USE_CONTENT_FIELD = False

        def get_collection(self):
            return SimpleNamespace(get_meta_data=lambda: {"Fields": [{"FieldName": "id"}]})

        def upsert(self, data):
            started.set()
            assert finish.wait(5)
            events.append("committed")
            return [data["id"]]

    backend, bound = make_backend(Adapter())
    backend._materialize_acl_fields = AsyncMock(side_effect=lambda records, ctx: records)

    @asynccontextmanager
    async def guard():
        events.append("lock")
        try:
            yield
        finally:
            events.append("unlock")

    task = asyncio.create_task(
        backend.upsert(
            {"id": "record"}, ctx=SimpleNamespace(account_id="acct"), _commit_guard=guard
        )
    )
    try:
        assert await asyncio.to_thread(started.wait, 5)
        task.cancel()
        await asyncio.sleep(0)
        task.cancel()
        assert events == ["lock"] and bound._operations
    finally:
        finish.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert events == ["lock", "committed", "unlock"]
    assert not bound._operations


@pytest.mark.asyncio
async def test_cancellation_while_waiting_for_directory_lock_never_writes():
    waiting = asyncio.Event()
    adapter = SimpleNamespace(
        mode="local",
        USE_CONTENT_FIELD=False,
        get_collection=lambda: SimpleNamespace(
            get_meta_data=lambda: {"Fields": [{"FieldName": "id"}]}
        ),
        upsert=lambda data: pytest.fail("cancelled waiter must not write"),
    )
    backend, bound = make_backend(adapter)
    backend._materialize_acl_fields = AsyncMock()

    @asynccontextmanager
    async def guard():
        waiting.set()
        await asyncio.Event().wait()
        yield

    task = asyncio.create_task(
        backend.upsert(
            {"id": "record"}, ctx=SimpleNamespace(account_id="acct"), _commit_guard=guard
        )
    )
    await waiting.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    backend._materialize_acl_fields.assert_not_awaited()
    assert not bound._operations


@pytest.mark.asyncio
async def test_cancelled_sql_preparation_finishes_without_acquiring_directory_lease():
    started = threading.Event()
    finish = threading.Event()
    events = []

    def prepare(data):
        started.set()
        assert finish.wait(5)
        events.append("prepared")
        return data

    adapter = SimpleNamespace(
        mode="local",
        USE_CONTENT_FIELD=False,
        get_collection=lambda: SimpleNamespace(
            get_meta_data=lambda: {"Fields": [{"FieldName": "id"}]}
        ),
        prepare_upsert=prepare,
        upsert_prepared=lambda *args: pytest.fail("cancelled preparation must not write"),
    )
    backend, bound = make_backend(adapter)

    @asynccontextmanager
    async def guard():
        pytest.fail("cancelled preparation must not acquire a lease")
        yield

    task = asyncio.create_task(
        backend.upsert(
            {"id": "record"}, ctx=SimpleNamespace(account_id="acct"), _commit_guard=guard
        )
    )
    try:
        assert await asyncio.to_thread(started.wait, 5)
        task.cancel()
        await asyncio.sleep(0)
        assert bound._operations and not task.done()
    finally:
        finish.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert events == ["prepared"] and not bound._operations
