# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Request-boundary coverage for add_resource parse modes."""

import zipfile
from unittest.mock import AsyncMock, patch

import pytest

from openviking.parse.parser_router import ParserRouter
from openviking.parse.understanding_api import UnderstandingAPI
from openviking.server import mcp_endpoint
from openviking.server.identity import RequestContext, Role
from openviking_cli.session.user_id import UserIdentifier
from tests.server.test_api_resources import _wait_task_terminal


async def test_add_resource_route_forwards_parse_modes(client, upload_temp_dir):
    source = upload_temp_dir / "guide.md"
    content = "# Setup\n\nInstall the package.\n\n# Upgrade\n\nRebuild the index.\n"
    source.write_text(content)
    payload = {"temp_file_id": source.name, "wait": True}

    rejected = await client.post("/api/v1/resources", json={**payload, "parse_mode": "no_split"})
    assert rejected.status_code == 400, rejected.text
    assert rejected.json()["error"]["code"] == "INVALID_ARGUMENT"

    imported = await client.post(
        "/api/v1/resources", json={**payload, "args": {"parse_mode": "no_split"}}
    )
    assert imported.status_code == 200, imported.text
    target = imported.json()["result"]["root_uri"]
    assert target == "viking://resources/guide.md"
    read = await client.get("/api/v1/content/read", params={"uri": target})
    assert read.status_code == 200, read.text
    assert read.json()["result"].strip() == content.strip()

    # parse_mode="none" runs the standard resource, summary, and search lifecycle without
    # creating an Understanding API client or re-parsing, and rejects forged updates safely.
    artifact_target = "viking://resources/report_docx"
    archive = upload_temp_dir / "report.docx.zip"
    section_md = "# First\n\nFirst content.\n\n# Second\n\nSecond content.\n"
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.writestr("report/chapters/section.md", section_md)
        zipped.writestr("report/appendix.md", "Appendix content.\n")

    none_req = {"to": artifact_target, "wait": True, "args": {"parse_mode": "none"}}
    with (
        patch.object(UnderstandingAPI, "__init__", side_effect=AssertionError("no API client")),
        patch.object(ParserRouter, "parse", side_effect=AssertionError("no re-parsing")),
    ):
        artifact_resp = await client.post(
            "/api/v1/resources", json={**none_req, "temp_file_id": archive.name}
        )
    assert artifact_resp.status_code == 200, artifact_resp.text
    result = artifact_resp.json()["result"]
    assert result["root_uri"] == artifact_target and result.get("status") == "success", result
    assert result.get("queue_status", {}).get("semantic", {}).get("error_count", 0) == 0

    section_read = await client.get(
        "/api/v1/content/read", params={"uri": f"{artifact_target}/chapters/section.md"}
    )
    assert section_read.status_code == 200 and section_read.json()["result"] == section_md
    before_abstract = await client.get(
        "/api/v1/content/read", params={"uri": f"{artifact_target}/.abstract.md"}
    )
    overview = await client.get(
        "/api/v1/content/read", params={"uri": f"{artifact_target}/.overview.md"}
    )
    assert before_abstract.status_code == 200 and overview.status_code == 200

    found = await client.post(
        "/api/v1/search/find", json={"query": "First content", "target_uri": artifact_target}
    )
    assert found.status_code == 200 and found.json()["result"]["resources"], found.text

    invalid = upload_temp_dir / "invalid.zip"
    with zipfile.ZipFile(invalid, "w") as zipped:
        zipped.writestr("chapters/section.md", "replaced")
        zipped.writestr(".abstract.md", "forged")
    rejected_update = await client.post(
        "/api/v1/resources", json={**none_req, "temp_file_id": invalid.name}
    )
    assert rejected_update.status_code >= 400, rejected_update.text
    after_section = await client.get(
        "/api/v1/content/read", params={"uri": f"{artifact_target}/chapters/section.md"}
    )
    after_abstract = await client.get(
        "/api/v1/content/read", params={"uri": f"{artifact_target}/.abstract.md"}
    )
    assert after_section.json()["result"] == section_md
    assert after_abstract.json()["result"] == before_abstract.json()["result"]


@pytest.mark.asyncio
@pytest.mark.usefixtures("public_resource_dns")
async def test_add_resource_route_forwards_connector_auth_config(client, service, monkeypatch):
    add_resource = AsyncMock(
        return_value={"status": "success", "root_uri": "viking://resources/docs"}
    )
    monkeypatch.setattr(service.resources, "add_resource", add_resource)
    reference = {
        "openviking_credential_ref": {
            "account_id": "test_account",
            "resource_id": "ov-resource",
            "user_id": "test_user",
            "ov_user_id": "ov-user",
            "type": "oauth",
            "platform": "dingtalk",
            "binding_version": 3,
        }
    }

    response = await client.post(
        "/api/v1/resources",
        json={
            "path": "https://alidocs.dingtalk.com/i/nodes/NODE1",
            "add_type": "dingtalk",
            "to": "viking://resources/docs",
            "args": {"binding_version": 3},
            "connector_auth_config": reference,
        },
    )
    assert response.status_code == 200, response.text
    assert response.json()["result"]["root_uri"] == "viking://resources/docs"

    assert add_resource.await_args.kwargs["connector_auth_config"] == reference


async def test_signed_temp_upload_forwards_token_bound_parse_mode(
    client, upload_temp_dir, monkeypatch
):
    monkeypatch.setenv("OPENVIKING_PUBLIC_BASE_URL", "http://testserver")
    ctx = RequestContext(
        user=UserIdentifier.the_default_user(),
        role=Role(Role.USER),
    )
    context_token = mcp_endpoint._mcp_ctx.set(ctx)
    try:
        instructions = await mcp_endpoint.add_resource(
            path="/tmp/manual.md",
            parent="viking://~/resources/signed",
            args={"parse_mode": "no_split"},
        )
    finally:
        mcp_endpoint._mcp_ctx.reset(context_token)

    upload_url = next(
        line.strip()
        for line in instructions.splitlines()
        if line.strip().startswith("http://testserver/api/v1/resources/temp_upload?")
    )
    content = "# Start\n\nRead this first.\n\n# Finish\n\nKeep this in the same file.\n"
    response = await client.post(
        upload_url, files={"file": ("manual.md", content, "text/markdown")}
    )
    assert response.status_code == 200, response.text
    task = await _wait_task_terminal(client, response.json()["result"]["task_id"])
    assert task["status"] == "completed", task
    target = task["result"]["root_uri"]
    assert target == "viking://user/default/resources/signed/manual.md"
    read = await client.get("/api/v1/content/read", params={"uri": target})
    assert read.status_code == 200, read.text
    assert read.json()["result"].strip() == content.strip()
