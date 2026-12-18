import asyncio
import io
import json
import zipfile
from contextlib import nullcontext
from contextvars import copy_context
from email.parser import BytesParser
from email.policy import default
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from openviking.config.binding import manager_over_source
from openviking.config.parser_api import get_effective_parser_api_config
from openviking.config.source import MemoryConfigSource
from openviking.observability.events import register_event_subscriber, unregister_event_subscriber
from openviking.observability.reporting import runtime
from openviking.parse.accessors.base import LocalResource, SourceType
from openviking.parse.output import LocalParseOutputStore
from openviking.parse.parser_router import ParserRouter
from openviking.parse.understanding_api import (
    PREPARED_FILE_ID_ARG,
    UnderstandingAPI,
    UnderstandingAPIError,
)
from openviking.server.config import EventReportingConfig, ServerConfig
from openviking.server.identity import RequestContext, Role
from openviking.service.task.work_index import bind_task_context
from openviking.utils.media_processor import UnifiedResourceProcessor
from openviking.utils.resource_account import bind_resource_account, get_resource_account
from openviking.utils.resource_processor import ResourceProcessor
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.open_viking_config import OpenVikingConfig


@pytest.mark.asyncio
@pytest.mark.parametrize("entry_point", ["parse", "submit", "upload_file"])
@pytest.mark.parametrize("resource_id_env", ["OV_RESOURCE_ID", "CUSTOM_RESOURCE_ID"])
@pytest.mark.parametrize(
    "filename,content,original_source,resolved_extension,source_format",
    [
        ("download", b"%PDF-1.7", "https://example.com/download?id=123", ".pdf", "pdf"),
        ("page.html", b"<h1>Page</h1>", "https://example.com/page.html?view=full", "", "html"),
        ("page.html", b"<h1>Page</h1>", "https://example.com/article?id=123", ".html", "html"),
    ],
)
async def test_parse_uses_downloaded_file_and_resolved_extension(
    monkeypatch,
    tmp_path,
    entry_point,
    resource_id_env,
    filename,
    content,
    original_source,
    resolved_extension,
    source_format,
):
    source_name = "export"
    uploaded_names = []
    uploaded_content = []
    monkeypatch.setenv("OV_RESOURCE_ID", "pool-id")
    monkeypatch.setenv(resource_id_env, " kb-upload ")
    server_config = ServerConfig(
        usage_reporter={
            "sinks": [{"type": "file_log", "config": {"resource_id_env": resource_id_env}}]
        }
    )
    monkeypatch.setattr(
        "openviking.parse.understanding_api.get_server_config", lambda: server_config
    )

    def handler(request):
        assert request.headers["X-OpenViking-Resource-Id"] == "kb-upload"
        assert request.headers["Authorization"] == "Bearer test-key"
        assert "X-API-Key" not in request.headers
        if request.url.path.endswith("/files"):
            if request.url.query == b"uploads":
                uploaded_names.append(json.loads(request.content)["file_name"])
                return httpx.Response(200, json={"upload_id": "upload-1", "object_key": "obj-1"})
            if request.method == "GET":
                return httpx.Response(200, json={"parts": []})
            if request.method == "PUT":
                uploaded_content.append(request.content)
                return httpx.Response(200, json={"etag": "part-1"})
            if not request.url.query:
                message = BytesParser(policy=default).parsebytes(
                    f"Content-Type: {request.headers['content-type']}\r\n\r\n".encode()
                    + request.content
                )
                part = next(part for part in message.iter_parts() if part.get_filename())
                uploaded_names.append(part.get_filename())
                uploaded_content.append(part.get_payload(decode=True))
            return httpx.Response(200, json={"id": "file-1", "status": "active"})
        if request.method == "POST" and request.url.path.endswith("/responses"):
            payload = json.loads(request.content)
            assert payload["output_format"] == "zip"
            assert payload["input"][0]["content"] == [
                {"type": "file", "file": {"file_id": "file-1"}}
            ]
            return httpx.Response(200, json={"id": "response-1"})
        assert request.url.path.endswith("/responses/response-1")
        return httpx.Response(
            200,
            json={"status": "completed", "result": {"zip_url": "https://example.com/result.zip"}},
        )

    api = _api_with_transport(monkeypatch, handler)
    api._enable_resumable_upload = True
    # Exercise both upload protocols through every ingestion entry point.
    api._upload_simple_max_bytes = 1 if source_format == "pdf" else 1024
    router = ParserRouter(parser_registry=object())
    router._understanding_api = api
    processor = UnifiedResourceProcessor(vlm_processor=object())
    processor._parser_router = router
    zip_path = tmp_path / "result.zip"
    monkeypatch.setattr(api, "_download_zip", lambda _: _return(zip_path))
    monkeypatch.setattr(
        api,
        "_unpack_zip_to_temp_dir",
        lambda **_: _return("viking://temp/result"),
    )

    for prefix in ("tmpABC", "tmpXYZ"):
        downloaded = tmp_path / f"{prefix}-{filename}"
        downloaded.write_bytes(content)
        resource = LocalResource(
            path=downloaded,
            source_type=SourceType.HTTP,
            original_source=original_source,
            meta={"original_filename": source_name, "extension": resolved_extension},
        )
        processor._set_resolved_identity(resource, source_name=None)
        if entry_point == "parse":
            zip_path.write_bytes(b"zip")
            result = await processor.process(
                original_source,
                prepared_resource=resource,
                resource_name="report",
                source_name=None,
                parser_backend="understanding",
            )
            assert result.source_path == original_source
            assert result.source_format == source_format
            assert result.root.title == "report"
        elif entry_point == "submit":
            assert await processor.submit_understanding(resource) == "response-1"
        else:
            assert await processor.upload_understanding_file(resource) == "file-1"

    assert uploaded_names == [f"{source_name}.{source_format}"] * 2
    assert uploaded_content == [content, content]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "resource_id_source,account_id",
    [(None, None), ("account", None), ("account", ""), ("account", " "), ("invalid", None)],
)
async def test_upload_file_validates_input_and_returns_file_id(
    monkeypatch, tmp_path, resource_id_source, account_id
):
    empty_source = tmp_path / "empty.pdf"
    empty_source.touch()
    api = UnderstandingAPI.__new__(UnderstandingAPI)

    with pytest.raises(
        InvalidArgumentError,
        match="Understanding parser does not support empty files",
    ) as exc_info:
        await api.upload_file(empty_source)

    assert exc_info.value.code == "INVALID_ARGUMENT"

    monkeypatch.delenv("OV_RESOURCE_ID", raising=False)
    monkeypatch.setattr("openviking.parse.understanding_api.get_server_config", lambda: None)
    source = tmp_path / "download.pdf"
    source.write_bytes(b"%PDF-1.7")
    requests = []

    def handler(request):
        requests.append(request)
        assert "X-OpenViking-Resource-Id" not in request.headers
        assert b'filename="download.pdf"' in request.content
        assert source.read_bytes() in request.content
        return httpx.Response(200, json={"id": "file-1"})

    api = _api_with_transport(monkeypatch, handler)
    if resource_id_source is not None:
        server_config = ServerConfig(
            usage_reporter={
                "sinks": [
                    {"type": "file_log", "config": {"resource_id_source": resource_id_source}}
                ]
            },
        )
        monkeypatch.setenv("OV_RESOURCE_ID", "pool-id")
        monkeypatch.setattr(
            "openviking.parse.understanding_api.get_server_config", lambda: server_config
        )
        expected_error = (
            "account_id is required"
            if resource_id_source == "account"
            else "resource_id_source must"
        )
        scope = bind_resource_account(account_id) if account_id is not None else nullcontext()
        with (
            bind_task_context("unrelated", "stale-owner", "alice"),
            scope,
            pytest.raises(ValueError, match=expected_error),
        ):
            await api.upload_file(source)
        assert requests == []
        return

    file_id = await api.upload_file(source)

    assert file_id == "file-1"


@pytest.mark.asyncio
@pytest.mark.parametrize("resource_id_source", ["environment", "account"])
@pytest.mark.parametrize("reporter_enabled", [False, True])
async def test_parse_prepared_file_id_creates_response_and_polls(
    monkeypatch, tmp_path, resource_id_source, reporter_enabled
):
    """Prepared work survives source cleanup and key rotation without resubmission."""
    monkeypatch.setenv("OV_RESOURCE_ID", "kb-shared")
    server_config = ServerConfig(
        usage_reporter={
            "enabled": reporter_enabled,
            "sinks": [{"type": "file_log", "config": {"resource_id_source": resource_id_source}}],
        },
    )
    monkeypatch.setattr(
        "openviking.parse.understanding_api.get_server_config", lambda: server_config
    )
    cluster = OpenVikingConfig.from_dict(
        {
            "parser_api": {
                "enable": True,
                "host": "https://parser.example.test",
                "api_key": "legacy-key",
                "extensions": ["pdf"],
            }
        }
    )
    monkeypatch.setattr("openviking.config.binding.get_openviking_config", lambda: cluster)
    manager = manager_over_source(MemoryConfigSource(), base_config=cluster)
    await manager.patch_account("a", {"parser_api": {"api_key": "key-a"}})
    contexts = [
        RequestContext(user=UserIdentifier(account, "alice"), role=Role.USER, api_key="caller-key")
        for account in ("a", "b")
    ]
    requests = []
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.writestr("report/0.md", "parsed content")

    async def handler(request):
        await asyncio.sleep(0)
        auth = request.headers.get("Authorization")
        requests.append((request.method, request.url.path, auth))
        assert "X-API-Key" not in request.headers
        if request.url.path == "/result.zip":
            assert auth is None
            assert "X-OpenViking-Resource-Id" not in request.headers
            return httpx.Response(200, content=archive.getvalue())
        owner = {"Bearer key-a": "a", "Bearer rotated-a": "a", "Bearer legacy-key": "b"}[auth]
        expected_resource_id = owner if resource_id_source == "account" else "kb-shared"
        assert request.headers["X-OpenViking-Resource-Id"] == expected_resource_id
        if request.url.path.endswith("/files"):
            return httpx.Response(200, json={"id": f"file-{owner}"})
        if request.method == "POST":
            file_id = json.loads(request.content)["input"][0]["content"][0]["file"]["file_id"]
            assert file_id == f"file-{owner}"
            return httpx.Response(200, json={"id": f"response-{owner}"})
        assert request.url.path.endswith(f"/responses/response-{owner}")
        return httpx.Response(
            200,
            json={
                "status": "completed",
                "result": {"zip_url": "https://downloads.example.test/result.zip"},
            },
        )

    client_type = httpx.AsyncClient
    monkeypatch.setattr(
        "openviking.parse.understanding_api.httpx.AsyncClient",
        lambda **kwargs: client_type(transport=httpx.MockTransport(handler), **kwargs),
    )
    source = tmp_path / "report.pdf"
    source.write_bytes(b"%PDF-1.7")
    processor = ResourceProcessor(object(), runtime_config_manager=manager)
    with bind_task_context("other-task", "stale-account", "other-user"):
        file_ids = await asyncio.gather(
            *[processor.upload_understanding_file(source, ctx=ctx) for ctx in contexts]
        )
    assert file_ids == ["file-a", "file-b"]
    source.unlink()
    store = LocalParseOutputStore(str(tmp_path / "artifacts"))
    router = ParserRouter(object())

    async def parse_for_account(ctx, config, **kwargs):
        with (
            bind_task_context("unrelated", "stale-owner", "alice"),
            bind_resource_account(ctx.account_id),
        ):
            return await router.parse(
                source, parser_backend="understanding", parser_api_config=config, **kwargs
            )

    configs = [await get_effective_parser_api_config(manager, ctx.account_id) for ctx in contexts]
    results = await asyncio.gather(
        *[
            parse_for_account(
                ctx,
                config,
                understanding_file_id=file_id,
                resolved_extension=".pdf",
                parse_output_store=store,
            )
            for ctx, file_id, config in zip(contexts, file_ids, configs, strict=True)
        ]
    )
    assert [result.meta["response_id"] for result in results] == ["response-a", "response-b"]
    assert all(result.source_format == "pdf" for result in results)
    assert sum(path.endswith("/files") for _, path, _ in requests) == 2
    for result in results:
        await store.cleanup(result.artifact_ref)

    await manager.patch_account("a", {"parser_api": {"api_key": "rotated-a"}})
    restored = manager_over_source(manager._source, base_config=cluster)
    requests.clear()
    configs = [await get_effective_parser_api_config(restored, ctx.account_id) for ctx in contexts]
    results = await asyncio.gather(
        *[
            parse_for_account(
                ctx,
                config,
                understanding_response_id=f"response-{ctx.account_id}",
                parse_output_store=store,
            )
            for ctx, config in zip(contexts, configs, strict=True)
        ]
    )
    assert all(method == "GET" for method, _, _ in requests)
    assert {auth for _, _, auth in requests if auth} == {"Bearer rotated-a", "Bearer legacy-key"}
    for result in results:
        await store.cleanup(result.artifact_ref)


@pytest.mark.asyncio
@pytest.mark.parametrize("entry_point", ["upload_file", "submit_file", "submit_url"])
async def test_understanding_uploads_use_ingestion_account_without_runtime_manager(
    monkeypatch, tmp_path, entry_point
):
    cluster = OpenVikingConfig.from_dict(
        {
            "parser_api": {
                "enable": True,
                "host": "https://parser.test",
                "api_key": "key",
                "extensions": ["pdf"],
            }
        }
    )
    monkeypatch.setattr(
        "openviking_cli.utils.config.open_viking_config.get_openviking_config", lambda: cluster
    )
    server_config = ServerConfig(
        usage_reporter={
            "sinks": [{"type": "file_log", "config": {"resource_id_source": "account"}}]
        },
    )
    monkeypatch.setenv("OV_RESOURCE_ID", "pool-id")
    monkeypatch.setattr(
        "openviking.parse.understanding_api.get_server_config", lambda: server_config
    )
    seen = []

    async def handler(request):
        await asyncio.sleep(0)
        account = request.headers["X-OpenViking-Resource-Id"]
        assert account in {"library-a", "library-b"}
        seen.append(account)
        kind = "file" if request.url.path.endswith("/files") else "response"
        return httpx.Response(200, json={"id": f"{kind}-{account}"})

    client_type = httpx.AsyncClient
    monkeypatch.setattr(
        "openviking.parse.understanding_api.httpx.AsyncClient",
        lambda **kwargs: client_type(transport=httpx.MockTransport(handler), **kwargs),
    )
    source = tmp_path / "report.pdf"
    source.write_bytes(b"%PDF-1.7")
    processor = ResourceProcessor(object())
    contexts = [
        RequestContext(user=UserIdentifier(account, "alice"), role=Role.USER)
        for account in ("library-a", "library-b")
    ]
    if entry_point == "upload_file":
        results = await asyncio.gather(
            *[processor.upload_understanding_file(source, ctx=ctx) for ctx in contexts]
        )
    else:
        source = str(source) if entry_point == "submit_file" else "https://example.test/report.pdf"
        results = await asyncio.gather(
            *[
                processor.submit_understanding(source, ctx=ctx, _understanding_account_id="forged")
                for ctx in contexts
            ]
        )
    kind = "file" if entry_point == "upload_file" else "response"
    assert results == [f"{kind}-library-a", f"{kind}-library-b"]
    assert set(seen) == {"library-a", "library-b"}
    assert get_resource_account() is None


@pytest.mark.asyncio
@pytest.mark.parametrize("boundary", ["task", "to_thread", "executor"])
async def test_cached_understanding_client_keeps_operation_account(monkeypatch, boundary):
    server = ServerConfig(
        usage_reporter={
            "sinks": [{"type": "file_log", "config": {"resource_id_source": "account"}}]
        }
    )
    monkeypatch.setattr("openviking.parse.understanding_api.get_server_config", lambda: server)
    monkeypatch.setenv("OV_RESOURCE_ID", "pool-id")
    api = UnderstandingAPI.__new__(UnderstandingAPI)
    api._api_key = "shared-key"

    def headers():
        return api._auth_headers()["X-OpenViking-Resource-Id"]

    async def read_headers():
        await asyncio.sleep(0)
        return headers()

    async def for_account(account):
        with bind_resource_account(account):
            if boundary == "task":
                return await asyncio.create_task(read_headers())
            if boundary == "to_thread":
                return await asyncio.to_thread(headers)
            return await asyncio.get_running_loop().run_in_executor(
                None, copy_context().run, headers
            )

    with bind_task_context("unrelated", "stale-owner", "alice"):
        assert await asyncio.gather(for_account("a"), for_account("b")) == ["a", "b"]
        with bind_resource_account(" "), pytest.raises(ValueError, match="account_id is required"):
            headers()
        assert get_resource_account() is None
        with pytest.raises(ValueError, match="account_id is required"):
            headers()
    with pytest.raises(ValueError, match="account_id is required"):
        headers()


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["exception", "cancel"])
async def test_resource_entry_restores_account_after_failure(monkeypatch, failure):
    entered = asyncio.Event()

    async def submit(_source, **_kwargs):
        assert get_resource_account() == "inner"
        entered.set()
        if failure == "exception":
            raise RuntimeError("upstream failed")
        await asyncio.Event().wait()

    processor = ResourceProcessor(object())
    monkeypatch.setattr(
        processor, "_get_media_processor", lambda: SimpleNamespace(submit_understanding=submit)
    )
    ctx = RequestContext(user=UserIdentifier("inner", "alice"), role=Role.USER)
    with bind_resource_account("outer"):
        if failure == "exception":
            with pytest.raises(RuntimeError, match="upstream failed"):
                await processor.submit_understanding("https://example.test/doc.pdf", ctx=ctx)
        else:

            async def run():
                try:
                    await processor.submit_understanding("https://example.test/doc.pdf", ctx=ctx)
                finally:
                    assert get_resource_account() == "outer"

            task = asyncio.create_task(run())
            await entered.wait()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        assert get_resource_account() == "outer"
    assert get_resource_account() is None


@pytest.mark.asyncio
async def test_queue_dequeue_rebinds_resource_owner(monkeypatch, tmp_path):
    from openviking.service.resource.service import ResourceService
    from openviking.service.task.domain import WorkSummary
    from openviking.service.task.tracker import TaskStatus
    from openviking.service.task.work_index import TASK_WORK_ID_FIELD
    from openviking.storage.queuefs.add_resource_msg import AddResourceMsg
    from openviking.storage.queuefs.add_resource_processor import AddResourceProcessor

    server = ServerConfig(
        usage_reporter={
            "sinks": [{"type": "file_log", "config": {"resource_id_source": "account"}}]
        }
    )
    monkeypatch.setattr("openviking.parse.understanding_api.get_server_config", lambda: server)
    source = tmp_path / "report.pdf"
    source.write_bytes(b"%PDF-1.7")
    seen = []

    async def handler(request):
        await asyncio.sleep(0)
        seen.append(request.headers["X-OpenViking-Resource-Id"])
        return httpx.Response(200, json={"id": "file-1"})

    api = _api_with_transport(monkeypatch, handler)
    resource_processor = ResourceProcessor(object())
    resource_processor._get_media_processor = lambda: SimpleNamespace(
        upload_understanding_file=api.upload_file
    )
    tracker = SimpleNamespace(
        create=AsyncMock(return_value=SimpleNamespace(status=TaskStatus.PENDING)),
        start=AsyncMock(),
        patch_task=AsyncMock(),
        complete=AsyncMock(),
        fail=AsyncMock(),
        get_task_auth=AsyncMock(return_value={}),
        wait_for_task_work=AsyncMock(),
        get_work_summary=AsyncMock(return_value=WorkSummary(context_count=0)),
        format_queue_status=lambda _summary: {},
        format_queue_timing=lambda _summary: {},
    )
    monkeypatch.setattr(
        "openviking.storage.queuefs.add_resource_processor.get_task_tracker", lambda: tracker
    )

    async def execute(msg, *, ctx, **_kwargs):
        assert get_resource_account() == "stale-owner"
        assert ctx.account_id == msg.account_id
        assert await resource_processor.upload_understanding_file(source, ctx=ctx) == "file-1"
        assert get_resource_account() == "stale-owner"
        return {"status": "success", "root_uri": msg.root_uri}

    worker = AddResourceProcessor(
        SimpleNamespace(
            execute_add_resource_job=execute,
            _link_resource_reason_memory=AsyncMock(),
            _initial_source_checkpoint=ResourceService._initial_source_checkpoint,
        ),
        "add_resource",
        SimpleNamespace(_async_agfs=SimpleNamespace(pathlock_release=AsyncMock())),
    )
    messages = [
        AddResourceMsg(
            task_id=f"task-{account}",
            path=str(source),
            root_uri="viking://resources/report",
            account_id=account,
            user_id="alice",
            role="user",
        )
        for account in ("a", "b")
    ]
    with (
        bind_resource_account("stale-owner"),
        bind_task_context("unrelated", "stale-owner", "alice"),
    ):
        await asyncio.gather(
            *[
                worker.on_dequeue(
                    {"data": json.dumps(msg.to_dict()), TASK_WORK_ID_FIELD: msg.task_id}
                )
                for msg in messages
            ]
        )
        assert get_resource_account() == "stale-owner"
    assert sorted(seen) == ["a", "b"]
    tracker.fail.assert_not_awaited()
    assert tracker.complete.await_count == 4
    assert get_resource_account() is None


@pytest.mark.asyncio
@pytest.mark.parametrize("snapshot_required", [False, True])
async def test_resource_preparation_binds_owner_at_entry(monkeypatch, snapshot_required):
    processor = ResourceProcessor(object())
    ctx = RequestContext(user=UserIdentifier("account", "alice"), role=Role.USER)

    async def prepare(_source, **_kwargs):
        assert get_resource_account() == ctx.account_id
        return "prepared"

    async def media_for(owner):
        assert owner is ctx
        assert get_resource_account() == ctx.account_id
        return SimpleNamespace(
            durable_route_requires_preparation=lambda *_args, **_kw: False, prepare=prepare
        )

    monkeypatch.setattr(processor, "_media_processor_for", media_for)
    monkeypatch.setattr(
        "openviking.utils.resource_processor.get_viking_fs",
        lambda: SimpleNamespace(bind_request_context=lambda _ctx: nullcontext()),
    )
    with bind_resource_account("outer"):
        result = await processor.prepare_durable_source(
            "report.pdf", ctx, snapshot_required=snapshot_required
        )
        assert result == ("prepared" if snapshot_required else None)
        assert get_resource_account() == "outer"
    assert get_resource_account() is None


@pytest.mark.asyncio
async def test_file_above_simple_limit_requires_resumable_upload(tmp_path):
    source = tmp_path / "large.pdf"
    source.write_bytes(b"123456789")
    api = UnderstandingAPI.__new__(UnderstandingAPI)
    api._upload_simple_max_bytes = 8
    api._enable_resumable_upload = False

    with pytest.raises(ValueError, match="size=9, upload_simple_max_bytes=8"):
        await api._create_file(local_path=source)


@pytest.mark.asyncio
async def test_parse_failure_preserves_observed_remote_ids(monkeypatch, tmp_path):
    source = tmp_path / "report.pdf"
    source.write_bytes(b"%PDF-1.7")
    api = UnderstandingAPI.__new__(UnderstandingAPI)
    api._video_exts = {"mp4"}
    api._audio_exts = {"mp3"}
    api._image_exts = {"png"}
    monkeypatch.setattr(api, "_create_file", AsyncMock(return_value={"id": "file-1"}))
    monkeypatch.setattr(
        api,
        "_create_response_for_file",
        AsyncMock(return_value={"id": "response-1"}),
    )
    monkeypatch.setattr(
        api,
        "_poll_response",
        AsyncMock(side_effect=RuntimeError("remote parse failed")),
    )

    with pytest.raises(UnderstandingAPIError, match="remote parse failed") as exc_info:
        await api.parse(source, source_name="original.pdf")

    assert exc_info.value.meta == {
        "doc_name": "original",
        "doc_type": "pdf",
        "source_name": "original.pdf",
        "file_name": "report.pdf",
        "file_id": "file-1",
        "response_id": "response-1",
    }
    assert str(exc_info.value) == "remote parse failed"
    assert isinstance(exc_info.value, RuntimeError)


async def _return(value):
    return value


def _api_with_transport(monkeypatch, handler):
    api = UnderstandingAPI.__new__(UnderstandingAPI)
    api._api_base = "https://parser.example.test/api/v3"
    api._api_key = "test-key"
    api._http_timeout_sec = 1.0
    api._timeout_sec = 2.0
    api._default_poll_interval_ms = 0
    api._upload_simple_max_bytes = 1024
    api._upload_part_size_bytes = 512
    api._video_exts = {"mp4"}
    api._audio_exts = {"mp3"}
    api._image_exts = {"png"}
    client_class = httpx.AsyncClient
    monkeypatch.setattr(
        "openviking.parse.understanding_api.httpx.AsyncClient",
        lambda **kwargs: client_class(transport=httpx.MockTransport(handler), **kwargs),
    )
    return api


@pytest.mark.asyncio
async def test_completed_understanding_usage_is_reported_separately_from_calls(
    monkeypatch, tmp_path
):
    monkeypatch.setenv("OV_RESOURCE_ID", "library")
    response = {
        "id": "response-1",
        "status": "completed",
        "updated_at": 1796745600,
        "usage": {"status": "complete", "total_tokens": 6584},
    }
    requests = []

    def handle(request):
        requests.append(request.method)
        body = {"id": response["id"]} if request.method == "POST" else response
        return httpx.Response(200, json=body)

    parser = _api_with_transport(monkeypatch, handle)
    log = tmp_path / "dashboard.jsonl"
    config = EventReportingConfig(
        enabled=True,
        file_log={"path": str(log)},
        telemetry={
            "deployment": {"account_id": "cloud", "resource_id": "library", "region": "test"}
        },
    )
    assert await runtime.start_reporting(config) is not None
    shared_events = []
    register_event_subscriber("understanding-test-audit", shared_events.append)
    try:
        with bind_task_context("task-1", "space", "member", task_type="add_resource"):
            assert await parser._create_response_for_file(file_id="file-1") == {"id": "response-1"}
            assert await parser._poll_response(response_id="response-1") == response
            assert await parser._poll_response(response_id="response-1") == response
    finally:
        unregister_event_subscriber("understanding-test-audit")
        await runtime.stop_reporting()

    assert requests == ["POST", "GET", "GET"]
    assert [event.event_name for event in shared_events] == ["understanding_call"]
    call, usage, replay = [json.loads(line) for line in log.read_text().splitlines()]
    assert call["event_name"] == "understanding_call"
    assert call["call_count"] == 1
    assert "total_tokens" not in call
    assert usage == replay
    assert usage["event_name"] == "understanding_parse_usage"
    assert usage["response_id"] == "response-1"
    assert usage["timestamp"] == 1796745600000
    assert usage["total_tokens"] == 6584
    assert (usage["ov_account_id"], usage["ov_user_id"], usage["task_id"]) == (
        "space",
        "member",
        "task-1",
    )
    assert "call_count" not in usage


@pytest.mark.asyncio
@pytest.mark.parametrize("failure_stage", ["create_response", "poll_response"])
async def test_prepared_file_failure_preserves_reason_and_remote_ids(
    monkeypatch, tmp_path, failure_stage
):
    message = "文件解析任务失败：未生成可解析内容"
    requests = []

    def handler(request):
        requests.append(request)
        if request.method == "POST":
            assert request.url.path == "/api/v3/responses"
            if failure_stage == "create_response":
                return httpx.Response(
                    400, json={"error": {"code": "InvalidParameter", "message": message}}
                )
            return httpx.Response(200, json={"id": "response-1"})
        assert request.url.path == "/api/v3/responses/response-1"
        return httpx.Response(
            200,
            json={
                "id": "response-1",
                "status": "failed",
                "output": [{"content": [{"type": "output_text", "text": message}]}],
            },
        )

    api = _api_with_transport(monkeypatch, handler)
    api._create_file = AsyncMock(side_effect=AssertionError("prepared file must not reupload"))
    source = tmp_path / "upload_already_cleaned.pdf"

    with pytest.raises(UnderstandingAPIError, match=message) as exc_info:
        await api.parse(
            source,
            source_name="report.pdf",
            resolved_extension=".pdf",
            **{PREPARED_FILE_ID_ARG: "file-1"},
        )

    error = exc_info.value
    assert error.meta["file_id"] == "file-1"
    assert error.meta["source_name"] == "report.pdf"
    if failure_stage == "create_response":
        assert "response_id" not in error.meta
        assert isinstance(error.__cause__, httpx.HTTPStatusError)
        assert error.__cause__.response.status_code == 400
        assert len(requests) == 1
    else:
        assert error.meta["response_id"] == "response-1"
        assert str(error) == f"understanding failed: {message}"
        assert len(requests) == 2
    api._create_file.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "method",
    [
        "_create_file",
        "_create_response_for_file",
        "_create_response_for_url",
        "_poll_response",
        "_uploads_init",
        "_uploads_status",
        "_uploads_put_part",
        "_uploads_complete",
    ],
)
@pytest.mark.parametrize("nested_error", [False, True])
async def test_http_errors_preserve_business_message(monkeypatch, tmp_path, method, nested_error):
    message = (
        "One or more parameters specified in the request are not valid. "
        "file too large (536870913 > 536870912), please use multipart upload"
    )
    body = {"message": message, "input": "private-input"}
    if nested_error:
        body = {
            "error": {
                "code": "InvalidParameter",
                "message": message,
                "internal": "private-internal",
            },
            "input": "private-input",
        }
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(400, json=body)

    api = _api_with_transport(monkeypatch, handler)
    source = tmp_path / "report.pdf"
    source.write_bytes(b"%PDF-fixture")
    arguments = {
        "_create_file": {"local_path": source},
        "_create_response_for_file": {"file_id": "file-1"},
        "_create_response_for_url": {"url": "https://example.test/a.pdf", "doc_type": "pdf"},
        "_poll_response": {"response_id": "response-1"},
        "_uploads_init": {"file_path": source, "file_name": source.name},
        "_uploads_status": {"upload_id": "upload-1", "object_key": "object-1"},
        "_uploads_put_part": {
            "upload_id": "upload-1",
            "object_key": "object-1",
            "part_number": 1,
            "data": b"part",
        },
        "_uploads_complete": {"upload_id": "upload-1", "object_key": "object-1", "parts": []},
    }

    with pytest.raises(httpx.HTTPStatusError) as exc_info:
        await getattr(api, method)(**arguments[method])

    assert len(requests) == 1
    assert exc_info.value.response.status_code == 400
    assert exc_info.value.request is requests[0]
    assert message in str(exc_info.value)
    assert "private-input" not in str(exc_info.value)
    assert "private-internal" not in str(exc_info.value)
    if nested_error:
        assert "InvalidParameter" in str(exc_info.value)


@pytest.mark.asyncio
async def test_response_http_error_preserves_param_and_type(monkeypatch):
    message = "One or more parameters specified in the request are not valid. request body is empty"
    body = {"error": {"code": "InvalidParameter", "message": message, "param": "", "type": ""}}
    api = _api_with_transport(monkeypatch, lambda _: httpx.Response(400, json=body))

    with pytest.raises(httpx.HTTPStatusError) as exc_info:
        await api._create_response_for_file(file_id="file-1")

    assert api._safe_error_summary(body) == body
    assert "InvalidParameter" in str(exc_info.value)
    assert message in str(exc_info.value)
    assert "'param': ''" in str(exc_info.value)
    assert "'type': ''" in str(exc_info.value)


@pytest.mark.asyncio
async def test_non_json_http_error_preserves_http_exception(monkeypatch):
    api = _api_with_transport(
        monkeypatch, lambda _: httpx.Response(502, text="<html>gateway</html>")
    )

    with pytest.raises(httpx.HTTPStatusError) as exc_info:
        await api._create_response_for_file(file_id="file-1")

    assert exc_info.value.response.status_code == 502


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["_create_response_for_file", "_poll_response"])
async def test_api_calls_do_not_retry_transient_http_error(monkeypatch, method):
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(503, json={"error": {"code": "unavailable", "message": "try later"}})

    api = _api_with_transport(monkeypatch, handler)
    arguments = (
        {"file_id": "file-1"}
        if method == "_create_response_for_file"
        else {"response_id": "response-1"}
    )
    with pytest.raises(httpx.HTTPStatusError, match="try later"):
        await getattr(api, method)(**arguments)
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_parse_http_failure_preserves_message_and_remote_ids(monkeypatch, tmp_path, caplog):
    requests = []

    def handler(request):
        requests.append(request)
        assert request.headers["Authorization"] == "Bearer test-key"
        if request.method == "POST":
            assert request.url.path == "/api/v3/responses"
            return httpx.Response(200, json={"id": "response-1"})
        return httpx.Response(403, json={"message": "credential test-key cannot access response"})

    api = _api_with_transport(monkeypatch, handler)
    with pytest.raises(UnderstandingAPIError, match="cannot access response") as exc_info:
        await api.parse(tmp_path / "removed.pdf", understanding_file_id="file-1")

    assert exc_info.value.meta["file_id"] == "file-1"
    assert exc_info.value.meta["response_id"] == "response-1"
    assert isinstance(exc_info.value.__cause__, httpx.HTTPStatusError)
    assert exc_info.value.__cause__.response.status_code == 403
    assert len(requests) == 2  # One submission and one denied poll; no fallback or resubmission.
    assert "test-key" not in str(exc_info.value)
    assert "test-key" not in caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "message",
    [
        "文件解析任务失败。",
        "文件解析任务失败：未生成可解析内容",
        "文件解析任务失败：empty parse result",
    ],
)
async def test_parse_failed_response_preserves_output_text(monkeypatch, tmp_path, message):
    body = {
        "id": "response-1",
        "status": "failed",
        "output": [
            {
                "type": "message",
                "role": "assistant",
                "status": "failed",
                "content": [{"type": "output_text", "text": message}],
            }
        ],
    }
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(200, json=body)

    api = _api_with_transport(monkeypatch, handler)
    api._create_file = AsyncMock(return_value={"id": "file-1"})
    api._create_response_for_file = AsyncMock(return_value={"id": "response-1"})
    api._download_zip = AsyncMock()
    source = tmp_path / "report.pdf"
    source.write_bytes(b"%PDF-fixture")

    with pytest.raises(UnderstandingAPIError, match=message) as exc_info:
        await api.parse(source)

    assert len(requests) == 1
    assert str(exc_info.value) == f"understanding failed: {message}"
    assert exc_info.value.meta["file_id"] == "file-1"
    assert exc_info.value.meta["response_id"] == "response-1"
    assert api._safe_error_summary(body) == {
        "id": "response-1",
        "status": "failed",
        "output_text": [message],
    }
    api._download_zip.assert_not_awaited()


@pytest.mark.parametrize(
    ("error", "message", "expected"),
    [
        ({"message": "upstream reason"}, "top-level reason", "upstream reason"),
        ({"message": " "}, "top-level reason", "top-level reason"),
        ({}, None, "first reason; second reason"),
    ],
)
def test_error_message_prefers_business_reason(error, message, expected):
    api = UnderstandingAPI.__new__(UnderstandingAPI)
    body = {
        "id": "response-1",
        "status": "failed",
        "error": error,
        "message": message,
        "output": [
            {
                "content": [
                    {"type": "output_text", "text": "first reason"},
                    {"type": "output_text", "text": "second reason"},
                ]
            }
        ],
    }
    assert api._error_message(body) == expected


@pytest.mark.parametrize(
    ("body", "expected"),
    [
        (None, "request failed"),
        ({"id": "response-1", "status": "failed"}, "request failed"),
        ({"error": {"code": "InvalidParameter"}}, "InvalidParameter"),
    ],
)
def test_error_message_fallback_does_not_include_remote_ids(body, expected):
    assert UnderstandingAPI.__new__(UnderstandingAPI)._error_message(body) == expected


def test_failed_response_summary_keeps_only_output_text():
    api = UnderstandingAPI.__new__(UnderstandingAPI)
    body = {
        "id": "response-1",
        "status": "failed",
        "input": "private-input",
        "output": [
            None,
            {"content": None},
            {"content": {"text": "private-content"}},
            {
                "content": [
                    None,
                    {"type": "output_text", "text": None},
                    {"type": "output_text", "text": " "},
                    {"type": "input_text", "text": "private-input"},
                    {"type": "zip_url", "zip_url": {"url": "https://private.test/?token=secret"}},
                    {"type": "output_text", "text": "first reason", "internal": "private"},
                ]
            },
            {"content": [{"type": "output_text", "text": "second reason"}]},
        ],
    }

    assert api._safe_error_summary(body) == {
        "id": "response-1",
        "status": "failed",
        "output_text": ["first reason", "second reason"],
    }


@pytest.mark.parametrize("status", ["in_progress", "completed"])
def test_non_failed_response_summary_does_not_include_output_text(status):
    api = UnderstandingAPI.__new__(UnderstandingAPI)
    body = {
        "id": "response-1",
        "status": status,
        "output": [{"content": [{"type": "output_text", "text": "private document content"}]}],
    }

    assert api._safe_error_summary(body) == {"id": "response-1", "status": status}


@pytest.mark.asyncio
async def test_create_response_for_url_appends_instruction_input_text(monkeypatch):
    instruction = "### 任务：视频智能切片\n步骤:\n1. 每个小片段60秒左右"
    api = _api_with_transport(monkeypatch, lambda _: httpx.Response(200, json={"id": "r"}))
    api._submit_response = AsyncMock(return_value={"id": "response-1"})
    url = "https://content.example.test/clip.mp4"

    await api._create_response_for_url(
        url=url, doc_type="mp4", parse_options={}, instruction=instruction
    )

    payload = api._submit_response.await_args.args[0]
    assert payload["input"][0]["content"] == [
        {"type": "input_video", "video_url": url},
        {"type": "input_text", "text": instruction},
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("blank_instruction", ["", "   "])
async def test_create_response_for_url_blank_instruction_keeps_single_content(
    monkeypatch, blank_instruction
):
    api = _api_with_transport(monkeypatch, lambda _: httpx.Response(200, json={"id": "r"}))
    api._submit_response = AsyncMock(return_value={"id": "response-1"})
    url = "https://content.example.test/clip.mp4"

    await api._create_response_for_url(
        url=url, doc_type="mp4", parse_options={}, instruction=blank_instruction
    )

    payload = api._submit_response.await_args.args[0]
    assert payload["input"][0]["content"] == [{"type": "input_video", "video_url": url}]


@pytest.mark.asyncio
async def test_create_response_for_url_default_instruction_keeps_single_content(monkeypatch):
    api = _api_with_transport(monkeypatch, lambda _: httpx.Response(200, json={"id": "r"}))
    api._submit_response = AsyncMock(return_value={"id": "response-1"})
    url = "https://content.example.test/clip.mp3"

    await api._create_response_for_url(url=url, doc_type="mp3", parse_options={})

    payload = api._submit_response.await_args.args[0]
    assert payload["input"][0]["content"] == [{"type": "input_audio", "audio_url": url}]


@pytest.mark.asyncio
async def test_create_response_for_url_instruction_combines_with_lark_options(monkeypatch):
    instruction = "### 任务：文档解析"
    api = _api_with_transport(monkeypatch, lambda _: httpx.Response(200, json={"id": "r"}))
    api._submit_response = AsyncMock(return_value={"id": "response-1"})
    url = "https://example.larkoffice.com/base/token?table=tbl"

    await api._create_response_for_url(
        url=url,
        doc_type="bitable",
        lark_file={"user_access_token": "u-test"},
        parse_options={
            "enable_nested_import": True,
            "nested_depth": 3,
        },
        instruction=instruction,
    )

    payload = api._submit_response.await_args.args[0]
    assert payload["input"][0]["content"] == [
        {
            "type": "input_file",
            "file_url": url,
            "lark_file": {"user_access_token": "u-test"},
        },
        {"type": "input_text", "text": instruction},
    ]
    assert payload["enable_nested_import"] is True
    assert payload["nested_depth"] == 3


@pytest.mark.asyncio
async def test_submit_url_forwards_instruction_as_input_text(monkeypatch):
    instruction = "### 任务：视频智能切片"
    api = _api_with_transport(monkeypatch, lambda _: httpx.Response(200, json={"id": "r"}))
    api._submit_response = AsyncMock(return_value={"id": "response-1"})
    url = "https://content.example.test/clip.mp4"

    response_id = await api.submit_url(url, instruction=instruction)

    assert response_id == "response-1"
    payload = api._submit_response.await_args.args[0]
    assert payload["input"][0]["content"] == [
        {"type": "input_video", "video_url": url},
        {"type": "input_text", "text": instruction},
    ]


@pytest.mark.asyncio
async def test_create_response_for_url_without_parse_options(monkeypatch):
    api = _api_with_transport(monkeypatch, lambda _: httpx.Response(200, json={"id": "r"}))
    api._submit_response = AsyncMock(return_value={"id": "response-1"})
    url = "https://content.example.test/clip.mp4"

    await api._create_response_for_url(url=url, doc_type="mp4")

    payload = api._submit_response.await_args.args[0]
    assert payload["input"][0]["content"] == [{"type": "input_video", "video_url": url}]


@pytest.mark.asyncio
async def test_create_response_for_file_appends_instruction_input_text(monkeypatch):
    instruction = "### 任务：视频智能切片\n步骤:\n1. 每个小片段60秒左右"
    api = _api_with_transport(monkeypatch, lambda _: httpx.Response(200, json={"id": "r"}))
    api._submit_response = AsyncMock(return_value={"id": "response-1"})

    await api._create_response_for_file(file_id="file-1", instruction=instruction)

    payload = api._submit_response.await_args.args[0]
    assert payload["input"][0]["content"] == [
        {"type": "file", "file": {"file_id": "file-1"}},
        {"type": "input_text", "text": instruction},
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("blank_instruction", ["", "   "])
async def test_create_response_for_file_blank_instruction_keeps_single_content(
    monkeypatch, blank_instruction
):
    api = _api_with_transport(monkeypatch, lambda _: httpx.Response(200, json={"id": "r"}))
    api._submit_response = AsyncMock(return_value={"id": "response-1"})

    await api._create_response_for_file(file_id="file-1", instruction=blank_instruction)

    payload = api._submit_response.await_args.args[0]
    assert payload["input"][0]["content"] == [
        {"type": "file", "file": {"file_id": "file-1"}}
    ]


@pytest.mark.asyncio
async def test_create_response_for_file_default_instruction_keeps_single_content(monkeypatch):
    api = _api_with_transport(monkeypatch, lambda _: httpx.Response(200, json={"id": "r"}))
    api._submit_response = AsyncMock(return_value={"id": "response-1"})

    await api._create_response_for_file(file_id="file-1")

    payload = api._submit_response.await_args.args[0]
    assert payload["input"][0]["content"] == [
        {"type": "file", "file": {"file_id": "file-1"}}
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("entry_point", ["api", "router", "router_resource"])
@pytest.mark.parametrize("instruction", ["", "   ", "### 任务：视频智能切片"])
async def test_submit_file_forwards_instruction_as_input_text(
    monkeypatch, tmp_path, entry_point, instruction
):
    api = _api_with_transport(monkeypatch, lambda _: httpx.Response(200, json={"id": "r"}))
    api.upload_file = AsyncMock(return_value="file-1")
    api._submit_response = AsyncMock(return_value={"id": "response-1"})
    source = tmp_path / "clip.mp4"
    source.write_bytes(b"fake-video")

    if entry_point == "api":
        response_id = await api.submit_file(source, instruction=instruction)
    else:
        router = ParserRouter(parser_registry=object())
        router._understanding_api = api
        if entry_point == "router_resource":
            source = LocalResource(
                path=source,
                source_type=SourceType.HTTP,
                original_source="https://content.example.test/clip.mp4",
                meta={"resolved_name": "clip.mp4", "resolved_extension": ".mp4"},
            )
        response_id = await router.submit(source, instruction=instruction)

    assert response_id == "response-1"
    payload = api._submit_response.await_args.args[0]
    expected = [{"type": "file", "file": {"file_id": "file-1"}}]
    if instruction.strip():
        expected.append({"type": "input_text", "text": instruction})
    assert payload["input"][0]["content"] == expected
