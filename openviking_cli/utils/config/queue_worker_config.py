# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Queue worker runtime configuration."""

from typing import Optional

from pydantic import BaseModel, Field, model_validator

DEFAULT_QUEUE_IDLE_POLL_INTERVAL_SECONDS = 0.2


class QueueWorkerConfig(BaseModel):
    """Runtime limits for one queue worker."""

    max_concurrent: int = Field(
        default=4,
        gt=0,
        description="Maximum number of jobs processed concurrently",
    )


class QueueWorkersConfig(BaseModel):
    """Runtime limits for QueueFS consumers."""

    idle_poll_interval_seconds: float = Field(
        default=DEFAULT_QUEUE_IDLE_POLL_INTERVAL_SECONDS,
        gt=0,
        allow_inf_nan=False,
        description=(
            "Seconds to wait after finding no claimable QueueFS message "
            "(initial interval when max_idle_poll_interval_seconds enables backoff), "
            "before jitter"
        ),
    )
    max_idle_poll_interval_seconds: Optional[float] = Field(
        default=None,
        gt=0,
        allow_inf_nan=False,
        description=(
            "Optional upper bound in seconds for exponential idle backoff, before jitter; "
            "defaults to idle_poll_interval_seconds (backoff disabled)"
        ),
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

    @model_validator(mode="after")
    def validate_idle_poll_bounds(self) -> "QueueWorkersConfig":
        if (
            self.max_idle_poll_interval_seconds is not None
            and self.max_idle_poll_interval_seconds < self.idle_poll_interval_seconds
        ):
            raise ValueError(
                "max_idle_poll_interval_seconds must be greater than or equal to "
                "idle_poll_interval_seconds"
            )
        return self
