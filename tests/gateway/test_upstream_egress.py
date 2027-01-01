"""Public egress checks the HTTPS URL and the addresses returned by the resolver."""

import base64
import json
import socket
import ssl
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import aiohttp
import pytest
import pytest_asyncio
from aiohttp import ClientSession, web
from aiohttp.test_utils import RawTestServer
from conftest import MANAGER, serve_gateway
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from pydantic import ValidationError
from test_host_routing import headers
from test_host_routing import upstream as delivered_upstream
from yarl import URL

from openviking_gateway import proxy
from openviking_gateway.config import GatewayConfig
from openviking_gateway.host_metrics import HEADER
from openviking_gateway.models import routable

CHAT = {"model": "model", "messages": [{"role": "user", "content": "Hello there"}]}
ADMIN = {"X-API-Key": "admin-key", **MANAGER}


@pytest.mark.parametrize("mode", ["any", "public"])
async def test_host_provider_sessions_do_not_retain_response_cookies(mode):
    config = GatewayConfig(
        host_routing=True, trusted_host_headers=True, management_api=False, upstream_egress=mode
    )
    provider = URL("https://provider.example/")
    async with ClientSession() as backend, proxy.upstream_session(config, backend) as session:
        session.cookie_jar.update_cookies({"affinity": "first-request"}, response_url=provider)
        assert not session.cookie_jar.filter_cookies(provider)


@pytest_asyncio.fixture
async def public(running_gateway, monkeypatch):
    """The fixture gateway switched to "public", with DNS answers the test sets."""
    app, client, _, issued, captured, _ = running_gateway
    answers, lookups, openviking = {}, [], []

    async def record(request):
        openviking.append(request.path)

    class FakeResolver:
        async def resolve(self, host, port=0, family=socket.AF_INET):
            lookups.append(host)
            return [
                {"hostname": host, "host": address, "port": port}
                | {"family": socket.AF_INET, "proto": 0, "flags": 0}
                for address in answers[host]
            ]

        async def close(self):
            pass

    monkeypatch.setattr(proxy, "DefaultResolver", FakeResolver)
    app.state.test_backend["handler"] = record
    app.state.config.upstream_egress = "public"
    async with proxy.upstream_session(app.state.config, app.state.http) as http:
        app.state.upstream_http = http
        # The fixture's chat upstream, renamed: the fake backend behind a host name.
        chat = await app.state.management.get("tenant", "upstreams", "chat")
        port = chat["base_url"].split(":")[2].split("/")[0]
        chat["base_url"] = f"https://model.test:{port}/v1"
        await app.state.management.save("tenant", "upstreams", "chat", chat)
        yield SimpleNamespace(
            app=app,
            client=client,
            captured=captured,
            answers=answers,
            lookups=lookups,
            headers={"Authorization": "Bearer " + issued["key"]},
            openviking=openviking,
        )


def upstream(base_url):
    return {"name": "new", "protocol": "chat", "base_url": base_url, "api_key": "k"}


@pytest.fixture
def tls_contexts(tmp_path):
    """Trust a certificate for model.test only in this test's client context."""
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "model.test")])
    now = datetime.now(timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(days=1))
        .not_valid_after(now + timedelta(days=1))
        .add_extension(x509.SubjectAlternativeName([x509.DNSName("model.test")]), critical=False)
        .sign(key, hashes.SHA256())
    )
    certfile = tmp_path / "cert.pem"
    certfile.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    keyfile = tmp_path / "key.pem"
    keyfile.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.load_cert_chain(certfile, keyfile)
    return server, ssl.create_default_context(cafile=certfile)


@pytest.mark.parametrize("gateway_config", [{"upstream_egress_exempt_hosts": ["MODEL.TEST."]}])
async def test_private_https_is_reachable_only_by_an_exempt_name(public, tls_contexts):
    async def reply(request):
        return web.Response(text="ok")

    server_tls, client_tls = tls_contexts
    server = RawTestServer(reply)
    await server.start_server(ssl=server_tls)
    try:
        http = public.app.state.upstream_http
        public.answers["model.test"] = ["127.0.0.1"]
        url = f"https://model.test:{server.port}/"
        async with http.get(url, ssl=client_tls) as response:
            assert response.status == 200 and await response.text() == "ok"
        # The normal trust store rejects the test certificate, including for a listed host.
        with pytest.raises(aiohttp.ClientConnectorCertificateError):
            await http.get(url)
        with pytest.raises(proxy.UpstreamBlocked):
            await http.get(url.replace("https:", "http:"))
        for host in ["child.model.test", "model.test.example", "other.test"]:
            public.answers[host] = ["127.0.0.1"]
            with pytest.raises(proxy.UpstreamBlocked):
                await http.get(f"https://{host}:{server.port}/", ssl=client_tls)
    finally:
        await server.close()


@pytest.mark.parametrize(
    "host",
    [
        "",
        "*.test",
        ".test",
        "model..test",
        "-model.test",
        "a" * 64 + ".test",
        "mödél.test",
        "https://model.test",
        "model.test:443",
        "model.test/path",
        "127.0.0.1",
        "127.1",
        "0x7f000001",
        "::1",
    ],
)
def test_exempt_hosts_require_exact_dns_names(host):
    with pytest.raises(ValidationError, match="upstream_egress_exempt_hosts"):
        GatewayConfig(upstream_egress_exempt_hosts=[host])


def test_exempt_hosts_environment_takes_a_json_list(monkeypatch):
    monkeypatch.setenv("OPENVIKING_GATEWAY_UPSTREAM_EGRESS_EXEMPT_HOSTS", '["Ark.Example."]')
    cfg = GatewayConfig(upstream_egress_exempt_hosts=["file.example"])
    assert cfg.upstream_egress_exempt_hosts == ["ark.example"]


@pytest.mark.parametrize(
    "base_url",
    [
        "http://models.example.com/v1",
        "https://10.0.0.8/v1",
        "https://127.0.0.1:8443/v1",
        "https://169.254.169.254/v1",
        "https://100.100.100.200/v1",
        "https://0.0.0.0/v1",
        "https://224.0.0.1/v1",
        "https://[::1]/v1",
        "https://[fe80::1]/v1",
        "https://[::ffff:192.168.1.2]/v1",
        # Forms the HTTP client connects to without a lookup.
        "https://127.1/v1",
        "https://2130706433/v1",
        # IPv6 addresses carrying a private IPv4 one: NAT64, 6to4, Teredo.
        "https://[64:ff9b::a9fe:a9fe]/v1",
        "https://[2002:a00:1::1]/v1",
        "https://[2001:0:4136:e378:8000:63bf:f5ff:fff7]/v1",
    ],
)
async def test_public_refuses_plain_http_and_private_literals_when_saving(public, base_url):
    response = await public.client.put(
        "/admin/upstreams/new", headers=ADMIN, json=upstream(base_url)
    )
    assert response.status_code == 422, response.text
    assert response.json()["reason"] == "upstream_address_blocked"
    assert not public.lookups and not public.captured
    assert await public.app.state.management.get("tenant", "upstreams", "new") is None


async def test_public_checks_models_url_when_saving(public):
    payload = upstream("https://models.example.com/v1")
    payload["models_url"] = "https://169.254.169.254/models"
    response = await public.client.put("/admin/upstreams/new", headers=ADMIN, json=payload)
    assert response.status_code == 422, response.text
    assert response.json()["reason"] == "upstream_address_blocked"
    assert "models_url" in response.json()["detail"]
    assert await public.app.state.management.get("tenant", "upstreams", "new") is None


async def test_public_saves_https_host_names_and_global_literals(public):
    for base_url in ["https://models.example.com/v1", "https://8.8.8.8/v1"]:
        response = await public.client.put(
            "/admin/upstreams/new", headers=ADMIN, json=upstream(base_url)
        )
        assert response.status_code == 200, response.text
    # Saving looks nothing up: a host name is checked when the gateway connects.
    assert not public.lookups


@pytest.mark.parametrize("answer", [["127.0.0.1"], ["8.8.8.8", "10.1.2.3"]])
async def test_host_resolving_to_a_private_address_is_refused_before_connecting(public, answer):
    public.answers["model.test"] = answer
    response = await public.client.post("/v1/chat/completions", headers=public.headers, json=CHAT)
    assert response.status_code == 403, response.text
    assert response.json()["reason"] == "upstream_address_blocked"
    assert response.headers["x-openviking-error-reason"] == "upstream_address_blocked"
    assert public.lookups == ["model.test"] and not public.captured
    # OpenViking at a loopback address answered the same request: the policy is not for it.
    assert "/api/v1/search/search" in public.openviking
    for path in ("/admin/upstreams/chat/test", "/admin/upstreams/chat/models"):
        response = await public.client.post(path, headers=ADMIN, json={})
        assert response.status_code == 200, response.text
        assert response.json()["reason"] == "upstream_address_blocked"
    assert not public.captured


async def test_private_literal_stored_before_the_switch_is_refused_at_request_time(public):
    # The fixture saved the anthropic upstream at the fake backend's 127.0.0.1 address.
    body = {"model": "model", "max_tokens": 16, "messages": [{"role": "user", "content": "Hi"}]}
    response = await public.client.post("/v1/messages", headers=public.headers, json=body)
    assert response.status_code == 403, response.text
    assert response.headers["x-openviking-error-reason"] == "upstream_address_blocked"
    assert not public.lookups and not public.captured


async def test_http_upstream_stored_before_the_switch_is_refused_at_request_time(public):
    chat = await public.app.state.management.get("tenant", "upstreams", "chat")
    chat["base_url"] = chat["base_url"].replace("https:", "http:")
    await public.app.state.management.save("tenant", "upstreams", "chat", chat)
    public.answers["model.test"] = ["8.8.8.8"]
    response = await public.client.post("/v1/chat/completions", headers=public.headers, json=CHAT)
    assert response.status_code == 403, response.text
    assert response.headers["x-openviking-error-reason"] == "upstream_address_blocked"
    assert not public.lookups and not public.captured


async def test_host_resolving_to_global_addresses_goes_through(public, monkeypatch):
    public.answers["model.test"] = ["127.0.0.1"]
    # The fake backend listens on loopback over http; count it as public for this test.
    monkeypatch.setattr(proxy, "routable", lambda host: host == "127.0.0.1" or routable(host))
    monkeypatch.setattr(proxy, "egress_problem", lambda url: None)
    chat = await public.app.state.management.get("tenant", "upstreams", "chat")
    chat["base_url"] = chat["base_url"].replace("https:", "http:")
    await public.app.state.management.save("tenant", "upstreams", "chat", chat)
    response = await public.client.post("/v1/chat/completions", headers=public.headers, json=CHAT)
    assert response.status_code == 200, response.text
    assert public.lookups == ["model.test"]
    assert [path for path, *_ in public.captured] == ["/v1/chat/completions"]


async def test_any_is_the_default_and_shares_the_openviking_session(running_gateway):
    app = running_gateway[0]
    # The fixture saved http://127.0.0.1 upstreams and its requests use them.
    assert app.state.config.upstream_egress == "any"
    assert app.state.upstream_http is app.state.http


def test_public_validates_default_upstreams_at_startup():
    upstream = {"name": "d", "protocol": "chat", "api_key": "k"}
    public_url = "https://models.example.com/v1"
    for changes in [
        {"base_url": "http://models.example.com/v1"},
        {"base_url": "https://192.168.0.10/v1"},
        {"base_url": public_url, "models_url": "https://192.168.0.10/models"},
    ]:
        settings = {
            "default_upstreams": {"d": {**upstream, **changes}},
            "upstream_egress_exempt_hosts": ["models.example.com"],
        }
        GatewayConfig.model_validate(settings)
        with pytest.raises(ValidationError, match="default_upstreams.d"):
            GatewayConfig.model_validate({**settings, "upstream_egress": "public"})
    GatewayConfig.model_validate(
        {
            "upstream_egress": "public",
            "default_upstreams": {"d": {**upstream, "base_url": public_url}},
        }
    )


async def test_public_gives_upstreams_their_own_session(tmp_path, gateway_backend):
    settings = {"upstream_egress": "public", "management_api": False}
    async with serve_gateway(tmp_path, gateway_backend, settings) as (app, *_rest):
        assert app.state.upstream_http is not app.state.http
        assert isinstance(app.state.upstream_http.connector._resolver, proxy.PublicResolver)


@pytest.mark.parametrize(
    "gateway_config",
    [
        {
            "upstream_egress": "public",
            "upstream_egress_exempt_hosts": ["model.test"],
            "default_upstreams": {},
        }
    ],
)
async def test_delivered_upstreams_follow_public_egress_and_can_fail_over(
    host_gateway, tls_contexts, monkeypatch
):
    _, client, *_ = host_gateway
    received = []

    async def reply(request):
        received.append((request.path, request.headers["Authorization"]))
        return web.json_response({"choices": []})

    async def resolve(_self, host, port=0, family=socket.AF_INET):
        return [
            {
                "hostname": host,
                "host": "127.0.0.1",
                "port": port,
                "family": socket.AF_INET,
                "proto": 0,
                "flags": 0,
            }
        ]

    monkeypatch.setattr(proxy.DefaultResolver, "resolve", resolve)
    server_tls, client_tls = tls_contexts
    open_upstream = proxy.open_upstream

    async def trust_test_ca(*args, **kwargs):
        return await open_upstream(*args, ssl=client_tls, **kwargs)

    monkeypatch.setattr(proxy, "open_upstream", trust_test_ca)
    server = RawTestServer(reply)
    await server.start_server(ssl=server_tls)
    try:
        allowed = delivered_upstream("allowed", f"https://model.test:{server.port}/v1")
        for url in (
            f"http://model.test:{server.port}/v1",
            f"https://127.0.0.1:{server.port}/v1",
            f"https://private.test:{server.port}/v1",
        ):
            blocked = delivered_upstream("blocked", url, priority=1, failover=True)
            response = await client.post(
                "/v1/chat/completions", json=CHAT, headers=headers([blocked], **{HEADER: "1"})
            )
            assert (
                response.status_code == 403
                and response.json()["reason"] == "upstream_address_blocked"
            )
            facts = json.loads(base64.urlsafe_b64decode(response.headers[HEADER]))
            assert facts["forwarded"] is False and "main_send_us" not in facts
        assert not received
        response = await client.post(
            "/v1/chat/completions", json=CHAT, headers=headers([blocked, allowed], **{HEADER: "1"})
        )
        assert response.status_code == 200, response.text
        assert response.headers["x-openviking-upstream-id"] == "allowed"
        facts = json.loads(base64.urlsafe_b64decode(response.headers[HEADER]))
        assert facts["forwarded"] is True and facts["main_send_us"] > 0
        assert received == [("/v1/chat/completions", "Bearer key-allowed")]
    finally:
        await server.close()
