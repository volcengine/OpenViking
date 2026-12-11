# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from types import SimpleNamespace

import pytest

from openviking.service.mcp_service import MCPService
from openviking_cli.exceptions import PermissionDeniedError


async def test_session_rejects_a_loopback_mcp_endpoint():
    service = MCPService(SimpleNamespace())

    with pytest.raises(PermissionDeniedError):
        async with service._session({"url": "http://127.0.0.1:9/mcp"}, {}):
            pytest.fail("A loopback MCP session must not open")


async def test_validate_rejects_a_localhost_mcp_endpoint():
    service = MCPService(SimpleNamespace())

    with pytest.raises(PermissionDeniedError):
        await service.validate("local", "http://localhost:9/mcp", {})
