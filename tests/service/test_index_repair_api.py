# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""HTTP authorization and tenant isolation of the aggregate-only repair API."""

from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI
from fastapi.responses import JSONResponse

from openviking.server.auth import get_request_context
from openviking.server.identity import RequestContext, Role
from openviking.server.routers import system
from openviking.service.index_repair_store import RepairRequirement
from openviking.service.index_repair_store_sqlite import SQLiteRepairStore
from openviking_cli.exceptions import PermissionDeniedError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.index_repair_config import IndexRepairConfig


@pytest.mark.parametrize("role", [Role.USER, Role.ADMIN, Role.ROOT])
@pytest.mark.parametrize("account", ["tenant-a", "tenant-b"])
async def test_summary_http_authorization_and_account_isolation(
    tmp_path, monkeypatch, role, account
):
    store = SQLiteRepairStore(params={"path": str(tmp_path / "repair.db")}, service_name="api")
    await store.load()
    try:
        for tenant, count in [("tenant-a", 1), ("tenant-b", 2)]:
            for index in range(count):
                await store.record_failure(
                    RepairRequirement(
                        tenant,
                        "",
                        f"viking://resources/private-{index}",
                        "embedding",
                        "2",
                        f"event-{index}",
                        {"secret": "source-body-not-for-api"},
                    )
                )
        app = FastAPI()
        app.state.api_key_manager = object()
        app.include_router(system.router)
        ctx = RequestContext(user=UserIdentifier(account, "owner"), role=role)
        app.dependency_overrides[get_request_context] = lambda: ctx
        monkeypatch.setattr(
            system,
            "get_service",
            lambda: SimpleNamespace(
                index_repair_store=store,
                _config=SimpleNamespace(index_repair=IndexRepairConfig()),
            ),
        )

        @app.exception_handler(PermissionDeniedError)
        async def denied(request, error):
            return JSONResponse(status_code=403, content={"error": "forbidden"})

        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://repair.test"
        ) as client:
            response = await client.get("/api/v1/system/index-repair/summary")
        if role is Role.USER:
            assert response.status_code == 403
        else:
            assert response.status_code == 200
            result = response.json()["result"]
            assert result["enabled"] is True
            assert result["semantic_repair_enabled"] is False
            assert result["backlog"]["pending"]["count"] == (1 if account == "tenant-a" else 2)
            assert "private-" not in response.text
            assert "source-body" not in response.text
    finally:
        await store.close()
