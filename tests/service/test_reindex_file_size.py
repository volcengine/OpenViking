# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Reindex size repairs use stored sizes without recomputing unchanged vectors."""

import json
from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from openviking.core.index_metadata import deserialize_index_metadata, file_size_from_metadata
from openviking.server.identity import RequestContext, Role
from openviking.service.reindex_executor import (
    ReindexExecutor,
    _ReindexCounters,
    _ReindexRunContext,
)
from openviking.storage.collection_schemas import TextEmbeddingHandler
from openviking.storage.index_action import IndexAction
from openviking.storage.queuefs.embedding_msg import EmbeddingMsg
from openviking.utils.content_hash import content_md5
from openviking.utils.ingest_options import IngestOptions
from openviking_cli.session.user_id import UserIdentifier

_ROOT = "viking://resources/size-repair"
_FILE = f"{_ROOT}/file.md"


def _record(uri, level, body, size=None):
    return {
        "id": "existing-id",
        "uri": uri,
        "level": level,
        "account_id": "account-a",
        "context_type": "resource",
        "md5": content_md5(body),
        "abstract": "existing summary",
        "vector": [0.1, 0.2],
        "sparse_vector": {"1": 0.3},
        "tags": ["authored"],
        "search_tags": ["team=old"],
        "description": json.dumps(
            {"file_info": {"size": size, "format": "md"}, "other": {"keep": 1}}
        ),
    }


@pytest.fixture
def size_reindex(monkeypatch):
    def create(record, entries, sources):
        records = {record["id"]: record}
        messages = []

        async def get_strict(ids, *, ctx):
            assert ctx.account_id == record["account_id"]
            return [deepcopy(records[record_id]) for record_id in ids if record_id in records]

        async def upsert(data, *, ctx):
            assert ctx.account_id == record["account_id"]
            records[data["id"]] = deepcopy(data)
            return data["id"]

        db = SimpleNamespace(
            is_closing=False,
            get_strict=AsyncMock(side_effect=get_strict),
            upsert=AsyncMock(side_effect=upsert),
            strict_delete=AsyncMock(return_value=0),
        )
        provider = SimpleNamespace(
            bind=Mock(side_effect=AssertionError("size repairs must not invoke an embedder"))
        )
        handler = TextEmbeddingHandler(db, embedding_provider=provider)

        async def enqueue(message):
            restored = EmbeddingMsg.from_json(message.to_json())
            messages.append(restored)
            return await handler.write_embedding(restored)

        db.enqueue_embedding_msg = AsyncMock(side_effect=enqueue)
        queue = SimpleNamespace(enqueue=AsyncMock(side_effect=enqueue))
        queues = SimpleNamespace(EMBEDDING="Embedding", get_queue=Mock(return_value=queue))
        fs = SimpleNamespace(
            stat_raw=AsyncMock(return_value={}),
            read_file_bytes=AsyncMock(side_effect=lambda uri, ctx=None: sources[uri]),
        )
        service = SimpleNamespace(viking_fs=fs, vikingdb_manager=db)
        monkeypatch.setattr("openviking.service.reindex_executor.get_service", lambda: service)
        monkeypatch.setattr("openviking.storage.queuefs.get_queue_manager", lambda: queues)
        ctx = RequestContext(user=UserIdentifier("account-a", "alice"), role=Role.ADMIN)
        executor = ReindexExecutor()

        async def run(*, ingest_options=None, force=False):
            counters = _ReindexCounters()
            await executor._reindex_rfv(
                uri=_ROOT,
                recursive=True,
                root_is_dir=True,
                formal_entries=entries,
                vector_inventory=deepcopy(records),
                run=_ReindexRunContext(
                    ctx=ctx, counters=counters, ingest_options=ingest_options, force=force
                ),
            )
            return counters

        return SimpleNamespace(
            run=run,
            fs=fs,
            db=db,
            service=service,
            records=records,
            messages=messages,
            provider=provider,
            ctx=ctx,
        )

    return create


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("stored_size", "indexed_size", "updates"),
    [
        pytest.param(172, None, 1, id="missing-encrypted-size"),
        pytest.param(172, 72, 1, id="wrong-plaintext-size"),
        pytest.param(169, 169, 0, id="correct-new-file-size"),
        pytest.param(0, None, 1, id="missing-zero-size"),
        pytest.param(0, 0, 0, id="correct-zero-size"),
        pytest.param(172, True, 1, id="invalid-indexed-size"),
    ],
)
async def test_reindex_repairs_size_and_repeated_run_is_noop(
    size_reindex, stored_size, indexed_size, updates
):
    body = b"x" * 72 if stored_size else b""
    record = _record(_FILE, 2, body, indexed_size)
    before = deepcopy(record)
    harness = size_reindex(
        record,
        [{"uri": _FILE, "isDir": False, "size": stored_size}],
        {_FILE: body},
    )

    counters = await harness.run()

    assert counters.rebuilt_records == updates
    assert len(harness.messages) == harness.db.upsert.await_count == updates
    assert file_size_from_metadata(harness.records[record["id"]]["description"]) == stored_size
    for field in before.keys() - {"description"}:
        assert harness.records[record["id"]][field] == before[field]
    assert deserialize_index_metadata(harness.records[record["id"]]["description"]) == {
        "file_info": {"size": stored_size, "format": "md"},
        "other": {"keep": 1},
    }
    for message in harness.messages:
        assert message.action is IndexAction.UPDATE_FIELDS
        assert message.record_ids == [record["id"]]
        assert set(message.field_patch.values) == {"description"}
        assert message.message is None
    harness.fs.stat_raw.assert_not_awaited()
    harness.provider.bind.assert_not_called()

    repeated = await harness.run()

    assert repeated.rebuilt_records == 0
    assert len(harness.messages) == harness.db.upsert.await_count == updates
    assert harness.fs.read_file_bytes.await_count == 2
    harness.fs.stat_raw.assert_not_awaited()
    harness.provider.bind.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize(("level", "stored_size"), [(0, 213), (1, 214), (2, 0)])
async def test_reindex_falls_back_to_stat_of_the_correct_source(size_reindex, level, stored_size):
    uri = _FILE if level == 2 else _ROOT
    marker = ".abstract.md" if level == 0 else ".overview.md"
    source_uri = uri if level == 2 else f"{uri}/{marker}"
    body = b"indexed body" if level != 2 else b""
    record = _record(uri, level, body)
    harness = size_reindex(
        record,
        [{"uri": source_uri, "isDir": False}],
        {source_uri: body},
    )
    harness.fs.stat_raw.return_value = {"size": stored_size, "isDir": False}

    counters = await harness.run()

    harness.fs.stat_raw.assert_awaited_once_with(source_uri, ctx=harness.ctx)
    harness.fs.read_file_bytes.assert_awaited_once_with(source_uri, ctx=harness.ctx)
    assert counters.rebuilt_records == 1
    assert file_size_from_metadata(harness.records[record["id"]]["description"]) == stored_size
    assert harness.messages[0].action is IndexAction.UPDATE_FIELDS
    harness.provider.bind.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("stat_size", [None, True, -1, "172", 1.5, RuntimeError("stat failed")])
async def test_reindex_keeps_existing_metadata_when_stat_size_is_unknown(size_reindex, stat_size):
    body = b"decrypted body"
    record = _record(_FILE, 2, body, 72)
    before = deepcopy(record)
    harness = size_reindex(
        record,
        [{"uri": _FILE, "isDir": False, "size": True}],
        {_FILE: body},
    )
    if isinstance(stat_size, Exception):
        harness.fs.stat_raw.side_effect = stat_size
    else:
        harness.fs.stat_raw.return_value = {"size": stat_size}

    counters = await harness.run()

    assert counters.rebuilt_records == 0
    assert harness.records[record["id"]] == before
    assert harness.messages == []
    harness.db.upsert.assert_not_awaited()
    harness.fs.stat_raw.assert_awaited_once_with(_FILE, ctx=harness.ctx)
    harness.provider.bind.assert_not_called()


@pytest.mark.asyncio
async def test_reindex_coalesces_size_repair_with_tag_update(size_reindex):
    body = b"decrypted body"
    record = _record(_FILE, 2, body, 72)
    harness = size_reindex(
        record,
        [{"uri": _FILE, "isDir": False, "size": 172}],
        {_FILE: body},
    )
    options = IngestOptions(search_tags=["scope=new"], search_tag_mode="append")

    counters = await harness.run(ingest_options=options)

    assert counters.rebuilt_records == 1
    assert len(harness.messages) == harness.db.upsert.await_count == 1
    message = harness.messages[0]
    assert message.action is IndexAction.UPDATE_FIELDS
    assert set(message.field_patch.values) == {"description", "search_tags"}
    assert message.field_patch.modes == {"search_tags": "append"}
    updated = harness.records[record["id"]]
    assert file_size_from_metadata(updated["description"]) == 172
    assert updated["search_tags"] == ["team=old", "scope=new"]
    assert updated["vector"] == record["vector"]
    assert updated["md5"] == record["md5"]
    harness.fs.stat_raw.assert_not_awaited()
    harness.provider.bind.assert_not_called()

    repeated = await harness.run(ingest_options=options)

    assert repeated.rebuilt_records == 0
    assert len(harness.messages) == harness.db.upsert.await_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("force", [False, True], ids=["changed-content", "forced-rebuild"])
async def test_reindex_does_not_add_size_repair_to_vector_rebuild(size_reindex, force):
    body = b"current body"
    record = _record(_FILE, 2, body, 72)
    if not force:
        record["md5"] = "previous-content-md5"
    harness = size_reindex(record, [{"uri": _FILE, "isDir": False}], {_FILE: body})
    enqueue_actions = AsyncMock(return_value=1)
    harness.service._resource_processor = SimpleNamespace(_enqueue_index_actions=enqueue_actions)

    counters = await harness.run(force=force)

    assert counters.rebuilt_records == 1
    actions = enqueue_actions.await_args.args[0]
    assert len(actions) == 1
    assert actions[0].action is IndexAction.MERGE
    assert actions[0].field_patch is None
    assert harness.messages == []
    harness.fs.stat_raw.assert_not_awaited()
