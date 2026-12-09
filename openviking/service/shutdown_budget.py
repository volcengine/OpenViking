# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Derive managed Bot shutdown deadlines from the existing server/worker budgets."""

import math
from dataclasses import dataclass
from typing import Mapping

MANAGED_HTTP_FALLBACK_SECONDS = 300
SHUTDOWN_CLEANUP_SECONDS = 10
BOT_FINALIZE_SECONDS = 40


@dataclass(frozen=True)
class ManagedBotShutdownBudget:
    http_seconds: int
    drain_seconds: float

    @property
    def parent_seconds(self) -> int:
        return math.ceil(
            self.http_seconds + self.drain_seconds + SHUTDOWN_CLEANUP_SECONDS + BOT_FINALIZE_SECONDS
        )


def managed_bot_shutdown_budget(config: Mapping) -> ManagedBotShutdownBudget:
    """托管 Gateway 必须有有限兜底，父进程与子进程使用相同归一化值。"""
    from openviking.server.config import ServerConfig
    from openviking_cli.utils.config.queue_worker_config import QueueWorkersConfig

    server = ServerConfig.model_validate(config.get("server") or {})
    workers = QueueWorkersConfig.model_validate(config.get("queue_workers") or {})
    return ManagedBotShutdownBudget(
        http_seconds=(
            server.timeout_graceful_shutdown
            if server.timeout_graceful_shutdown is not None
            else MANAGED_HTTP_FALLBACK_SECONDS
        ),
        drain_seconds=workers.drain_timeout_seconds,
    )
