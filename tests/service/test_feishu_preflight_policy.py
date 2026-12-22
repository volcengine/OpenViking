# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.parse.accessors.feishu_accessor import FeishuAccessor
from openviking.parse.mode import ParseMode
from openviking.server.identity import RequestContext, Role
from openviking.service.resource.service import ResourceService
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.parser_config import FeishuConfig
from tests.parse.test_feishu_unified_import import _runtime_config_manager


def make_service(monkeypatch, config=None):
    monkeypatch.setattr("openviking.service.resource.service.is_git_repo_url", lambda _: False)
    return ResourceService(
        resource_processor=SimpleNamespace(
            should_use_understanding_directly=lambda *_a, **_k: False
        ),
        runtime_config_manager=_runtime_config_manager(config),
    )


async def plan(service, options, path="https://example.feishu.cn/wiki/doc"):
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
    result = await plan(make_service(monkeypatch), option)
    probe.assert_not_awaited()
    assert result.processor_args["_feishu_deferred_source"] is True
    assert result.source_identity.source_name is None
    assert result.defer_unnamed_target


async def test_enabled_preflight_fails_once_before_queueing(monkeypatch):
    probe = AsyncMock(side_effect=InvalidArgumentError("provider throttled"))
    monkeypatch.setattr(FeishuAccessor, "preflight_source", probe)
    with pytest.raises(InvalidArgumentError, match="throttled"):
        await plan(make_service(monkeypatch), {"feishu_preflight": True})
    probe.assert_awaited_once()


@pytest.mark.parametrize("value", [None, 0, 1, "true", "false"])
async def test_preflight_requires_a_boolean(monkeypatch, value):
    service = make_service(monkeypatch)
    with pytest.raises(InvalidArgumentError, match="feishu_preflight"):
        await service._normalize_add_resource_args(
            {"feishu_preflight": value},
            ctx=RequestContext(user=UserIdentifier("account", "user"), role=Role.USER),
            watch_interval=0,
        )


@pytest.mark.parametrize(
    "options,expected",
    [
        ({}, "configured-app"),
        ({"feishu_app_id": "configured-app"}, "configured-app"),
        ({"feishu_access_token": "token"}, None),
        ({"lark_file": {"tenant_access_token": "tenant"}}, None),
    ],
)
async def test_only_server_application_origin_is_marked(monkeypatch, options, expected):
    config = FeishuConfig(app_id="configured-app", app_secret="secret")
    if options.get("feishu_app_id"):
        monkeypatch.setattr(
            "openviking.parse.accessors.feishu_auth.application_auth_state_for_request",
            lambda **_: {
                "provider": "feishu_application",
                "app_id": "configured-app",
                "auth_source": "client_assertion",
            },
        )
    result = await plan(
        make_service(monkeypatch, config), options, "https://example.feishu.cn/docx/doc"
    )
    assert result.task_auth.get("feishu_default_app") == expected
    assert "feishu_default_app" not in result.processor_args
    assert "token" not in str(result.processor_args)
    assert "tenant" not in str(result.processor_args)


async def test_request_application_survives_queueing_without_adaptive_proof(monkeypatch):
    state = {
        "provider": "feishu_application",
        "app_id": "request-app",
        "auth_source": "client_assertion",
    }
    monkeypatch.setattr(
        "openviking.parse.accessors.feishu_auth.application_auth_state_for_request",
        lambda **_: dict(state),
    )
    result = await plan(make_service(monkeypatch), {"feishu_app_id": "request-app"})
    assert result.task_auth == state
    assert "feishu_app_id" not in result.processor_args


async def test_environment_default_application_is_marked(monkeypatch):
    monkeypatch.setenv("FEISHU_APP_ID", "environment-app")
    monkeypatch.setenv("FEISHU_APP_SECRET", "secret")
    result = await plan(make_service(monkeypatch), {}, "https://example.feishu.cn/docx/doc")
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
    result = await plan(
        make_service(monkeypatch, config), options, "https://example.feishu.cn/docx/doc"
    )
    assert result.task_auth.get("feishu_default_app") == expected
    assert "feishu_default_app" not in result.processor_args


async def test_normalized_request_application_gets_its_configured_bucket(monkeypatch):
    from openviking.parse.accessors import feishu_auth

    binding = feishu_auth.FeishuClientAssertionBinding(
        SimpleNamespace(retrieve_token=lambda _: SimpleNamespace(value="assertion")), "runtime"
    )
    monkeypatch.setattr(feishu_auth, "_provider_factory", lambda _: binding)
    result = await plan(
        make_service(monkeypatch, FeishuConfig(app_id=["app-a", "app-b"])),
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
    service = make_service(monkeypatch)
    result = await plan(service, {"lark_file": {"tenant_access_token": "tenant"}})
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
        await make_service(monkeypatch)._normalize_add_resource_args(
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
