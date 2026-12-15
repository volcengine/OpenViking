import asyncio
import json
import threading
import zipfile
from pathlib import Path
from unittest.mock import AsyncMock, patch
from urllib.parse import quote, unquote, urlsplit

import pytest
from bs4 import BeautifulSoup
from markdown_it import MarkdownIt
from PIL import Image

from openviking.parse import understanding_api as understanding_api_module
from openviking.parse.image_rewrite import (
    IMAGE_MAPPINGS_FILENAME,
    _rewrite_content,
    build_artifact_image_mappings,
)
from openviking.parse.output import LocalParseOutputStore, read_artifact_manifest
from openviking.parse.parsers.markdown import MarkdownParser
from openviking.parse.understanding_api import UnderstandingAPI
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.utils.config.open_viking_config import ParserApiConfig


class _FakeVikingFS:
    def __init__(self):
        self.files = {}
        self.dirs = set()
        self.deleted_temps = []

    def create_temp_uri(self):
        return "viking://temp/artifact"

    async def mkdir(self, uri, exist_ok=False):
        self.dirs.add(uri)

    async def write_file_bytes(self, uri, content):
        self.files[uri] = content

    async def write_file(self, uri, content):
        self.files[uri] = content.encode("utf-8")

    async def delete_temp(self, uri):
        self.deleted_temps.append(uri)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "stem",
    [
        "plain",
        "space name",
        "中文 图",
        "percent%20",
        "hash#image",
        "plus+image",
        "中文",
        "closing)paren",
    ],
)
async def test_build_artifact_image_mappings_uses_existing_sibling_images(tmp_path: Path, stem):
    chapter = tmp_path / "章节"
    chapter.mkdir()
    png, jpg = f"{stem}.png", f"{stem}.jpg"
    Image.new("RGB", (64, 64), "red").save(chapter / png)
    Image.new("RGB", (64, 64), "blue").save(chapter / jpg)
    Image.new("RGB", (64, 64), "green").save(tmp_path / "secret.png")
    png_ref, jpg_ref = quote(png), f"./{quote(jpg)}"
    source = chapter / "正文.md"
    source.write_text(
        "\n".join(
            [
                f"![image]({png_ref})",
                f'<img src="{jpg_ref}">',
                "![remote](https://example.com/a.png)",
                "![missing](missing.png)",
                "![outside](%2e%2e/secret.png)",
                "![invalid](bad%FF.png)",
                "```markdown",
                f"![example]({png_ref})",
                "```",
            ]
        ),
        encoding="utf-8",
    )

    assert build_artifact_image_mappings(tmp_path) == {
        "章节/正文.md": {
            png_ref: png,
            jpg_ref: jpg,
        }
    }
    result = await MarkdownParser().parse(
        source, parse_output_store=LocalParseOutputStore(str(tmp_path / "output"))
    )
    assert result.artifact_ref is not None
    root = Path(result.artifact_ref.root) / result.artifact_ref.resource_rel
    mappings = json.loads((root / IMAGE_MAPPINGS_FILENAME).read_text(encoding="utf-8"))
    assert mappings == {"正文.md": {png_ref: png, jpg_ref: jpg}}
    for name in (png, jpg):
        assert (root / name).read_bytes() == (chapter / name).read_bytes()
    assert not (root / "secret.png").exists()
    rewritten, count = _rewrite_content(
        source.read_text(encoding="utf-8"),
        "viking://resources/doc",
        {png, jpg},
        mappings["正文.md"],
    )
    assert count == 2
    rendered = BeautifulSoup(MarkdownIt("commonmark").render(rewritten), "html.parser")
    images = rendered.find_all("img")
    assert len(images) == 6  # Two rewritten and four unchanged refs; the fenced example is text.
    for image, name in zip(images[:2], (png, jpg), strict=True):
        destination = urlsplit(str(image["src"]))
        assert destination.scheme == "viking" and destination.netloc == "resources"
        assert not destination.query and not destination.fragment
        assert unquote(destination.path) == f"/doc/{name}"
        assert (root / unquote(destination.path).removeprefix("/doc/")).read_bytes() == (
            chapter / name
        ).read_bytes()
    assert f"![example]({png_ref})" in rewritten


@pytest.mark.asyncio
async def test_unpack_artifact_writes_image_mapping_sidecar(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    zip_path = tmp_path / "artifact.zip"
    with zipfile.ZipFile(zip_path, "w") as archive:
        archive.writestr("artifact/Ov测试_1.md", "![image](Ov测试_1_img1.png)\n")
        archive.writestr("artifact/Ov测试_1_img1.png", b"png")
        archive.writestr("artifact/.IMAGE_MAPPINGS.JSON", '{"untrusted.md":{"bad.png":"bad.png"}}')

    caller_thread = threading.get_ident()
    extract_threads: list[int] = []
    original_extract = understanding_api_module.safe_extract_zip

    def record_thread(*args, **kwargs):
        extract_threads.append(threading.get_ident())
        return original_extract(*args, **kwargs)

    fake_fs = _FakeVikingFS()
    api = UnderstandingAPI.__new__(UnderstandingAPI)
    monkeypatch.setattr(understanding_api_module, "safe_extract_zip", record_thread)
    with patch("openviking.parse.understanding_api.get_viking_fs", return_value=fake_fs):
        artifact_ref = await api._unpack_zip_to_temp_dir(zip_path, "resource")

    assert extract_threads and extract_threads[0] != caller_thread
    assert artifact_ref.root == "viking://temp/artifact"
    assert artifact_ref.resource_rel == "resource"
    sidecar_uri = f"{artifact_ref.root}/resource/{IMAGE_MAPPINGS_FILENAME}"
    assert f"{artifact_ref.root}/resource/.IMAGE_MAPPINGS.JSON" not in fake_fs.files
    assert json.loads(fake_fs.files[sidecar_uri]) == {
        "Ov测试_1.md": {"Ov测试_1_img1.png": "Ov测试_1_img1.png"}
    }
    assert fake_fs.files[f"{artifact_ref.root}/resource/Ov测试_1_img1.png"] == b"png"


@pytest.mark.asyncio
async def test_unpack_artifact_rejects_invalid_zips_and_cleans_on_cancel(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    invalid_zip = tmp_path / "invalid.zip"
    invalid_zip.write_bytes(b"not-a-zip")
    fake_fs = _FakeVikingFS()
    api = UnderstandingAPI.__new__(UnderstandingAPI)

    with (
        patch("openviking.parse.understanding_api.get_viking_fs", return_value=fake_fs),
        pytest.raises(zipfile.BadZipFile),
    ):
        await api._unpack_zip_to_temp_dir(invalid_zip, "resource")
    assert fake_fs.deleted_temps == ["viking://temp/artifact"]

    output = tmp_path / "output"
    store = LocalParseOutputStore(str(output))
    store.mkdir = AsyncMock(wraps=store.mkdir)
    store.write_bytes = AsyncMock(wraps=store.write_bytes)

    # Reject empty packages, control/internal entries, and degenerate stems before writing.
    for filename, entries, match in (
        ("empty.zip", {IMAGE_MAPPINGS_FILENAME: "{}"}, "no non-empty content files"),
        ("case.zip", {"content.md": "ok", ".ABSTRACT.MD": "forged"}, "internal control file"),
        ("lock.zip", {"content.md": "ok", "export/.path.ovlock": "x"}, "internal control file"),
        (
            "sidecar_dir.zip",
            {"content.md": "ok", "export/.image_mappings.json/a.md": "x"},
            "internal control file",
        ),
        (".pdf.zip", {"content.md": "ok"}, "valid document name"),
    ):
        archive = tmp_path / filename
        with zipfile.ZipFile(archive, "w") as zipped:
            for name, body in entries.items():
                zipped.writestr(name, body)
        with pytest.raises(InvalidArgumentError, match=match):
            await UnderstandingAPI.import_artifact(archive, parse_output_store=store)
    with pytest.raises(InvalidArgumentError, match="valid document name"):
        UnderstandingAPI.resolve_document_identity("...")

    # Entry limits apply before creating directories or writing artifact files.
    valid_zip = tmp_path / "valid.zip"
    with zipfile.ZipFile(valid_zip, "w") as zipped:
        zipped.writestr("d1/", "")
        zipped.writestr("d2/", "")
        zipped.writestr("content.md", "ok")
    with monkeypatch.context() as scoped:
        scoped.setattr(understanding_api_module, "ARTIFACT_ZIP_MAX_ENTRIES", 2)
        with pytest.raises(InvalidArgumentError, match="entry count exceeds limit of 2"):
            await UnderstandingAPI.import_artifact(valid_zip, parse_output_store=store)
    store.mkdir.assert_not_awaited()
    store.write_bytes.assert_not_awaited()
    assert not list(output.iterdir())

    # Cancellation during worker extraction waits for extraction to settle before temp removal.
    loop = asyncio.get_running_loop()
    started, release = asyncio.Event(), threading.Event()
    extract_dirs: list[Path] = []
    original_extract = understanding_api_module.safe_extract_zip

    def blocking_extract(zipped, directory, **kwargs):
        extract_dirs.append(Path(directory))
        loop.call_soon_threadsafe(started.set)
        assert release.wait(timeout=3)
        return original_extract(zipped, directory, **kwargs)

    with monkeypatch.context() as scoped:
        scoped.setattr(understanding_api_module, "safe_extract_zip", blocking_extract)
        task = asyncio.create_task(
            UnderstandingAPI.import_artifact(
                valid_zip, parse_output_store=LocalParseOutputStore(str(output))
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
    assert extract_dirs and not extract_dirs[0].exists() and not list(output.iterdir())

    # Repeated cancellation during async write/cleanup still finishes cleanup on caller's loop.
    writing, cleaning, release_cleanup = asyncio.Event(), asyncio.Event(), asyncio.Event()

    class _BlockingCleanupStore(LocalParseOutputStore):
        async def write_bytes(self, *args, **kwargs):
            assert asyncio.get_running_loop() is loop
            writing.set()
            await asyncio.Event().wait()

        async def cleanup(self, ref):
            assert asyncio.get_running_loop() is loop
            cleaning.set()
            await release_cleanup.wait()
            await super().cleanup(ref)

    task = asyncio.create_task(
        UnderstandingAPI.import_artifact(
            valid_zip, parse_output_store=_BlockingCleanupStore(str(output))
        )
    )
    await asyncio.wait_for(writing.wait(), timeout=2)
    task.cancel()
    await asyncio.wait_for(cleaning.wait(), timeout=2)
    task.cancel()
    await asyncio.sleep(0)
    assert not task.done()
    release_cleanup.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert not list(output.iterdir())


@pytest.mark.asyncio
async def test_import_artifact_matches_understanding_local_output_store(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    pdf, zip_path = tmp_path / "report.pdf", tmp_path / "report.zip"
    pdf.write_bytes(b"%PDF-1.7")
    with zipfile.ZipFile(zip_path, "w") as archive:
        archive.writestr("artifact/chapter/section.md", "# First\n\n![chart](chart.png)\n")
        archive.writestr("artifact/chapter/chart.png", b"png-bytes")
        archive.writestr(f"artifact/{IMAGE_MAPPINGS_FILENAME}", '{"untrusted":{}}')

    downloaded = tmp_path / "downloaded.zip"
    downloaded.write_bytes(zip_path.read_bytes())
    api = UnderstandingAPI(ParserApiConfig(host="https://parser.test", api_key="test-key"))
    monkeypatch.setattr(api, "_create_file", AsyncMock(return_value={"id": "file-1"}))
    monkeypatch.setattr(api, "_create_response_for_file", AsyncMock(return_value={"id": "resp-1"}))
    monkeypatch.setattr(
        api, "_poll_response", AsyncMock(return_value={"result": {"zip_url": "zip"}})
    )
    monkeypatch.setattr(api, "_download_zip", AsyncMock(return_value=downloaded))
    normal_store = LocalParseOutputStore(str(tmp_path / "normal"))
    normal = await api.parse(pdf, parse_output_store=normal_store)

    monkeypatch.setattr(
        UnderstandingAPI,
        "__init__",
        lambda *_a, **_kw: (_ for _ in ()).throw(AssertionError("no API client")),
    )
    artifact_store = LocalParseOutputStore(str(tmp_path / "artifacts"))
    imported = await UnderstandingAPI.import_artifact(zip_path, parse_output_store=artifact_store)

    def _snapshot(ref):
        root = Path(ref.root) / ref.resource_rel
        return {
            p.relative_to(root).as_posix(): p.read_bytes() for p in root.rglob("*") if p.is_file()
        }

    assert imported.artifact_ref.backend == "local"
    assert (imported.root, imported.source_format) == (normal.root, normal.source_format)
    assert _snapshot(imported.artifact_ref) == _snapshot(normal.artifact_ref)
    assert await read_artifact_manifest(
        artifact_store, imported.artifact_ref
    ) == await read_artifact_manifest(normal_store, normal.artifact_ref)

    docx = await UnderstandingAPI.import_artifact(
        zip_path,
        source_name="original.docx",
        parse_output_store=LocalParseOutputStore(str(tmp_path / "docx")),
    )
    assert (docx.root.title, docx.root.meta["original_filename"], docx.source_format) == (
        "original",
        "original.docx",
        "docx",
    )
    assert UnderstandingAPI.resolve_document_identity("clip.mp4.zip") == ("clip", "mp4", "video")


@pytest.mark.asyncio
@pytest.mark.parametrize("backend", ["agfs", "local"])
async def test_title_whitespace_uses_one_artifact_root(tmp_path, backend):
    title = "Title \t\n\u00a0\u3000"

    class TrimmingFS(_FakeVikingFS):
        async def mkdir(self, uri, exist_ok=False):
            self.dirs.add(uri.strip())

        async def write_file_bytes(self, uri, content):
            self.dirs.add(uri.rsplit("/", 1)[0])
            await super().write_file_bytes(uri, content)

    archive_path = tmp_path / "artifact.zip"
    with zipfile.ZipFile(archive_path, "w") as archive:
        archive.writestr("document/body.md", "content")
    fs = TrimmingFS()
    options = {}
    if backend == "local":
        options["parse_output_store"] = LocalParseOutputStore(str(tmp_path / "artifacts"))
    with patch("openviking.parse.understanding_api.get_viking_fs", return_value=fs):
        ref = await UnderstandingAPI.__new__(UnderstandingAPI)._unpack_zip_to_temp_dir(
            archive_path, title, **options
        )
    assert ref.resource_rel == "Title"
    if backend == "local":
        assert [p.name for p in Path(ref.root).iterdir() if p.is_dir()] == ["Title"]
        assert Path(ref.root, "Title/body.md").read_text() == "content"
    else:
        assert fs.dirs - {ref.root} == {f"{ref.root}/Title"}
        assert fs.files[f"{ref.root}/Title/body.md"] == b"content"
