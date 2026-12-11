# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Queue worker runtime configuration."""

from pydantic import BaseModel, Field


class QueueWorkerConfig(BaseModel):
    """Runtime limits for one queue worker."""

    max_concurrent: int = Field(
        default=4,
        gt=0,
        description="Maximum number of jobs processed concurrently",
    )


class QueueWorkersConfig(BaseModel):
    """Runtime limits for QueueFS consumers."""

    drain_timeout_seconds: float = Field(
        default=5.0,
        ge=0,
        le=86400,
        allow_inf_nan=False,
        description="Shared deadline for in-flight work after consumers stop claiming",
    )
    external_parse: QueueWorkerConfig = Field(default_factory=QueueWorkerConfig)
    add_resource: QueueWorkerConfig = Field(default_factory=QueueWorkerConfig)
    reindex: QueueWorkerConfig = Field(default_factory=QueueWorkerConfig)
    session_commit: QueueWorkerConfig = Field(
        default_factory=lambda: QueueWorkerConfig(max_concurrent=8)
    )
    external_task: QueueWorkerConfig = Field(
        default_factory=lambda: QueueWorkerConfig(max_concurrent=10)
    )
