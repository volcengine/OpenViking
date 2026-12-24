# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for account-isolated Feishu tenant-token caching."""

import json

from openviking.parse.accessors.feishu_token import resolve_feishu_tenant_token_cache


class RecordingCache:
    def __init__(self):
        self.values = {}
        self.keys = []

    def get(self, key):
        self.keys.append(key)
        return self.values.get(key)

    def set(self, key, value, expire):
        self.keys.append(key)
        self.values[key] = value


def test_sdk_tenant_token_cache_isolated_by_full_credentials(monkeypatch):
    from lark_oapi.core.http import Transport
    from lark_oapi.core.model import Config, RawResponse
    from lark_oapi.core.token import TokenManager

    calls = []

    def fake_execute(config, request):
        calls.append((config.app_id, config.app_secret, request.uri))
        response = RawResponse()
        response.status_code = 200
        response.content = json.dumps(
            {
                "code": 0,
                "tenant_access_token": f"token-for-{config.app_secret}",
                "expire": 7200,
            }
        ).encode()
        return response

    monkeypatch.setattr(Transport, "execute", fake_execute)
    cache = RecordingCache()
    scoped_cache = resolve_feishu_tenant_token_cache(cache)
    monkeypatch.setattr(TokenManager, "cache", TokenManager.cache)

    account_a = Config()
    account_a.app_id = "shared-app"
    account_a.app_secret = "secret-a"
    account_a.domain = "https://open.feishu.cn"
    account_b = Config()
    account_b.app_id = "shared-app"
    account_b.app_secret = "secret-b"
    account_b.domain = "https://open.feishu.cn"

    with scoped_cache.sdk_scope(
        app_id=account_a.app_id,
        app_secret=account_a.app_secret,
        domain=account_a.domain,
    ):
        assert TokenManager.cache is scoped_cache
        assert TokenManager.get_self_tenant_token(account_a) == "token-for-secret-a"
    with scoped_cache.sdk_scope(
        app_id=account_b.app_id,
        app_secret=account_b.app_secret,
        domain=account_b.domain,
    ):
        assert TokenManager.cache is scoped_cache
        assert TokenManager.get_self_tenant_token(account_b) == "token-for-secret-b"
    with scoped_cache.sdk_scope(
        app_id=account_a.app_id,
        app_secret=account_a.app_secret,
        domain=account_a.domain,
    ):
        assert TokenManager.get_self_tenant_token(account_a) == "token-for-secret-a"
    assert TokenManager.cache is scoped_cache
    assert calls == [
        ("shared-app", "secret-a", "/open-apis/auth/v3/tenant_access_token/internal"),
        ("shared-app", "secret-b", "/open-apis/auth/v3/tenant_access_token/internal"),
    ]
    assert len(cache.values) == 2
    assert all("secret-" not in key for key in cache.keys)

    from types import SimpleNamespace

    import pytest
    from lark_oapi.api.docx.v1 import ListDocumentBlockRequest

    from openviking.parse.accessors import feishu_auth
    from openviking.parse.accessors.feishu_accessor import FeishuAccessor
    from openviking_cli.exceptions import OpenVikingError
    from openviking_cli.utils.config.parser_config import FeishuConfig

    fail, tokens = False, []
    monkeypatch.setattr(
        feishu_auth,
        "_provider_factory",
        lambda _: feishu_auth.FeishuClientAssertionBinding(
            SimpleNamespace(retrieve_token=lambda _: SimpleNamespace(value="a", target_info=None)),
            "rt",
        ),
    )
    rec = RecordingCache()
    accessor = FeishuAccessor(tenant_token_cache=rec)._new_operation(
        "https://example.feishu.cn/docx/doc",
        config=FeishuConfig(app_id="app-1", app_secret="sec"),
        auth_options={"feishu_app_id": "app-1"},
    )
    client = accessor._get_client()
    assert getattr(client._config, "client_assertion_provider", None) is None

    def exec_req(_cfg, req, option=None):
        raw = RawResponse()
        raw.status_code, raw.headers = 200, {}
        if "/oauth/" in req.uri or "/auth/" in req.uri:
            if fail:
                raise RuntimeError("secret-material")
            body = {"code": 0, "access_token": "tok", "expires_in": 7200, "tenant_access_token": "tok", "expire": 7200}
        else:
            tokens.append(option.tenant_access_token)
            body = {"code": 0, "data": {"items": []}}
        raw.content = json.dumps(body).encode()
        return raw

    monkeypatch.setattr(Transport, "execute", exec_req)
    req = ListDocumentBlockRequest.builder().document_id("doc").build()
    assert accessor._call_api(client.docx.v1.document_block.list, req).success() and tokens == ["tok"]
    fail = True
    rec.values.clear()
    with pytest.raises(OpenVikingError) as err:
        accessor._call_api(client.docx.v1.document_block.list, req)
    assert err.value.code == "UNAUTHENTICATED" and "secret-material" not in str(err.value)
