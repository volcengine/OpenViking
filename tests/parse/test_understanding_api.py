import asyncio
import io
import json
import zipfile
from contextlib import AbstractContextManager, nullcontext
from email.parser import BytesParser
from email.policy import default
from unittest.mock import AsyncMock

import httpx
import pytest

from openviking.config.binding import manager_over_source
from openviking.config.parser_api import get_effective_parser_api_config
from openviking.config.source import MemoryConfigSource
from openviking.observability.context import (
    bind_root_observability_context,
    reset_root_observability_context,
)
from openviking.observability.events import register_event_subscriber, unregister_event_subscriber
from openviking.observability.reporting import runtime
from openviking.observability.reporting.fact_context import bind_memory_batch, bind_memory_type
from openviking.observability.reporting.token_sources import bind_dashboard_token_source_type
from openviking.parse.accessors.base import LocalResource, SourceType
from openviking.parse.output import LocalParseOutputStore
from openviking.parse.parser_router import ParserRouter
from openviking.parse.understanding_api import (
    PREPARED_FILE_ID_ARG,
    UnderstandingAPI,
    UnderstandingAPIError,
)
from openviking.server.config import EventReportingConfig
from openviking.server.identity import RequestContext, Role
from openviking.service.task.work_index import bind_task_context
from openviking.telemetry.span_models import RootSpanAttributes
from openviking.utils.media_processor import UnifiedResourceProcessor
from openviking.utils.resource_processor import ResourceProcessor
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.open_viking_config import OpenVikingConfig


@pytest.mark.asyncio
@pytest.mark.parametrize("entry_point", ["parse", "submit", "upload_file"])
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
    filename,
    content,
    original_source,
    resolved_extension,
    source_format,
):
    source_name = "export"
    uploaded_names = []
    uploaded_content = []
    monkeypatch.setenv("OV_RESOURCE_ID", "kb-upload")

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
async def test_upload_file_validates_input_and_returns_file_id(monkeypatch, tmp_path):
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
    source = tmp_path / "download.pdf"
    source.write_bytes(b"%PDF-1.7")

    def handler(request):
        assert "X-OpenViking-Resource-Id" not in request.headers
        assert b'filename="download.pdf"' in request.content
        assert source.read_bytes() in request.content
        return httpx.Response(200, json={"id": "file-1"})

    api = _api_with_transport(monkeypatch, handler)

    file_id = await api.upload_file(source)

    assert file_id == "file-1"


@pytest.mark.asyncio
async def test_parse_prepared_file_id_creates_response_and_polls(monkeypatch, tmp_path):
    """Prepared work survives source cleanup and key rotation without resubmission."""
    monkeypatch.setenv("OV_RESOURCE_ID", "kb-shared")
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
        assert request.headers["X-OpenViking-Resource-Id"] == "kb-shared"
        owner = {"Bearer key-a": "a", "Bearer rotated-a": "a", "Bearer legacy-key": "b"}[auth]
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
    file_ids = await asyncio.gather(
        *[processor.upload_understanding_file(source, ctx=ctx) for ctx in contexts]
    )
    assert file_ids == ["file-a", "file-b"]
    source.unlink()
    store = LocalParseOutputStore(str(tmp_path / "artifacts"))
    router = ParserRouter(object())
    configs = [await get_effective_parser_api_config(manager, ctx.account_id) for ctx in contexts]
    results = await asyncio.gather(
        *[
            router.parse(
                source,
                parser_backend="understanding",
                parser_api_config=config,
                understanding_file_id=file_id,
                resolved_extension=".pdf",
                parse_output_store=store,
            )
            for file_id, config in zip(file_ids, configs, strict=True)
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
            router.parse(
                source,
                parser_backend="understanding",
                parser_api_config=config,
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
@pytest.mark.parametrize(
    ("task_type", "expected_purpose"),
    [
        ("add_resource", "resource_parse"),
        ("connector_import", "connector_import"),
        ("session_commit", "memory_extract"),
        ("compile", "compile"),
        ("rule_compile", "rule_compile"),
        ("", "other"),
    ],
)
async def test_completed_understanding_usage_is_reported_separately_from_calls(
    monkeypatch, tmp_path, task_type, expected_purpose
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
        with bind_task_context("task-1", "space", "member", task_type=task_type):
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
    assert call["usage_purpose"] == expected_purpose
    assert shared_events[0].payload["usage_purpose"] == expected_purpose
    assert "total_tokens" not in call
    assert usage == replay
    assert usage["event_name"] == "understanding_parse_usage"
    assert usage["usage_purpose"] == expected_purpose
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
@pytest.mark.parametrize(
    ("identity_case", "expected_request_id"),
    [
        ("absent", None),
        ("matching", "resource-request"),
        ("stale", ""),
        ("stale_queue", ""),
        ("stale_task", None),
        ("stale_member_task", None),
        ("stale_task_matching_root", "resource-request"),
        ("stale_memory_batch", None),
    ],
)
@pytest.mark.parametrize("failed", [False, True])
async def test_resource_submit_reports_usage_before_task_creation(
    monkeypatch, tmp_path, identity_case, expected_request_id, failed
):
    response = {
        "id": "early-response",
        "status": "failed" if failed else "completed",
        "updated_at": 1796745600,
        "usage": {"status": "complete", "total_tokens": 42},
    }
    if failed:
        response["error"] = {"code": "ParseFailed", "message": "document parse failed"}
    requests = []

    def handler(request):
        requests.append(request.method)
        return httpx.Response(400 if failed else 200, json=response)

    parser = _api_with_transport(monkeypatch, handler)
    router = ParserRouter(parser_registry=object())
    router._understanding_api = parser
    monkeypatch.setattr(router, "should_use_understanding_api", lambda *_args, **_kwargs: True)
    processor = ResourceProcessor(object())
    media_processor = UnifiedResourceProcessor(vlm_processor=object())
    media_processor._parser_router = router
    processor._media_processor = media_processor
    ctx = RequestContext(user=UserIdentifier("resource-space", "resource-member"), role=Role.USER)
    log = tmp_path / "dashboard.jsonl"
    config = EventReportingConfig(
        enabled=True,
        file_log={"path": str(log)},
        telemetry={
            "deployment": {"account_id": "cloud", "resource_id": "library", "region": "test"}
        },
    )
    reporter = await runtime.start_reporting(config)
    assert reporter is not None
    root_token = None
    if identity_case in {"matching", "stale", "stale_queue", "stale_task_matching_root"}:
        matching_root = identity_case in {"matching", "stale_task_matching_root"}
        root = RootSpanAttributes(
            http_method="QUEUE" if identity_case == "stale_queue" else "POST",
            http_route=(
                "/queuefs/session_commit" if identity_case == "stale_queue" else "/api/v1/resources"
            ),
            request_id="resource-request",
            account_id=ctx.account_id if matching_root else "old-space",
            user_id=ctx.user.user_id if matching_root else "old-user",
        )
        root_token = bind_root_observability_context(root)
    task_scope: AbstractContextManager[None] = nullcontext()
    if identity_case in {"stale_task", "stale_member_task", "stale_task_matching_root"}:
        task_scope = bind_task_context(
            "previous-task",
            ctx.account_id if identity_case == "stale_member_task" else "old-space",
            "old-user",
            task_type="session_commit",
        )
    elif identity_case == "stale_memory_batch":
        old_ctx = RequestContext(user=UserIdentifier("old-space", "old-user"), role=Role.USER)
        task_scope = bind_memory_batch(old_ctx, ["previous-commit"])
    source_scope = bind_dashboard_token_source_type(
        "session_commit" if identity_case.startswith("stale") else None
    )
    try:
        with task_scope, source_scope:
            if failed:
                with pytest.raises(
                    httpx.HTTPStatusError, match="document parse failed"
                ) as exc_info:
                    await processor.submit_understanding("https://example.test/report.pdf", ctx=ctx)
                assert exc_info.value.response.status_code == 400
            else:
                assert (
                    await processor.submit_understanding("https://example.test/report.pdf", ctx=ctx)
                    == "early-response"
                )
        await asyncio.to_thread(reporter.flush)
        submission_events = [json.loads(line) for line in log.read_text().splitlines()]
        usage = next(
            event
            for event in submission_events
            if event["event_name"] == "understanding_parse_usage"
        )
        call = next(
            event for event in submission_events if event["event_name"] == "understanding_call"
        )
        assert len(submission_events) == 2
        assert usage["total_tokens"] == 42
        assert usage["timestamp"] == 1796745600000
        for event in (usage, call):
            assert event["usage_purpose"] == "resource_parse"
            assert event["ov_account_id"] == ctx.account_id
            assert event["ov_user_id"] == ctx.user.user_id
            assert not event.get("task_id")
            assert not event.get("source_task_ids")
            assert event["request_id"] == expected_request_id
            assert event["source_type"] == "add_resource"
        if root_token is not None:
            reset_root_observability_context(root_token)
            root_token = None
        if not failed:
            with bind_task_context(
                "queued-task", ctx.account_id, ctx.user.user_id, task_type="add_resource"
            ):
                assert await parser._poll_response(response_id="early-response") == response
    finally:
        if root_token is not None:
            reset_root_observability_context(root_token)
        await runtime.stop_reporting()

    events = [json.loads(line) for line in log.read_text().splitlines()]
    usage_events = [event for event in events if event["event_name"] == "understanding_parse_usage"]
    assert requests == (["POST"] if failed else ["POST", "GET"])
    assert len(usage_events) == (1 if failed else 2)
    if not failed:
        assert usage_events[0]["event_id"] == usage_events[1]["event_id"]
        assert usage_events[0]["total_tokens"] == usage_events[1]["total_tokens"] == 42
        assert usage_events[1]["task_id"] == "queued-task"
        assert usage_events[1]["usage_purpose"] == "resource_parse"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("stage", "http_status", "status", "api_error", "error_type", "error_prefix"),
    [
        ("poll", 200, "failed", False, RuntimeError, "understanding failed:"),
        ("poll", 200, "failed", True, RuntimeError, "responses api error:"),
        ("poll", 200, None, True, RuntimeError, "responses api error:"),
        ("poll", 400, "failed", True, httpx.HTTPStatusError, "responses api error:"),
        ("submit", 400, "failed", True, httpx.HTTPStatusError, "responses api error:"),
    ],
)
@pytest.mark.parametrize(
    ("usage", "expected_tokens"),
    [
        ({"status": "complete", "total_tokens": 42}, 42),
        ({"status": "complete", "total_tokens": 0}, 0),
        ({"status": "unavailable", "total_tokens": None}, None),
        (None, None),
    ],
)
async def test_failed_understanding_reports_final_usage_and_preserves_error(
    monkeypatch,
    tmp_path,
    stage,
    http_status,
    status,
    api_error,
    error_type,
    error_prefix,
    usage,
    expected_tokens,
):
    response = {
        "id": "failed-response",
        "updated_at": 1796745600,
        "usage": usage,
    }
    if status is not None:
        response["status"] = status
    if api_error:
        response["error"] = {"code": "ParseFailed", "message": "document parse failed"}
    else:
        response["output"] = [
            {"content": [{"type": "output_text", "text": "document parse failed"}]}
        ]

    parser = _api_with_transport(monkeypatch, lambda _: httpx.Response(http_status, json=response))
    log = tmp_path / "dashboard.jsonl"
    config = EventReportingConfig(
        enabled=True,
        file_log={"path": str(log)},
        telemetry={
            "deployment": {"account_id": "cloud", "resource_id": "library", "region": "test"}
        },
    )
    assert await runtime.start_reporting(config) is not None
    try:
        with bind_task_context("resource-task", "space", "member", task_type="add_resource"):
            with pytest.raises(error_type, match="document parse failed") as exc_info:
                if stage == "submit":
                    await parser._create_response_for_file(file_id="file-1")
                else:
                    await parser._poll_response(response_id="failed-response")
            assert str(exc_info.value).startswith(error_prefix)
            if http_status != 200:
                assert exc_info.value.response.status_code == http_status
    finally:
        await runtime.stop_reporting()

    events = [json.loads(line) for line in log.read_text().splitlines()]
    usage_events = [event for event in events if event["event_name"] == "understanding_parse_usage"]
    if expected_tokens is None:
        assert not usage_events
    else:
        assert len(usage_events) == 1
        event = usage_events[0]
        assert event["response_id"] == "failed-response"
        assert event["total_tokens"] == expected_tokens
        assert event["usage_purpose"] == "resource_parse"
        assert event["task_id"] == "resource-task"
        assert event["timestamp"] == 1796745600000
    assert sum(event["event_name"] == "understanding_call" for event in events) == (
        1 if stage == "submit" else 0
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("task_ids", "memory_task_id", "expected_task_id", "expected_source_ids"),
    [
        (["commit-1"], None, "commit-1", ["commit-1"]),
        (["commit-2", "commit-1"], None, "", ["commit-1", "commit-2"]),
        (["commit-2", "commit-1"], "commit-2", "commit-2", ["commit-2"]),
    ],
)
@pytest.mark.parametrize("stale_task", [False, True])
async def test_understanding_usage_uses_memory_batch_context(
    monkeypatch,
    tmp_path,
    task_ids,
    memory_task_id,
    expected_task_id,
    expected_source_ids,
    stale_task,
):
    response = {
        "id": "memory-response",
        "status": "completed",
        "updated_at": 1796745600,
        "usage": {"status": "complete", "total_tokens": 42},
    }

    def handler(request):
        body = {"id": response["id"]} if request.method == "POST" else response
        return httpx.Response(200, json=body)

    parser = _api_with_transport(monkeypatch, handler)
    log = tmp_path / "dashboard.jsonl"
    config = EventReportingConfig(
        enabled=True,
        file_log={"path": str(log)},
        telemetry={
            "deployment": {"account_id": "cloud", "resource_id": "library", "region": "test"}
        },
    )
    assert await runtime.start_reporting(config) is not None
    ctx = RequestContext(user=UserIdentifier("memory-space", "memory-member"), role=Role.USER)
    task_context = (
        bind_task_context("stale-task", "old-space", "old-user", task_type="add_resource")
        if stale_task
        else nullcontext()
    )
    try:
        with (
            task_context,
            bind_memory_batch(ctx, task_ids),
            bind_memory_type("profile", task_id=memory_task_id),
        ):
            await parser._create_response_for_file(file_id="file-1")
            assert await parser._poll_response(response_id="memory-response") == response
    finally:
        await runtime.stop_reporting()

    call, usage = [json.loads(line) for line in log.read_text().splitlines()]
    assert call["event_name"] == "understanding_call"
    assert usage["event_name"] == "understanding_parse_usage"
    assert call["usage_purpose"] == "memory_extract"
    assert usage["usage_purpose"] == "memory_extract"
    assert usage["total_tokens"] == 42
    for event in (call, usage):
        assert event["ov_account_id"] == "memory-space"
        assert event["ov_user_id"] == "memory-member"
        assert event["task_type"] == "session_commit"
        assert event["task_id"] == expected_task_id
        assert event["request_id"] == expected_task_id
        assert event["source_task_ids"] == expected_source_ids


@pytest.mark.asyncio
@pytest.mark.parametrize("status", ["completed", "failed"])
async def test_understanding_reporting_failure_does_not_change_parse_result(monkeypatch, status):
    response = {
        "id": "response-1",
        "status": status,
        "updated_at": 1796745600,
        "usage": {"status": "complete", "total_tokens": 42},
        "output": [{"content": [{"type": "output_text", "text": "parse failed"}]}],
    }
    parser = _api_with_transport(monkeypatch, lambda _: httpx.Response(200, json=response))

    def failing_report(*args):
        raise RuntimeError("reporting unavailable")

    monkeypatch.setattr(runtime, "report_understanding_usage", failing_report)
    if status == "completed":
        assert await parser._poll_response(response_id="response-1") == response
    else:
        with pytest.raises(RuntimeError, match="understanding failed: parse failed"):
            await parser._poll_response(response_id="response-1")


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
