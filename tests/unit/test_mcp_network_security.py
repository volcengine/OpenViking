# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Regression tests for MCP SSRF and upstream error disclosure."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx2
import pytest
from httpcore2._backends.auto import AutoBackend

from openviking.server.identity import RequestContext, Role
from openviking.server.routers import mcps
from openviking.service.mcp.service import MCPService
from openviking.service.mcp.transport import MCPTransport
from openviking.utils import network_guard
from openviking_cli.exceptions import InvalidArgumentError, PermissionDeniedError, UnavailableError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.open_viking_config import OpenVikingConfig

PUBLIC_IP = "93.184.216.34"
MARKER = "OV_LOCAL_MARKER_9f3c2a"


@pytest.fixture
def service(monkeypatch):
    config = OpenVikingConfig.from_dict({"live_context": {"mcp_allow_private_networks": False}})
    monkeypatch.setattr(
        "openviking.service.mcp.service.get_openviking_config",
        lambda: config,
    )
    service = MCPService(SimpleNamespace(fs=SimpleNamespace(ensure_write_access=AsyncMock())))
    monkeypatch.setattr(service, "_load", AsyncMock(return_value={"version": 1, "servers": {}}))
    return service


@pytest.fixture
def ctx():
    return RequestContext(
        user=UserIdentifier.the_default_user("mcp-security"),
        role=Role.USER,
    )


@pytest.mark.parametrize("operation", ["add", "validate", "invoke"])
@pytest.mark.parametrize("host", ["127.0.0.1", "localhost", "mcp.internal"])
async def test_blocked_network_reports_reason_and_config(
    service, ctx, monkeypatch, operation, host
):
    connections = []

    def accept(_reader, writer):
        connections.append(True)
        writer.close()

    listener = await asyncio.start_server(accept, "127.0.0.1", 0)
    async with listener:
        port = listener.sockets[0].getsockname()[1]
        payload = {"name": "blocked", "url": f"http://{host}:{port}/mcp?token={MARKER}"}
        if host == "mcp.internal":
            monkeypatch.setattr(network_guard, "_resolve_host_addresses", lambda _: {"10.0.0.1"})
        monkeypatch.setattr(mcps, "get_service", lambda: SimpleNamespace(mcps=service))
        monkeypatch.setattr(service, "_registered", AsyncMock(return_value=(payload, {})))
        monkeypatch.setattr(
            service, "_read_tool_document", AsyncMock(return_value={"tool": {"inputSchema": {}}})
        )
        with pytest.raises((PermissionDeniedError, UnavailableError)) as raised:
            if operation == "add":
                await mcps.add_mcp(mcps.AddMCPRequest(**payload), ctx)
            elif operation == "validate":
                await mcps.validate_mcp(mcps.ValidateMCPRequest(**payload), ctx)
            else:
                await service.invoke("viking://agent/tools/blocked/test.json", {}, ctx)
    assert connections == []
    assert "non-public" in str(raised.value)
    assert "live_context.mcp_allow_private_networks=false" in str(raised.value)
    assert MARKER not in str(raised.value)


@pytest.mark.parametrize(
    "address",
    [
        "127.0.0.1",
        "::1",
        "10.0.0.1",
        "172.16.0.1",
        "192.168.1.1",
        "fc00::1",
        "169.254.169.254",
        "100.100.100.200",
        "fd00:ec2::254",
        "0.0.0.0",
        "224.0.0.1",
        "240.0.0.1",
        "::ffff:127.0.0.1",
        "64:ff9b::7f00:1",
    ],
)
async def test_transport_rejects_nonpublic_addresses(monkeypatch, address):
    monkeypatch.setattr(network_guard, "_resolve_host_addresses", lambda _: {address})
    send = AsyncMock()
    monkeypatch.setattr(httpx2.AsyncHTTPTransport, "handle_async_request", send)
    async with MCPTransport("https://mcp.example/mcp", allow_private_networks=False) as transport:
        with pytest.raises(PermissionDeniedError):
            await transport.handle_async_request(httpx2.Request("POST", "https://mcp.example/mcp"))
    send.assert_not_awaited()


async def test_dns_pin_preserves_host_sni_credentials_and_rechecks_dns(monkeypatch):
    resolve = Mock(side_effect=[{PUBLIC_IP}, {"127.0.0.1"}])
    monkeypatch.setattr(network_guard, "_resolve_host_addresses", resolve)
    send = AsyncMock(return_value=httpx2.Response(200))
    monkeypatch.setattr(httpx2.AsyncHTTPTransport, "handle_async_request", send)
    url = "https://mcp.example:8443/mcp?token=secret"
    request = httpx2.Request(
        "POST", url, headers={"Authorization": "Bearer secret"}, content=b"payload"
    )
    async with MCPTransport(url, allow_private_networks=False) as transport:
        await transport.handle_async_request(request)
        with pytest.raises(PermissionDeniedError):
            await transport.handle_async_request(request)
    pinned = send.call_args.args[0]
    assert pinned.url.host == PUBLIC_IP
    assert pinned.url.port == 8443
    assert pinned.url.query == b"token=secret"
    assert pinned.headers["Host"] == "mcp.example:8443"
    assert pinned.headers["Authorization"] == "Bearer secret"
    assert pinned.extensions["sni_hostname"] == "mcp.example"
    assert await pinned.aread() == b"payload"
    assert str(request.url) == url
    assert resolve.call_count == 2
    send.assert_awaited_once()


@pytest.mark.parametrize("addresses", [set(), {PUBLIC_IP, "127.0.0.1"}])
async def test_unresolved_or_mixed_dns_fails_closed(monkeypatch, addresses):
    monkeypatch.setattr(network_guard, "_resolve_host_addresses", lambda _: addresses)
    send = AsyncMock()
    monkeypatch.setattr(httpx2.AsyncHTTPTransport, "handle_async_request", send)
    async with MCPTransport("https://mcp.example/mcp", allow_private_networks=False) as transport:
        with pytest.raises(PermissionDeniedError):
            await transport.handle_async_request(httpx2.Request("POST", "https://mcp.example/mcp"))
    send.assert_not_awaited()


@pytest.mark.parametrize(
    "host,address",
    [
        ("mcp.internal", PUBLIC_IP),
        ("mcp.internal", "10.0.0.1"),
        ("mcp.internal", "fc00::1"),
        ("localhost", "127.0.0.1"),
        ("localhost.", "::1"),
        ("mcp.internal", "::ffff:127.0.0.1"),
        ("mcp.internal", "64:ff9b::7f00:1"),
    ],
)
@pytest.mark.parametrize("allow_private", [False, True])
def test_mcp_network_policy_is_independent_of_resource_policy(
    monkeypatch, host, address, allow_private
):
    monkeypatch.setattr(network_guard, "_resolve_host_addresses", lambda _: {address})
    # The opposite resource policy and a code-host allowlist must not affect MCP.
    monkeypatch.setattr(network_guard, "_is_allow_private_networks", lambda: not allow_private)
    monkeypatch.setattr(network_guard, "_get_allowed_code_hosting_domains", lambda: {host})
    if allow_private or address == PUBLIC_IP:
        assert network_guard.resolve_public_remote_target(
            f"https://{host}/mcp", allow_private_networks=allow_private
        ) == {address}
    else:
        with pytest.raises(PermissionDeniedError):
            network_guard.resolve_public_remote_target(
                f"https://{host}/mcp", allow_private_networks=allow_private
            )


@pytest.mark.parametrize("allow_private", [False, True])
@pytest.mark.parametrize(
    "address",
    [
        "169.254.169.254",
        "fe80::1",
        "100.100.100.200",
        "fd00:ec2::254",
        "::",
        "0.0.0.0",
        "224.0.0.1",
        "240.0.0.1",
        "::ffff:169.254.169.254",
        "64:ff9b::a9fe:a9fe",
    ],
)
async def test_unsafe_special_addresses_remain_blocked(monkeypatch, address, allow_private):
    monkeypatch.setattr(network_guard, "_resolve_host_addresses", lambda _: {address})
    send = AsyncMock()
    monkeypatch.setattr(httpx2.AsyncHTTPTransport, "handle_async_request", send)
    async with MCPTransport("http://mcp.example/mcp", allow_private) as transport:
        with pytest.raises(PermissionDeniedError):
            await transport.handle_async_request(httpx2.Request("POST", "http://mcp.example/mcp"))
    send.assert_not_awaited()


@pytest.mark.parametrize("host", ["127.0.0.1", "localhost"])
async def test_default_config_supports_real_loopback_mcp(service, monkeypatch, host):
    config = OpenVikingConfig()
    monkeypatch.setattr("openviking.service.mcp.service.get_openviking_config", lambda: config)
    methods = []

    async def respond(reader, writer):
        headers = await reader.readuntil(b"\r\n\r\n")
        content_length = next(
            (
                int(line.split(b":", 1)[1])
                for line in headers.split(b"\r\n")
                if line.lower().startswith(b"content-length:")
            ),
            0,
        )
        message = json.loads(await reader.readexactly(content_length)) if content_length else {}
        method = message.get("method")
        methods.append(method)
        if method == "server/discover":
            status, payload = "400 Bad Request", b""
        elif method in {"initialize", "tools/list"}:
            result = (
                {
                    "protocolVersion": "2025-11-25",
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "loopback", "version": "1"},
                }
                if method == "initialize"
                else {"tools": []}
            )
            status = "200 OK"
            payload = json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": result}).encode()
        else:
            status, payload = "202 Accepted", b""
        writer.write(
            f"HTTP/1.1 {status}\r\nContent-Type: application/json\r\n"
            f"Content-Length: {len(payload)}\r\nConnection: close\r\n\r\n".encode()
            + payload
        )
        await writer.drain()
        writer.close()
        await writer.wait_closed()

    listener = await asyncio.start_server(respond, "127.0.0.1", 0)
    async with listener:
        port = listener.sockets[0].getsockname()[1]
        result = await service.validate("local", f"http://{host}:{port}/mcp", {})
    assert result["valid"] is True
    assert result["server_info"]["name"] == "loopback"
    assert "tools/list" in methods


@pytest.mark.parametrize(
    "headers",
    [
        {"X-Test": "value\r\nbad"},
        {"X-Test": "value\x00bad"},
        {"Bad Header": "value"},
        {"Host": "127.0.0.1"},
        {"Content-Length": "0"},
        {"Transfer-Encoding": "chunked"},
        {"Authorization": "a", "authorization": "b"},
    ],
)
@pytest.mark.parametrize("operation", ["add", "validate"])
async def test_invalid_headers_rejected_before_discovery(
    service, ctx, monkeypatch, headers, operation
):
    discover = AsyncMock()
    monkeypatch.setattr(service, "_discover", discover)
    with pytest.raises(InvalidArgumentError):
        if operation == "add":
            await service.add("test", "https://mcp.example/mcp", headers, ctx)
        else:
            await service.validate("test", "https://mcp.example/mcp", headers)
    discover.assert_not_awaited()


async def test_real_sdk_parse_error_does_not_echo_response(service, monkeypatch, caplog):
    monkeypatch.setattr(network_guard, "_resolve_host_addresses", lambda _: {PUBLIC_IP})
    connections = []
    requests = []
    payload = json.dumps({"marker": MARKER, "message": "harmless target"}).encode()

    async def respond(reader, writer):
        headers = await reader.readuntil(b"\r\n\r\n")
        requests.append(headers)
        writer.write(
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n"
            + f"Content-Length: {len(payload)}\r\n\r\n".encode()
            + payload
        )
        await writer.drain()
        writer.close()
        await writer.wait_closed()

    listener = await asyncio.start_server(respond, "127.0.0.1", 0)
    connect_tcp = AutoBackend.connect_tcp
    port = listener.sockets[0].getsockname()[1]

    async def connect(backend, host, **kwargs):
        # Route the synthetic public address to the harmless test listener only
        # after observing the IP actually passed to the socket backend.
        connections.append(host)
        assert host == PUBLIC_IP
        return await connect_tcp(backend, "127.0.0.1", **{**kwargs, "port": port})

    monkeypatch.setattr(AutoBackend, "connect_tcp", connect)
    async with listener:
        with pytest.raises(UnavailableError) as raised:
            await service.validate("test", f"http://mcp.example/mcp?token={MARKER}", {})
    assert connections
    assert requests
    assert all(b"Host: mcp.example\r\n" in request for request in requests)
    public_error = json.dumps({"message": str(raised.value), "details": raised.value.details})
    assert "test session failed" in public_error
    assert "MCPError" in public_error
    assert MARKER not in public_error
    assert "harmless target" not in public_error
    assert "input_value" not in public_error
    assert "mcp.example" not in public_error
    assert raised.value.__suppress_context__
    assert all(
        MARKER not in record.getMessage()
        for record in caplog.records
        if record.name == "openviking.service.mcp.service"
    )


async def test_redirect_is_not_followed_and_environment_proxy_is_ignored(service, monkeypatch):
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:18888")
    monkeypatch.setenv("ALL_PROXY", "http://127.0.0.1:18888")
    monkeypatch.setattr(network_guard, "_resolve_host_addresses", lambda _: {PUBLIC_IP})
    requests = []

    async def respond(_transport, request):
        requests.append(request)
        return httpx2.Response(307, headers={"Location": "http://127.0.0.1:18888/mcp"})

    monkeypatch.setattr(httpx2.AsyncHTTPTransport, "handle_async_request", respond)
    with pytest.raises(UnavailableError):
        await service.validate("test", "https://mcp.example/mcp", {})
    assert requests
    assert all(request.url.host == PUBLIC_IP for request in requests)


async def test_transport_rejects_changed_origin(monkeypatch):
    resolve = Mock()
    monkeypatch.setattr(network_guard, "_resolve_host_addresses", resolve)
    async with MCPTransport("https://mcp.example/mcp", allow_private_networks=False) as transport:
        with pytest.raises(PermissionDeniedError, match="origin"):
            await transport.handle_async_request(httpx2.Request("POST", "http://mcp.example/mcp"))
    resolve.assert_not_called()


async def test_connection_failure_can_try_another_validated_ip(monkeypatch):
    monkeypatch.setattr(
        network_guard, "_resolve_host_addresses", lambda _: {PUBLIC_IP, "93.184.216.35"}
    )
    send = AsyncMock(side_effect=[httpx2.ConnectError("unreachable"), httpx2.Response(200)])
    monkeypatch.setattr(httpx2.AsyncHTTPTransport, "handle_async_request", send)
    async with MCPTransport("https://mcp.example/mcp", allow_private_networks=False) as transport:
        response = await transport.handle_async_request(
            httpx2.Request("POST", "https://mcp.example/mcp")
        )
    assert response.status_code == 200
    assert [call.args[0].url.host for call in send.await_args_list] == [
        PUBLIC_IP,
        "93.184.216.35",
    ]
