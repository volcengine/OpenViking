# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Image abstracts must remain readable, cited evidence in Compile."""

import asyncio
import base64
import json
import random
import threading
import time
from dataclasses import asdict
from io import BytesIO
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, Mock, call

import httpx
import pytest
from PIL import Image, ImageDraw, ImageOps
from pydantic import BaseModel
from vikingbot.agent.tools.base import MultimodalToolResult, ToolContext
from vikingbot.agent.tools.compile import CompileImageReadTool
from vikingbot.agent.tools.ov_file import VikingMultiReadTool
from vikingbot.bus.queue import MessageBus
from vikingbot.compile import sources as compile_sources
from vikingbot.compile.hashing import content_hash
from vikingbot.compile.loop import CompileLoop, record_system_prompts
from vikingbot.compile.models import CompileFailure, CompileLimits, SanitizedCompileRequest
from vikingbot.compile.pipeline import Pipeline
from vikingbot.compile.service import BotCompileService, _CompileProvider
from vikingbot.compile.skill_resources import EvidenceReader
from vikingbot.compile.sources import pack_source_shards, read_source, split_source
from vikingbot.config import loader
from vikingbot.config.schema import Config, SessionKey
from vikingbot.integrations.langfuse import LangfuseClient
from vikingbot.providers.base import LLMProvider, LLMResponse, ToolCallRequest
from vikingbot.sandbox.backends.direct import DirectBackend
from vikingbot.session.manager import SessionManager

from openviking.utils import model_aimd
from openviking.utils.image_input import (
    MAX_COMPILE_IMAGE_DOWNLOAD_BYTES,
    MAX_IMAGE_INPUT_DOWNLOAD_BYTES,
)
from openviking.utils.media_limits import DEFAULT_IMAGE_PREVIEW_MAX_DIMENSION
from openviking_cli.exceptions import InvalidArgumentError, NotFoundError

URI = "viking://resources/cedar/diagram.png"
TEXT = "viking://resources/cedar/notes.md"
IMAGE_ABSTRACT = "# Diagram abstract\nRetry limit: 7."


@pytest.fixture
async def runtime(request, tmp_path):
    image = Image.new("RGB", (400, 100), "white")
    ImageDraw.Draw(image).text((10, 30), "RETRY LIMIT: 7", fill="black")
    output = BytesIO()
    image.save(output, format="PNG")
    png = output.getvalue()
    client = SimpleNamespace(
        stat=AsyncMock(return_value={"size": len(png)}),
        download_bytes=AsyncMock(return_value=png),
        read_raw=AsyncMock(return_value="# Cedar\n![settings](diagram.png)\n"),
        read_content=AsyncMock(return_value=IMAGE_ABSTRACT),
    )
    provider = SimpleNamespace(
        supports_tool_result_media=Mock(return_value=False), chat=AsyncMock()
    )
    provider.chat_stream = LLMProvider.chat_stream.__get__(provider)
    key = SessionKey(type="cli", channel_id="default", chat_id="compile-image")
    config = Config()
    sandbox = DirectBackend(config.sandbox, key, tmp_path)
    manager = SimpleNamespace(
        get_sandbox=AsyncMock(return_value=sandbox), to_workspace_id=lambda key: "compile-image"
    )
    queue = model_aimd.OfflineModelQueue(4)
    loop = CompileLoop(
        conversation_key=key,
        bus=MessageBus(),
        provider=_CompileProvider(provider, queue),
        workspace=tmp_path,
        model="vision-test",
        config=config,
        sandbox_manager=manager,
        session_manager=SessionManager(tmp_path),
    )
    pipeline = Pipeline(
        client=client,
        sandbox=sandbox,
        loop=loop,
        session_key=key,
        connection=None,
        limits=CompileLimits(),
        skill="Cite source facts.",
        usage={},
        request=SanitizedCompileRequest(
            **{
                "from": ["viking://resources/cedar"],
                "to": getattr(request, "param", "viking://resources/wiki"),
                "changes": {
                    "base": None,
                    "head": None,
                    "diff_dirs": [],
                    "full_dirs": ["viking://resources/cedar"],
                    "execution": {"mode": "full"},
                },
                "skill": "viking://agent/skills/llm-wiki",
                "instruction": "Use image-only facts.",
            }
        ),
    )
    pipeline.skill_dir = ".remote-skill/test/llm-wiki"
    await sandbox.start()
    try:
        yield pipeline, png
    finally:
        queue.close()
        await sandbox.stop()


async def seed(runtime):
    pipeline, _ = runtime

    async def inputs():
        materials = [(uri, await read_source(pipeline.client, uri)) for uri in (TEXT, URI)]
        for batch in pack_source_shards(materials, pipeline.limits):
            yield batch

    shards = await pipeline.seed(inputs())
    return shards[-1][-1]


class ImageAnswer(BaseModel):
    answer: str


def image_assignment(source):
    return {
        "inputs": [
            {
                "id": source.source_id,
                "payload": {**source.metadata, "source_ranges": [source.source_id]},
            }
        ]
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("backend,status", [("volcengine", 200), ("openai", 200), ("openai", 429)])
async def test_compile_image_abstract_reaches_chat_completion_wire(
    runtime, tmp_path, monkeypatch, backend, status
):
    """Serialize the stored image abstract as text through the provider SDK."""
    from openai import AsyncOpenAI
    from vikingbot.cli.commands import _make_provider
    from volcenginesdkarkruntime import AsyncArk

    pipeline, _ = runtime
    model = "doubao-seed-2.1-lite"
    api_base = "https://ark.cn-beijing.volces.com/api/coding/v3"
    selected = {
        "provider": backend,
        "model": model,
        "api_base": api_base,
        "api_key": "test-key",
        "max_retries": 0,
    }
    config_path = tmp_path / "ov.conf"
    config_path.write_text(json.dumps({"vlm": selected}))
    monkeypatch.setattr(loader, "CONFIG_PATH", config_path)
    monkeypatch.setenv("OPENVIKING_CONFIG_FILE", str(config_path))
    pipeline.loop.provider._provider = _make_provider(
        loader.load_config(), langfuse_client=LangfuseClient()
    )
    pipeline.loop.model = model
    image = await seed(runtime)

    call = {
        "id": "read-image",
        "type": "function",
        "function": {
            "name": "read_evidence",
            "arguments": json.dumps({"source_range": image.source_id}),
        },
    }
    answer = {"answer": URI}
    replies: list[dict[str, Any]] = [
        {"role": "assistant", "content": None, "tool_calls": [call]},
        {"role": "assistant", "content": json.dumps(answer)},
    ]
    requests = []
    queue = pipeline.loop.provider._queue
    monkeypatch.setattr(model_aimd, "MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0)
    limited = False

    def handle(request):
        nonlocal limited
        assert queue.active == 1
        if status == 429 and not limited:
            limited = True
            return httpx.Response(429, json={"error": {"message": "rate limited"}})
        body = json.loads(request.content)
        assert str(request.url) == f"{api_base}/chat/completions" and body["model"] == model
        requests.append(body)
        reply = replies[len(requests) - 1]
        chunk = {
            "id": "compile-test",
            "object": "chat.completion.chunk",
            "created": 0,
            "model": model,
            "choices": [
                {
                    "index": 0,
                    "delta": reply,
                    "finish_reason": "tool_calls" if reply.get("tool_calls") else "stop",
                }
            ],
        }
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text=f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n",
        )

    vlm = pipeline.loop.provider._provider._vlm.inner
    sdk_type = AsyncArk if backend == "volcengine" else AsyncOpenAI
    async with (
        httpx.AsyncClient(transport=httpx.MockTransport(handle)) as http,
        sdk_type(
            api_key=vlm.api_key, base_url=vlm.api_base, http_client=http, max_retries=0
        ) as sdk,
    ):
        monkeypatch.setattr(vlm, "get_async_client", lambda: sdk)
        response = pipeline.ask(
            "compile",
            "Inspect the image abstract.",
            image_assignment(image),
            ImageAnswer,
            worker="image-reader",
            reader=EvidenceReader(pipeline.files, image_assignment(image)),
        )
        assert (await response).answer == URI
        assert queue.window.limit == (2 if status == 429 else 4)

    history = SessionManager(tmp_path).get_or_create(pipeline.loop.conversation_key)
    prompts = [
        [m["content"] for m in request["messages"] if m["role"] == "system"] for request in requests
    ]
    assert len(prompts) == 2 and len(prompts[0]) == 1 and prompts[1] == prompts[0]
    assert [
        (m["stage"], m["worker"], m["role"], m["content"])
        for m in history.messages
        if m.get("kind") == "system_prompt"
    ] == [("compile", "image-reader", "system", prompts[0][0])]
    sent = requests[-1]["messages"]
    serialized = json.dumps(sent)
    assert URI in serialized and "Diagram abstract" in serialized and "Retry limit: 7." in serialized and "base64," not in serialized
    assert not any(p["type"] == "image_url" for m in sent if m["role"] == "user" and isinstance(m["content"], list) for p in m["content"])


async def test_compile_records_distinct_system_prompts_across_workers(runtime, tmp_path):
    pipeline, _ = runtime

    async def capture(worker, content):
        with pipeline.loop.capture_system_prompts(pipeline.session_key, worker=worker):
            await record_system_prompts([{"role": "system", "content": content}])

    await asyncio.gather(capture("a", "compile"), capture("b", "compile"))
    await capture("b", "summarize")
    await capture("a", "compile")

    history = SessionManager(tmp_path).get_or_create(pipeline.loop.conversation_key)
    assert [m["content"] for m in history.messages] == ["compile", "summarize"]


async def test_pipeline_inventory_combines_full_files_and_every_diff_page(runtime):
    pipeline, _ = runtime
    root, full = "viking://resources/cedar", "viking://resources/full"
    uris = [f"{root}/{i:03}.md" for i in range(101)]
    changes = {"diff_dirs": [root], "full_dirs": [full], "base": "base", "head": "head"}
    pipeline.client.diff_paths = AsyncMock(
        side_effect=lambda dirs, base, head, offset: {
            "changes": [{"uri": uri, "change_type": "added"} for uri in uris[:100]]
            if not offset
            else [{"uri": uri, "change_type": "modified"} for uri in uris[99:]]
            + [{"uri": f"{root}/deleted.md", "change_type": "deleted"}],
            "has_more": not offset,
            "next_offset": 100,
        }
    )
    directories = [full + "/nested" * depth for depth in range(5)]
    full_files = [f"{full}/{i:03}.md" for i in range(500)] + [f"{directories[-1]}/notes.md"]
    listings = {
        parent: [{"uri": child, "isDir": True}]
        for parent, child in zip(directories[:-1], directories[1:], strict=True)
    }
    listings[full] += [{"uri": uri} for uri in full_files[:-1]]
    listings[directories[-1]] = [{"uri": full_files[-1]}]
    pipeline.client.stat = AsyncMock(return_value={"isDir": True})
    pipeline.client.list_resources = AsyncMock(
        side_effect=lambda uri, node_limit, offset: listings[uri][offset : offset + node_limit]
    )
    service = BotCompileService.__new__(BotCompileService)
    request = pipeline.request.model_copy(update={"changes": changes})
    files, notices = await service._list_pipeline_source_files(pipeline.client, request)
    assert files == sorted([*uris, *full_files])
    assert notices == [{"uri": f"{root}/deleted.md", "change_type": "deleted"}]
    assert pipeline.client.diff_paths.await_args_list == [
        call([root], base="base", head="head", offset=offset) for offset in (0, 100)
    ]


async def test_directory_plan_pipeline_seeds_every_file_before_planning(runtime):
    pipeline, _ = runtime
    uris = [f"viking://resources/cedar/{i}.md" for i in range(100)]
    pipeline.changes = {"diff_dirs": [], "full_dirs": pipeline.request.from_, "head": "head"}
    pipeline.client.list_resources = AsyncMock(return_value=[])
    pipeline.loop.provider._provider.chat.side_effect = CompileFailure(
        "TEST_STOP", "Planning reached", stage="pipeline"
    )

    async def batches():
        yield [part for uri in uris for part in split_source(uri, "fact", 40_000)]

    with pytest.raises(CompileFailure, match="Planning reached"):
        await pipeline.run(batches())
    assert {e["uri"] for e in pipeline.evidence.values()} == set(uris)
    calls = pipeline.loop.provider._provider.chat.await_args_list
    assert len(calls) == 1
    planned = json.loads(calls[-1].kwargs["messages"][1]["content"])
    assert planned["source_summary"]["file_count"] == 100


@pytest.mark.asyncio
async def test_image_abstract_snapshot_preserves_worker_text_and_assignment_bounds(runtime):
    pipeline, _ = runtime
    image = await seed(runtime)
    data = image_assignment(image)
    get = AsyncMock(wraps=pipeline.files.get)
    reader = EvidenceReader(SimpleNamespace(get=get), data)

    result = await reader.execute(source_range=image.source_id)

    get.assert_awaited_once_with(f"sources/{image.source_id}")
    payload, stored = json.loads(result), await pipeline.files.get(f"sources/{image.source_id}")
    assert isinstance(result, str) and payload["text"] == stored["text"] == IMAGE_ABSTRACT and payload["representation"] == stored["representation"] == compile_sources.IMAGE_ABSTRACT_REPRESENTATION and payload["complete"] is True and stored["hash"] == content_hash(IMAGE_ABSTRACT) and "image" not in payload and "image" not in stored
    assert not pipeline.client.stat.await_count and not pipeline.client.download_bytes.await_count
    get.reset_mock()
    assert json.loads(await reader.execute(source_range=image.source_id, start_line=2, end_line=2))["excerpts"] == [{"start_line": 2, "end_line": 2, "text": "Retry limit: 7."}] and get.await_count == 1
    with pytest.raises(ValueError, match="outside this assignment"):
        await reader.execute(source_range="foreign")


@pytest.mark.asyncio
@pytest.mark.parametrize("effect,exc", [
    (NotFoundError(URI, resource_type="index"), compile_sources.UnsupportedSource), (NotFoundError(URI), NotFoundError),
    (InvalidArgumentError(f"abstract is not supported for namespace: {URI}"), compile_sources.UnsupportedSource), (InvalidArgumentError("bad request"), InvalidArgumentError),
    ("", compile_sources.UnsupportedSource), ("Image summary generation failed", compile_sources.UnsupportedSource), ("SVG image (format not supported by VLM)", compile_sources.UnsupportedSource), ("Unsupported image format: invalid ICO", compile_sources.UnsupportedSource),
    (RuntimeError("index unavailable"), RuntimeError),
])
async def test_image_without_abstract_is_unsupported_without_reading_original(runtime, effect, exc):
    pipeline, _ = runtime
    setattr(pipeline.client.read_content, "side_effect" if isinstance(effect, Exception) else "return_value", effect)
    with pytest.raises(exc) as caught:
        await read_source(pipeline.client, URI)
    assert exc is not compile_sources.UnsupportedSource or caught.value.code == "IMAGE_ABSTRACT_UNAVAILABLE"
    assert not pipeline.client.read_raw.await_count and not pipeline.client.stat.await_count and not pipeline.client.download_bytes.await_count


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["notes.md", "config.ts"])
async def test_text_reads_remain_exact_even_without_media_support(runtime, name):
    pipeline, _ = runtime
    pipeline.loop.provider._provider.supports_tool_result_media.return_value = False
    text = await read_source(pipeline.client, f"viking://resources/{name}")
    assert text == pipeline.client.read_raw.return_value
    assert "".join(p.content for p in split_source(TEXT, text, 1024)) == text
    assert all(p.as_assignment() == asdict(p) for p in split_source(TEXT, text, 1024))


@pytest.mark.asyncio
async def test_image_abstract_assignments_use_the_text_shard_budget(runtime):
    pipeline, _ = runtime
    limits = CompileLimits(shard_chars=100)
    pipeline.client.read_content.return_value = "x" * 40
    batches = pack_source_shards([(u, await read_source(pipeline.client, u)) for u in (URI.replace("diagram", str(i)) for i in range(5))], limits)
    assert [len(b) for b in batches] == [2, 2, 1] and all(p.representation == compile_sources.IMAGE_ABSTRACT_REPRESENTATION for b in batches for p in b) and all(0 < sum(p.input_chars for p in b) <= limits.shard_chars for b in batches) and not pipeline.client.download_bytes.await_count
    abstract = "# Diagram\n\n" + "\n\n".join(f"Fact {i}: {'x' * 30}" for i in range(20))
    pipeline.client.read_content.return_value = abstract
    parts = split_source(URI, await read_source(pipeline.client, URI), 100)
    assert len(parts) > 1 and "".join(p.content for p in parts) == abstract and all(p.representation == compile_sources.IMAGE_ABSTRACT_REPRESENTATION and p.uri == URI for p in parts)


def test_small_sources_share_a_shard_within_the_character_budget():
    """One shard is one worker's input, so small files share it and keep reading order."""
    limits = CompileLimits(shard_chars=100)
    materials = [(TEXT.replace("notes", f"note{index}"), "x" * 40) for index in range(5)]
    shards = pack_source_shards(materials, limits)
    assert [[part.uri.rsplit("/", 1)[1] for part in shard] for shard in shards] == [
        ["note0.md", "note1.md"],
        ["note2.md", "note3.md"],
        ["note4.md"],
    ]
    assert all(sum(part.input_chars for part in shard) <= 100 for shard in shards)


@pytest.mark.asyncio
async def test_memory_image_reader_rejects_changed_original(runtime):
    pipeline, _ = runtime
    read = VikingMultiReadTool()
    read._get_client, read._release_client = AsyncMock(return_value=pipeline.client), AsyncMock()
    reader = CompileImageReadTool(read, {URI: "changed-source-hash"})
    result = await reader.execute(ToolContext(), uris=[URI])
    assert not isinstance(result, MultimodalToolResult)
    assert "Source image changed after preparation" in result
    assert "base64," not in result


@pytest.fixture(scope="module")
def large_png():
    image = Image.frombytes("RGB", (1800, 1000), random.Random(6713).randbytes(1800 * 1000 * 3))
    output = BytesIO()
    image.save(output, format="PNG")
    return output.getvalue()


@pytest.mark.asyncio
@pytest.mark.parametrize("transparent", [False, True])
async def test_large_image_is_compressed_without_changing_source_identity(
    runtime, large_png, transparent
):
    pipeline, _ = runtime
    original = large_png
    if transparent:
        with Image.open(BytesIO(original)) as image:
            image = image.convert("RGBA")
            image.paste((0, 0, 0, 0), (0, 0, 100, 100))
            output = BytesIO()
            image.save(output, format="PNG")
            original = output.getvalue()
    assert len(original) > VikingMultiReadTool._MAX_INLINE_MEDIA_BYTES
    pipeline.client.stat.return_value = {"size": len(original)}
    pipeline.client.download_bytes.return_value = original

    result = await VikingMultiReadTool._read_image(pipeline.client, URI)

    assert result["success"]
    image_part = result["image"]
    assert image_part["image_url"]["url"].startswith("data:image/jpeg;base64,")
    rendition = base64.b64decode(image_part["image_url"]["url"].split(",", 1)[1])
    assert len(rendition) < len(original)
    assert len(rendition) <= VikingMultiReadTool._MAX_INLINE_MEDIA_BYTES
    assert result["sha256"] == content_hash(original)
    with Image.open(BytesIO(rendition)) as rendition_image:
        assert rendition_image.size == (1800, 1000)
        if transparent:
            assert rendition_image.getpixel((50, 50)) == (255, 255, 255)


@pytest.mark.parametrize("case", ["long_edge", "download_size"])
async def test_compile_normalizes_images_on_preload_and_worker_reread(runtime, case):
    pipeline, _ = runtime
    limit = DEFAULT_IMAGE_PREVIEW_MAX_DIMENSION
    if case == "long_edge":
        image = Image.new("RGB", (limit * 2, 128), "white")
    else:
        width = limit + 52
        pixels = random.Random(6713).randbytes(width * width * 3)
        image = Image.frombytes("RGB", (width, width), pixels)
    with image, BytesIO() as output:
        image.save(output, format="PNG")
        original = output.getvalue()
    client = pipeline.client
    client.stat.return_value = {"size": len(original)}
    client.download_bytes.return_value = original

    native = await VikingMultiReadTool._read_image(client, URI)
    if case == "long_edge":
        assert len(original) < VikingMultiReadTool._MAX_INLINE_MEDIA_BYTES
        assert native["media_bytes"] == len(original)
    else:
        assert MAX_IMAGE_INPUT_DOWNLOAD_BYTES < len(original) <= MAX_COMPILE_IMAGE_DOWNLOAD_BYTES
        assert not native["success"]
        client.download_bytes.assert_not_awaited()

    source = await VikingMultiReadTool._read_image(client, URI, for_compile=True)
    url = source["image"]["image_url"]["url"]
    assert url.startswith("data:image/jpeg;base64,")
    rendition = base64.b64decode(url.split(",", 1)[1])
    with Image.open(BytesIO(rendition)) as preview:
        assert preview.size == (limit, 64 if case == "long_edge" else limit)
    assert len(rendition) <= VikingMultiReadTool._MAX_INLINE_MEDIA_BYTES
    assert source["sha256"] == content_hash(original)

    reader = CompileImageReadTool(VikingMultiReadTool(), {URI: source["sha256"]})
    result = await reader._read_image(client, URI)
    assert result["image"] == source["image"]
    assert result["media_bytes"] == len(rendition)
    assert result["sha256"] == source["sha256"]


async def test_compile_resizes_when_full_resolution_encoding_exceeds_budget(
    runtime, large_png, monkeypatch
):
    pipeline, _ = runtime
    pipeline.client.stat.return_value = {"size": len(large_png)}
    pipeline.client.download_bytes.return_value = large_png
    budget = 750_000
    monkeypatch.setattr(VikingMultiReadTool, "_MAX_INLINE_MEDIA_BYTES", budget)

    source = await VikingMultiReadTool._read_image(pipeline.client, URI, for_compile=True)
    data = base64.b64decode(source["image"]["image_url"]["url"].split(",", 1)[1])
    assert len(data) <= budget
    with Image.open(BytesIO(data)) as preview:
        assert preview.size == (900, 500)


@pytest.mark.asyncio
async def test_image_download_budget_and_inline_passthrough(runtime, monkeypatch):
    from vikingbot.agent.tools import ov_file

    pipeline, png = runtime
    pipeline.client.stat.return_value = {"size": ov_file.MAX_IMAGE_INPUT_DOWNLOAD_BYTES + 1}
    result = await VikingMultiReadTool._read_image(pipeline.client, URI)
    assert not result["success"]
    pipeline.client.download_bytes.assert_not_awaited()

    pipeline.client.stat.return_value = {"size": len(png)}
    pipeline.client.download_bytes.return_value = png

    def unexpected_decode(*args):
        raise AssertionError("Inline-sized images must not be decoded")

    monkeypatch.setattr(ov_file, "compress_image_input", unexpected_decode)
    result = await VikingMultiReadTool._read_image(pipeline.client, URI)
    assert result["success"]
    assert base64.b64decode(result["image"]["image_url"]["url"].split(",", 1)[1]) == png


@pytest.mark.asyncio
async def test_image_pixel_budget_precedes_decode(runtime, large_png, monkeypatch):
    pipeline, _ = runtime
    pipeline.client.stat.return_value = {"size": len(large_png)}
    pipeline.client.download_bytes.return_value = large_png
    monkeypatch.setattr("openviking.utils.image_input.MAX_IMAGE_INPUT_DECODE_PIXELS", 1)

    def unexpected_load(*args, **kwargs):
        raise AssertionError("Pixel budget must be checked before decoding")

    monkeypatch.setattr("PIL.PngImagePlugin.PngImageFile.load", unexpected_load)
    with pytest.raises(ValueError, match="pixel decode budget"):
        await VikingMultiReadTool._read_image(pipeline.client, URI)


@pytest.mark.asyncio
async def test_concurrent_image_reads_share_conversion_budget(runtime, large_png, monkeypatch):
    from vikingbot.agent.tools import ov_file

    pipeline, _ = runtime
    pipeline.client.stat.return_value = {"size": len(large_png)}
    pipeline.client.download_bytes.return_value = large_png
    compress, transpose = ov_file.compress_image_input, ImageOps.exif_transpose
    ready, lock = threading.Barrier(2), threading.Lock()
    active = peak = 0

    def synchronized_compress(*args):
        ready.wait(timeout=5)
        return compress(*args)

    def observed_transpose(image):
        nonlocal active, peak
        with lock:
            active += 1
            peak = max(peak, active)
        try:
            time.sleep(0.02)
            return transpose(image)
        finally:
            with lock:
                active -= 1

    monkeypatch.setattr(ov_file, "compress_image_input", synchronized_compress)
    monkeypatch.setattr(ImageOps, "exif_transpose", observed_transpose)
    results = await asyncio.gather(
        VikingMultiReadTool._read_image(pipeline.client, URI),
        VikingMultiReadTool._read_image(pipeline.client, URI),
    )
    assert all(result["success"] for result in results)
    assert peak == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("runtime", ["viking://user/default/memories/cedar"], indirect=True)
async def test_memory_file_worker_uses_image_abstract(runtime):
    pipeline, _ = runtime
    image = await seed(runtime)
    assignment = image_assignment(image)
    sandbox = pipeline.files.sandbox
    markdown = f"Retry limit: 7. [Source]({URI})"

    def respond(messages, **kwargs):
        turn = pipeline.loop.provider._provider.chat.await_count
        if turn == 1:
            assert "View image sources with read_evidence" not in messages[0]["content"]
            tool = ToolCallRequest("assignment", "read_file", {"path": "assignment.json"}, 0)
        elif turn == 2:
            assert "base64," not in json.dumps(messages)
            assigned = json.loads(next(m["content"] for m in messages if m["role"] == "tool"))
            assert assigned["to"] == pipeline.target and assigned["changes"] == pipeline.changes
            assert assigned["inputs"] == assignment["inputs"]
            tool = ToolCallRequest("bundle", "read_file", {"path": "inputs/shard.md"}, 0)
        elif turn == 3:
            bundle = messages[-1]["content"]
            assert all(s in bundle for s in ("Source type: VLM image abstract", f"Parent document: {URI}", f"Image URI: {URI}", "# Diagram abstract", "Retry limit: 7."))
            tool = ToolCallRequest(
                "write", "write_file", {"path": "cedar.md", "content": markdown}, 0
            )
        else:
            return LLMResponse(content="Done")
        return LLMResponse(content="", tool_calls=[tool])

    pipeline.loop.provider._provider.chat.side_effect = respond
    pipeline.timestamp = "2026-11-14T00:00:00Z"
    [document] = await pipeline.generate(
        "map",
        "Cite original sources.",
        assignment,
        [image.source_id],
        stage="map",
    )
    assert document.path == "cedar.md"
    assert await sandbox.read_file(document.workspace_path) == markdown


@pytest.mark.asyncio
async def test_list_source_files_applies_exclude_globs():
    """Excluded mid-tree directories are skipped during compile source inventory."""
    root = "viking://resources/infra"
    pages = {
        root: [
            {"uri": f"{root}/README.md", "isDir": False},
            {"uri": f"{root}/charts", "isDir": True},
        ],
        f"{root}/charts": [
            {"uri": f"{root}/charts/foo", "isDir": True},
        ],
        f"{root}/charts/foo": [
            {"uri": f"{root}/charts/foo/values.yaml", "isDir": False},
            {"uri": f"{root}/charts/foo/foo-1.2.3", "isDir": True},
        ],
        f"{root}/charts/foo/foo-1.2.3": [
            {"uri": f"{root}/charts/foo/foo-1.2.3/Chart.yaml", "isDir": False},
        ],
    }

    async def list_resources(directory, node_limit=500, offset=0):
        entries = pages.get(directory, [])
        return entries[offset : offset + node_limit]

    client = SimpleNamespace(
        stat=AsyncMock(return_value={"isDir": True}),
        list_resources=AsyncMock(side_effect=list_resources),
    )
    service = BotCompileService.__new__(BotCompileService)
    files = await BotCompileService._list_source_files(
        service,
        client,
        [root],
        exclude=["**/*-[0-9]*.[0-9]*.[0-9]*/**"],
    )
    assert files == [
        f"{root}/README.md",
        f"{root}/charts/foo/values.yaml",
    ]
    listed_dirs = {call.args[0] for call in client.list_resources.await_args_list}
    assert f"{root}/charts/foo/foo-1.2.3" not in listed_dirs
