# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import json
import time
from types import SimpleNamespace

import httpx
import pytest
import requests


def response(code=0, status=200, headers=None):
    return SimpleNamespace(
        code=code,
        raw=SimpleNamespace(status_code=status, headers=headers or {}),
        success=lambda: code == 0 and 200 <= status < 300,
    )


def request(method="GET", uri="/open-apis/docx/v1/documents/:document_id/blocks"):
    return SimpleNamespace(http_method=method, uri=uri)


@pytest.mark.parametrize("code,status", [(99991400, 400), (0, 429), (1061045, 400)])
def test_request_identity_retries_throttling_without_a_shared_bucket(monkeypatch, code, status):
    from openviking.parse.accessors import feishu_retry as module

    waits = []
    monkeypatch.setattr(module, "_sleep", lambda delay, _cancelled: waits.append(delay))
    monkeypatch.setattr(module.random, "uniform", lambda *_: 0)
    replies = iter([response(code, status), response()])
    with module.feishu_execution_scope():
        result = module.call_feishu(
            lambda: next(replies), request(uri="/open-apis/drive/v1/files/file/download")
        )
    assert result.success()
    assert waits == [1]
    assert not module._registry


def test_foreground_and_non_get_are_not_replayed(monkeypatch):
    from lark_oapi import HttpMethod

    from openviking.parse.accessors import feishu_retry as module

    failed = response(99991400, 400)
    calls = []
    assert module.call_feishu(lambda: calls.append(1) or failed, request()) is failed
    with module.feishu_execution_scope():
        assert (
            module.call_feishu(lambda: calls.append(1) or failed, request(HttpMethod.POST))
            is failed
        )
    assert calls == [1, 1]


def test_backoff_limit_and_server_delay_are_not_truncated(monkeypatch):
    from openviking.parse.accessors import feishu_retry as module

    waits, calls = [], []
    monkeypatch.setattr(module, "_sleep", lambda delay, _: waits.append(delay))
    monkeypatch.setattr(module.random, "uniform", lambda *_: 0)
    failed = response(99991400, 400)
    with module.feishu_execution_scope():
        assert module.call_feishu(lambda: calls.append(1) or failed, request()) is failed
    assert calls == [1] * 4
    assert waits == [1, 2, 4]
    waits.clear()
    failed.raw.headers = {"Retry-After": "120"}
    with module.feishu_execution_scope():
        assert module.call_feishu(lambda: failed, request()) is failed
    assert waits == []


@pytest.mark.parametrize("status", [400, 401, 403, 404])
def test_permanent_errors_keep_the_original_response(status):
    from openviking.parse.accessors import feishu_retry as module

    failed = response(1770032, status)
    calls = []
    with module.feishu_execution_scope():
        assert module.call_feishu(lambda: calls.append(1) or failed, request()) is failed
    assert calls == [1]


@pytest.mark.parametrize(
    "error_type",
    [httpx.ReadTimeout, httpx.RemoteProtocolError, requests.exceptions.ChunkedEncodingError],
)
def test_transient_exception_uses_bounded_backoff(monkeypatch, error_type):
    from openviking.parse.accessors import feishu_retry as module

    monkeypatch.setattr(module, "_sleep", lambda *_: None)
    calls = []

    def invoke():
        calls.append(1)
        if len(calls) < 4:
            raise error_type("connection interrupted")
        return response()

    with module.feishu_execution_scope():
        assert module.call_feishu(invoke, request()).success()
    assert calls == [1] * 4


def test_expired_before_first_attempt_returns_an_admission_error(monkeypatch):
    from openviking.parse.accessors import feishu_retry as module
    from openviking_cli.exceptions import ResourceExhaustedError

    clock = iter([0, 61])
    monkeypatch.setattr(module.time, "monotonic", lambda: next(clock))
    with module.feishu_execution_scope(), pytest.raises(ResourceExhaustedError):
        module.call_feishu(lambda: pytest.fail("must not invoke"), request())


async def test_cancelled_sync_retry_stops_before_another_attempt():
    from openviking.parse.accessors import feishu_retry as module

    entered = asyncio.Event()
    loop = asyncio.get_running_loop()
    calls = []

    def invoke():
        calls.append(1)
        loop.call_soon_threadsafe(entered.set)
        return response(99991400, 400)

    with module.feishu_execution_scope():
        task = asyncio.create_task(module.run_feishu_sync(module.call_feishu, invoke, request()))
        await entered.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 1)
    assert calls == [1]


def test_managed_identity_uses_one_shared_bucket_without_extra_backoff(monkeypatch):
    from openviking.parse.accessors import feishu_retry as module

    monkeypatch.setattr(module, "_sleep", lambda *_: pytest.fail("AIMD must own throttling delay"))
    failed = response(99991400, 400, {"x-ogw-ratelimit-reset": "120"})
    with module.feishu_execution_scope(), module.feishu_identity_scope("configured-app"):
        assert (
            module.call_feishu(
                lambda: failed, request(), domain="https://open.feishu.cn", app_id="configured-app"
            )
            is failed
        )
    assert len(module._registry) == 1
    entry = next(iter(module._registry.values()))
    assert entry.limiter.rate == 2
    assert entry.limiter.blocked_until > time.monotonic() + 119
    assert entry.borrowers == 0
    module._registry.clear()


@pytest.mark.parametrize(
    "uri",
    ["/open-apis/unregistered/v1/items/item", "/open-apis/drive/v1/medias/media/download"],
)
def test_managed_api_without_quota_uses_bounded_backoff(monkeypatch, uri):
    from openviking.parse.accessors import feishu_retry as module

    waits, calls = [], []
    monkeypatch.setattr(module, "_sleep", lambda delay, _: waits.append(delay))
    monkeypatch.setattr(module.random, "uniform", lambda *_: 0)
    monkeypatch.setattr(
        "openviking.utils.adaptive_rate_limit.AdaptiveRateLimiter",
        lambda *_: pytest.fail("API without a quota must not create a bucket"),
    )
    failed = response(99991400, 400)
    with module.feishu_execution_scope(), module.feishu_identity_scope("configured-app"):
        assert (
            module.call_feishu(
                lambda: calls.append(1) or failed,
                request(uri=uri),
                domain="https://open.feishu.cn",
                app_id="configured-app",
            )
            is failed
        )
    assert calls == [1] * 4
    assert waits == [1, 2, 4]
    assert not module._registry


def test_configured_quota_uses_shared_official_api_bucket():
    from openviking.parse.accessors import feishu_retry as module

    with module.feishu_execution_scope(), module.feishu_identity_scope("configured-app"):
        assert module.call_feishu(
            lambda: response(),
            request(uri="/open-apis/drive/v1/medias/media/download"),
            domain="https://open.feishu.cn",
            app_id="configured-app",
            max_qps={"drive.v1.media.download": 2.5},
        ).success()
    assert set(module._registry) == {
        ("https://open.feishu.cn", "configured-app", "drive.v1.media.download")
    }
    assert next(iter(module._registry.values())).limiter.rate == 2.5
    module._registry.clear()


def test_sdk_transport_retries_only_the_failed_request(monkeypatch):
    from lark_oapi.api.docx.v1 import ListDocumentBlockRequest

    from openviking.parse.accessors import feishu_retry as module
    from openviking.parse.accessors.feishu_accessor import FeishuAccessor
    from openviking_cli.utils.config.parser_config import FeishuConfig

    monkeypatch.setattr(module, "_sleep", lambda *_: None)
    accessor = FeishuAccessor()._new_operation(
        "https://example.feishu.cn/docx/doc", config=FeishuConfig()
    )
    req = ListDocumentBlockRequest.builder().document_id("doc").page_token("page2").build()
    calls = []

    def invoke(received, option):
        calls.append(received)
        assert option.user_access_token == "user-token"
        return response(99991400, 400) if len(calls) == 1 else response()

    with module.feishu_execution_scope():
        assert accessor._call_api(invoke, req, "user-token").success()
    assert calls == [req, req]


@pytest.mark.parametrize("path", ["get", "post", "raw"])
def test_sdk_keeps_prepared_token_when_cache_expires_at_admission(monkeypatch, path):
    from lark_oapi.api.docx.v1 import ListDocumentBlockRequest
    from lark_oapi.api.drive.v1 import CreateExportTaskRequest, ExportTask
    from lark_oapi.core.http import Transport
    from lark_oapi.core.model import RawResponse

    from openviking.parse.accessors import feishu_retry as module
    from openviking.parse.accessors.feishu_accessor import FeishuAccessor
    from openviking.parse.accessors.feishu_token import FeishuTenantTokenCache
    from openviking.utils.adaptive_rate_limit import AdaptiveRateLimiter
    from openviking_cli.utils.config.parser_config import FeishuConfig

    module._registry.clear()
    accessor = FeishuAccessor()._new_operation(
        "https://example.feishu.cn/docx/doc",
        config=FeishuConfig(
            app_id="prepared-token-app",
            app_secret="test-secret",
            max_qps={"drive.v1.export_task.create": 4},
        ),
    )
    cache = FeishuTenantTokenCache()
    accessor._require_session()._tenant_token_cache = cache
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

    def execute(_config, request, option=None):
        raw = RawResponse()
        raw.status_code, raw.headers = 200, {}
        if "/auth/" in request.uri:
            auth_calls.append(1)
            payload = {"code": 0, "tenant_access_token": f"token-{len(auth_calls)}", "expire": 7200}
        else:
            business_tokens.append(option.tenant_access_token)
            payload = {"code": 0, "data": {"items": [], "ticket": "created"}}
        raw.content = json.dumps(payload).encode()
        return raw

    original = AdaptiveRateLimiter.acquire

    def acquire(limiter, *args, **kwargs):
        ticket = original(limiter, *args, **kwargs)
        # Model the cache TTL expiring during the admission wait.
        cache.set("self_tenant_token:prepared-token-app", "expired-token", 0)
        return ticket

    monkeypatch.setattr(Transport, "execute", execute)
    monkeypatch.setattr(AdaptiveRateLimiter, "acquire", acquire)
    try:
        with module.feishu_execution_scope(), module.feishu_identity_scope("prepared-token-app"):
            result = (
                accessor._call_raw_api(client, req)
                if path == "raw"
                else accessor._call_api(method, req)
            )
        assert result.success()
        assert auth_calls == [1]
        assert business_tokens == ["token-1"]
    finally:
        module._registry.clear()


@pytest.mark.parametrize("interruption", ["cancelled", "limited"])
def test_sdk_checks_cancellation_and_cooldown_after_authentication(monkeypatch, interruption):
    from lark_oapi.api.docx.v1 import ListDocumentBlockRequest
    from lark_oapi.core.http import Transport
    from lark_oapi.core.model import RawResponse

    from openviking.parse.accessors import feishu_retry as module
    from openviking.parse.accessors.feishu_accessor import FeishuAccessor
    from openviking.parse.accessors.feishu_token import FeishuTenantTokenCache
    from openviking_cli.exceptions import ResourceExhaustedError
    from openviking_cli.utils.config.parser_config import FeishuConfig

    module._registry.clear()
    monkeypatch.setattr(module, "FEISHU_RETRY_SECONDS", 0.05)
    accessor = FeishuAccessor()._new_operation(
        "https://example.feishu.cn/docx/doc",
        config=FeishuConfig(app_id="auth-interruption-app", app_secret="test-secret"),
    )
    accessor._require_session()._tenant_token_cache = FeishuTenantTokenCache()
    client = accessor._get_client()
    req = ListDocumentBlockRequest.builder().document_id("doc").build()

    def authenticate(_config, request, option=None):
        assert "/auth/" in request.uri, "business HTTP must not start after interruption"
        if interruption == "cancelled":
            module._execution.get().cancelled.set()
        else:
            limiter.feedback(ticket, limited=True, retry_after=120)
        raw = RawResponse()
        raw.status_code, raw.headers = 200, {}
        raw.content = b'{"code":0,"tenant_access_token":"prepared-token","expire":7200}'
        return raw

    monkeypatch.setattr(Transport, "execute", authenticate)
    try:
        with module.feishu_execution_scope(), module.feishu_identity_scope("auth-interruption-app"):
            with module._borrow(req, "https://open.feishu.cn", "auth-interruption-app") as limiter:
                ticket = limiter.acquire(time.monotonic() + 1)
                error = (
                    asyncio.CancelledError
                    if interruption == "cancelled"
                    else ResourceExhaustedError
                )
                with pytest.raises(error):
                    accessor._call_api(client.docx.v1.document_block.list, req)
                assert not limiter._waiters
    finally:
        module._registry.clear()


async def test_export_stream_retries_without_recreating_export(monkeypatch):
    from lark_oapi.api.drive.v1 import DownloadExportTaskRequest

    from openviking.parse.accessors import feishu_retry as module
    from openviking.parse.accessors.feishu_accessor import FeishuAccessor
    from openviking_cli.utils.config.parser_config import FeishuConfig

    accessor = FeishuAccessor()._new_operation(
        "https://example.feishu.cn/slides/doc",
        config=FeishuConfig(),
        tenant_access_token="tenant-token",
    )
    calls = []

    def handler(_request):
        calls.append(1)
        if len(calls) == 1:
            return httpx.Response(429, json={"code": 99991400})
        return httpx.Response(200, content=b"pptx-bytes")

    real_client = httpx.AsyncClient
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: real_client(transport=httpx.MockTransport(handler), **kwargs),
    )
    req = DownloadExportTaskRequest.builder().file_token("file").build()
    with module.feishu_execution_scope():
        result = await accessor._download_export_file(
            accessor._get_client(), req, None, max_bytes=1024
        )
    assert result.success()
    assert result.raw.content == b"pptx-bytes"
    assert calls == [1, 1]


async def test_slides_timeout_does_not_cancel_sibling_import(monkeypatch, tmp_path):
    from openviking.parse.accessors import feishu_retry as module
    from openviking.parse.accessors.feishu_accessor import FeishuAccessor, FeishuDocument
    from openviking_cli.utils.config.parser_config import FeishuConfig

    accessor = FeishuAccessor()._new_operation(
        "https://example.feishu.cn/drive/folder/root", config=FeishuConfig()
    )
    monkeypatch.setattr(
        accessor,
        "_list_drive_folder_children",
        lambda *_a, **_k: [
            SimpleNamespace(
                type="slides", token="a", name="a-slides", url="https://example.feishu.cn/slides/a"
            ),
            SimpleNamespace(
                type="docx", token="b", name="b-doc", url="https://example.feishu.cn/docx/b"
            ),
        ],
    )
    real_wait_for = asyncio.wait_for

    async def short_wait(awaitable, timeout):
        return await real_wait_for(awaitable, 0.01)

    async def export(*_args, **_kwargs):
        await module.run_feishu_sync(module.call_feishu, lambda: response(99991400, 400), request())
        pytest.fail("cancelled export must not finish")

    calls = []

    async def fetch(*_args, **_kwargs):
        module.call_feishu(lambda: calls.append("b") or response(), request())
        return FeishuDocument("docx", "b", "# Body\nImported sibling", "b-doc", {})

    monkeypatch.setattr(asyncio, "wait_for", short_wait)
    monkeypatch.setattr(accessor, "_export_slides", export)
    monkeypatch.setattr(accessor, "_fetch_document", fetch)
    monkeypatch.setattr(accessor, "_resolve_image_refs", lambda content, **_k: (content, {}))
    skipped = []
    with module.feishu_execution_scope():
        await accessor._materialize_drive_folder(
            "root", tmp_path, strict=False, skipped_items=skipped
        )
        assert not module._execution.get().cancelled.is_set()
    assert calls == ["b"]
    assert len(skipped) == 1
    assert "Imported sibling" in (tmp_path / "b-doc.md").read_text()


@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize("interruption", ["limited", "cancelled"])
async def test_post_admission_state_is_checked_before_invoking(
    monkeypatch, asynchronous, interruption
):
    from openviking.parse.accessors import feishu_retry as module
    from openviking.utils.adaptive_rate_limit import AdaptiveRateLimiter
    from openviking_cli.exceptions import ResourceExhaustedError

    module._registry.clear()
    monkeypatch.setattr(module, "FEISHU_RETRY_SECONDS", 0.05)
    calls = []

    def interrupt(limiter, ticket):
        if interruption == "limited":
            limiter.feedback(ticket, limited=True, retry_after=120)
        else:
            module._execution.get().cancelled.set()

    original = AdaptiveRateLimiter.acquire
    original_async = AdaptiveRateLimiter.acquire_async

    def acquire(limiter, *args, **kwargs):
        ticket = original(limiter, *args, **kwargs)
        interrupt(limiter, ticket)
        return ticket

    async def acquire_async(limiter, *args, **kwargs):
        ticket = await original_async(limiter, *args, **kwargs)
        interrupt(limiter, ticket)
        return ticket

    monkeypatch.setattr(AdaptiveRateLimiter, "acquire", acquire)
    monkeypatch.setattr(AdaptiveRateLimiter, "acquire_async", acquire_async)

    def invoke():
        calls.append(1)
        return response()

    async def invoke_async():
        return invoke()

    error = ResourceExhaustedError if interruption == "limited" else asyncio.CancelledError
    with module.feishu_execution_scope(), module.feishu_identity_scope("server-app"):
        with pytest.raises(error):
            if asynchronous:
                await module.call_feishu_async(
                    invoke_async, request(), domain="https://open.feishu.cn", app_id="server-app"
                )
            else:
                module.call_feishu(
                    invoke, request(), domain="https://open.feishu.cn", app_id="server-app"
                )
    assert calls == []
    assert not next(iter(module._registry.values())).limiter._waiters
    module._registry.clear()


@pytest.mark.parametrize(
    "uri,name,rate",
    [
        ("/open-apis/docx/v1/documents/real-id/blocks", "docx.v1.document_block.list", 4),
        ("/open-apis/wiki/v2/spaces/space/nodes", "wiki.v2.space_node.list", 80 / 60),
        ("/open-apis/drive/v1/files/file/download", "drive.v1.file.download", 4),
        ("/open-apis/drive/v1/medias/file/download", "drive.v1.media.download", None),
        ("/open-apis/unregistered/v1/items/token", None, None),
    ],
)
def test_official_api_names_and_optional_defaults(uri, name, rate):
    from openviking.parse.accessors.feishu_retry import _quota

    assert _quota(request(uri=uri)) == (name, rate)


def test_configured_quota_overrides_default_and_enables_registered_api():
    from openviking.parse.accessors.feishu_retry import _quota

    quotas = {"docx.v1.document_block.list": 2.5, "drive.v1.media.download": 3.0}
    assert _quota(
        request("GET", "/open-apis/docx/v1/documents/doc/blocks"),
        quotas,
    ) == ("docx.v1.document_block.list", 2.5)
    assert _quota(
        request("GET", "/open-apis/drive/v1/medias/media/download"),
        quotas,
    ) == ("drive.v1.media.download", 3.0)


def test_quota_matching_checks_method_and_full_path():
    from openviking.parse.accessors.feishu_retry import _quota

    assert _quota(request("POST", "/open-apis/docx/v1/documents/doc/blocks")) == (None, None)


def test_registered_api_templates_match_the_official_sdk():
    import importlib

    from openviking.parse.accessors.feishu_retry import _quota
    from openviking_cli.utils.config.parser_config import FEISHU_APIS

    for name, (route, rate) in FEISHU_APIS.items():
        domain, version, resource, operation = name.split(".")
        request_class = (
            "".join(part.title() for part in f"{operation}_{resource}".split("_")) + "Request"
        )
        module = importlib.import_module(f"lark_oapi.api.{domain}.{version}")
        request = getattr(module, request_class).builder().build()
        assert f"{request.http_method.name} {request.uri}" == route, name
        assert _quota(request) == (name, rate)
