# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for Feishu watch auth helpers."""

import builtins
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock

import httpx
import pytest

from openviking.resource import feishu_watch_auth
from openviking.resource.feishu_watch_auth import (
    FeishuAppCredentials,
    FeishuOAuthClient,
    FeishuRefreshedToken,
    FeishuTokenRefreshError,
    apply_feishu_refreshed_token,
    create_feishu_auth_state,
    feishu_auth_state_needs_refresh,
)
from openviking_cli.utils.config.parser_config import FeishuConfig


def test_oauth_client_uses_watch_app_credentials(monkeypatch):
    seen = {}

    def fake_load_credentials(*, config=None, app_id=None, app_secret=None):
        seen.update(app_id=config.app_id, app_secret=config.app_secret)
        return FeishuAppCredentials(
            app_id=config.app_id,
            app_secret=config.app_secret,
            domain="https://open.feishu.cn",
            request_timeout=30,
        )

    monkeypatch.setattr(feishu_watch_auth, "load_feishu_app_credentials", fake_load_credentials)

    client = FeishuOAuthClient.from_auth_state(
        {"app_id": "cli-test", "app_secret": "secret-test"},
        config=FeishuConfig(),
    )

    assert seen == {"app_id": "cli-test", "app_secret": "secret-test"}
    assert client._credentials.app_id == "cli-test"


def test_feishu_auth_state_refresh_window():
    now = datetime(2026, 6, 10, 12, 0, tzinfo=timezone.utc)
    state = create_feishu_auth_state("u-old", "r-old")

    assert feishu_auth_state_needs_refresh(state, now=now) is True

    refreshed = apply_feishu_refreshed_token(
        state,
        FeishuRefreshedToken(access_token="u-new", refresh_token="r-new", expires_in=7200),
        now=now,
    )

    assert refreshed["access_token"] == "u-new"
    assert refreshed["refresh_token"] == "r-new"
    assert feishu_auth_state_needs_refresh(refreshed, now=now) is False

    near_expiry = {
        **refreshed,
        "expires_at": (now + timedelta(minutes=4)).isoformat(),
    }
    assert feishu_auth_state_needs_refresh(near_expiry, now=now) is True


def test_account_default_watch_state_does_not_pin_app_secret():
    credentials = FeishuAppCredentials(
        app_id="account-app",
        app_secret="account-secret",
        domain="https://open.feishu.cn",
        request_timeout=30,
    )

    state = create_feishu_auth_state(
        "u-token",
        "r-token",
        credentials,
        persist_app_secret=False,
    )

    assert state["app_id"] == "account-app"
    assert "app_secret" not in state


@pytest.mark.parametrize(
    ("domain", "token_url"),
    [
        ("https://open.feishu.cn", "https://accounts.feishu.cn/oauth/v3/token"),
        ("https://open.larksuite.com", "https://accounts.larksuite.com/oauth/v3/token"),
    ],
)
def test_refresh_user_token_uses_oauth_v3_and_rotates_refresh_token(monkeypatch, domain, token_url):
    def fake_post(url, *, data, timeout):
        assert url == token_url
        assert data == {
            "grant_type": "refresh_token",
            "client_id": "cli-test",
            "client_secret": "secret-test",
            "refresh_token": "header.payload.signature",
        }
        assert timeout == 12
        return httpx.Response(
            200,
            json={
                "access_token": "u-new",
                "refresh_token": "r-new",
                "expires_in": 7200,
            },
        )

    monkeypatch.setattr(httpx, "post", fake_post)
    client = FeishuOAuthClient(
        FeishuAppCredentials(
            app_id="cli-test",
            app_secret="secret-test",
            domain=domain,
            request_timeout=12,
        )
    )
    legacy_client = MagicMock()
    legacy_client.authen.v1.refresh_access_token.create.side_effect = AssertionError(
        "legacy authen/v1 refresh endpoint must not be used"
    )
    monkeypatch.setattr(client, "_get_client", lambda: legacy_client, raising=False)

    refreshed = client._refresh_user_access_token_sync("header.payload.signature")

    assert refreshed == FeishuRefreshedToken(
        access_token="u-new",
        refresh_token="r-new",
        expires_in=7200,
    )


def test_refresh_user_token_marks_invalid_client_as_permanent(monkeypatch):
    monkeypatch.setattr(
        httpx,
        "post",
        lambda *_args, **_kwargs: httpx.Response(
            401,
            json={
                "error": "invalid_client",
                "error_description": "client authentication failed",
            },
        ),
    )
    client = FeishuOAuthClient(
        FeishuAppCredentials(
            app_id="old-app",
            app_secret="new-app-secret",
            domain="https://open.feishu.cn",
            request_timeout=12,
        )
    )

    with pytest.raises(FeishuTokenRefreshError, match="client authentication failed") as exc_info:
        client._refresh_user_access_token_sync("header.payload.signature")

    assert exc_info.value.permanent is True


@pytest.mark.parametrize("value", ["app-a", ["app-a", "app-b"]])
def test_default_application_selects_first_configured_id(value):
    from openviking.parse.accessors.feishu_auth import resolve_feishu_app_credentials

    credentials = resolve_feishu_app_credentials(
        config=FeishuConfig(app_id=value, app_secret="default-secret")
    )
    assert credentials.app_id == "app-a"
    assert credentials.app_secret == "default-secret"


def test_request_application_does_not_borrow_default_secret(monkeypatch):
    from openviking.parse.accessors import feishu_auth

    selected = []
    binding = feishu_auth.FeishuClientAssertionBinding(
        SimpleNamespace(retrieve_token=lambda _: SimpleNamespace(value="assertion")), "runtime"
    )
    monkeypatch.setattr(
        feishu_auth, "_provider_factory", lambda app_id: selected.append(app_id) or binding
    )
    config = FeishuConfig(app_id=["app-a", "app-b"], app_secret="default-secret")
    credentials = feishu_auth.resolve_feishu_app_credentials(config=config, app_id="app-b")
    assert credentials.app_id == "app-b"
    assert credentials.app_secret == ""
    assert credentials.client_assertion_binding is binding
    assert selected == ["app-b"]


def test_assertion_watch_refresh_uses_sdk(monkeypatch):
    from openviking.parse.accessors import feishu_auth
    from openviking.parse.accessors.feishu_auth import FeishuClientAssertionBinding

    binding = FeishuClientAssertionBinding(
        SimpleNamespace(retrieve_token=lambda _: SimpleNamespace(value="assertion")), "runtime"
    )
    monkeypatch.setattr(feishu_auth, "_provider_factory", lambda _: binding)
    refresh = MagicMock(
        return_value=SimpleNamespace(access_token="u-new", refresh_token="r-new", expires_in=7200)
    )
    client = FeishuOAuthClient.from_config(FeishuConfig(), app_id="cli-test")
    monkeypatch.setattr(
        client,
        "_get_client",
        lambda: SimpleNamespace(access_token=SimpleNamespace(refresh=refresh)),
    )

    assert client._refresh_user_access_token_sync("refresh-old") == FeishuRefreshedToken(
        access_token="u-new", refresh_token="r-new", expires_in=7200
    )
    refresh.assert_called_once_with(refresh_token="refresh-old")

    with pytest.raises(FeishuTokenRefreshError) as blank_exc:
        FeishuOAuthClient.from_auth_state(
            {"app_id": "req-app", "app_secret": "   "},
            config=FeishuConfig(app_id="cfg-app", app_secret="cfg-secret"),
        )
    assert blank_exc.value.permanent is True


def test_refresh_user_token_keeps_legacy_endpoint_for_ur_tokens(monkeypatch):
    response = MagicMock()
    response.success.return_value = True
    response.data.access_token = "u-new"
    response.data.refresh_token = "ur-new"
    response.data.expires_in = 7200
    legacy_client = MagicMock()
    legacy_client.authen.v1.refresh_access_token.create.return_value = response
    legacy_authen = SimpleNamespace(
        CreateRefreshAccessTokenRequest=MagicMock(),
        CreateRefreshAccessTokenRequestBody=MagicMock(),
    )
    real_import = builtins.__import__

    def fake_import(name, *args, **kwargs):
        if name == "lark_oapi.api.authen.v1":
            return legacy_authen
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", fake_import)
    monkeypatch.setattr(
        httpx,
        "post",
        MagicMock(side_effect=AssertionError("legacy tokens must not use OAuth v3")),
    )
    client = FeishuOAuthClient(
        FeishuAppCredentials(
            app_id="cli-test",
            app_secret="secret-test",
            domain="https://open.feishu.cn",
            request_timeout=12,
        )
    )
    monkeypatch.setattr(client, "_get_client", lambda: legacy_client, raising=False)

    refreshed = client._refresh_user_access_token_sync("ur-old")

    legacy_client.authen.v1.refresh_access_token.create.assert_called_once()
    assert refreshed == FeishuRefreshedToken(
        access_token="u-new",
        refresh_token="ur-new",
        expires_in=7200,
    )


def test_get_tenant_access_token_uses_configured_app(monkeypatch):
    from lark_oapi.core.token import TokenManager

    monkeypatch.setattr(TokenManager, "cache", TokenManager.cache)
    seen = {}

    def fake_get_token(config):
        seen["config"] = config
        seen["cache"] = TokenManager.cache
        return " t-test "

    monkeypatch.setattr(
        "lark_oapi.core.token.TokenManager.get_self_tenant_token",
        fake_get_token,
    )
    client = FeishuOAuthClient(
        FeishuAppCredentials(
            app_id="cli-test",
            app_secret="secret-test",
            domain="https://open.feishu.cn",
            request_timeout=12,
        )
    )

    assert client._get_tenant_access_token_sync() == "t-test"
    assert seen["config"].app_id == "cli-test"
    assert seen["config"].app_secret == "secret-test"
    assert seen["config"].domain == "https://open.feishu.cn"
    assert seen["config"].timeout == 12
    assert seen["cache"] is client._tenant_token_cache
