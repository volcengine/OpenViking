# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""OVPack sizing limits shared by server and task execution."""

from pydantic import BaseModel, Field


class PackConfig(BaseModel):
    """OVPack export/backup sizing configuration."""

    max_single_file_bytes: int = Field(256 * 1024 * 1024, gt=0)
    default_part_size_bytes: int = Field(256 * 1024 * 1024, gt=0)
    full_dump_max_bytes: int | None = Field(None, gt=0, description="None means unlimited")
    full_dump_max_files: int | None = Field(None, gt=0, description="None means unlimited")
    full_dump_manifest_max_bytes: int = Field(256 * 1024**2, gt=0)
