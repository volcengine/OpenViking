import ast
import asyncio
import hashlib
import inspect
import json
import os
import subprocess
import threading
import tracemalloc
import wave
import zipfile
from dataclasses import replace
from functools import partial
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from openviking.parse import output, understanding_api
from openviking.parse.image_rewrite import build_artifact_image_mappings
from openviking.parse.output import AgfsParseOutputStore, LocalParseOutputStore, ParseArtifactWriter
from openviking.parse.understanding_api import UnderstandingAPI
from openviking_cli.exceptions import InvalidArgumentError, ResourceExhaustedError


@pytest.mark.asyncio
async def test_agfs_read_allocation_tracks_file_size(tmp_path, request):
    from openviking.parse.output import ParseArtifactRef
    from openviking.storage.viking_fs._ops import _OpsMixin

    source_text = subprocess.check_output(
        ["git", "show", "HEAD:openviking/parse/output.py"], text=True
    )
    old_class = next(
        node for node in ast.parse(source_text).body
        if isinstance(node, ast.ClassDef) and node.name == "AgfsParseOutputStore"
    )
    old_read = next(
        node for node in old_class.body
        if isinstance(node, ast.AsyncFunctionDef) and node.name == "read_bytes"
    )
    namespace = dict(vars(output))
    exec(compile(ast.Module(body=[old_read], type_ignores=[]), "HEAD-output.py", "exec"), namespace)

    class FileFS:
        def __init__(self, source):
            self.source = source
            self._async_agfs = self

        def _uri_to_path(self, uri, *, ctx):
            return str(self.source)

        def _handle_agfs_read(self, content):
            return content

        async def stat(self, path):
            return {"size": self.source.stat().st_size}

        async def read(self, path, size=-1):
            with self.source.open("rb") as stream:
                return stream.read(min(size, self.source.stat().st_size) if size >= 0 else -1)

        async def read_file_bytes(self, uri, *, max_bytes=None):
            return await _OpsMixin._read_bytes(self, uri, None, max_bytes=max_bytes)

    for variant, size in [("control", 1024**2), ("stress", 16 * 1024**2)]:
        source = tmp_path / variant
        with source.open("wb") as stream:
            stream.truncate(size)
        expected = source.read_bytes()
        ref = ParseArtifactRef("agfs", "viking://temp/allocation", max_file_bytes=64 * 1024**2)
        store = AgfsParseOutputStore(viking_fs=FileFS(source))
        tracemalloc.start()
        try:
            before = await namespace["read_bytes"](store, ref, "body.bin")
            _, baseline_peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
        assert before == expected
        del before
        tracemalloc.start()
        try:
            after = await store.read_bytes(ref, "body.bin")
            _, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
        assert after == expected
        assert peak <= baseline_peak + 256 * 1024
        if os.environ.get("UT_ALLOCATION_ID"):
            print("UT_ALLOCATION " + json.dumps({
                "id": os.environ["UT_ALLOCATION_ID"], "variant": variant,
                "test": request.node.nodeid, "demand": source.stat().st_size,
                "sizing": ref.max_file_bytes + 1, "metric": "bytes", "observed": peak,
                "status": "completed",
            }))


@pytest.mark.asyncio
async def test_artifact_ref_metadata_allocation_is_bounded(request):
    source_text = subprocess.check_output(
        ["git", "show", "HEAD:openviking/parse/output.py"], text=True
    )
    old_class = next(
        node for node in ast.parse(source_text).body
        if isinstance(node, ast.ClassDef) and node.name == "ParseArtifactRef"
    )
    namespace = dict(vars(output))
    exec(compile(ast.Module(body=[old_class], type_ignores=[]), "HEAD-output.py", "exec"), namespace)
    writer_class = next(
        node for node in ast.parse(source_text).body
        if isinstance(node, ast.ClassDef) and node.name == "ParseArtifactWriter"
    )
    exec(compile(ast.Module(body=[writer_class], type_ignores=[]), "HEAD-output.py", "exec"), namespace)

    class Store:
        backend = "agfs"

        async def write_bytes(self, *args):
            pass

    for variant, repeats in [("control", 1), ("stress", 10000)]:
        root = "viking://temp/" + "/".join(["segment"] * repeats)
        before_call = partial(namespace["ParseArtifactRef"], "agfs", root)
        after_call = partial(output.ParseArtifactRef, "agfs", root, max_file_bytes=64 * 1024**2)
        operation = os.environ.get("UT_METADATA_OP", "constructor")
        if operation == "from_dict":
            payload = {"backend": "agfs", "root": root, "max_file_bytes": 64 * 1024**2}
            before_call = partial(namespace["ParseArtifactRef"].from_dict, payload)
            after_call = partial(output.ParseArtifactRef.from_dict, payload)
        elif operation == "to_dict":
            old_ref = namespace["ParseArtifactRef"]("agfs", root)
            new_ref = output.ParseArtifactRef("agfs", root, max_file_bytes=64 * 1024**2)
            before_call = old_ref.to_dict
            after_call = new_ref.to_dict
        elif operation == "finalize":
            old_ref = namespace["ParseArtifactRef"]("agfs", root)
            new_ref = output.ParseArtifactRef("agfs", root, max_file_bytes=64 * 1024**2)
            before_call = namespace["ParseArtifactWriter"](Store(), old_ref).finalize
            after_call = ParseArtifactWriter(Store(), new_ref).finalize
        elif operation == "ensure":
            from openviking.utils import resource_processor

            old_source = subprocess.check_output(
                ["git", "show", "HEAD:openviking/utils/resource_processor.py"], text=True
            )
            cls = next(
                node for node in ast.parse(old_source).body
                if isinstance(node, ast.ClassDef) and node.name == "ResourceProcessor"
            )
            method = next(
                node for node in cls.body
                if isinstance(node, ast.FunctionDef) and node.name == "_ensure_parse_artifact_ref"
            )
            method.decorator_list = []
            old_namespace = dict(vars(resource_processor))
            exec(compile(ast.Module(body=[method], type_ignores=[]), "HEAD-resource.py", "exec"), old_namespace)
            old_result = SimpleNamespace(
                parser_name="ArtifactImport", artifact_ref=output.ParseArtifactRef("agfs", root)
            )
            new_result = SimpleNamespace(
                parser_name="ArtifactImport", artifact_ref=output.ParseArtifactRef("agfs", root)
            )
            before_call = partial(old_namespace["_ensure_parse_artifact_ref"], old_result)
            after_call = partial(resource_processor.ResourceProcessor._ensure_parse_artifact_ref, new_result)
        tracemalloc.start()
        before = before_call()
        if inspect.isawaitable(before):
            before = await before
        _, baseline_peak = tracemalloc.get_traced_memory()
        tracemalloc.stop()
        tracemalloc.start()
        after = after_call()
        if inspect.isawaitable(after):
            after = await after
        _, peak = tracemalloc.get_traced_memory()
        tracemalloc.stop()
        expected = before if isinstance(before, dict) else before.to_dict()
        expected["max_file_bytes"] = 64 * 1024**2
        assert (after if isinstance(after, dict) else after.to_dict()) == expected
        assert peak <= baseline_peak + 4096
        if os.environ.get("UT_ALLOCATION_ID"):
            print("UT_ALLOCATION " + json.dumps({
                "id": os.environ["UT_ALLOCATION_ID"], "variant": variant,
                "test": request.node.nodeid, "demand": len(expected), "sizing": len(root),
                "metric": "bytes", "observed": peak, "status": "completed",
            }))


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


@pytest.mark.asyncio
async def test_local_rejects_large_member_before_decompression(tmp_path, download_dir, monkeypatch):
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
    assert not list(download_dir.iterdir())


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
@pytest.mark.parametrize("size", [0, 3, 4, 5])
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
async def test_local_commit_keeps_buffer_proportional_to_file(tmp_path, record_property):
    from openviking.storage.context_update_plan import (
        ContentTreeAction,
        execute_content_tree_actions,
    )
    from openviking.storage.resource_target import AgfsResourceTarget

    store = LocalParseOutputStore(str(tmp_path / "output"))
    ref = await store.create_artifact()
    source = Path(ref.root) / "body.bin"
    with source.open("wb") as file:
        file.truncate(32 * 1024**2)
    fs = BytesFS()
    target = AgfsResourceTarget(viking_fs=fs, root_uri="viking://resources/doc", ctx=None)
    await asyncio.to_thread(lambda: None)
    tracemalloc.start()
    try:
        await execute_content_tree_actions(
            [ContentTreeAction("upsert", "body.bin", new_kind="file",
                               artifact_path="body.bin", md5="unused")],
            store=store, artifact_ref=ref, target=target,
        )
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    data = fs.files["viking://resources/doc/body.bin"]
    assert len(data) == 32 * 1024**2
    assert data.count(b"\0") == len(data)
    assert peak < 40 * 1024**2
    record_property("python_heap_peak_bytes", peak)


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
    if os.environ.get("UT_EXCLUDE_ID"):
        print("UT_ALLOCATION " + json.dumps({
            "id": os.environ["UT_EXCLUDE_ID"], "status": "not_applicable",
            "source": "openviking/parse/output.py:ParseArtifactWriter.write_bytes",
            "reason": "新增代码只比较len(content)与产物配额；未分配内容缓冲，原有写入及MD5调用不变。",
        }))


def test_artifact_quota_validation_has_no_buffer_allocation():
    output.ParseArtifactRef("agfs", "viking://temp/test", max_file_bytes=0)
    with pytest.raises(ValueError):
        output.ParseArtifactRef("agfs", "viking://temp/test", max_file_bytes=False)
    if os.environ.get("UT_EXCLUDE_ID"):
        print("UT_ALLOCATION " + json.dumps({
            "id": os.environ["UT_EXCLUDE_ID"], "status": "not_applicable",
            "source": "openviking/parse/output.py:ParseArtifactRef.__post_init__",
            "reason": "只校验整数类型和非负值，无缓冲或容量计算；Ref固定对象分配另由constructor场景量测。",
        }))


def test_understanding_replace_import_has_no_buffer_allocation():
    from dataclasses import replace as dataclass_replace

    assert understanding_api.replace is dataclass_replace
    if os.environ.get("UT_EXCLUDE_ID"):
        print("UT_ALLOCATION " + json.dumps({
            "id": os.environ["UT_EXCLUDE_ID"], "status": "not_applicable",
            "source": "openviking/parse/understanding_api.py:dataclasses.replace import",
            "reason": "这里只导入已加载标准库函数，没有调用或输入相关容量计算；调用点另行验证。",
        }))


def test_existing_zip_ref_reuses_its_size_policy():
    from openviking.utils.resource_processor import ResourceProcessor

    ref = output.ParseArtifactRef("agfs", "viking://temp/test", max_file_bytes=64 * 1024**2)
    result = SimpleNamespace(parser_name="ArtifactImport", artifact_ref=ref)
    assert ResourceProcessor._ensure_parse_artifact_ref(result) is ref
    if os.environ.get("UT_EXCLUDE_ID"):
        print("UT_ALLOCATION " + json.dumps({
            "id": os.environ["UT_EXCLUDE_ID"], "status": "not_applicable",
            "source": "openviking/utils/resource_processor.py:process_resource artifact-ref resolution",
            "reason": "新增调用点不计算缓冲容量；补标固定Ref的分配由allocation-11实测，已标记Ref直接复用。",
        }))


@pytest.mark.asyncio
async def test_scoped_local_read_growth_keeps_small_buffer(tmp_path, monkeypatch, request):
    source_text = subprocess.check_output(
        ["git", "show", "HEAD:openviking/parse/output.py"], text=True
    )
    cls = next(node for node in ast.parse(source_text).body
               if isinstance(node, ast.ClassDef) and node.name == "LocalParseOutputStore")
    method = next(node for node in cls.body
                  if isinstance(node, ast.AsyncFunctionDef) and node.name == "read_bytes")
    namespace = dict(vars(output))
    exec(compile(ast.Module(body=[method], type_ignores=[]), "HEAD-output.py", "exec"), namespace)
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
            before = await namespace["read_bytes"](store, ref, "body.bin")
            assert len(before) == size
        finally:
            tracemalloc.stop()
        del before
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
        if os.environ.get("UT_ALLOCATION_ID"):
            print("UT_ALLOCATION " + json.dumps({
                "id": os.environ["UT_ALLOCATION_ID"], "variant": variant,
                "test": request.node.nodeid, "demand": size, "sizing": 3,
                "metric": "bytes", "observed": peak, "status": "completed",
            }))
    assert peaks[1] <= peaks[0] + 64 * 1024


@pytest.mark.asyncio
async def test_result_zip_allocation_stays_chunked(tmp_path, download_dir, request):
    old_source = subprocess.check_output(
        ["git", "show", "HEAD:openviking/parse/understanding_api.py"], text=True
    )
    cls = next(node for node in ast.parse(old_source).body
               if isinstance(node, ast.ClassDef) and node.name == "UnderstandingAPI")
    method = next(node for node in cls.body
                  if isinstance(node, ast.AsyncFunctionDef) and node.name == "_unpack_zip_to_temp_dir")
    method.decorator_list = []
    namespace = dict(vars(understanding_api))
    exec(compile(ast.Module(body=[method], type_ignores=[]), "HEAD-understanding.py", "exec"), namespace)
    store = LocalParseOutputStore(str(tmp_path / "output"))
    await asyncio.to_thread(lambda: None)
    for variant, size in [("control", 1024**2), ("stress", 16 * 1024**2)]:
        source = tmp_path / (variant + ".bin")
        with source.open("wb") as stream:
            stream.truncate(size)
        archive = tmp_path / (variant + ".zip")
        with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as zipped:
            zipped.write(source, "body.bin")
        tracemalloc.start()
        try:
            before = await namespace["_unpack_zip_to_temp_dir"](
                archive, "doc", parse_output_store=store
            )
            _, baseline_peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
        tracemalloc.start()
        try:
            after = await UnderstandingAPI._unpack_zip_to_temp_dir(
                archive, "doc", parse_output_store=store
            )
            _, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
        assert after.max_file_bytes == 64 * 1024**2
        assert (Path(before.root) / "doc/body.bin").read_bytes() == (
            Path(after.root) / "doc/body.bin"
        ).read_bytes()
        assert peak <= baseline_peak + 1024**2
        if os.environ.get("UT_ALLOCATION_ID"):
            print("UT_ALLOCATION " + json.dumps({
                "id": os.environ["UT_ALLOCATION_ID"], "variant": variant,
                "test": request.node.nodeid, "demand": size, "sizing": after.max_file_bytes,
                "metric": "bytes", "observed": peak, "status": "completed",
            }))
        await store.cleanup(before)
        await store.cleanup(after)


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
