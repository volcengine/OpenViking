"""Import completed Understanding ZIPs through the same artifact contract."""

import asyncio
import json
import threading
import zipfile
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from openviking.parse import understanding_api as understanding_api_module
from openviking.parse.accessors.base import LocalResource, SourceType
from openviking.parse.image_rewrite import IMAGE_MAPPINGS_FILENAME
from openviking.parse.mode import ParseMode
from openviking.parse.output import LocalParseOutputStore, read_artifact_manifest
from openviking.parse.parser_router import ParserRouter
from openviking.parse.parsers.directory import DirectoryParser
from openviking.parse.parsers.zip_parser import ZipParser
from openviking.parse.understanding_api import UnderstandingAPI
from openviking.utils.media_processor import UnifiedResourceProcessor
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.utils.config.open_viking_config import ParserApiConfig


def _snapshot(ref):
    root = Path(ref.root) / ref.resource_rel
    return {
        path.relative_to(root).as_posix(): path.read_bytes()
        for path in root.rglob("*")
        if path.is_file()
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("wrapped", [False, True])
async def test_none_mode_matches_normal_understanding_result(monkeypatch, tmp_path, wrapped):
    pdf = tmp_path / "report.pdf"
    pdf.write_bytes(b"%PDF-1.7")
    archive = tmp_path / "report.zip"
    markdown = "# First\n\n![chart](chart.png)\n\n# Second\n\n" + "body\n" * 2000
    prefix = "export/" if wrapped else ""
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.writestr(f"{prefix}chapter/section.md", markdown)
        zipped.writestr(f"{prefix}chapter/chart.png", b"original-image-bytes")
        zipped.writestr(f"{prefix}other.md", "another section\n")
        zipped.writestr(f"{prefix}{IMAGE_MAPPINGS_FILENAME}", '{"untrusted":{}}')
    downloaded_zip = tmp_path / "downloaded.zip"
    downloaded_zip.write_bytes(archive.read_bytes())
    api = UnderstandingAPI(ParserApiConfig(host="https://parser.test", api_key="test-key"))
    monkeypatch.setattr(api, "_create_file", AsyncMock(return_value={"id": "file-1"}))
    monkeypatch.setattr(api, "_create_response_for_file", AsyncMock(return_value={"id": "resp-1"}))
    monkeypatch.setattr(
        api, "_poll_response", AsyncMock(return_value={"result": {"zip_url": "zip"}})
    )
    monkeypatch.setattr(api, "_download_zip", AsyncMock(return_value=downloaded_zip))
    normal_store = LocalParseOutputStore(str(tmp_path / "normal"))
    normal = await api.parse(pdf, parse_output_store=normal_store)
    api._create_file.assert_awaited_once()

    def forbidden(*_args, **_kwargs):
        raise AssertionError("artifact input must not create an API client or invoke a parser")

    monkeypatch.setattr(UnderstandingAPI, "__init__", forbidden)
    monkeypatch.setattr(ParserRouter, "parse", forbidden)
    monkeypatch.setattr(ZipParser, "parse", forbidden)
    monkeypatch.setattr(DirectoryParser, "parse", forbidden)
    artifact_store = LocalParseOutputStore(str(tmp_path / "imported"))
    resource = LocalResource(
        path=archive,
        source_type=SourceType.HTTP,
        original_source="https://files.test/report.zip",
        is_temporary=False,
    )
    imported = await UnifiedResourceProcessor().process(
        str(archive),
        prepared_resource=resource,
        parse_mode=ParseMode.NONE,
        parse_output_store=artifact_store,
    )
    assert imported.root == normal.root
    assert imported.source_format == normal.source_format == "pdf"
    assert _snapshot(imported.artifact_ref) == _snapshot(normal.artifact_ref)
    assert _snapshot(imported.artifact_ref)["chapter/section.md"] == markdown.encode()
    assert json.loads(_snapshot(imported.artifact_ref)[IMAGE_MAPPINGS_FILENAME]) == {
        "chapter/section.md": {"chart.png": "chart.png"}
    }
    assert await read_artifact_manifest(
        artifact_store, imported.artifact_ref
    ) == await read_artifact_manifest(normal_store, normal.artifact_ref)


@pytest.mark.asyncio
@pytest.mark.parametrize("bad_member", [None, "../escape.md"])
async def test_none_mode_rejects_invalid_zip_and_cleans_output(tmp_path, bad_member):
    archive = tmp_path / "report.zip"
    if bad_member is None:
        archive.write_bytes(b"not a ZIP")
    else:
        with zipfile.ZipFile(archive, "w") as zipped:
            zipped.writestr(bad_member, "unsafe")
    output = tmp_path / "output"
    with pytest.raises(InvalidArgumentError, match="Invalid parsed-result ZIP"):
        await UnderstandingAPI.import_artifact(
            archive, parse_output_store=LocalParseOutputStore(str(output))
        )
    assert not list(output.iterdir())
    assert not (tmp_path / "escape.md").exists()


@pytest.mark.asyncio
async def test_none_mode_preserves_original_office_format(tmp_path):
    archive = tmp_path / "report.zip"
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.writestr("content.md", "document")
    result = await UnderstandingAPI.import_artifact(
        archive,
        source_name="original.docx",
        parse_output_store=LocalParseOutputStore(str(tmp_path / "output")),
    )
    assert result.root.title == "original"
    assert result.root.meta["original_filename"] == "original.docx"
    assert result.source_format == "docx"


@pytest.mark.parametrize(
    "name,original_name,expected",
    [
        ("report.zip", None, ("report", "pdf", "text")),
        ("report.docx.zip", None, ("report", "docx", "text")),
        ("report.DOCX", None, ("report", "docx", "text")),
        ("2601.00014.pdf.zip", None, ("2601.00014", "pdf", "text")),
        ("release.v1.2", "report.docx.zip", ("release.v1.2", "docx", "text")),
        ("clip.mp4.zip", None, ("clip", "mp4", "video")),
        ("photo.png.zip", None, ("photo", "png", "image")),
    ],
)
def test_document_identity_uses_existing_names(name, original_name, expected):
    assert UnderstandingAPI.resolve_document_identity(name, original_name=original_name) == expected


@pytest.mark.asyncio
async def test_unpack_runs_on_worker_thread_without_blocking_event_loop(tmp_path, monkeypatch):
    archive = tmp_path / "report.zip"
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.writestr("content.md", "content")
    loop = asyncio.get_running_loop()
    caller_thread = threading.get_ident()
    started = asyncio.Event()
    release = threading.Event()
    original_extract = understanding_api_module.safe_extract_zip

    def slow_extract(*args, **kwargs):
        assert threading.get_ident() != caller_thread
        loop.call_soon_threadsafe(started.set)
        if not release.wait(timeout=2):
            raise AssertionError("event loop could not release the worker thread")
        return original_extract(*args, **kwargs)

    monkeypatch.setattr(understanding_api_module, "safe_extract_zip", slow_extract)
    task = asyncio.create_task(
        UnderstandingAPI.import_artifact(
            archive, parse_output_store=LocalParseOutputStore(str(tmp_path / "output"))
        )
    )
    try:
        await asyncio.wait_for(started.wait(), timeout=1)
        assert not task.done()
    finally:
        release.set()
    result = await task
    assert _snapshot(result.artifact_ref)["content.md"] == b"content"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "entries",
    [
        {},
        {"empty/": ""},
        {"empty.md": ""},
        {IMAGE_MAPPINGS_FILENAME: "{}"},
    ],
)
async def test_artifact_rejects_empty_packages_and_cleans_output(tmp_path, entries):
    archive = tmp_path / "report.zip"
    with zipfile.ZipFile(archive, "w") as zipped:
        for name, content in entries.items():
            zipped.writestr(name, content)
    output = tmp_path / "output"
    with pytest.raises(InvalidArgumentError, match="no non-empty content files"):
        await UnderstandingAPI.import_artifact(
            archive, parse_output_store=LocalParseOutputStore(str(output))
        )
    assert not list(output.iterdir())


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "member",
    [
        ".abstract.md",
        ".overview.md",
        ".relations.json",
        ".artifact_manifest.json",
        ".source.json",
        ".path.ovlock",
        ".exact.ovlock.test",
        ".redirect.json",
        ".sync_log.json",
        ".ABSTRACT.MD",
        ".abstract.md ",
        ".overview.md/content.md",
        ".image_mappings.json/content.md",
    ],
)
@pytest.mark.parametrize("prefix", ["", "export/chapter/"])
async def test_artifact_rejects_internal_control_files_before_writing(tmp_path, member, prefix):
    archive = tmp_path / "report.zip"
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.writestr("content.md", "legitimate content")
        zipped.writestr(prefix + member, "forged")
    output = tmp_path / "output"
    store = LocalParseOutputStore(str(output))
    store.write_bytes = AsyncMock(wraps=store.write_bytes)
    with pytest.raises(InvalidArgumentError, match="internal control file"):
        await UnderstandingAPI.import_artifact(archive, parse_output_store=store)
    store.write_bytes.assert_not_awaited()
    assert not list(output.iterdir())


@pytest.mark.asyncio
@pytest.mark.parametrize("file_count", [1024, 1025])
async def test_artifact_file_count_boundary(tmp_path, file_count):
    archive = tmp_path / "report.zip"
    with zipfile.ZipFile(archive, "w") as zipped:
        for index in range(file_count):
            zipped.writestr(f"file-{index}.txt", "x")
    output = tmp_path / "output"
    store = LocalParseOutputStore(str(output))
    if file_count > 1024:
        with pytest.raises(InvalidArgumentError, match="entry count exceeds limit of 1024"):
            await UnderstandingAPI.import_artifact(archive, parse_output_store=store)
        assert not list(output.iterdir())
    else:
        result = await UnderstandingAPI.import_artifact(archive, parse_output_store=store)
        assert len(_snapshot(result.artifact_ref)) == 1024


@pytest.mark.asyncio
@pytest.mark.parametrize("declared_size", [1024**3, 1024**3 + 1])
async def test_artifact_one_gib_boundary_without_large_allocation(
    tmp_path, monkeypatch, declared_size
):
    archive = tmp_path / "report.zip"
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.writestr("content.md", "x")
    original_zip_file = zipfile.ZipFile

    def open_with_declared_size(*args, **kwargs):
        zipped = original_zip_file(*args, **kwargs)
        zipped.infolist()[0].file_size = declared_size
        return zipped

    monkeypatch.setattr(understanding_api_module.zipfile, "ZipFile", open_with_declared_size)
    output = tmp_path / "output"
    store = LocalParseOutputStore(str(output))
    if declared_size > 1024**3:
        with pytest.raises(InvalidArgumentError, match="total size exceeds limit"):
            await UnderstandingAPI.import_artifact(archive, parse_output_store=store)
        assert not list(output.iterdir())
    else:
        result = await UnderstandingAPI.import_artifact(archive, parse_output_store=store)
        assert _snapshot(result.artifact_ref)["content.md"] == b"x"


@pytest.mark.parametrize("name", ["..zip", "...zip", "..pdf.zip", ".pdf.zip", ".zip"])
def test_document_identity_rejects_degenerate_stems(name):
    with pytest.raises(InvalidArgumentError, match="valid document name"):
        UnderstandingAPI.resolve_document_identity(name)
    with pytest.raises(InvalidArgumentError, match="valid document name"):
        UnderstandingAPI.resolve_document_identity("renamed", original_name=name)


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["..zip", "...zip"])
async def test_artifact_rejects_degenerate_names_without_creating_output(tmp_path, name):
    archive = tmp_path / name
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.writestr("content.md", "content")
    output = tmp_path / "output"
    with pytest.raises(InvalidArgumentError, match="valid document name"):
        await UnderstandingAPI.import_artifact(
            archive, parse_output_store=LocalParseOutputStore(str(output))
        )
    assert not list(output.iterdir())


@pytest.mark.asyncio
@pytest.mark.parametrize("sidecar", [".IMAGE_MAPPINGS.JSON", " .image_mappings.json "])
async def test_artifact_regenerates_image_mappings_with_consistent_name_matching(tmp_path, sidecar):
    archive = tmp_path / "report.zip"
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.writestr("content.md", "![image](image.png)")
        zipped.writestr("image.png", b"image")
        zipped.writestr(sidecar, '{"content.md":{"image.png":"forged.png"}}')
    result = await UnderstandingAPI.import_artifact(
        archive, parse_output_store=LocalParseOutputStore(str(tmp_path / "output"))
    )
    files = _snapshot(result.artifact_ref)
    assert sidecar not in files
    assert json.loads(files[IMAGE_MAPPINGS_FILENAME]) == {"content.md": {"image.png": "image.png"}}


@pytest.mark.asyncio
async def test_artifact_rejects_directory_entry_overflow_before_writing(tmp_path):
    archive = tmp_path / "report.zip"
    with zipfile.ZipFile(archive, "w") as zipped:
        for index in range(1500):
            zipped.writestr(f"directory-{index}/", "")
        zipped.writestr("content.md", "content")
    output = tmp_path / "output"
    store = LocalParseOutputStore(str(output))
    store.mkdir = AsyncMock(wraps=store.mkdir)
    store.write_bytes = AsyncMock(wraps=store.write_bytes)
    with pytest.raises(InvalidArgumentError, match="entry count exceeds limit of 1024"):
        await UnderstandingAPI.import_artifact(archive, parse_output_store=store)
    store.mkdir.assert_not_awaited()
    store.write_bytes.assert_not_awaited()
    assert not list(output.iterdir())


@pytest.mark.asyncio
async def test_async_store_operations_stay_on_callers_event_loop(tmp_path):
    archive = tmp_path / "report.zip"
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.writestr("chapter/content.md", "content")
    loop = asyncio.get_running_loop()
    calls = []

    class LoopBoundStore(LocalParseOutputStore):
        async def create_artifact(self, **kwargs):
            assert asyncio.get_running_loop() is loop
            calls.append("create")
            return await super().create_artifact(**kwargs)

        async def mkdir(self, *args, **kwargs):
            assert asyncio.get_running_loop() is loop
            calls.append("mkdir")
            return await super().mkdir(*args, **kwargs)

        async def write_bytes(self, *args, **kwargs):
            assert asyncio.get_running_loop() is loop
            calls.append("write")
            return await super().write_bytes(*args, **kwargs)

    result = await UnderstandingAPI.import_artifact(
        archive, parse_output_store=LoopBoundStore(str(tmp_path / "output"))
    )
    assert {"create", "mkdir", "write"} <= set(calls)
    assert _snapshot(result.artifact_ref)["content.md"] == b"content"


@pytest.mark.asyncio
@pytest.mark.parametrize("entrypoint", ["artifact", "understanding"])
async def test_cancellation_during_async_write_cleans_artifact_on_callers_loop(
    tmp_path, monkeypatch, entrypoint
):
    archive = tmp_path / "report.zip"
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.writestr("content.md", "content")
    loop = asyncio.get_running_loop()
    started = asyncio.Event()
    cleaned = asyncio.Event()
    output = tmp_path / "output"

    class BlockingStore(LocalParseOutputStore):
        async def write_bytes(self, *args, **kwargs):
            assert asyncio.get_running_loop() is loop
            started.set()
            await asyncio.Event().wait()

        async def cleanup(self, ref):
            assert asyncio.get_running_loop() is loop
            await super().cleanup(ref)
            cleaned.set()

    store = BlockingStore(str(output))
    if entrypoint == "artifact":
        operation = UnderstandingAPI.import_artifact(archive, parse_output_store=store)
    else:
        original = tmp_path / "original.pdf"
        original.write_bytes(b"%PDF-1.7")
        api = UnderstandingAPI(ParserApiConfig(host="https://parser.test", api_key="test"))
        monkeypatch.setattr(api, "_create_file", AsyncMock(return_value={"id": "file"}))
        monkeypatch.setattr(
            api, "_create_response_for_file", AsyncMock(return_value={"id": "resp"})
        )
        monkeypatch.setattr(
            api, "_poll_response", AsyncMock(return_value={"result": {"zip_url": "zip"}})
        )
        monkeypatch.setattr(api, "_download_zip", AsyncMock(return_value=archive))
        operation = api.parse(original, parse_output_store=store)
    task = asyncio.create_task(operation)
    await asyncio.wait_for(started.wait(), timeout=2)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert cleaned.is_set()
    assert not list(output.iterdir())


@pytest.mark.asyncio
async def test_cancellation_waits_for_sync_extraction_before_cleaning(tmp_path, monkeypatch):
    archive = tmp_path / "report.zip"
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.writestr("content.md", "content")
    loop = asyncio.get_running_loop()
    started = asyncio.Event()
    release = threading.Event()
    extracted = []
    original_extract = understanding_api_module.safe_extract_zip

    def slow_extract(zipped, directory, **kwargs):
        extracted.append(Path(directory))
        loop.call_soon_threadsafe(started.set)
        if not release.wait(timeout=3):
            raise AssertionError("worker was not released")
        return original_extract(zipped, directory, **kwargs)

    monkeypatch.setattr(understanding_api_module, "safe_extract_zip", slow_extract)
    output = tmp_path / "output"
    task = asyncio.create_task(
        UnderstandingAPI.import_artifact(
            archive, parse_output_store=LocalParseOutputStore(str(output))
        )
    )
    try:
        await asyncio.wait_for(started.wait(), timeout=2)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
    finally:
        release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert not list(output.iterdir())
    assert extracted and not extracted[0].exists()


@pytest.mark.asyncio
async def test_repeated_cancellation_still_completes_artifact_cleanup(tmp_path):
    archive = tmp_path / "report.zip"
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.writestr("content.md", "content")
    writing = asyncio.Event()
    cleaning = asyncio.Event()
    release = asyncio.Event()
    output = tmp_path / "output"

    class BlockingStore(LocalParseOutputStore):
        async def write_bytes(self, *args, **kwargs):
            writing.set()
            await asyncio.Event().wait()

        async def cleanup(self, ref):
            cleaning.set()
            await release.wait()
            await super().cleanup(ref)

    task = asyncio.create_task(
        UnderstandingAPI.import_artifact(archive, parse_output_store=BlockingStore(str(output)))
    )
    await asyncio.wait_for(writing.wait(), timeout=2)
    task.cancel()
    await asyncio.wait_for(cleaning.wait(), timeout=2)
    task.cancel()
    await asyncio.sleep(0)
    assert not task.done()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert not list(output.iterdir())
