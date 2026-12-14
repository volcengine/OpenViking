# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Restore preflight through real collection methods and the async adapter."""

import json
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.storage.vectordb.collection.collection import Collection
from openviking.storage.vectordb.collection.http_collection import HttpCollection
from openviking.storage.vectordb.collection.local_collection import LocalCollection
from openviking.storage.vectordb.collection.vikingdb_collection import VikingDBCollection
from openviking.storage.vectordb.collection.volcengine_collection import VolcengineCollection
from openviking.storage.vectordb_adapters.opengauss.collection import OpenGaussCollection
from openviking.storage.vectordb_adapters.pgvector_adapter import PgvectorCollection
from openviking.storage.viking_vector_index_backend import (
    VikingVectorIndexBackend,
    _SingleAccountBackend,
)
from openviking_cli.exceptions import FailedPreconditionError
from openviking_cli.utils.config.vectordb_config import VectorDBBackendConfig


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "mode,collection_type",
    [
        ("local", LocalCollection),
        ("cuvs", LocalCollection),
        ("http", HttpCollection),
        ("volcengine", VolcengineCollection),
        ("vikingdb", VikingDBCollection),
        ("opengauss", OpenGaussCollection),
        ("pgvector", PgvectorCollection),
    ],
)
async def test_restore_reads_real_collection_and_named_index(monkeypatch, mode, collection_type):
    metadata = {"Fields": [{"FieldName": "vector", "FieldType": "vector", "Dim": 4}]}
    index = {"VectorIndex": {"Distance": "COSINE"}, "ScalarIndex": ["account_id"]}
    unavailable = False
    collection = collection_type.__new__(collection_type)
    if mode in {"local", "cuvs"}:
        collection.meta = SimpleNamespace(get_meta_data=lambda: metadata)
        collection.indexes = SimpleNamespace(
            get=lambda name: (
                SimpleNamespace(get_meta_data=lambda: index) if name == "saved-index" else None
            )
        )
    elif mode in {"opengauss", "pgvector"}:
        collection._lock = threading.RLock()
        collection._conn = None
        collection._meta = metadata
        collection._get_column_types = lambda: {"vector": "vector(4)"}
        collection.validate_fulltext_index = lambda: False
        collection._indexes = {"saved-index": index}
        collection._pending_indexes = {}
    else:
        collection.project_name = "test"
        collection.collection_name = "context"
        collection.meta_data = {}
        collection.url_prefix = "http://unused/"

        def response(params):
            if unavailable and "IndexName" not in params:
                return SimpleNamespace(status_code=503, text="")
            value = index if params.get("IndexName") == "saved-index" else metadata
            return SimpleNamespace(
                status_code=200, text=json.dumps({"data": value}), json=lambda: {"Result": value}
            )

        client = SimpleNamespace(do_req=lambda method, **kwargs: response(kwargs["req_body"]))
        collection.client = collection.console_client = client
        monkeypatch.setattr(
            "openviking.storage.vectordb.collection.http_collection.requests.get",
            lambda url, **kwargs: response(kwargs["params"]),
        )
    adapter = SimpleNamespace(
        mode=mode, get_collection=lambda: Collection(collection), collection_exists=lambda: True
    )
    config = VectorDBBackendConfig(dimension=4, index_name="saved-index")
    backend = _SingleAccountBackend(config, "acct", shared_adapter=adapter)
    manager = SimpleNamespace(get_account_backend=AsyncMock(return_value=backend))
    settings = SimpleNamespace(vectordb=config, embedding=SimpleNamespace(hybrid=None, sparse=None))
    await VikingVectorIndexBackend.validate_restore_contract(manager, "acct", settings)
    assert "VectorIndex" not in metadata
    backend._index_name = "missing-index"
    with pytest.raises(FailedPreconditionError, match="contract"):
        await VikingVectorIndexBackend.validate_restore_contract(manager, "acct", settings)
    if mode == "http":
        unavailable = True
        backend._index_name = "saved-index"
        index["VectorIndex"]["Dimension"] = 4
        with pytest.raises(FailedPreconditionError, match="metadata is unavailable"):
            await VikingVectorIndexBackend.validate_restore_contract(manager, "acct", settings)


@pytest.mark.asyncio
@pytest.mark.parametrize("failed_read", ["collection", "index"])
async def test_restore_propagates_provider_metadata_failure(failed_read):
    from openviking.storage.viking_vector_index_backend import _AsyncVectorAdapter

    collection = VolcengineCollection.__new__(VolcengineCollection)
    collection.project_name, collection.collection_name, collection.meta_data = (
        "test",
        "context",
        {},
    )

    def request(method, **kwargs):
        reading_index = "IndexName" in kwargs["req_body"]
        if reading_index == (failed_read == "index"):
            raise OSError("metadata unavailable")
        return SimpleNamespace(status_code=200, json=lambda: {"Result": {"Fields": []}})

    collection.console_client = SimpleNamespace(do_req=request)
    adapter = _AsyncVectorAdapter(
        SimpleNamespace(mode="volcengine", get_collection=lambda: Collection(collection))
    )
    if failed_read == "index":
        assert await adapter.collection_meta("saved-index") == {"Fields": []}
    with pytest.raises(OSError, match="metadata unavailable"):
        await adapter.collection_meta("saved-index", raise_on_error=True)
