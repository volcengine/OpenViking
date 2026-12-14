"""The public artifact input retains the normal resource and indexing lifecycle."""

import io
import zipfile
from unittest.mock import patch

import pytest

from openviking.parse.parser_router import ParserRouter
from openviking.parse.understanding_api import UnderstandingAPI


async def test_artifact_upload_uses_normal_resource_lifecycle(client, upload_temp_dir):
    for archive_name, target in (
        ("report.zip", "viking://resources/report"),
        ("report.docx.zip", "viking://resources/report_docx"),
    ):
        archive = upload_temp_dir / archive_name
        output = io.BytesIO()
        markdown = "# First\n\nFirst content.\n\n# Second\n\nSecond content.\n"
        with zipfile.ZipFile(output, "w") as zipped:
            zipped.writestr("report/chapters/section.md", markdown)
            zipped.writestr("report/appendix.md", "Appendix content.\n")
        archive.write_bytes(output.getvalue())
        with (
            patch.object(UnderstandingAPI, "__init__", side_effect=AssertionError("no API client")),
            patch.object(ParserRouter, "parse", side_effect=AssertionError("no re-parsing")),
        ):
            imported = await client.post(
                "/api/v1/resources",
                json={
                    "temp_file_id": archive.name,
                    "to": target,
                    "wait": True,
                    "args": {"parse_mode": "none"},
                },
            )
        assert imported.status_code == 200, imported.text
        result = imported.json()["result"]
        assert result["root_uri"] == target
        assert result.get("status") == "success", result
        assert result.get("queue_status", {}).get("semantic", {}).get("error_count", 0) == 0
        read = await client.get(
            "/api/v1/content/read", params={"uri": f"{target}/chapters/section.md"}
        )
        assert read.status_code == 200, read.text
        assert read.json()["result"] == markdown
        for sidecar in (".abstract.md", ".overview.md"):
            summary = await client.get(
                "/api/v1/content/read", params={"uri": f"{target}/{sidecar}"}
            )
            assert summary.status_code == 200, summary.text
    for target in ("viking://resources/report", "viking://resources/report_docx"):
        found = await client.post(
            "/api/v1/search/find",
            json={"query": "First content", "target_uri": target},
        )
        assert found.status_code == 200, found.text
        assert found.json()["result"]["resources"], (target, found.text)


@pytest.mark.parametrize("entries", [{}, {"content.md": "replaced", ".abstract.md": "forged"}])
async def test_invalid_artifact_does_not_replace_existing_resource(
    client, upload_temp_dir, entries
):
    target = "viking://resources/validated_artifact"
    archive = upload_temp_dir / "original.zip"
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.writestr("content.md", "existing document")
    imported = await client.post(
        "/api/v1/resources",
        json={
            "temp_file_id": archive.name,
            "to": target,
            "wait": True,
            "args": {"parse_mode": "none"},
        },
    )
    assert imported.status_code == 200, imported.text
    assert imported.json()["result"]["status"] == "success", imported.text
    before = await client.get("/api/v1/content/read", params={"uri": f"{target}/.abstract.md"})
    assert before.status_code == 200, before.text

    invalid = upload_temp_dir / "invalid.zip"
    with zipfile.ZipFile(invalid, "w") as zipped:
        for name, content in entries.items():
            zipped.writestr(name, content)
    rejected = await client.post(
        "/api/v1/resources",
        json={
            "temp_file_id": invalid.name,
            "to": target,
            "wait": True,
            "args": {"parse_mode": "none"},
        },
    )
    assert rejected.status_code >= 400, rejected.text
    content = await client.get("/api/v1/content/read", params={"uri": f"{target}/content.md"})
    assert content.status_code == 200, content.text
    assert content.json()["result"] == "existing document"
    after = await client.get("/api/v1/content/read", params={"uri": f"{target}/.abstract.md"})
    assert after.status_code == 200, after.text
    assert after.json()["result"] == before.json()["result"]
