# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Calendar-directory expiry for the user temp bucket."""

from __future__ import annotations

from typing import TYPE_CHECKING

from openviking.server.error_mapping import is_not_found_error
from openviking.service.task.handlers.directory_expire.bucket import BucketCalendarCleanup
from openviking.service.task.handlers.directory_expire.targets import (
    DirectoryTaskTarget,
    directory_task_roots,
)
from openviking.service.task.tracker import get_task_tracker
from openviking.storage.viking_fs import LS_ALL_NODES

if TYPE_CHECKING:
    from openviking.server.identity import RequestContext


class TempBucketCleanup(BucketCalendarCleanup):
    """Delete expired ``YYYY/MM/DD`` directories under a user's temp bucket."""

    _scope_label = "Temp bucket"

    def _root_uri(self, ctx: "RequestContext") -> str:
        (root,) = directory_task_roots(ctx, DirectoryTaskTarget.TEMP)
        return root

    async def _should_skip_day(self, day_uri: str, ctx: "RequestContext") -> bool:
        return await self._day_has_active_pack_task(day_uri, ctx)

    async def _day_has_active_pack_task(self, day_uri: str, ctx: "RequestContext") -> bool:
        try:
            refs = await self._viking_fs.ls(
                f"{day_uri}/.ovpack-tasks",
                node_limit=LS_ALL_NODES,
                ctx=ctx,
            )
        except Exception as exc:
            if is_not_found_error(exc):
                return False
            raise

        tracker = get_task_tracker()
        for reference in refs:
            if reference.get("isDir"):
                continue
            try:
                raw = await self._viking_fs.read(reference["uri"], ctx=ctx)
                user_id = raw.decode() if isinstance(raw, bytes) else str(raw)
                task = await tracker.get_durable_task(
                    reference["name"],
                    account_id=ctx.account_id,
                    user_id=user_id,
                )
            except Exception:
                # If task ownership cannot be read, keep the day for safety.
                return True
            if (
                task is not None
                and task.is_active()
                and day_uri in (task.resource_id or "").split(",")
            ):
                return True
        return False
