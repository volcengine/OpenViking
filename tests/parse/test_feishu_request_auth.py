"""Request-scoped Feishu application credentials and SDK token caching."""

import json
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from threading import Barrier
from types import SimpleNamespace

import pytest

from openviking.parse.accessors import feishu_auth
from openviking.parse.accessors.feishu_session import FeishuAccessContext, FeishuApiSession
from openviking.resource.feishu_watch_auth import FeishuOAuthClient, load_feishu_app_credentials
from openviking_cli.utils.config.parser_config import FeishuConfig


@pytest.fixture(autouse=True)
def reset_factory():
    feishu_auth.set_feishu_client_assertion_provider_factory(None)
    yield
    feishu_auth.set_feishu_client_assertion_provider_factory(None)


def binding(identity="cn:ByteDance:service.test"):
    provider = SimpleNamespace(
        retrieve_token=lambda aud: SimpleNamespace(value="assertion", target_info=None)
    )
    return feishu_auth.FeishuClientAssertionBinding(provider, identity)


def test_app_id_only_uses_injected_provider_without_default_secret():
    selected = binding()
    feishu_auth.set_feishu_client_assertion_provider_factory(lambda app_id: selected)
    config = FeishuConfig(app_id="default-app", app_secret="default-secret")
    credentials = load_feishu_app_credentials(config=config, app_id="request-app")
    assert credentials.app_id == "request-app"
    assert credentials.app_secret == ""
    assert credentials.client_assertion_binding is selected
    assert config.app_id == "default-app"
    assert config.app_secret == "default-secret"


def test_core_app_id_only_requires_a_provider():
    with pytest.raises(ValueError, match="Client Assertion provider"):
        load_feishu_app_credentials(config=FeishuConfig(), app_id="request-app")


def test_secret_credentials_do_not_invoke_provider():
    def unexpected(app_id):
        raise AssertionError("explicit Secret must not invoke the provider")

    feishu_auth.set_feishu_client_assertion_provider_factory(unexpected)
    credentials = load_feishu_app_credentials(
        config=FeishuConfig(), app_id="request-app", app_secret="request-secret"
    )
    assert credentials.app_secret == "request-secret"
    assert credentials.client_assertion_binding is None
    assert "request-secret" not in repr(credentials)


def test_default_app_id_only_can_use_provider(monkeypatch):
    monkeypatch.delenv("FEISHU_APP_SECRET", raising=False)
    feishu_auth.set_feishu_client_assertion_provider_factory(lambda app_id: binding())
    credentials = load_feishu_app_credentials(config=FeishuConfig(app_id="default-app"))
    assert credentials.client_assertion_binding is not None


def test_request_app_id_does_not_use_environment_secret(monkeypatch):
    monkeypatch.setenv("FEISHU_APP_SECRET", "unrelated-secret")
    feishu_auth.set_feishu_client_assertion_provider_factory(lambda app_id: binding())
    credentials = load_feishu_app_credentials(config=FeishuConfig(), app_id="request-app")
    assert credentials.app_secret == ""


def test_secret_without_request_app_id_is_rejected():
    with pytest.raises(ValueError, match="app_id"):
        load_feishu_app_credentials(
            config=FeishuConfig(app_id="default-app"), app_secret="request-secret"
        )


def test_explicit_token_session_does_not_require_provider():
    session = FeishuApiSession(
        FeishuAccessContext.from_request("https://example.feishu.cn/docx/test"),
        tenant_access_token="tenant-token",
    )
    assert session.client(use_user_token=False)._config.enable_set_token


def test_sdk_assertion_token_cache_isolated_single_flight_and_expires(monkeypatch):
    from lark_oapi.core.http import Transport
    from lark_oapi.core.model import RawResponse

    from openviking.parse.accessors.feishu_token import (
        FeishuTenantTokenCache,
        InMemoryFeishuTokenCache,
    )

    calls = []

    def execute(config, request, option=None):
        calls.append((config.app_id, request.body, request.uri))
        assert request.body["client_assertion"] == "assertion"
        assert "client_secret" not in request.body
        response = RawResponse()
        response.status_code = 200
        response.content = json.dumps(
            {"access_token": f"token-{len(calls)}", "expires_in": 7200}
        ).encode()
        return response

    monkeypatch.setattr(Transport, "execute", execute)
    selected = binding()
    feishu_auth.set_feishu_client_assertion_provider_factory(lambda app_id: selected)
    cache = FeishuTenantTokenCache(InMemoryFeishuTokenCache())
    config = FeishuConfig(
        app_id="request-app",
        domain="https://fsopen.bytedance.net",
        oauth_base_url="https://fsopen.bytedance.net",
    )
    barrier = Barrier(4)

    def fetch(_):
        client = FeishuOAuthClient.from_config(config, tenant_token_cache=cache)
        barrier.wait()
        return client._get_tenant_access_token_sync()

    with ThreadPoolExecutor(max_workers=4) as executor:
        assert list(executor.map(fetch, range(4))) == ["token-1"] * 4
    assert len(calls) == 1
    selected = binding("different-runtime")
    assert (
        FeishuOAuthClient.from_config(
            config, tenant_token_cache=cache
        )._get_tenant_access_token_sync()
        == "token-2"
    )
    assert (
        FeishuOAuthClient.from_config(
            replace(config, app_id="another-app"), tenant_token_cache=cache
        )._get_tenant_access_token_sync()
        == "token-3"
    )
    monkeypatch.setattr("openviking.parse.accessors.feishu_token.time.time", lambda: 10**12)
    assert (
        FeishuOAuthClient.from_config(
            config, tenant_token_cache=cache
        )._get_tenant_access_token_sync()
        == "token-4"
    )


def test_user_and_tenant_tokens_are_rejected_together():
    from openviking.parse.accessors.feishu_session import normalize_lark_file

    with pytest.raises(ValueError, match="exactly one"):
        normalize_lark_file(
            {
                "feishu_access_token": "user-token",
                "lark_file": {"tenant_access_token": "tenant-token"},
            }
        )


@pytest.mark.asyncio
async def test_understanding_resolves_request_app_with_injected_provider(monkeypatch):
    from unittest.mock import AsyncMock

    from openviking.parse.understanding_api import UnderstandingAPI

    feishu_auth.set_feishu_client_assertion_provider_factory(lambda app_id: binding())
    api = UnderstandingAPI.__new__(UnderstandingAPI)
    token = AsyncMock(return_value="tenant-token")
    monkeypatch.setattr(FeishuOAuthClient, "get_tenant_access_token", token)
    assert await api._resolve_lark_file(
        {"feishu_config": FeishuConfig(), "feishu_app_id": "request-app"}
    ) == {"tenant_access_token": "tenant-token"}
    token.assert_awaited_once()


def test_native_accessor_uses_explicit_tenant_token(monkeypatch):
    from openviking.parse.accessors.feishu_accessor import FeishuAccessor

    accessor = FeishuAccessor()
    worker = accessor._new_operation(
        "https://example.feishu.cn/docx/test", tenant_access_token="tenant-token"
    )
    client = worker._get_client(use_user_token=False)
    request = object()
    seen = []
    worker._call_api(lambda req, option: seen.append((req, option.tenant_access_token)), request)
    assert seen == [(request, "tenant-token")]
    assert client._config.enable_set_token


def test_user_token_refresh_uses_assertion_sdk(monkeypatch):
    from unittest.mock import Mock

    from openviking.resource.feishu_watch_auth import FeishuRefreshedToken

    feishu_auth.set_feishu_client_assertion_provider_factory(lambda app_id: binding())
    client = FeishuOAuthClient.from_config(FeishuConfig(), app_id="app")
    refresh = Mock(
        return_value=SimpleNamespace(
            access_token="user-new", refresh_token="refresh-new", expires_in=7200
        )
    )
    monkeypatch.setattr(
        client,
        "_get_client",
        lambda: SimpleNamespace(access_token=SimpleNamespace(refresh=refresh)),
    )
    assert client._refresh_user_access_token_sync("refresh-old") == FeishuRefreshedToken(
        "user-new", "refresh-new", 7200
    )
    refresh.assert_called_once_with(refresh_token="refresh-old")


def test_assertion_refresh_revoked_user_token_is_permanent(monkeypatch):
    from unittest.mock import Mock

    from lark_oapi.core.exception import AccessTokenException

    from openviking.resource.feishu_watch_auth import FeishuTokenRefreshError

    feishu_auth.set_feishu_client_assertion_provider_factory(lambda _: binding())
    client = FeishuOAuthClient.from_config(FeishuConfig(), app_id="app")
    refresh = Mock(
        side_effect=AccessTokenException(400, 20000, "invalid_grant", "refresh token revoked")
    )
    monkeypatch.setattr(
        client,
        "_get_client",
        lambda: SimpleNamespace(access_token=SimpleNamespace(refresh=refresh)),
    )
    with pytest.raises(FeishuTokenRefreshError) as exc:
        client._refresh_user_access_token_sync("old")
    assert exc.value.permanent


def test_accessor_explicit_token_does_not_initialize_application_provider():
    from openviking.parse.accessors.feishu_accessor import FeishuAccessor

    def unexpected(_):
        raise AssertionError("explicit tokens must bypass application authentication")

    feishu_auth.set_feishu_client_assertion_provider_factory(unexpected)
    worker = FeishuAccessor()._new_operation(
        "https://example.feishu.cn/docx/test",
        tenant_access_token="tenant",
        auth_options={"feishu_app_id": "app"},
    )
    assert worker._get_client(use_user_token=False)._config.enable_set_token


def test_sdk_token_failure_does_not_expose_assertion(monkeypatch):
    from lark_oapi.core.token import TokenManager

    from openviking.parse.accessors.feishu_token import resolve_feishu_tenant_token_cache

    feishu_auth.set_feishu_client_assertion_provider_factory(lambda _: binding())
    credentials = load_feishu_app_credentials(config=FeishuConfig(), app_id="app")

    def fail(_):
        raise RuntimeError("upstream echoed private-assertion")

    monkeypatch.setattr(TokenManager, "get_self_tenant_token", fail)
    with pytest.raises(ValueError, match="Failed to obtain Feishu tenant token") as error:
        feishu_auth.get_feishu_tenant_token(credentials, resolve_feishu_tenant_token_cache(None))
    assert "private-assertion" not in str(error.value)


@pytest.mark.parametrize(
    "domain,expected",
    [
        ("https://open.feishu.cn", "https://accounts.feishu.cn"),
        ("https://open.larksuite.com", "https://accounts.larksuite.com"),
    ],
)
def test_public_application_provider_keeps_sdk_oauth_endpoint(monkeypatch, domain, expected):
    from lark_oapi.core.token.manager import resolve_oauth_base_url

    feishu_auth.set_feishu_client_assertion_provider_factory(lambda _: binding())
    credentials = load_feishu_app_credentials(config=FeishuConfig(app_id="app", domain=domain))
    assert resolve_oauth_base_url(feishu_auth.feishu_sdk_config(credentials)) == expected
    session = FeishuApiSession(FeishuAccessContext(FeishuConfig(domain=domain), credentials))
    assert resolve_oauth_base_url(session.client(use_user_token=False)._config) == expected
    from unittest.mock import Mock

    from lark_oapi.core.http import Transport
    from lark_oapi.core.model import RawResponse
    from lark_oapi.core.token import TokenManager

    from openviking.parse.accessors.feishu_token import FeishuTenantTokenCache

    retrieve = Mock(return_value=SimpleNamespace(value="assertion", target_info=None))
    selected = feishu_auth.FeishuClientAssertionBinding(
        SimpleNamespace(retrieve_token=retrieve), "public-test"
    )
    feishu_auth.set_feishu_client_assertion_provider_factory(lambda _: selected)
    credentials = load_feishu_app_credentials(config=FeishuConfig(app_id="app", domain=domain))
    urls = []

    def execute(config, request, option=None):
        urls.append(request.uri)
        response = RawResponse()
        response.status_code = 200
        response.content = json.dumps({"access_token": "tenant-token", "expires_in": 7200}).encode()
        return response

    monkeypatch.setattr(Transport, "execute", execute)
    monkeypatch.setattr(TokenManager, "cache", TokenManager.cache)
    assert (
        feishu_auth.get_feishu_tenant_token(credentials, FeishuTenantTokenCache()) == "tenant-token"
    )
    assert urls == [expected + "/oauth/v3/token"]
    retrieve.assert_called_once_with(expected.removeprefix("https://"))
