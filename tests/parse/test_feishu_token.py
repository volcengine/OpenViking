# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for account-isolated Feishu tenant-token caching."""

import asyncio
import json
import threading
import time
from types import SimpleNamespace

import pytest
from lark_oapi.api.docx.v1 import ListDocumentBlockRequest
from lark_oapi.api.drive.v1 import CreateExportTaskRequest, ExportTask
from lark_oapi.core.http import Transport
from lark_oapi.core.model import Config, RawResponse
from lark_oapi.core.token import TokenManager

from openviking.parse.accessors import feishu_auth
from openviking.parse.accessors import feishu_retry as module
from openviking.parse.accessors.feishu_accessor import FeishuAccessor
from openviking.parse.accessors.feishu_token import resolve_feishu_tenant_token_cache
from openviking.utils.adaptive_rate_limit import AdaptiveRateLimiter
from openviking_cli.exceptions import OpenVikingError, ResourceExhaustedError
from openviking_cli.utils.config.parser_config import FeishuConfig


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


@pytest.mark.parametrize(
    "path,interruption",
    [
        ("get", None),
        ("post", "cancelled"),
        ("get", "limited"),
        ("get", "provider_error"),
        ("get", "dispatch_limited"),
    ],
)
async def test_client_assertion_keeps_prepared_token_at_admission(monkeypatch, path, interruption):
    monkeypatch.setattr(module, "FEISHU_RETRY_SECONDS", 0.05)
    monkeypatch.setattr(module, "_registry", {})

    def retrieve(_):
        if interruption == "provider_error":
            raise RuntimeError("audit-credential-material")
        return SimpleNamespace(value="assertion", target_info=None)

    provider = SimpleNamespace(retrieve_token=retrieve)
    monkeypatch.setattr(
        feishu_auth,
        "_provider_factory",
        lambda _: feishu_auth.FeishuClientAssertionBinding(provider, "test-runtime"),
    )
    cache = RecordingCache()
    accessor = FeishuAccessor(tenant_token_cache=cache)._new_operation(
        "https://example.feishu.cn/docx/doc",
        config=FeishuConfig(
            app_id="test-app",
            app_secret="test-secret",
            max_qps={"drive.v1.export_task.create": 4},
        ),
        auth_options={"feishu_app_id": "test-app"},
    )
    client = accessor._get_client()
    req = ListDocumentBlockRequest.builder().document_id("doc").build()
    method = client.docx.v1.document_block.list
    if path == "post":
        req = (
            CreateExportTaskRequest.builder()
            .request_body(
                ExportTask.builder().file_extension("pptx").token("slides").type("slides").build()
            )
            .build()
        )
        method = client.drive.v1.export_task.create
    auth_calls, business_tokens = [], []
    entered, release = asyncio.Event(), threading.Event()
    loop = asyncio.get_running_loop()

    def execute(_config, request, option=None):
        raw = RawResponse()
        raw.status_code, raw.headers = 200, {}
        if "/oauth/" in request.uri:
            auth_calls.append(1)
            if interruption == "cancelled":
                loop.call_soon_threadsafe(entered.set)
                assert release.wait(2)
            elif interruption == "limited":
                limiter.feedback(ticket, limited=True, retry_after=120)
            payload = {"access_token": "prepared-token", "expires_in": 7200}
        else:
            business_tokens.append(option.tenant_access_token)
            payload = {"code": 0, "data": {"items": [], "ticket": "created"}}
        raw.content = json.dumps(payload).encode()
        return raw

    original = AdaptiveRateLimiter.acquire

    def acquire(limiter, *args, **kwargs):
        ticket = original(limiter, *args, **kwargs)
        # Expire the test cache after admission.
        cache.values.clear()
        if interruption == "dispatch_limited":
            limiter.feedback(ticket, limited=True, retry_after=120)
        return ticket

    monkeypatch.setattr(Transport, "execute", execute)
    monkeypatch.setattr(AdaptiveRateLimiter, "acquire", acquire)
    with module.feishu_execution_scope():
        with module._borrow(
            req, "https://open.feishu.cn", "test-app", accessor._get_config().max_qps
        ) as limiter:
            if interruption in ("cancelled", "limited"):
                ticket = original(limiter, time.monotonic() + 1)

            task = asyncio.create_task(module.run_feishu_sync(accessor._call_api, method, req))
            if interruption == "cancelled":
                try:
                    await asyncio.wait_for(entered.wait(), 1)
                    task.cancel()
                    await asyncio.sleep(0)
                finally:
                    release.set()
                with pytest.raises(asyncio.CancelledError):
                    await asyncio.wait_for(task, 1)
            elif interruption in ("limited", "dispatch_limited"):
                with pytest.raises(ResourceExhaustedError):
                    await task
            elif interruption == "provider_error":
                with pytest.raises(OpenVikingError) as error:
                    await task
                assert error.value.code == "UNAUTHENTICATED"
                assert "audit-credential-material" not in str(error.value)
                assert "audit-credential-material" not in json.dumps(error.value.details)
            else:
                assert (await task).success()
    assert auth_calls == ([] if interruption == "provider_error" else [1])
    assert business_tokens == ([] if interruption else ["prepared-token"])
