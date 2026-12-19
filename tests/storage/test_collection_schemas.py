# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import hashlib
import json
import logging
import threading
from contextlib import asynccontextmanager
from functools import partial
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

import openviking.storage.viking_fs as fs_module
from openviking.core.context import Context
from openviking.core.index_metadata import deserialize_index_metadata, file_size_from_metadata
from openviking.models.embedder.base import DenseEmbedderBase, EmbedResult
from openviking.models.model_error import ModelError, ModelErrorKind, brief_for
from openviking.observability.events import (
    register_event_subscriber,
    try_publish_event,
    unregister_event_subscriber,
)
from openviking.observability.reporting.runtime import make_subscriber
from openviking.observability.reporting.token_sources import bind_dashboard_token_source_type
from openviking.server.identity import RequestContext, Role, UserIdentifier
from openviking.service.resource.service import ResourceService
from openviking.service.task.work_index import bind_task_context
from openviking.storage.acl import ACL_CONTEXT_FIELDS, ACL_GRANT_FIELDS, EMPTY_ACL_GRANT
from openviking.storage.collection_schemas import (
    CollectionSchemas,
    _build_embedding_metadata,
    init_context_collection,
)
from openviking.storage.collection_schemas import (
    TextEmbeddingHandler as ProductionTextEmbeddingHandler,
)
from openviking.storage.errors import (
    ConnectionError,
    EmbeddingRebuildRequiredError,
    VikingDBException,
)
from openviking.storage.expr import Eq
from openviking.storage.index_action import IndexAction
from openviking.storage.queuefs.embedding_msg import EmbeddingMsg
from openviking.storage.queuefs.embedding_msg_converter import EmbeddingMsgConverter
from openviking.storage.queuefs.process_result import ProcessOutcome
from openviking.storage.vector_ids import vector_record_id
from openviking.storage.vectordb.collection.collection import Collection
from openviking.storage.vectordb.collection.vikingdb_clients import VikingDBClient
from openviking.storage.vectordb.collection.vikingdb_collection import VikingDBCollection
from openviking.storage.vectordb.collection.volcengine_api_key_collection import (
    VolcengineApiKeyCollection,
)
from openviking.storage.vectordb.collection.volcengine_collection import VolcengineCollection
from openviking.storage.vectordb_adapters.base import (
    VIKINGDB_TEXT_FIELD_BYTE_LIMIT,
    _truncate_text_field,
)
from openviking.storage.viking_vector_index_backend import (
    VIKINGDB_CONTENT_MAX_SIZE,
    UpsertOptions,
    VikingVectorIndexBackend,
    _SingleAccountBackend,
)
from openviking.storage.vikingdb_manager import VikingDBManager, VikingDBManagerProxy
from openviking.utils.embedding_utils import _apply_file_info
from openviking_cli.exceptions import InternalError
from openviking_cli.utils.config.vectordb_config import (
    VectorDBBackendConfig,
    VolcengineConfig,
)


class TextEmbeddingHandler(ProductionTextEmbeddingHandler):
    """Inject account resources into the existing worker behavior tests."""

    def __init__(self, vikingdb):
        from openviking.config.embedding import AccountEmbeddingProvider
        from openviking.config.vector import AccountVectorConfigResolver, VectorRuntimeSettings
        from openviking_cli.utils.config import get_openviking_config
        from openviking_cli.utils.config.embedding_config import EmbeddingConfig

        config = get_openviking_config()
        embedding = EmbeddingConfig(
            dense={"provider": "openai", "model": "test", "api_key": "test", "dimension": 2},
            max_input_tokens=max(100, config.embedding.max_input_tokens),
            circuit_breaker=vars(config.embedding.circuit_breaker),
        )
        settings = VectorRuntimeSettings(
            embedding, VectorDBBackendConfig(dimension=2), "test", False
        )
        manager = SimpleNamespace(
            add_update_consumer=lambda **kwargs: None,
            resolve_account=AsyncMock(return_value=settings),
        )
        # Factory is injected on this test's effective model only.
        object.__setattr__(embedding, "get_embedder", config.embedding.get_embedder)
        provider = AccountEmbeddingProvider(AccountVectorConfigResolver(manager), manager)
        vikingdb.account_uses_content_field = AsyncMock(
            return_value=getattr(
                vikingdb,
                "uses_content_field",
                config.storage.vectordb.backend in {"volcengine", "vikingdb"},
            )
        )
        if not hasattr(vikingdb, "apply_update_fields"):
            vikingdb.apply_update_fields = partial(
                VikingVectorIndexBackend.apply_update_fields, vikingdb
            )
        super().__init__(vikingdb, provider)

    async def breaker(self):
        return (await self._embedding_provider._resource_for("default")).breaker


class _DummyEmbedder:
    def __init__(self):
        self.calls = 0

    def prepare_embedding_input(self, content):
        return content

    def embed(self, text: str, is_query: bool = False) -> EmbedResult:
        del is_query
        self.calls += 1
        return EmbedResult(dense_vector=[0.1, 0.2])

    async def embed_async(self, text: str, is_query: bool = False) -> EmbedResult:
        return self.embed(text, is_query=is_query)

    def close(self):
        pass


class _DummyConfig:
    def __init__(
        self,
        embedder: _DummyEmbedder,
        backend: str = "volcengine",
        volcengine_data_api_key: str | None = None,
        max_input_tokens: int = 4096,
    ):
        self.storage = SimpleNamespace(
            vectordb=SimpleNamespace(
                name="context",
                backend=backend,
                volcengine=SimpleNamespace(api_key=volcengine_data_api_key),
            )
        )
        self.log = SimpleNamespace(
            output="stdout",
            rotation=False,
            rotation_interval="midnight",
            rotation_days=3,
        )
        self.embedding = SimpleNamespace(
            dimension=2,
            get_embedder=lambda: embedder,
            dense=SimpleNamespace(
                provider="local",
                model="bge-small-zh-v1.5-f16",
                model_path=None,
            ),
            sparse=None,
            hybrid=None,
            max_input_tokens=max_input_tokens,
            circuit_breaker=SimpleNamespace(
                failure_threshold=5,
                reset_timeout=60.0,
                max_reset_timeout=600.0,
            ),
        )


def _build_queue_payload() -> dict:
    msg = EmbeddingMsg(
        message="hello",
        context_data={
            "id": "id-1",
            "uri": "viking://resources/sample",
            "account_id": "default",
            "abstract": "sample",
        },
    )
    return {"data": json.dumps(msg.to_dict())}


def _build_queue_payload_for_account(account_id: str) -> dict:
    msg = EmbeddingMsg(
        message="hello",
        context_data={
            "id": "id-1",
            "uri": "viking://resources/sample",
            "account_id": str(account_id),
            "abstract": "sample",
        },
        telemetry_id="telemetry-1",
    )
    return {"data": json.dumps(msg.to_dict())}


@pytest.mark.asyncio
async def test_dashboard_source_is_restored_from_each_embedding_delivery(monkeypatch):
    class _ReportingEmbedder(_DummyEmbedder):
        def embed(self, text, is_query=False):
            try_publish_event("embedding.call", {"source_type": None, "prompt_tokens": 3})
            return super().embed(text, is_query=is_query)

    class _VikingDB:
        is_closing = False

        async def upsert(self, data, *, ctx, options=UpsertOptions()):
            return data["id"]

    embedder = _ReportingEmbedder()
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config", lambda: _DummyConfig(embedder)
    )
    handler = TextEmbeddingHandler(_VikingDB())
    with bind_dashboard_token_source_type("create_collection"):
        message = EmbeddingMsgConverter.from_context(
            Context(uri="viking://resources/sample", abstract="summary"), action=IndexAction.UPSERT
        )
    assert message is not None

    exported, original = [], []
    register_event_subscriber(
        "test-dashboard-token-source",
        make_subscriber(SimpleNamespace(report=exported.append), {}),
    )
    register_event_subscriber("test-raw-token-source", original.append)
    try:
        with bind_dashboard_token_source_type("workspace_init"):
            for payload in (
                {"data": message.to_json()},
                {"data": message.to_json()},
                _build_queue_payload(),
            ):
                assert (await handler.on_dequeue(payload)).outcome is ProcessOutcome.SUCCESS
    finally:
        unregister_event_subscriber("test-dashboard-token-source")
        unregister_event_subscriber("test-raw-token-source")

    assert [event["source_type"] for event in exported] == [
        "create_collection",
        "create_collection",
        "unknown",
    ]
    assert [
        event.payload["source_type"] for event in original if event.event_name == "embedding.call"
    ] == [None, None, None]


def _build_operation_payload(msg: EmbeddingMsg) -> dict:
    return {"data": msg.to_json()}


@pytest.mark.asyncio
async def test_embedding_handler_delete_skips_embedder_and_strictly_deletes_ids(monkeypatch):
    class _DeletingVikingDB:
        is_closing = False

        def __init__(self):
            self.deleted = []

        async def strict_delete(self, ids, *, ctx):
            self.deleted.append((list(ids), ctx.account_id))
            return len(ids)

    config = _DummyConfig(_DummyEmbedder())
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: config,
    )
    monkeypatch.setattr(
        config.embedding,
        "get_embedder",
        lambda: (_ for _ in ()).throw(AssertionError("embedder must stay lazy")),
    )
    vikingdb = _DeletingVikingDB()
    handler = TextEmbeddingHandler(vikingdb)
    msg = EmbeddingMsg.for_delete(
        record_ids=["l0-id", "l1-id"],
        context_data={"account_id": "acct", "uri": "viking://resources/repo"},
    )

    result = await handler.on_dequeue(_build_operation_payload(msg))

    assert result.outcome is ProcessOutcome.SUCCESS
    assert result.value == {"deleted_count": 2}
    assert vikingdb.deleted == [(["l0-id", "l1-id"], "acct")]


@pytest.mark.asyncio
async def test_embedding_handler_update_fields_reads_merges_and_uses_strict_partial_update(
    monkeypatch,
):
    existing = {
        "id": "l2-id",
        "uri": "viking://resources/repo/a.py",
        "account_id": "acct",
        "abstract": "old abstract",
        "md5": "old-md5",
        "vector": [0.1, 0.2],
    }

    class _UpdatingVikingDB:
        is_closing = False

        def __init__(self):
            self.reads = []
            self.upserts = []

        async def get_strict(self, ids, *, ctx):
            self.reads.append((list(ids), ctx.account_id))
            return [dict(existing)]

        async def upsert(self, data, *, ctx, options=UpsertOptions()):
            self.upserts.append((dict(data), ctx.account_id, options))
            return data["id"]

    config = _DummyConfig(_DummyEmbedder())
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: config,
    )
    monkeypatch.setattr(
        config.embedding,
        "get_embedder",
        lambda: (_ for _ in ()).throw(AssertionError("embedder must stay lazy")),
    )
    vikingdb = _UpdatingVikingDB()
    handler = TextEmbeddingHandler(vikingdb)
    msg = EmbeddingMsg.for_update_fields(
        record_id="l2-id",
        fields={"abstract": "new abstract", "md5": "new-md5"},
        context_data={"account_id": "acct", "uri": existing["uri"]},
    )

    result = await handler.on_dequeue(_build_operation_payload(msg))

    assert vikingdb.reads == [(["l2-id"], "acct")]
    assert len(vikingdb.upserts) == 1
    upserted, account_id, options = vikingdb.upserts[0]
    assert account_id == "acct"
    assert options.partial_update is False
    assert upserted == {
        **existing,
        "abstract": "new abstract",
        "md5": "new-md5",
        "updated_at": upserted["updated_at"],
    }
    assert result.outcome is ProcessOutcome.SUCCESS
    assert result.value == {
        "id": "l2-id",
        "abstract": "new abstract",
        "md5": "new-md5",
        "updated_at": upserted["updated_at"],
    }


@pytest.mark.asyncio
async def test_embedding_handler_update_fields_append_uses_latest_tags_and_skips_noop(
    monkeypatch,
):
    existing = {
        "id": "l2-id",
        "uri": "viking://resources/repo/a.py",
        "account_id": "acct",
        "level": 2,
        "vector": [0.1, 0.2],
        "search_tags": ["env=old", "scope=new"],
    }

    class _UpdatingVikingDB:
        is_closing = False

        def __init__(self):
            self.upserts = []

        async def get_strict(self, ids, *, ctx):
            return [dict(existing)]

        async def upsert(self, data, *, ctx, options=UpsertOptions()):
            self.upserts.append(dict(data))
            return data["id"]

    config = _DummyConfig(_DummyEmbedder())
    monkeypatch.setattr("openviking_cli.utils.config.get_openviking_config", lambda: config)
    monkeypatch.setattr(
        config.embedding,
        "get_embedder",
        lambda: (_ for _ in ()).throw(AssertionError("embedder must stay lazy")),
    )
    vikingdb = _UpdatingVikingDB()
    handler = TextEmbeddingHandler(vikingdb)
    msg = EmbeddingMsg.for_update_fields(
        record_id="l2-id",
        fields={"search_tags": ["scope=new"]},
        field_modes={"search_tags": "append"},
        context_data={"account_id": "acct", "uri": existing["uri"]},
    )

    result = await handler.on_dequeue(_build_operation_payload(msg))

    assert result.outcome is ProcessOutcome.SUCCESS
    assert result.value == {"id": "l2-id", "status": "skipped"}
    assert vikingdb.upserts == []


@pytest.mark.asyncio
async def test_embedding_handler_update_fields_replace_and_clear_do_not_merge_old_tags(
    monkeypatch,
):
    existing = {
        "id": "l2-id",
        "uri": "viking://resources/repo/a.py",
        "account_id": "acct",
        "level": 2,
        "vector": [0.1, 0.2],
        "search_tags": ["env=old"],
    }

    class _UpdatingVikingDB:
        is_closing = False

        def __init__(self):
            self.upserts = []

        async def get_strict(self, ids, *, ctx):
            return [dict(existing)]

        async def upsert(self, data, *, ctx, options=UpsertOptions()):
            self.upserts.append(dict(data))
            return data["id"]

    config = _DummyConfig(_DummyEmbedder())
    monkeypatch.setattr("openviking_cli.utils.config.get_openviking_config", lambda: config)
    monkeypatch.setattr(
        config.embedding,
        "get_embedder",
        lambda: (_ for _ in ()).throw(AssertionError("embedder must stay lazy")),
    )
    vikingdb = _UpdatingVikingDB()
    handler = TextEmbeddingHandler(vikingdb)

    for tags in (["scope=new"], []):
        msg = EmbeddingMsg.for_update_fields(
            record_id="l2-id",
            fields={"search_tags": tags},
            field_modes={"search_tags": "replace"},
            context_data={"account_id": "acct", "uri": existing["uri"]},
        )
        result = await handler.on_dequeue(_build_operation_payload(msg))
        assert result.outcome is ProcessOutcome.SUCCESS

    assert [item["search_tags"] for item in vikingdb.upserts] == [["scope=new"], []]


@pytest.mark.asyncio
async def test_embedding_handler_update_fields_read_failure_does_not_create(monkeypatch):
    class _BrokenVikingDB:
        is_closing = False

        async def get_strict(self, ids, *, ctx):
            raise RuntimeError("read failed")

        async def upsert(self, data, *, ctx, options=UpsertOptions()):
            raise AssertionError("read failure must not be treated as not found")

    config = _DummyConfig(_DummyEmbedder())
    monkeypatch.setattr("openviking_cli.utils.config.get_openviking_config", lambda: config)
    monkeypatch.setattr(
        config.embedding,
        "get_embedder",
        lambda: (_ for _ in ()).throw(AssertionError("embedder must stay lazy")),
    )
    handler = TextEmbeddingHandler(_BrokenVikingDB())
    msg = EmbeddingMsg.for_update_fields(
        record_id="l2-id",
        fields={"search_tags": ["scope=new"]},
        field_modes={"search_tags": "append"},
        initial_fields={
            "uri": "viking://resources/repo/a.py",
            "account_id": "acct",
            "level": 2,
            "vector": [0.1, 0.2],
        },
        context_data={"account_id": "acct", "uri": "viking://resources/repo/a.py"},
    )

    result = await handler.on_dequeue(_build_operation_payload(msg))

    assert result.outcome is ProcessOutcome.FAILED
    assert "read failed" in result.error


@pytest.mark.asyncio
async def test_embedding_handler_update_fields_not_found_creates_from_complete_initial_fields(
    monkeypatch,
):
    class _MissingVikingDB:
        is_closing = False

        def __init__(self):
            self.upserts = []

        async def get_strict(self, ids, *, ctx):
            return []

        async def upsert(self, data, *, ctx, options=UpsertOptions()):
            self.upserts.append((dict(data), ctx.account_id, options))
            return data["id"]

    config = _DummyConfig(_DummyEmbedder())
    monkeypatch.setattr("openviking_cli.utils.config.get_openviking_config", lambda: config)
    monkeypatch.setattr(
        config.embedding,
        "get_embedder",
        lambda: (_ for _ in ()).throw(AssertionError("embedder must stay lazy")),
    )
    vikingdb = _MissingVikingDB()
    handler = TextEmbeddingHandler(vikingdb)
    msg = EmbeddingMsg.for_update_fields(
        record_id="l2-id",
        fields={"search_tags": ["scope=new"]},
        field_modes={"search_tags": "append"},
        initial_fields={
            "uri": "viking://resources/repo/a.py",
            "account_id": "acct",
            "level": 2,
            "vector": [0.1, 0.2],
        },
        context_data={"account_id": "acct", "uri": "viking://resources/repo/a.py"},
    )

    result = await handler.on_dequeue(_build_operation_payload(msg))

    assert result.outcome is ProcessOutcome.SUCCESS
    created, account_id, options = vikingdb.upserts[0]
    assert account_id == "acct"
    assert created["search_tags"] == ["scope=new"]
    assert options.partial_update is False


@pytest.mark.asyncio
async def test_embedding_handler_update_fields_not_found_rejects_incomplete_initial_fields(
    monkeypatch,
):
    class _MissingVikingDB:
        is_closing = False

        async def get_strict(self, ids, *, ctx):
            return []

        async def upsert(self, data, *, ctx, options=UpsertOptions()):
            raise AssertionError("incomplete record must not be written")

    config = _DummyConfig(_DummyEmbedder())
    monkeypatch.setattr("openviking_cli.utils.config.get_openviking_config", lambda: config)
    monkeypatch.setattr(
        config.embedding,
        "get_embedder",
        lambda: (_ for _ in ()).throw(AssertionError("embedder must stay lazy")),
    )
    handler = TextEmbeddingHandler(_MissingVikingDB())
    msg = EmbeddingMsg.for_update_fields(
        record_id="l2-id",
        fields={"search_tags": ["scope=new"]},
        field_modes={"search_tags": "append"},
        initial_fields={
            "uri": "viking://resources/repo/a.py",
            "account_id": "acct",
            "level": 2,
        },
        context_data={"account_id": "acct", "uri": "viking://resources/repo/a.py"},
    )

    result = await handler.on_dequeue(_build_operation_payload(msg))

    assert result.outcome is ProcessOutcome.FAILED
    assert "missing_fields=['vector']" in result.error


@pytest.mark.asyncio
async def test_embedding_handler_merge_action_reads_and_merges_before_full_upsert(monkeypatch):
    embedder = _DummyEmbedder()
    config = _DummyConfig(embedder)
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: config,
    )
    captured = {}

    class _MergingVikingDB:
        is_closing = False
        uses_content_field = False

        async def get_strict(self, ids, *, ctx):
            captured["read"] = (list(ids), ctx.account_id)
            return [
                {
                    "id": ids[0],
                    "context_type": "memory",
                    "search_tags": ["env=old", "memory_type=preferences"],
                    "created_at": "old",
                }
            ]

        async def upsert(self, data, *, ctx, options=UpsertOptions()):
            captured["data"] = dict(data)
            captured["options"] = options
            return data["id"]

    handler = TextEmbeddingHandler(_MergingVikingDB())
    msg = EmbeddingMsg(
        message="body",
        action=IndexAction.MERGE,
        context_data={
            "id": "generated-id",
            "_upsert_record_id": "generated-id",
            "_upsert_options": {"extracted_memory_type": "events"},
            "uri": "viking://user/alice/peers/memories/memories/events/event.md",
            "account_id": "acct",
            "context_type": "memory",
            "abstract": "summary",
        },
        update_fields={"search_tags": ["scope=new"]},
        field_modes={"search_tags": "append"},
    )

    result = await handler.on_dequeue(_build_operation_payload(msg))

    assert result.outcome is ProcessOutcome.SUCCESS
    assert captured["read"] == (["generated-id"], "acct")
    assert set(captured["data"]["search_tags"]) == {"env=old", "memory_type=events", "scope=new"}
    assert captured["data"]["created_at"] == "old"
    assert captured["options"].partial_update is False


@pytest.mark.asyncio
async def test_embedding_handler_merge_not_found_creates_from_generated_vector(monkeypatch):
    config = _DummyConfig(_DummyEmbedder())
    monkeypatch.setattr("openviking_cli.utils.config.get_openviking_config", lambda: config)
    captured = {}

    class _MissingVikingDB:
        is_closing = False
        uses_content_field = False

        async def get_strict(self, ids, *, ctx):
            return []

        async def upsert(self, data, *, ctx, options=UpsertOptions()):
            captured["data"] = dict(data)
            return data["id"]

    handler = TextEmbeddingHandler(_MissingVikingDB())
    msg = EmbeddingMsg(
        message="body",
        action=IndexAction.MERGE,
        context_data={
            "_upsert_record_id": "generated-id",
            "uri": "viking://resources/repo/a.py",
            "account_id": "acct",
            "level": 2,
            "abstract": "summary",
        },
        update_fields={"search_tags": ["scope=new"]},
        field_modes={"search_tags": "append"},
    )

    result = await handler.on_dequeue(_build_operation_payload(msg))

    assert result.outcome is ProcessOutcome.SUCCESS
    assert captured["data"]["id"] == "generated-id"
    assert captured["data"]["vector"] == [0.1, 0.2]
    assert captured["data"]["search_tags"] == ["scope=new"]


@pytest.mark.asyncio
@pytest.mark.parametrize("action", [IndexAction.UPSERT, IndexAction.MERGE])
@pytest.mark.parametrize(
    ("stored_size", "new_size", "read_fails"),
    [
        (0, None, False),
        (123, None, False),
        (123, 0, False),
        (None, None, False),
        (123, None, True),
    ],
)
async def test_embedding_handler_preserves_size_when_stat_unavailable(
    monkeypatch, action, stored_size, new_size, read_fails
):
    config = _DummyConfig(_DummyEmbedder())
    monkeypatch.setattr("openviking_cli.utils.config.get_openviking_config", lambda: config)
    metadata = {"other": {"version": 1}, "file_info": {"size": stored_size}}
    record = {"description": json.dumps(metadata)}
    db = SimpleNamespace(
        is_closing=False,
        uses_content_field=False,
        get_strict=AsyncMock(
            return_value=[record] if stored_size is not None else [],
            side_effect=RuntimeError("read failed") if read_fails else None,
        ),
        upsert=AsyncMock(return_value="file-l2"),
    )
    msg = EmbeddingMsg(
        message="body",
        action=action,
        context_data={
            "_upsert_record_id": "file-l2",
            "uri": "viking://resources/repo/a.py",
            "account_id": "acct",
            "level": 2,
            "abstract": "summary",
            "description": '{"file_info":{"size":null}}',
        },
    )
    _apply_file_info(msg, new_size)
    result = await TextEmbeddingHandler(db).on_dequeue(_build_operation_payload(msg))
    if read_fails:
        assert result.outcome is ProcessOutcome.FAILED
        assert "read failed" in result.error
        db.upsert.assert_not_awaited()
        return
    assert result.outcome is ProcessOutcome.SUCCESS
    data = db.upsert.await_args.args[0]
    expected_size = new_size if new_size is not None else stored_size
    assert file_size_from_metadata(data.get("description")) == expected_size
    assert "_preserve_file_size" not in data
    assert db.upsert.await_args.kwargs["options"].partial_update is False
    assert db.get_strict.await_count == int(action is IndexAction.MERGE or new_size is None)
    if new_size is None and stored_size is not None:
        assert deserialize_index_metadata(data["description"])["other"] == {"version": 1}


@pytest.mark.asyncio
@pytest.mark.parametrize("action", [IndexAction.UPSERT, IndexAction.MERGE])
@pytest.mark.parametrize("previous", ["", "legacy description"])
@pytest.mark.parametrize("incoming", [None, '{"other":{"version":2}}'])
async def test_embedding_handler_does_not_synthesize_empty_metadata(
    monkeypatch, action, previous, incoming
):
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: _DummyConfig(_DummyEmbedder()),
    )
    db = SimpleNamespace(
        is_closing=False,
        uses_content_field=False,
        get_strict=AsyncMock(return_value=[{"description": previous}]),
        upsert=AsyncMock(return_value="file-l2"),
    )
    msg = EmbeddingMsg(
        message="body",
        action=action,
        context_data={"uri": "viking://resources/a.md", "account_id": "acct", "level": 2},
    )
    if incoming is not None:
        msg.context_data["description"] = incoming
    _apply_file_info(msg, None)
    await TextEmbeddingHandler(db).write_embedding(msg)
    description = db.upsert.await_args.args[0].get("description")
    if incoming is None:
        assert description in (None, previous)
    else:
        assert deserialize_index_metadata(description) == {"other": {"version": 2}}


@pytest.mark.asyncio
async def test_embedding_handler_skips_noop_action_without_vector_db_or_embedder(monkeypatch):
    from openviking.storage.index_action import IndexAction

    config = _DummyConfig(_DummyEmbedder())
    monkeypatch.setattr("openviking_cli.utils.config.get_openviking_config", lambda: config)

    class _NoopVikingDB:
        is_closing = False

        def __getattr__(self, name):
            raise AssertionError(f"noop must not call {name}")

    handler = ProductionTextEmbeddingHandler(_NoopVikingDB())
    msg = EmbeddingMsg(
        message=None,
        context_data={"account_id": "acct", "uri": "viking://resources/repo"},
        action=IndexAction.NONE,
    )

    result = await handler.on_dequeue(_build_operation_payload(msg))

    assert result.outcome is ProcessOutcome.SUCCESS


@pytest.mark.asyncio
async def test_embedding_handler_builds_circuit_breaker_from_config(monkeypatch):
    class _DummyVikingDB:
        is_closing = False

    embedder = _DummyEmbedder()
    config = _DummyConfig(embedder)
    config.embedding.circuit_breaker = SimpleNamespace(
        failure_threshold=7,
        reset_timeout=60.0,
        max_reset_timeout=600.0,
    )
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: config,
    )

    handler = TextEmbeddingHandler(_DummyVikingDB())

    breaker = await handler.breaker()
    assert breaker._failure_threshold == 7
    assert breaker._base_reset_timeout == 60.0
    assert breaker._max_reset_timeout == 600.0


@pytest.mark.asyncio
async def test_init_context_collection_writes_embedding_metadata(monkeypatch):
    captured = {}

    class _FakeStorage:
        async def create_collection(self, name, schema):
            captured["name"] = name
            captured["schema"] = schema
            return True

    config = _DummyConfig(_DummyEmbedder())
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: config,
    )

    created = await init_context_collection(_FakeStorage())

    assert created is True
    description = captured["schema"]["Description"]
    assert "[openviking.embedding]" in description
    assert '"provider": "local"' in description
    assert '"model": "bge-small-zh-v1.5-f16"' in description


@pytest.mark.asyncio
async def test_init_context_collection_backfills_metadata_for_empty_legacy_collection(monkeypatch):
    updates = []
    schema_updates = []
    config = _DummyConfig(_DummyEmbedder(), backend="local")
    existing_schema = CollectionSchemas.context_collection("context", config.embedding.dimension)
    existing_fields = [field for field in existing_schema["Fields"] if field["FieldName"] != "tags"]
    existing_scalar_index = [field for field in existing_schema["ScalarIndex"] if field != "tags"]

    class _FakeStorage:
        async def create_collection(self, name, schema):
            del name, schema
            return False

        async def get_collection_meta(self):
            return {
                "Description": "Unified context collection",
                "Fields": existing_fields,
                "ScalarIndex": existing_scalar_index,
            }

        async def count(self):
            return 0

        async def update_collection_description(self, description):
            updates.append(description)
            return True

        async def update_collection_schema(self, fields, scalar_index):
            schema_updates.append((fields, scalar_index))

    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: config,
    )

    created = await init_context_collection(_FakeStorage())

    assert created is False
    assert len(updates) == 1
    assert '"provider": "local"' in updates[0]
    assert len(schema_updates) == 1
    fields, scalar_index = schema_updates[0]
    assert {field["FieldName"] for field in fields} - {
        field["FieldName"] for field in existing_fields
    } == {"tags"}
    assert set(scalar_index) - set(existing_scalar_index) == {"tags"}


@pytest.mark.asyncio
async def test_init_context_collection_rejects_mismatched_nonempty_collection(monkeypatch):
    """When embedding dimension mismatches for a non-empty collection, vectors are
    incompatible and the function requires a rebuild.
    """

    class _FakeStorage:
        async def create_collection(self, name, schema):
            del name, schema
            return False

        async def get_collection_meta(self):
            return {
                "Description": (
                    "Unified context collection\n\n[openviking.embedding]\n"
                    '{"dimension": 1024, "model": "text-embedding-3-small", '
                    '"model_identity": "text-embedding-3-small", "provider": "openai"}'
                )
            }

        async def count(self):
            return 3

        async def update_collection_description(self, description):  # pragma: no cover
            del description
            raise AssertionError("should not update mismatched non-empty collection")

    config = _DummyConfig(_DummyEmbedder())
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: config,
    )

    with pytest.raises(EmbeddingRebuildRequiredError, match="embedding dimension"):
        await init_context_collection(_FakeStorage())


def test_build_embedding_metadata_hashes_resolved_local_model_path(tmp_path):
    model_path = tmp_path / ".." / tmp_path.name / "model.gguf"
    expected = str(model_path.expanduser().resolve())
    config = _DummyConfig(_DummyEmbedder())
    config.embedding.dense.model_path = str(model_path)

    payload = _build_embedding_metadata(config)

    assert payload["provider"] == "local"
    assert payload["model"] == "bge-small-zh-v1.5-f16"
    assert payload["model_identity"] == hashlib.sha256(expected.encode("utf-8")).hexdigest()
    assert "schema_version" not in payload


@pytest.mark.asyncio
async def test_embedding_handler_skip_all_work_when_manager_is_closing(monkeypatch):
    class _ClosingVikingDB:
        is_closing = True

        async def upsert(self, _data, *, ctx):  # pragma: no cover - should never run
            raise AssertionError("upsert should not be called during shutdown")

    embedder = _DummyEmbedder()
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: _DummyConfig(embedder),
    )

    handler = TextEmbeddingHandler(_ClosingVikingDB())

    result = await handler.on_dequeue(_build_queue_payload())

    assert result.outcome is ProcessOutcome.SUCCESS
    assert result.value is None
    assert result.error is None
    assert embedder.calls == 0


@pytest.mark.asyncio
async def test_embedding_handler_open_breaker_logs_summary_instead_of_per_item_info(
    monkeypatch, caplog
):
    from openviking.utils.circuit_breaker import CircuitBreakerOpen

    class _QueueingVikingDB:
        is_closing = False
        has_queue_manager = True

        def __init__(self):
            self.enqueued = []

        async def enqueue_embedding_msg(self, msg):
            self.enqueued.append(msg)
            return None

    embedder = _DummyEmbedder()
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: _DummyConfig(embedder),
    )

    vikingdb = _QueueingVikingDB()
    handler = TextEmbeddingHandler(vikingdb)
    monkeypatch.setattr(
        await handler.breaker(),
        "check",
        lambda: (_ for _ in ()).throw(CircuitBreakerOpen("open")),
    )

    import openviking.storage.collection_schemas as collection_schemas

    monkeypatch.setattr(collection_schemas.logger, "propagate", False)
    collection_schemas.logger.addHandler(caplog.handler)
    collection_schemas.logger.setLevel(logging.INFO)
    try:
        with caplog.at_level(logging.INFO):
            first_result = await handler.on_dequeue(_build_queue_payload())
            second_result = await handler.on_dequeue(_build_queue_payload())
    finally:
        collection_schemas.logger.removeHandler(caplog.handler)

    infos = [record.message for record in caplog.records if record.levelno == logging.INFO]
    assert infos.count("Embedding circuit breaker is open; re-enqueueing messages") == 1
    for result in (first_result, second_result):
        assert result.outcome is ProcessOutcome.REQUEUED
        assert result.value is None
        assert result.error is None
    assert all(msg.failure_requeue_count == 0 for msg in vikingdb.enqueued)


@pytest.mark.asyncio
async def test_embedding_model_error_fails_without_reenqueue(monkeypatch):
    class _QueueingVikingDB:
        is_closing = False
        has_queue_manager = True

        def __init__(self):
            self.enqueued = []

        async def enqueue_embedding_msg(self, msg):
            self.enqueued.append(msg)

    class _ModelErrorEmbedder(_DummyEmbedder):
        async def embed_async(self, text: str, is_query: bool = False) -> EmbedResult:
            raise ModelError(ModelErrorKind.TRANSIENT_SERVICE_ERROR, "model request failed")

    vikingdb = _QueueingVikingDB()
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: _DummyConfig(_ModelErrorEmbedder()),
    )
    handler = TextEmbeddingHandler(vikingdb)

    result = await handler.on_dequeue(_build_queue_payload())

    assert result.outcome is ProcessOutcome.FAILED
    assert result.error is not None
    assert "model request failed" in result.error
    assert vikingdb.enqueued == []


@pytest.mark.asyncio
async def test_embedding_auth_error_fails_terminally_without_reenqueue(monkeypatch):
    """A credential (401/403) failure must fail terminally, not re-enqueue: an
    infinite re-enqueue holds the resource's tree lock and add-resource --wait
    open, and must not trip the circuit breaker (which re-enqueues too). #2916."""

    class _QueueingVikingDB:
        is_closing = False
        has_queue_manager = True

        def __init__(self):
            self.enqueued = []

        async def enqueue_embedding_msg(self, msg):
            self.enqueued.append(msg.id)
            return None

    class _AuthErrorEmbedder(_DummyEmbedder):
        async def embed_async(self, text: str, is_query: bool = False) -> EmbedResult:
            raise ModelError(
                ModelErrorKind.AUTHENTICATION_ERROR,
                "Error code: 401 - {'code': 'AuthenticationError'} Unauthorized",
                status_code=401,
            )

    vikingdb = _QueueingVikingDB()
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: _DummyConfig(_AuthErrorEmbedder()),
    )
    handler = TextEmbeddingHandler(vikingdb)

    result = await handler.on_dequeue(_build_queue_payload_for_account("acct"))

    assert result.outcome is ProcessOutcome.FAILED
    assert result.value is None
    assert result.error == (
        "Failed to generate embedding: "
        "Error code: 401 - {'code': 'AuthenticationError'} Unauthorized "
        "(uri=viking://resources/sample)"
    )
    assert vikingdb.enqueued == []  # terminal: not re-enqueued
    (await handler.breaker()).check()  # breaker not tripped (would raise if open)

    # The failing resource carries a structured per-resource error: exact uri,
    # canonical API error code, and the actionable kind-specific brief.
    assert len(result.errors) == 1
    detail = result.errors[0]
    assert isinstance(detail, dict)
    assert detail["uri"] == "viking://resources/sample"
    assert detail["err_brief"] == brief_for(ModelErrorKind.AUTHENTICATION_ERROR.value)
    assert detail["code"] == "UNAUTHENTICATED"
    assert detail["message"] == result.error

    # Synchronous inline write_embedding preserves the same canonical error code
    # instead of collapsing it to PROCESSING_ERROR (500).
    from openviking_cli.exceptions import OpenVikingError

    inline_msg = EmbeddingMsg.from_json(_build_queue_payload_for_account("acct")["data"])
    with pytest.raises(OpenVikingError) as exc_info:
        await handler.write_embedding(inline_msg)
    assert exc_info.value.code == "UNAUTHENTICATED"
    assert exc_info.value.details["errors"][0]["code"] == "UNAUTHENTICATED"


@pytest.mark.asyncio
@pytest.mark.parametrize("is_query", [True, False])
async def test_request_level_400_does_not_trip_account_breaker(monkeypatch, is_query):
    """One rejected input (e.g. an invalid image URL) must not open the
    account-wide breaker and block the next, valid embedding call."""

    class _RejectFirstEmbedder(_DummyEmbedder):
        async def embed_async(self, text: str, is_query: bool = False) -> EmbedResult:
            if self.calls == 0:
                self.calls += 1
                raise ModelError(
                    ModelErrorKind.INVALID_REQUEST,
                    "Error code: 400 - {'error': {'code': 'InvalidParameter', "
                    "'message': 'Invalid base64 image url'}}",
                    status_code=400,
                )
            return self.embed(text, is_query=is_query)

    embedder = _RejectFirstEmbedder()
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: _DummyConfig(embedder),
    )
    handler = TextEmbeddingHandler(SimpleNamespace(is_closing=False, has_queue_manager=True))
    provider = handler._embedding_provider

    with pytest.raises(ModelError, match="400"):
        await provider.embed("default", "bad input", is_query=is_query)

    (await handler.breaker()).check()  # would raise CircuitBreakerOpen if tripped
    result = await provider.embed("default", "good input", is_query=is_query)
    assert result.dense_vector == [0.1, 0.2]
    assert embedder.calls == 2


@pytest.mark.asyncio
async def test_embedding_handler_treats_shutdown_write_lock_as_success(monkeypatch):
    class _ClosingDuringUpsertVikingDB:
        uses_content_field = False

        def __init__(self):
            self.is_closing = False
            self.calls = 0

        async def upsert(self, _data, *, ctx, options=UpsertOptions()):
            assert options.partial_update is False
            self.calls += 1
            self.is_closing = True
            raise RuntimeError("IO error: lock /tmp/LOCK: already held by process")

    embedder = _DummyEmbedder()
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: _DummyConfig(embedder),
    )

    vikingdb = _ClosingDuringUpsertVikingDB()
    handler = TextEmbeddingHandler(vikingdb)

    result = await handler.on_dequeue(_build_queue_payload())

    assert result.outcome is ProcessOutcome.SUCCESS
    assert result.value is None
    assert result.error is None
    assert vikingdb.calls == 1
    assert embedder.calls == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("task_type", "level", "fail_write", "needs_lock"),
    [
        ("semantic_refresh", 0, False, True),
        ("semantic_refresh", 1, False, True),
        ("semantic_refresh", 0, True, True),
        ("content_write", 0, False, False),
    ],
)
async def test_directory_refresh_locks_only_its_index_commit(
    monkeypatch, task_type, level, fail_write, needs_lock
):
    uri = "viking://resources/team"
    path = "/local/default/resources/team"
    lease = {"id": "directory-index"}
    events = []
    embedder = _DummyEmbedder()
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config", lambda: _DummyConfig(embedder)
    )

    async def acquire(actual_path, *, timeout_secs):
        assert timeout_secs > 0
        assert actual_path == path and embedder.calls == 1
        events.append("lock")
        return lease

    async def release(actual_lease):
        assert actual_lease is lease
        events.append("unlock")

    fs = SimpleNamespace(
        _uri_to_path=lambda u, ctx: f"/local/{ctx.account_id}/{u.removeprefix('viking://')}",
        _async_agfs=SimpleNamespace(pathlock_acquire_exact=acquire, pathlock_release=release),
    )
    monkeypatch.setattr(getattr(fs_module, "_wrapped", fs_module), "get_viking_fs", lambda: fs)

    async def upsert(data, **kwargs):
        async def write():
            if needs_lock:
                assert events[-1] == "lock"
            events.append("write")
            if fail_write:
                raise RuntimeError("index write failed")

        if guard := kwargs.get("_commit_guard"):
            events.append("prepare")
            async with guard():
                await write()
        else:
            await write()
        return data["id"]

    handler = TextEmbeddingHandler(
        SimpleNamespace(is_closing=False, uses_content_field=False, upsert=upsert)
    )
    msg = EmbeddingMsg(
        message="directory summary",
        context_data={"uri": uri, "account_id": "default", "is_leaf": False, "level": level},
    )
    with bind_task_context("task", "default", "user", task_type=task_type):
        result = await handler.on_dequeue({"data": msg.to_json()})
    assert result.outcome is (ProcessOutcome.FAILED if fail_write else ProcessOutcome.SUCCESS)
    assert events == (["prepare", "lock", "write", "unlock"] if needs_lock else ["write"])

    if task_type == "semantic_refresh" and level == 0 and not fail_write:
        from openviking.storage.acl import AclSpec, AclUpdate

        ctx = SimpleNamespace(account_id="default")
        for options in (
            UpsertOptions(partial_update=True),
            UpsertOptions(acl_update=AclUpdate(uri=uri, acl=AclSpec(entries=()))),
        ):
            events.clear()
            assert (
                await handler._upsert_directory_refresh({"id": "record", "uri": uri}, ctx, options)
                == "record"
            )
            assert events == ["lock", "write", "unlock"]


@pytest.mark.asyncio
async def test_embedding_handler_propagates_account_id_on_success(monkeypatch):
    class _DummyVikingDB:
        is_closing = False

        async def upsert(self, _data, *, ctx, options=UpsertOptions()):
            return None

    captured: dict[str, object] = {}
    embedder = _DummyEmbedder()
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: _DummyConfig(embedder),
    )
    monkeypatch.setattr(
        "openviking.metrics.datasources.EmbeddingEventDataSource.record_success",
        staticmethod(lambda **kwargs: captured.update(kwargs)),
    )

    handler = TextEmbeddingHandler(_DummyVikingDB())
    await handler.on_dequeue(_build_queue_payload_for_account("acct-embed-success"))

    assert captured["account_id"] == "acct-embed-success"


@pytest.mark.asyncio
async def test_embedding_handler_materialize_content_read_failure_is_not_hidden(monkeypatch):
    class _DummyVikingDB:
        is_closing = False

    class _BrokenFS:
        async def read_file(self, uri, *, ctx):
            raise FileNotFoundError(uri)

    embedder = _DummyEmbedder()
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: _DummyConfig(embedder),
    )
    monkeypatch.setattr(
        getattr(fs_module, "_wrapped", fs_module), "get_viking_fs", lambda: _BrokenFS()
    )
    handler = TextEmbeddingHandler(_DummyVikingDB())
    msg = EmbeddingMsg(
        "embedding text",
        {
            "uri": "viking://resources/missing.txt",
            "account_id": "default",
            "abstract": "abstract fallback",
            "is_leaf": True,
            "context_type": "resource",
        },
    )
    ctx = RequestContext(user=UserIdentifier("default", "default"), role=Role.ROOT)

    with pytest.raises(FileNotFoundError):
        await handler._materialize_content(msg, ctx)


@pytest.mark.asyncio
async def test_embedding_handler_materialize_content_keeps_inline():
    original = "x" * (VIKINGDB_CONTENT_MAX_SIZE + 17)
    msg = EmbeddingMsg(
        original,
        {"abstract": "abstract fallback", "is_leaf": False, "account_id": "default"},
    )
    ctx = RequestContext(user=UserIdentifier("default", "default"), role=Role.ROOT)
    content = await ProductionTextEmbeddingHandler._materialize_content(msg, ctx)
    assert content == original[:VIKINGDB_CONTENT_MAX_SIZE]


@pytest.mark.asyncio
async def test_embedding_handler_materialize_content_uses_preloaded_source(monkeypatch):
    class _BrokenFS:
        async def read_file(self, uri, *, ctx):
            raise AssertionError(f"must not reread {uri}")

    monkeypatch.setattr(
        getattr(fs_module, "_wrapped", fs_module), "get_viking_fs", lambda: _BrokenFS()
    )
    original = "x" * (VIKINGDB_CONTENT_MAX_SIZE + 17)
    msg = EmbeddingMsg(
        "embedding text",
        {
            "uri": "viking://resources/current.txt",
            "abstract": "abstract",
            "is_leaf": True,
            "context_type": "resource",
            "account_id": "default",
            "_materialized_content": original,
        },
    )
    ctx = RequestContext(user=UserIdentifier("default", "default"), role=Role.ROOT)
    content = await ProductionTextEmbeddingHandler._materialize_content(msg, ctx)
    assert content == original[:VIKINGDB_CONTENT_MAX_SIZE]


@pytest.mark.asyncio
async def test_embedding_handler_propagates_account_id_on_error(monkeypatch):
    class _DummyVikingDB:
        is_closing = False
        has_queue_manager = False

    class _BrokenEmbedder:
        def prepare_embedding_input(self, content):
            return content

        def embed(self, text: str) -> EmbedResult:
            raise RuntimeError("boom")

        async def embed_async(self, text: str, is_query: bool = False) -> EmbedResult:
            del is_query
            return self.embed(text)

    captured: dict[str, object] = {}
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: _DummyConfig(_BrokenEmbedder()),
    )
    monkeypatch.setattr(
        "openviking.metrics.datasources.EmbeddingEventDataSource.record_error",
        staticmethod(lambda **kwargs: captured.update(kwargs)),
    )

    handler = TextEmbeddingHandler(_DummyVikingDB())
    await handler.on_dequeue(_build_queue_payload_for_account("acct-embed-error"))

    assert captured["account_id"] == "acct-embed-error"


@pytest.mark.asyncio
async def test_embedding_handler_truncates_queue_input_before_embed(monkeypatch):
    class _CapturingVikingDB:
        is_closing = False

        async def upsert(self, _data, *, ctx, options=UpsertOptions()):
            return "rec-1"

    class _CapturingEmbedder(DenseEmbedderBase):
        def __init__(self):
            super().__init__("capturing-test", config={"max_input_tokens": 10})
            self.text = None

        def embed(self, text: str, is_query: bool = False) -> EmbedResult:
            del is_query
            self.text = text
            return EmbedResult(dense_vector=[0.1, 0.2])

        def get_dimension(self) -> int:
            return 2

    embedder = _CapturingEmbedder()
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: _DummyConfig(embedder, max_input_tokens=10),
    )

    handler = TextEmbeddingHandler(_CapturingVikingDB())
    payload = _build_queue_payload()
    queue_data = json.loads(payload["data"])
    queue_data["payload"]["message"] = " ".join(f"token-{idx}" for idx in range(200))
    payload["data"] = json.dumps(queue_data)

    await handler.on_dequeue(payload)

    assert embedder.text is not None
    assert embedder.text.endswith("...(truncated for embedding)")
    assert "token-199" not in embedder.text


@pytest.mark.asyncio
async def test_embedding_handler_drops_input_too_large_without_requeue(monkeypatch):
    class _QueueingVikingDB:
        is_closing = False
        has_queue_manager = True

        def __init__(self):
            self.enqueued = []

        async def enqueue_embedding_msg(self, msg):
            self.enqueued.append(msg)
            return None

    class _OversizedInputEmbedder:
        def prepare_embedding_input(self, content):
            return content

        def embed(self, text: str, is_query: bool = False) -> EmbedResult:
            del text, is_query
            raise ModelError(
                ModelErrorKind.INPUT_TOO_LARGE,
                "Malformed input request: expected maxLength: 50000, actual: 75000",
                status_code=413,
            )

        async def embed_async(self, text: str, is_query: bool = False) -> EmbedResult:
            return self.embed(text, is_query=is_query)

    vikingdb = _QueueingVikingDB()
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: _DummyConfig(_OversizedInputEmbedder()),
    )

    handler = TextEmbeddingHandler(vikingdb)

    result = await handler.on_dequeue(_build_queue_payload())

    assert result.outcome is ProcessOutcome.FAILED
    assert result.value is None
    assert result.error == (
        "Failed to generate embedding: "
        "Malformed input request: expected maxLength: 50000, actual: 75000 "
        "(uri=viking://resources/sample)"
    )
    assert vikingdb.enqueued == []
    assert (await handler.breaker())._failure_count == 0


@pytest.mark.asyncio
async def test_embedding_handler_preserves_parent_uri_for_backend_upsert_logic(monkeypatch):
    captured = {}

    class _CapturingVikingDB:
        is_closing = False
        mode = "local"
        uses_content_field = False

        async def upsert(self, data, *, ctx, options=UpsertOptions()):
            assert options.partial_update is False
            captured["data"] = dict(data)
            return "rec-1"

    embedder = _DummyEmbedder()
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: _DummyConfig(embedder),
    )

    handler = TextEmbeddingHandler(_CapturingVikingDB())
    payload = _build_queue_payload()
    queue_data = json.loads(payload["data"])
    queue_data["payload"]["context_data"]["parent_uri"] = "viking://resources"
    payload["data"] = json.dumps(queue_data)

    result = await handler.on_dequeue(payload)

    assert result.outcome is ProcessOutcome.SUCCESS
    assert result.error is None
    assert result.value == {"vector_written": True}
    assert "data" in captured
    assert captured["data"]["parent_uri"] == "viking://resources"


@pytest.mark.asyncio
async def test_embedding_handler_honors_explicit_full_upsert(monkeypatch):
    captured = {}

    class _CapturingVikingDB:
        is_closing = False
        uses_content_field = False

        async def upsert(self, data, *, ctx, options=UpsertOptions()):
            captured["partial_update"] = options.partial_update
            return data["id"]

    embedder = _DummyEmbedder()
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: _DummyConfig(embedder),
    )
    payload = _build_queue_payload()
    queue_data = json.loads(payload["data"])
    queue_data["payload"]["context_data"]["_upsert_options"] = {"partial_update": False}
    payload["data"] = json.dumps(queue_data)

    await TextEmbeddingHandler(_CapturingVikingDB()).on_dequeue(payload)

    assert captured["partial_update"] is False


@pytest.mark.asyncio
async def test_embedding_handler_honors_existing_record_id_override(monkeypatch):
    captured = {}

    class _CapturingVikingDB:
        is_closing = False
        uses_content_field = False

        async def upsert(self, data, *, ctx, options=UpsertOptions()):
            captured["data"] = dict(data)
            return data["id"]

    embedder = _DummyEmbedder()
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: _DummyConfig(embedder),
    )
    payload = _build_queue_payload_for_account("acct-existing-id")
    queue_data = json.loads(payload["data"])
    queue_data["payload"]["context_data"]["_upsert_record_id"] = "id-from-vector-db"
    payload["data"] = json.dumps(queue_data)

    await TextEmbeddingHandler(_CapturingVikingDB()).on_dequeue(payload)

    assert captured["data"]["id"] == "id-from-vector-db"
    assert "_upsert_record_id" not in captured["data"]


@pytest.mark.asyncio
@pytest.mark.parametrize("write_result", ["stored-record", "", None])
async def test_embedding_handler_generates_id_and_reports_written_context(
    monkeypatch, write_result
):
    captured = {}

    class _CapturingVikingDB:
        is_closing = False
        uses_content_field = False

        async def upsert(self, data, *, ctx, options=UpsertOptions()):
            captured["data"] = dict(data)
            return write_result

    embedder = _DummyEmbedder()
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: _DummyConfig(embedder),
    )
    payload = _build_queue_payload_for_account("acct-new-id")
    queue_data = json.loads(payload["data"])
    queue_data["task_id"] = "task-1"
    queue_data["_task_work_id"] = "work-1"
    payload["data"] = json.dumps(queue_data)

    result = await TextEmbeddingHandler(_CapturingVikingDB()).on_dequeue(payload)

    assert captured["data"]["id"] == vector_record_id("acct-new-id", "viking://resources/sample", 2)
    if write_result:
        assert result.outcome is ProcessOutcome.SUCCESS
        assert result.value == {"vector_written": True}
    else:
        assert result.outcome is ProcessOutcome.FAILED
        assert result.value is None
        assert result.errors
        assert result.error and "no record ID" in result.error


def test_context_collection_uses_acl_mode_and_excludes_parent_uri():
    schema = CollectionSchemas.context_collection("ctx", 8)

    field_names = [field["FieldName"] for field in schema["Fields"]]
    acl_mode = next(field for field in schema["Fields"] if field["FieldName"] == "acl_mode")

    assert acl_mode == {
        "FieldName": "acl_mode",
        "FieldType": "string",
        "DefaultValue": "none",
    }
    assert "acl_mode" in schema["ScalarIndex"]
    for name in ("acl_direct_grants", "acl_inherited_grants"):
        assert next(field for field in schema["Fields"] if field["FieldName"] == name) == {
            "FieldName": name,
            "FieldType": "list<string>",
            "DefaultValue": ["none"],
        }
        assert name in schema["ScalarIndex"]
    assert "acl_enabled" not in field_names
    assert "acl_enabled" not in schema["ScalarIndex"]
    assert "parent_uri" not in field_names
    # md5 fingerprint field backs incremental diff; it is a scalar value column,
    # not indexed (looked up alongside a URI/level scan, never filtered on).
    md5_field = next(field for field in schema["Fields"] if field["FieldName"] == "md5")
    assert md5_field == {"FieldName": "md5", "FieldType": "string", "DefaultValue": ""}
    assert "md5" not in schema["ScalarIndex"]
    assert "parent_uri" not in schema["ScalarIndex"]
    assert "acl_restricted" not in field_names
    assert "acl_restricted" not in schema["ScalarIndex"]


def test_volcengine_api_key_collection_reports_trusted_openviking_schema():
    collection = VolcengineApiKeyCollection(
        api_key="vk-test-token",
        host="https://vikingdb.example.com",
        meta_data={"ProjectName": "default", "CollectionName": "context", "IndexName": "default"},
    )

    meta = collection.get_meta_data()

    field_names = {field["FieldName"] for field in meta["Fields"]}
    assert "content" in field_names
    assert "search_tags" in field_names
    assert any(item.get("Field") == "content" for item in meta["FullText"])


def test_private_vikingdb_collection_raises_on_data_api_error(monkeypatch):
    class _Response:
        status_code = 403
        text = '{"code":"AccessDenied","message":"license state Downgraded rejects data write"}'

        def json(self):
            return {
                "code": "AccessDenied",
                "message": "license state Downgraded rejects data write",
            }

    collection = VikingDBCollection(
        host="https://vikingdb.example.com",
        meta_data={"ProjectName": "default", "CollectionName": "context"},
    )
    monkeypatch.setattr(collection.client, "do_req", lambda *args, **kwargs: _Response())

    with pytest.raises(VikingDBException, match="license state Downgraded") as exc_info:
        collection.upsert_data([{"id": "rec-1", "content": "hello"}])

    assert exc_info.value.status_code == 403
    assert exc_info.value.code == "AccessDenied"
    assert exc_info.value.error_type == "http_client_error"
    assert exc_info.value.retryable is False
    assert exc_info.value.action == "/api/vikingdb/data/upsert"


def test_private_vikingdb_collection_get_meta_data_raises_in_strict_mode(monkeypatch):
    class _Response:
        status_code = 503
        text = '{"code":"InternalError","message":"service unavailable"}'

        def json(self):
            return {"code": "InternalError", "message": "service unavailable"}

    collection = VikingDBCollection(
        host="https://vikingdb.example.com",
        meta_data={"ProjectName": "default", "CollectionName": "context"},
    )
    monkeypatch.setattr(collection.client, "do_req", lambda *args, **kwargs: _Response())

    with pytest.raises(VikingDBException) as exc_info:
        Collection(collection).get_meta_data(raise_on_error=True)

    assert exc_info.value.status_code == 503
    assert exc_info.value.retryable is True


def test_private_vikingdb_collection_marks_server_error_retryable(monkeypatch):
    class _Response:
        status_code = 503
        text = '{"code":"ServiceUnavailable","message":"temporarily unavailable"}'

        def json(self):
            return {
                "code": "ServiceUnavailable",
                "message": "temporarily unavailable",
            }

    collection = VikingDBCollection(
        host="https://vikingdb.example.com",
        meta_data={"ProjectName": "default", "CollectionName": "context"},
    )
    monkeypatch.setattr(collection.client, "do_req", lambda *args, **kwargs: _Response())

    with pytest.raises(VikingDBException) as exc_info:
        collection.upsert_data([{"id": "rec-1", "content": "hello"}])

    assert exc_info.value.status_code == 503
    assert exc_info.value.code == "ServiceUnavailable"
    assert exc_info.value.error_type == "http_server_error"
    assert exc_info.value.retryable is True


def test_private_vikingdb_client_wraps_connection_error(monkeypatch):
    from openviking.pysvr.volcengine import TransportError

    def _raise_transport_error(**kwargs):
        del kwargs
        raise TransportError("Request to /api/vikingdb/data/upsert failed: connection refused")

    client = VikingDBClient("https://vikingdb.example.com")
    monkeypatch.setattr(client._client, "request", _raise_transport_error)

    with pytest.raises(ConnectionError, match="connection refused") as exc_info:
        client.do_req(
            "POST",
            "/api/vikingdb/data/upsert",
            req_body={},
        )

    assert exc_info.value.status_code is None
    assert exc_info.value.error_type == "connection_error"
    assert exc_info.value.retryable is True
    assert exc_info.value.action == "/api/vikingdb/data/upsert"


@pytest.mark.parametrize(
    ("host", "expected_scheme", "expected_host", "expected_path"),
    [
        (
            "https://vikingdb.example.com",
            "https",
            "vikingdb.example.com",
            "/api/vikingdb/data/upsert",
        ),
        (
            "http://proxy.internal/vikingdb",
            "http",
            "proxy.internal",
            "/vikingdb/api/vikingdb/data/upsert",
        ),
        (
            "http://proxy.internal:8080/vikingdb/",
            "http",
            "proxy.internal:8080",
            "/vikingdb/api/vikingdb/data/upsert",
        ),
        (
            "proxy.internal:8080/vikingdb",
            "https",
            "proxy.internal:8080",
            "/vikingdb/api/vikingdb/data/upsert",
        ),
        ("localhost:8080", "https", "localhost:8080", "/api/vikingdb/data/upsert"),
    ],
)
def test_private_vikingdb_client_keeps_host_path_prefix(
    monkeypatch, host, expected_scheme, expected_host, expected_path
):
    captured = {}

    def _capture(**kwargs):
        captured.update(kwargs)
        return SimpleNamespace(status_code=200)

    client = VikingDBClient(host)
    monkeypatch.setattr(client._client, "request", _capture)

    client.do_req("POST", "/api/vikingdb/data/upsert", req_body={})

    assert captured["scheme"] == expected_scheme
    assert captured["host"] == expected_host
    assert captured["path"] == expected_path


def test_resource_service_raises_on_queue_status_errors():
    from openviking_cli.exceptions import OpenVikingError

    status = {
        "embedding": {"processed_count": 1, "error_count": 1, "errors": ["AccessDenied"]},
        "indexing": {"processed_count": 0, "error_count": 0, "errors": []},
    }

    with pytest.raises(InternalError, match="queue processing failed") as exc_info:
        ResourceService._raise_queue_status_errors(status)

    assert "AccessDenied" in str(exc_info.value)

    coded_status = {
        "Embedding": {
            "processed": 0,
            "error_count": 1,
            "errors": [{"message": "401 Unauthorized", "code": "UNAUTHENTICATED"}],
        },
        "Semantic": {"processed": 1, "error_count": 0, "errors": []},
    }
    with pytest.raises(OpenVikingError) as coded_exc:
        ResourceService._raise_queue_status_errors(coded_status)
    assert coded_exc.value.code == "UNAUTHENTICATED"


@pytest.mark.parametrize(
    ("collection_type", "credentials"),
    [
        pytest.param(
            VolcengineApiKeyCollection,
            {"api_key": "vk-test-token", "host": "https://vikingdb.example.com"},
            id="volcengine-api-key",
        ),
        pytest.param(
            VolcengineCollection,
            {"ak": "ak", "sk": "sk", "region": "cn-beijing"},
            id="volcengine-aksk",
        ),
        pytest.param(
            VikingDBCollection,
            {"host": "https://vikingdb.example.com"},
            id="private-vikingdb",
        ),
    ],
)
def test_vikingdb_requests_tolerate_schema_drift(monkeypatch, collection_type, credentials):
    collection = collection_type(
        **credentials,
        meta_data={"ProjectName": "default", "CollectionName": "context", "IndexName": "default"},
    )
    calls = {}

    def capture_request(path, payload, **kwargs):
        calls[path] = payload
        return {}

    monkeypatch.setattr(collection, "_data_post", capture_request)
    records = [{"id": "rec-1", "content": "hello"}]
    patch = [{"id": "rec-1", "search_tags": ["tag"]}]
    collection.upsert_data(records)
    collection.update_data(patch)
    collection.fetch_data(["rec-1"])
    collection.search_by_vector("default", dense_vector=[0.1, 0.2])
    collection.search_by_id("default", "rec-1")
    collection.search_by_multimodal("default", text="hello")
    collection.search_by_random("default")
    collection.search_by_keywords("default", query="hello", mode="bm25", fields=["content"])
    collection.search_by_scalar("default", field="updated_at")

    prefix = "/api/vikingdb/data"
    assert set(calls) == {
        f"{prefix}/{operation}"
        for operation in (
            "upsert",
            "update",
            "fetch_in_collection",
            "search/vector",
            "search/id",
            "search/multi_modal",
            "search/random",
            "search/keywords",
            "search/scalar",
        )
    }
    for payload in calls.values():
        assert payload["project"] == "default"
        assert payload["collection_name"] == "context"
        assert payload["ignore_unknown_fields"] is True

    assert calls[f"{prefix}/upsert"]["data"] == records
    assert calls[f"{prefix}/upsert"]["ttl"] == 0
    assert calls[f"{prefix}/update"]["data"] == patch
    keyword_payload = calls[f"{prefix}/search/keywords"]
    assert (keyword_payload["query"], keyword_payload["mode"], keyword_payload["fields"]) == (
        "hello",
        "bm25",
        ["content"],
    )


@pytest.mark.asyncio
async def test_init_context_collection_uses_backend_specific_schema(monkeypatch):
    captured = {}

    class _Storage:
        async def create_collection(self, name, schema):
            captured["name"] = name
            captured["schema"] = schema
            return True

    embedder = _DummyEmbedder()
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: _DummyConfig(embedder, backend="volcengine"),
    )

    created = await init_context_collection(_Storage())

    assert created is True
    field_names = [field["FieldName"] for field in captured["schema"]["Fields"]]
    assert "parent_uri" not in field_names
    assert "parent_uri" not in captured["schema"]["ScalarIndex"]


@pytest.mark.asyncio
async def test_init_context_collection_excludes_parent_uri_for_local_backend(monkeypatch):
    captured = {}

    class _Storage:
        async def create_collection(self, name, schema):
            captured["name"] = name
            captured["schema"] = schema
            return True

    embedder = _DummyEmbedder()
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: _DummyConfig(embedder, backend="local"),
    )

    created = await init_context_collection(_Storage())

    assert created is True
    field_names = [field["FieldName"] for field in captured["schema"]["Fields"]]
    assert "parent_uri" not in field_names
    assert "parent_uri" not in captured["schema"]["ScalarIndex"]


@pytest.mark.asyncio
async def test_init_context_collection_skips_bootstrap_for_api_key_auth_mode_on_volcengine(
    monkeypatch,
):
    class _Storage:
        async def create_collection(self, name, schema):  # pragma: no cover
            del name, schema
            raise AssertionError("create_collection should not be called for data-plane backend")

        async def get_collection_meta(self):  # pragma: no cover
            raise AssertionError("get_collection_meta should not be called for data-plane backend")

        async def update_collection_description(self, description):  # pragma: no cover
            del description
            raise AssertionError(
                "update_collection_description should not be called for data-plane backend"
            )

    embedder = _DummyEmbedder()
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: _DummyConfig(
            embedder,
            backend="volcengine",
            volcengine_data_api_key="vk-test-token",
        ),
    )

    created = await init_context_collection(_Storage())

    assert created is False


def test_single_account_backend_filters_parent_uri_against_current_schema():
    class _Collection:
        def get_meta_data(self):
            return {
                "Fields": [
                    {"FieldName": "id"},
                    {"FieldName": "uri"},
                    {"FieldName": "abstract"},
                    {"FieldName": "account_id"},
                ]
            }

    class _Adapter:
        mode = "local"
        USE_CONTENT_FIELD = False

        def get_collection(self):
            return _Collection()

    backend = _SingleAccountBackend(
        config=VectorDBBackendConfig(backend="local", name="context", dimension=2),
        bound_account_id="acc1",
        shared_adapter=_Adapter(),
    )

    filtered = backend._filter_known_fields(
        {
            "id": "rec-1",
            "uri": "viking://resources/sample",
            "abstract": "sample",
            "account_id": "acc1",
            "parent_uri": "viking://resources",
        }
    )

    assert filtered == {
        "id": "rec-1",
        "uri": "viking://resources/sample",
        "abstract": "sample",
        "account_id": "acc1",
    }


@pytest.mark.asyncio
async def test_single_account_backend_upsert_drops_legacy_parent_uri_before_write():
    captured = {}

    class _Collection:
        def get_meta_data(self):
            return {
                "Fields": [
                    {"FieldName": "id"},
                    {"FieldName": "uri"},
                    {"FieldName": "abstract"},
                    {"FieldName": "active_count"},
                    {"FieldName": "account_id"},
                ]
            }

    class _Adapter:
        mode = "local"
        USE_CONTENT_FIELD = False

        def get_collection(self):
            return _Collection()

        def upsert(self, data):
            captured["data"] = dict(data)
            return ["rec-legacy"]

    backend = _SingleAccountBackend(
        config=VectorDBBackendConfig(backend="local", name="context", dimension=2),
        bound_account_id="acc1",
        shared_adapter=_Adapter(),
    )

    record_id = await backend.upsert(
        {
            "id": "rec-legacy",
            "uri": "viking://resources/sample",
            "abstract": "sample",
            "active_count": 2,
            "account_id": "acc1",
            "parent_uri": "viking://resources",
        }
    )

    assert record_id == "rec-legacy"
    assert captured["data"] == {
        "id": "rec-legacy",
        "uri": "viking://resources/sample",
        "abstract": "sample",
        "active_count": 2,
        "account_id": "acc1",
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "preparation,operation",
    [("default", "upsert"), ("custom", "upsert"), ("custom", "update"), ("reject", "upsert")],
)
async def test_single_account_backend_prepares_content_only_at_vector_write(preparation, operation):
    captured, prepared_inputs = {}, []
    full_content = "x" * (VIKINGDB_CONTENT_MAX_SIZE + 17)

    class _Collection:
        def get_meta_data(self):
            return {
                "Fields": [
                    {"FieldName": "id"},
                    {"FieldName": "uri"},
                    {"FieldName": "abstract"},
                    {"FieldName": "content", "FieldType": "text"},
                    {"FieldName": "account_id"},
                ]
            }

    class _Adapter:
        mode = "volcengine" if preparation == "default" else "custom"
        USE_CONTENT_FIELD = True

        def get_collection(self):
            return _Collection()

        def upsert(self, data):
            captured["data"] = dict(data)
            return [data["id"]]

        def update_data(self, data):
            return self.upsert(data[0])

    adapter = _Adapter()
    if preparation != "default":

        def prepare_content(value):
            prepared_inputs.append(value)
            if preparation == "reject":
                raise ValueError("content rejected")
            return "prepared:" + (value.decode("utf-8") if isinstance(value, bytes) else value)

        adapter.prepare_content_for_write = prepare_content
    backend = _SingleAccountBackend(
        config=VectorDBBackendConfig(backend="local", name="context", dimension=2),
        bound_account_id="acc1",
        shared_adapter=adapter,
    )
    source_content = full_content.encode("utf-8") if operation == "update" else full_content
    source_data = {
        "id": "rec-large",
        "uri": "viking://resources/large.txt",
        "abstract": "sample",
        "content": source_content,
        "account_id": "acc1",
    }
    if preparation == "reject":
        with pytest.raises(ValueError, match="content rejected"):
            await backend.upsert(source_data)
        assert not captured
    else:
        result = await getattr(backend, operation)(source_data)
        if operation == "upsert":
            assert result == "rec-large"
        else:
            assert not result.error_message
        expected = (
            full_content[:VIKINGDB_CONTENT_MAX_SIZE]
            if preparation == "default"
            else "prepared:" + full_content
        )
        assert captured["data"]["content"] == expected
    assert source_data["content"] == source_content
    assert prepared_inputs == ([] if preparation == "default" else [source_content])


@pytest.mark.asyncio
async def test_single_account_backend_drops_content_for_non_vikingdb_backend():
    """Non-VikingDB backends (USE_CONTENT_FIELD=False) must not receive ``content``.

    The schema still declares ``content`` for cross-backend compatibility, but only
    VikingDB uses it. For every other backend the (potentially huge) content payload is
    dropped on write, and the schema-required text field is not re-added as an empty
    placeholder either.
    """
    captured = {}
    full_content = "x" * (1024 * 1024 + 17)

    class _Collection:
        def get_meta_data(self):
            return {
                "Fields": [
                    {"FieldName": "id"},
                    {"FieldName": "uri"},
                    {"FieldName": "abstract", "FieldType": "text"},
                    {"FieldName": "content", "FieldType": "text"},
                    {"FieldName": "account_id"},
                ]
            }

    class _Adapter:
        mode = "local"
        USE_CONTENT_FIELD = False

        def get_collection(self):
            return _Collection()

        def upsert(self, data):
            captured["data"] = dict(data)
            return [data["id"]]

    backend = _SingleAccountBackend(
        config=VectorDBBackendConfig(backend="local", name="context", dimension=2),
        bound_account_id="acc1",
        shared_adapter=_Adapter(),
    )

    record_id = await backend.upsert(
        {
            "id": "rec-1",
            "uri": "viking://resources/large.txt",
            "content": full_content,
            "account_id": "acc1",
        }
    )

    assert record_id == "rec-1"
    # ``content`` is neither written nor re-added as an empty placeholder.
    assert "content" not in captured["data"]
    # Other schema-required text fields (e.g. abstract) are still backfilled empty.
    assert captured["data"]["abstract"] == ""


def test_vikingdb_text_field_byte_limit_is_one_mb_and_utf8_safe():
    text = "a" * (1024 * 1024) + "😀"

    truncated = _truncate_text_field(text)

    assert VIKINGDB_TEXT_FIELD_BYTE_LIMIT == 1024 * 1024
    assert len(truncated.encode("utf-8")) == VIKINGDB_TEXT_FIELD_BYTE_LIMIT
    assert truncated == "a" * VIKINGDB_TEXT_FIELD_BYTE_LIMIT


@pytest.mark.asyncio
async def test_single_account_backend_update_runs_adapter_in_threadpool():
    calls = []
    event_loop_thread = threading.get_ident()
    adapter_threads = []

    class _Collection:
        def get_meta_data(self):
            adapter_threads.append(threading.get_ident())
            return {
                "Fields": [
                    {"FieldName": "id"},
                    {"FieldName": "uri"},
                    {"FieldName": "abstract"},
                    {"FieldName": "account_id"},
                ]
            }

    class _Adapter:
        mode = "local"
        USE_CONTENT_FIELD = False

        def get_collection(self):
            return _Collection()

        def update_data(self, data):
            adapter_threads.append(threading.get_ident())
            calls.append(data)
            return [data[0]["id"]]

    backend = _SingleAccountBackend(
        config=VectorDBBackendConfig(backend="local", name="context", dimension=2),
        bound_account_id="acc1",
        shared_adapter=_Adapter(),
    )

    result = await backend.update(
        {
            "id": "rec-1",
            "uri": "viking://resources/sample",
            "abstract": "sample",
            "account_id": "acc1",
            "unknown": "legacy",
        }
    )

    assert result.ok is True
    assert result.ids == ["rec-1"]
    assert result.updated_count == 1
    assert result.error_code is None
    assert result.error_message is None
    assert len(adapter_threads) == 2
    assert all(thread_id != event_loop_thread for thread_id in adapter_threads)
    assert calls == [
        [
            {
                "id": "rec-1",
                "uri": "viking://resources/sample",
                "abstract": "sample",
                "account_id": "acc1",
            }
        ],
    ]


@pytest.mark.asyncio
async def test_single_account_backend_partial_update_does_not_fill_omitted_text_or_vector_fields():
    calls = []

    class _Collection:
        def get_meta_data(self):
            return {
                "Fields": [
                    {"FieldName": "id", "FieldType": "string"},
                    {"FieldName": "abstract", "FieldType": "string"},
                    {"FieldName": "content", "FieldType": "text"},
                    {"FieldName": "vector", "FieldType": "vector"},
                    {"FieldName": "search_tags", "FieldType": "list<string>"},
                    {"FieldName": "account_id", "FieldType": "string"},
                ]
            }

    class _Adapter:
        mode = "local"
        USE_CONTENT_FIELD = True

        def get_collection(self):
            return _Collection()

        def update_data(self, data):
            calls.append(data)
            return [data[0]["id"]]

    backend = _SingleAccountBackend(
        config=VectorDBBackendConfig(backend="local", name="context", dimension=2),
        bound_account_id="acc1",
        shared_adapter=_Adapter(),
    )

    result = await backend.update({"id": "rec-1", "search_tags": ["team=search"]})

    assert result.ok is True
    assert calls == [
        [
            {
                "id": "rec-1",
                "search_tags": ["team=search"],
                "account_id": "acc1",
            }
        ]
    ]


@pytest.mark.asyncio
async def test_bound_local_updates_preserve_omitted_fields_and_append_tags(tmp_path):
    config = VectorDBBackendConfig(backend="local", name="context", dimension=4, path=str(tmp_path))
    manager = VikingDBManager(config)
    manager.set_vector_config_resolver(
        SimpleNamespace(
            resolve=AsyncMock(
                return_value=SimpleNamespace(vectordb=config, dedicated_vectordb=False)
            )
        )
    )
    ctx = RequestContext(user=UserIdentifier("acc1", "alice"), role=Role(Role.USER))
    proxy = VikingDBManagerProxy(manager, ctx)
    key = "rec-1"
    uri = "viking://resources/sample"
    vector = [0.1, 0.2, 0.3, 0.4]

    try:
        assert await manager.create_collection(
            "context", CollectionSchemas.context_collection("context", 4)
        )
        assert (
            await proxy.upsert(
                {
                    "id": key,
                    "uri": uri,
                    "abstract": "before",
                    "name": "keep-me",
                    "tags": "legacy tags",
                    "search_tags": ["team=storage"],
                    "vector": vector,
                }
            )
            == key
        )

        result = await manager.update({"id": key, "abstract": "after", "tags": ""}, ctx=ctx)
        assert result.ok
        assert result.ids == [key]
        assert result.updated_count == 1
        (updated,) = await proxy.get([key])
        assert (updated["abstract"], updated["tags"]) == ("after", "")
        assert updated["search_tags"] == ["team=storage"]

        assert (
            await proxy.upsert(
                {"id": key, "search_tags": ["source=runbook"]},
                options=UpsertOptions(partial_update=True, search_tag_mode="append"),
            )
            == key
        )
        (merged,) = await proxy.get([key])
        assert merged["id"] == key
        assert merged["account_id"] == "acc1"
        assert merged["uri"] == uri
        assert (merged["name"], merged["abstract"], merged["tags"]) == ("keep-me", "after", "")
        assert merged["search_tags"] == ["team=storage", "source=runbook"]
        assert merged["vector"] == pytest.approx(vector)
    finally:
        await manager.close()


@pytest.mark.asyncio
async def test_single_account_backend_update_injects_bound_account_id(monkeypatch):
    calls = []

    class _Collection:
        def get_meta_data(self):
            return {
                "Fields": [
                    {"FieldName": "id"},
                    {"FieldName": "abstract"},
                    {"FieldName": "account_id"},
                ]
            }

    class _Adapter:
        mode = "local"
        USE_CONTENT_FIELD = False

        def get_collection(self):
            return _Collection()

        def update_data(self, data):
            calls.append(("update_data_payload", data))
            return [data[0]["id"]]

    backend = _SingleAccountBackend(
        config=VectorDBBackendConfig(backend="local", name="context", dimension=2),
        bound_account_id="acc1",
        shared_adapter=_Adapter(),
    )

    result = await backend.update({"id": "rec-1", "abstract": "patched"})

    assert result.ok is True
    assert result.ids == ["rec-1"]
    assert result.updated_count == 1
    assert calls == [
        (
            "update_data_payload",
            [{"id": "rec-1", "abstract": "patched", "account_id": "acc1"}],
        )
    ]


@pytest.mark.asyncio
async def test_single_account_backend_update_requires_id_before_adapter_call():
    class _Collection:
        def get_meta_data(self):
            return {"Fields": [{"FieldName": "id"}, {"FieldName": "account_id"}]}

    class _Adapter:
        mode = "local"
        USE_CONTENT_FIELD = False

        def get_collection(self):
            return _Collection()

        def update_data(self, data):  # pragma: no cover - should never run
            raise AssertionError("update_data should not be called without id")

    backend = _SingleAccountBackend(
        config=VectorDBBackendConfig(backend="local", name="context", dimension=2),
        bound_account_id="acc1",
        shared_adapter=_Adapter(),
    )

    result = await backend.update({"abstract": "patched"})

    assert result.ok is False
    assert result.ids == []
    assert result.updated_count == 0
    assert result.error_code == "INVALID_ARGUMENT"
    assert "id is required for update" in (result.error_message or "")


@pytest.mark.asyncio
async def test_single_account_backend_update_rejects_invalid_context_type_without_adapter_call():
    calls = []

    class _Collection:
        def get_meta_data(self):
            return {
                "Fields": [
                    {"FieldName": "id"},
                    {"FieldName": "abstract"},
                    {"FieldName": "account_id"},
                    {"FieldName": "context_type"},
                ]
            }

    class _Adapter:
        mode = "local"
        USE_CONTENT_FIELD = False

        def get_collection(self):
            return _Collection()

        def update_data(self, data):  # pragma: no cover - should never run
            calls.append(data)
            raise AssertionError("update_data should not be called for invalid context_type")

    backend = _SingleAccountBackend(
        config=VectorDBBackendConfig(backend="local", name="context", dimension=2),
        bound_account_id="acc1",
        shared_adapter=_Adapter(),
    )

    result = await backend.update(
        {
            "id": "rec-1",
            "abstract": "patched",
            "context_type": "not-a-real-type",
        }
    )

    assert result.ok is False
    assert result.ids == []
    assert result.updated_count == 0
    assert result.error_code == "INVALID_ARGUMENT"
    assert "Invalid context_type" in (result.error_message or "")
    assert calls == []


@pytest.mark.asyncio
async def test_single_account_backend_update_returns_structured_error_when_adapter_update_fails():
    class _Collection:
        def get_meta_data(self):
            return {
                "Fields": [
                    {"FieldName": "id"},
                    {"FieldName": "abstract"},
                    {"FieldName": "account_id"},
                ]
            }

    class _Adapter:
        mode = "local"
        USE_CONTENT_FIELD = False

        def get_collection(self):
            return _Collection()

        def update_data(self, data):
            del data
            raise RuntimeError("backend exploded")

    backend = _SingleAccountBackend(
        config=VectorDBBackendConfig(backend="local", name="context", dimension=2),
        bound_account_id="acc1",
        shared_adapter=_Adapter(),
    )

    result = await backend.update({"id": "rec-1", "abstract": "patched"})

    assert result.ok is False
    assert result.ids == []
    assert result.updated_count == 0
    assert result.error_code == "UPDATE_FAILED"
    assert "backend exploded" in (result.error_message or "")


@pytest.mark.asyncio
async def test_single_account_backend_update_returns_not_found_when_adapter_reports_missing_record():
    class _Collection:
        def get_meta_data(self):
            return {
                "Fields": [
                    {"FieldName": "id"},
                    {"FieldName": "abstract"},
                    {"FieldName": "account_id"},
                ]
            }

    class _Adapter:
        mode = "local"
        USE_CONTENT_FIELD = False

        def get_collection(self):
            return _Collection()

        def update_data(self, data):
            del data
            raise ValueError("record not found for primary key(s): ['rec-404']")

    backend = _SingleAccountBackend(
        config=VectorDBBackendConfig(backend="local", name="context", dimension=2),
        bound_account_id="acc1",
        shared_adapter=_Adapter(),
    )

    result = await backend.update({"id": "rec-404", "abstract": "patched"})

    assert result.ok is False
    assert result.ids == []
    assert result.updated_count == 0
    assert result.error_code == "NOT_FOUND"
    assert "record not found" in (result.error_message or "")


@pytest.mark.asyncio
async def test_single_account_backend_upsert_partial_update_reads_then_upserts_existing_record():
    calls = []

    class _Collection:
        def get_meta_data(self):
            return {
                "Fields": [
                    {"FieldName": "id", "FieldType": "string"},
                    {"FieldName": "uri", "FieldType": "path"},
                    {"FieldName": "abstract", "FieldType": "string"},
                    {"FieldName": "account_id", "FieldType": "string"},
                ]
            }

    class _Adapter:
        mode = "local"
        USE_CONTENT_FIELD = False

        def get_collection(self):
            return _Collection()

        def get(self, ids):
            calls.append(("get", ids))
            return [
                {
                    "id": "rec-1",
                    "abstract": "before",
                    "account_id": "acc1",
                    "uri": "viking://resources/old",
                }
            ]

        def upsert(self, data):
            calls.append(("upsert", data))
            return ["rec-1"]

    backend = _SingleAccountBackend(
        config=VectorDBBackendConfig(backend="local", name="context", dimension=2),
        bound_account_id="acc1",
        shared_adapter=_Adapter(),
    )

    result = await backend.upsert(
        {"id": "rec-1", "abstract": "patched"},
        options=UpsertOptions(partial_update=True),
    )

    assert result == "rec-1"
    assert calls == [
        ("get", ["rec-1"]),
        (
            "upsert",
            {
                "id": "rec-1",
                "abstract": "patched",
                "account_id": "acc1",
                "uri": "viking://resources/old",
            },
        ),
    ]


@pytest.mark.asyncio
async def test_single_account_backend_upsert_partial_update_append_merges_search_tags_at_write():
    calls = []

    class _Collection:
        def get_meta_data(self):
            return {
                "Fields": [
                    {"FieldName": "id", "FieldType": "string"},
                    {"FieldName": "uri", "FieldType": "path"},
                    {"FieldName": "abstract", "FieldType": "string"},
                    {"FieldName": "search_tags", "FieldType": "list<string>"},
                    {"FieldName": "account_id", "FieldType": "string"},
                ]
            }

    class _Adapter:
        mode = "local"
        USE_CONTENT_FIELD = False

        def get_collection(self):
            return _Collection()

        def get(self, ids):
            calls.append(("get", ids))
            return [
                {
                    "id": "rec-1",
                    "abstract": "before",
                    "account_id": "acc1",
                    "uri": "viking://resources/demo.md",
                    "search_tags": ["owner=alice", "env=dev"],
                }
            ]

        def upsert(self, data):
            calls.append(("upsert", data))
            return ["rec-1"]

    backend = _SingleAccountBackend(
        config=VectorDBBackendConfig(backend="local", name="context", dimension=2),
        bound_account_id="acc1",
        shared_adapter=_Adapter(),
    )

    result = await backend.upsert(
        {
            "id": "rec-1",
            "abstract": "patched",
            "search_tags": ["env=prod", "team=search"],
        },
        options=UpsertOptions(partial_update=True, search_tag_mode="append"),
    )

    assert result == "rec-1"
    assert calls == [
        ("get", ["rec-1"]),
        (
            "upsert",
            {
                "id": "rec-1",
                "abstract": "patched",
                "account_id": "acc1",
                "uri": "viking://resources/demo.md",
                "search_tags": ["owner=alice", "env=prod", "team=search"],
            },
        ),
    ]


@pytest.mark.asyncio
async def test_single_account_backend_upsert_partial_update_creates_when_record_does_not_exist():
    calls = []

    class _Collection:
        def get_meta_data(self):
            return {
                "Fields": [
                    {"FieldName": "id", "FieldType": "string", "IsPrimaryKey": True},
                    {"FieldName": "uri", "FieldType": "path"},
                    {"FieldName": "abstract", "FieldType": "string"},
                    {"FieldName": "vector", "FieldType": "vector", "Dim": 2},
                    {"FieldName": "sparse_vector", "FieldType": "sparse_vector"},
                    {"FieldName": "active_count", "FieldType": "int64"},
                    {"FieldName": "account_id", "FieldType": "string"},
                ]
            }

    class _Adapter:
        mode = "local"
        USE_CONTENT_FIELD = False

        def get_collection(self):
            return _Collection()

        def get(self, ids):
            calls.append(("get", ids))
            return []

        def upsert(self, data):
            calls.append(("upsert", data))
            return ["rec-404"]

    backend = _SingleAccountBackend(
        config=VectorDBBackendConfig(backend="local", name="context", dimension=2),
        bound_account_id="acc1",
        shared_adapter=_Adapter(),
    )

    result = await backend.upsert(
        {
            "id": "rec-404",
            "uri": "viking://resources/new",
            "abstract": "created",
            "unknown": "ignored",
        },
        options=UpsertOptions(partial_update=True),
    )

    assert result == "rec-404"
    assert calls[0] == (
        "get",
        ["rec-404"],
    )
    assert calls[1] == (
        "upsert",
        {
            "id": "rec-404",
            "uri": "viking://resources/new",
            "abstract": "created",
            "account_id": "acc1",
        },
    )


@pytest.mark.asyncio
async def test_single_account_backend_upsert_partial_update_raises_when_get_fails():
    class _Adapter:
        mode = "local"
        USE_CONTENT_FIELD = False

        def get(self, ids):
            del ids
            raise RuntimeError("backend exploded")

        def upsert(self, data):  # pragma: no cover - should never run
            raise AssertionError("upsert should not be called when get fails")

    backend = _SingleAccountBackend(
        config=VectorDBBackendConfig(backend="local", name="context", dimension=2),
        bound_account_id="acc1",
        shared_adapter=_Adapter(),
    )

    with pytest.raises(RuntimeError, match="backend exploded"):
        await backend.upsert(
            {"id": "rec-1", "abstract": "patched"},
            options=UpsertOptions(partial_update=True),
        )


@pytest.mark.asyncio
async def test_single_account_backend_count_raises_when_adapter_count_fails():
    class _Adapter:
        mode = "local"
        USE_CONTENT_FIELD = False

        def count(self, filter=None):
            del filter
            raise RuntimeError("count backend exploded")

    backend = _SingleAccountBackend(
        config=VectorDBBackendConfig(backend="local", name="context", dimension=2),
        bound_account_id="acc1",
        shared_adapter=_Adapter(),
    )

    with pytest.raises(RuntimeError, match="count backend exploded"):
        await backend.count()


@pytest.mark.asyncio
async def test_single_account_backend_upsert_without_partial_update_keeps_legacy_upsert_behavior():
    calls, events, written = [], [], {}
    locked = False
    fields = ["id", "uri", "abstract", "vector", "account_id", *ACL_CONTEXT_FIELDS]

    class _Adapter:
        mode = "local"
        USE_CONTENT_FIELD = False
        get_collection = staticmethod(
            lambda: SimpleNamespace(
                get_meta_data=lambda: {"Fields": [{"FieldName": f} for f in fields]}
            )
        )

        def upsert(self, data):
            calls.append(data)
            return [data["id"]]

    adapter = _Adapter()
    bound = _SingleAccountBackend(
        config=VectorDBBackendConfig(backend="local", name="context", dimension=2),
        bound_account_id="acc1",
        shared_adapter=adapter,
    )

    assert await bound.upsert({"id": "rec-1", "abstract": "patched"}) == "rec-1"
    assert calls == [{"id": "rec-1", "abstract": "patched", "account_id": "acc1"}]

    vdb = object.__new__(VikingVectorIndexBackend)
    vdb._get_backend_for_context = AsyncMock(return_value=bound)
    ctx = SimpleNamespace(account_id="acc1")

    @asynccontextmanager
    async def guard():
        nonlocal locked
        events.append("lock")
        locked = True
        try:
            yield
        finally:
            locked = False
            events.append("unlock")

    async def materialize_acl(records, _ctx):
        assert locked and not (ACL_CONTEXT_FIELDS & records[0].keys())
        events.append("acl")
        return [
            {
                **records[0],
                "acl_mode": "restricted",
                ACL_GRANT_FIELDS[0]: ["latest"],
                ACL_GRANT_FIELDS[1]: [],
                "unknown_acl": "drop",
            }
        ]

    vdb._materialize_acl_fields = materialize_acl
    rec = {
        "id": "rec-2",
        "uri": "viking://resources/team",
        "vector": [1, 0],
        ACL_GRANT_FIELDS[0]: ["stale"],
    }
    with pytest.raises(ValueError, match="full write"):
        await vdb.upsert(
            rec, ctx=ctx, options=UpsertOptions(partial_update=True), _commit_guard=guard
        )

    def prepare(data):
        assert not locked and not (ACL_CONTEXT_FIELDS & data.keys())
        events.append("prepare")
        return data

    def upsert_prepared(prepared, acl_fields):
        assert locked
        events.append("commit")
        written.update({**prepared, **acl_fields})
        return [prepared["id"]]

    adapter.prepare_upsert, adapter.upsert_prepared = prepare, upsert_prepared
    assert await vdb.upsert(rec, ctx=ctx, _commit_guard=guard) == "rec-2"
    assert events == ["prepare", "lock", "acl", "commit", "unlock"]
    assert written[ACL_GRANT_FIELDS[0]] == ["latest"]
    assert written[ACL_GRANT_FIELDS[1]] == [EMPTY_ACL_GRANT] and "unknown_acl" not in written

    def fail_prepare(_data):
        raise RuntimeError("prepare boom")

    events.clear()
    adapter.prepare_upsert = fail_prepare
    with pytest.raises(RuntimeError, match="prepare boom"):
        await vdb.upsert(rec, ctx=ctx, _commit_guard=guard)
    assert events == []

    # Fallback path and cancellation during locked commit still finish the write before unlock.
    started, finish = threading.Event(), threading.Event()
    adapter.prepare_upsert = None
    calls.clear()

    def blocked_upsert(data):
        assert locked
        started.set()
        assert finish.wait(5)
        events.append("commit")
        calls.append(data)
        return [data["id"]]

    adapter.upsert = blocked_upsert
    task = asyncio.create_task(vdb.upsert(rec, ctx=ctx, _commit_guard=guard))
    try:
        assert await asyncio.to_thread(started.wait, 5)
        task.cancel()
        await asyncio.sleep(0)
        assert bound._operations and not task.done()
    finally:
        finish.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert events == ["lock", "acl", "commit", "unlock"]
    assert calls[-1][ACL_GRANT_FIELDS[0]] == ["latest"] and not locked and not bound._operations


@pytest.mark.asyncio
async def test_volcengine_backend_upsert_partial_update_reads_then_upserts_existing_record():
    calls = []

    class _Collection:
        def get_meta_data(self):
            return {
                "Fields": [
                    {"FieldName": "id", "FieldType": "string"},
                    {"FieldName": "uri", "FieldType": "path"},
                    {"FieldName": "abstract", "FieldType": "string"},
                    {"FieldName": "account_id", "FieldType": "string"},
                ]
            }

    class _Adapter:
        mode = "volcengine"
        USE_CONTENT_FIELD = True

        def get(self, ids):
            calls.append(("get", ids))
            return [
                {
                    "id": "doc-1",
                    "uri": "viking://resources/volc",
                    "abstract": "before",
                    "account_id": "acc1",
                }
            ]

        def upsert(self, data):
            calls.append(("upsert", data))
            return ["doc-1"]

    backend = _SingleAccountBackend(
        config=VectorDBBackendConfig(
            backend="volcengine",
            name="context",
            dimension=2,
            volcengine=VolcengineConfig(ak="ak", sk="sk", region="cn-beijing"),
        ),
        bound_account_id="acc1",
        shared_adapter=_Adapter(),
    )

    result = await backend.upsert(
        {"id": "doc-1", "uri": "viking://resources/volc", "abstract": "patched"},
        options=UpsertOptions(partial_update=True),
    )

    assert result == "doc-1"
    assert calls == [
        (
            "get",
            ["doc-1"],
        ),
        (
            "upsert",
            {
                "id": "doc-1",
                "uri": "viking://resources/volc",
                "abstract": "patched",
                "account_id": "acc1",
            },
        ),
    ]


@pytest.mark.asyncio
async def test_volcengine_backend_upsert_partial_update_creates_when_record_does_not_exist():
    calls = []

    class _Collection:
        def get_meta_data(self):
            return {
                "Fields": [
                    {"FieldName": "id", "FieldType": "string"},
                    {"FieldName": "uri", "FieldType": "path"},
                    {"FieldName": "abstract", "FieldType": "string"},
                    {"FieldName": "vector", "FieldType": "vector", "Dim": 2},
                    {"FieldName": "sparse_vector", "FieldType": "sparse_vector"},
                    {"FieldName": "active_count", "FieldType": "int64"},
                    {"FieldName": "account_id", "FieldType": "string"},
                ]
            }

    class _Adapter:
        mode = "volcengine"
        USE_CONTENT_FIELD = True

        def get(self, ids):
            calls.append(("get", ids))
            return []

        def upsert(self, data):
            calls.append(("upsert", data))
            return ["doc-404"]

    backend = _SingleAccountBackend(
        config=VectorDBBackendConfig(
            backend="volcengine",
            name="context",
            dimension=2,
            volcengine=VolcengineConfig(ak="ak", sk="sk", region="cn-beijing"),
        ),
        bound_account_id="acc1",
        shared_adapter=_Adapter(),
    )

    result = await backend.upsert(
        {"id": "doc-404", "uri": "viking://resources/volc/new", "abstract": "created"},
        options=UpsertOptions(partial_update=True),
    )

    assert result == "doc-404"
    assert calls[0] == (
        "get",
        ["doc-404"],
    )
    assert calls[1] == (
        "upsert",
        {
            "id": "doc-404",
            "uri": "viking://resources/volc/new",
            "abstract": "created",
            "account_id": "acc1",
        },
    )


@pytest.mark.asyncio
async def test_viking_vector_index_backend_update_search_tags_updates_exact_uri_only(
    vector_backend_factory,
    tmp_path,
):
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.USER)
    backend = vector_backend_factory(
        VectorDBBackendConfig(backend="local", name="context", dimension=4, path=str(tmp_path))
    )
    root = "viking://resources/demo"
    uris = {"doc": f"{root}/doc.md", "neighbor": f"{root}/doc.md.backup"}
    try:
        assert await backend.create_collection(
            "context", CollectionSchemas.context_collection("context", 4)
        )
        ids = await backend.upsert_many(
            [
                {
                    "id": identifier,
                    "uri": uri,
                    "context_type": "resource",
                    "level": 2,
                    "vector": [1.0, 0.0, 0.0, 0.0],
                    "search_tags": ["existing=1"],
                }
                for identifier, uri in uris.items()
            ],
            ctx=ctx,
        )
        assert ids == list(uris)

        updated = await backend.update_search_tags(
            uris["doc"], ["target=doc"], mode="append", ctx=ctx
        )
        assert [record["id"] for record in updated] == ["doc"]

        records = await backend.get(list(uris), ctx=ctx)
        assert {record["id"]: record["search_tags"] for record in records} == {
            "doc": ["existing=1", "target=doc"],
            "neighbor": ["existing=1"],
        }
    finally:
        await backend.close()


@pytest.mark.asyncio
async def test_update_search_tags_with_levels_queries_directory_uri_only():
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.USER)
    directory_uri = "viking://resources/demo/doc.md"
    calls = {"filter": [], "get": [], "upsert_many": []}

    backend = VikingVectorIndexBackend.__new__(VikingVectorIndexBackend)

    async def _fake_filter(*, filter, limit, output_fields, ctx):
        calls["filter"].append(
            {
                "filter": filter,
                "limit": limit,
                "output_fields": list(output_fields),
                "account_id": ctx.account_id,
            }
        )
        return [
            {"id": "dir-l0", "uri": directory_uri, "level": 0},
            {"id": "dir-l1", "uri": directory_uri, "level": 1},
        ]

    async def _fake_get(ids, *, ctx):
        calls["get"].append((list(ids), ctx.account_id))
        return [
            {
                "id": "dir-l0",
                "uri": directory_uri,
                "level": 0,
                "vector": [0.1, 0.2],
                "search_tags": ["old=0"],
            },
            {
                "id": "dir-l1",
                "uri": directory_uri,
                "level": 1,
                "vector": [0.3, 0.4],
                "search_tags": ["old=1"],
            },
        ]

    async def _fake_upsert_many(data_list, *, ctx):
        del ctx
        calls["upsert_many"].append([dict(item) for item in data_list])
        return [item["id"] for item in data_list]

    backend.filter = _fake_filter
    backend.get = _fake_get
    backend.upsert_many = _fake_upsert_many

    updated = await backend.update_search_tags(
        directory_uri,
        ["team=search"],
        mode="append",
        levels=[0, 1],
        ctx=ctx,
    )

    assert len(updated) == 2
    assert len(calls["filter"]) == 1
    assert calls["filter"][0]["limit"] == 2
    assert "id" in calls["filter"][0]["output_fields"]
    assert calls["get"] == [(["dir-l0", "dir-l1"], ctx.account_id)]
    assert calls["upsert_many"] == [
        [
            {
                "id": "dir-l0",
                "uri": directory_uri,
                "level": 0,
                "vector": [0.1, 0.2],
                "search_tags": ["old=0", "team=search"],
            },
            {
                "id": "dir-l1",
                "uri": directory_uri,
                "level": 1,
                "vector": [0.3, 0.4],
                "search_tags": ["old=1", "team=search"],
            },
        ]
    ]


@pytest.mark.asyncio
async def test_update_search_tags_with_levels_skips_records_without_id():
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.USER)
    calls = {"filter": [], "get": [], "upsert_many": []}

    backend = VikingVectorIndexBackend.__new__(VikingVectorIndexBackend)

    async def _fake_filter(*, filter, limit, output_fields, ctx):
        del filter, limit, output_fields, ctx
        calls["filter"].append(True)
        return [
            {"id": "r1", "uri": "viking://resources/demo/doc.md", "level": 0},
            {"uri": "viking://resources/demo/missing-id.md", "level": 1},
            {"id": "r2", "uri": "viking://resources/demo/doc.md", "level": 2},
        ]

    async def _fake_get(ids, *, ctx):
        calls["get"].append((list(ids), ctx.account_id))
        return [
            {
                "id": "r1",
                "uri": "viking://resources/demo/doc.md",
                "level": 0,
                "search_tags": ["old=1"],
            },
            {
                "id": "r2",
                "uri": "viking://resources/demo/doc.md",
                "level": 2,
                "search_tags": None,
            },
        ]

    async def _fake_upsert_many(data_list, *, ctx):
        del ctx
        calls["upsert_many"].append([dict(item) for item in data_list])
        return [item["id"] for item in data_list]

    backend.filter = _fake_filter
    backend.get = _fake_get
    backend.upsert_many = _fake_upsert_many

    updated = await backend.update_search_tags(
        "viking://resources/demo/doc.md",
        ["team=search"],
        mode="append",
        levels=[0, 1, 2],
        ctx=ctx,
    )

    assert calls["filter"] == [True]
    assert calls["get"] == [(["r1", "r2"], ctx.account_id)]
    assert updated == [
        {
            "id": "r1",
            "uri": "viking://resources/demo/doc.md",
            "level": 0,
            "search_tags": ["old=1", "team=search"],
        },
        {
            "id": "r2",
            "uri": "viking://resources/demo/doc.md",
            "level": 2,
            "search_tags": ["team=search"],
        },
    ]
    assert calls["upsert_many"] == [updated]


@pytest.mark.asyncio
async def test_update_search_tags_rejects_invalid_mode_before_fetch():
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.USER)
    backend = VikingVectorIndexBackend.__new__(VikingVectorIndexBackend)
    calls = {"fetch_by_uri": 0}

    async def _fake_fetch_by_uri(uri, *, ctx):
        del uri, ctx
        calls["fetch_by_uri"] += 1
        return None

    backend.fetch_by_uri = _fake_fetch_by_uri

    with pytest.raises(ValueError, match="unsupported tag mode"):
        await backend.update_search_tags(
            "viking://resources/demo/doc.md",
            ["team=search"],
            mode="invalid",
            ctx=ctx,
        )

    assert calls["fetch_by_uri"] == 0


@pytest.mark.asyncio
async def test_update_search_tags_with_levels_rejects_invalid_mode_before_filter():
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.USER)
    backend = VikingVectorIndexBackend.__new__(VikingVectorIndexBackend)
    calls = {"filter": 0}

    async def _fake_filter(*, filter, limit, output_fields, ctx):
        del filter, limit, output_fields, ctx
        calls["filter"] += 1
        return []

    backend.filter = _fake_filter

    with pytest.raises(ValueError, match="unsupported tag mode"):
        await backend.update_search_tags(
            "viking://resources/demo",
            ["team=search"],
            mode="invalid",
            levels=[0, 1],
            ctx=ctx,
        )

    assert calls["filter"] == 0


@pytest.mark.asyncio
async def test_single_account_backend_mutations_run_adapter_in_threadpool():
    calls = []
    event_loop_thread = threading.get_ident()

    def record(name, kwargs=None):
        assert threading.get_ident() != event_loop_thread
        calls.append((name, kwargs))

    class _Adapter:
        mode = "local"
        USE_CONTENT_FIELD = False

        def drop_collection(self):
            record("drop_collection")
            return True

        def delete(self, **kwargs):
            record("delete", kwargs)
            return 2

        def count(self, **kwargs):
            record("count", kwargs)
            return 3

        def clear(self):
            record("clear")
            return True

        def close(self):
            record("close")
            return None

    backend = _SingleAccountBackend(
        config=VectorDBBackendConfig(backend="local", name="context", dimension=2),
        bound_account_id=None,
        shared_adapter=_Adapter(),
    )
    filter_expr = Eq("account_id", "acc1")

    assert await backend.drop_collection() is True
    assert await backend.delete(["rec-1"]) == 2
    assert await backend.delete_by_filter(filter_expr) == 2
    assert await backend.count(filter=filter_expr) == 3
    assert await backend.clear() is True
    await backend.close()

    assert [call[0] for call in calls] == [
        "drop_collection",
        "delete",
        "delete",
        "count",
        "clear",
        "close",
    ]


@pytest.mark.asyncio
async def test_single_account_backend_query_runs_adapter_in_threadpool(monkeypatch):
    called = {}

    class _Collection:
        def get_meta_data(self):
            return {
                "Fields": [
                    {"FieldName": "id"},
                    {"FieldName": "uri"},
                    {"FieldName": "abstract"},
                    {"FieldName": "account_id"},
                ]
            }

    class _Adapter:
        mode = "local"
        USE_CONTENT_FIELD = False

        def get_collection(self):
            return _Collection()

        def query(self, **kwargs):
            called["query_kwargs"] = kwargs
            return [{"id": "rec-1", "uri": "viking://resources/sample", "account_id": "acc1"}]

    async def _fake_to_thread(func, /, *args, **kwargs):
        called["func"] = func
        called["args"] = args
        called["kwargs"] = kwargs
        return func(*args, **kwargs)

    monkeypatch.setattr(
        "openviking.storage.viking_vector_index_backend.asyncio.to_thread", _fake_to_thread
    )

    backend = _SingleAccountBackend(
        config=VectorDBBackendConfig(backend="local", name="context", dimension=2),
        bound_account_id="acc1",
        shared_adapter=_Adapter(),
    )

    result = await backend.query(
        query_vector=[0.1, 0.2],
        limit=5,
        output_fields=["uri"],
    )

    assert result == [{"id": "rec-1", "uri": "viking://resources/sample", "account_id": "acc1"}]
    assert called["func"].__self__ is backend._adapter
    assert called["func"].__name__ == "query"
    assert called["args"] == ()
    assert called["kwargs"]["query_vector"] == [0.1, 0.2]
    assert called["kwargs"]["limit"] == 5
    assert called["kwargs"]["output_fields"] == ["uri"]
    query_filter = called["kwargs"]["filter"]
    assert isinstance(query_filter, Eq)
    assert query_filter.field == "account_id"
    assert query_filter.value == "acc1"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "provider_code, provider_type",
    [
        # RPM/TPM window throttle: heals when the window rolls over.
        ("ModelAccountTpmRateLimitExceeded", None),
        # Gemini reports its window quota as HTTP 429 QUOTA_EXCEEDED.
        ("QuotaExceeded", None),
    ],
)
async def test_embedding_handler_requeues_transient_throttle(
    monkeypatch, provider_code, provider_type
):
    """A transient throttle must re-enqueue, not fail permanently.

    The same request succeeds once the provider's window rolls over. The breaker
    path already re-enqueues when it is open; a burst that lands between breaker
    states must not be silently acknowledged as terminal.
    """
    import httpx
    import openai

    class _RequeueTrackingVikingDB:
        is_closing = False
        has_queue_manager = True

        def __init__(self):
            self.reenqueued = []

        async def enqueue_embedding_msg(self, msg):
            self.reenqueued.append(msg)

        async def upsert(self, records, ctx=None):
            raise AssertionError("upsert must not run for a failed embed")

    class _ThrottleEmbedder:
        def prepare_embedding_input(self, content):
            return content

        async def embed_async(self, text, is_query=False):
            error = {"message": "Requests rate limit exceeded", "code": provider_code}
            if provider_type:
                error["type"] = provider_type
            request = httpx.Request("POST", "https://api.example.test/embeddings")
            response = httpx.Response(429, request=request, json={"error": error})
            raise openai.APIStatusError(
                f"Error code: 429 - {provider_code}", response=response, body=None
            )

        def close(self):
            pass

    vikingdb = _RequeueTrackingVikingDB()
    config = _DummyConfig(_ThrottleEmbedder())
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: config,
    )

    handler = TextEmbeddingHandler(vikingdb)
    result = await handler.on_dequeue(_build_queue_payload())

    assert result.outcome is ProcessOutcome.REQUEUED
    assert len(vikingdb.reenqueued) == 1
    replacement = vikingdb.reenqueued[0]
    assert replacement.id
    # The retry counter rides along in the replacement message so the bound is
    # enforced across deliveries.
    assert replacement.failure_requeue_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "provider_code",
    [
        "insufficient_quota",
        "billing_hard_limit_reached",
        "account_overdue",
        # #7308 classified this on main. An account out of prepaid credit must
        # not be re-enqueued as if the throttle would clear on the next window.
        "credit_balance_exhausted",
    ],
)
async def test_embedding_handler_fails_terminally_on_billing_exhaustion(monkeypatch, provider_code):
    """Billing exhaustion must keep the existing terminal failure.

    An unfunded account, a hard spend cap or an overdue account does not recover
    when an RPM/TPM window rolls over; it needs an operator recharge. Re-enqueueing
    it would cycle forever and hold this resource's tree lock and add-resource
    --wait open (see #2916), so it must not be treated as transient.
    """
    import httpx
    import openai

    class _RequeueTrackingVikingDB:
        is_closing = False
        has_queue_manager = True

        def __init__(self):
            self.reenqueued = []

        async def enqueue_embedding_msg(self, msg):
            self.reenqueued.append(msg)

        async def upsert(self, records, ctx=None):
            raise AssertionError("upsert must not run for a failed embed")

    class _BillingEmbedder:
        def prepare_embedding_input(self, content):
            return content

        async def embed_async(self, text, is_query=False):
            request = httpx.Request("POST", "https://api.example.test/embeddings")
            response = httpx.Response(
                429,
                request=request,
                json={
                    "error": {
                        "message": "Billing quota exhausted",
                        "code": provider_code,
                        "type": provider_code,
                    }
                },
            )
            raise openai.APIStatusError(
                f"Error code: 429 - {provider_code}", response=response, body=None
            )

        def close(self):
            pass

    vikingdb = _RequeueTrackingVikingDB()
    config = _DummyConfig(_BillingEmbedder())
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: config,
    )

    handler = TextEmbeddingHandler(vikingdb)
    result = await handler.on_dequeue(_build_queue_payload())

    assert result.outcome is ProcessOutcome.FAILED
    assert vikingdb.reenqueued == []
    # The actionable quota brief must survive: this is what makes the failure
    # understandable to an operator who has to top the account up.
    assert result.errors
    detail = result.errors[0]
    assert isinstance(detail, dict)
    assert detail["code"] == "RESOURCE_EXHAUSTED"
    assert detail["err_brief"] == brief_for(ModelErrorKind.QUOTA_EXHAUSTED)


@pytest.mark.asyncio
async def test_embedding_handler_stops_requeue_after_limit(monkeypatch):
    """A provider that keeps throttling must not pin the resource forever."""
    import httpx
    import openai

    from openviking.storage import collection_schemas as collection_schemas_module

    class _RequeueTrackingVikingDB:
        is_closing = False
        has_queue_manager = True

        def __init__(self):
            self.reenqueued = []

        async def enqueue_embedding_msg(self, msg):
            self.reenqueued.append(msg)

    class _AlwaysThrottledEmbedder:
        def prepare_embedding_input(self, content):
            return content

        async def embed_async(self, text, is_query=False):
            request = httpx.Request("POST", "https://api.example.test/embeddings")
            response = httpx.Response(
                429,
                request=request,
                json={
                    "error": {
                        "message": "TPM limit",
                        "code": "ModelAccountTpmRateLimitExceeded",
                    }
                },
            )
            raise openai.APIStatusError("Error code: 429 - TPM", response=response, body=None)

        def close(self):
            pass

    vikingdb = _RequeueTrackingVikingDB()
    config = _DummyConfig(_AlwaysThrottledEmbedder())
    monkeypatch.setattr(
        "openviking_cli.utils.config.get_openviking_config",
        lambda: config,
    )

    handler = TextEmbeddingHandler(vikingdb)

    # Drive the counter to the limit, then assert the next delivery is terminal.
    limit = collection_schemas_module._EMBEDDING_TRANSIENT_REQUEUE_LIMIT
    msg = EmbeddingMsg(
        message="hello",
        context_data={
            "id": "id-1",
            "uri": "viking://resources/sample",
            "account_id": "default",
            "abstract": "sample",
        },
        failure_requeue_count=limit,
    )
    result = await handler.on_dequeue({"data": json.dumps(msg.to_dict())})

    assert result.outcome is ProcessOutcome.FAILED
    assert vikingdb.reenqueued == []
