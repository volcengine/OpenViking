# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Semantic vector Work identity and compatibility with old queued dependencies."""

import hashlib
import json
from uuid import NAMESPACE_URL, uuid5

from openviking.service.task_domain import TaskPatch, TaskWorkRejected, WorkRecoveryMode, WorkState
from openviking.service.task_work_index import (
    extract_task_metadata,
    get_task_context,
    record_enqueued_work,
)
from openviking.storage.queuefs.model_requeue import model_delivery_id, retry_queue_io


def _digest(value):
    def binary(item):
        if isinstance(item, (bytes, bytearray, memoryview)):
            return {"binary_sha256": hashlib.sha256(item).hexdigest()}
        raise TypeError(f"Unsupported vector Work input type: {type(item).__name__}")

    return hashlib.sha256(
        json.dumps(value, sort_keys=True, ensure_ascii=False, default=binary).encode()
    ).hexdigest()


class SemanticEmbeddingWriter:
    def __init__(self, queue, plan, message_id):
        self.queue = queue
        self.plan_hash = _digest(plan.to_dict())
        self.message_id = message_id

    async def __call__(self, message):
        context = get_task_context()
        data = message.context_data
        slot = f"{data.get('level')}:{message.action.value}"
        serial_key = uuid5(
            NAMESPACE_URL,
            json.dumps(
                [context.task_id, self.message_id, self.plan_hash, data["uri"], data.get("level")],
                sort_keys=True,
                separators=(",", ":"),
                ensure_ascii=False,
            ),
        )
        payload = message.payload.to_dict()
        payload["context_data"] = {
            key: value for key, value in data.items() if key not in {"created_at", "updated_at"}
        }
        # Crash replay can produce new content; preserve ordering within its vector slot.
        message.id = message._task_work_id = str(uuid5(serial_key, _digest([slot, payload])))
        message._model_retry_serial_key = str(serial_key)
        delivery_id = model_delivery_id(self.queue.name, message.id, 0)
        await retry_queue_io(lambda: self.queue.enqueue(message, delivery_id=delivery_id))
        return True


async def recover_legacy_embedding_work(msg, tracker, context, queue):
    """Read only old Work references, discard old model results without replaying them."""
    owner = {"account_id": context.account_id, "user_id": context.user_id}
    auth = await tracker.get_task_auth(context.task_id, **owner)
    snapshot = (auth.get("semantic_progress") or {}).get(msg.id)
    if not snapshot:
        return True
    if snapshot.get("embedding_failure"):
        raise TaskWorkRejected("Legacy Semantic depends on failed Embedding Work")
    pending = set(snapshot.get("pending_embedding_work_ids") or ())
    states = await tracker.get_work_states(context.task_id, pending, **owner)
    missing = pending.difference(states)
    if missing:
        for delivery in await queue.snapshot():
            metadata = extract_task_metadata(delivery)
            if (
                metadata
                and metadata.task_id == context.task_id
                and metadata.work_id in missing
                and (metadata.account_id, metadata.user_id) == (context.account_id, context.user_id)
            ):
                await tracker.reconcile_delivery(
                    context.task_id, metadata.work_id, queue.name, **owner
                )
        states = await tracker.get_work_states(context.task_id, pending, **owner)
        if (
            pending.difference(states)
            and tracker.work_recovery_mode is not WorkRecoveryMode.QUEUE_SNAPSHOT
        ):
            raise TaskWorkRejected("Legacy Semantic cannot confirm prior Embedding Work")
    for work_id, state in states.items():
        if state in {WorkState.FAILED, WorkState.CANCELLED}:
            raise TaskWorkRejected(f"Legacy Semantic depends on {state.value} Embedding Work")
        if state is not WorkState.DONE:
            record_enqueued_work(queue.name, work_id)
    result = await tracker.patch_task(
        context.task_id,
        TaskPatch(auth={"semantic_progress": {msg.id: None}}),
        **owner,
    )
    if not result.is_applied:
        raise TaskWorkRejected(result.message or result.code.value)
    return True
