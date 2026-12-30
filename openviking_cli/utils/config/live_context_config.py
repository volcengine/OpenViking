# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Live context configuration for OpenViking."""

from pydantic import BaseModel, Field


class LiveContextConfig(BaseModel):
    """Configuration for live context and MCP connections."""

    mcp_allow_private_networks: bool = Field(
        default=True,
        description=(
            "Allow MCP connections to private and loopback addresses for self-hosted deployments. "
            "Cloud deployments must set this to false to permit only public destinations. "
            "Link-local, unspecified, multicast, reserved (except loopback) and known metadata "
            "addresses are always rejected. Independent of resource-fetch "
            "allow_private_networks or code hosting domain lists."
        ),
    )
