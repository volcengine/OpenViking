# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Connect repair persistence to existing durable reindex tasks."""

from __future__ import annotations

import asyncio

from openviking.service.index_repair_scheduler import RepairLeaseLost
from openviking.service.index_repair_store import RepairItem, RepairStatus


def repair_context(item: RepairItem) -> dict:
    # The queue carries identity only; snapshots are always read from RepairStore.
    return {
        "repair_id": item.repair_id,
        "generation": item.generation,
        "attempt_id": item.attempt_id,
        "lease_epoch": item.lease_epoch,
        "lease_owner": item.lease_owner,
    }


def matches_attempt(item: RepairItem, context: dict) -> bool:
    return item.status is RepairStatus.INFLIGHT and all(
        getattr(item, name) == context.get(name)
        for name in ("repair_id", "generation", "attempt_id", "lease_epoch", "lease_owner")
    )


class IndexRepairRuntime:
    def __init__(self, store):
        self.store = store

    async def dispatch_and_wait(self, item: RepairItem):
        from openviking.server.identity import RequestContext, Role
        from openviking.service.reindex_executor import ReindexExecutor
        from openviking.service.task_tracker import TaskStatus, get_task_tracker
        from openviking_cli.session.user_id import UserIdentifier

        actor = item.snapshot.get("actor") or {}
        user_id = actor.get("user_id")
        if not isinstance(user_id, str) or not user_id:
            await self.store.finish_attempt(
                item, status=RepairStatus.BLOCKED, reason="identity_unavailable"
            )
            return
        ctx = RequestContext(
            user=UserIdentifier(account_id=item.account_id, user_id=user_id),
            role=Role(actor.get("role", "user")),
            group_ids=tuple(actor.get("group_ids", ())),
            actor_peer_id=actor.get("actor_peer_id"),
        )
        mode = "vectors_only" if item.stage == "embedding" else "semantic_and_vectors"
        from openviking_cli.exceptions import NotFoundError

        try:
            await ReindexExecutor().execute(
                uri=item.uri,
                mode=mode,
                wait=False,
                recursive=False,
                ctx=ctx,
                task_id=item.task_id,
                repair_context=repair_context(item),
            )
        except NotFoundError:
            await self.store.finish_attempt(
                item, status=RepairStatus.OBSOLETE, reason="source_deleted"
            )
            return
        tracker = get_task_tracker()
        while True:
            current = await self.store.get(item.repair_id, account_id=item.account_id)
            if current is None or not matches_attempt(current, repair_context(item)):
                return
            task = await tracker.get(
                item.task_id, account_id=ctx.account_id, user_id=ctx.user.user_id
            )
            if task is not None and task.status in {
                TaskStatus.COMPLETED,
                TaskStatus.FAILED,
                TaskStatus.CANCELLED,
            }:
                # A terminal task without consumer verification cannot close the requirement.
                raise RuntimeError("Repair task terminated without completing its requirement")
            await asyncio.sleep(1)


async def load_repair_attempt(store, context, *, account_id, task_id):
    if not isinstance(context, dict):
        raise ValueError("Invalid internal repair context")
    item = await store.get(str(context.get("repair_id") or ""), account_id=account_id)
    if item is None or not matches_attempt(item, context) or item.task_id != task_id:
        raise RepairLeaseLost("Repair queue delivery is no longer current")
    return item
