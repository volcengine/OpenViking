# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from openviking.service.mcp.service import MCPService
from openviking_cli.exceptions import PermissionDeniedError


@pytest.mark.parametrize("validate", [True, False])
async def test_mcp_rejects_loopback_before_opening_transport(monkeypatch, validate):
    service = MCPService(SimpleNamespace())
    client = Mock(side_effect=AssertionError("Unexpected HTTP client"))
    monkeypatch.setattr("openviking.service.mcp.service.httpx2.AsyncClient", client)
    monkeypatch.setattr(
        "openviking.utils.network_guard._resolve_host_addresses", lambda host: {"127.0.0.1"}
    )
    url = "https://mcp.example.test/mcp"
    with pytest.raises(PermissionDeniedError):
        if validate:
            await service.validate("weather", url, {})
        else:
            async with service._session({"url": url}, {}):
                pytest.fail("The session must not open")
    client.assert_not_called()
