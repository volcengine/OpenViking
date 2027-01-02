import asyncio
import hashlib
import json
import tracemalloc
import wave
import zipfile
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.parse import output, understanding_api
from openviking.parse.image_rewrite import build_artifact_image_mappings
from openviking.parse.output import AgfsParseOutputStore, LocalParseOutputStore, ParseArtifactWriter
from openviking.parse.understanding_api import UnderstandingAPI
from openviking_cli.exceptions import InvalidArgumentError, ResourceExhaustedError


@pytest.fixture
def parser_temp_dir(tmp_path, monkeypatch):
    root = tmp_path / "parser-temp"
    root.mkdir()
    monkeypatch.setattr(understanding_api, "get_parser_download_temp_dir", lambda: root)
    return root


@pytest.mark.asyncio
async def test_local_large_members_use_bounded_memory(tmp_path, parser_temp_dir):
    source = tmp_path / "body.bin"
    with source.open("wb") as file:
        file.truncate(16 * 1024**2)
    archive = tmp_path / "body.zip"
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as file:
        file.write(source, "doc/one.bin")
        file.write(source, "doc/two.bin")
    store = LocalParseOutputStore(str(tmp_path / "output"))
    await asyncio.to_thread(lambda: None)
    tracemalloc.start()
    try:
        ref = await UnderstandingAPI._unpack_zip_to_temp_dir(
            archive, "doc", parse_output_store=store
        )
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert peak < 8 * 1024**2
    assert (Path(ref.root) / "doc/one.bin").stat().st_size == 16 * 1024**2
    manifest = json.loads((Path(ref.root) / ".artifact_manifest.json").read_text())
    expected = hashlib.md5(source.read_bytes(), usedforsecurity=False).hexdigest()
    assert manifest == {"doc/one.bin": expected, "doc/two.bin": expected}
    assert not list(parser_temp_dir.iterdir())


@pytest.mark.asyncio
async def test_local_rejects_large_member_before_decompression(tmp_path, parser_temp_dir, monkeypatch):
    archive = tmp_path / "body.zip"
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as file:
        with file.open("body.bin", "w") as member:
            chunk = b"\0" * output.PARSE_FILE_CHUNK_SIZE
            for _ in range(output.PARSE_FILE_BUFFER_LIMIT // len(chunk)):
                member.write(chunk)
            member.write(b"\0")
    store = LocalParseOutputStore(str(tmp_path / "output"))

    def forbid(*args, **kwargs):
        raise AssertionError("Oversized member was decompressed")

    monkeypatch.setattr(zipfile.ZipFile, "open", forbid)
    with pytest.raises(InvalidArgumentError, match="buffer limit"):
        await UnderstandingAPI.import_artifact(archive, parse_output_store=store)
    assert not list((tmp_path / "output").iterdir())
    assert not list(parser_temp_dir.iterdir())


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", ["read", "commit", "privacy"])
async def test_large_local_artifact_rejected_before_read(
    tmp_path, monkeypatch, record_property, phase
):
    from openviking.storage.context_update_plan import (
        ContentTreeAction,
        execute_content_tree_actions,
    )
    from openviking.storage.resource_target import AgfsResourceTarget
    from openviking.utils.resource_processor import ResourceProcessor, _DocRelStore

    store = LocalParseOutputStore(str(tmp_path / "output"))
    ref = output.ParseArtifactRef.from_dict(
        replace(await store.create_artifact(), max_file_bytes=64 * 1024**2).to_dict()
    )
    await store.mkdir(ref, "doc")
    source = Path(ref.root) / "doc/body.bin"
    with source.open("wb") as file:
        file.truncate(10 * 1024**3)

    def forbid(*args, **kwargs):
        raise AssertionError("Oversized file was read without a limit")

    monkeypatch.setattr(Path, "read_bytes", forbid)
    fs = BytesFS()
    target = AgfsResourceTarget(viking_fs=fs, root_uri="viking://resources/doc", ctx=None)
    sanitizer = SimpleNamespace(
        settings_for_uri=AsyncMock(return_value=object()),
        sanitize_for_write=AsyncMock(),
    )
    processor = ResourceProcessor.__new__(ResourceProcessor)
    processor.set_privacy_sanitizer(sanitizer)
    await asyncio.to_thread(lambda: None)
    tracemalloc.start()
    try:
        with pytest.raises(ValueError, match="buffer limit"):
            if phase == "read":
                await store.read_bytes(ref, "doc/body.bin")
            elif phase == "commit":
                await execute_content_tree_actions(
                    [
                        ContentTreeAction(
                            "upsert", "body.bin", new_kind="file",
                            artifact_path="body.bin", md5="unused",
                        )
                    ],
                    store=_DocRelStore(store, "doc"),
                    artifact_ref=ref,
                    target=target,
                )
            else:
                await processor._sanitize_parse_artifact(
                    store=store,
                    artifact_ref=ref,
                    doc_rel="doc",
                    target_root_uri="viking://resources/doc",
                    ctx=None,
                )
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert peak < 8 * 1024**2
    record_property("python_heap_peak_bytes", peak)
    assert not fs.files
    sanitizer.sanitize_for_write.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("size", [0, 4, 5])
async def test_local_artifact_read_buffer_boundary(tmp_path, monkeypatch, size):
    store = LocalParseOutputStore(str(tmp_path / "output"))
    ref = replace(await store.create_artifact(), max_file_bytes=4)
    await store.write_bytes(ref, "body.bin", b"x" * size)
    if size > 4:
        with pytest.raises(ValueError, match="buffer limit"):
            await store.read_bytes(ref, "body.bin")
    else:
        assert await store.read_bytes(ref, "body.bin") == b"x" * size


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "reported_size,buffer_limit,message", [(4, 4, "buffer limit"), (3, 10, "grew")]
)
async def test_local_read_rejects_growth_after_size_check(
    tmp_path, monkeypatch, reported_size, buffer_limit, message
):
    store = LocalParseOutputStore(str(tmp_path / "output"))
    ref = replace(await store.create_artifact(), max_file_bytes=buffer_limit)
    await store.write_bytes(ref, "body.bin", b"12345")
    source = Path(ref.root) / "body.bin"
    stat = Path.stat
    monkeypatch.setattr(
        Path, "stat",
        lambda path, *args, **kwargs: (
            SimpleNamespace(st_size=reported_size) if path == source else stat(path, *args, **kwargs)
        ),
    )
    with pytest.raises(ValueError, match=message):
        await store.read_bytes(ref, "body.bin")


@pytest.mark.asyncio
async def test_agfs_rejects_large_artifact_before_backend_read():
    from openviking.parse.output import ParseArtifactRef
    from openviking.storage.viking_fs._ops import _OpsMixin
    from openviking_cli.exceptions import ResourceExhaustedError

    class FS:
        _async_agfs = SimpleNamespace(
            stat=AsyncMock(return_value={"size": 10 * 1024**3}),
            read=AsyncMock(side_effect=AssertionError("Oversized file was read")),
        )

        def _uri_to_path(self, uri, *, ctx):
            return uri

        async def read_file_bytes(self, uri, *, max_bytes=None):
            return await _OpsMixin._read_bytes(self, uri, None, max_bytes=max_bytes)

    fs = FS()
    store = AgfsParseOutputStore(viking_fs=fs)
    with pytest.raises(ResourceExhaustedError, match="read size limit"):
        await store.read_bytes(
            ParseArtifactRef.from_dict(
                ParseArtifactRef("agfs", "viking://temp/test", max_file_bytes=64 * 1024**2).to_dict()
            ),
            "body.bin",
        )
    fs._async_agfs.read.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("backend", ["local", "agfs"])
async def test_regular_large_audio_keeps_unrestricted_read(tmp_path, backend):
    from openviking.parse.parsers.media.audio import AudioParser
    from openviking.utils.resource_processor import ResourceProcessor

    source = tmp_path / "large.wav"
    data_size = 65 * 1024**2 - 44
    chunk = b"\0" * 1024**2
    with wave.open(str(source), "wb") as audio:
        audio.setnchannels(2)
        audio.setsampwidth(2)
        audio.setframerate(44100)
        for _ in range(data_size // len(chunk)):
            audio.writeframesraw(chunk)
        audio.writeframesraw(chunk[:data_size % len(chunk)])
    assert source.stat().st_size == 65 * 1024**2
    store = (
        LocalParseOutputStore(str(tmp_path / "output"))
        if backend == "local" else AgfsParseOutputStore(viking_fs=BytesFS())
    )
    result = await AudioParser().parse(source, parse_output_store=store)
    ref = ResourceProcessor._ensure_parse_artifact_ref(result)
    ref = output.ParseArtifactRef.from_dict(ref.to_dict())
    assert ref.max_file_bytes is None
    assert "max_file_bytes" not in ref.to_dict()
    assert await store.read_bytes(ref, ref.resource_rel + "/large.wav") == source.read_bytes()
    await store.cleanup(ref)


@pytest.mark.asyncio
@pytest.mark.parametrize("parser_name", ["ArtifactImport", "UnderstandingAPI"])
async def test_result_zip_legacy_ref_gets_read_limit(tmp_path, parser_name):
    from openviking.utils.resource_processor import ResourceProcessor

    store = LocalParseOutputStore(str(tmp_path / "output"))
    legacy = output.ParseArtifactRef.from_dict((await store.create_artifact()).to_dict())
    with (Path(legacy.root) / "body.bin").open("wb") as stream:
        stream.truncate(10 * 1024**3)
    result = SimpleNamespace(artifact_ref=legacy, parser_name=parser_name)
    ref = ResourceProcessor._ensure_parse_artifact_ref(result)
    assert ref.max_file_bytes == 64 * 1024**2
    assert result.artifact_ref is ref
    recovered = output.ParseArtifactRef.from_dict(ref.to_dict())
    with pytest.raises(ValueError):
        await store.read_bytes(recovered, "body.bin")


@pytest.mark.asyncio
async def test_result_zip_writer_preserves_and_enforces_limit(tmp_path):
    store = LocalParseOutputStore(str(tmp_path / "output"))
    writer = await ParseArtifactWriter.create(store)
    writer.ref = replace(writer.ref, max_file_bytes=4)
    await writer.write_bytes("body.bin", b"1234")
    with pytest.raises(ValueError):
        await writer.write_bytes("large.bin", b"12345")
    ref = output.ParseArtifactRef.from_dict((await writer.finalize()).to_dict())
    assert ref.max_file_bytes == 4
    assert await store.read_bytes(ref, "body.bin") == b"1234"
    assert not (Path(ref.root) / "large.bin").exists()


@pytest.mark.asyncio
async def test_scoped_local_read_growth_keeps_small_buffer(tmp_path, monkeypatch):
    store = LocalParseOutputStore(str(tmp_path / "output"))
    ref = replace(await store.create_artifact(), max_file_bytes=64 * 1024**2)
    source = Path(ref.root) / "body.bin"
    stat = Path.stat
    await asyncio.to_thread(lambda: None)
    peaks = []
    for variant, size in [("control", 2), ("stress", 16 * 1024**2)]:
        with source.open("wb") as stream:
            stream.truncate(size)
        monkeypatch.setattr(Path, "stat", lambda path, *args, **kwargs:
                            SimpleNamespace(st_size=2) if path == source else stat(path, *args, **kwargs))
        tracemalloc.start()
        try:
            if variant == "control":
                assert await store.read_bytes(ref, "body.bin") == b"\0\0"
            else:
                with pytest.raises(ValueError):
                    await store.read_bytes(ref, "body.bin")
            _, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
        peaks.append(peak)
    assert peaks[1] <= peaks[0] + 64 * 1024


@pytest.mark.parametrize("value", [-1, True, "64", 1.5])
def test_artifact_ref_rejects_invalid_file_limit(value):
    with pytest.raises(ValueError):
        output.ParseArtifactRef.from_dict({
            "backend": "agfs", "root": "viking://temp/test", "max_file_bytes": value,
        })


class BytesFS:
    def __init__(self):
        self.files = {}
        self.deleted = []

    def create_temp_uri(self):
        return "viking://temp/test"

    async def mkdir(self, *args, **kwargs):
        pass

    async def write_file_bytes(self, uri, content, **kwargs):
        self.files[uri] = content

    async def read_file_bytes(self, uri, *, max_bytes=None, **kwargs):
        content = self.files[uri]
        if max_bytes is not None and len(content) > max_bytes:
            raise ResourceExhaustedError("File exceeds the configured read size limit")
        return content

    async def delete_temp(self, uri):
        self.deleted.append(uri)


@pytest.mark.asyncio
async def test_bytes_only_store_preserves_digest_and_rejects_oversize(tmp_path, monkeypatch):
    fs = BytesFS()
    writer = await ParseArtifactWriter.create(AgfsParseOutputStore(viking_fs=fs))
    source = tmp_path / "body.bin"
    source.write_bytes(b"data")
    await writer.write_file("body.bin", source)
    await writer.finalize()
    assert fs.files["viking://temp/test/body.bin"] == b"data"
    manifest = json.loads(fs.files["viking://temp/test/.artifact_manifest.json"])
    assert manifest["body.bin"] == hashlib.md5(b"data", usedforsecurity=False).hexdigest()
    monkeypatch.setattr(output, "PARSE_FILE_BUFFER_LIMIT", 3)
    with pytest.raises(ValueError, match="buffer limit"):
        await writer.write_file("too-large.bin", source)
    assert "viking://temp/test/too-large.bin" not in fs.files


@pytest.mark.asyncio
async def test_bytes_backend_rejects_large_member_before_decompression(
    tmp_path, parser_temp_dir, monkeypatch
):
    archive = tmp_path / "body.zip"
    with zipfile.ZipFile(archive, "w") as file:
        file.writestr("body.bin", b"12345")
    fs = BytesFS()
    store = AgfsParseOutputStore(viking_fs=fs)
    monkeypatch.setattr(store, "file_buffer_limit", 4)

    def forbid(*args, **kwargs):
        raise AssertionError("Oversized member was decompressed")

    monkeypatch.setattr(zipfile.ZipFile, "open", forbid)
    with pytest.raises(InvalidArgumentError, match="buffer limit"):
        await UnderstandingAPI.import_artifact(archive, parse_output_store=store)
    assert not fs.files
    assert fs.deleted == ["viking://temp/test"]
    assert not list(parser_temp_dir.iterdir())


def test_large_markdown_rejected_before_full_read(tmp_path, monkeypatch):
    (tmp_path / "body.md").write_text("large")

    def forbid(*args, **kwargs):
        raise AssertionError("Oversized Markdown was read")

    monkeypatch.setattr(Path, "read_text", forbid)
    with pytest.raises(ValueError, match="buffer limit"):
        build_artifact_image_mappings(tmp_path, max_file_bytes=4)


@pytest.mark.parametrize("compression", [zipfile.ZIP_BZIP2, zipfile.ZIP_LZMA])
def test_non_bounded_decoders_rejected_before_member_read(tmp_path, monkeypatch, compression):
    path = tmp_path / "compressed.zip"
    with zipfile.ZipFile(path, "w", compression=compression) as archive:
        archive.writestr("body.bin", b"data")

    def forbid(*args, **kwargs):
        raise AssertionError("Unbounded decoder was started")

    monkeypatch.setattr(zipfile.ZipFile, "open", forbid)
    with pytest.raises(ValueError, match="compression method"):
        UnderstandingAPI._extract_zip_artifact(path, tmp_path / "output")


def test_directory_members_do_not_use_the_file_buffer_limit(tmp_path):
    path = tmp_path / "directory.zip"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("folder\\", b"ignored directory data", compress_type=zipfile.ZIP_BZIP2)
        archive.writestr("folder/body.bin", b"data")
    UnderstandingAPI._extract_zip_artifact(path, tmp_path / "out", max_file_bytes=4)
    assert (tmp_path / "out/folder/body.bin").read_bytes() == b"data"
