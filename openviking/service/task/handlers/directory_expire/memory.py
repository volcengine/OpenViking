# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Calendar-directory expiry for the per-user memory bucket."""

from __future__ import annotations

from typing import TYPE_CHECKING

from openviking.service.task.handlers.directory_expire.bucket import BucketCalendarCleanup
from openviking.service.task.handlers.directory_expire.targets import (
    DirectoryTaskTarget,
    directory_task_roots,
)

if TYPE_CHECKING:
    from openviking.server.identity import RequestContext


class MemoryBucketCleanup(BucketCalendarCleanup):
    """Delete expired ``YYYY/MM/DD`` directories under a user's memory bucket."""

    _scope_label = "Memory bucket"

    def _root_uri(self, ctx: "RequestContext") -> str:
        (root,) = directory_task_roots(ctx, DirectoryTaskTarget.MEMORY_BUCKET)
        return root
