# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Fault capture and recovery with production VikingFS and native path locks."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.pyagfs import get_binding_client
from openviking.server.identity import RequestContext, Role
from openviking.service.index_repair_checkpoint import artifact_digest
from openviking.storage.viking_fs import VikingFS
from openviking.utils.agfs_utils import RagfsBindingConfig, mount_agfs_backend
from openviking.utils.content_hash import content_md5
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.agfs_config import AGFSConfig
from openviking_cli.utils.config.open_viking_config import (
    OpenVikingConfig,
    OpenVikingConfigSingleton,
)
from openviking_cli.utils.config.vlm_config import VLMConfig
from tests.service.test_index_repair_execution import CONTRACT, execution  # noqa: F401, F811


@pytest.fixture
def native_source(tmp_path, monkeypatch):
    monkeypatch.setattr(OpenVikingConfigSingleton, "_instance", OpenVikingConfig())
    client_type, _ = get_binding_client()
    config = RagfsBindingConfig(agfs=AGFSConfig(path=str(tmp_path), backend="local"))
    client = client_type(None, config=config.to_binding_dict())
    mount_agfs_backend(client, config)
    ctx = RequestContext(user=UserIdentifier("tenant", "owner"), role=Role.ROOT)
    yield VikingFS(agfs=client), ctx
    client.close()


async def test_equal_file_content_survives_delete_and_rebuild(native_source):
    fs, ctx = native_source
    uri = "viking://resources/a.txt"
    await fs.write_file_bytes(uri, b"same", ctx=ctx)
    path = fs._uri_to_path(uri, ctx=ctx)
    lease = await fs._async_agfs.pathlock_acquire_exact(path)
    snapshot = await fs.capture_index_repair_source(
        uri,
        source_md5=content_md5(b"same"),
        ctx=ctx,
        lease_ref=lease,
    )
    item = SimpleNamespace(uri=uri, snapshot={**snapshot, "source_md5": content_md5(b"same")})
    assert await fs.validate_index_repair_source(item, ctx=ctx, lease_ref=lease)
    await fs._async_agfs.pathlock_release(lease)
    await fs.rm(uri, ctx=ctx)
    await fs.write_file_bytes(uri, b"same", ctx=ctx)
    lease = await fs._async_agfs.pathlock_acquire_exact(path)
    try:
        assert await fs.validate_index_repair_source(item, ctx=ctx, lease_ref=lease)
    finally:
        await fs._async_agfs.pathlock_release(lease)


async def test_directory_membership_and_nested_overwrite_are_fenced(native_source):
    fs, ctx = native_source
    uri = "viking://resources/tree"
    await fs.write_file_bytes(uri + "/nested/a.txt", b"same", ctx=ctx)
    lease = await fs._async_agfs.pathlock_acquire_tree(fs._uri_to_path(uri, ctx=ctx))
    snapshot = await fs.capture_index_repair_source(uri, source_md5=None, ctx=ctx, lease_ref=lease)
    item = SimpleNamespace(uri=uri, snapshot=snapshot)
    try:
        assert await fs.validate_index_repair_source(item, ctx=ctx, lease_ref=lease)
        await fs.write_file_bytes(uri + "/.abstract.md", b"generated", ctx=ctx, lease_ref=lease)
        assert await fs.validate_index_repair_source(item, ctx=ctx, lease_ref=lease)
        await fs.write_file_bytes(uri + "/nested/a.txt", b"same", ctx=ctx, lease_ref=lease)
        assert await fs.validate_index_repair_source(item, ctx=ctx, lease_ref=lease)
        await fs.write_file_bytes(uri + "/nested/a.txt", b"changed", ctx=ctx, lease_ref=lease)
        assert not await fs.validate_index_repair_source(item, ctx=ctx, lease_ref=lease)
    finally:
        await fs._async_agfs.pathlock_release(lease)


async def test_capture_cannot_use_expired_original_capability(native_source):
    fs, ctx = native_source
    uri = "viking://resources/tree"
    await fs.write_file_bytes(uri + "/a.txt", b"same", ctx=ctx)
    lease = await fs._async_agfs.pathlock_acquire_tree(fs._uri_to_path(uri, ctx=ctx))
    await fs._async_agfs.pathlock_release(lease)
    with pytest.raises(RuntimeError, match="lease not found"):
        await fs.capture_index_repair_source(
            uri,
            source_md5=None,
            ctx=ctx,
            lease_ref=lease,
        )


@pytest.mark.parametrize("change", ["addition", "removal", "child_summary"])
async def test_directory_manifest_detects_membership_and_child_summary_changes(
    native_source, change
):
    fs, ctx = native_source
    uri = "viking://resources/tree"
    await fs.write_file_bytes(uri + "/child/a.txt", b"same", ctx=ctx)
    await fs.write_file_bytes(uri + "/child/.abstract.md", b"summary", ctx=ctx)
    lease = await fs._async_agfs.pathlock_acquire_tree(fs._uri_to_path(uri, ctx=ctx))
    snapshot = await fs.capture_index_repair_source(
        uri,
        source_md5=None,
        ctx=ctx,
        lease_ref=lease,
    )
    item = SimpleNamespace(uri=uri, snapshot=snapshot)
    try:
        assert await fs.validate_index_repair_source(item, ctx=ctx, lease_ref=lease)
        if change == "addition":
            await fs.write_file_bytes(uri + "/new.txt", b"new", ctx=ctx, lease_ref=lease)
        elif change == "removal":
            await fs.rm(uri + "/child/a.txt", ctx=ctx, lease_ref=lease)
        else:
            await fs.write_file_bytes(
                uri + "/child/.abstract.md", b"changed summary", ctx=ctx, lease_ref=lease
            )
        assert not await fs.validate_index_repair_source(item, ctx=ctx, lease_ref=lease)
    finally:
        await fs._async_agfs.pathlock_release(lease)


@pytest.mark.parametrize(
    "stage,vectorize",
    [
        ("embedding", True),
        ("semantic_directory", True),
        ("semantic_directory", False),
        ("semantic_file", True),
        ("semantic_file", False),
    ],
)
@pytest.mark.parametrize(
    "interruption",
    ["none", "after_vectors", "embedding_unavailable", "generation_changed", "manual", "preset"],
)
async def test_native_source_to_production_repair_converges(
    execution,  # noqa: F811
    native_source,
    monkeypatch,
    stage,
    vectorize,  # noqa: F811
    interruption,
):
    from openviking.service.index_repair_execution import execute_repair
    from openviking.service.index_repair_store import RepairRequirement, RepairStatus, RepairUpdate

    if interruption == "embedding_unavailable" and not vectorize:
        pytest.skip("No embedding downstream in this intent")
    if interruption == "generation_changed" and stage == "embedding":
        pytest.skip("Embedding has its independent vector contract")
    if interruption in {"manual", "preset"} and stage == "embedding":
        pytest.skip("Embedding does not regenerate semantic sidecars")

    fs, ctx = native_source
    parent = "viking://resources"
    file_uri = parent + "/a.txt"
    target = parent if stage == "semantic_directory" else file_uri
    await fs.write_file_bytes(file_uri, b"original", ctx=ctx)
    protected = None
    if interruption in {"manual", "preset"}:
        metadata = (
            "maintenance: manual"
            if interruption == "manual"
            else "generated_by:\n  component: VikingFS.write_context\n  trigger: context_write"
        )
        protected = f"---\ndirectory: {parent}\n{metadata}\n---\nuser maintained summary".encode()
        await fs.write_file_bytes(parent + "/.abstract.md", protected, ctx=ctx)
    lease = await fs._async_agfs.pathlock_acquire_tree(fs._uri_to_path(parent, ctx=ctx))
    snapshot = await fs.capture_index_repair_source(
        target,
        source_md5=None if target == parent else content_md5(b"original"),
        ctx=ctx,
        lease_ref=lease,
    )
    if stage == "semantic_file":
        snapshot["semantic_parent"] = {
            "uri": parent,
            "snapshot": await fs.capture_index_repair_source(
                parent,
                source_md5=None,
                ctx=ctx,
                lease_ref=lease,
            ),
        }
    snapshot.update(
        source_md5=None if target == parent else content_md5(b"original"),
        embedding_input_md5=artifact_digest("original"),
        intent={"vectorize": vectorize},
        vector_contract=CONTRACT,
    )
    fs.vector_store = execution.backend
    if stage != "embedding":
        snapshot["semantic_dependencies"] = await fs.capture_index_repair_dependencies(
            parent,
            ctx=ctx,
            exclude_uri=file_uri if stage == "semantic_file" else None,
        )
    fs.index_repair_vector_contract = AsyncMock(return_value=CONTRACT)
    fs._vector_config_resolver = execution.service.viking_fs._vector_config_resolver
    fs.vector_store = execution.backend
    execution.service.viking_fs = fs
    execution.service._runtime_config_manager = None
    execution.service._vlm_resolver = SimpleNamespace(
        effective_vlm_config=AsyncMock(
            return_value=VLMConfig(model="test", provider="openai", api_key="test-key")
        ),
        get_vlm=AsyncMock(
            return_value=SimpleNamespace(
                is_available=lambda: True,
                get_completion_async=AsyncMock(return_value="repaired summary"),
            )
        ),
    )
    monkeypatch.setattr("openviking.storage.viking_fs._base._instance", fs)
    store = execution.service.index_repair_store
    await store.finish_attempt(execution.item, status=None)
    await store.record_failure(
        RepairRequirement(
            "tenant",
            "",
            target,
            stage,
            "2" if stage == "embedding" else "semantics",
            "native-failure",
            snapshot,
        )
    )
    item = await store.claim_due("worker", lease_seconds=120)
    assert await store.start_attempt(item) is RepairUpdate.APPLIED
    try:
        model = (await execution.service._vlm_resolver.get_vlm()).get_completion_async
        if protected is not None:
            from openviking.service.index_repair_store import RepairBlocked

            with pytest.raises(RepairBlocked, match="manual_abstract"):
                await execute_repair(
                    service=execution.service,
                    item=item,
                    ctx=ctx,
                    lease=lease,
                    root_is_dir=target == parent,
                )
            model.assert_not_awaited()
            execution.embedder.embed_async.assert_not_awaited()
            assert execution.backend.writes == 0
            assert await fs.read_file_bytes(parent + "/.abstract.md", ctx=ctx) == protected
            assert await store.get(item.repair_id, account_id="tenant") is not None
            return
        if interruption != "none":
            if interruption in {"after_vectors", "generation_changed"}:
                finish = store.finish_attempt

                async def crash_before_delete(*args, status, **kwargs):
                    if status is None:
                        raise RuntimeError("injected crash before requirement deletion")
                    return await finish(*args, status=status, **kwargs)

                monkeypatch.setattr(store, "finish_attempt", crash_before_delete)
            else:
                execution.embedder.embed_async.side_effect = RuntimeError("injected outage")
            with pytest.raises(Exception, match="injected|converge"):
                await execute_repair(
                    service=execution.service,
                    item=item,
                    ctx=ctx,
                    lease=lease,
                    root_is_dir=target == parent,
                )
            semantic_calls = model.await_count
            embedding_calls = execution.embedder.embed_async.await_count
            current = await store.get(item.repair_id, account_id="tenant")
            if stage != "embedding" or interruption == "after_vectors":
                assert current.checkpoint
            assert "repaired summary" not in str(current.checkpoint)
            if interruption in {"after_vectors", "generation_changed"}:
                monkeypatch.setattr(store, "finish_attempt", finish)
            execution.embedder.embed_async.side_effect = None
            await store.finish_attempt(item, status=RepairStatus.RETRY_WAIT, retry_seconds=0)
            item = await store.claim_due("restarted-worker", lease_seconds=120)
            assert await store.start_attempt(item) is RepairUpdate.APPLIED
            if interruption == "generation_changed":
                from openviking.service.index_repair_store import RepairBlocked

                execution.service._vlm_resolver.effective_vlm_config.return_value = VLMConfig(
                    model="different-model", provider="openai", api_key="test-key"
                )
                with pytest.raises(RepairBlocked, match="generation_contract_changed"):
                    await execute_repair(
                        service=execution.service,
                        item=item,
                        ctx=ctx,
                        lease=lease,
                        root_is_dir=target == parent,
                    )
                assert model.await_count == semantic_calls
                assert execution.embedder.embed_async.await_count == embedding_calls
                assert await store.get(item.repair_id, account_id="tenant") is not None
                return
        count = await execute_repair(
            service=execution.service,
            item=item,
            ctx=ctx,
            lease=lease,
            root_is_dir=target == parent,
        )
        assert count == (
            0
            if not vectorize
            else (3 if stage == "semantic_file" else (2 if stage == "semantic_directory" else 1))
        )
        assert await store.get(item.repair_id, account_id="tenant") is None
        if interruption != "none":
            # If file embedding failed, parent aggregation has not yet run.
            assert model.await_count == semantic_calls + int(
                stage == "semantic_file" and interruption == "embedding_unavailable"
            )
            if interruption == "after_vectors":
                assert execution.embedder.embed_async.await_count == embedding_calls
        if stage != "embedding":
            assert b"repaired summary" in await fs.read_file_bytes(
                parent + "/.abstract.md",
                ctx=ctx,
            )
    finally:
        await fs._async_agfs.pathlock_release(lease)
