import asyncio
import json
import zipfile
from pathlib import Path
from unittest.mock import patch
from urllib.parse import quote, unquote, urlsplit

import pytest
from bs4 import BeautifulSoup
from markdown_it import MarkdownIt
from PIL import Image

from openviking.parse.image_rewrite import (
    IMAGE_MAPPINGS_FILENAME,
    _rewrite_content,
    build_artifact_image_mappings,
    normalize_image_filename,
)
from openviking.parse.output import LocalParseOutputStore, read_artifact_manifest
from openviking.parse.parsers.markdown import MarkdownParser
from openviking.parse.understanding_api import UnderstandingAPI
from openviking_cli.exceptions import InvalidArgumentError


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
        "中文",
        "space name",
        "中文 图",
        "plus+image",
        "percent%20",
        "hash#image",
    ],
)
async def test_build_artifact_image_mappings_uses_existing_sibling_images(tmp_path: Path, stem):
    chapter = tmp_path / "章节"
    chapter.mkdir()
    png, jpg = f"{stem}.png", f"{stem}.jpg"
    stored_png, stored_jpg = normalize_image_filename(png), normalize_image_filename(jpg)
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
    assert mappings == {"正文.md": {png_ref: stored_png, jpg_ref: stored_jpg}}
    for original_name, stored_name in ((png, stored_png), (jpg, stored_jpg)):
        assert not any(ch.isspace() for ch in stored_name)
        assert (root / stored_name).read_bytes() == (chapter / original_name).read_bytes()
    assert not (root / "secret.png").exists()
    rewritten, count = _rewrite_content(
        source.read_text(encoding="utf-8"),
        "viking://resources/前言",
        {stored_png, stored_jpg},
        mappings["正文.md"],
    )
    assert count == 2
    assert f"![image](viking://resources/前言/{stored_png})" in rewritten
    assert f'<img src="viking://resources/前言/{stored_jpg}">' in rewritten
    assert f"![example]({png_ref})" in rewritten
    if "%" not in stored_png and "#" not in stored_png:
        rendered = BeautifulSoup(MarkdownIt("commonmark").render(rewritten), "html.parser")
        images = rendered.find_all("img")
        assert (
            len(images) == 6
        )  # Two rewritten and four unchanged refs; the fenced example is text.
        for image, stored_name in zip(images[:2], (stored_png, stored_jpg), strict=True):
            destination = urlsplit(str(image["src"]))
            assert destination.scheme == "viking" and destination.netloc == "resources"
            assert not destination.query and not destination.fragment
            assert unquote(destination.path) == f"/前言/{stored_name}"


@pytest.mark.asyncio
async def test_markdown_image_whitespace_normalization_deduplicates_collisions(tmp_path: Path):
    Image.new("RGB", (64, 64), "red").save(tmp_path / "a_b.png")
    Image.new("RGB", (64, 64), "blue").save(tmp_path / "a b.png")
    source = tmp_path / "doc.md"
    source.write_text("![exact](a_b.png)\n![spaced](a%20b.png)\n", encoding="utf-8")

    result = await MarkdownParser().parse(
        source, parse_output_store=LocalParseOutputStore(str(tmp_path / "output"))
    )
    assert result.artifact_ref is not None
    root = Path(result.artifact_ref.root) / result.artifact_ref.resource_rel
    mappings = json.loads((root / IMAGE_MAPPINGS_FILENAME).read_text(encoding="utf-8"))
    assert mappings == {"doc.md": {"a_b.png": "a_b.png", "a%20b.png": "a_b_1.png"}}
    assert (root / "a_b.png").read_bytes() == (tmp_path / "a_b.png").read_bytes()
    assert (root / "a_b_1.png").read_bytes() == (tmp_path / "a b.png").read_bytes()

    rewritten, count = _rewrite_content(
        source.read_text(encoding="utf-8"),
        "viking://resources/doc",
        {"a_b.png", "a_b_1.png"},
        mappings["doc.md"],
    )
    assert count == 2
    assert "![exact](viking://resources/doc/a_b.png)" in rewritten
    assert "![spaced](viking://resources/doc/a_b_1.png)" in rewritten


@pytest.mark.asyncio
async def test_unpack_artifact_writes_image_mapping_sidecar(tmp_path: Path):
    zip_path = tmp_path / "artifact.zip"
    with zipfile.ZipFile(zip_path, "w") as archive:
        archive.writestr("artifact/Ov测试_1.md", "![image](Ov测试_1_img1.png)\n")
        archive.writestr("artifact/Ov测试_1_img1.png", b"png")
        archive.writestr(
            "artifact/.IMAGE_MAPPINGS.JSON",
            '{"untrusted.md":{"bad.png":"bad.png"}}',
        )

    fake_fs = _FakeVikingFS()
    api = UnderstandingAPI.__new__(UnderstandingAPI)
    with patch("openviking.parse.understanding_api.get_viking_fs", return_value=fake_fs):
        artifact_ref = await api._unpack_zip_to_temp_dir(zip_path, "resource")

    assert artifact_ref.root == "viking://temp/artifact"
    assert artifact_ref.resource_rel == "resource"
    sidecar_uri = f"{artifact_ref.root}/resource/{IMAGE_MAPPINGS_FILENAME}"
    assert f"{artifact_ref.root}/resource/.IMAGE_MAPPINGS.JSON" not in fake_fs.files
    assert json.loads(fake_fs.files[sidecar_uri]) == {
        "Ov测试_1.md": {"Ov测试_1_img1.png": "Ov测试_1_img1.png"}
    }
    assert fake_fs.files[f"{artifact_ref.root}/resource/Ov测试_1_img1.png"] == b"png"


@pytest.mark.asyncio
async def test_unpack_artifact_normalizes_whitespace_paths_and_mappings(tmp_path: Path):
    zip_path = tmp_path / "artifact_spaces.zip"
    md_text = "\n".join(
        [
            "![raw](前言 12_img3.jpg)",
            "![encoded](space%20name.png)",
            "![angle](<中文 图.png>)",
            "![exact](a_b.png)",
            "![colliding](a b.png)",
            "![zh](前言_12_img1.jpg)",
        ]
    )
    with zipfile.ZipFile(zip_path, "w") as archive:
        archive.writestr("artifact/前言 1/前言 12.md", md_text)
        archive.writestr("artifact/前言 1/前言 12_img3.jpg", b"jpg-spaced")
        archive.writestr("artifact/前言 1/space name.png", b"png-spaced")
        archive.writestr("artifact/前言 1/中文 图.png", b"png-zh-spaced")
        archive.writestr("artifact/前言 1/a_b.png", b"png-exact")
        archive.writestr("artifact/前言 1/a b.png", b"png-colliding")
        archive.writestr("artifact/前言 1/前言_12_img1.jpg", b"jpg-zh")

    fake_fs = _FakeVikingFS()
    api = UnderstandingAPI.__new__(UnderstandingAPI)
    with patch("openviking.parse.understanding_api.get_viking_fs", return_value=fake_fs):
        artifact_ref = await api._unpack_zip_to_temp_dir(zip_path, "my report")

    assert artifact_ref.resource_rel == "my_report"
    prefix = f"{artifact_ref.root}/my_report/前言_1"
    assert fake_fs.files[f"{prefix}/前言_12_img3.jpg"] == b"jpg-spaced"
    assert fake_fs.files[f"{prefix}/space_name.png"] == b"png-spaced"
    assert fake_fs.files[f"{prefix}/中文_图.png"] == b"png-zh-spaced"
    assert fake_fs.files[f"{prefix}/a_b.png"] == b"png-exact"
    assert fake_fs.files[f"{prefix}/a_b_1.png"] == b"png-colliding"
    assert fake_fs.files[f"{prefix}/前言_12_img1.jpg"] == b"jpg-zh"
    assert all(not any(ch.isspace() for ch in uri) for uri in fake_fs.files)

    sidecar = json.loads(fake_fs.files[f"{artifact_ref.root}/my_report/{IMAGE_MAPPINGS_FILENAME}"])
    assert sidecar == {
        "前言_1/前言_12.md": {
            "前言 12_img3.jpg": "前言_12_img3.jpg",
            "space%20name.png": "space_name.png",
            "<中文 图.png>": "中文_图.png",
            "a_b.png": "a_b.png",
            "a b.png": "a_b_1.png",
            "前言_12_img1.jpg": "前言_12_img1.jpg",
        }
    }

    rewritten, count = _rewrite_content(
        md_text,
        "viking://resources/my_report/前言_1",
        set(sidecar["前言_1/前言_12.md"].values()),
        sidecar["前言_1/前言_12.md"],
    )
    assert count == 6
    assert "![raw](viking://resources/my_report/前言_1/前言_12_img3.jpg)" in rewritten
    assert "![encoded](viking://resources/my_report/前言_1/space_name.png)" in rewritten
    assert "![angle](viking://resources/my_report/前言_1/中文_图.png)" in rewritten
    assert "![exact](viking://resources/my_report/前言_1/a_b.png)" in rewritten
    assert "![colliding](viking://resources/my_report/前言_1/a_b_1.png)" in rewritten
    assert "![zh](viking://resources/my_report/前言_1/前言_12_img1.jpg)" in rewritten
    assert "%E5" not in rewritten and "%20" not in rewritten

    for spoofed in (".artifact manifest.json", ".image mappings.json"):
        bad_zip = tmp_path / f"bad_{spoofed.replace(' ', '_')}.zip"
        with zipfile.ZipFile(bad_zip, "w") as archive:
            archive.writestr("artifact/doc.md", "ok")
            archive.writestr(f"artifact/{spoofed}", "{}")
        with pytest.raises(InvalidArgumentError, match="internal control file"):
            await UnderstandingAPI.import_artifact(
                bad_zip, parse_output_store=LocalParseOutputStore(str(tmp_path / "bad_out"))
            )


@pytest.mark.asyncio
async def test_unpack_artifact_cleans_temp_on_failure(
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

    # Cancellation during async writes still cleans up the temp artifact.
    valid_zip = tmp_path / "valid.zip"
    with zipfile.ZipFile(valid_zip, "w") as archive:
        archive.writestr("content.md", "ok")

    async def cancel_write(_uri, _content):
        raise asyncio.CancelledError

    monkeypatch.setattr(fake_fs, "write_file_bytes", cancel_write)
    with (
        patch("openviking.parse.understanding_api.get_viking_fs", return_value=fake_fs),
        pytest.raises(asyncio.CancelledError),
    ):
        await UnderstandingAPI.import_artifact(valid_zip)
    assert len(fake_fs.deleted_temps) == 2

    # Empty packages (only sidecar metadata) are rejected before creating output.
    empty_zip = tmp_path / "empty.zip"
    with zipfile.ZipFile(empty_zip, "w") as archive:
        archive.writestr(IMAGE_MAPPINGS_FILENAME, "{}")
    output = tmp_path / "output"
    with pytest.raises(InvalidArgumentError, match="no non-empty content files"):
        await UnderstandingAPI.import_artifact(
            empty_zip, parse_output_store=LocalParseOutputStore(str(output))
        )
    assert not list(output.iterdir())


@pytest.mark.asyncio
async def test_unpack_artifact_supports_local_output_store(tmp_path: Path):
    zip_path = tmp_path / "artifact.zip"
    with zipfile.ZipFile(zip_path, "w") as archive:
        archive.writestr("artifact/section.md", "content")

    store = LocalParseOutputStore(str(tmp_path / "artifacts"))
    api = UnderstandingAPI.__new__(UnderstandingAPI)
    ref = await api._unpack_zip_to_temp_dir(zip_path, "resource", parse_output_store=store)

    assert ref.backend == "local"
    assert ref.resource_rel == "resource"
    assert Path(ref.root, "resource", "section.md").read_text() == "content"
    assert set(await read_artifact_manifest(store, ref)) == {"resource/section.md"}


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
