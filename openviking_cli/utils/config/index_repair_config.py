# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Conservative, per-instance index repair settings."""

from pydantic import BaseModel, Field, model_validator


class IndexRepairConfig(BaseModel):
    enabled: bool = False
    record_failures: bool = True
    semantic_repair_enabled: bool = False
    dispatch_interval_seconds: float = Field(default=5, ge=5)
    retry_base_seconds: float = Field(default=30, gt=0)
    retry_max_seconds: float = Field(default=3600, gt=0)
    lease_seconds: float = Field(default=120, gt=0)
    heartbeat_seconds: float = Field(default=30, gt=0)

    @model_validator(mode="after")
    def validate_intervals(self):
        if self.retry_max_seconds < self.retry_base_seconds:
            raise ValueError("index_repair.retry_max_seconds must be >= retry_base_seconds")
        if self.heartbeat_seconds * 2 >= self.lease_seconds:
            raise ValueError("index_repair.heartbeat_seconds must be less than half the lease")
        return self
