import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.parse.accessors.base import LocalResource, SourceType
from openviking.parse.accessors.feishu_accessor import FeishuAccessor
from openviking.parse.mode import ParseMode
from openviking.server.identity import RequestContext, Role
from openviking.service.resource import service as resource_service_module
from openviking.service.resource.service import ResourceService
from openviking.storage.queuefs import QueueManager
from openviking.storage.queuefs.add_resource_msg import AddResourceMsg
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.parser_config import FeishuConfig
from tests.parse.test_feishu_unified_import import _runtime_config_manager


@pytest.mark.asyncio
@pytest.mark.parametrize("instruction", ["", "保留文档中的所有表格"])
async def test_extensionless_remote_url_queues_frozen_understanding_route(
    monkeypatch,
    tmp_path,
    watch_vfs,
    instruction,
):
    """Queue understanding ingestion for extensionless remote URLs after prepare."""
    ctx = RequestContext(
        user=UserIdentifier("acct", "alice"),
        role=Role.USER,
        api_key="secret",
    )
    downloaded = tmp_path / "download.pdf"
    downloaded.write_bytes(b"%PDF-1.7")
    prepared = LocalResource(
        path=downloaded,
        source_type=SourceType.HTTP,
        original_source="https://example.com/download?id=1",
        meta={
            "resolved_extension": ".pdf",
            "original_filename": "manual.pdf",
        },
        is_temporary=True,
    )
    lock = {"lease_ref": "lock-1"}
    agfs = SimpleNamespace(
        pathlock_to_handoff=AsyncMock(return_value={"handle_id": "lock-1"}),
        pathlock_handoff=AsyncMock(),
        pathlock_release=AsyncMock(),
    )
    processor = SimpleNamespace(
        should_use_understanding_directly=lambda _source, **_kwargs: False,
        prepare_durable_source=AsyncMock(return_value=prepared),
        should_use_understanding_api=lambda resource: resource is prepared,
        submit_understanding=AsyncMock(return_value="response-1"),
        tree_builder=SimpleNamespace(
            resolve_target_uri=AsyncMock(
                return_value=(
                    "viking://resources/manual",
                    "viking://resources/manual",
                )
            )
        ),
        reserve_unique_candidate=AsyncMock(return_value=("viking://resources/manual", lock)),
        process_resource=AsyncMock(),
    )
    for name, operation in vars(agfs).items():
        monkeypatch.setattr(watch_vfs._async_agfs, name, operation)
    service = ResourceService(
        vikingdb=object(),
        viking_fs=watch_vfs,
        resource_processor=processor,
        skill_processor=object(),
    )
    service._connector_delegate = SimpleNamespace(should_delegate=lambda *_args, **_kwargs: False)
    tracker = SimpleNamespace(
        create=AsyncMock(
            return_value=SimpleNamespace(task_id="task-1", task_type="add_resource", meta={})
        ),
        patch_task=AsyncMock(),
        fail=AsyncMock(),
    )
    queue_manager = SimpleNamespace(enqueue=AsyncMock())
    monkeypatch.setattr(resource_service_module, "is_git_repo_url", lambda _path: False)
    monkeypatch.setattr(
        "openviking.service.task.tracker.get_task_tracker",
        lambda: tracker,
    )
    monkeypatch.setattr(
        "openviking.storage.queuefs.get_queue_manager",
        lambda: queue_manager,
    )

    with pytest.raises(InvalidArgumentError, match="args cannot contain"):
        await service.add_resource(
            path="https://example.com/download?id=1",
            ctx=ctx,
            to="viking://resources/manual",
            args={"parser_api_config": {"api_key": "caller-key"}},
        )

    result = await service.add_resource(
        path="https://example.com/download?id=1",
        ctx=ctx,
        instruction=instruction,
        to="viking://resources/manual",
        wait=False,
        allow_local_path_resolution=False,
    )

    assert result == {
        "status": "success",
        "root_uri": "viking://resources/manual",
        "task_id": "task-1",
        "source_path": "https://example.com/download?id=1",
    }
    _, message = queue_manager.enqueue.await_args.args
    assert queue_manager.enqueue.await_args.args[0] == QueueManager.EXTERNAL_PARSE
    queued = AddResourceMsg.from_dict(message)
    assert queued.account_id == ctx.account_id
    assert ctx.api_key not in json.dumps(message)
    assert "parser_backend" not in queued.args
    assert queued.args["resolved_extension"] == ".pdf"
    assert queued.understanding_response_id == "response-1"
    assert queued.instruction == instruction
    assert queued.source_name == "manual.pdf"
    assert not downloaded.exists()
    processor.submit_understanding.assert_awaited_once_with(
        prepared, ctx=ctx, instruction=instruction, as_item=False
    )
    processor.process_resource.assert_not_awaited()
    agfs.pathlock_to_handoff.assert_awaited_once_with(lock)
    agfs.pathlock_handoff.assert_awaited_once_with(lock)


@pytest.mark.asyncio
@pytest.mark.parametrize("instruction", ["", "每个视频片段60秒左右"])
async def test_remote_mpeg_ts_url_queues_understanding_after_prepare(
    monkeypatch,
    tmp_path,
    watch_vfs,
    instruction,
):
    """Route MPEG-TS resources to understanding with video target resolution."""
    ctx = RequestContext(
        user=UserIdentifier("acct", "alice"),
        role=Role.USER,
        api_key="secret",
    )
    downloaded = tmp_path / "sample.ts"
    downloaded.write_bytes(b"downloaded video snapshot")
    prepared = LocalResource(
        path=downloaded,
        source_type=SourceType.HTTP,
        original_source="https://example.com/video/sample.ts?sign=1",
        meta={
            "resolved_extension": "mpegts",
            "original_filename": "sample.ts",
        },
        is_temporary=True,
    )
    lock = {"lease_ref": "lock-1"}
    agfs = SimpleNamespace(
        pathlock_to_handoff=AsyncMock(return_value={"handle_id": "lock-1"}),
        pathlock_handoff=AsyncMock(),
        pathlock_release=AsyncMock(),
    )
    resolve_target_uri = AsyncMock(
        return_value=(
            "viking://resources/video/sample",
            "viking://resources/video/sample",
        )
    )
    processor = SimpleNamespace(
        should_use_understanding_directly=lambda _source, **_kwargs: False,
        prepare_durable_source=AsyncMock(return_value=prepared),
        should_use_understanding_api=lambda resource: resource is prepared,
        submit_understanding=AsyncMock(return_value="response-1"),
        tree_builder=SimpleNamespace(resolve_target_uri=resolve_target_uri),
        reserve_unique_candidate=AsyncMock(return_value=("viking://resources/video/sample", lock)),
        process_resource=AsyncMock(),
    )
    for name, operation in vars(agfs).items():
        monkeypatch.setattr(watch_vfs._async_agfs, name, operation)
    service = ResourceService(
        vikingdb=object(),
        viking_fs=watch_vfs,
        resource_processor=processor,
        skill_processor=object(),
    )
    service._connector_delegate = SimpleNamespace(should_delegate=lambda *_args, **_kwargs: False)
    tracker = SimpleNamespace(
        create=AsyncMock(
            return_value=SimpleNamespace(task_id="task-1", task_type="add_resource", meta={})
        ),
        patch_task=AsyncMock(),
        fail=AsyncMock(),
    )
    queue_manager = SimpleNamespace(enqueue=AsyncMock())
    monkeypatch.setattr(resource_service_module, "is_git_repo_url", lambda _path: False)
    monkeypatch.setattr(
        "openviking.service.task.tracker.get_task_tracker",
        lambda: tracker,
    )
    monkeypatch.setattr(
        "openviking.storage.queuefs.get_queue_manager",
        lambda: queue_manager,
    )

    result = await service.add_resource(
        path="https://example.com/video/sample.ts?sign=1",
        ctx=ctx,
        instruction=instruction,
        wait=False,
        allow_local_path_resolution=False,
    )

    assert result == {
        "status": "success",
        "root_uri": "viking://resources/video/sample",
        "task_id": "task-1",
        "source_path": "https://example.com/video/sample.ts?sign=1",
    }
    processor.prepare_durable_source.assert_awaited_once()
    processor.process_resource.assert_not_awaited()
    processor.submit_understanding.assert_awaited_once_with(
        prepared, ctx=ctx, instruction=instruction, as_item=False
    )
    resolve_target_uri.assert_awaited_once()
    assert resolve_target_uri.await_args.kwargs["source_format"] == "video"
    _, message = queue_manager.enqueue.await_args.args
    assert queue_manager.enqueue.await_args.args[0] == QueueManager.EXTERNAL_PARSE
    queued = AddResourceMsg.from_dict(message)
    assert "parser_backend" not in queued.args
    assert queued.args["resolved_extension"] == "mpegts"
    assert queued.understanding_response_id == "response-1"
    assert queued.instruction == instruction
    assert queued.source_name == "sample.ts"
    assert not downloaded.exists()
    agfs.pathlock_to_handoff.assert_awaited_once_with(lock)
    agfs.pathlock_handoff.assert_awaited_once_with(lock)


@pytest.mark.asyncio
async def test_temp_uploaded_file_queues_external_parse_with_file_id(
    monkeypatch,
    tmp_path,
    watch_vfs,
):
    """Upload snapshots keep only the external file_id before entering ExternalParse."""
    ctx = RequestContext(
        user=UserIdentifier("acct", "alice"),
        role=Role.USER,
        api_key="secret",
    )
    uploaded = tmp_path / "audio.m4a"
    uploaded.write_bytes(b"audio bytes")
    prepared = LocalResource(
        path=uploaded,
        source_type=SourceType.LOCAL,
        original_source=str(uploaded),
        meta={
            "resolved_extension": ".m4a",
            "original_filename": "audio.m4a",
        },
        is_temporary=True,
    )
    lock = {"lease_ref": "lock-1"}
    agfs = SimpleNamespace(
        pathlock_to_handoff=AsyncMock(return_value={"handle_id": "lock-1"}),
        pathlock_handoff=AsyncMock(),
        pathlock_release=AsyncMock(),
    )
    processor = SimpleNamespace(
        should_use_understanding_directly=lambda _source, **_kwargs: False,
        prepare_durable_source=AsyncMock(return_value=prepared),
        should_use_understanding_api=lambda resource: resource is prepared,
        upload_understanding_file=AsyncMock(return_value="file-1"),
        submit_understanding=AsyncMock(side_effect=AssertionError("should not create response")),
        tree_builder=SimpleNamespace(
            resolve_target_uri=AsyncMock(
                return_value=(
                    "viking://resources/audio",
                    "viking://resources/audio",
                )
            )
        ),
        reserve_unique_candidate=AsyncMock(return_value=("viking://resources/audio", lock)),
        process_resource=AsyncMock(),
    )
    for name, operation in vars(agfs).items():
        monkeypatch.setattr(watch_vfs._async_agfs, name, operation)
    service = ResourceService(
        vikingdb=object(),
        viking_fs=watch_vfs,
        resource_processor=processor,
        skill_processor=object(),
    )
    service._connector_delegate = SimpleNamespace(should_delegate=lambda *_args, **_kwargs: False)
    tracker = SimpleNamespace(
        create=AsyncMock(
            return_value=SimpleNamespace(task_id="task-1", task_type="add_resource", meta={})
        ),
        patch_task=AsyncMock(),
        fail=AsyncMock(),
    )
    queue_manager = SimpleNamespace(enqueue=AsyncMock())
    monkeypatch.setattr(resource_service_module, "is_git_repo_url", lambda _path: False)
    monkeypatch.setattr(
        "openviking.service.task.tracker.get_task_tracker",
        lambda: tracker,
    )
    monkeypatch.setattr(
        "openviking.storage.queuefs.get_queue_manager",
        lambda: queue_manager,
    )

    result = await service.add_resource(
        path=str(uploaded),
        ctx=ctx,
        to="viking://resources/audio",
        wait=False,
        allow_local_path_resolution=True,
        internal_task=True,
        temp_file_id="upload_audio.m4a",
    )

    assert result == {
        "status": "success",
        "root_uri": "viking://resources/audio",
        "task_id": "task-1",
        "source_path": "audio.m4a",
    }
    _, message = queue_manager.enqueue.await_args.args
    assert queue_manager.enqueue.await_args.args[0] == QueueManager.EXTERNAL_PARSE
    queued = AddResourceMsg.from_dict(message)
    assert queued.account_id == ctx.account_id
    assert ctx.api_key not in json.dumps(message)
    assert queued.understanding_file_id == "file-1"
    assert queued.understanding_response_id is None
    assert queued.staged_source is None
    assert queued.internal_task is True
    assert queued.path == "audio.m4a"
    assert queued.source_name == "audio.m4a"
    assert not uploaded.exists()
    processor.upload_understanding_file.assert_awaited_once_with(prepared, ctx=ctx)
    processor.submit_understanding.assert_not_called()
    processor.process_resource.assert_not_awaited()
    agfs.pathlock_to_handoff.assert_awaited_once_with(lock)
    agfs.pathlock_handoff.assert_awaited_once_with(lock)


@pytest.mark.asyncio
async def test_background_directory_keeps_extension_routing(monkeypatch, tmp_path):
    from openviking.parse.base import NodeType, ResourceNode, create_parse_result
    from openviking.parse.parsers.base_parser import BaseParser
    from openviking.parse.parsers.directory import DirectoryParser
    from openviking.parse.parsers.pdf import PDFParser
    from openviking.parse.understanding_api import UnderstandingAPI
    from openviking.utils.media_processor import UnifiedResourceProcessor
    from tests.parse.test_add_directory import FakeVikingFS
    from tests.parse.test_directory_understanding_routing import _configure_understanding

    _configure_understanding(monkeypatch, ["pdf"])
    (tmp_path / "paper.pdf").write_bytes(b"%PDF-1.7")
    prepared = LocalResource(tmp_path, SourceType.LOCAL, str(tmp_path), is_temporary=False)
    fs = FakeVikingFS()
    service = ResourceService(viking_fs=fs)
    parsed = create_parse_result(
        root=ResourceNode(type=NodeType.ROOT, title="paper"),
        source_path=str(tmp_path / "paper.pdf"),
        source_format="pdf",
        parser_name="test",
    )
    parsed.temp_dir_path = "viking://temp/parsed"
    native_parse = AsyncMock(return_value=parsed)
    api_parse = AsyncMock(return_value=parsed)
    processor = UnifiedResourceProcessor(vlm_processor=object())

    async def execute(**kwargs):
        await processor.process(
            str(tmp_path),
            prepared_resource=kwargs["prepared_resource"],
            parser_backend=kwargs["parser_backend"],
        )
        return {"status": "success"}

    monkeypatch.setattr(service, "_execute_resource_ingestion", execute)
    monkeypatch.setattr(BaseParser, "_get_viking_fs", lambda self: fs)
    monkeypatch.setattr(
        "openviking.resource.staged_source.materialize_source", AsyncMock(return_value=prepared)
    )
    monkeypatch.setattr(PDFParser, "parse", native_parse)
    monkeypatch.setattr(UnderstandingAPI, "parse", api_parse)
    monkeypatch.setattr(DirectoryParser, "_merge_parser_result", AsyncMock())
    msg = AddResourceMsg(
        task_id="task-1",
        path=str(tmp_path),
        root_uri="viking://resources/directory",
        account_id="acct",
        user_id="alice",
        role="user",
        staged_source={
            "temp_uri": "viking://temp/staged",
            "source_uri": "viking://temp/staged/source/directory",
            "source_type": SourceType.LOCAL,
            "original_source": str(tmp_path),
            "meta": {},
        },
    )
    ctx = RequestContext(user=UserIdentifier("acct", "alice"), role=Role.USER)
    await service.execute_add_resource_job(
        msg, ctx=ctx, resource_lock=None, stage_callback=AsyncMock()
    )
    api_parse.assert_awaited_once()
    native_parse.assert_not_awaited()


def _make_feishu_policy_service(monkeypatch, config=None):
    monkeypatch.setattr("openviking.service.resource.service.is_git_repo_url", lambda _: False)
    return ResourceService(
        resource_processor=SimpleNamespace(
            should_use_understanding_directly=lambda *_a, **_k: False
        ),
        runtime_config_manager=_runtime_config_manager(config),
    )


async def _plan_feishu_source(service, options, path="https://example.feishu.cn/wiki/doc"):
    return await service._prepare_standard_source_plan(
        path=path,
        ctx=RequestContext(user=UserIdentifier("account", "user"), role=Role.USER),
        mode=ParseMode.DEFAULT,
        allow_local_path_resolution=False,
        processor_kwargs=options,
        watch_auth_state=None,
    )


@pytest.mark.parametrize("option", [{}, {"feishu_preflight": False}])
async def test_default_skips_remote_preflight_and_defers_wiki(monkeypatch, option):
    probe = AsyncMock(side_effect=AssertionError("unexpected preflight"))
    monkeypatch.setattr(FeishuAccessor, "preflight_source", probe)
    result = await _plan_feishu_source(_make_feishu_policy_service(monkeypatch), option)
    probe.assert_not_awaited()
    assert result.processor_args["_feishu_deferred_source"] is True
    assert result.source_identity.source_name is None
    assert result.defer_unnamed_target


async def test_enabled_preflight_fails_once_before_queueing(monkeypatch):
    probe = AsyncMock(side_effect=InvalidArgumentError("provider throttled"))
    monkeypatch.setattr(FeishuAccessor, "preflight_source", probe)
    with pytest.raises(InvalidArgumentError, match="throttled"):
        await _plan_feishu_source(
            _make_feishu_policy_service(monkeypatch), {"feishu_preflight": True}
        )
    probe.assert_awaited_once()


@pytest.mark.parametrize("value", [None, 1, "true"])
async def test_preflight_requires_a_boolean(monkeypatch, value):
    service = _make_feishu_policy_service(monkeypatch)
    with pytest.raises(InvalidArgumentError, match="feishu_preflight"):
        await service._normalize_add_resource_args(
            {"feishu_preflight": value},
            ctx=RequestContext(user=UserIdentifier("account", "user"), role=Role.USER),
            watch_interval=0,
        )


@pytest.mark.parametrize(
    "options,expected",
    [
        ({"feishu_access_token": "token"}, None),
        ({"lark_file": {"tenant_access_token": "tenant"}}, None),
    ],
)
async def test_explicit_tokens_do_not_receive_adaptive_proof(monkeypatch, options, expected):
    config = FeishuConfig(app_id="configured-app", app_secret="secret")
    result = await _plan_feishu_source(
        _make_feishu_policy_service(monkeypatch, config),
        options,
        "https://example.feishu.cn/docx/doc",
    )
    assert result.task_auth.get("feishu_default_app") == expected
    assert "feishu_default_app" not in result.processor_args
    assert "token" not in str(result.processor_args)
    assert "tenant" not in str(result.processor_args)


async def test_environment_default_application_is_marked(monkeypatch):
    monkeypatch.setenv("FEISHU_APP_ID", "environment-app")
    monkeypatch.setenv("FEISHU_APP_SECRET", "secret")
    result = await _plan_feishu_source(
        _make_feishu_policy_service(monkeypatch), {}, "https://example.feishu.cn/docx/doc"
    )
    assert result.task_auth["feishu_default_app"] == "environment-app"


@pytest.mark.parametrize(
    "selected,expected",
    [(None, "app-a"), ("app-a", "app-a"), ("app-b", "app-b"), ("outside", None)],
)
async def test_configured_application_list_controls_adaptive_membership(
    monkeypatch, selected, expected
):
    config = FeishuConfig(app_id=["app-a", "app-b"], app_secret="default-secret")
    if selected:
        monkeypatch.setattr(
            "openviking.parse.accessors.feishu_auth.application_auth_state_for_request",
            lambda **_: {
                "provider": "feishu_application",
                "app_id": selected,
                "auth_source": "client_assertion",
            },
        )
    options = {"feishu_app_id": selected} if selected else {}
    result = await _plan_feishu_source(
        _make_feishu_policy_service(monkeypatch, config),
        options,
        "https://example.feishu.cn/docx/doc",
    )
    assert result.task_auth.get("feishu_default_app") == expected
    assert "feishu_default_app" not in result.processor_args
    if selected:
        assert result.task_auth["app_id"] == selected
        assert "feishu_app_id" not in result.processor_args


async def test_normalized_request_application_gets_its_configured_bucket(monkeypatch):
    from openviking.parse.accessors import feishu_auth

    binding = feishu_auth.FeishuClientAssertionBinding(
        SimpleNamespace(retrieve_token=lambda _: SimpleNamespace(value="assertion")), "runtime"
    )
    monkeypatch.setattr(feishu_auth, "_provider_factory", lambda _: binding)
    result = await _plan_feishu_source(
        _make_feishu_policy_service(monkeypatch, FeishuConfig(app_id=["app-a", "app-b"])),
        {"feishu_app_id": " app-b "},
    )
    assert result.task_auth["app_id"] == "app-b"
    assert result.task_auth["feishu_default_app"] == "app-b"


def test_listed_application_identity_is_accepted_and_removed_identity_is_rejected(monkeypatch):
    from openviking.parse.accessors import feishu_auth
    from openviking.parse.accessors.feishu_retry import (
        feishu_execution_scope,
        feishu_identity_scope,
    )

    binding = feishu_auth.FeishuClientAssertionBinding(
        SimpleNamespace(retrieve_token=lambda _: SimpleNamespace(value="assertion")), "runtime"
    )
    monkeypatch.setattr(feishu_auth, "_provider_factory", lambda _: binding)
    config = FeishuConfig(app_id=["app-a", "app-b"])
    accessor = FeishuAccessor()._new_operation(
        "https://example.feishu.cn/docx/doc", config=config, auth_options={"feishu_app_id": "app-b"}
    )
    with feishu_execution_scope(), feishu_identity_scope("app-b"):
        assert accessor._adaptive_identity() == {"domain": config.domain, "app_id": "app-b"}
        config.app_id = ["app-a"]
        assert accessor._adaptive_identity() == {}


async def test_explicit_tenant_identity_is_restored_privately(monkeypatch):
    service = _make_feishu_policy_service(monkeypatch)
    result = await _plan_feishu_source(service, {"lark_file": {"tenant_access_token": "tenant"}})
    restored, _ = service._restore_source_task_auth(
        SimpleNamespace(watch_interval=0, skip_watch_management=False), result.task_auth
    )
    assert restored["lark_file"] == {"tenant_access_token": "tenant"}
    assert "tenant" not in str(result.processor_args)


def test_explicit_user_lark_keeps_watch_refresh_credentials():
    state = {
        "provider": "feishu",
        "access_token": "user-token",
        "refresh_token": "refresh",
        "app_id": "app",
        "lark_file": {"user_access_token": "user-token"},
    }
    msg = SimpleNamespace(
        watch_interval=30,
        skip_watch_management=False,
        understanding_response_id=None,
        understanding_file_id=None,
    )
    restored, watch = ResourceService()._restore_source_task_auth(msg, state)
    assert restored["lark_file"] == {"user_access_token": "user-token"}
    assert watch["refresh_token"] == "refresh"


@pytest.mark.parametrize(
    "key", ["feishu_default_app", "_feishu_deferred_source", "_feishu_prepared_source"]
)
async def test_request_cannot_forge_internal_policy(monkeypatch, key):
    with pytest.raises(InvalidArgumentError):
        await _make_feishu_policy_service(monkeypatch)._normalize_add_resource_args(
            {key: True},
            ctx=RequestContext(user=UserIdentifier("account", "user"), role=Role.USER),
            watch_interval=0,
        )


async def test_deferred_wiki_uses_saved_response_without_another_lookup(monkeypatch):
    from openviking.storage.queuefs.add_resource_msg import AddResourceMsg
    from openviking.utils.media_processor import UnifiedResourceProcessor

    processor = UnifiedResourceProcessor(vlm_processor=object())
    parse = AsyncMock(return_value=object())
    processor._parser_router = SimpleNamespace(parse=parse)
    tracker = SimpleNamespace(
        get=AsyncMock(
            return_value=SimpleNamespace(
                meta={
                    "feishu_responses": {"url": "saved-response"},
                    "feishu_source_name": "Wiki custom title",
                }
            )
        ),
        patch_task=AsyncMock(),
    )
    monkeypatch.setattr("openviking.service.task.tracker.get_task_tracker", lambda: tracker)
    monkeypatch.setattr(
        FeishuAccessor,
        "preflight_source",
        AsyncMock(side_effect=AssertionError("already submitted")),
    )
    service = ResourceService(resource_processor=processor)

    async def ingest(*, path, **options):
        await processor.process(path, **options)
        return {"status": "success"}

    monkeypatch.setattr(service, "_execute_resource_ingestion", ingest)
    msg = AddResourceMsg(
        task_id="task",
        path="https://example.feishu.cn/wiki/doc",
        root_uri="viking://resources/wiki",
        account_id="account",
        user_id="user",
        role="user",
        args={"_feishu_deferred_source": True},
    )
    await service.execute_add_resource_job(
        msg,
        ctx=RequestContext(user=UserIdentifier("account", "user"), role=Role.USER),
        resource_lock=None,
        stage_callback=AsyncMock(),
        task_auth={},
    )
    assert parse.await_args.kwargs["understanding_response_id"] == "saved-response"
    assert parse.await_args.kwargs["source_name"] == "Wiki custom title"


async def test_wiki_url_response_is_checkpointed_before_next_processing(monkeypatch):
    from openviking.utils.media_processor import UnifiedResourceProcessor

    processor = UnifiedResourceProcessor(vlm_processor=object())
    parse = AsyncMock(return_value=object())
    processor._parser_router = SimpleNamespace(
        should_use_understanding_api=lambda *_: True,
        should_use_understanding_directly=lambda *_a, **_k: True,
        parse=parse,
    )
    probe = AsyncMock(
        return_value=SimpleNamespace(
            doc_type="docx", source_name="Guide", resolved_wiki=("docx", "doc", "Guide")
        )
    )
    monkeypatch.setattr(FeishuAccessor, "preflight_source", probe)
    saved, save = {}, AsyncMock()
    await processor.process("https://example.feishu.cn/wiki/doc", _feishu_checkpoint=(saved, save))
    callback = parse.await_args.kwargs["_response_checkpoint"]
    await callback("new-response")
    save.assert_awaited_once_with("url", "new-response", source_name="Guide")
