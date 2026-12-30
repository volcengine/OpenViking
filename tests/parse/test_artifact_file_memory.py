import asyncio
import hashlib
import json
import threading
import tracemalloc
import zipfile
from pathlib import Path

import httpx
import pytest

from openviking.parse import output, understanding_api
from openviking.parse.image_rewrite import build_artifact_image_mappings
from openviking.parse.output import AgfsParseOutputStore, LocalParseOutputStore, ParseArtifactWriter
from openviking.parse.understanding_api import UnderstandingAPI
from openviking_cli.exceptions import InvalidArgumentError


@pytest.fixture
def download_dir(tmp_path, monkeypatch):
    root = tmp_path / "downloads"
    root.mkdir()
    monkeypatch.setattr(understanding_api, "get_parser_download_temp_dir", lambda: root)
    return root


@pytest.mark.asyncio
async def test_local_large_members_use_bounded_memory(tmp_path, download_dir):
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
    assert not list(download_dir.iterdir())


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
    tmp_path, download_dir, monkeypatch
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
    assert not list(download_dir.iterdir())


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


class Stream(httpx.AsyncByteStream):
    def __init__(self, fail=False):
        self.fail, self.consumed = fail, False

    async def __aiter__(self):
        self.consumed = True
        for index in range(128):
            yield b"x" * (128 * 1024)
            if self.fail and index == 8:
                raise httpx.ReadTimeout("failed download")


@pytest.mark.asyncio
@pytest.mark.parametrize("fail", [False, True])
async def test_raw_download_has_bounded_memory_and_cleans_failure(download_dir, monkeypatch, fail):
    client = httpx.AsyncClient
    transport = httpx.MockTransport(lambda request: httpx.Response(200, stream=Stream(fail)))
    monkeypatch.setattr(
        understanding_api.httpx,
        "AsyncClient",
        lambda **kwargs: client(transport=transport, **kwargs),
    )
    tracemalloc.start()
    try:
        if fail:
            with pytest.raises(httpx.ReadTimeout):
                await UnderstandingAPI.__new__(UnderstandingAPI)._download_zip(
                    "https://example.test/a.zip"
                )
            assert not list(download_dir.iterdir())
        else:
            path = await UnderstandingAPI.__new__(UnderstandingAPI)._download_zip(
                "https://example.test/a.zip"
            )
            assert path.stat().st_size == 16 * 1024**2
            path.unlink()
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert peak < 8 * 1024**2


@pytest.mark.asyncio
async def test_http_decoding_does_not_run_before_memory_bound(download_dir, monkeypatch):
    stream = Stream()
    client = httpx.AsyncClient

    def response(request):
        assert request.headers["accept-encoding"] == "identity"
        return httpx.Response(200, headers={"Content-Encoding": "gzip"}, stream=stream)

    transport = httpx.MockTransport(response)
    monkeypatch.setattr(
        understanding_api.httpx,
        "AsyncClient",
        lambda **kwargs: client(transport=transport, **kwargs),
    )
    with pytest.raises(ValueError, match="identity Content-Encoding"):
        await UnderstandingAPI.__new__(UnderstandingAPI)._download_zip("https://example.test/a.zip")
    assert not stream.consumed
    assert not list(download_dir.iterdir())


@pytest.mark.asyncio
async def test_cancel_during_download_close_still_deletes_partial_file(download_dir, monkeypatch):
    original = understanding_api.tempfile.NamedTemporaryFile
    started, release = threading.Event(), threading.Event()

    class Output:
        def __init__(self, wrapped):
            self.wrapped, self.name = wrapped, wrapped.name

        def write(self, data):
            return self.wrapped.write(data)

        def close(self):
            started.set()
            assert release.wait(2)
            self.wrapped.close()

    monkeypatch.setattr(
        understanding_api.tempfile,
        "NamedTemporaryFile",
        lambda **kwargs: Output(original(**kwargs)),
    )
    client = httpx.AsyncClient
    transport = httpx.MockTransport(lambda request: httpx.Response(200, stream=Stream(True)))
    monkeypatch.setattr(
        understanding_api.httpx,
        "AsyncClient",
        lambda **kwargs: client(transport=transport, **kwargs),
    )
    task = asyncio.create_task(
        UnderstandingAPI.__new__(UnderstandingAPI)._download_zip("https://example.test/a.zip")
    )
    assert await asyncio.to_thread(started.wait, 2)
    task.cancel()
    await asyncio.sleep(0)
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 2)
    assert not list(download_dir.iterdir())
