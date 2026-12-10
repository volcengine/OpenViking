# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Production RFV/vectorize/embedding path with an injected model and strict store."""

from copy import deepcopy
from dataclasses import replace
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio

from openviking.core.context import ResourceContentType
from openviking.models.embedder.base import EmbedResult
from openviking.server.identity import RequestContext, Role
from openviking.service.index_repair_checkpoint import artifact_digest
from openviking.service.index_repair_execution import execute_repair
from openviking.service.index_repair_store import (
    RepairBlocked,
    RepairObsolete,
    RepairRequirement,
    RepairUpdate,
)
from openviking.service.index_repair_store_sqlite import SQLiteRepairStore
from openviking.utils.content_hash import content_md5
from openviking_cli.session.user_id import UserIdentifier

ROOT = "viking://resources/a.txt"
CONTRACT = {
    "embedding_profile": "original-space",
    "dimension": 3,
    "text_source": "content_only",
    "max_input_tokens": 8192,
}


class Backend:
    is_closing = False

    def __init__(self):
        self.writes = 0
        self.records = {
            "existing": {
                "id": "existing",
                "uri": ROOT,
                "account_id": "tenant",
                "level": 2,
                "md5": content_md5(b"original"),
                "abstract": "existing summary",
                "search_tags": ["keep"],
                "vector": [0.0, 0.0, 0.0],
            }
        }

    async def get_incremental_inventory_under_uri(self, uri, **kwargs):
        prefix = uri.rstrip("/") + "/"
        return deepcopy(
            {
                key: value
                for key, value in self.records.items()
                if value["uri"] == uri
                or (
                    kwargs.get("include_direct_children")
                    and value["uri"].startswith(prefix)
                    and "/" not in value["uri"][len(prefix) :]
                )
            }
        )

    async def get_strict(self, ids, *, ctx):
        assert ctx.account_id == "tenant"
        return [deepcopy(self.records[key]) for key in ids if key in self.records]

    async def account_uses_content_field(self, account_id):
        return False

    async def get_l2_abstracts_by_uris(self, uris, *, ctx):
        return {
            record["uri"]: record.get("abstract", "")
            for record in self.records.values()
            if record["uri"] in uris and record["level"] == 2
        }

    async def upsert(self, data, *, ctx, options, _commit_guard):
        async with _commit_guard():
            self.writes += 1
            self.records[data["id"]] = deepcopy(data)
        return data["id"]


@pytest_asyncio.fixture
async def execution(tmp_path, monkeypatch):
    store = SQLiteRepairStore(params={"path": str(tmp_path / "repair.db")}, service_name="test")
    await store.load()
    await store.record_failure(
        RepairRequirement(
            "tenant",
            "",
            ROOT,
            "embedding",
            "2",
            "original-failure",
            {
                "source_md5": content_md5(b"original"),
                "source_kind": "file",
                "source_protocol": "content_fingerprint_v1",
                "embedding_input_md5": artifact_digest("original"),
                "intent": {"vectorize": True},
                "vector_contract": CONTRACT,
            },
        )
    )
    item = await store.claim_due("worker", lease_seconds=120)
    assert await store.start_attempt(item) is RepairUpdate.APPLIED
    backend = Backend()
    settings = SimpleNamespace(
        embedding=SimpleNamespace(text_source="content_only", max_input_tokens=8192)
    )
    fs = SimpleNamespace(
        validate_index_repair_source=AsyncMock(return_value=True),
        index_repair_vector_contract=AsyncMock(return_value=CONTRACT),
        read_file_bytes=AsyncMock(return_value=b"original"),
        _vector_config_resolver=SimpleNamespace(resolve=AsyncMock(return_value=settings)),
    )
    embedder = SimpleNamespace(
        prepare_embedding_input=lambda value: value,
        embed_async=AsyncMock(return_value=EmbedResult(dense_vector=[0.1, 0.2, 0.3])),
    )
    service = SimpleNamespace(
        viking_fs=fs,
        index_repair_store=store,
        vikingdb_manager=backend,
        embedding_provider=SimpleNamespace(bind=lambda account: embedder),
    )
    monkeypatch.setattr("openviking.storage.viking_fs._base._instance", fs)
    monkeypatch.setattr(
        "openviking.utils.embedding_utils._resolve_context_timestamps",
        AsyncMock(
            return_value=(
                datetime(2026, 12, 8, tzinfo=timezone.utc),
                datetime(2026, 12, 8, tzinfo=timezone.utc),
            )
        ),
    )
    monkeypatch.setattr(
        "openviking.utils.embedding_utils._resolve_resource_content_type",
        AsyncMock(return_value=ResourceContentType.TEXT),
    )
    ctx = RequestContext(user=UserIdentifier(account_id="tenant", user_id="owner"), role=Role.USER)
    yield SimpleNamespace(service=service, item=item, ctx=ctx, embedder=embedder, backend=backend)
    await store.close()


async def run(value):
    return await execute_repair(
        service=value.service,
        item=value.item,
        ctx=value.ctx,
        lease={"lease_ref": "source-lease"},
        root_is_dir=False,
    )


async def test_recovery_repairs_even_when_md5_already_matches_then_deletes(execution):
    assert await run(execution) == 1
    assert (
        await execution.service.index_repair_store.get(
            execution.item.repair_id, account_id="tenant"
        )
        is None
    )
    assert execution.backend.writes == 1
    assert execution.backend.records["existing"]["search_tags"] == ["keep"]
    assert execution.backend.records["existing"]["vector"] == [0.1, 0.2, 0.3]
    execution.embedder.embed_async.assert_awaited_once()


async def test_model_failure_does_not_close_requirement(execution):
    execution.embedder.embed_async.side_effect = RuntimeError("injected model unavailable")
    with pytest.raises(Exception, match="injected model unavailable"):
        await run(execution)
    assert execution.backend.writes == 0
    current = await execution.service.index_repair_store.get(
        execution.item.repair_id, account_id="tenant"
    )
    assert current.generation == execution.item.generation


@pytest.mark.parametrize("original_input", [None, "different original summary"])
async def test_original_embedding_input_is_required_before_model_call(execution, original_input):
    snapshot = {
        **execution.item.snapshot,
        "embedding_input_md5": artifact_digest(original_input) if original_input else None,
    }
    execution.item = replace(execution.item, snapshot=snapshot)
    with pytest.raises(RepairBlocked if original_input is None else RepairObsolete):
        await run(execution)
    execution.embedder.embed_async.assert_not_awaited()
    assert execution.backend.writes == 0


async def test_repair_preserves_latest_search_tags(execution):
    execution.backend.records["existing"]["search_tags"] = ["updated-after-failure"]
    assert await run(execution) == 1
    assert execution.backend.records["existing"]["search_tags"] == ["updated-after-failure"]


async def test_source_replaced_during_model_call_prevents_old_vector_write(execution):
    async def replace_source(*args, **kwargs):
        execution.service.viking_fs.validate_index_repair_source.return_value = False
        return EmbedResult(dense_vector=[0.1, 0.2, 0.3])

    execution.embedder.embed_async.side_effect = replace_source
    with pytest.raises(RepairObsolete):
        await run(execution)
    assert execution.backend.writes == 0


async def test_contract_change_blocks_before_model_call(execution):
    execution.service.viking_fs.index_repair_vector_contract.return_value = {
        **CONTRACT,
        "embedding_profile": "different-space",
    }
    with pytest.raises(RepairBlocked, match="vector_contract_changed"):
        await run(execution)
    execution.embedder.embed_async.assert_not_awaited()
    assert execution.backend.writes == 0


async def test_invalid_readback_cannot_delete_requirement(execution):
    execution.embedder.embed_async.return_value = EmbedResult(dense_vector=[0.1, 0.2])
    with pytest.raises(RuntimeError, match="verification failed"):
        await run(execution)
    assert (
        await execution.service.index_repair_store.get(
            execution.item.repair_id, account_id="tenant"
        )
        is not None
    )


async def test_new_failure_generation_during_model_call_fences_old_write(execution):
    from openviking.service.index_repair_scheduler import RepairLeaseLost

    async def supersede(*args, **kwargs):
        await execution.service.index_repair_store.record_failure(
            RepairRequirement(
                "tenant",
                "",
                ROOT,
                "embedding",
                "2",
                "new-failure",
                execution.item.snapshot,
            )
        )
        return EmbedResult(dense_vector=[0.1, 0.2, 0.3])

    execution.embedder.embed_async.side_effect = supersede
    with pytest.raises(RepairLeaseLost):
        await run(execution)
    assert execution.backend.writes == 0


@pytest.mark.parametrize("sparse", [{}, {"1": 0.5}, {"invalid": 0.5}, {"1": float("inf")}])
async def test_sparse_readback_uses_model_contract(execution, sparse):

    contract = {**CONTRACT, "dense": False, "sparse": True}
    execution.item = replace(
        execution.item, snapshot={**execution.item.snapshot, "vector_contract": contract}
    )
    execution.service.viking_fs.index_repair_vector_contract.return_value = contract
    execution.embedder.embed_async.return_value = EmbedResult(sparse_vector=sparse)
    if sparse == {} or sparse == {"1": 0.5}:
        assert await run(execution) == 1
    else:
        with pytest.raises((ValueError, RuntimeError)):
            await run(execution)
        assert (
            await execution.service.index_repair_store.get(
                execution.item.repair_id, account_id="tenant"
            )
            is not None
        )


@pytest.mark.parametrize(
    "uri,stage,reason",
    [
        ("viking://user/owner/memories/a.md", "embedding", "memory_chunk_contract_unavailable"),
        (
            "viking://user/owner/skills/demo",
            "semantic_directory",
            "skill_semantic_contract_unavailable",
        ),
    ],
)
async def test_unverified_special_type_blocks_before_model_or_vector_write(
    execution, uri, stage, reason
):

    from openviking_cli.utils.config.vlm_config import VLMConfig

    execution.item = replace(execution.item, uri=uri, stage=stage)
    execution.service._runtime_config_manager = None
    execution.service._vlm_resolver = SimpleNamespace(
        effective_vlm_config=AsyncMock(
            return_value=VLMConfig(model="test", provider="openai", api_key="test")
        )
    )
    with pytest.raises(RepairBlocked, match=reason):
        await run(execution)
    execution.embedder.embed_async.assert_not_awaited()
    assert execution.backend.writes == 0
    assert (
        await execution.service.index_repair_store.get(
            execution.item.repair_id, account_id="tenant"
        )
        is not None
    )
