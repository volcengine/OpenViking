# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Fault-local durable recording; successful work never calls this module."""

from __future__ import annotations

import logging
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any

from openviking.service.index_repair_store import (
    RepairRecordingError,
    RepairRequirement,
    RepairStatus,
    RepairStore,
)

logger = logging.getLogger(__name__)
_automatic_attempt: ContextVar[bool] = ContextVar("index_repair_attempt", default=False)


@contextmanager
def bind_index_repair_attempt():
    token = _automatic_attempt.set(True)
    try:
        yield
    finally:
        _automatic_attempt.reset(token)


class IndexRepairRecorder:
    def __init__(self, store: RepairStore, *, enabled: bool):
        self.store = store
        self.enabled = enabled
        self.recorded = 0
        self.record_errors = 0

    async def record(
        self,
        *,
        account_id: str,
        owner_space: str,
        uri: str,
        stage: str,
        artifact_unit: str,
        event_id: str,
        snapshot: dict[str, Any],
        reason: str = "unavailable",
        blocked: bool = False,
    ):
        if not self.enabled:
            return None
        try:
            requirement = RepairRequirement(
                account_id=account_id,
                owner_space=owner_space,
                uri=uri,
                stage=stage,
                artifact_unit=artifact_unit,
                event_id=event_id,
                snapshot=snapshot,
                reason=reason,
                status=RepairStatus.BLOCKED if blocked else RepairStatus.PENDING,
            )
            item = await self.store.record_failure(requirement)
        except Exception as exc:
            self.record_errors += 1
            logger.error("Index repair recording failed error_type=%s", type(exc).__name__)
            # No raw exception text, URI, source bytes, or model credentials in logs.
            raise RepairRecordingError("Index repair requirement was not persisted") from exc
        self.recorded += 1
        return item


_recorder: IndexRepairRecorder | None = None


def set_index_repair_recorder(recorder: IndexRepairRecorder | None):
    global _recorder
    _recorder = recorder


def get_index_repair_recorder() -> IndexRepairRecorder | None:
    return _recorder


async def record_stage_failure(
    *,
    uri: str,
    stage: str,
    artifact_unit: str,
    event_id: str,
    ctx,
    source_md5: str | None = None,
    vectorize: bool = True,
    ingest_options=None,
    reason: str = "unavailable",
    vector_contract: dict[str, Any] | None = None,
    source_lease=None,
    aggregate_directory: bool = False,
    artifact_md5: str | None = None,
    generation_contract: str | None = None,
    failure_kind: str | None = None,
    embedding_input_md5: str | None = None,
):
    """Capture only fault metadata, preserving the original stage intent.

    File and embedding inputs retain original hashes. Directory semantic inputs
    are captured under the existing tree lock.
    """
    recorder = get_index_repair_recorder()
    if recorder is None or not recorder.enabled or _automatic_attempt.get():
        return None
    from openviking.core.namespace import owner_space_for_uri
    from openviking.storage.viking_fs import get_viking_fs
    from openviking.utils.ingest_options import IngestOptions

    snapshot = {
        "source_md5": source_md5,
        "artifact_md5": artifact_md5,
        "embedding_input_md5": embedding_input_md5,
        "intent": {
            "semantic": stage != "embedding",
            "vectorize": vectorize,
            "aggregate_directory": aggregate_directory,
            "ingest_options": IngestOptions.from_value(ingest_options).to_dict(),
        },
        "actor": {
            "user_id": ctx.user.user_id,
            "role": str(ctx.role),
            "group_ids": list(ctx.group_ids),
            "actor_peer_id": ctx.actor_peer_id,
        },
        "vector_contract": dict(vector_contract or {}),
    }
    blocked = False
    if failure_kind:
        snapshot["failure_kind"] = failure_kind
    if stage != "embedding":
        try:
            if generation_contract is None:
                from openviking.server.dependencies import get_service
                from openviking.service.index_repair_fingerprints import (
                    generation_contract as resolve,
                )

                service = get_service()
                generation_contract = await resolve(
                    service._vlm_resolver, service._runtime_config_manager, ctx.account_id
                )
            if not isinstance(generation_contract, str) or len(generation_contract) != 64:
                raise ValueError("Generation contract is unverifiable")
            snapshot["generation_contract"] = generation_contract
        except Exception:
            blocked, reason = True, "generation_contract_unavailable"
    if reason == "media_unsupported":
        blocked = True
    from openviking.service.index_repair_policy import require_repair_scope
    from openviking.service.index_repair_store import RepairBlocked

    try:
        require_repair_scope(uri)
    except RepairBlocked as exc:
        return await recorder.record(
            account_id=ctx.account_id,
            owner_space=owner_space_for_uri(uri),
            uri=uri,
            stage=stage,
            artifact_unit=artifact_unit,
            event_id=event_id,
            snapshot=snapshot,
            reason=exc.reason,
            blocked=True,
        )
    capture = getattr(get_viking_fs(), "capture_index_repair_source", None)
    if callable(capture):
        try:
            if stage == "embedding" and artifact_unit in {"0", "1"}:
                source = {"source_protocol": "content_fingerprint_v1", "source_kind": "directory"}
            else:
                source = await capture(uri, source_md5=source_md5, ctx=ctx, lease_ref=source_lease)
            snapshot.update(source)
            unverified = source.get("source_protocol") != "content_fingerprint_v1"
            if stage == "embedding" and not embedding_input_md5:
                blocked, reason = True, "embedding_input_unverifiable"
            blocked = blocked or unverified
            if unverified:
                reason = str(source.get("reason") or "source_unverifiable")
            if stage == "semantic_file" and aggregate_directory and not unverified:
                from openviking_cli.utils import VikingURI

                parent_uri = VikingURI(uri).parent
                if parent_uri is None:
                    raise RepairBlocked("semantic_parent_source_unverifiable")
                parent = parent_uri.uri
                parent_source = await capture(
                    parent,
                    source_md5=None,
                    ctx=ctx,
                    lease_ref=source_lease,
                )
                if parent_source.get("source_protocol") != "content_fingerprint_v1":
                    blocked, reason = True, "semantic_parent_source_unverifiable"
                else:
                    snapshot["semantic_parent"] = {"uri": parent, "snapshot": parent_source}
                    snapshot[
                        "semantic_dependencies"
                    ] = await get_viking_fs().capture_index_repair_dependencies(
                        parent,
                        ctx=ctx,
                        exclude_uri=uri,
                    )
            elif stage == "semantic_directory" and not unverified:
                snapshot[
                    "semantic_dependencies"
                ] = await get_viking_fs().capture_index_repair_dependencies(
                    uri,
                    ctx=ctx,
                )
        except Exception:
            # Do not infer original directory inputs after losing their lock.
            blocked, reason = True, "source_unverifiable"
    else:
        blocked, reason = True, "source_unverifiable"
    if vectorize and vector_contract is None:
        resolve_vector_contract = getattr(get_viking_fs(), "index_repair_vector_contract", None)
        if callable(resolve_vector_contract):
            try:
                snapshot["vector_contract"] = await resolve_vector_contract(ctx.account_id)
            except Exception:
                blocked, reason = True, "vector_contract_unavailable"
    return await recorder.record(
        account_id=ctx.account_id,
        owner_space=owner_space_for_uri(uri),
        uri=uri,
        stage=stage,
        artifact_unit=artifact_unit,
        event_id=event_id,
        snapshot=snapshot,
        reason=reason,
        blocked=blocked,
    )
