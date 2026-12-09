# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Execute a bounded RFV repair under one retained source lease."""

from contextlib import asynccontextmanager
from dataclasses import replace
from math import isfinite
from typing import Any, cast

from openviking.service.index_repair_checkpoint import RepairCheckpoints, artifact_digest
from openviking.service.index_repair_policy import require_repair_scope
from openviking.service.index_repair_recorder import bind_index_repair_attempt
from openviking.service.index_repair_scheduler import RepairLeaseLost
from openviking.service.index_repair_store import (
    RepairBlocked,
    RepairObsolete,
    RepairUpdate,
)
from openviking.storage.context_update_plan import build_rfv_context_update_plan
from openviking.storage.resource_rfv import build_rfv_snapshot
from openviking.storage.resource_rnfv import RequestIntent
from openviking.utils.ingest_options import IngestOptions


class _GuardedVectorBackend:
    def __init__(self, backend, fence):
        self._backend = backend
        self._fence = fence

    def __getattr__(self, name):
        return getattr(self._backend, name)

    async def upsert(self, data, *, ctx, options=None, **kwargs):
        if kwargs:
            raise RepairBlocked("unexpected_vector_commit_options")
        return await self._backend.upsert(data, ctx=ctx, options=options, _commit_guard=self._fence)


async def execute_repair(*, service, item, ctx, lease, root_is_dir):
    """All model and vector work reuses production executors in this consumer.

    Retaining the root lease through verification removes the handoff/reacquire
    gap. No database transaction spans a model call or a filesystem operation.
    """
    from openviking.core.namespace import context_type_for_uri
    from openviking.storage.collection_schemas import TextEmbeddingHandler
    from openviking.storage.queuefs.semantic_executor import SemanticTreeExecutor
    from openviking.storage.queuefs.semantic_processor import SemanticProcessor
    from openviking.utils.embedding_utils import vectorize_directory_meta, vectorize_file
    from openviking_cli.utils import VikingURI

    fs, store, backend = service.viking_fs, service.index_repair_store, service.vikingdb_manager
    intent = item.snapshot.get("intent") or {}
    vectorize = bool(intent.get("vectorize", True))
    expected_contract = item.snapshot.get("vector_contract") or {}
    classification = require_repair_scope(item.uri)
    dependencies = item.snapshot.get("semantic_dependencies")
    expected_generation = item.snapshot.get("generation_contract") or item.checkpoint.get(
        "generation_contract"
    )
    if item.stage != "embedding":
        from openviking.service.index_repair_fingerprints import generation_contract

        current_generation = await generation_contract(
            service._vlm_resolver, service._runtime_config_manager, ctx.account_id
        )
        expected_generation = expected_generation or current_generation

    async def validate():
        if await store.validate_attempt(item) is not RepairUpdate.APPLIED:
            raise RepairLeaseLost("Repair attempt no longer owns its requirement")
        if not await fs.validate_index_repair_source(item, ctx=ctx, lease_ref=lease):
            raise RepairObsolete("Repair source incarnation changed")
        if (
            expected_generation
            and await generation_contract(
                service._vlm_resolver, service._runtime_config_manager, ctx.account_id
            )
            != expected_generation
        ):
            raise RepairBlocked("generation_contract_changed")
        if dependencies:
            from openviking.service.index_repair_fingerprints import dependency_digest

            records = await backend.get_strict(list(dependencies), ctx=ctx)
            current = {record.get("id"): dependency_digest(record) for record in records}
            if current != dependencies:
                raise RepairObsolete("Repair semantic dependency changed")
        if vectorize:
            if not expected_contract:
                raise RepairBlocked("vector_contract_unavailable")
            if await fs.index_repair_vector_contract(ctx.account_id) != expected_contract:
                raise RepairBlocked("vector_contract_changed")

    @asynccontextmanager
    async def commit_guard():
        await validate()
        yield

    await validate()
    if root_is_dir and "source_manifest" not in item.snapshot:
        raise RepairBlocked("directory_source_protocol_unavailable")
    if context_type_for_uri(item.uri) == "memory":
        raise RepairBlocked("memory_chunk_contract_unavailable")
    if classification.is_skill and item.stage != "embedding":
        raise RepairBlocked("skill_semantic_contract_unavailable")
    parent = item.snapshot.get("semantic_parent")
    if (parent or item.stage == "semantic_directory") and dependencies is None:
        raise RepairBlocked("semantic_dependency_protocol_unavailable")
    run_uri = parent["uri"] if parent else item.uri
    if item.stage == "semantic_file" and not vectorize and parent is None:
        raise RepairBlocked("semantic_parent_artifact_contract_unavailable")
    mode = "vectors_only" if item.stage == "embedding" else "semantic_and_vectors"
    request = RequestIntent.from_ingest_options(
        target_uri=item.uri,
        processing_mode=mode,
        vectorize=vectorize,
        ingest_options=IngestOptions(),
        force=False,
    )
    snapshot = await build_rfv_snapshot(
        viking_fs=fs,
        vikingdb=backend,
        target_uri=item.uri,
        ctx=ctx,
        request_intent=request,
        recursive=False,
        root_is_dir=root_is_dir,
        retain_sources=True,
    )
    if item.stage == "embedding" and root_is_dir:
        if not item.snapshot.get("artifact_md5"):
            raise RepairBlocked("embedding_artifact_fingerprint_unavailable")
        if (
            snapshot.formal.entries[""].level_md5s.get(int(item.artifact_unit))
            != item.snapshot["artifact_md5"]
        ):
            raise RepairObsolete("Repair embedding artifact changed")
    if parent:
        file_sources = snapshot.source_contents
        parent_request = replace(request, target_uri=run_uri)
        snapshot = await build_rfv_snapshot(
            viking_fs=fs,
            vikingdb=backend,
            target_uri=run_uri,
            ctx=ctx,
            request_intent=parent_request,
            recursive=False,
            root_is_dir=True,
            retain_sources=True,
        )
        snapshot = replace(snapshot, source_contents={**snapshot.source_contents, **file_sources})
    if root_is_dir or parent:
        from openviking.storage.abstract_overview import parse_abstract_overview

        raw = snapshot.source_raw_contents.get((run_uri, 0))
        if (
            item.stage != "embedding"
            and raw is not None
            and parse_abstract_overview(raw).is_manual_abstract
        ):
            raise RepairBlocked("manual_abstract")
    _, plan = build_rfv_context_update_plan(
        snapshot=snapshot,
        context_type=context_type_for_uri(item.uri),
        account_id=ctx.account_id,
        repair_stage="semantic_directory" if parent else item.stage,
        repair_level=int(item.artifact_unit) if item.stage == "embedding" else None,
        repair_file_uri=item.uri if parent else None,
        repair_file_md5=item.snapshot.get("source_md5") if parent else None,
    )
    handler = TextEmbeddingHandler(
        cast(Any, _GuardedVectorBackend(backend, commit_guard)),
        embedding_provider=service.embedding_provider,
    )
    committed = {}
    checkpoints = RepairCheckpoints(fs=fs, store=store, item=item, ctx=ctx, validate=validate)
    if expected_generation:
        await checkpoints.publish("generation_contract", expected_generation)

    async def write_embedding(message):
        await validate()
        if message.action.value not in {"merge", "upsert"}:
            raise RepairBlocked("unexpected_repair_index_action")
        if message.context_data.get("uri") not in {item.uri, run_uri}:
            raise RepairBlocked("unexpected_repair_index_scope")
        from openviking.storage.vector_ids import vector_record_id

        record_id = message.context_data.get("_upsert_record_id") or vector_record_id(
            ctx.account_id, message.context_data["uri"], message.context_data["level"]
        )
        key = f"vector:{message.context_data['uri']}:{message.context_data['level']}"
        previous = checkpoints.values.get(key)
        if previous and previous.get("id") == record_id:
            existing = await backend.get_strict([record_id], ctx=ctx)
            if (
                len(existing) == 1
                and existing[0].get("id") == record_id
                and existing[0].get("md5") == message.context_data.get("md5")
                and artifact_digest(existing[0]) == previous.get("digest")
            ):
                await validate()
                committed[int(message.context_data["level"])] = message.context_data.get("md5")
                return True
        try:
            await handler.write_embedding(message)
        except Exception:
            # The production embedding handler reports typed failures as Work
            # errors. Recheck fences here to retain obsolete/lease-lost meaning.
            await validate()
            raise
        level = int(message.context_data["level"])
        committed[level] = message.context_data.get("md5")
        records = await backend.get_strict([record_id], ctx=ctx) if record_id else []
        if len(records) != 1 or records[0].get("id") != record_id:
            raise RuntimeError("Repair checkpoint vector readback failed")
        await checkpoints.publish(key, {"id": record_id, "digest": artifact_digest(records[0])})
        return True

    class CheckpointSemanticProcessor(SemanticProcessor):
        async def _generate_single_file_summary(
            self, file_path, llm_sem=None, ctx=None, file_content=None
        ):
            key = f"file:{file_path}"
            value = await checkpoints.read(key)
            if value is None:
                value = await super()._generate_single_file_summary(
                    file_path, llm_sem=llm_sem, ctx=ctx, file_content=file_content
                )
                if value.get("outcome") != "degraded":
                    await checkpoints.write(key, value)
            return value

        async def _generate_directory_semantics(
            self,
            dir_uri,
            file_summaries,
            children_abstracts,
            *,
            ctx,
            total_entries,
            existing_raw=None,
        ):
            from dataclasses import asdict

            from openviking.storage.queuefs.semantic_ops.directory_generation import (
                DirectoryGeneration,
            )

            # Include actual aggregation inputs: an uncheckpointed child vector
            # changed by another operation cannot reuse an old directory output.
            key = f"directory:{dir_uri}:{artifact_digest([file_summaries, children_abstracts])}"
            value = await checkpoints.read(key)
            if value is None:
                generated = await super()._generate_directory_semantics(
                    dir_uri,
                    file_summaries,
                    children_abstracts,
                    ctx=ctx,
                    total_entries=total_entries,
                    existing_raw=existing_raw,
                )
                if generated.preset_abstract:
                    raise RepairBlocked("manual_abstract")
                value = asdict(generated)
                await checkpoints.write(key, value)
            return DirectoryGeneration(**value)

    with bind_index_repair_attempt():
        if plan.semantic_plan is not None:
            processor = CheckpointSemanticProcessor(
                max_concurrent_llm=1,
                vlm_resolver=service._vlm_resolver,
                runtime_config_manager=service._runtime_config_manager,
                write_embedding=write_embedding,
            )
            executor = SemanticTreeExecutor(
                processor=processor,
                context_type=plan.context_type,
                max_concurrent_llm=1,
                ctx=ctx,
                recursive=False,
                lock=await fs._async_agfs.pathlock_as_borrowed(lease),
                semantic_plan=plan.semantic_plan,
                source_contents=snapshot.source_contents,
                source_raw_contents=snapshot.source_raw_contents,
                write_embedding=write_embedding,
                generation_trigger="index_repair",
                repair_validate=validate,
            )
            await executor.run(run_uri)
            stats = executor.get_stats()
            if (
                executor.stale
                or stats.failures
                or stats.failure_errors
                or stats.done_nodes != stats.total_nodes
            ):
                raise RuntimeError("Repair semantic work did not converge")
            if root_is_dir or parent:
                from openviking.storage.abstract_overview import parse_abstract_overview

                if not executor.root_write_result.wrote:
                    raise RuntimeError("Repair semantic artifacts were not committed")
                for name in (".abstract.md", ".overview.md"):
                    document = parse_abstract_overview(
                        await fs.read_file_bytes(f"{run_uri}/{name}", ctx=ctx)
                    )
                    if document.metadata.get("generated_by", {}).get("trigger") != "index_repair":
                        raise RuntimeError("Repair semantic artifact verification failed")
        else:
            for action in plan.direct_index_actions:
                if action.md5 is None:
                    raise RepairBlocked("artifact_fingerprint_unavailable")
                if root_is_dir:
                    abstract = snapshot.source_contents.get((item.uri, 0), "")
                    overview = snapshot.source_contents.get((item.uri, 1), "")
                    directory_result = await vectorize_directory_meta(
                        uri=item.uri,
                        context_type=plan.context_type,
                        ctx=ctx,
                        abstract=abstract.decode() if isinstance(abstract, bytes) else abstract,
                        overview=overview.decode() if isinstance(overview, bytes) else overview,
                        content_is_body=True,
                        include_abstract=action.level == 0,
                        include_overview=action.level == 1,
                        scalar_overrides={action.level: {"_record_id": action.record_id}},
                        actions={action.level: action.action.value},
                        md5s={action.level: action.md5},
                        write_embedding=write_embedding,
                    )
                    written = bool(directory_result)
                else:
                    parent_uri = VikingURI(item.uri).parent
                    if parent_uri is None:
                        raise RepairBlocked("semantic_parent_source_unverifiable")
                    file_content = snapshot.source_contents[(item.uri, action.level)]
                    written = await vectorize_file(
                        file_path=item.uri,
                        parent_uri=parent_uri.uri,
                        context_type=plan.context_type,
                        summary_dict={
                            "name": item.uri.rsplit("/", 1)[-1],
                            "summary": action.summary,
                        },
                        ctx=ctx,
                        file_md5=action.md5,
                        file_content=file_content.encode()
                        if isinstance(file_content, str)
                        else file_content,
                        scalar_override={"_record_id": action.record_id},
                        action=action.action.value,
                        write_embedding=write_embedding,
                    )
                if not written:
                    raise RuntimeError("Repair embedding was not written")
    await validate()
    expected_levels = (
        (
            {int(item.artifact_unit)}
            if item.stage == "embedding"
            else ({0, 1, 2} if parent else ({0, 1} if root_is_dir else {2}))
        )
        if vectorize
        else set()
    )
    if set(committed) != expected_levels:
        raise RuntimeError("Repair downstream embedding work is incomplete")
    # Exact reads preserve real backend IDs and reject partial/failed responses.
    record_ids = (
        [
            slot.record_id
            for entry in plan.semantic_plan.tree.entries
            for slot in entry.index_slots
            if slot.action.value in {"merge", "upsert"}
        ]
        if plan.semantic_plan is not None
        else [action.record_id for action in plan.direct_index_actions]
    )
    records = await backend.get_strict(record_ids, ctx=ctx) if vectorize else []
    if vectorize and (
        len(records) != len(record_ids)
        or {record.get("id") for record in records} != set(record_ids)
    ):
        raise RuntimeError("Repair vector identity verification failed")
    for level, md5 in committed.items():
        matches = [
            record
            for record in records
            if record.get("uri") == (run_uri if parent and level in {0, 1} else item.uri)
            and int(record.get("level", -1)) == level
        ]
        if not matches:
            raise RuntimeError("Repair vector could not be read back")
        if len(matches) != 1 or matches[0].get("id") not in record_ids:
            raise RuntimeError("Repair vector identity verification failed")
        record = matches[0]
        vector = record.get("vector")
        sparse = record.get("sparse_vector")
        dense_ok = (
            isinstance(vector, (tuple, list))
            and len(vector) == expected_contract["dimension"]
            and all(
                isinstance(value, (int, float)) and not isinstance(value, bool) and isfinite(value)
                for value in vector
            )
        )
        sparse_ok = (
            isinstance(sparse, dict)
            and all(
                isinstance(key, (str, int))
                and not isinstance(key, bool)
                and str(key).isdigit()
                and int(key) >= 0
                for key in sparse
            )
            and all(
                isinstance(value, (int, float)) and not isinstance(value, bool) and isfinite(value)
                for value in sparse.values()
            )
        )
        if (
            record.get("account_id") != item.account_id
            or record.get("md5") != md5
            or (expected_contract.get("dense", True) and not dense_ok)
            or (expected_contract.get("sparse", False) and not sparse_ok)
        ):
            raise RuntimeError("Repair vector verification failed")
    await validate()
    if await store.finish_attempt(item, status=None) is not RepairUpdate.APPLIED:
        raise RepairLeaseLost("Repair verification was superseded before completion")
    if any(key.startswith(("file:", "directory:")) for key in checkpoints.values):
        try:
            await checkpoints.cleanup()
        except Exception:
            import logging

            logging.getLogger(__name__).info("Index repair artifact cleanup deferred")
    cleanup = getattr(fs, "release_index_repair_source", None)
    if callable(cleanup):
        try:
            references = await store.source_references(account_id=item.account_id)
            await cleanup(item, ctx=ctx, lease_ref=lease, references=references)
        except Exception:
            # Source writes also invalidate markers. A cleanup failure must
            # never turn a verified, deleted requirement into a fresh retry.
            import logging

            logging.getLogger(__name__).info("Index repair marker cleanup deferred")
    return len(committed)
