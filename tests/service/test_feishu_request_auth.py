"""Application credentials survive standard resource jobs without entering public args."""

from types import SimpleNamespace

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.service.resource_service import ResourceService
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.session.user_id import UserIdentifier


@pytest.mark.asyncio
async def test_app_id_only_is_allowed_for_normal_import():
    service = ResourceService()
    ctx = RequestContext(user=UserIdentifier("account", "user"), role=Role.USER)
    normalized = await service._normalize_add_resource_args(
        {"feishu_app_id": " request-app "}, watch_interval=0, ctx=ctx
    )
    assert normalized.processor_kwargs["feishu_app_id"] == "request-app"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args",
    [
        {"feishu_app_secret": " request-secret "},
        {"feishu_app_id": " request-app ", "feishu_app_secret": " request-secret "},
        {
            "feishu_access_token": " user-token ",
            "feishu_refresh_token": " refresh-token ",
            "feishu_app_id": " request-app ",
            "feishu_app_secret": " request-secret ",
        },
    ],
)
async def test_request_app_secret_is_rejected(args):
    service = ResourceService()
    ctx = RequestContext(user=UserIdentifier("account", "user"), role=Role.USER)
    with pytest.raises(InvalidArgumentError, match="feishu_app_secret is not supported"):
        await service._normalize_add_resource_args(args, watch_interval=30, ctx=ctx)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args",
    [
        {"feishu_app_secret": "secret"},
        {"feishu_app_id": ""},
        {"feishu_app_id": "app", "feishu_app_secret": ""},
    ],
)
async def test_application_request_rejects_incomplete_or_empty_credentials(args):
    service = ResourceService()
    ctx = RequestContext(user=UserIdentifier("account", "user"), role=Role.USER)
    with pytest.raises(InvalidArgumentError):
        await service._normalize_add_resource_args(args, watch_interval=0, ctx=ctx)


def test_application_job_restores_identity_from_private_state():
    service = ResourceService()
    msg = SimpleNamespace(watch_interval=30, skip_watch_management=False)
    state = {"provider": "feishu_application", "app_id": "app", "auth_source": "client_assertion"}
    args, watch_auth = service._restore_source_task_auth(msg, state)
    assert args == {"feishu_app_id": "app"}
    assert watch_auth == state
    assert service._sanitize_watch_processor_kwargs({**args, "feishu_app_secret": "secret"}) == {}


def test_application_job_restores_explicit_secret_only_privately():
    service = ResourceService()
    msg = SimpleNamespace(watch_interval=0, skip_watch_management=True)
    state = {
        "provider": "feishu_application",
        "app_id": "app",
        "app_secret": "secret",
        "auth_source": "app_secret",
    }
    args, watch_auth = service._restore_source_task_auth(msg, state)
    assert args == {"feishu_app_id": "app", "feishu_app_secret": "secret"}
    assert watch_auth is None


def test_native_job_restores_explicit_tenant_token():
    service = ResourceService()
    msg = SimpleNamespace(watch_interval=0, skip_watch_management=True)
    args, watch_auth = service._restore_source_task_auth(
        msg, {"provider": "feishu_tenant_token", "access_token": "tenant-token"}
    )
    assert args == {"lark_file": {"tenant_access_token": "tenant-token"}}
    assert watch_auth is None


@pytest.mark.asyncio
async def test_source_plan_keeps_application_identity_only_in_private_auth(monkeypatch):
    from unittest.mock import AsyncMock

    from openviking.parse.accessors import feishu_auth
    from openviking.parse.accessors.feishu_auth import FeishuClientAssertionBinding
    from openviking_cli.utils.config.parser_config import FeishuConfig

    monkeypatch.setattr("openviking.service.resource_service.is_git_repo_url", lambda _: False)
    selected = FeishuClientAssertionBinding(
        SimpleNamespace(retrieve_token=lambda aud: None), "runtime"
    )
    monkeypatch.setattr(feishu_auth, "_provider_factory", lambda _: selected)
    config = FeishuConfig(app_id="default-app", app_secret="default-secret")

    async def resolve_account(account_id, resolver):
        return resolver(
            SimpleNamespace(
                account=SimpleNamespace(feishu=None), cluster=SimpleNamespace(feishu=config)
            )
        )

    service = ResourceService(
        resource_processor=SimpleNamespace(
            should_use_understanding_directly=lambda *a, **kw: False
        ),
        runtime_config_manager=SimpleNamespace(resolve_account=resolve_account),
    )
    preflight = AsyncMock(
        return_value=SimpleNamespace(source_name="Guide", doc_type="docx", source_format="markdown")
    )
    monkeypatch.setattr(
        "openviking.parse.accessors.feishu_accessor.FeishuAccessor.preflight_source", preflight
    )
    ctx = RequestContext(user=UserIdentifier("account", "user"), role=Role.USER)
    plan = await service._prepare_standard_source_plan(
        path="https://example.feishu.cn/docx/guide",
        ctx=ctx,
        mode="default",
        allow_local_path_resolution=False,
        processor_kwargs={"feishu_app_id": "request-app"},
        watch_auth_state=None,
    )
    assert plan.task_auth == {
        "provider": "feishu_application",
        "app_id": "request-app",
        "auth_source": "client_assertion",
    }
    assert plan.processor_args == {}
    assert preflight.await_args.kwargs["feishu_app_id"] == "request-app"
    assert config.app_secret == "default-secret"


@pytest.mark.asyncio
async def test_watch_application_identity_reaches_next_import(monkeypatch):
    from unittest.mock import AsyncMock

    from openviking.resource.watch_manager import WatchManager
    from openviking.resource.watch_types import WatchTask

    manager = WatchManager.__new__(WatchManager)
    manager._resource_service = SimpleNamespace(
        refresh_resource=AsyncMock(return_value={"task_id": "next-task"})
    )
    manager._probe_git_checkpoint = AsyncMock(return_value=None)
    task = WatchTask(
        task_id="watch",
        path="https://example.feishu.cn/docx/guide",
        to_uri="viking://resources/guide",
        account_id="account",
        user_id="user",
        watch_interval=30,
        auth_state={
            "provider": "feishu_application",
            "app_id": "request-app",
            "auth_source": "client_assertion",
        },
    )
    await manager._submit_resource(SimpleNamespace(task=task), AsyncMock())
    assert (
        manager._resource_service.refresh_resource.await_args.kwargs["feishu_app_id"]
        == "request-app"
    )
