# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import time
from contextlib import nullcontext
from types import SimpleNamespace

import pytest

from openviking.parse.accessors.feishu_accessor import FeishuAccessor
from openviking.parse.accessors.feishu_retry import _registry, run_feishu_sync
from openviking.parse.accessors.feishu_session import FeishuApiSession


@pytest.fixture(autouse=True)
def isolated_server_configuration(tmp_path, monkeypatch):
    from openviking_cli.utils.config.open_viking_config import (
        OpenVikingConfig,
        OpenVikingConfigSingleton,
    )

    previous = OpenVikingConfigSingleton._instance
    # This test has no privacy settings; older local RAGFS artifacts lack the
    # unrelated matcher symbol required during server construction.
    monkeypatch.setattr("openviking.privacy.sanitizer.get_privacy_matcher_class", lambda: object)
    config = OpenVikingConfig.from_dict(
        {
            "enable_watch_scheduler": False,
            "vlm": {"provider": "openai", "model": "test-vlm", "api_key": "test-key"},
            "embedding": {
                "dense": {
                    "provider": "openai",
                    "model": "test-embedder",
                    "api_key": "test-key",
                    "dimension": 8,
                }
            },
            "storage": {
                "workspace": str(tmp_path / "workspace"),
                "agfs": {"backend": "local"},
                "vectordb": {"backend": "local"},
            },
        }
    )
    OpenVikingConfigSingleton.set_instance(config)
    yield
    OpenVikingConfigSingleton._instance = previous


@pytest.mark.usefixtures("public_resource_dns")
@pytest.mark.parametrize(
    "request_token,request_app_id,managed",
    [
        (None, None, True),
        ("request-token", None, False),
        (None, "api-environment-app", True),
        (None, "second-app", True),
        (None, "outside-app", False),
    ],
)
async def test_http_add_runs_feishu_recovery_only_inside_existing_queue(
    client, monkeypatch, request_token, request_app_id, managed
):
    from lark_oapi.api.docx.v1 import ListDocumentBlockRequest

    from openviking.parse.accessors import feishu_auth
    from openviking_cli.utils.config.open_viking_config import get_openviking_config

    monkeypatch.setenv("FEISHU_APP_ID", "api-environment-app")
    monkeypatch.setenv("FEISHU_APP_SECRET", "api-secret")
    get_openviking_config().feishu.app_id = ["api-environment-app", "second-app"]
    binding = feishu_auth.FeishuClientAssertionBinding(
        SimpleNamespace(retrieve_token=lambda _: SimpleNamespace(value="assertion")), "runtime"
    )
    monkeypatch.setattr(feishu_auth, "_provider_factory", lambda _: binding)
    monkeypatch.setattr(FeishuApiSession, "tenant_token_cache_scope", lambda _: nullcontext())
    calls = []

    async def fetch(self, url, feishu_access_token=None, **_kwargs):
        doc_type, token = self._parse_feishu_url(url)
        if request_app_id:
            credentials = self._require_session().application_credentials()
            assert credentials.app_id == request_app_id
            assert credentials.app_secret == ""
        req = ListDocumentBlockRequest.builder().document_id(token).build()

        def invoke(_request, option=None):
            calls.append(time.monotonic())
            if request_token:
                assert option.user_access_token == request_token
            code = 99991400 if len(calls) == 1 else 0
            return SimpleNamespace(
                code=code,
                raw=SimpleNamespace(status_code=400 if code else 200, headers={}),
                success=lambda: code == 0,
            )

        result = await run_feishu_sync(self._call_api, invoke, req, feishu_access_token)
        assert result.success()
        return SimpleNamespace(
            doc_type=doc_type,
            token=token,
            markdown_content="# Queue recovery\n\nImported body.",
            title="Queue recovery",
            meta={},
            media_download_extras={},
        )

    monkeypatch.setattr(FeishuAccessor, "_fetch_document", fetch)
    monkeypatch.setattr(
        FeishuAccessor,
        "preflight_source",
        lambda *_a, **_k: pytest.fail("default must skip preflight"),
    )
    _registry.clear()
    payload = {
        "path": "https://example.feishu.cn/docx/doc",
        "to": "viking://resources/feishu-recovery",
        "wait": True,
        "processing_mode": "vectors_only",
    }
    if request_token:
        payload["args"] = {"feishu_access_token": request_token}
    elif request_app_id:
        payload["args"] = {"feishu_app_id": request_app_id}
    reply = await client.post("/api/v1/resources", json=payload)
    assert reply.status_code == 200, reply.text
    root_uri = reply.json()["result"]["root_uri"]
    assert len(calls) == 2
    assert calls[1] - calls[0] >= 0.99
    assert bool(_registry) is managed
    if managed:
        assert {key[1] for key in _registry} == {request_app_id or "api-environment-app"}
    listing = await client.get("/api/v1/fs/ls", params={"uri": root_uri, "output": "original"})
    assert listing.status_code == 200, listing.text
    files = listing.json()["result"]
    content_files = [item for item in files if not item["name"].startswith(".")]
    assert content_files
    read = await client.get(
        "/api/v1/content/read", params={"uri": root_uri + "/" + content_files[0]["name"]}
    )
    assert read.status_code == 200, read.text
    assert "Imported body" in read.json()["result"]
    _registry.clear()
