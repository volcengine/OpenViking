# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

from openviking_sdk.arranger import (
    ContextArranger,
    LiveContext,
    _fingerprint,
    _managed_tags,
    _normalize_tags,
    _tags_by_key,
)


def test_context_arranger_tags_follow_public_tag_contract():
    assert _normalize_tags([" Team=Search=Beta "]) == ("Team=Search=Beta",)
    long_value = "v" * 4096
    assert _normalize_tags([f"key={long_value}"]) == (f"key={long_value}",)
    assert _tags_by_key(["Team=Search=Beta", "team=search"]) == {
        "Team": "Search=Beta",
        "team": "search",
    }


def test_arranger_checks_mount_at_node_uri():
    resource = LiveContext(
        uri="viking://resources/weather.md",
        tool_uri="viking://agent/tools/weather/current.json",
        title="Weather",
        arguments={"city": "Beijing"},
    )
    client = SimpleNamespace(
        list_mcp_mounts=AsyncMock(
            return_value={
                "mounts": [
                    {
                        "node_uri": resource.uri,
                        "tool_uri": resource.tool_uri,
                        "arguments": resource.arguments,
                    }
                ]
            }
        ),
    )
    arranger = ContextArranger(client, "weather")
    assert asyncio.run(
        arranger._matches_applied(
            resource, {"tags": _managed_tags(arranger.owner_tag, resource)}, _fingerprint(resource)
        )
    )
    client.list_mcp_mounts.assert_awaited_once_with(
        "weather", tool="current", target_uri=resource.uri
    )
