# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Keep loopback socket support without allowing external model requests."""

import socket
from unittest.mock import Mock

import httpx
import pytest

from tests.server.offline.conftest import reject_external_network


@pytest.fixture
def socket_delegate(monkeypatch):
    """Replace underlying socket operations, then install the real guard."""
    delegate = Mock(return_value=0)
    with monkeypatch.context() as patch:
        patch.setattr(socket.socket, "connect", delegate)
        patch.setattr(socket.socket, "connect_ex", delegate)
        reject_external_network.__wrapped__(patch)
        yield delegate


@pytest.mark.parametrize("method", ["connect", "connect_ex"])
@pytest.mark.parametrize(
    "family, address",
    [
        (socket.AF_INET, ("127.0.0.1", 12345)),
        (socket.AF_INET6, ("::1", 12345, 0, 0)),
    ],
)
def test_loopback_socket_delegates(socket_delegate, method, family, address):
    with socket.socket(family, socket.SOCK_STREAM) as sock:
        assert getattr(sock, method)(address) == 0
        socket_delegate.assert_called_once_with(sock, address)


@pytest.mark.parametrize("method", ["connect", "connect_ex"])
@pytest.mark.parametrize(
    "family, address",
    [
        (socket.AF_INET, ("203.0.113.1", 443)),
        (socket.AF_INET6, ("2001:db8::1", 443, 0, 0)),
        (socket.AF_INET, ("example.org", 443)),
        (socket.AF_INET, ("127.0.0.1.example.org", 443)),
    ],
)
def test_external_socket_rejected(socket_delegate, method, family, address):
    with socket.socket(family, socket.SOCK_STREAM) as sock:
        with pytest.raises(pytest.fail.Exception, match="external network request"):
            getattr(sock, method)(address)
    socket_delegate.assert_not_called()


@pytest.mark.parametrize(
    "transport_type, method",
    [
        (httpx.HTTPTransport, "handle_request"),
        (httpx.AsyncHTTPTransport, "handle_async_request"),
    ],
)
async def test_http_transport_rejected(monkeypatch, transport_type, method):
    transport = transport_type()
    try:
        with monkeypatch.context() as patch:
            delegate = Mock()
            patch.setattr(transport_type, method, delegate)
            reject_external_network.__wrapped__(patch)
            with pytest.raises(pytest.fail.Exception, match="external network request"):
                getattr(transport, method)(httpx.Request("GET", "https://example.org/"))
            delegate.assert_not_called()
    finally:
        if isinstance(transport, httpx.AsyncHTTPTransport):
            await transport.aclose()
        else:
            transport.close()
