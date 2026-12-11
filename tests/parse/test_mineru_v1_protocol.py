"""Protocol coverage for the MinerU PDF conversion: 3.x legacy and 4.x /v1."""

import io
import zipfile
from pathlib import Path

import httpx
import pytest
from PIL import Image

from openviking.parse.parsers.pdf import PDFParser
from openviking.service.mineru_preflight import MinerUProtocol
from openviking_cli.utils.config.parser_config import PDFConfig
from openviking_cli.utils.storage import StoragePath

ENDPOINT = "http://mineru.test"


def build_zip(markdown: str = "# MinerU output\n\n![Diagram](images/diagram.png)\n") -> bytes:
    image = io.BytesIO()
    Image.new("RGB", (16, 16)).save(image, format="PNG")
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as output:
        output.writestr("markdown.md", markdown)
        output.writestr("images/diagram.png", image.getvalue())
        output.writestr("middle_json.json", "{}")
    return archive.getvalue()


@pytest.fixture
def install_transport(monkeypatch):
    client_type = httpx.AsyncClient

    def install(handler):
        transport = httpx.MockTransport(handler)
        monkeypatch.setattr(
            httpx, "AsyncClient", lambda **kwargs: client_type(transport=transport, **kwargs)
        )

    return install


def make_parser(tmp_path: Path, **config) -> PDFParser:
    return PDFParser(
        PDFConfig(strategy="mineru", mineru_endpoint=ENDPOINT, mineru_timeout=5.0, **config)
    )


@pytest.fixture
def source(tmp_path):
    path = tmp_path / "upload.pdf"
    path.write_bytes(b"%PDF-1.4 test document")
    return path


async def test_legacy_3x_endpoint_keeps_the_file_parse_contract(
    tmp_path, source, install_transport
):
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/health":
            return httpx.Response(200, json={"protocol_version": 2, "status": "healthy"})
        assert request.url.path == "/file_parse"
        seen["body"] = request.content
        return httpx.Response(
            200,
            json={
                "status": "completed",
                "version": "3.4.5",
                "results": {"upload.pdf": {"md_content": "# Legacy output"}},
            },
        )

    install_transport(handler)
    parser = make_parser(tmp_path, mineru_bodys={"backend": "hybrid-auto-engine"})

    markdown, meta = await parser._convert_mineru(
        source, storage=StoragePath(tmp_path), resource_name="report"
    )

    assert markdown == "# Legacy output"
    assert meta["api_mode"] == "legacy"
    assert meta["api_version"] == "3.4.5"
    assert b'name="backend"' in seen["body"]


async def test_v1_4_0_sync_endpoint_returns_zip(tmp_path, source, install_transport):
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/health":
            return httpx.Response(404, json={"detail": "Not Found"})
        if request.url.path == "/v1/health":
            return httpx.Response(
                200,
                json={
                    "status": "ok",
                    "version": "4.0.12",
                    "features": {"output_formats": ["markdown", "zip"]},
                },
            )
        assert request.url.path == "/v1/file_parse"
        seen["params"] = dict(request.url.params)
        seen["body"] = request.content
        return httpx.Response(200, content=build_zip(), headers={"content-type": "application/zip"})

    install_transport(handler)
    parser = make_parser(tmp_path, mineru_tier="standard", mineru_ocr_mode="auto")

    markdown, meta = await parser._convert_mineru(
        source, storage=StoragePath(tmp_path), resource_name="report"
    )

    assert "# MinerU output" in markdown
    assert meta["api_mode"] == "v1"
    assert meta["api_version"] == "4.0.12"
    assert meta["backend"] == "standard"
    assert seen["params"]["response_format"] == "zip"
    assert seen["params"]["tier"] == "standard"
    assert seen["params"]["ocr_mode"] == "auto"
    assert "output_formats" in seen["params"]
    assert b'name="files"; filename="upload.pdf"' in seen["body"]
    assert b"backend" not in seen["body"]
    assert "report/images/diagram.png" in markdown
    assert (tmp_path / ".openviking" / "media" / "report" / "images" / "diagram.png").is_file()


async def test_v1_4_0_queued_parse_polls_the_task_result(tmp_path, source, install_transport):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/health":
            return httpx.Response(
                200,
                json={"status": "ok", "version": "4.0.12", "features": {"output_formats": ["zip"]}},
            )
        if request.url.path == "/v1/file_parse":
            return httpx.Response(202, json={"task_id": "task-1", "status": "pending"})
        if request.url.path == "/v1/tasks/task-1/result":
            return httpx.Response(
                200,
                json={
                    "task_id": "task-1",
                    "status": "completed",
                    "files": [{"status": "completed", "content": {"markdown": "# Queued"}}],
                },
            )
        return httpx.Response(404, json={"detail": "Not Found"})

    install_transport(handler)
    parser = make_parser(tmp_path)

    markdown, meta = await parser._convert_mineru(
        source, storage=StoragePath(tmp_path), resource_name="report"
    )

    assert markdown == "# Queued"
    assert meta["task_id"] == "task-1"


async def test_v1_4_1_tasks_manifest_uploads_and_downloads(tmp_path, source, install_transport):
    polls = {"count": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/health":
            return httpx.Response(
                200,
                json={
                    "status": "ok",
                    "version": "4.4.3",
                    "features": {"task_output_formats": ["default"], "sources": ["upload"]},
                },
            )
        if request.method == "POST" and request.url.path == "/v1/tasks":
            import json

            manifest = json.loads(request.content)
            assert manifest["files"][0]["file_name"] == "upload.pdf"
            assert manifest["output_formats"] == ["default"]
            return httpx.Response(
                202,
                json={
                    "task_id": "task-1",
                    "status": "pending",
                    "files": [
                        {
                            "file_id": "file-1",
                            "file_name": "upload.pdf",
                            "status": "waiting-file",
                            "upload": {"url": "http://mineru.test/v1/tasks/task-1/uploads/file-1"},
                        }
                    ],
                },
            )
        if request.method == "PUT" and request.url.path == "/v1/tasks/task-1/uploads/file-1":
            assert request.content == source.read_bytes()
            return httpx.Response(200, json={"task_id": "task-1", "file_id": "file-1"})
        if request.url.path == "/v1/tasks/task-1":
            polls["count"] += 1
            if polls["count"] < 2:
                return httpx.Response(
                    200,
                    json={
                        "task_id": "task-1",
                        "files": [{"file_id": "file-1", "status": "running"}],
                    },
                )
            return httpx.Response(
                200,
                json={
                    "task_id": "task-1",
                    "status": "completed",
                    "files": [
                        {
                            "file_id": "file-1",
                            "status": "completed",
                            "result_url": "http://mineru.test/v1/files/file-1/content",
                        }
                    ],
                },
            )
        if request.url.path == "/v1/files/file-1/content":
            return httpx.Response(
                200, content=build_zip(), headers={"content-type": "application/zip"}
            )
        return httpx.Response(404, json={"detail": "Not Found"})

    install_transport(handler)
    parser = make_parser(tmp_path, mineru_tier="basic")

    markdown, meta = await parser._convert_mineru(
        source, storage=StoragePath(tmp_path), resource_name="report"
    )

    assert "# MinerU output" in markdown
    assert meta["api_version"] == "4.4.3"
    assert meta["task_id"] == "task-1"
    assert polls["count"] == 2


async def test_v1_rejection_surfaces_the_server_message(tmp_path, source, install_transport):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/health":
            return httpx.Response(404, json={"detail": "Not Found"})
        if request.url.path == "/v1/health":
            return httpx.Response(
                200,
                json={"status": "ok", "version": "4.0.12", "features": {"output_formats": ["zip"]}},
            )
        return httpx.Response(
            400,
            json={"error": {"code": "unsupported_output_format", "message": "Unknown tier"}},
        )

    install_transport(handler)
    parser = make_parser(tmp_path)

    with pytest.raises(ValueError, match="Unknown tier"):
        await parser._convert_mineru(source, storage=StoragePath(tmp_path), resource_name="report")


async def test_protocol_detection_is_cached_per_parser(tmp_path, source, install_transport):
    health_calls = {"count": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/health":
            return httpx.Response(404, json={"detail": "Not Found"})
        if request.url.path == "/v1/health":
            health_calls["count"] += 1
            return httpx.Response(
                200,
                json={"status": "ok", "version": "4.0.12", "features": {"output_formats": ["zip"]}},
            )
        return httpx.Response(200, content=build_zip(), headers={"content-type": "application/zip"})

    install_transport(handler)
    parser = make_parser(tmp_path)

    first = await parser._mineru_protocol_for_endpoint()
    second = await parser._mineru_protocol_for_endpoint()

    assert isinstance(first, MinerUProtocol)
    assert first == second
    assert health_calls["count"] == 1
