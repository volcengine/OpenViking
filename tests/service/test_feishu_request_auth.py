"""Application credentials survive standard resource jobs without entering public args."""

from types import SimpleNamespace

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.service.resource_service import ResourceService
from openviking_cli.session.user_id import UserIdentifier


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
