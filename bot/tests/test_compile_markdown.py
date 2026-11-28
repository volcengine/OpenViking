"""Markdown compile stage selection, isolated file workers and publication boundaries."""

import asyncio
import hashlib
import json
import shlex
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from pydantic import ValidationError
from vikingbot.agent.tools.base import ToolContext
from vikingbot.agent.tools.compile import CompileChildTool
from vikingbot.agent.tools.filesystem import WriteFileTool
from vikingbot.bus.queue import MessageBus
from vikingbot.compile import pipeline as compile_pipeline
from vikingbot.compile import simple
from vikingbot.compile.models import (
    CompileFailure,
    CompileLimits,
    CompileRequest,
    CompileTask,
    SanitizedCompileRequest,
)
from vikingbot.compile.ops import finalize
from vikingbot.compile.ops import reduce as reduce_op
from vikingbot.compile.ops.shuffle import Shuffle
from vikingbot.compile.pipeline import Pipeline
from vikingbot.compile.plan import Contract, PlanProposal, Routing, Transform, parse_plan
from vikingbot.compile.results import Document, Group, RouteResponse
from vikingbot.compile.service import BotCompileService
from vikingbot.compile.sources import split_source
from vikingbot.config.schema import Config, SessionKey
from vikingbot.providers.base import LLMProvider, LLMResponse, ToolCallRequest
from vikingbot.sandbox.backends.direct import DirectBackend
from vikingbot.session.manager import SessionManager

from openviking.utils.compile_recovery import source_set_digest
from openviking_cli.exceptions import NotFoundError

MAP_ONLY = "drafts = p.map(sources, task=contract.extract)\np.finalize(drafts, into=target)"
INVALID_FRONTMATTER = "---\ntype: concept\ntitle: Rules\n description: invalid\n---\n"
MERGE = (
    "drafts = p.map(sources, task=contract.extract)\n"
    "groups = p.shuffle(drafts, by=contract.routing)\n"
    "files = p.reduce(groups, task=contract.reduce)\np.finalize(files, into=target)"
)


def contract(merge=False):
    extract = Transform(instructions="Write source facts as Markdown.")
    if not merge:
        return Contract(extract=extract)
    return Contract(
        extract=extract,
        routing=Routing(instructions="Group complementary facts about one topic."),
        reduce=Transform(instructions="Merge Markdown, preserving source references."),
    )


class Provider(LLMProvider):
    def get_default_model(self):
        return "test-model"

    async def chat(self, **kwargs):
        raise AssertionError("A test response must be configured")


@pytest.fixture
async def pipeline(tmp_path):
    config = Config()
    key = SessionKey(type="cli", channel_id="test", chat_id="markdown")
    sandbox = DirectBackend(config.sandbox, key, tmp_path)
    await sandbox.start()
    provider = Provider()
    client = SimpleNamespace(
        stat=AsyncMock(side_effect=NotFoundError("file")),
        list_resources=AsyncMock(return_value=[]),
        read_raw=AsyncMock(return_value="source fact"),
        download_bytes=AsyncMock(side_effect=NotFoundError("file")),
        batch_write=AsyncMock(return_value={"created": ["viking://resources/wiki/topic.md"]}),
    )
    manager = SimpleNamespace(
        get_sandbox=AsyncMock(return_value=sandbox), to_workspace_id=lambda key: "test"
    )
    loop = simple.CompileLoop(
        conversation_key=key,
        bus=MessageBus(),
        provider=provider,
        workspace=tmp_path,
        model="test-model",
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
        limits=CompileLimits(source_concurrency=1, merge_concurrency=1),
        request=SanitizedCompileRequest(
            from_=["viking://resources/source"],
            to="viking://resources/wiki",
            skill="viking://agent/skills/wiki",
            instruction="Compile facts.",
        ),
        skill="Write Markdown with original source citations.",
        usage={},
    )
    pipeline.contract = contract()
    pipeline.timestamp = "2026-11-14T00:00:00Z"
    yield pipeline
    await sandbox.stop()


@pytest.fixture
def agent_loop(pipeline):
    return pipeline.loop, pipeline.session_key, pipeline.loop.sandbox_manager


def test_plan_selects_optional_routing_and_has_no_record_configuration():
    assert [n.op for n in parse_plan(MAP_ONLY, contract())] == ["map", "finalize"]
    assert [n.op for n in parse_plan(MERGE, contract(True))] == [
        "map",
        "shuffle",
        "reduce",
        "finalize",
    ]
    with pytest.raises(ValidationError):
        Transform(instructions="x", output="records")


@pytest.mark.parametrize(
    "program",
    [
        "import os\n" + MAP_ONLY,
        "drafts = p.map(sources, task=contract.extract)\ngroups = p.shuffle(drafts, by=contract.routing)\np.finalize(groups, into=target)",
        "drafts = p.map(sources, task=contract.extract)\nother = p.map(sources, task=contract.extract)\np.finalize(other, into=target)",
        "drafts = p.map(sources, task=contract.extract)\np.finalize(drafts, into=sources)",
    ],
)
def test_plan_rejects_unsafe_or_invalid_flows(program):
    with pytest.raises(ValueError):
        parse_plan(program, contract(True))


async def configure_pipeline(
    pipeline, monkeypatch, merge=False, fail_second=False, invalid_sibling=False
):
    """Use actual file collection with controlled agent jobs and JSON control responses."""
    proposal = PlanProposal(contract=contract(merge), plan=MERGE if merge else MAP_ONLY)

    async def chat(**kwargs):
        system = kwargs["messages"][0]["content"]
        assert all(t["function"]["name"] != "emit" for t in kwargs["tools"])
        assert system.startswith("Choose")
        return LLMResponse(content=proposal.model_dump_json())

    pipeline.loop.provider.chat = AsyncMock(side_effect=chat)
    calls = []

    async def worker(runtime, system, data, *, worker, **labels):
        calls.append(worker)
        root = f"__compile_staging__/drafts/{worker}/output"
        name = "topic.md" if merge or worker == "drafts-0" else "independent.md"
        content = "# Topic\n\n[Source](viking://resources/source/one.md)\n"
        if data.get("documents"):
            assert len(data["documents"]) == 2
            content += "Combined details from both drafts.\n"
        await runtime.files.sandbox.write_file(f"{root}/{name}", content)
        if invalid_sibling:
            await runtime.files.sandbox.write_file(f"{root}/bad.md", INVALID_FRONTMATTER)
        await runtime.files.sandbox.write_file(
            root.rsplit("/", 1)[0] + "/scratch.md", "private scratch"
        )
        if fail_second and worker == "drafts-1":
            raise ValueError("Worker stopped after a partial write")
        return root, "Draft findings."

    monkeypatch.setattr("vikingbot.compile.pipeline.write_drafts", worker)
    return calls


async def sources(count=2):
    for index in range(count):
        yield split_source(f"viking://resources/source/{index}.md", f"Fact {index}", 1000)


@pytest.mark.parametrize("corrected", [True, False])
async def test_plan_corrects_invalid_replies_in_the_same_loop(pipeline, corrected):
    pipeline.limits = pipeline.limits.model_copy(update={"subagent_iterations": 2})
    invalid = PlanProposal(
        contract=contract(), plan=MAP_ONLY.replace("finalize(drafts", "finalize(missing")
    )
    valid = PlanProposal(contract=contract(), plan=MAP_ONLY)
    calls = []

    async def chat(**kwargs):
        assert kwargs["tools"] == []
        calls.append(kwargs["messages"])
        if len(calls) == 2:
            assert any(
                "Unbound or multiply consumed dataset: missing" in m["content"] for m in calls[-1]
            )
        reply = valid if corrected and len(calls) == 2 else invalid
        return LLMResponse(reply.model_dump_json(), usage={"prompt_tokens": 7})

    pipeline.loop.provider.chat = chat
    decision = pipeline.ask(
        "plan", "Choose a plan", {}, PlanProposal, lambda p: parse_plan(p.plan, p.contract)
    )
    if corrected:
        assert await decision == valid
    else:
        with pytest.raises(
            ValueError, match="turn budget.*Unbound or multiply consumed dataset: missing"
        ):
            await decision
    assert len(calls) == 2 and pipeline.usage["prompt_tokens"] == 14


async def test_complex_followup_without_plan_starts_with_planner(pipeline, monkeypatch):
    await configure_pipeline(pipeline, monkeypatch)
    previous = "cmp_previous"
    content = pipeline.request.model_dump_json(by_alias=True, exclude_none=True)
    await pipeline.loop.sessions.append_messages(
        pipeline.loop.conversation_key,
        [
            {"role": "user", "content": content, "task_id": t}
            for t in (previous, pipeline.session_key.chat_id)
        ],
        skip_heartbeat=True,
    )
    pipeline.request.conversation_id = previous
    await pipeline.run(sources(1))
    first = pipeline.loop.provider.chat.await_args_list[0].kwargs["messages"]
    assert first[0]["content"].startswith("Choose")
    assert "previous_task_handoff" not in json.loads(first[1]["content"])


async def test_map_only_collects_only_completed_output_directories(pipeline, monkeypatch):
    calls = await configure_pipeline(pipeline, monkeypatch, fail_second=True)
    bundle = await pipeline.run(sources())
    assert len(calls) == 2 and all(c.startswith("drafts-") for c in calls)
    assert [op["uri"] for op in bundle.operations] == [pipeline.target + "/topic.md"]
    assert pipeline.failures and pipeline.warnings
    shards = await pipeline.files.sandbox.list_files(
        "__compile_staging__/pipeline", max_entries=None
    )
    assert shards and all("/sources/" in entry.path for entry in shards)


async def test_markdown_routing_reaches_reduce_without_publishing_map_drafts(pipeline, monkeypatch):
    calls = await configure_pipeline(pipeline, monkeypatch, merge=True)

    async def route(self, node, documents):
        assert len(documents) == 2
        for doc in documents:
            assert "# Topic" in await pipeline.files.sandbox.read_file(doc.workspace_path)
        return [Group("topic", documents)]

    monkeypatch.setattr(Shuffle, "run", route)
    bundle = await pipeline.run(sources())
    assert len(calls) == 3 and calls[-1] == "files-topic"
    assert len(bundle.operations) == 1
    assert "Combined details" in bundle.operations[0]["content"]
    assert len(pipeline.artifacts) == 1


@pytest.mark.parametrize("ending", ["success", "budget", "truncated"])
async def test_file_worker_uses_existing_tools_without_emit(pipeline, ending):
    read = ToolCallRequest("assignment", "read_file", {"path": "assignment.json"}, 0)
    uris = [pipeline.request.skill + "/template.md", pipeline.target + "/notes.md"]
    pipeline.client.read_content = AsyncMock(side_effect=lambda uri, **_: f"Loaded {uri}")
    remote = ToolCallRequest("remote", "openviking_multi_read", {"uris": uris}, 0)
    denied = ToolCallRequest("denied", "openviking_multi_read", {"uris": pipeline.request.from_}, 0)
    markdown = "# Topic\n\nFacts."
    write = ToolCallRequest("write", "write_file", {"path": "topic.md", "content": markdown}, 0)
    replies = [
        LLMResponse("", tool_calls=[read, remote, denied]),
        LLMResponse("", tool_calls=[write]),
    ]
    if ending != "budget":
        replies.append(
            LLMResponse("Done", finish_reason="length" if ending == "truncated" else "stop")
        )
    pipeline.loop.provider.chat = AsyncMock(side_effect=replies)
    pipeline.limits = pipeline.limits.model_copy(update={"subagent_iterations": len(replies)})
    refs = [f"{index:064x}" for index in range(138)]
    inputs = [{"payload": {"source_ranges": refs}}]
    worker = pipeline.generate("map-0", "Generate Markdown", {"inputs": inputs}, refs, stage="map")
    if ending == "success":
        [document] = await worker
        messages = pipeline.loop.provider.chat.await_args_list[1].kwargs["messages"]
        results = {m["tool_call_id"]: m["content"] for m in messages if m["role"] == "tool"}
        assert json.loads(results["assignment"])["inputs"] == inputs
        assert all(f"Loaded {uri}" in results["remote"] for uri in uris)
        assert "outside the compile request" in results["denied"]
        assert document.worker_summary == "Done"
        assert document.path == "topic.md"
        assert await pipeline.files.sandbox.read_file(document.workspace_path) == markdown
    else:
        with pytest.raises(ValueError, match="turn budget" if ending == "budget" else "length"):
            await worker
    for call in pipeline.loop.provider.chat.await_args_list:
        names = {t["function"]["name"] for t in call.kwargs["tools"]}
        assert {"read_file", "write_file", "edit_file"} <= names
        assert "emit" not in names


@pytest.mark.parametrize("input_path", ["assignment.json", "inputs/0.md"])
async def test_worker_output_paths_and_readonly_inputs(pipeline, agent_loop, input_path):
    loop, key, manager = agent_loop
    root = "__compile_staging__/drafts/private"
    aliases = {input_path: f"{root}/{input_path}"}
    options = {"draft_root": root + "/output", "merge_only": True, "readonly_paths": aliases}
    read, write, edit = [
        CompileChildTool(loop.tools.get(name), **options)
        for name in ("read_file", "write_file", "edit_file")
    ]
    context = ToolContext(session_key=key, sandbox_manager=manager)
    await pipeline.files.sandbox.write_file(aliases[input_path], "input")
    await write.execute(context, path="topic.md", content="before")
    await edit.execute(context, path="topic.md", old_text="before", new_text="after")
    assert await read.execute(context, path="topic.md") == "after"
    assert await pipeline.files.sandbox.read_file(root + "/output/topic.md") == "after"
    assert await read.execute(context, path=input_path) == "input"
    with pytest.raises(ValueError, match="read-only"):
        await write.execute(context, path=input_path, content="changed")


@pytest.mark.parametrize("path", ["../escape.md", "/tmp/escape.md", "viking://resources/escape.md"])
async def test_file_tool_rejects_paths_outside_private_worker(agent_loop, path):
    _, key, manager = agent_loop
    tool = CompileChildTool(WriteFileTool(), "__compile_staging__/drafts/private", merge_only=True)
    with pytest.raises(ValueError):
        await tool.execute(
            ToolContext(session_key=key, sandbox_manager=manager), path=path, content="x"
        )


async def test_markdown_routing_uses_content_and_checks_foreign_decisions(pipeline, monkeypatch):
    pipeline.contract = contract(True)
    docs = [Document("unrelated-name.md", "drafts/a.md"), Document("other-name.md", "drafts/b.md")]
    for doc in docs:
        await pipeline.files.sandbox.write_file(
            doc.workspace_path, "# Retry policy\n\nRetry limit: 7."
        )
    await pipeline.files.sandbox.write_file("drafts/foreign.md", "another batch")
    monkeypatch.setattr(Shuffle, "vectors", AsyncMock(return_value=[[1.0, 0.0], [1.0, 0.0]]))

    async def chat(**kwargs):
        data = json.loads(kwargs["messages"][1]["content"])
        assert all("Retry limit: 7" in d["markdown"] for d in data["documents"])
        assert [t["function"]["name"] for t in kwargs["tools"]] == ["read_file"]
        if kwargs["messages"][-1]["role"] != "tool":
            page = {"path": docs[0].workspace_path, "offset": 3, "limit": 1}
            return LLMResponse(
                "",
                tool_calls=[
                    ToolCallRequest("read", "read_file", page, 0),
                    ToolCallRequest("foreign", "read_file", {"path": "drafts/foreign.md"}, 1),
                ],
            )
        assert [m["content"] for m in kwargs["messages"] if m["role"] == "tool"] == [
            "Retry limit: 7.",
            "Error: File is outside this assignment",
        ]
        return LLMResponse(
            content=json.dumps(
                {
                    "decisions": [
                        {"document": a["document"], "related": a["candidates"], "history": []}
                        for a in data["assignments"]
                    ]
                }
            )
        )

    pipeline.loop.provider.chat = AsyncMock(side_effect=chat)
    node = parse_plan(MERGE, pipeline.contract)[1]
    groups = await Shuffle(pipeline).run(node, docs)
    assert len(groups) == 1 and groups[0].documents == docs

    async def malicious(stage, system, data, schema, validate, **kwargs):
        validate(
            RouteResponse(
                decisions=[
                    {"document": data["assignments"][0]["document"], "related": ["foreign.md"]},
                    {"document": data["assignments"][1]["document"]},
                ]
            )
        )

    pipeline.ask = malicious
    groups = await Shuffle(pipeline).run(node, docs)
    assert [group.documents for group in groups] == [[docs[0]], [docs[1]]]
    assert "Related documents must be supplied candidates" in pipeline.warnings[-1]


@pytest.mark.parametrize("fail_all", [False, True])
async def test_failed_routes_keep_completed_drafts_through_finalization(
    pipeline, monkeypatch, fail_all
):
    from vikingbot.compile.ops import reduce as reduce_op

    pipeline.contract = contract(True)
    pipeline.limits = pipeline.limits.model_copy(update={"shuffle_batch_size": 1})
    seeded = await pipeline.seed(sources(3))
    docs = [
        Document(
            f"{i}.md", f"drafts/{i}.md", [source.source_id], worker_summary=f"Notes for {i}.md"
        )
        for i, source in enumerate(seeded)
    ]
    for i, doc in enumerate(docs):
        await pipeline.files.sandbox.write_file(doc.workspace_path, f"# Fact {i}\n")
        pipeline.status[doc.source_refs[0]] = "prepared"
    monkeypatch.setattr(Shuffle, "vectors", AsyncMock(return_value=[[1.0, 0.0]] * 3))

    async def ask(stage, system, data, schema, validate, **kwargs):
        item = data["assignments"][0]
        if fail_all or item["document"] == docs[0].workspace_path:
            raise ValueError("route: Return exactly one decision per assigned document")
        response = RouteResponse(
            decisions=[{"document": item["document"], "related": item["candidates"]}]
        )
        validate(response)
        return response

    pipeline.ask = ask
    nodes = parse_plan(MERGE, pipeline.contract)
    groups = await Shuffle(pipeline).run(nodes[1], docs)
    expected = [[doc] for doc in docs] if fail_all else [[docs[0]], docs[1:]]
    assert [group.documents for group in groups] == expected
    assert all(not group.target_uris for group in groups)
    assert "processed independently" in pipeline.warnings[-1]
    assert "Return exactly one decision" in pipeline.warnings[-1]
    assert not pipeline.failures

    current_path = None

    async def chat(**kwargs):
        nonlocal current_path
        tools = [m["content"] for m in kwargs["messages"] if m["role"] == "tool"]
        if not tools:
            calls = [ToolCallRequest("assignment", "read_file", {"path": "assignment.json"}, 0)]
        elif tools[-1].startswith("{"):
            assignment = json.loads(tools[-1])
            for draft in assignment["documents"]:
                assert draft["worker_summary"] == f"Notes for {draft['path']}"
                assert "source_refs" not in draft
            current_path = assignment["documents"][0]["path"]
            calls = [
                ToolCallRequest(str(i), "read_file", {"path": d["content_file"]}, i)
                for i, d in enumerate(assignment["documents"])
            ]
        elif tools[-1].startswith("# Fact"):
            content = "\n".join(t for t in tools if t.startswith("# Fact"))
            calls = [
                ToolCallRequest(
                    "write", "write_file", {"path": current_path, "content": content}, 0
                )
            ]
        else:
            return LLMResponse(content="Done", finish_reason="stop")
        return LLMResponse(content="", tool_calls=calls)

    pipeline.loop.provider.chat = AsyncMock(side_effect=chat)
    outputs = await reduce_op.run(pipeline, nodes[2], groups)
    bundle = await finalize.run(pipeline, outputs)
    assert all(
        f"# Fact {i}" in "\n".join(op["content"] for op in bundle.operations) for i in range(3)
    )
    pipeline.artifacts = outputs
    assert pipeline.fully_published([s.metadata["uri"] for s in seeded], bundle.created)


async def test_finalization_checks_unique_paths_and_current_content(pipeline):
    doc = Document("topic.md", "draft.md")
    draft = b"# Topic\n\nNew facts."
    await pipeline.files.sandbox.write_file_bytes(doc.workspace_path, draft)
    with pytest.raises(ValueError, match="Multiple output writers"):
        await finalize.run(pipeline, [doc, doc])
    pipeline.client.download_bytes.side_effect = [NotFoundError("file"), b"Other facts", draft]
    assert (await finalize.run(pipeline, [doc])).operations[0]["mode"] == "create"
    assert (await finalize.run(pipeline, [doc])).operations[0]["mode"] == "replace"
    bundle = await finalize.run(pipeline, [doc])
    assert bundle.unchanged == [pipeline.target + "/topic.md"] and not bundle.operations


def compile_service_for_test(pipeline, task):
    async def update(task_id, mutate):
        mutate(task)
        return task

    service = BotCompileService.__new__(BotCompileService)
    service.limits = pipeline.limits
    service.store = SimpleNamespace(
        get=AsyncMock(return_value=task), update=AsyncMock(side_effect=update)
    )
    service._record_result = AsyncMock()
    service._set_state = AsyncMock()
    return service


@pytest.mark.parametrize("case", ["normal", "cancelled", "conflict", "source", "worker", "sibling"])
async def test_service_publishes_final_markdown_with_batch_write_and_honors_cancel(
    pipeline, monkeypatch, case
):
    source_files = [pipeline.request.from_[0] + "/one.md"]
    output_files = [pipeline.target + "/topic.md"]
    if case in {"source", "worker"}:
        source_files.append(pipeline.request.from_[0] + "/two.md")
    if case == "conflict":
        pipeline.client.batch_write.return_value = {
            "created": [],
            "conflicts": [
                {
                    "uri": output_files[0],
                    "code": "ALREADY_EXISTS",
                    "message": "Exists",
                }
            ],
        }
    await configure_pipeline(
        pipeline, monkeypatch, fail_second=case == "worker", invalid_sibling=case == "sibling"
    )
    if case == "source":
        pipeline.client.read_raw.side_effect = [
            "source fact",
            ConnectionError("Source unavailable"),
        ]
    task = SimpleNamespace(
        status="cancelling" if case == "cancelled" else "running", meta={}, result=None
    )
    service = compile_service_for_test(pipeline, task)
    call = service._run_pipeline("test", pipeline, source_files)
    if case == "cancelled":
        with pytest.raises(asyncio.CancelledError):
            await call
        pipeline.client.batch_write.assert_not_awaited()
        await asyncio.gather(
            service._finish_cancellation("test"), service._finish_cancellation("test")
        )
        assert task.status == "cancelled"
        service._record_result.assert_awaited_once_with(task)
    else:
        await call
        write = pipeline.client.batch_write.await_args.kwargs
        assert write["root_uri"] == pipeline.target and write["skip_conflicts"] is True
        assert write["operations"] == [
            {
                "uri": output_files[0],
                "content": "# Topic\n\n[Source](viking://resources/source/one.md)\n",
                "mode": "create",
            }
        ]
        assert task.status == ("failed" if case == "conflict" else "completed")
        assert task.result.created == ([] if case == "conflict" else output_files)
        assert task.result.page_count == len(task.result.created)
        assert bool(task.result.conflicts) == (case == "conflict")
        assert task.result.completion_status == (None if case == "normal" else "partial")


def incremental_request(request, **changes):
    return request.model_copy(
        update={
            "changes": {
                "execution": {"mode": "incremental"},
                "base": "base",
                "head": "head",
                "diff_dirs": request.from_,
                "full_dirs": [],
                **changes,
            }
        }
    )


@pytest.mark.parametrize("read_all", [True, False])
async def test_complex_recovery_requires_read_evidence_for_unchanged_drafts(
    pipeline, monkeypatch, read_all
):
    await configure_pipeline(pipeline, monkeypatch)
    original_worker = compile_pipeline.write_drafts

    source_files = [pipeline.request.from_[0] + "/" + name for name in ("one.md", "two.md")]
    expected = source_set_digest(source_files)
    pipeline.request = incremental_request(pipeline.request, recovery_sources=expected)
    pipeline.changes = pipeline.request.changes
    page = "# Topic\n\n[Source](viking://resources/source/one.md)\n"
    pipeline.client.download_bytes = AsyncMock(return_value=page.encode())
    pipeline.client.git_show_bytes = AsyncMock(return_value=b"source fact")

    async def worker(runtime, system, data, *, worker, **labels):
        assigned = data["inputs"][0]
        if read_all or assigned["payload"]["uri"] == source_files[0]:
            runtime.recovery_evidence.add(assigned["id"])
        return await original_worker(runtime, system, data, worker=worker, **labels)

    task = SimpleNamespace(status="running", meta={}, result=None)
    service = compile_service_for_test(pipeline, task)
    monkeypatch.setattr("vikingbot.compile.pipeline.write_drafts", worker)
    await service._run_pipeline("test", pipeline, source_files)
    assert task.status == "completed"
    assert task.result.completion_status is None
    assert len(task.result.unchanged) == 2
    pipeline.client.batch_write.assert_not_awaited()
    assert task.result.recovery_proof == (expected if read_all else None)


@pytest.mark.parametrize(
    "path,content",
    [(None, None), ("topic.md", b"   \n"), ("topic.json", b"{}"), ("topic.md", b"\xff\x00")],
)
async def test_file_collection_rejects_missing_empty_nonmarkdown_and_invalid_utf8(
    pipeline, path, content, monkeypatch
):
    root = "__compile_staging__/drafts/invalid/output"

    async def worker(*args, **kwargs):
        if path is not None:
            await pipeline.files.sandbox.write_file_bytes(root + "/" + path, content)
        return root, "Draft findings."

    monkeypatch.setattr("vikingbot.compile.pipeline.write_drafts", worker)
    with pytest.raises(ValueError):
        await pipeline.generate("map-0", "Write Markdown.", {}, [], stage="map")
    assert pipeline.artifacts == []


async def test_routing_history_rejects_files_outside_to(pipeline):
    pipeline.client.find = AsyncMock(
        return_value={"resources": [{"uri": "viking://resources/other/doc.md"}]}
    )
    with pytest.raises(ValueError, match="out-of-scope"):
        await Shuffle(pipeline).candidates("# Topic\nFacts")
    pipeline.client.stat.assert_not_awaited()


async def test_reduce_failure_keeps_map_drafts_out_of_final_outputs(pipeline):
    pipeline.contract = contract(True)
    pipeline.evidence["input"] = {"uri": "viking://resources/source/a.md"}
    pipeline.status["input"] = "prepared"
    pipeline.generate = AsyncMock(side_effect=ValueError("Failed after writing partial Markdown"))
    from vikingbot.compile.ops import reduce

    outputs = await reduce.run(
        pipeline,
        parse_plan(MERGE, pipeline.contract)[2],
        [Group("topic", [Document("topic.md", "map/topic.md", ["input"])])],
    )
    assert outputs == [] and pipeline.status["input"] == "failed"
    assert pipeline.failures


@pytest.mark.parametrize(
    ("collision", "names"),
    [
        ("same_worker", ("topic/Retry.md", "TOPIC/retry.md")),
        ("other_worker", ("topic/Café.md", "topic/Cafe\u0301.md")),
    ],
)
async def test_alias_conflicts_retry_without_blocking_unrelated_publication(
    pipeline, collision, names
):
    paths = ["a.md", "a.md"] + (["b.md", "b.md"] if collision == "other_worker" else [])
    docs = [Document(path, f"candidate-{i}.md", [f"source-{i}"]) for i, path in enumerate(paths)]
    unrelated = Document("unrelated.md", "unrelated.md", ["other-source"])
    first = Document(names[0], "first.md")
    alias = Document(names[1], "alias.md")
    merged = Document("merged.md", "merged.md")
    for doc in [unrelated, first, alias, merged]:
        await pipeline.files.sandbox.write_file(doc.workspace_path, "# Facts\n\nPreserved.")
    results = (
        [[first], [alias], [merged]] if collision == "other_worker" else [[first, alias], [merged]]
    )
    worker = AsyncMock(side_effect=results)
    pipeline.generate = pipeline.generate_once = worker
    outputs = await reduce_op.resolve_files(pipeline, [*docs, unrelated])
    assert pipeline.generate.await_count == len(results)
    assert outputs == (
        [unrelated, first, merged] if collision == "other_worker" else [unrelated, merged]
    )
    bundle = await finalize.run(pipeline, outputs)
    assert {item["uri"] for item in bundle.operations} == {
        pipeline.target + "/" + doc.path for doc in outputs
    }
    assert any(item["uri"].endswith("/unrelated.md") for item in bundle.operations)


@pytest.mark.parametrize(
    "content,expected_pattern",
    [
        (
            "---\ntype: concept\ntitle: Rules\n description: leading space breaks YAML\n---\n\nBody\n",
            r"invalid YAML frontmatter: .*mapping values are not allowed here \(line 4, column 13\)",
        ),
        (
            "---\n type: concept\ntitle: Rules\n---\n\nBody\n",
            r"invalid YAML frontmatter: .*line 3, column 1",
        ),
    ],
)
async def test_compile_write_tool_rejects_invalid_okf_frontmatter(content, expected_pattern):
    from vikingbot.compile.simple import CompileWriteTool

    client = SimpleNamespace(
        read_raw=AsyncMock(side_effect=NotFoundError("not found")),
        write=AsyncMock(),
    )
    tool = CompileWriteTool(client, "viking://resources/distill", AsyncMock())
    ctx = ToolContext(session_key=SessionKey(type="cli", channel_id="test", chat_id="fm"))

    with pytest.raises(ValueError, match=expected_pattern):
        await tool.execute(ctx, path="selection-rules.md", content=content)
    client.write.assert_not_awaited()
    assert tool.outcomes == {}


async def test_compile_write_tool_allows_valid_okf_frontmatter():
    from vikingbot.compile.simple import CompileWriteTool

    uri = "viking://resources/distill/selection-rules.md"
    client = SimpleNamespace(
        read_raw=AsyncMock(side_effect=NotFoundError("not found")),
        write=AsyncMock(return_value={"uri": uri, "content_updated": True}),
    )
    tool = CompileWriteTool(client, "viking://resources/distill", AsyncMock())
    ctx = ToolContext(session_key=SessionKey(type="cli", channel_id="test", chat_id="fm"))
    valid = "---\ntype: concept\ntitle: Rules\ndescription: Valid YAML\n---\n\nBody\n"

    outcome = await tool.execute(ctx, path="selection-rules.md", content=valid)
    assert outcome == f"created: {uri}"
    client.write.assert_awaited_once()


@pytest.mark.parametrize("incremental", [False, True])
async def test_simple_compile_reports_rejected_output_when_no_page_was_written(
    pipeline, agent_loop, incremental
):
    pipeline.client.write = AsyncMock()
    calls = [("openviking_write", {"path": "selection-rules.md", "content": INVALID_FRONTMATTER})]
    request = pipeline.request
    if incremental:
        request = incremental_request(request)
        pipeline.client.diff_paths = AsyncMock(return_value={"changes": [], "has_more": False})
        calls.insert(0, ("openviking_diff_paths", {}))

    with pytest.raises(CompileFailure, match=r"selection-rules\.md.*line 4, column 13") as caught:
        await run_simple_compile(pipeline, agent_loop, request, calls, LLMResponse(content="Done"))

    assert caught.value.code == "COMPILE_INCOMPLETE"
    pipeline.client.write.assert_not_awaited()


async def run_simple_compile(pipeline, agent_loop, request, calls, *replies):
    loop, session_key, _ = agent_loop
    pipeline.loop.provider.chat = AsyncMock(
        side_effect=[
            LLMResponse(content="", tool_calls=[ToolCallRequest(str(index), name, args, 0)])
            for index, (name, args) in enumerate(calls)
        ]
        + list(replies)
    )
    return await simple.run(
        loop,
        pipeline.client,
        request,
        request.from_,
        pipeline.skill,
        session_key,
        None,
        AsyncMock(),
        {},
    )


@pytest.mark.parametrize(
    "content,expected_status", [(INVALID_FRONTMATTER, None), ("# Draft", "partial")]
)
async def test_simple_incremental_delivery_with_rejected_or_unconfirmed_write(
    pipeline, agent_loop, content, expected_status
):
    pipeline.client.write = AsyncMock(
        side_effect=[{"uri": pipeline.target + "/good.md", "content_updated": True}, {}]
    )
    pipeline.client.diff_paths = AsyncMock(return_value={"changes": [], "has_more": False})
    calls = [
        ("openviking_diff_paths", {}),
        ("openviking_write", {"path": "good.md", "content": "# Good"}),
        ("openviking_write", {"path": "bad.md", "content": content}),
    ]
    result = await run_simple_compile(
        pipeline,
        agent_loop,
        incremental_request(pipeline.request),
        calls,
        LLMResponse(content="Done"),
    )
    assert pipeline.target + "/good.md" in result.updated
    public = CompileTask.model_construct(result=result).public_dict()["result"]
    assert public.get("completion_status") == expected_status
    assert any("bad.md" in warning for warning in result.warnings)


@pytest.mark.parametrize(
    "final,expected_status", [("Done", None), ("INCOMPLETE: missing input", "partial")]
)
async def test_simple_incremental_delivery_with_mixed_reads(
    pipeline, agent_loop, final, expected_status
):
    good, missing = (pipeline.request.from_[0] + "/" + name for name in ("good.md", "missing.md"))
    pipeline.client.read_content = AsyncMock(side_effect=["Facts", FileNotFoundError("missing")])
    pipeline.client.write = AsyncMock(
        side_effect=lambda uri, *args, **kwargs: {"uri": uri, "content_updated": True}
    )
    calls = [
        ("openviking_multi_read", {"uris": [good, missing + "/"]}),
        ("openviking_write", {"path": "good.md", "content": "# Good"}),
    ]
    result = await run_simple_compile(
        pipeline,
        agent_loop,
        incremental_request(pipeline.request),
        calls,
        LLMResponse(content=final),
    )
    assert result.updated == [pipeline.target + "/good.md"]
    assert result.completion_status == expected_status
    assert any(missing in warning for warning in result.warnings)


async def test_simple_incremental_delivery_warns_on_diff_failure(pipeline, agent_loop):
    pipeline.client.write = AsyncMock(
        side_effect=lambda uri, *args, **kwargs: {"uri": uri, "content_updated": True}
    )
    pipeline.client.diff_paths = AsyncMock(
        side_effect=[
            {"changes": [], "has_more": True, "next_offset": 20},
            ConnectionError("Source diff page unavailable"),
        ]
    )
    calls = [
        ("openviking_diff_paths", {}),
        ("openviking_diff_paths", {"offset": 20, "limit": 20}),
        ("openviking_write", {"path": "good.md", "content": "# Good"}),
    ]
    result = await run_simple_compile(
        pipeline,
        agent_loop,
        incremental_request(pipeline.request),
        calls,
        LLMResponse(content="Done"),
    )
    assert result.updated == [pipeline.target + "/good.md"]
    assert result.completion_status is None
    assert any("Source diff page unavailable" in warning for warning in result.warnings)


@pytest.mark.parametrize("case", ["reminded", "omitted", "sliced", "stale"])
async def test_simple_recovery_requires_each_changed_source_and_its_frozen_content(
    pipeline, agent_loop, case
):
    alpha, beta = (pipeline.request.from_[0] + "/" + name for name in ("alpha.md", "beta.md"))
    target = pipeline.target + "/topic.md"
    expected = source_set_digest([alpha, beta])
    request = incremental_request(pipeline.request, recovery_sources=expected)
    pipeline.client.diff_paths = AsyncMock(
        return_value={
            "changes": [{"uri": uri, "change_type": "modified"} for uri in (alpha, beta)],
            "has_more": False,
        }
    )
    pipeline.client.download_bytes = AsyncMock(side_effect=lambda uri: uri.encode())
    pipeline.client.read_content = AsyncMock(return_value="A window, not the whole file")
    pipeline.client.git_show_bytes = AsyncMock(
        side_effect=lambda uri, _: (
            b"Different bytes" if uri == beta and case == "stale" else uri.encode()
        )
    )
    beta_read = {"uris": [beta]}
    if case == "sliced":
        beta_read["limit"] = 1
    calls = [
        ("openviking_diff_paths", {}),
        ("openviking_multi_read", {"uris": [alpha, target]}),
        ("openviking_multi_read", beta_read),
    ]
    confirmed = {alpha: [target]}
    if case != "omitted":
        confirmed[beta] = [target]
    confirmation = LLMResponse(
        content="The targets already match.\nUNCHANGED_SOURCES: " + json.dumps(confirmed)
    )
    first_reply = (
        LLMResponse(content="Done without changes.") if case == "reminded" else confirmation
    )
    result = await run_simple_compile(
        pipeline, agent_loop, request, calls, first_reply, confirmation
    )
    assert result.recovery_proof == (expected if case == "reminded" else None)
    task = CompileTask.model_construct(result=result)
    assert "recovery_proof" not in task.public_dict()["result"]
    assert task.public_dict(include_recovery_proof=True)["result"].get("recovery_proof") == (
        result.recovery_proof
    )


def test_simple_handoff_uses_previous_request_even_without_final_reply():
    def message(task, role, content):
        return {"task_id": task, "role": role, "content": json.dumps(content)}

    turns = [
        {**message("B", "assistant", i), "tool_calls": [{"tool_name": "read_file"}]}
        for i in range(11)
    ]
    turns[3].update(kind="draft_result", stage="map", worker="drafts-0")
    turns[4].update(kind="worker_error", stage="reduce", worker="merge-0")
    history = [
        message("A", "user", "old"),
        message("B", "user", "previous"),
        *turns[:10],
        message("C", "user", "current"),
        message("D", "user", "later"),
        message("A", "assistant", "late A reply"),
        turns[-1],
        {**message("B", "system", "old prompt"), "kind": "system_prompt"},
    ]
    assert simple._handoff_input(history, "C") == {
        "previous_request": "previous",
        "recent_messages": turns[1:],
    }


@pytest.fixture
def conversation_service(pipeline, tmp_path, monkeypatch):
    """Use the task service and disk sessions with a local stub for OpenViking I/O."""
    loop = pipeline.loop
    loop.config.storage_workspace = str(tmp_path)
    loop.config.ov_server.set_effective_auth_mode("dev")
    loop.config.sandbox.backends.direct.allow_compile_exec = False
    request = CompileRequest.model_validate(pipeline.request.model_dump(exclude_none=True))
    client = pipeline.client
    client.attrs = AsyncMock(side_effect=lambda uri: {"uri": uri})
    client.stat = AsyncMock(side_effect=lambda uri: {"uri": uri, "isDir": True})
    client.read_raw = AsyncMock(
        side_effect=lambda uri: pipeline.skill if uri.endswith("SKILL.md") else "Source fact"
    )
    client.close = AsyncMock()
    monkeypatch.setattr(
        "vikingbot.compile.service.VikingClient.create", AsyncMock(return_value=client)
    )
    return BotCompileService(agent_loop=loop), request


@pytest.mark.parametrize("incremental", [False, True])
async def test_simple_conversation_across_tasks(
    pipeline, conversation_service, tmp_path, incremental
):
    """A follow-up summarizes the caller's previous task before compiling."""
    service, request = conversation_service
    loop = pipeline.loop
    pipeline.client.write = AsyncMock(
        return_value={"uri": request.to + "/page.md", "content_updated": True}
    )
    write = ToolCallRequest(
        "write", "openviking_write", {"path": "page.md", "content": "output"}, 0
    )
    requests = []
    replies = iter(
        [
            LLMResponse(content="Writing the page.", tool_calls=[write]),
            LLMResponse(content="First reply."),
            LLMResponse(content="Continue from page.md.", usage={"prompt_tokens": 7}),
            LLMResponse(content="", tool_calls=[write]),
            LLMResponse(content="Second reply."),
        ]
    )

    async def chat(messages, **kwargs):
        # The loop appends tools in place after the provider returns.
        requests.append(list(messages))
        if len(requests) == 2:
            recorded = SessionManager(loop.sessions.bot_data_path).get_or_create(
                task.conversation_key
            )
            user, _, turn, _ = recorded.messages
            assert json.loads(user["content"])["instruction"] == request.instruction
            assert turn["content"] == "Writing the page."
            (call,) = turn["tool_calls"]
            assert call["tool_call_id"] == "write" and call["execute_success"]
            assert call["result"] == f"updated: {request.to}/page.md"
        if len(requests) == 4:
            saved = SessionManager(tmp_path).get_or_create(task.conversation_key).messages[-2]
            assert saved["kind"] == "handoff" and saved["task_id"] == second.task_id
            assert {"role": saved["role"], "content": saved["content"]} == messages[1]
        return next(replies)

    loop.provider.chat = chat
    if incremental:
        request.args = {"changes": incremental_request(pipeline.request).changes}
    first = await service.create_task(request, principal_scope="alice")
    task = await service.store.get(first.task_id)
    initial = SessionManager(loop.sessions.bot_data_path).get_or_create(task.conversation_key)
    assert [(m["role"], m["task_id"]) for m in initial.messages] == [("user", first.task_id)]
    await asyncio.gather(*service._tasks)
    assert (await service.store.get(first.task_id)).status == "completed"

    loop.sessions = SessionManager(loop.sessions.bot_data_path)
    followup = request.model_copy(
        update={"instruction": "Revise the first reply.", "args": {"session-id": first.task_id}}
    )
    if incremental:
        followup.args["changes"] = incremental_request(pipeline.request).changes
    with pytest.raises(CompileFailure, match="conversation not found"):
        await service.create_task(followup, principal_scope="bob")
    missing = followup.model_copy(update={"args": {"session-id": "cmp_" + "x" * 300}})
    with pytest.raises(CompileFailure, match="conversation not found"):
        await service.create_task(missing, principal_scope="alice")
    second = await service.create_task(followup, principal_scope="alice")
    await asyncio.gather(*service._tasks)
    assert (await service.store.get(second.task_id)).status == "completed"
    assert second.session_id == second.task_id != first.task_id
    await service.create_task(followup, principal_scope="alice", task_id=second.task_id)
    assert len(requests) == 5
    handoff_input = json.loads(requests[2][-1]["content"])
    assert handoff_input["previous_request"]["instruction"] == request.instruction
    assert set(handoff_input) == {"previous_request", "recent_messages"}
    tool_turn, reply, receipt = handoff_input["recent_messages"]
    assert tool_turn["tool_calls"][0]["result"] == f"updated: {request.to}/page.md"
    assert reply["content"] == "First reply."
    messages = requests[3]
    assert [m["role"] for m in messages] == ["system", "assistant", "user"]
    assert simple._SOURCE_WORKFLOW in requests[0][0]["content"]
    assert simple._RESUME_WORKFLOW in messages[0]["content"]
    assignment = json.loads(messages[2]["content"])
    assert assignment["mode"] == ("incremental" if incremental else "full")
    if incremental:
        for field in ("full_dirs", "diff_dirs"):
            assert assignment[field] == followup.args["changes"][field]
    assert messages[1]["content"] == "Continue from page.md."
    assert assignment["instruction"] == followup.instruction
    assert (await service.store.get(second.task_id)).meta["token_usage"]["input_tokens"] == 7
    history = SessionManager(loop.sessions.bot_data_path).get_or_create(task.conversation_key)
    prompts = [m for m in history.messages if m.get("kind") == "system_prompt"]
    assert [(m["role"], m["content"]) for m in prompts] == [
        (m["role"], m["content"]) for call in requests for m in call if m["role"] == "system"
    ]
    assert [m["task_id"] for m in prompts] == [first.task_id] * 2 + [second.task_id] * 3
    work = [m for m in history.messages if m.get("kind") != "system_prompt"]
    assert [m["task_id"] for m in work] == [first.task_id] * 4 + [second.task_id] * 5
    assert [work[i]["content"] for i in (2, 7)] == ["First reply.", "Second reply."]
    assert [work[i]["kind"] for i in (3, 8)] == ["compile_result"] * 2
    assert receipt == work[3]
    assert json.loads(receipt["content"])["result"]["updated"] == [request.to + "/page.md"]

    loop.provider.chat = AsyncMock(
        side_effect=[
            LLMResponse(
                content="Checking inputs.",
                tool_calls=[ToolCallRequest("ls", "openviking_list", {"uri": request.from_[0]}, 0)],
            ),
            RuntimeError("Model unavailable"),
        ]
    )
    interrupted = await service.create_task(request, principal_scope="alice")
    await asyncio.gather(*service._tasks)
    failed = await service.store.get(interrupted.task_id)
    assert failed.status == "failed"
    fresh = SessionManager(loop.sessions.bot_data_path)
    assert fresh.has_persisted(failed.conversation_key)
    user, _, turn, _, receipt = fresh.get_or_create(failed.conversation_key).messages
    assert json.loads(receipt["content"])["status"] == "failed"
    assert user["role"] == "user" and turn["content"] == "Checking inputs."
    assert turn["tool_calls"][0]["tool_call_id"] == "ls"


@pytest.mark.parametrize("exec_enabled", [True, False])
@pytest.mark.parametrize("turns,expected", [(300, 300), (1, 150), (True, 7), (None, 7)])
async def test_simple_task_with_packaged_script(
    exec_enabled, turns, expected, pipeline, agent_loop, tmp_path, monkeypatch
):
    loop, _, _ = agent_loop
    loop.config.storage_workspace = str(tmp_path)
    loop.config.sandbox.backends.direct.allow_compile_exec = exec_enabled
    loop.config.ov_server.set_effective_auth_mode("dev")
    service = BotCompileService(agent_loop=loop, limits=CompileLimits(simple_agent_iterations=7))
    request = CompileRequest.model_validate(pipeline.request.model_dump(exclude_none=True))
    request.args = {"loop_turn": turns} if turns is not None else None
    run = AsyncMock(wraps=simple.run)
    monkeypatch.setattr(simple, "run", run)
    skill = "---\nname: wiki\ndescription: Compile fixture\n---\nUse scripts/write.py."
    script = (
        "import sys\nfrom pathlib import Path\n"
        "assert sys.argv[3] == '开源项目/openviking'\n"
        "Path(sys.argv[2]).write_bytes(Path(sys.argv[1]).read_bytes())\n"
    ).encode()
    package = {"SKILL.md": skill.encode(), "scripts/write.py": script}
    client = pipeline.client
    client.attrs = AsyncMock(side_effect=lambda uri: {"uri": uri})
    client.stat = AsyncMock(side_effect=lambda uri: {"uri": uri, "isDir": True})
    client.read_raw = AsyncMock(return_value=skill)
    client.close = AsyncMock()
    client.download_bytes = AsyncMock(return_value=script)
    client.get_skill = AsyncMock(
        return_value={
            "root_uri": request.skill,
            "content": skill,
            "revision": "test",
            "content_sha256": hashlib.sha256(skill.encode()).hexdigest(),
            "files": [
                {
                    "path": path,
                    "uri": f"{request.skill}/{path}",
                    "size": len(data),
                    "sha256": hashlib.sha256(data).hexdigest(),
                }
                for path, data in package.items()
            ],
        }
    )
    monkeypatch.setattr(
        "vikingbot.compile.service.VikingClient.create", AsyncMock(return_value=client)
    )
    output = tmp_path / "target output.md"
    outside = tmp_path / "outside.md"
    markdown = "# Workspace draft\n\n- 保留完整正文\n"
    script_uri = f"{request.skill}/scripts/write.py"
    calls = []
    if exec_enabled:
        client.read_content = AsyncMock(side_effect=IsADirectoryError("Expected a file URI"))
        command = shlex.join(
            [sys.executable, script_uri, "workspace:changes.md", str(output), "开源项目/openviking"]
        )
        calls = [
            ("openviking_multi_read", {"uris": request.from_}),
            ("write_file", {"path": "changes.md", "content": markdown}),
            ("write_file", {"path": str(outside), "content": "outside"}),
            ("exec", {"command": command}),
        ]
    loop.provider.chat = AsyncMock(
        side_effect=[
            LLMResponse(content="", tool_calls=[ToolCallRequest(str(index), name, args, 0)])
            for index, (name, args) in enumerate(calls)
        ]
        + [LLMResponse(content="Done")]
    )
    accepted = await service.create_task(request, principal_scope="local")
    try:
        await asyncio.wait_for(asyncio.gather(*service._tasks), timeout=30)
        task = await service.store.get(accepted.task_id)
    finally:
        await service.close()

    assert run.await_args.args[0].max_iterations == expected
    tools = loop.provider.chat.await_args_list[0].kwargs["tools"]
    names = {tool["function"]["name"] for tool in tools}
    assert ("exec" in names) == exec_enabled
    assert "write_file" in names
    if exec_enabled:
        assert task.status == "completed", task.error
        assert task.result.completion_status is None
        assert any("Expected a file URI" in warning for warning in task.result.warnings)
        assert output.read_text(encoding="utf-8") == markdown
        assert not outside.exists()
        client.download_bytes.assert_awaited_once_with(script_uri)
        assert task.result.page_count == 0
    else:
        assert task.status == "failed"
        assert task.error.code == "COMPILE_INCOMPLETE"
        client.get_skill.assert_not_awaited()


async def test_finalize_skips_invalid_okf_frontmatter_and_publishes_valid_pages(pipeline):
    pipeline.evidence["input"] = {"uri": "viking://resources/source/a.md"}
    pipeline.status["input"] = "prepared"
    valid_draft = "__compile_staging__/drafts/valid/valid.md"
    invalid_draft = "__compile_staging__/drafts/invalid/selection-rules.md"
    await pipeline.files.sandbox.write_file_bytes(
        valid_draft,
        b"---\ntype: concept\ntitle: Valid\ndescription: Clean YAML\n---\n\nBody\n",
    )
    await pipeline.files.sandbox.write_file_bytes(
        invalid_draft,
        b"---\ntype: concept\ntitle: Rules\n description: leading space\n---\n\nBody\n",
    )

    bundle = await finalize.run(
        pipeline,
        [
            Document("valid.md", valid_draft, ["input"]),
            Document("selection-rules.md", invalid_draft, ["input"]),
        ],
    )
    assert [op["uri"] for op in bundle.operations] == ["viking://resources/wiki/valid.md"]
    assert bundle.created == ["viking://resources/wiki/valid.md"]
    assert len(pipeline.warnings) == 1
    assert "selection-rules.md" in pipeline.warnings[0]
    assert "mapping values are not allowed here (line 4, column 13)" in pipeline.warnings[0]

    pipeline.warnings.clear()
    empty_bundle = await finalize.run(
        pipeline,
        [Document("selection-rules.md", invalid_draft, ["input"])],
    )
    assert empty_bundle.operations == []
    assert len(pipeline.warnings) == 1
    assert "selection-rules.md" in pipeline.warnings[0]


async def test_complex_resume_across_map_and_reduce_failures(
    pipeline, conversation_service, monkeypatch
):
    """Each retry uses the retained inputs and only starts workers whose output is missing."""
    service, request = conversation_service
    service.config.compile.mode = "complex"
    proposal = PlanProposal(contract=contract(True), plan=MERGE)
    calls = []
    prompts = []
    fail = None
    paths = {}
    targets = {}

    async def chat(messages, **kwargs):
        system = messages[0]["content"]
        prompts.append(system)
        if system.startswith("Choose"):
            calls.append("plan")
            return LLMResponse(proposal.model_dump_json())
        if system.startswith("Group Markdown"):
            calls.append("route")
            items = json.loads(messages[1]["content"])["assignments"]
            return LLMResponse(
                json.dumps({"decisions": [{"document": i["document"]} for i in items]})
            )
        pytest.fail(f"Unexpected model call: {system[:80]}")

    async def worker(runtime, system, data, *, stage, worker, attempt_id):
        if stage == "map":
            name = data["inputs"][0]["payload"]["uri"].rsplit("/", 1)[1]
        else:
            name = data["documents"][0]["path"]
        calls.append((stage, name))
        root = f"__compile_staging__/drafts/{attempt_id}/output"
        await runtime.files.sandbox.write_file(f"{root}/{name}", f"# {name}")
        paths[stage, name] = runtime.files.sandbox.local_file_path(f"{root}/{name}")
        if (stage, name) == fail:
            raise ValueError("interrupted after a partial write")
        return root, name

    root = request.from_[0]
    client = pipeline.client
    client.list_resources.side_effect = lambda uri, **_: (
        [{"uri": f"{root}/a.md"}, {"uri": f"{root}/b.md"}] if uri == root else []
    )

    async def download(uri):
        if uri not in targets:
            raise NotFoundError(uri)
        return targets[uri]

    async def publish(*, operations, **kwargs):
        targets.update({op["uri"]: op["content"].encode() for op in operations})
        return {"created": [op["uri"] for op in operations]}

    client.download_bytes.side_effect = download
    client.batch_write.side_effect = publish
    monkeypatch.setattr(compile_pipeline, "write_drafts", worker)
    monkeypatch.setattr(Shuffle, "vectors", AsyncMock(return_value=[[1.0], [1.0]]))
    pipeline.loop.provider.chat = chat

    async def run(failed_job=None):
        nonlocal fail
        fail = failed_job
        calls.clear()
        prompts.clear()
        client.read_raw.reset_mock()
        admission = await service.create_task(request, principal_scope="alice")
        await asyncio.gather(*service._tasks)
        task = await service.store.get(admission.task_id)
        assert task.status == "completed", task.error
        history = SessionManager(pipeline.loop.sessions.bot_data_path).get_or_create(
            task.conversation_key
        )
        assert [
            m["content"]
            for m in history.messages
            if m["task_id"] == task.task_id and m.get("kind") == "system_prompt"
        ] == prompts
        if request.args:
            assert all(c.args[0].endswith("/SKILL.md") for c in client.read_raw.await_args_list)
            assert "plan" not in calls and ("map", "a.md") not in calls
        return task

    first = await run(("map", "b.md"))
    assert "plan" in calls and first.result.completion_status == "partial"
    request.args = {"session-id": first.task_id}
    assert (await run(("reduce", "b.md"))).result.completion_status == "partial"
    assert ("map", "b.md") in calls and "route" in calls
    assert (await run()).result.page_count == 2
    assert calls == [("reduce", "b.md")]
    service.agent_loop.sessions = SessionManager(pipeline.loop.sessions.bot_data_path)
    assert set((await run()).result.unchanged) == set(targets)
    assert calls == []
    paths["map", "b.md"].unlink()
    targets[request.to + "/a.md"] = b"manual edit"
    assert (await run()).result.completion_status is None
    assert ("map", "b.md") in calls and "route" in calls and ("reduce", "a.md") not in calls
    assert targets[request.to + "/a.md"] == b"manual edit"
    del targets[request.to + "/b.md"]
    client.download_bytes.reset_mock()
    client.batch_write.reset_mock()
    assert (await run()).result.completion_status is None
    client.download_bytes.assert_not_awaited()
    client.batch_write.assert_not_awaited()
    await service.close()
