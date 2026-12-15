"""Markdown compile stage selection, isolated file workers and publication boundaries."""

import asyncio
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
from vikingbot.agent.tools.shell import ExecTool
from vikingbot.bus.queue import MessageBus
from vikingbot.compile import pipeline as compile_pipeline
from vikingbot.compile import simple
from vikingbot.compile.hashing import content_hash
from vikingbot.compile.models import (
    COMPILE_DRAFT_ROOT,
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
from vikingbot.compile.pipeline_agent import worker_tools
from vikingbot.compile.pipeline_io import PipelineResume
from vikingbot.compile.plan import Contract, PlanProposal, Routing, Transform, parse_plan
from vikingbot.compile.renderer import RenderedBundle
from vikingbot.compile.results import Document, Group, RouteResponse
from vikingbot.compile.service import BotCompileService
from vikingbot.compile.skill_resources import EvidenceReader
from vikingbot.compile.sources import split_source
from vikingbot.config.schema import Config, SessionKey
from vikingbot.openviking_mount.ov_server import VikingClient
from vikingbot.providers.base import LLMProvider, LLMResponse, ToolCallRequest
from vikingbot.sandbox.backends.direct import DirectBackend
from vikingbot.session.manager import SessionManager

from openviking.utils.compile_recovery import source_set_digest
from openviking_cli.exceptions import NotFoundError, OpenVikingError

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


SKILL_MD = (
    "---\nname: wiki\ndescription: Compile fixture Skill\n---\n"
    "Write Markdown with original source citations.\n"
)


@pytest.fixture
async def pipeline(tmp_path, monkeypatch):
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
        get_skill=AsyncMock(
            return_value={
                "root_uri": "viking://agent/skills/wiki",
                "content": SKILL_MD,
                "revision": "test",
                "content_sha256": content_hash(SKILL_MD),
                "files": [
                    {
                        "path": "SKILL.md",
                        "uri": "viking://agent/skills/wiki/SKILL.md",
                        "size": len(SKILL_MD.encode()),
                        "sha256": content_hash(SKILL_MD),
                    }
                ],
            }
        ),
    )
    monkeypatch.setattr(VikingClient, "create", AsyncMock(return_value=client))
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
        skill=SKILL_MD,
        usage={},
    )
    pipeline.contract = contract()
    pipeline.timestamp = "2026-11-14T00:00:00Z"
    # A worker started by a test reads the Skill from the task's prepared copy.
    pipeline.skill_dir = ".remote-skill/test/wiki"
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


async def configure_pipeline(pipeline, monkeypatch, fail_second=False, invalid_sibling=False):
    """Write real worker drafts while keeping planner and worker responses deterministic."""
    proposal = PlanProposal(contract=contract(), plan=MAP_ONLY)
    pipeline.loop.provider.chat = AsyncMock(return_value=LLMResponse(proposal.model_dump_json()))

    async def worker(runtime, system, data, *, worker, **labels):
        root = f"__compile_staging__/drafts/{worker}/output"
        name = "topic.md" if worker == "drafts-0" else "independent.md"
        await runtime.files.sandbox.write_file(
            f"{root}/{name}", "# Topic\n\n[Source](viking://resources/source/one.md)\n"
        )
        if invalid_sibling:
            await runtime.files.sandbox.write_file(f"{root}/bad.md", INVALID_FRONTMATTER)
        if fail_second and worker == "drafts-1":
            raise ValueError("Worker stopped after a partial write")
        return root, "Draft findings.", {}

    monkeypatch.setattr(compile_pipeline, "write_drafts", worker)


async def sources(count=2):
    for index in range(count):
        yield split_source(f"viking://resources/source/{index}.md", f"Fact {index}", 1000)


async def test_plan_retries_after_an_invalid_reply(pipeline):
    pipeline.limits = pipeline.limits.model_copy(update={"subagent_iterations": 2})
    invalid = PlanProposal(
        contract=contract(), plan=MAP_ONLY.replace("finalize(drafts", "finalize(missing")
    )
    valid = PlanProposal(contract=contract(), plan=MAP_ONLY)
    pipeline.loop.provider.chat = AsyncMock(
        side_effect=[LLMResponse(plan.model_dump_json()) for plan in (invalid, valid)]
    )
    decision = await pipeline.ask(
        "plan", "Choose a plan", {}, PlanProposal, lambda p: parse_plan(p.plan, p.contract)
    )
    assert decision == valid
    retry = pipeline.loop.provider.chat.await_args.kwargs["messages"]
    assert any("Unbound or multiply consumed dataset: missing" in m["content"] for m in retry)


async def test_complex_followup_replans_after_target_changes(pipeline, monkeypatch):
    await configure_pipeline(pipeline, monkeypatch)
    previous = pipeline.session_key.model_copy(update={"chat_id": "cmp_previous"})
    content = pipeline.request.model_dump(by_alias=True, exclude_none=True)
    prior = content | {"to": "viking://resources/other"}
    await pipeline.loop.record(previous, json.dumps(prior), role="user")
    proposal = PlanProposal(contract=contract(), plan=MAP_ONLY)
    await pipeline.loop.record(previous, proposal.model_dump_json(), stage="plan", kind="decision")
    await pipeline.loop.record(pipeline.session_key, json.dumps(content), role="user")
    pipeline.request.conversation_id = previous.chat_id
    await pipeline.run(sources(1))
    first = pipeline.loop.provider.chat.await_args_list[0].kwargs["messages"]
    assert first[0]["content"].startswith("Choose")
    assert "previous_task_handoff" not in json.loads(first[1]["content"])


async def test_complex_resume_checks_skill_changes_between_snapshots(pipeline):
    request, loop, client = pipeline.request, pipeline.loop, pipeline.client
    previous = pipeline.session_key.model_copy(update={"chat_id": "cmp_previous"})
    snapshot = {"uri": request.skill, "snapshot_id": "2"}
    request.changes = {"head": "current", "skill_snapshot": snapshot}
    prior = request.model_dump(by_alias=True, exclude_none=True)
    prior["changes"] = {"head": "previous", "skill_snapshot": {**snapshot, "snapshot_id": "1"}}
    await loop.record(previous, json.dumps(prior), role="user")
    plan = PlanProposal(contract=contract(), plan=MAP_ONLY)
    await loop.record(previous, plan.model_dump_json(), stage="plan", kind="decision")
    await loop.record(pipeline.session_key, request.model_dump_json(by_alias=True), role="user")
    request.conversation_id = previous.chat_id
    client.diff_paths = AsyncMock(return_value={"changes": []})

    args = (loop, request, pipeline.session_key.chat_id, pipeline.skill, client)
    assert await PipelineResume.from_session(*args) is not None
    client.diff_paths.assert_awaited_once_with([request.skill], base="1", head="2", limit=1)
    client.diff_paths.return_value = {"changes": [{"uri": f"{request.skill}/references/style.md"}]}
    assert await PipelineResume.from_session(*args) is None


@pytest.mark.parametrize("ending", ["success", "budget", "truncated"])
async def test_file_worker_uses_existing_tools_without_emit(pipeline, ending):
    read = ToolCallRequest("assignment", "read_file", {"path": "assignment.json"}, 0)
    uris = [pipeline.request.skill + "/template.md", pipeline.target + "/topic.md"]
    pipeline.client.read_content = AsyncMock(side_effect=lambda uri, **_: f"Loaded {uri}")
    pipeline.client.download_bytes.side_effect = lambda uri: f"Loaded {uri}".encode()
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
        assert document.target_sha256 == content_hash(f"Loaded {uris[1]}")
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
        decisions = [
            {"document": item["document"], "related": item["candidates"]}
            for item in data["assignments"]
        ]
        return LLMResponse(RouteResponse(decisions=decisions).model_dump_json())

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
    await pipeline.files.sandbox.write_file(doc.workspace_path, "# Topic\n\nNew facts.")
    with pytest.raises(ValueError, match="Multiple output writers"):
        await finalize.run(pipeline, [doc, doc])
    uri = pipeline.target + "/topic.md"
    seen = b"Original target"
    pipeline.resume = SimpleNamespace(published_drafts={(uri, "older-draft.md")})
    download = pipeline.client.download_bytes
    download.side_effect = [seen, b"Manual edit", seen, NotFoundError(uri)]
    bundle = await finalize.run(pipeline, [doc])
    assert bundle.operations[0]["if_absent"] and bundle.conflicting_uris == {uri}
    doc.target_sha256 = content_hash(seen)
    assert (await finalize.run(pipeline, [doc])).conflicting_uris == {uri}
    bundle = await finalize.run(pipeline, [doc])
    assert bundle.operations[0]["expected_sha256"] == doc.target_sha256
    assert not bundle.conflicting_uris
    download.side_effect = NotFoundError(uri)
    bundle = await finalize.run(pipeline, [doc])
    result = await finalize.publish(pipeline, bundle)
    assert [c["uri"] for c in result["conflicts"]] == [uri]
    pipeline.client.batch_write.assert_not_awaited()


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
        service._record_result.assert_awaited_once_with(task, published_drafts=None)
    else:
        await call
        write = pipeline.client.batch_write.await_args.kwargs
        assert write["root_uri"] == pipeline.target and write["skip_conflicts"] is True
        assert write["operations"] == [
            {
                "uri": output_files[0],
                "content": "# Topic\n\n[Source](viking://resources/source/one.md)\n",
                "mode": "create",
                "if_absent": True,
            }
        ]
        assert task.status == "completed"
        assert task.result.created == ([] if case == "conflict" else output_files)
        assert task.result.page_count == len(task.result.created)
        assert bool(task.result.conflicts) == (case == "conflict")
        assert task.result.completion_status == (None if case == "normal" else "partial")
        if case == "sibling":
            assert any("line 4, column 13" in warning for warning in task.result.warnings)


@pytest.mark.parametrize("copy_error", ["raise", "timeout"])
async def test_service_copy_failure_keeps_result_and_marks_partial(
    pipeline, monkeypatch, copy_error
):
    await configure_pipeline(pipeline, monkeypatch)
    task = SimpleNamespace(status="running", meta={}, result=None)
    service = compile_service_for_test(pipeline, task)
    if copy_error == "raise":
        service._preserve_workspace_drafts = AsyncMock(side_effect=OSError("copy failed"))
    else:

        async def never_finishes(**kwargs):
            await asyncio.sleep(60)

        service.limits = service.limits.model_copy(update={"preserve_grace_seconds": 0.01})
        service._preserve_workspace_drafts = never_finishes

    await service._run_pipeline("test", pipeline, [pipeline.request.from_[0] + "/one.md"])

    assert task.status == "completed"
    assert task.result.created
    assert task.result.completion_status == "partial"
    assert task.meta["drafts_preserved"] is False
    assert any("regenerate missing drafts" in warning for warning in task.result.warnings)


async def test_service_exposes_completed_only_after_drafts_are_preserved(pipeline, monkeypatch):
    await configure_pipeline(pipeline, monkeypatch)
    started = asyncio.Event()
    release = asyncio.Event()

    async def delayed_copy(**kwargs):
        started.set()
        await release.wait()

    task = SimpleNamespace(status="running", meta={}, result=None)
    service = compile_service_for_test(pipeline, task)
    service._preserve_workspace_drafts = delayed_copy

    runner = asyncio.create_task(
        service._run_pipeline("test", pipeline, [pipeline.request.from_[0] + "/one.md"])
    )
    await started.wait()
    assert task.status != "completed"
    release.set()
    await runner
    assert task.status == "completed"
    assert task.meta["drafts_preserved"] is True


async def test_unread_skill_file_skips_the_whole_package(pipeline):
    pipeline.target = pipeline.request.to = "viking://agent/skills"
    pipeline.skill_target = True
    docs = [Document("example/SKILL.md", "skill.md"), Document("example/new.md", "new.md")]
    await pipeline.files.sandbox.write_file(
        "skill.md", "---\nname: example\ndescription: Example\n---\n# Draft"
    )
    await pipeline.files.sandbox.write_file("new.md", "# New")
    uri = pipeline.target + "/example/SKILL.md"
    pipeline.client.download_bytes.side_effect = [b"# Existing", NotFoundError("new.md")]
    pipeline.run = AsyncMock(return_value=await finalize.run(pipeline, docs))
    task = SimpleNamespace(status="running", meta={}, result=None)
    await compile_service_for_test(pipeline, task)._run_pipeline("test", pipeline, [])
    assert task.status == "completed" and task.result.completion_status == "partial"
    assert [conflict["uri"] for conflict in task.result.conflicts] == [uri]
    assert task.result.created == task.result.updated == task.result.unchanged == []
    assert task.result.page_count == 0
    pipeline.client.stat.assert_not_awaited()


async def test_complex_publish_preserves_receipts_across_conflict_retries(pipeline):
    created, merged, busy = [f"{pipeline.target}/{name}.md" for name in ("new", "merge", "busy")]
    bundle = RenderedBundle(
        operations=[{"uri": uri, "content": "# Draft"} for uri in (created, merged, busy)],
        conflicting_uris={merged},
    )
    pipeline.request.conversation_id = "cmp_previous"
    pipeline.loop.provider.chat = AsyncMock(return_value=LLMResponse('{"content":"# Merged"}'))
    pipeline.client.download_bytes.side_effect = [b"# Manual edit", b"# Draft"]
    pipeline.client.batch_write.side_effect = [
        {"created": [created], "conflicts": [{"uri": busy, "message": "Changed during write"}]},
        {"updated": [merged]},
        RuntimeError("busy"),
    ]

    result = await finalize.publish(pipeline, bundle)

    assert result["created"] == [created] and result["updated"] == [merged]
    assert [conflict["uri"] for conflict in result["conflicts"]] == [busy]
    first, retry, last = [
        c.kwargs["operations"] for c in pipeline.client.batch_write.await_args_list
    ]
    assert [op["uri"] for op in first] == [created, busy]
    assert retry == [
        {
            "uri": merged,
            "mode": "replace",
            "content": "# Merged",
            "expected_sha256": content_hash(b"# Manual edit"),
        }
    ]
    assert [op["uri"] for op in last] == [busy]
    messages = pipeline.loop.provider.chat.await_args.kwargs["messages"]
    assert json.loads(messages[-1]["content"])["instruction"] == pipeline.request.instruction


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
        return root, "Draft findings.", {}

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
    pipeline, incremental
):
    pipeline.client.write = AsyncMock()
    calls = [("openviking_write", {"path": "selection-rules.md", "content": INVALID_FRONTMATTER})]
    request = pipeline.request
    if incremental:
        request = incremental_request(request)
        pipeline.client.diff_paths = AsyncMock(return_value={"changes": [], "has_more": False})
        calls.insert(0, ("openviking_diff_paths", {}))

    with pytest.raises(
        CompileFailure, match=r"selection-rules\.md.*invalid YAML frontmatter.*line 4, column 13"
    ) as caught:
        await run_simple_compile(pipeline, calls, request=request)

    assert caught.value.code == "COMPILE_INCOMPLETE"
    pipeline.client.write.assert_not_awaited()


def scripted_chat(calls, *replies):
    turns = [
        LLMResponse(content="", tool_calls=[ToolCallRequest(str(index), name, args, 0)])
        for index, (name, args) in enumerate(calls)
    ]
    return AsyncMock(side_effect=turns + list(replies or (LLMResponse(content="Done"),)))


async def run_simple_compile(pipeline, calls, *replies, request=None):
    request = request or incremental_request(pipeline.request)
    pipeline.loop.provider.chat = scripted_chat(calls, *replies)
    return await simple.run(
        pipeline.loop,
        pipeline.client,
        request,
        request.from_,
        pipeline.skill,
        pipeline.session_key,
        None,
        AsyncMock(),
        {},
    )


@pytest.mark.parametrize(
    "content,reply",
    [
        (INVALID_FRONTMATTER, RuntimeError("Model unavailable")),
        ("# Draft", LLMResponse(content="Done")),
    ],
)
async def test_simple_incremental_delivery_with_rejected_or_unconfirmed_write(
    pipeline, content, reply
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
    result = await run_simple_compile(pipeline, calls, reply)
    assert pipeline.target + "/good.md" in result.updated
    public = CompileTask.model_construct(result=result).public_dict()["result"]
    assert public.get("completion_status") == "partial"
    assert any("bad.md" in warning for warning in result.warnings)


async def test_simple_skill_receipt_guides_agent_when_root_uri_missing(pipeline):
    target = "viking://agent/skills"
    pipeline.client.add_workspace_skill = AsyncMock(return_value={"status": "success"})
    calls = [
        ("write_file", {"path": "demo/SKILL.md", "content": "# Demo"}),
        ("openviking_add_skill", {"path": "demo"}),
    ]
    with pytest.raises(CompileFailure, match=rf"root_uri=None.*openviking_list on {target}"):
        await run_simple_compile(
            pipeline, calls, request=pipeline.request.model_copy(update={"to": target})
        )


async def test_simple_write_retry_clears_only_its_target(pipeline):
    first = pipeline.target + "/dir/first.md"
    second = pipeline.target + "/second.md"
    busy = OpenVikingError(
        "Resource is busy",
        code="CONFLICT",
        details={"conflict_type": "path_busy", "retryable": True},
    )
    pipeline.client.write = AsyncMock(
        side_effect=[
            {"uri": second, "content_updated": True},
            busy,
            {"uri": first, "content_updated": True},
        ]
    )
    calls = [
        ("openviking_write", {"path": "second.md", "content": "# Second"}),
        ("openviking_write", {"path": "second.md", "content": INVALID_FRONTMATTER}),
        ("openviking_write", {"path": "dir/first.md", "content": "# First"}),
        ("openviking_write", {"path": r"dir\first.md", "content": "# Corrected"}),
    ]
    result = await run_simple_compile(pipeline, calls)
    assert set(result.updated) == {first, second}
    assert result.completion_status == "partial"
    assert not any("first.md" in warning for warning in result.warnings)
    assert any("second.md" in warning for warning in result.warnings)


@pytest.mark.parametrize("retry_directory,expected", [("first", None), ("second", "partial")])
async def test_simple_list_retry_is_directory_scoped(pipeline, retry_directory, expected):
    root = pipeline.request.from_[0]
    first = f"{root}/first"
    pipeline.client.list_resources.side_effect = [TimeoutError("Listing timed out"), []]
    calls = [
        ("openviking_list", {"uri": first + "/"}),
        ("openviking_list", {"uri": f"{root}/{retry_directory}"}),
    ]
    result = await run_simple_compile(pipeline, calls)
    assert result.completion_status == expected
    assert any(first in warning for warning in result.warnings) == (expected == "partial")


@pytest.mark.parametrize(
    "incremental,retry,final,expected",
    [
        (False, None, "Done", "partial"),
        (True, "good.md", "Done", "partial"),
        (True, "missing.md", "Done", None),
        (True, "missing.md", "INCOMPLETE: missing input", "partial"),
    ],
)
async def test_simple_delivery_with_mixed_reads(pipeline, incremental, retry, final, expected):
    root = pipeline.request.from_[0]
    missing = f"{root}/missing.md"
    error = FileNotFoundError(missing) if incremental else TimeoutError("Read timed out")
    pipeline.client.read_content = AsyncMock(side_effect=["Facts", error, "Facts"])
    pipeline.client.write = AsyncMock(
        return_value={"uri": pipeline.target + "/good.md", "content_updated": True}
    )
    calls = [("openviking_multi_read", {"uris": [f"{root}/good.md", missing + "/"]})]
    if retry:
        calls.append(("openviking_multi_read", {"uris": [f"{root}/{retry}"]}))
    calls.append(("openviking_write", {"path": "good.md", "content": "# Good"}))
    request = incremental_request(pipeline.request) if incremental else pipeline.request
    result = await run_simple_compile(pipeline, calls, LLMResponse(content=final), request=request)
    assert result.completion_status == expected
    assert result.page_count == 1
    assert any(missing in warning for warning in result.warnings)


@pytest.mark.parametrize(
    "retries,expected", [([(0, 20)], "partial"), ([(20, 2)], "partial"), ([(20, 2), (22, 3)], None)]
)
async def test_simple_incremental_delivery_after_diff_failure(pipeline, retries, expected):
    uri = pipeline.target + "/good.md"
    pipeline.client.write = AsyncMock(return_value={"uri": uri, "content_updated": True})
    changes = [
        {"uri": f"{pipeline.request.from_[0]}/{i}.md", "change_type": "modified"} for i in range(25)
    ]
    pages = [ConnectionError("Source diff page unavailable")]
    for offset, limit in retries:
        end = offset + limit
        pages.append(
            {"changes": changes[offset:end], "has_more": end < len(changes), "next_offset": end}
        )
    pipeline.client.diff_paths = AsyncMock(side_effect=pages)
    calls = [
        ("openviking_diff_paths", {"offset": offset, "limit": limit})
        for offset, limit in [(20, 20), *retries]
    ]
    calls.append(("openviking_write", {"path": "good.md", "content": "# Good"}))
    result = await run_simple_compile(pipeline, calls)
    assert result.updated == [uri] and result.completion_status == expected
    assert any("Source diff page unavailable" in warning for warning in result.warnings)


@pytest.mark.parametrize("case", ["reminded", "omitted", "sliced", "stale"])
async def test_simple_recovery_requires_each_changed_source_and_its_frozen_content(pipeline, case):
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
    result = await run_simple_compile(pipeline, calls, first_reply, confirmation, request=request)
    assert result.recovery_proof == (expected if case == "reminded" else None)
    task = CompileTask.model_construct(result=result)
    assert "recovery_proof" not in task.public_dict()["result"]
    assert task.public_dict(include_recovery_proof=True)["result"].get("recovery_proof") == (
        result.recovery_proof
    )


def test_simple_handoff_bounds_previous_work_without_editing_history():
    previous = {"task_id": "A", "role": "user", "content": '"previous"'}
    turns = [{"task_id": "A", "role": "assistant", "content": str(i)} for i in range(10)]
    text = ('正文\n"\\\x01') * 2_000
    write_args = {"path": "page.md", "content": text}
    write = {
        "tool_name": "openviking_write",
        "args": json.dumps(write_args, ensure_ascii=False),
        "resolved_args": write_args,
        "result": text,
    }
    history = [
        previous,
        *turns,
        {**turns[-1], "kind": "system_prompt"},
        {**previous, "task_id": "B", "content": '"current"'},
        {**turns[-1], "tool_calls": [write]},
    ]
    original = json.dumps(history, ensure_ascii=False)

    context = simple._handoff_input(history, "B")
    records = context["recent_messages"]
    assert context["previous_request"] == "previous" and records[:-1] == turns[1:]
    assert len(json.dumps(records[-1], ensure_ascii=False)) <= 8_000
    [bounded_write] = records[-1]["tool_calls"]
    assert bounded_write["resolved_args"]["path"] == "page.md"
    assert bounded_write["resolved_args"]["content"].endswith("…")
    assert json.dumps(history, ensure_ascii=False) == original


@pytest.fixture
async def conversation_service(pipeline, tmp_path, monkeypatch):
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
    service = BotCompileService(agent_loop=loop)
    try:
        yield service, request
    finally:
        await service.close()


async def run_conversation_task(service, request):
    """Submit as the fixture owner and return the stored outcome after all runners finish."""
    accepted = await service.create_task(request, principal_scope="alice")
    await asyncio.wait_for(asyncio.gather(*service._tasks), timeout=30)
    return await service.store.get(accepted.task_id)


@pytest.mark.parametrize("switch_target", [False, True], ids=["same-target", "changed-target"])
async def test_simple_conversation_across_tasks(pipeline, conversation_service, switch_target):
    service, request = conversation_service
    uri = request.to + "/page.md"
    pipeline.client.write = AsyncMock(
        side_effect=lambda uri, *args, **kwargs: {"uri": uri, "content_updated": True}
    )
    write = ToolCallRequest("write", "openviking_write", {"path": "page.md", "content": "Page"}, 0)
    write_turn, done = LLMResponse("", tool_calls=[write]), LLMResponse("Done")
    chat = AsyncMock(side_effect=[write_turn, done])
    pipeline.loop.provider.chat = chat
    first = await run_conversation_task(service, request)
    assert first.status == "completed" and first.result.updated == [uri]
    request.args = {"session-id": first.task_id}
    with pytest.raises(CompileFailure, match="conversation not found"):
        await service.create_task(request, principal_scope="bob")
    missing = request.model_copy(update={"args": {"session-id": "cmp_" + "x" * 300}})
    with pytest.raises(CompileFailure, match="conversation not found"):
        await service.create_task(missing, principal_scope="alice")

    if switch_target:
        request.to += "-new"
        request.args["changes"] = incremental_request(pipeline.request).changes
        request.instruction = "Revise the first reply."
    next_turns = [write_turn, done] if switch_target else [done]
    chat.reset_mock()
    chat.side_effect = [LLMResponse("Continue from page.md."), *next_turns]
    second = await run_conversation_task(service, request)
    assert second.status == "completed" and second.conversation_key == first.conversation_key
    assert second.result.completion_status is None
    assert second.result.updated == ([request.to + "/page.md"] if switch_target else [])
    assert pipeline.client.write.await_count == (2 if switch_target else 1)
    handoff, resumed = [c.kwargs["messages"] for c in chat.await_args_list[:2]]
    context = json.loads(handoff[-1]["content"])
    for key, task in (("previous_request", first), ("current_request", second)):
        assert context[key]["to"] == task.sanitized_request.to
        assert context[key]["instruction"] == task.sanitized_request.instruction
    receipt = json.loads(context["recent_messages"][-1]["content"])
    assert receipt["result"]["updated"] == [uri]
    assert resumed[1]["content"] == "Continue from page.md."
    assignment = json.loads(resumed[2]["content"])
    assert assignment["instruction"] == request.instruction
    assert second.conversation_key not in pipeline.loop.sessions._cache
    await service.create_task(request, principal_scope="alice", task_id=second.task_id)
    assert chat.await_count == len(next_turns) + 1 and not service._tasks


async def test_compile_cache_survives_until_last_conversation_task_exits(conversation_service):
    service, request = conversation_service
    sessions = service.agent_loop.sessions
    started = asyncio.Event()

    async def wait_for_cancel(**kwargs):
        started.set()
        await asyncio.Future()

    service.agent_loop.provider.chat = wait_for_cancel
    first = await service.create_task(request, principal_scope="alice")
    (first_runner,) = service._tasks
    await asyncio.wait_for(started.wait(), timeout=10)
    key = (await service.store.get(first.task_id)).conversation_key
    cached = sessions._cache[key]
    request.args = {"session-id": first.task_id}
    second = await service.create_task(request, principal_scope="alice")
    await service.cancel_task(first.task_id, principal_scope="alice")
    await first_runner
    assert sessions._cache[key] is cached
    await service.cancel_task(second.task_id, principal_scope="alice")
    await asyncio.gather(*service._tasks)
    assert key not in sessions._cache


def test_exec_receipts_only_count_writes_under_the_compile_target():
    target = "viking://resources/wiki"
    uri = target + "/page.md"
    receipt = {"uri": uri, "content_updated": True}
    second = target + "/nested/other.md"
    stdout = "\n".join(
        [
            "=== page.md ===",
            json.dumps({"ok": True, "result": receipt}, indent=2),
            json.dumps(receipt | {"uri": target + "-other/page.md"}),
            json.dumps(receipt | {"uri": target + "/../other.md"}),
            json.dumps(receipt | {"uri": target + "/"}),
            json.dumps(receipt | {"content_updated": False}),
            json.dumps(receipt | {"content_updated": 1}),
            json.dumps(receipt)[:-1],
            "=== other.md ===",
            json.dumps(receipt | {"uri": second}),
            "STDERR:",
            json.dumps(receipt),
        ]
    )
    assert list(simple._exec_write_receipts(stdout, target)) == [uri, second]


@pytest.mark.parametrize(
    "exec_enabled,with_receipt,turns,expected",
    [(True, True, 300, 300), (True, False, 1, 150), (False, False, True, 7)],
    ids=["confirmed-write", "missing-receipt", "exec-disabled"],
)
async def test_simple_task_with_packaged_script(
    exec_enabled,
    with_receipt,
    turns,
    expected,
    pipeline,
    conversation_service,
    tmp_path,
    monkeypatch,
):
    service, request = conversation_service
    loop = pipeline.loop
    loop.config.sandbox.backends.direct.allow_compile_exec = exec_enabled
    service.limits = CompileLimits(simple_agent_iterations=7)
    snapshot = {"uri": request.skill, "snapshot_id": "1" * 40}
    changes = {"base": None, "head": None, "full_dirs": request.from_, "diff_dirs": []}
    changes.update(execution={"mode": "full"}, skill_snapshot=snapshot)
    request.args = {"loop_turn": turns, "changes": changes}
    run = AsyncMock(wraps=simple.run)
    monkeypatch.setattr(simple, "run", run)
    skill = "---\nname: wiki\ndescription: Compile fixture V2\n---\nUse scripts/write.py."
    receipt = json.dumps({"uri": f"{request.to}/page.md", "content_updated": True})
    script = (
        "import sys\nfrom pathlib import Path\n"
        "Path(sys.argv[2]).write_bytes(Path(sys.argv[1]).read_bytes())\n"
        f"print({receipt if with_receipt else 'done'!r})\n"
    ).encode()
    client = pipeline.client
    client.read_raw = AsyncMock(return_value=skill)
    client.download_bytes = AsyncMock(return_value=script)
    client.get_skill = AsyncMock(
        return_value={
            "root_uri": request.skill,
            "content": skill,
            "revision": "test",
            "content_sha256": content_hash(skill),
            "files": [
                {
                    "path": path,
                    "uri": f"{request.skill}/{path}",
                    "size": len(data),
                    "sha256": content_hash(data),
                }
                for path, data in (("SKILL.md", skill.encode()), ("scripts/write.py", script))
            ],
        }
    )
    output = tmp_path / "target output.md"
    outside = tmp_path / "outside.md"
    markdown = "# 保留完整正文\n"
    script_uri = f"{request.skill}/scripts/write.py"
    calls = []
    if exec_enabled:
        command = shlex.join([sys.executable, script_uri, "workspace:changes.md", str(output)])
        calls = [
            ("write_file", {"path": "changes.md", "content": markdown}),
            ("write_file", {"path": str(outside), "content": "outside"}),
        ]
        if with_receipt:
            calls.append(("openviking_write", {"path": "page.md", "content": INVALID_FRONTMATTER}))
        calls.append(("exec", {"command": command}))
    loop.provider.chat = scripted_chat(calls)
    task = await run_conversation_task(service, request)

    assert run.await_args.args[0].max_iterations == expected
    assert task.sanitized_request.changes["skill_snapshot"] == snapshot
    assert all(
        "skill_snapshot" not in (call.kwargs["connection"] or {})
        for call in VikingClient.create.await_args_list
    )
    first_turn = loop.provider.chat.await_args_list[0].kwargs
    assert "Compile fixture V2" in first_turn["messages"][1]["content"]
    tools = first_turn["tools"]
    assert any(tool["function"]["name"] == "exec" for tool in tools) == exec_enabled
    if with_receipt:
        assert task.status == "completed", task.error
        assert task.result.page_count == 1
        assert task.result.completion_status is None
    else:
        assert task.status == "failed"
        assert task.error.code == "COMPILE_INCOMPLETE"
    if exec_enabled:
        assert output.read_text(encoding="utf-8") == markdown
        assert not outside.exists()
        client.download_bytes.assert_awaited_once_with(script_uri)
    else:
        client.get_skill.assert_not_awaited()


async def test_complex_resume_across_map_and_reduce_failures(
    pipeline, conversation_service, monkeypatch
):
    """Retry failed stages from disk and preserve target edits while rechecking live sources."""
    service, request = conversation_service
    service.config.compile.mode = "complex"
    proposal = PlanProposal(contract=contract(True), plan=MERGE)
    calls = []
    failed_job = None
    targets = {}
    bodies = {f"{request.from_[0]}/{name}.md": "Source fact" for name in ("a", "b")}
    a, b = (f"{request.to}/{name}.md" for name in ("a", "b"))

    async def chat(messages, **kwargs):
        system = messages[0]["content"]
        if system.startswith("Choose"):
            calls.append("plan")
            return LLMResponse(proposal.model_dump_json())
        if not system.startswith("Group Markdown"):
            pytest.fail(f"Unexpected model call: {system[:80]}")
        calls.append("route")
        assignment = json.loads(messages[1]["content"])
        if "session-id" in request.args:
            assert assignment["instruction"] == request.instruction
        items = assignment["assignments"]
        return LLMResponse(json.dumps({"decisions": [{"document": i["document"]} for i in items]}))

    async def worker(runtime, system, data, *, stage, worker, attempt_id):
        assert f"User instruction:\n{request.instruction}\n" in system
        payload = data["inputs"][0]["payload"]
        text = (await EvidenceReader(runtime.files, data).read(payload["source_ranges"][0]))["text"]
        if stage == "map":
            name = payload["uri"].rsplit("/", 1)[1]
        else:
            name = data["documents"][0]["path"]
        calls.append((stage, name))
        root = f"__compile_staging__/drafts/{attempt_id}/output"
        await runtime.files.sandbox.write_file(f"{root}/{name}", f"# {name}\n\n{text}")
        if (stage, name) == failed_job:
            raise ValueError("interrupted after a partial write")
        return root, name, {}

    client = pipeline.client
    client.read_raw.side_effect = lambda uri: (
        pipeline.skill if uri.endswith("/SKILL.md") else bodies[uri]
    )
    client.list_resources.return_value = [{"uri": uri} for uri in bodies]

    def download(uri):
        if uri not in targets:
            raise NotFoundError(uri)
        return targets[uri]

    def stat(uri):
        if uri.startswith(request.to + "/"):
            download(uri)
        return {"uri": uri, "isDir": uri not in targets}

    async def publish(*, operations, **kwargs):
        targets.update({op["uri"]: op["content"].encode() for op in operations})
        return {"created": [op["uri"] for op in operations]}

    client.stat.side_effect = stat
    client.download_bytes.side_effect = download
    client.batch_write.side_effect = publish
    monkeypatch.setattr(compile_pipeline, "write_drafts", worker)
    monkeypatch.setattr(
        Shuffle, "vectors", AsyncMock(side_effect=lambda texts: [[1.0]] * len(texts))
    )
    pipeline.loop.provider.chat = chat

    async def run(failure=None):
        nonlocal failed_job
        failed_job = failure
        calls.clear()
        task = await run_conversation_task(service, request)
        assert task.status == "completed", task.error
        return task

    request.args = {
        "changes": {
            "base": None,
            "head": "same-snapshot",
            "full_dirs": request.from_,
            "diff_dirs": [],
            "execution": {"mode": "full"},
        }
    }
    first = await run(("map", "b.md"))
    assert first.result.completion_status == "partial" and first.result.created == [a]
    request.args["session-id"] = first.task_id
    request.instruction = "Include concrete examples in the remaining sections."
    assert (await run(("reduce", "b.md"))).result.completion_status == "partial"
    assert calls == [("map", "b.md"), "route", ("reduce", "b.md")]

    service.agent_loop.sessions = SessionManager(pipeline.loop.sessions.bot_data_path)
    targets[a] = b"manual edit"
    result = (await run()).result
    assert result.completion_status is None
    assert result.created == [b] and result.unchanged == [a]
    assert calls == [("reduce", "b.md")] and targets[a] == b"manual edit"

    client.batch_write.reset_mock()
    del targets[b]
    result = (await run()).result
    assert result.completion_status is None and result.unchanged == [a]
    assert not calls and b not in targets
    client.batch_write.assert_not_awaited()

    # Editing an ignored source changes its live body while the snapshot ID stays fixed.
    bodies[f"{request.from_[0]}/b.md"] = "Updated source fact"
    result = (await run()).result
    assert result.created == [b] and result.unchanged == [a]
    assert calls == [("map", "b.md"), "route", ("reduce", "b.md")]
    assert targets[b].endswith(b"Updated source fact")


def _skill_answer(pipeline):
    """The manifest of the fixture's Skill, as the client returns it to a worker."""
    skill = pipeline.skill
    return {
        "root_uri": pipeline.request.skill,
        "content": skill,
        "revision": "test",
        "content_sha256": content_hash(skill),
        "files": [
            {
                "path": "SKILL.md",
                "uri": f"{pipeline.request.skill}/SKILL.md",
                "size": len(skill.encode()),
                "sha256": content_hash(skill),
            }
        ],
    }


@pytest.mark.asyncio
async def test_the_pipeline_prepares_the_skill_once_for_all_workers(pipeline, monkeypatch):
    """Workers run the Skill from the task's copy instead of reading it each time."""
    monkeypatch.setattr(VikingClient, "create", AsyncMock(return_value=pipeline.client))
    loop = pipeline.loop
    loop.config.sandbox.backends.direct.allow_compile_exec = True
    if loop.tools.get("exec") is None:
        loop.tools.register(ExecTool())
    pipeline.exec_enabled = True
    skill = "---\nname: wiki\ndescription: Compile fixture V3\n---\nWrite Markdown.\n"
    script = b"print('page')\n"
    pipeline.skill = skill
    pipeline.client.get_skill = AsyncMock(
        return_value={
            "root_uri": pipeline.request.skill,
            "content": skill,
            "revision": "test",
            "content_sha256": content_hash(skill),
            "files": [
                {
                    "path": "SKILL.md",
                    "uri": f"{pipeline.request.skill}/SKILL.md",
                    "size": len(skill.encode()),
                    "sha256": content_hash(skill),
                },
                {
                    "path": "scripts/write_wiki.py",
                    "uri": f"{pipeline.request.skill}/scripts/write_wiki.py",
                    "size": len(script),
                    "sha256": content_hash(script),
                },
            ],
        }
    )
    pipeline.client.download_bytes = AsyncMock(
        side_effect=lambda uri: skill.encode() if uri.endswith("SKILL.md") else script
    )

    await pipeline.prepare_skill()
    await pipeline.prepare_skill()  # a second call reuses the task's Skill

    # Two manifest reads for the whole task (activate, then confirm the copy is current)
    # and one download of the script (SKILL.md comes with the activation), instead of the
    # same work in every worker.
    assert pipeline.client.get_skill.await_count == 2
    assert pipeline.client.download_bytes.await_count == 1
    # The script is on disk in the task's sandbox, where every worker can run it.
    assert (
        await pipeline.files.sandbox.read_file_bytes(f"{pipeline.skill_dir}/scripts/write_wiki.py")
        == script
    )
    assert pipeline.skill_dir and pipeline.skill_dir.endswith("wiki")
    readonly = {"assignment.json": f"{COMPILE_DRAFT_ROOT}/attempt-1/assignment.json"}
    first_registry, first_reader = await worker_tools(pipeline, "out", readonly, {})
    second_registry, _ = await worker_tools(pipeline, "out", readonly, {})
    # Every worker gets the shell and the reader without reading the Skill again.
    assert first_registry.has("exec") and second_registry.has("exec")
    assert first_reader is not None
    assert pipeline.client.get_skill.await_count == 2
    assert pipeline.client.download_bytes.await_count == 1
    await pipeline.close()
    assert pipeline.skill_runtime is None


@pytest.mark.asyncio
async def test_a_worker_has_no_shell_when_the_compile_may_not_run_scripts(pipeline):
    pipeline.exec_enabled = False
    readonly = {"assignment.json": f"{COMPILE_DRAFT_ROOT}/attempt-1/assignment.json"}

    registry, reader = await worker_tools(pipeline, "out", readonly, {})

    assert registry.has("write_file") and not registry.has("exec")
    assert reader is not None


@pytest.mark.asyncio
async def test_a_shell_worker_needs_the_task_level_skill(pipeline):
    loop = pipeline.loop
    loop.config.sandbox.backends.direct.allow_compile_exec = True
    if loop.tools.get("exec") is None:
        loop.tools.register(ExecTool())
    pipeline.exec_enabled = True
    pipeline.skill_dir = None
    readonly = {"assignment.json": f"{COMPILE_DRAFT_ROOT}/attempt-1/assignment.json"}

    with pytest.raises(ValueError, match="prepare the Skill"):
        await worker_tools(pipeline, "out", readonly, {})


def test_a_worker_is_told_that_the_pipeline_publishes_its_drafts(pipeline):
    instructions = pipeline.output_instructions

    assert "do not write to the target" in instructions
    assert "do not run or copy the Skill's write script" in instructions


@pytest.mark.asyncio
async def test_a_copy_of_a_skill_script_inside_a_worker_output_is_not_an_output(pipeline):
    root = f"{COMPILE_DRAFT_ROOT}/attempt-1/output"
    sandbox = pipeline.files.sandbox
    await sandbox.write_file(f"{root}/drafts/topic.md", "# Topic\n")
    await sandbox.write_file(f"{root}/drafts/scripts/write_wiki.py", "print('page')\n")
    pipeline.exec_enabled = True

    documents, _ = await pipeline.collect_drafts(root, ["source-1"], "wrote one page")

    assert [document.path for document in documents] == ["drafts/topic.md"]
    # Without a shell a worker has no reason to keep a script: anything that is not
    # Markdown in its output is still refused.
    pipeline.exec_enabled = False
    with pytest.raises(ValueError, match="nonempty Markdown: drafts/scripts/write_wiki.py"):
        await pipeline.collect_drafts(root, ["source-1"], "wrote one page")


def _write_tool(pipeline, receipt):
    pipeline.client.read_raw = AsyncMock(side_effect=NotFoundError("file"))
    pipeline.client.batch_write = AsyncMock(return_value=receipt)
    return simple.CompileWriteTool(pipeline.client, pipeline.request.to, AsyncMock())


WIKI = "viking://resources/wiki"


@pytest.mark.asyncio
async def test_openviking_write_sends_several_files_in_one_request(pipeline):
    tool = _write_tool(pipeline, {"created": [f"{WIKI}/index.md", f"{WIKI}/a.md"], "conflicts": []})

    answer = await tool.execute(
        None,
        pages=[
            {"path": "index.md", "content": "# Index\n"},
            {"path": "a.md", "content": "# A\n", "mode": "append"},
        ],
    )

    pipeline.client.batch_write.assert_awaited_once()
    operations = pipeline.client.batch_write.await_args.kwargs["operations"]
    assert [(operation["uri"], operation["mode"]) for operation in operations] == [
        (f"{WIKI}/index.md", "replace"),
        (f"{WIKI}/a.md", "append"),
    ]
    assert answer.splitlines() == [f"created: {WIKI}/index.md", f"created: {WIKI}/a.md"]
    assert tool.outcomes == {f"{WIKI}/index.md": "created", f"{WIKI}/a.md": "created"}
    assert tool.unconfirmed == set()


@pytest.mark.asyncio
async def test_a_file_the_batch_receipt_leaves_out_stays_unconfirmed(pipeline):
    tool = _write_tool(
        pipeline, {"created": [f"{WIKI}/a.md"], "conflicts": [{"uri": f"{WIKI}/b.md"}]}
    )
    pages = [{"path": name, "content": "# Page\n"} for name in ("a.md", "b.md", "c.md")]

    answer = await tool.execute(None, pages=pages)

    # A conflict was not written. A file the receipt does not name may have been.
    assert answer.splitlines() == [
        f"created: {WIKI}/a.md",
        f"conflict: {WIKI}/b.md",
        f"unconfirmed: {WIKI}/c.md",
    ]
    assert tool.outcomes == {f"{WIKI}/a.md": "created"}
    assert tool.unconfirmed == {f"{WIKI}/c.md"}


@pytest.mark.asyncio
async def test_a_refused_batch_leaves_nothing_unconfirmed(pipeline):
    tool = _write_tool(pipeline, {})
    tool.client.batch_write = AsyncMock(
        side_effect=OpenVikingError("denied", code="PERMISSION_DENIED")
    )

    with pytest.raises(OpenVikingError):
        await tool.execute(None, pages=[{"path": "a.md", "content": "# Page\n"}])

    assert tool.unconfirmed == set() and tool.outcomes == {}


@pytest.mark.asyncio
async def test_a_single_file_and_a_list_of_files_are_not_mixed(pipeline):
    tool = _write_tool(pipeline, {})

    with pytest.raises(ValueError, match="either path and content"):
        await tool.execute(
            None, path="a.md", content="# Page\n", pages=[{"path": "b.md", "content": "x"}]
        )
    with pytest.raises(ValueError, match="path is required"):
        await tool.execute(None, content="# Page\n")

    tool.client.batch_write.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_worker_reads_a_skill_file_from_the_task_copy(agent_loop, pipeline):
    loop, key, manager = agent_loop
    skill_dir = ".remote-skill/task/wiki"
    await pipeline.files.sandbox.write_file(f"{skill_dir}/references/checklist.md", "Check A")
    options = {
        "draft_root": "__compile_staging__/drafts/private/output",
        "merge_only": True,
        "read_roots": (skill_dir,),
    }
    read = CompileChildTool(loop.tools.get("read_file"), **options)
    write = CompileChildTool(loop.tools.get("write_file"), **options)
    context = ToolContext(session_key=key, sandbox_manager=manager)

    assert await read.execute(context, path=f"{skill_dir}/references/checklist.md") == "Check A"
    with pytest.raises(ValueError, match="read-only"):
        await write.execute(context, path=f"{skill_dir}/references/checklist.md", content="x")
    # A sibling name that only shares the prefix is not inside the read root.
    assert "Check A" not in await read.execute(
        context, path=".remote-skill/task/wiki2/references/checklist.md"
    )


@pytest.mark.asyncio
async def test_file_worker_reads_a_skill_attachment_from_disk(pipeline):
    skill_dir = ".remote-skill/task/wiki"
    pipeline.skill_dir = skill_dir
    await pipeline.files.sandbox.write_file(f"{skill_dir}/references/checklist.md", "Check A")
    read = ToolCallRequest(
        "skill", "read_file", {"path": f"{skill_dir}/references/checklist.md"}, 0
    )
    write = ToolCallRequest("write", "write_file", {"path": "topic.md", "content": "# Topic\n"}, 0)
    pipeline.loop.provider.chat = AsyncMock(
        side_effect=[
            LLMResponse("", tool_calls=[read]),
            LLMResponse("", tool_calls=[write]),
            LLMResponse("Done", finish_reason="stop"),
        ]
    )
    pipeline.limits = pipeline.limits.model_copy(update={"subagent_iterations": 3})

    documents = await pipeline.generate(
        "map-0",
        "Generate Markdown",
        {"inputs": [{"payload": {"source_ranges": ["source-1"]}}]},
        ["source-1"],
        stage="map",
    )

    first = pipeline.loop.provider.chat.await_args_list[0].kwargs["messages"]
    assert f"on disk under {skill_dir}" in first[0]["content"]
    assert "read a Skill-relative path" in first[0]["content"]
    results = {
        message["tool_call_id"]: message["content"]
        for message in pipeline.loop.provider.chat.await_args_list[1].kwargs["messages"]
        if message["role"] == "tool"
    }
    assert results["skill"] == "Check A"
    assert [document.path for document in documents] == ["topic.md"]


@pytest.mark.asyncio
async def test_a_compile_without_command_execution_still_prepares_the_skill(pipeline):
    pipeline.exec_enabled = False
    pipeline.skill_dir = None

    await pipeline.prepare_skill()

    assert pipeline.skill_dir and pipeline.skill_dir.endswith("wiki")
    assert (
        await pipeline.files.sandbox.read_file_bytes(f"{pipeline.skill_dir}/SKILL.md")
        == SKILL_MD.encode()
    )
    write = ToolCallRequest("write", "write_file", {"path": "topic.md", "content": "# Topic\n"}, 0)
    pipeline.loop.provider.chat = AsyncMock(
        side_effect=[
            LLMResponse("", tool_calls=[write]),
            LLMResponse("Done", finish_reason="stop"),
        ]
    )
    pipeline.limits = pipeline.limits.model_copy(update={"subagent_iterations": 2})

    await pipeline.generate(
        "map-0",
        "Generate Markdown",
        {"inputs": [{"payload": {"source_ranges": ["source-1"]}}]},
        ["source-1"],
        stage="map",
    )

    system = pipeline.loop.provider.chat.await_args_list[0].kwargs["messages"][0]["content"]
    assert f"Skill files are on disk under {pipeline.skill_dir}" in system
    assert "run its scripts from there" not in system
    await pipeline.close()
