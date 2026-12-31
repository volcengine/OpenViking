"""Markdown compile stage selection, isolated file workers and publication boundaries."""

import asyncio
import importlib.util
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from pydantic import BaseModel, ValidationError
from vikingbot.agent.tools.base import ToolContext
from vikingbot.agent.tools.compile import CompileChildTool
from vikingbot.agent.tools.filesystem import WriteFileTool
from vikingbot.agent.tools.shell import ExecTool
from vikingbot.bus.queue import MessageBus
from vikingbot.compile import citations
from vikingbot.compile import pipeline as compile_pipeline
from vikingbot.compile.hashing import content_hash, digest
from vikingbot.compile.loop import CompileLoop
from vikingbot.compile.models import (
    COMPILE_DRAFT_ROOT,
    AgentJob,
    AgentReply,
    CompileFailure,
    CompileLimits,
    CompileRequest,
    SanitizedCompileRequest,
)
from vikingbot.compile.ops import finalize
from vikingbot.compile.ops import reduce as reduce_op
from vikingbot.compile.ops.shuffle import Shuffle, top_candidates_with_scores
from vikingbot.compile.page_plan import SourcePlan, TopicCluster
from vikingbot.compile.pipeline import Pipeline
from vikingbot.compile.pipeline_agent import (
    InvalidDraft,
    StoredPageTool,
    resolve_output_citations,
    worker_tools,
)
from vikingbot.compile.pipeline_io import PipelineResume
from vikingbot.compile.plan import (
    CompileStrategy,
    Contract,
    PlanProposal,
    Routing,
    Transform,
    build_nodes,
    proposal_from_strategy,
)
from vikingbot.compile.renderer import (
    RenderedBundle,
    normalize_conflict_blocks,
    repair_conflict_anchors,
    validate_resource_markdown,
)
from vikingbot.compile.results import Document, Group, RouteDecision, RouteResponse
from vikingbot.compile.runner import (
    INLINE_REPLY_TIMEOUT_SECONDS,
    AgentRunnerError,
    HttpAgentRunner,
)
from vikingbot.compile.service import BotCompileService
from vikingbot.compile.skill_resources import EvidenceReader
from vikingbot.compile.sources import split_source
from vikingbot.config.schema import CompileConfig, Config, SessionKey
from vikingbot.openviking_mount.ov_server import VikingClient
from vikingbot.providers.base import LLMProvider, LLMResponse, ToolCallRequest
from vikingbot.sandbox.backends.direct import DirectBackend
from vikingbot.session.manager import SessionManager

from openviking.utils.compile_recovery import source_set_digest
from openviking_cli.exceptions import NotFoundError

INVALID_FRONTMATTER = "---\ntype: concept\ntitle: Rules\n description: invalid\n---\n"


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


LLM_WIKI_SCRIPTS = (
    Path(__file__).parents[2] / "openviking/system_assets/compile/example-skills/llm-wiki/scripts"
)


def skill_file(path, content):
    uri = f"viking://agent/skills/wiki/{path}"
    return {"path": path, "uri": uri, "size": len(content), "sha256": content_hash(content)}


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
        tree=AsyncMock(return_value=[]),
        read_raw=AsyncMock(return_value="source fact"),
        read_content=AsyncMock(return_value=""),
        download_bytes=AsyncMock(side_effect=NotFoundError("file")),
        batch_write=AsyncMock(return_value={"created": ["viking://resources/wiki/topic.md"]}),
        get_skill=AsyncMock(
            return_value={
                "root_uri": "viking://agent/skills/wiki",
                "content": SKILL_MD,
                "revision": "test",
                "content_sha256": content_hash(SKILL_MD),
                "files": [skill_file("SKILL.md", SKILL_MD.encode())],
            }
        ),
    )
    monkeypatch.setattr(VikingClient, "create", AsyncMock(return_value=client))
    manager = SimpleNamespace(
        get_sandbox=AsyncMock(return_value=sandbox), to_workspace_id=lambda key: "test"
    )
    loop = CompileLoop(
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
    pipeline.skill_dir = ".remote-skill/test/wiki"
    yield pipeline
    await sandbox.stop()


@pytest.fixture
def agent_loop(pipeline):
    return pipeline.loop, pipeline.session_key, pipeline.loop.sandbox_manager


async def test_existing_target_paths_stops_after_a_partial_page(pipeline):
    path = "cloud/app/type/topic.md"
    uri = f"{pipeline.target}/{path}"
    pipeline.client.tree.return_value = [{"uri": uri}]

    paths = await pipeline.existing_target_paths()

    assert paths == {path: uri}
    pipeline.client.tree.assert_awaited_once()
    assert pipeline.client.tree.call_args.kwargs["level_limit"] >= path.count("/") + 1


def test_plan_selects_optional_routing_and_validates_strategy():
    assert [n.op for n in build_nodes(PlanProposal(contract=contract()))] == ["map", "finalize"]
    assert [n.op for n in build_nodes(PlanProposal(contract=contract(True), consolidate=True))] == [
        "map",
        "shuffle",
        "reduce",
        "finalize",
    ]
    for mode, has_content, ops, against in (
        ("independent", False, ["map", "finalize"], False),
        ("semantic", False, ["map", "shuffle", "reduce", "finalize"], False),
        ("all", True, ["map", "shuffle", "reduce", "finalize"], True),
    ):
        nodes = build_nodes(
            proposal_from_strategy(
                CompileStrategy(routing_mode=mode),
                shard_count=2,
                target_has_content=has_content,
                skill_target=False,
            )
        )
        assert [n.op for n in nodes] == ops and all(
            n.against_target is against for n in nodes if n.op == "shuffle"
        )
    for shards, has_content, ops, against in (
        (1, False, ["map", "finalize"], False),
        (2, False, ["map", "shuffle", "reduce", "finalize"], False),
        (1, True, ["map", "shuffle", "reduce", "finalize"], True),
    ):
        prop = proposal_from_strategy(
            CompileStrategy(routing_mode="all"),
            shard_count=shards,
            target_has_content=has_content,
            skill_target=True,
        )
        nodes = build_nodes(prop)
        assert [n.op for n in nodes] == ops and (
            prop.contract.routing is None or prop.contract.routing.mode == "all"
        )
        assert all(n.against_target is against for n in nodes if n.op == "shuffle")
    for fn in (
        lambda: Transform(instructions="x", output="records"),
        lambda: PlanProposal(contract=contract(), consolidate=True),
        lambda: CompileStrategy(summary_paths=["index.md"]),
    ):
        with pytest.raises(ValidationError):
            fn()


async def configure_pipeline(
    pipeline, monkeypatch, fail_second=False, invalid_sibling=False, cited=True
):
    """Write real worker drafts while keeping planner and worker responses deterministic."""
    strategy = CompileStrategy(routing_mode="independent")

    async def chat(messages, **kwargs):
        if messages[0]["content"].startswith("You group source documents"):
            docs = json.loads(messages[1]["content"])["documents"]
            return LLMResponse(
                json.dumps({"clusters": [{"topic": "T", "documents": list(docs)}]})
            )
        usage = getattr(pipeline.loop.provider.chat.return_value, "usage", None)
        usage_kw = {"usage": usage} if isinstance(usage, dict) else {}
        return LLMResponse(strategy.model_dump_json(), **usage_kw)

    pipeline.loop.provider.chat = AsyncMock(side_effect=chat)

    async def worker(runtime, system, data, *, worker, **labels):
        root = f"__compile_staging__/drafts/{worker}/output"
        first = worker == "drafts-0"
        name = "topic.md" if first else "independent.md"
        source = ("one.md" if first else "two.md") if cited else "unread.md"
        await runtime.files.sandbox.write_file(
            f"{root}/{name}", f"# Topic\n\n[Source](viking://resources/source/{source})\n"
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


# A shard that holds the longest test source but no second source, so each source gets
# its own worker.
ONE_SOURCE_SHARD = len("Updated source fact")


async def test_plan_retries_after_an_invalid_reply(pipeline):
    pipeline.limits = pipeline.limits.model_copy(update={"subagent_iterations": 2})
    valid = CompileStrategy(routing_mode="semantic")
    pipeline.loop.provider.chat = AsyncMock(
        side_effect=[LLMResponse('{"routing_mode": "bogus"}'), LLMResponse(valid.model_dump_json())]
    )
    decision = await pipeline.ask("plan_strategy", "Classify", {}, CompileStrategy)
    assert decision == valid
    retry = pipeline.loop.provider.chat.await_args.kwargs["messages"]
    assert any("Correct the JSON result" in m["content"] for m in retry)


async def test_ask_hands_a_job_to_the_runner_and_uses_its_reply(pipeline):
    await pipeline.files.sandbox.write_file("drafts/a.md", "# A\n")
    expected = PlanProposal(contract=contract())

    class Runner:
        tracks_target_reads = True

        async def run(self, job, *, on_plain_text=None):
            self.job = job
            return AgentReply(
                expected.model_dump_json(), {"prompt_tokens": 7, "completion_tokens": 3}, 2, 1
            )

    pipeline.runner = Runner()
    decision = await pipeline.ask(
        "route", "Choose a plan", {"k": "v"}, PlanProposal, reads=["drafts/a.md"], worker="router"
    )
    assert decision == expected
    job = pipeline.runner.job
    assert (job.stage, job.worker, job.output) == ("route", "router", None)
    assert job.messages[0]["content"].startswith("Choose a plan\nReturn one JSON object")
    assert json.loads(job.messages[1]["content"]) == {"k": "v"}
    assert job.files == {"drafts/a.md": "# A\n"}
    assert pipeline.usage == {"prompt_tokens": 7, "completion_tokens": 3}


async def test_ask_corrects_a_reply_the_runner_left_unchecked(pipeline):
    expected = PlanProposal(contract=contract())
    seen = []

    class Runner:
        tracks_target_reads = True

        async def run(self, job, *, on_plain_text=None):
            seen.append([message["content"] for message in job.messages])
            # Each reply goes back without on_plain_text ever seeing it.
            return AgentReply("not JSON" if len(seen) == 1 else expected.model_dump_json(), {})

    pipeline.runner = Runner()
    decision = await pipeline.ask("plan", "Choose a plan", {}, PlanProposal)
    assert decision == expected and len(seen) == 2
    assert seen[1][2] == "not JSON"
    assert seen[1][3].startswith("Correct the JSON result:")


@pytest.mark.parametrize(
    "stage, draft_count", [("map", 0), ("reduce", 1), ("reduce", 4), ("reduce", 5)]
)
@pytest.mark.parametrize("tools", ["loop", "remote"])
async def test_write_drafts_hands_the_runner_the_staged_files(pipeline, stage, draft_count, tools):
    [source] = [source for shard in await pipeline.seed(sources(1)) for source in shard]
    assignment = {"inputs": [{"id": source.source_id, "payload": source.metadata}]}
    if draft_count:
        documents = []
        for index in range(draft_count):
            path = f"drafts/{index}.md"
            await pipeline.files.sandbox.write_file(path, f"# Draft {index}\n")
            documents.append(vars(Document(f"topic-{index}.md", path, [source.source_id])))
        assignment = {"documents": documents}
    staged = [f"inputs/{index}.md" for index in range(draft_count)] or ["inputs/shard.md"]
    draft_bundle = "inputs/drafts.md" if tools == "loop" and draft_count > 4 else None

    class Runner:
        tracks_target_reads = True
        file_tools = tools == "loop"

        async def run(self, job, *, on_plain_text=None):
            self.job = job
            await pipeline.files.sandbox.write_file(f"{job.output}/topic.md", "# Topic\n")
            revisions = {pipeline.target + "/topic.md": "rev"}
            return AgentReply("Draft findings.", {"prompt_tokens": 5}, target_revisions=revisions)

    pipeline.runner = Runner()
    [document] = await pipeline.generate(
        "map-0", "Generate Markdown", assignment, [source.source_id], stage=stage
    )
    assert document.worker_summary == "Draft findings." and document.target_sha256 == "rev"
    job = pipeline.runner.job
    root = f"{COMPILE_DRAFT_ROOT}/{job.attempt_id}"
    assert job.output == f"{root}/output" and job.reads == (pipeline.request.skill, pipeline.target)
    expected_files = {"assignment.json", *staged}
    if draft_bundle:
        expected_files.add(draft_bundle)
    assert set(job.files) == expected_files
    for path in expected_files:
        assert await pipeline.files.sandbox.read_file(f"{root}/{path}") == job.files[path]
    spec = json.loads(job.files["assignment.json"])
    assert spec.get("inputs") == assignment.get("inputs")
    assert spec.get("draft_bundle") == draft_bundle
    if draft_count:
        assert [doc["content_file"] for doc in spec["documents"]] == staged
        for index, path in enumerate(staged):
            assert job.files[path] == f"# Draft {index}\n"
    # Only the loop's runner gets instructions that name its file tools.
    task = job.messages[0]["content"]
    assert ("read_file" in task) == (tools == "loop")
    assert ("its draft_bundle once" in task) == bool(draft_bundle)
    assert ("Use write_file and edit_file" in task) == (tools == "loop")
    assert ("The run message holds assignment.json" in task) == (tools == "remote")


async def test_a_runner_that_cannot_track_target_reads_stages_the_named_pages(pipeline):
    pipeline.existing_target_uris = {"topic.md": pipeline.target + "/topic.md"}
    pipeline.client.download_bytes = AsyncMock(return_value=b"# Old page\n")

    class Runner:
        tracks_target_reads = False

        async def run(self, job, *, on_plain_text=None):
            self.job = job
            await pipeline.files.sandbox.write_file(f"{job.output}/topic.md", "# Topic\n")
            return AgentReply("Draft findings.", {})

    pipeline.runner = Runner()
    [document] = await pipeline.generate(
        "map-0", "Generate Markdown", {"pages": [{"path": "topic.md"}]}, [], stage="map"
    )
    assert document.target_sha256 == content_hash(b"# Old page\n")
    assert pipeline.runner.job.files["target/topic.md"] == "# Old page\n"


async def test_complex_followup_replans_after_target_changes(pipeline, monkeypatch):
    await configure_pipeline(pipeline, monkeypatch)
    previous = pipeline.session_key.model_copy(update={"chat_id": "cmp_previous"})
    content = pipeline.request.model_dump(by_alias=True, exclude_none=True)
    prior = content | {"to": "viking://resources/other"}
    await pipeline.loop.record(previous, json.dumps(prior), role="user")
    proposal = PlanProposal(contract=contract())
    await pipeline.loop.record(previous, proposal.model_dump_json(), stage="plan", kind="decision")
    await pipeline.loop.record(pipeline.session_key, json.dumps(content), role="user")
    pipeline.request.conversation_id = previous.chat_id
    await pipeline.run(sources(1))
    first = pipeline.loop.provider.chat.await_args_list[0].kwargs["messages"]
    assert first[0]["content"].startswith("Classify")
    assert "previous_task_handoff" not in json.loads(first[1]["content"])


@pytest.mark.parametrize("ending", ["success", "budget", "truncated"])
async def test_file_worker_uses_existing_tools_without_emit(pipeline, ending):
    read = ToolCallRequest("assignment", "read_file", {"path": "assignment.json"}, 0)
    uris = [pipeline.request.skill + "/template.md", pipeline.target + "/topic.md"]
    pipeline.client.read_content = AsyncMock(side_effect=lambda uri, **_: f"Loaded {uri}")
    pipeline.client.download_bytes.side_effect = lambda uri: f"Loaded {uri}".encode()
    remote = ToolCallRequest("remote", "openviking_multi_read", {"uris": uris}, 0)
    denied = ToolCallRequest(
        "denied", "openviking_multi_read", {"uris": [uris[0], *pipeline.request.from_]}, 0
    )
    markdown = "# Topic\n\nFacts."
    write = ToolCallRequest("write", "write_file", {"path": "topic.md", "content": markdown}, 0)
    replies = [
        LLMResponse("", tool_calls=[read, remote, denied]),
        LLMResponse("", tool_calls=[write]),
    ]
    if ending != "budget":
        # A reply cut by the output limit is repeated once before the worker fails.
        replies.extend(
            [LLMResponse("Done", finish_reason="length")] * (2 if ending == "truncated" else 0)
            + ([] if ending == "truncated" else [LLMResponse("Done", finish_reason="stop")])
        )
    attempts = 2 if ending == "budget" else 1
    pipeline.loop.provider.chat = AsyncMock(side_effect=replies * attempts)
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
        assert "item 2" in results["denied"]
        assert "No files were read" in results["denied"]
        assert "target" in results["denied"] and "Skill" in results["denied"]
        assert "inputs/shard.md" in results["denied"]
        assert "read_evidence" in results["denied"]
        assert "viking://" not in results["denied"]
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


async def test_file_worker_is_told_at_once_which_page_cannot_be_stored(pipeline):
    invalid = "---\ntype: concept\ntitle: Wix Editor: Changing Page Design\n---\n# Draft\n"
    writes = [
        ToolCallRequest(name, "write_file", {"path": "topic.md", "content": content}, 0)
        for name, content in (("invalid", invalid), ("fixed", "# Topic\n\nFacts."))
    ]
    pipeline.loop.provider.chat = AsyncMock(
        side_effect=[
            LLMResponse("", tool_calls=[writes[0]]),
            LLMResponse("", tool_calls=[writes[1]]),
            LLMResponse("Done", finish_reason="stop"),
        ]
    )
    pipeline.limits = pipeline.limits.model_copy(update={"subagent_iterations": 3})
    [document] = await pipeline.generate(
        "map-0", "Generate Markdown", {"inputs": []}, [], stage="map"
    )
    messages = pipeline.loop.provider.chat.await_args_list[-1].kwargs["messages"]
    [result] = [m["content"] for m in messages if m.get("tool_call_id") == "invalid"]
    assert "invalid YAML frontmatter" in result
    assert await pipeline.files.sandbox.read_file(document.workspace_path) == "# Topic\n\nFacts."


async def test_file_worker_reads_a_shard_from_one_line_numbered_file(pipeline):
    [source] = [source for shard in await pipeline.seed(sources(1)) for source in shard]
    target = pipeline.target + "/topic.md"
    invalid_reads = [
        ToolCallRequest("uri", "read_file", {"path": target}, 0),
        ToolCallRequest(
            "relative", "openviking_multi_read", {"uris": [target, "inputs/shard.md"]}, 0
        ),
        ToolCallRequest(
            "lines",
            "read_evidence",
            {"source_range": source.source_id, "start_line": 16, "end_line": 16},
            0,
        ),
    ]
    read = [
        ToolCallRequest(name, "read_file", {"path": path}, 0)
        for name, path in (("assignment", "assignment.json"), ("bundle", "inputs/shard.md"))
    ]
    page = "# Topic\n\n[Source](viking://resources/source/0.md)\n"
    write = ToolCallRequest("write", "write_file", {"path": "topic.md", "content": page}, 0)
    pipeline.loop.provider.chat = AsyncMock(
        side_effect=[
            LLMResponse("", tool_calls=[read[0]]),
            LLMResponse("", tool_calls=invalid_reads),
            LLMResponse("", tool_calls=[read[1]]),
            LLMResponse("", tool_calls=[write]),
            LLMResponse("Done", finish_reason="stop"),
        ]
    )
    pipeline.limits = pipeline.limits.model_copy(update={"subagent_iterations": 5})
    payload = {**source.metadata, "source_ranges": [source.source_id]}
    inputs = [{"id": source.source_id, "payload": payload}]
    await pipeline.generate(
        "map-0", "Generate Markdown", {"inputs": inputs}, [source.source_id], stage="map"
    )
    messages = pipeline.loop.provider.chat.await_args_list[-1].kwargs["messages"]
    results = {m["tool_call_id"]: m["content"] for m in messages if m["role"] == "tool"}
    assert json.loads(results["assignment"])["bundle"] == "inputs/shard.md"
    assert "workspace-relative" in results["uri"]
    assert "openviking_multi_read" in results["uri"]
    assert "item 2" in results["relative"] and "viking://" in results["relative"]
    assert "read_file" in results["relative"]
    assert "shard-local" in results["lines"]
    assert "1..1" in results["lines"]
    assert "## Source 1 of 1: viking://resources/source/0.md" in results["bundle"]
    assert "L1: Fact 0" in results["bundle"]


async def test_file_worker_resumes_after_a_reply_cut_by_the_output_limit(pipeline):
    read = ToolCallRequest("read", "read_file", {"path": "assignment.json"}, 0)
    write = ToolCallRequest("write", "write_file", {"path": "topic.md", "content": "# Topic"}, 0)
    pipeline.loop.provider.chat = AsyncMock(
        side_effect=[
            LLMResponse("", tool_calls=[read]),
            LLMResponse("", finish_reason="length"),
            LLMResponse("", tool_calls=[write]),
            LLMResponse("Done", finish_reason="stop"),
        ]
    )
    pipeline.limits = pipeline.limits.model_copy(update={"subagent_iterations": 3})
    [document] = await pipeline.generate("map-0", "Generate Markdown", {}, [], stage="map")
    assert document.worker_summary == "Done"
    tool_results = [
        message["content"]
        for message in pipeline.loop.provider.chat.await_args_list[2].kwargs["messages"]
        if message["role"] == "tool"
    ]
    assert any("cut off by the output limit" in result for result in tool_results)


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
    for title, doc in zip(("Retry policy", "Backoff policy"), docs, strict=True):
        await pipeline.files.sandbox.write_file(doc.workspace_path, f"# {title}\n\nRetry limit: 7.")
    await pipeline.files.sandbox.write_file("drafts/foreign.md", "another batch")
    monkeypatch.setattr(Shuffle, "vectors", AsyncMock(return_value=[[1.0, 0.0], [1.0, 0.0]]))

    async def chat(**kwargs):
        data = json.loads(kwargs["messages"][1]["content"])
        assert all("Retry limit: 7" in d["excerpt"] for d in data["documents"])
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
    node = build_nodes(PlanProposal(contract=pipeline.contract, consolidate=True))[1]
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
    seeded = [source for shard in await pipeline.seed(sources(3)) for source in shard]
    docs = [
        Document(
            f"{i}.md", f"drafts/{i}.md", [source.source_id], worker_summary=f"Notes for {i}.md"
        )
        for i, source in enumerate(seeded)
    ]
    for i, doc in enumerate(docs):
        await pipeline.files.sandbox.write_file(
            doc.workspace_path, f"# Fact {i}\n\n[Source]({pipeline.request.from_[0]}/{i}.md)\n"
        )
        pipeline.status[doc.source_refs[0]] = "prepared"
    monkeypatch.setattr(Shuffle, "vectors", AsyncMock(return_value=[[1.0, 0.0]] * 3))

    async def ask(stage, system, data, schema, validate, **kwargs):
        by_short = {d["document"]: d["workspace_path"] for d in data["documents"]}
        item = data["assignments"][0]
        if fail_all or by_short[item["document"]] == docs[0].workspace_path:
            raise ValueError("route: Return exactly one decision per assigned document")
        response = RouteResponse(
            decisions=[{"document": item["document"], "related": item["candidates"]}]
        )
        validate(response)
        return response

    pipeline.ask = ask
    nodes = build_nodes(PlanProposal(contract=pipeline.contract, consolidate=True))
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


async def test_mixed_sources_skip_only_unsupported_content(pipeline, monkeypatch):
    await configure_pipeline(pipeline, monkeypatch)
    task = SimpleNamespace(status="running", meta={}, result=None)
    service = compile_service_for_test(pipeline, task)
    root = pipeline.request.from_[0]
    pipeline.client.read_raw.side_effect = ["source fact", "binary\x00bytes"]
    await service._run_pipeline(
        "test", pipeline, [f"{root}/one.md", f"{root}/data", f"{root}/a.tif"]
    )
    assert task.result.completion_status is None
    assert task.result.warnings[0].startswith("Skipped 2 unsupported")
    with pytest.raises(CompileFailure, match="Skipped 1 unsupported"):
        await service._run_pipeline("test", pipeline, [f"{root}/a.tif"])


@pytest.mark.parametrize("case", ["normal", "cancelled", "conflict", "source", "worker", "sibling"])
async def test_service_publishes_final_markdown_with_batch_write_and_honors_cancel(
    pipeline, monkeypatch, case
):
    pipeline.limits = pipeline.limits.model_copy(update={"shard_chars": ONE_SOURCE_SHARD})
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
    cache = {"cache_read_input_tokens": 7, "cache_creation_input_tokens": 2}
    usage = {"prompt_tokens": 19, "completion_tokens": 3, **cache}
    pipeline.loop.provider.chat.return_value.usage = usage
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
                "tags": ["has_conflict=false", "conflict_num=0"],
                "tag_mode": "append",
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
    assert task.meta["token_usage"] == {"input_tokens": 19, "output_tokens": 3, **cache}
    assert "tokens" not in task.meta["pipeline"]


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


async def test_service_reports_unresolved_markers_without_forcing_citations(pipeline, monkeypatch):
    await configure_pipeline(pipeline, monkeypatch, cited=False)
    task = SimpleNamespace(status="running", meta={}, result=None)
    service = compile_service_for_test(pipeline, task)
    await service._run_pipeline("test", pipeline, [pipeline.request.from_[0] + "/one.md"])
    assert task.status == "completed" and task.result.completion_status is None
    assert task.result.warnings == []

    pipeline.check_citations(["# Topic\n\nStill [[s1]].\n"])
    assert any("[[sN]]" in failure for failure in pipeline.failures)


def test_citation_resolution_expands_markers_and_preserves_markerless_pages():
    uri = "viking://resources/repo/docs/notes.md"
    src = {1: citations.Source(1, uri, "Notes")}
    plain = "# Custom\n\nSee [notes](docs/notes.md).\n\n## My References\n\n- custom\n"
    assert citations.resolve(plain, src) == plain
    with_marker = "# Wiki\n\nFact [[s1]].\n"
    assert citations.resolve(with_marker, src) == (
        f"# Wiki\n\nFact [1]({uri}).\n\n## Sources\n\n1. [Notes]({uri})\n"
    )


async def test_cached_map_draft_restores_skipped_sources(pipeline, tmp_path):
    uri_a, uri_b = (f"viking://resources/source/{name}" for name in ("one.md", "two.md"))
    pipeline.evidence = {"s1": {"uri": uri_a}, "s2": {"uri": uri_b}}
    pipeline.status = {"s1": "prepared", "s2": "prepared"}
    body = f"# Topic\n\n[Source]({uri_a})\n"
    task_id, attempt_id = "cmp_previous", "attempt"
    retained = (
        Path(tmp_path).resolve() / task_id / COMPILE_DRAFT_ROOT / attempt_id / "output" / "topic.md"
    )
    retained.parent.mkdir(parents=True)
    retained.write_text(body, encoding="utf-8")
    base = {
        "role": "assistant",
        "task_id": task_id,
        "stage": "map",
        "worker": "map-0",
        "attempt_id": attempt_id,
        "source_refs": ["s1", "s2"],
        "inputs": [],
    }
    messages = [
        {**base, "kind": "assignment", "content": "Write map"},
        {
            **base,
            "kind": "draft_result",
            "content": "Done",
            "outputs": ["topic.md"],
            "output_hash": digest({"topic.md": content_hash(body)}),
            "target_revisions": {},
            "skipped_ranges": {"s2": "empty"},
        },
    ]
    pipeline.resume = PipelineResume(Path(tmp_path).resolve(), {}, messages)
    [document] = await pipeline.generate(
        "map-0", "Write map", {"inputs": []}, ["s1", "s2"], stage="map"
    )
    assert document.path == "topic.md" and pipeline.skipped_ranges == {"s2": "empty"}
    pipeline.artifacts = [document]
    pipeline.warnings = []
    pipeline.check_citations([body])
    assert pipeline.status == {"s1": "prepared", "s2": "prepared"}
    assert any(uri_b in warning for warning in pipeline.warnings)
    assert pipeline.fully_published([uri_a, uri_b], [f"{pipeline.target}/topic.md"])


async def test_merged_page_keeps_every_source_its_drafts_cite(pipeline):
    uri, encoded = "viking://resources/source/a b.md", "viking://resources/source/a%20b.md"
    pipeline.evidence["source"] = {"uri": uri}
    pipeline.titles = {uri: "One"}
    drafts = [
        Document("topic.md", "drafts/one.md", ["source"]),
        Document("topic.md", "drafts/two.md"),
    ]
    await pipeline.files.sandbox.write_file(
        drafts[0].workspace_path, f"# Topic\n\nText.\n\n## Sources\n\n- [One]({encoded})\n"
    )
    await pipeline.files.sandbox.write_file(drafts[1].workspace_path, "# Topic\n\nMore.\n")
    # The merge worker writes citations as markers, in the order of the drafts' sources.
    merged = "# Topic\n\nMerged.[[s1]]\n"
    write = ToolCallRequest("merge", "write_file", {"path": "topic.md", "content": merged}, 0)
    pipeline.loop.provider.chat = AsyncMock(
        side_effect=[
            LLMResponse("", tool_calls=[write]),
            LLMResponse("Done", finish_reason="stop"),
        ]
    )
    pipeline.limits = pipeline.limits.model_copy(update={"subagent_iterations": 2})
    [document] = await pipeline.generate(
        "files-0",
        "Merge",
        {"documents": [vars(draft) for draft in drafts]},
        ["source"],
        stage="reduce",
    )
    page = await pipeline.files.sandbox.read_file(document.workspace_path)
    # The source the merged body cites, then the source only the other draft cited.
    assert f"1. [One]({encoded})\n" in page
    assert "two.md" not in page
    assert pipeline.loop.provider.chat.await_count == 2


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


async def test_a_skill_package_target_is_never_given_a_pipeline_written_root_index(pipeline):
    pipeline.skill_target = True
    pipeline.contract = pipeline.contract.model_copy(update={"root_index": True})
    index = Document("index.md", "index.md")
    assert not pipeline.writes_root_index
    assert pipeline.without_root_index([index]) == [index]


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
            "tags": ["has_conflict=false", "conflict_num=0"],
            "tag_mode": "append",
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
    pipeline.limits = pipeline.limits.model_copy(update={"shard_chars": ONE_SOURCE_SHARD})
    source_files = [pipeline.request.from_[0] + "/" + name for name in ("one.md", "two.md")]
    expected = source_set_digest(source_files)
    pipeline.request = incremental_request(pipeline.request, recovery_sources=expected)
    pipeline.changes = pipeline.request.changes
    pages = {
        name: f"# Topic\n\n[Source](viking://resources/source/{source})\n"
        for name, source in (("topic.md", "one.md"), ("independent.md", "two.md"))
    }
    pipeline.client.download_bytes = AsyncMock(
        side_effect=lambda uri: pages[uri.rsplit("/", 1)[1]].encode()
    )
    pipeline.client.git_show_bytes = AsyncMock(return_value=b"source fact")
    strategy = CompileStrategy(routing_mode="independent")

    async def chat(**kwargs):
        messages = kwargs["messages"]
        if messages[0]["content"].startswith("You group source documents"):
            docs = json.loads(messages[1]["content"])["documents"]
            return LLMResponse(json.dumps({"clusters": [{"topic": "T", "documents": list(docs)}]}))
        if messages[0]["content"].startswith("Classify"):
            return LLMResponse(strategy.model_dump_json())
        results = [message for message in messages if message.get("role") == "tool"]
        if not results:
            read = ToolCallRequest("a", "read_file", {"path": "assignment.json"}, 0)
            return LLMResponse("", tool_calls=[read])
        assignment = json.loads(results[0]["content"])
        uri = assignment["inputs"][0]["payload"]["uri"]
        if len(results) == 1:
            arguments = {"path": "inputs/shard.md"}
            if not (read_all or uri == source_files[0]):
                arguments["limit"] = 1
            return LLMResponse("", tool_calls=[ToolCallRequest("b", "read_file", arguments, 0)])
        if len(results) == 2:
            name = "topic.md" if uri == source_files[0] else "independent.md"
            page = f"# Topic\n\n[Source]({uri})\n"
            write = ToolCallRequest("c", "write_file", {"path": name, "content": page}, 0)
            return LLMResponse("", tool_calls=[write])
        return LLMResponse("Done", finish_reason="stop")

    pipeline.loop.provider.chat = chat
    task = SimpleNamespace(status="running", meta={}, result=None)
    service = compile_service_for_test(pipeline, task)
    await service._run_pipeline("test", pipeline, source_files)
    assert task.status == "completed"
    assert task.result.completion_status is None
    assert len(task.result.unchanged) == 2
    pipeline.client.batch_write.assert_not_awaited()
    assert task.result.recovery_proof == (expected if read_all else None)


async def test_invalid_citation_rewrite_is_retried_in_a_clean_directory(pipeline, monkeypatch):
    sandbox = pipeline.files.sandbox
    roots = []
    sources_map = {1: citations.Source(1, "viking://resources/source/a.md", "A")}

    async def worker(runtime, system, data, *, attempt_id, **kwargs):
        root = f"__compile_staging__/drafts/{attempt_id}/output"
        roots.append(root)
        body = INVALID_FRONTMATTER if len(roots) == 1 else "# Topic\n\nFact [[s1]].\n"
        await sandbox.write_file(f"{root}/topic.md", body)
        await resolve_output_citations(runtime, root, sources_map)
        return root, "Done", {}

    monkeypatch.setattr(compile_pipeline, "write_drafts", worker)
    [doc] = await pipeline.generate("map-0", "Write Markdown.", {}, [], stage="map")
    assert len(set(roots)) == 2
    assert doc.workspace_path == f"{roots[1]}/topic.md"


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
    await pipeline.files.sandbox.write_file("map/topic.md", "# Draft")
    from vikingbot.compile.ops import reduce

    outputs = await reduce.run(
        pipeline,
        build_nodes(PlanProposal(contract=pipeline.contract, consolidate=True))[2],
        [Group("all", [Document("topic.md", "map/topic.md", ["input"])])],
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
    for doc in [*docs, unrelated, first, alias, merged]:
        await pipeline.files.sandbox.write_file(doc.workspace_path, "# Facts\n\nPreserved.")
    results = (
        [[first], [alias], [merged]] if collision == "other_worker" else [[first, alias], [merged]]
    )
    worker = AsyncMock(side_effect=results)
    pipeline.generate = pipeline.generate_once = worker
    outputs = await reduce_op.resolve_files(pipeline, [*docs, unrelated])
    assert pipeline.generate.await_count == len(results)
    # A collision is resolved from the drafts, so its worker gets no sources to open.
    assert all("reserved_paths" not in call.args[2] for call in worker.await_args_list)
    assert outputs == (
        [unrelated, first, merged] if collision == "other_worker" else [unrelated, merged]
    )
    bundle = await finalize.run(pipeline, outputs)
    assert {item["uri"] for item in bundle.operations} == {
        pipeline.target + "/" + doc.path for doc in outputs
    }
    assert any(item["uri"].endswith("/unrelated.md") for item in bundle.operations)


async def test_shuffle_premerges_same_path_or_title_and_injects_cross_shard_cluster_peers(
    pipeline, monkeypatch
):
    c1 = TopicCluster(
        topic="T1",
        documents=["viking://resources/source/0 space.md", "viking://resources/source/1.md"],
    )
    pipeline.source_plan, pipeline.split_cluster_ids, pipeline.contract = (
        SourcePlan(clusters=[c1]),
        {c1.cluster_id},
        contract(True),
    )
    files = (
        ("drafts-0", "d1/a.md", "---\ntitle: P1\n---\n[1](viking://resources/source/0%20space.md)\n"),
        ("drafts-1", "d2/b.md", "---\ntitle: P2\n---\n[1](viking://resources/source/0%20space.md)\n"),
        ("drafts-1", "d3/c.md", "---\ntitle: P3\n---\nOther.\n"),
        ("drafts-2", "d3/c.md", "---\ntitle: P3 copy\n---\nSame path.\n"),
        ("drafts-3", "other/c.md", "---\ntitle: P3\n---\nThird same-title.\n"),
    )
    drafts = [Document(p, f"__compile_staging__/drafts/{s}/output/{p}") for s, p, _ in files]
    for doc, (_, _, body) in zip(drafts, files, strict=True):
        await pipeline.files.sandbox.write_file(doc.workspace_path, body)
    eye = [[float(i == j) for j in range(len(drafts))] for i in range(len(drafts))]
    monkeypatch.setattr(Shuffle, "vectors", AsyncMock(return_value=eye))
    seen_candidates = {}

    async def fake_route(stage, system, data, schema, validate=None, **kwargs):
        by_short = {d["document"]: d["workspace_path"] for d in data["documents"]}
        short_of = {path: short for short, path in by_short.items()}
        seen_candidates.update(
            {
                by_short[i["document"]]: [by_short[c] for c in i["candidates"]]
                for i in data["assignments"]
            }
        )
        pairs = {
            drafts[0].workspace_path: [drafts[1].workspace_path],
            drafts[1].workspace_path: [drafts[0].workspace_path],
        }
        return RouteResponse(
            decisions=[
                RouteDecision(
                    document=i["document"],
                    related=[
                        short_of[p] for p in pairs.get(by_short[i["document"]], []) if p in short_of
                    ],
                )
                for i in data["assignments"]
            ]
        )

    pipeline.ask = fake_route
    groups = await Shuffle(pipeline).run(SimpleNamespace(name="g", against_target=False), drafts)
    assert drafts[1].workspace_path in seen_candidates[drafts[0].workspace_path]
    assert drafts[2].workspace_path not in seen_candidates[drafts[1].workspace_path]
    assert [[d.path for d in g.documents] for g in groups] == [
        ["d1/a.md", "d2/b.md"],
        ["d3/c.md", "d3/c.md", "other/c.md"],
    ]

    pipeline.ask = AsyncMock(side_effect=AssertionError("should not call route"))
    assert (
        len(
            await Shuffle(pipeline).run(
                SimpleNamespace(name="g2", against_target=False), drafts[2:]
            )
        )
        == 1
    )
    pipeline.split_cluster_ids = set()
    monkeypatch.setattr(Shuffle, "vectors", AsyncMock(return_value=[[1.0, 0.0], [0.0, 1.0]]))
    assert (
        len(
            await Shuffle(pipeline).run(
                SimpleNamespace(name="g3", against_target=False), drafts[:2]
            )
        )
        == 2
    )


@pytest.mark.parametrize("use_marker", [True, False])
async def test_file_worker_resolves_markers_and_allows_markerless_output(pipeline, use_marker):
    [source] = [source for shard in await pipeline.seed(sources(1)) for source in shard]
    uri = "viking://resources/source/0.md"
    content = "# T\n\nRule.[[s1]]\n" if use_marker else "# T\n\nPlain summary.\n"
    write = ToolCallRequest("cite", "write_file", {"path": "topic.md", "content": content}, 0)
    skip = ToolCallRequest(
        "skip",
        "write_file",
        {
            "path": "result.json",
            "content": json.dumps({"skipped": [{"source": "s1", "reason": "empty"}]}),
        },
        0,
    )
    done = LLMResponse("Done", finish_reason="stop")
    replies = [LLMResponse("", tool_calls=[write] if use_marker else [write, skip]), done]
    pipeline.loop.provider.chat = AsyncMock(side_effect=replies)
    pipeline.limits = pipeline.limits.model_copy(update={"subagent_iterations": 6})
    inputs = [{"id": source.source_id, "payload": source.metadata}]
    [document] = await pipeline.generate(
        "map-0", "Write", {"inputs": inputs}, [source.source_id], stage="map"
    )
    assert await pipeline.files.sandbox.read_file(document.workspace_path) == (
        f"# T\n\nRule.[1]({uri})\n\n## Sources\n\n1. [0]({uri})\n" if use_marker else content
    )
    assert document.manifest == (
        None if use_marker else {"skipped": [{"source": uri, "reason": "empty"}]}
    )
    assignment_path = document.workspace_path.rsplit("/output/", 1)[0] + "/assignment.json"
    assignment_json = json.loads(await pipeline.files.sandbox.read_file(assignment_path))
    assert assignment_json["source_markers"] == {"[[s1]]": uri}
    assert pipeline.loop.provider.chat.await_count == len(replies)


def test_empty_conflict_list_is_stored_as_an_empty_comment():
    uri = "viking://resources/wiki/topic.md"
    stored = normalize_conflict_blocks("# Topic\n\n<!-- CONFLICTS_CONTENT\n[]\n-->\n")
    assert "<!-- CONFLICTS_CONTENT\n-->" in stored and "[]" not in stored
    assert validate_resource_markdown(uri, stored.encode()) is None
    array_wrapped = (
        "# Topic\n\nClaim A vs B.\n\n<!-- CONFLICTS_CONTENT\n"
        '[{"state":"unfixed","match_text":"Claim A vs B.","problem_description":"d","reason":"r","severity":"low","conflict_type":"fact"}]\n-->\n'
    )
    unwrapped = normalize_conflict_blocks(array_wrapped)
    assert "[{" not in unwrapped
    assert validate_resource_markdown(uri, unwrapped.encode()) is None
    fenced = (
        "# Topic\n\nClaim A vs B.\n\n<!-- CONFLICTS_CONTENT\n```json\n"
        '[{"state":"unfixed","match_text":"Claim A vs B.","problem_description":"d","reason":"r","severity":"low","conflict_type":"fact"}]\n'
        "```\n-->\n"
    )
    assert validate_resource_markdown(uri, normalize_conflict_blocks(fenced).encode()) is None
    jsonl = (
        "# Topic\n\nClaim A vs B. Claim C vs D.\n\n<!-- CONFLICTS_CONTENT\n"
        '{"state":"unfixed","match_text":"Claim A vs B.","problem_description":"d1","reason":"r1","severity":"low","conflict_type":"fact"}\n'
        '{"state":"unfixed","match_text":"Claim C vs D.","problem_description":"d2","reason":"r2","severity":"low","conflict_type":"fact"},\n-->\n'
    )
    assert validate_resource_markdown(uri, normalize_conflict_blocks(jsonl).encode()) is None
    bad = '# T\n\n- **规则**：保留 7 天 [[s1]]。\n\n<!-- CONFLICTS_CONTENT\n{"state":"unfixed","match_text":"规则：保留 7 天。"}\n-->\n'
    assert validate_resource_markdown(uri, repair_conflict_anchors(bad).encode()) is None
    linked = (
        "# T\n\nThe [Xpert MTB/RIF](../entity/xpert.md) assay H<sub>2</sub>O sensitivity differs [[s1]].\n\n"
        '<!-- CONFLICTS_CONTENT\n{"state":"unfixed","match_text":"The Xpert MTB/RIF assay H2O sensitivity differs."}\n-->\n'
    )
    assert validate_resource_markdown(uri, repair_conflict_anchors(linked).encode()) is None


@pytest.fixture
async def conversation_service(pipeline, tmp_path, monkeypatch):
    """Use the task service and disk sessions with a local stub for OpenViking I/O."""
    loop = pipeline.loop
    loop.config.storage_workspace = str(tmp_path)
    loop.config.ov_server.set_effective_auth_mode("dev")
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


async def test_incremental_deletion_only_delivers_a_deletion_notice(pipeline, monkeypatch):
    await configure_pipeline(pipeline, monkeypatch)
    root = pipeline.request.from_[0]
    deleted = f"{root}/a.md"
    pipeline.request = incremental_request(pipeline.request, diff_dirs=[root], full_dirs=[])
    pipeline.changes = pipeline.request.changes
    pipeline.client.diff_paths = AsyncMock(
        return_value={
            "changes": [{"uri": deleted, "change_type": "deleted"}],
            "has_more": False,
            "next_offset": None,
        }
    )
    seen = []
    original_worker = compile_pipeline.write_drafts

    async def worker(runtime, system, data, **labels):
        seen.append(data)
        return await original_worker(runtime, system, data, **labels)

    monkeypatch.setattr(compile_pipeline, "write_drafts", worker)
    task = SimpleNamespace(status="running", meta={}, result=None)
    service = compile_service_for_test(pipeline, task)
    await service._run_pipeline("test", pipeline)

    assert task.status == "completed" and task.result.completion_status is None
    assert not pipeline.noop
    [assignment] = seen
    [item] = assignment["inputs"]
    assert item["payload"]["uri"] == deleted
    assert item["payload"]["change_type"] == "deleted"
    stored = await pipeline.files.get(f"sources/{item['id']}")
    assert "Source deletion notice" in stored["text"]


async def test_complex_resume_across_map_and_reduce_failures(
    pipeline, conversation_service, monkeypatch
):
    """Retry failed stages from disk and preserve target edits while rechecking live sources."""
    service, request = conversation_service
    service.limits = service.limits.model_copy(update={"shard_chars": ONE_SOURCE_SHARD})
    strategy = CompileStrategy(routing_mode="semantic")
    calls = []
    failed_job = None
    targets = {}
    bodies = {f"{request.from_[0]}/{name}.md": "Source fact" for name in ("a", "b")}
    a, b = (f"{request.to}/{name}.md" for name in ("a", "b"))

    async def chat(messages, **kwargs):
        system = messages[0]["content"]
        if system.startswith("You group source documents"):
            docs = json.loads(messages[1]["content"])["documents"]
            return LLMResponse(json.dumps({"clusters": [{"topic": "T", "documents": list(docs)}]}))
        if system.startswith("Classify"):
            calls.append("plan")
            return LLMResponse(strategy.model_dump_json())
        if not system.startswith("Group Markdown"):
            pytest.fail(f"Unexpected model call: {system[:80]}")
        calls.append("route")
        assignment = json.loads(messages[1]["content"])
        if "session-id" in request.args:
            assert assignment["instruction"] == request.instruction
        items = assignment["assignments"]
        by_short = {d["document"]: d["workspace_path"] for d in assignment["documents"]}
        decisions = [RouteDecision(document=i["document"]) for i in items]
        for item, decision in zip(items, decisions, strict=True):
            if "/output/b" in by_short[decision.document]:
                decision.related = [
                    cid for cid in item["candidates"] if "/output/b" in by_short[cid]
                ]
        return LLMResponse(RouteResponse(decisions=decisions).model_dump_json())

    async def worker(runtime, system, data, *, stage, worker, attempt_id):
        assert f"User instruction:\n{request.instruction}\n" in system
        root = f"__compile_staging__/drafts/{attempt_id}/output"
        if stage == "map":
            payload = data["inputs"][0]["payload"]
            text = (await EvidenceReader(runtime.files, data).read(payload["source_ranges"][0]))[
                "text"
            ]
            name = payload["uri"].rsplit("/", 1)[1]
            citations = "\n".join(
                f"[Source]({runtime.evidence[ref]['uri']})" for ref in payload["source_ranges"]
            )
        else:
            # A merge worker reads the drafts it was given; it has no source list.
            assert "inputs" not in data
            name = data["documents"][0]["path"]
            drafts = [
                await runtime.files.sandbox.read_file(document["workspace_path"])
                for document in data["documents"]
            ]
            text, citations = "\n\n".join(drafts), ""
        calls.append((stage, name))
        await runtime.files.sandbox.write_file(
            f"{root}/{name}", f"# {name}\n\n{text}\n\n{citations}\n"
        )
        if (stage, name) == failed_job:
            raise ValueError("interrupted after a partial write")
        if stage == "map" and name == "b.md":
            await runtime.files.sandbox.write_file(
                f"{root}/b~notes.md", f"# {name}\n\n{citations}\n"
            )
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
    client.find = AsyncMock(return_value={"resources": []})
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
    assert b"Updated source fact" in targets[b]


@pytest.mark.asyncio
async def test_the_pipeline_prepares_the_skill_once_for_all_workers(pipeline):
    if pipeline.loop.tools.get("exec") is None:
        pipeline.loop.tools.register(ExecTool())
    script = b"print('page')\n"
    pipeline.client.get_skill.return_value["files"].append(
        skill_file("scripts/write_wiki.py", script)
    )
    pipeline.client.download_bytes = AsyncMock(
        side_effect=lambda uri: SKILL_MD.encode() if uri.endswith("SKILL.md") else script
    )

    await pipeline.prepare_skill()
    await pipeline.prepare_skill()  # a second call reuses the task's Skill
    job = AgentJob("map", "drafts-0", "attempt", [], {"assignment.json": "{}"}, "out", 1)
    first, reader = await worker_tools(pipeline, job)

    # One activation, one confirmation and one download for the whole task, not per worker.
    assert pipeline.client.get_skill.await_count == 2
    assert pipeline.client.download_bytes.await_count == 1
    assert not first.has("exec") and reader is not None
    assert (
        await pipeline.files.sandbox.read_file_bytes(f"{pipeline.skill_dir}/scripts/write_wiki.py")
        == script
    )
    pipeline.exec_enabled = True
    with_exec, _ = await worker_tools(pipeline, job)
    assert with_exec.has("exec")
    await pipeline.files.sandbox.write_file(
        f"{pipeline.skill_dir}/references/a.md", "# Ref\nRule.\n"
    )
    pipeline.skill_files.append("references/a.md")
    await pipeline._load_inlined_references()
    assert (
        pipeline.inlined_reference_paths == ["references/a.md"]
        and "Rule." in pipeline.inlined_references
    )
    await pipeline.close()


def _load_script(name: str):
    spec = importlib.util.spec_from_file_location(name, str(LLM_WIKI_SCRIPTS / f"{name}.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_citations_preserve_conflicts_incremental_and_write_wiki(tmp_path, monkeypatch, capsys):
    a, b = "viking://resources/a.md", "viking://resources/b.md"
    draft = f'# T\n\nX [1]({a}).\n\n## Sources\n\n1. [A]({a})\n\n<!-- CONFLICTS_CONTENT\n{{"state":"unfixed"}}\n-->\n'
    stripped = citations.compress_draft(draft, {1: citations.Source(1, a, "A")})
    assert "[[s1]]" in stripped and "## Sources" not in stripped and "CONFLICTS_CONTENT" in stripped
    readable = f"# T\n\nSee [Readable Title]({a}).\n\n## Sources\n\n- [Readable Title]({a})\n"
    assert citations.compress_draft(readable, {1: citations.Source(1, a, "A")}) == readable
    sources_only = f"# T\n\nPlain summary.\n\n## Sources\n\n1. [A]({a})\n"
    assert citations.compress_draft(sources_only, {1: citations.Source(1, a, "A")}) == sources_only

    inc = f'# T\n\nOld [1]({a}). New [[s1]].\n\n## Sources\n\n1. [A]({a})\n\n<!-- CONFLICTS_CONTENT\n{{"reason":"[[s1]]"}}\n-->\n'
    out = citations.resolve(inc, {1: citations.Source(1, b, "B")})
    assert f"[1]({a})" in out and f"[2]({b})" in out and f"1. [A]({a})" in out
    assert f'"reason": "[2]({b})"' in out and "[[s" not in out

    reordered = f"# T\n\n[2]({b}) then [1]({a}).\n\n## Sources\n\n1. [B]({b})\n2. [A]({a})\n"
    out = citations.resolve(
        reordered, {1: citations.Source(1, a, "A"), 2: citations.Source(2, b, "B")}
    )
    assert out.index(f"1. [A]({a})") < out.index(f"2. [B]({b})")

    conflict = (
        "# T\n\nClaim [[s1]] and [[s2]].\n\n<!-- CONFLICTS_CONTENT\n"
        '{"state":"unfixed","match_text":"Claim [[s1]] and [[s2]]."}\n-->\n'
    )
    conflict_out = citations.resolve(
        conflict, {1: citations.Source(1, a, "A"), 2: citations.Source(2, b, "B")}
    )
    assert f'"match_text": "Claim [1]({a}) and [2]({b})."' in conflict_out
    fixed = (
        f"# T\n\nSettled [1]({a}).\n\n<!-- CONFLICTS_CONTENT\n"
        '{"state":"fixed","match_text":"Settled [[s1]].","reason":"[[s1]]"}\n-->\n'
    )
    fixed_out = citations.resolve(fixed, {1: citations.Source(1, a, "A")})
    assert f'"match_text": "Settled [1]({a})."' in fixed_out and "[[s" not in fixed_out
    marked = citations.to_markers(fixed, {1: citations.Source(1, a, "A")})
    assert "[[s1]]" in marked and "[[s" not in citations.resolve(
        marked, {1: citations.Source(1, a, "A")}
    )
    old = f"# T\n\nOld fact.\n\nNew [[s1]].\n\n## Sources\n\n1. [A]({a})\n"
    old_out = citations.resolve(old, {1: citations.Source(1, b, "B")})
    assert f"1. [B]({b})" in old_out and f"2. [A]({a})" in old_out
    numbered = citations.resolve(
        f"[1]({a}) [2]({b}) [[s1]]", {1: citations.Source(1, "viking://resources/c.md", "C")}
    )
    assert "[3](viking://resources/c.md)" in numbered

    plan_mod, ww = _load_script("plan_pages"), _load_script("write_wiki")
    assert (
        plan_mod.document_of("viking://resources/d/a.md", "viking://resources/d")
        == "viking://resources/d/a.md"
    )
    assert plan_mod.title_of("CMS: Working with SEO\nBody", "x.md") == "CMS: Working with SEO"
    assert plan_mod.title_of("---\ntitle: Declared\n---\nBody", "x.md") == "Declared"
    res_mod = _load_script("resolve_citations")
    spaced, encoded = "viking://resources/Screenshot (1).png", "viking://resources/Screenshot%20%281%29.png"
    listed = f'# T\n\nOld [1]({encoded}). New [[s1]].\n\n## Sources\n\n1. [Shot]({encoded})\n\n<!-- CONFLICTS_CONTENT\n{{"reason":"Dup [[s1]]"}}\n-->\n'
    listed_out = f'# T\n\nOld [1]({encoded}). New [1]({encoded}).\n\n## Sources\n\n1. [Shot]({encoded})\n\n<!-- CONFLICTS_CONTENT\n{{"reason": "Dup [1]({encoded})"}}\n-->\n'
    src_obj, src_dict = {1: citations.Source(1, spaced, "Shot")}, {1: {"uri": spaced, "title": "Shot"}}
    assert citations.cited_uris(listed_out) == {spaced} and citations.to_markers(f"Old [1]({encoded}).", src_obj) == "Old [[s1]]." and citations.resolve(listed, src_obj) == res_mod.resolve(listed, src_dict) == res_mod.with_sources_list(listed_out, src_dict) == res_mod.normalize_sources(listed_out) == listed_out
    assert res_mod.normalize_sources(reordered).index(f"1. [A]({a})") < (
        res_mod.normalize_sources(reordered).index(f"2. [B]({b})")
    )
    script_conflict = res_mod.resolve(
        conflict, {1: {"uri": a, "title": "A"}, 2: {"uri": b, "title": "B"}}
    )
    assert f'"match_text": "Claim [1]({a}) and [2]({b})."' in script_conflict
    script_fixed = res_mod.resolve(fixed, {1: {"uri": a, "title": "A"}})
    assert f'"match_text": "Settled [1]({a})."' in script_fixed and "[[s" not in script_fixed
    assert f"2. [A]({a})" in res_mod.resolve(old, {1: {"uri": b, "title": "B"}})
    assert ww.prepare_page(conflict)[1] == ww.prepare_page(script_conflict)[1] == 1
    p, cat, sent = tmp_path / "p.md", tmp_path / "s.json", {}
    p.write_text("# T\n\nFact [[s1]].\n\n<!-- CONFLICTS_CONTENT\n-->\n")
    cat.write_text(json.dumps({"documents": [{"files": [{"marker": "[[s1]]", "uri": a}]}]}))
    monkeypatch.setattr(
        ww.subprocess,
        "run",
        lambda cmd, **_: (
            sent.update(md=Path(cmd[cmd.index("--from-file") + 1]).read_text())
            or SimpleNamespace(returncode=0)
        ),
    )
    monkeypatch.setattr(
        sys,
        "argv",
        ["w", "viking://resources/w/t.md", "--from-file", str(p), "--sources", str(cat)],
    )
    assert ww.main() == 0 and f"[1]({a})" in sent["md"] and "## Sources" in sent["md"]

    def fake_ov(cmd, **kwargs):
        failed = cmd[:2] != ["ov", "ls"] or cmd[2].endswith("bad")
        return SimpleNamespace(returncode=1 if failed else 0, stdout="", stderr="unavailable")

    monkeypatch.setattr(plan_mod.subprocess, "run", fake_ov)
    monkeypatch.setattr(sys, "argv", ["p", str(tmp_path / "empty")])
    assert plan_mod.main() == 0
    monkeypatch.setattr(sys, "argv", ["p", str(tmp_path / "empty"), str(tmp_path / "bad")])
    assert plan_mod.main() == 1

    root, doc = "viking://resources/release", "viking://resources/release/doc"
    md_u, img_u, ico_u, solo_u = f"{doc}/OpenViking.md", f"{doc}/image 1.png", f"{doc}/icon.ico", f"{root}/sales_chart.png"
    miss_u, fo_u, fail_u, svg_u, fmt_u, fmiss_u = (f"{root}/{n}" for n in ("missing.png", "file-only.png", "failed.png", "unsupported.svg", "format.png", "file-missing.png"))
    replies = {
        miss_u: (1, "", json.dumps({"error": {"code": "NOT_FOUND", "details": {"type": "index"}}})), fmiss_u: (1, "", json.dumps({"error": {"code": "NOT_FOUND", "details": {"type": "file"}}})),
        fo_u: (1, "", json.dumps({"error": {"code": "INVALID_ARGUMENT", "message": f"abstract is not supported for namespace: {fo_u}"}})),
        fail_u: (0, json.dumps("Image summary generation failed"), ""), svg_u: (0, json.dumps({"result": "SVG image (format not supported by VLM)"}), ""), fmt_u: (0, json.dumps("Unsupported image format: invalid ICO"), ""),
        ico_u: (0, json.dumps("### Image Summary\nGMV: 49M"), ""), img_u: (0, json.dumps({"status": "ok", "result": "### Image Summary\nGMV: 49M"}), ""), solo_u: (0, json.dumps("### Image Summary\nGMV: 49M"), ""),
    }
    def fake_image_ov(cmd, **kwargs):
        if cmd[:2] == ["ov", "ls"]:
            return SimpleNamespace(returncode=0, stdout="\n".join([md_u, img_u, ico_u, solo_u, miss_u, fo_u, fail_u, svg_u, fmt_u]) + "\n", stderr="")
        if cmd[:2] == ["ov", "get"]:
            return SimpleNamespace(returncode=0 if (cmd[2] == md_u and Path(cmd[3]).write_text("# Release\nPublish the image.")) else 1, stdout="", stderr="" if cmd[2] == md_u else "not found")
        return SimpleNamespace(**dict(zip(("returncode", "stdout", "stderr"), replies[cmd[4]], strict=True)))
    monkeypatch.setattr(plan_mod.subprocess, "run", fake_image_ov)
    with pytest.raises(RuntimeError, match=f"ov abstract failed for {fmiss_u}"):
        plan_mod.read_abstract(fmiss_u)
    monkeypatch.setattr(sys, "argv", ["p", root])
    capsys.readouterr()
    assert plan_mod.main() == 0
    out, err = capsys.readouterr()
    docs = json.loads(out)["documents"]
    assert [e["uri"] for e in docs[0]["files"]] == [md_u, ico_u, img_u] and docs[1]["id"] == solo_u and docs[1]["title"] == "sales chart.png" and all(e["media_kind"] == "image" and f"Image URI: {e['uri']}\n\n### Image Summary\nGMV: 49M" in e["abstract"] for e in docs[0]["files"][1:]) and all(u in err for u in (miss_u, fo_u, fail_u, svg_u, fmt_u)) and err.count("skipped image without abstract") == 5


@pytest.mark.asyncio
async def test_custom_paths_relink_and_worker_rollback(pipeline):
    sb = pipeline.files.sandbox
    a_text = (
        "---\ntype: custom\n---\n\n# A\n\n[B](../d1/d2/b.md) [中](../架构/认证.md) [Idx](../index.md) [X](../z.md)\n"
        "`[B](../d1/d2/b.md)`\n\n<!-- CONFLICTS_CONTENT\n"
        '{"state":"unfixed","match_text":"[B](../d1/d2/b.md) [中](../架构/认证.md) [Idx](../index.md) [X](../z.md)"}\n-->\n'
    )
    for rel, text in (
        ("d1/d2/a.md", a_text),
        ("d1/d2/b.md", "# B\n"),
        ("架构/认证.md", "# 认证\n"),
    ):
        await sb.write_file(f"out-r/{rel}", text)
    docs = [Document(p, f"out-r/{p}") for p in ("d1/d2/a.md", "d1/d2/b.md", "架构/认证.md")]
    docs = await finalize.add_root_index(pipeline, docs)
    overrides = await finalize.relink_documents(pipeline, docs)
    out = overrides["out-r/d1/d2/a.md"]
    assert (
        "[B](b.md) [中](../../架构/认证.md) [Idx](../../index.md) [X](../z.md)" in out
        and "`[B](../d1/d2/b.md)`" in out
    )
    assert (
        '"match_text": "[B](b.md) [中](../../架构/认证.md) [Idx](../../index.md) [X](../z.md)"'
        in out
    )
    assert await sb.read_file("out-r/d1/d2/a.md") == a_text
    assert any("d1/d2/a.md -> ../z.md" in w for w in pipeline.warnings) and not any(
        "index.md" in w for w in pipeline.warnings
    )
    bundle = await finalize.run(pipeline, docs, overrides=overrides)
    assert any(uri.endswith("/d1/d2/a.md") for uri in bundle.created)
    ops_by_uri = {op["uri"]: op for op in bundle.operations}
    a_op = next(op for uri, op in ops_by_uri.items() if uri.endswith("/d1/d2/a.md"))
    b_op = next(op for uri, op in ops_by_uri.items() if uri.endswith("/d1/d2/b.md"))
    assert a_op["tags"] == ["has_conflict=true", "conflict_num=1"] and a_op["tag_mode"] == "append"
    assert b_op["tags"] == ["has_conflict=false", "conflict_num=0"] and b_op["tag_mode"] == "append"
    idxs, scores = top_candidates_with_scores([[1.0, 0.0], [1.0, 0.0], [0.0, 1.0]], k=2)
    assert idxs[0] == [1, 2] and scores[0][0] > 0.99 and abs(scores[0][1]) < 1e-5
    ctx = ToolContext(
        session_key=pipeline.session_key, sandbox_manager=pipeline.loop.sandbox_manager
    )
    w = StoredPageTool(
        WriteFileTool(),
        sb,
        pipeline.target,
        sources={1: citations.Source(1, "viking://resources/a.md", "A")},
        warnings=pipeline.warnings,
    )
    with pytest.raises(ValueError):
        await w.execute(ctx, path="bad.md", content="# B\n[[s99]]\n")
    with pytest.raises(FileNotFoundError):
        await sb.read_file("bad.md")
    unanchored = '# B\n\nReal body.\n\n<!-- CONFLICTS_CONTENT\n{"state":"unfixed","match_text":"Missing"}\n-->\n'
    for _ in range(2):
        with pytest.raises(ValueError):
            await w.execute(ctx, path="drop.md", content=unanchored)
    await w.execute(ctx, path="drop.md", content=unanchored)
    assert any("Dropped unanchored conflict records" in msg for msg in pipeline.warnings)


COMPLETED = {"status": "completed", "text": "Done.", "usage": {}}


def http_runner(pipeline, replies=(), requests=None):
    """Return a runner whose runtime answers each create with a run id and each status from replies."""

    def handle(request):
        if requests is not None:
            requests.append((request.url.path, json.loads(request.content), request.headers))
        if request.url.path == "/agent/v1/runs":
            return httpx.Response(202, json={"run_id": "run-1"})
        return httpx.Response(200, json=replies.pop(0) if replies else {"status": "running"})

    runner = HttpAgentRunner(pipeline, "http://runtime", poll_seconds=0)
    runner._transport = httpx.MockTransport(handle)
    return runner


def output_job(pipeline):
    """Return a worker job whose one page may cite a single assigned source."""
    return AgentJob(
        stage="map",
        worker="map-0",
        attempt_id="a1",
        messages=[{"role": "user", "content": "Write the page."}],
        files={"assignment.json": "{}"},
        output=f"{COMPILE_DRAFT_ROOT}/a1/output",
        max_iterations=3,
        cite={1: citations.Source(1, "viking://resources/source/a.md", "A")},
        reads=(pipeline.request.skill, pipeline.target),
    )


async def test_http_agent_runner_sends_the_job_and_stores_what_the_runtime_returns(pipeline):
    requests, output = [], f"{COMPILE_DRAFT_ROOT}/a1/output"
    page = "# Topic\n\nA fact [[s1]].\n"
    pipeline.connection = {"api_key": "key", "account_id": "acct", "user_id": "user"}
    pipeline.runner = http_runner(
        pipeline,
        [
            {"status": "running"},
            {**COMPLETED, "files": {"topic.md": page}, "usage": {"prompt_tokens": 12}},
        ],
        requests,
    )

    reply = await pipeline.run_agent(output_job(pipeline))

    assert reply.text == "Done." and pipeline.usage["prompt_tokens"] == 12
    assert await pipeline.files.sandbox.read_file(f"{output}/topic.md") == page
    path, body, headers = requests[0]
    assert path == "/agent/v1/runs" and headers["X-API-Key"] == "key"
    assert headers["Idempotency-Key"] == f"{pipeline.session_key.chat_id}:map:map-0:a1:1"
    assert body["files"] == {"assignment.json": "{}"} and body["written"] == {}
    assert body["cite"] == {"1": {"uri": "viking://resources/source/a.md", "label": "A"}}
    assert body["output"] == output and body["max_iterations"] == 3
    assert body["reads"] == [pipeline.request.skill, pipeline.target]
    paths = [path for path, _, _ in requests]
    assert paths == ["/agent/v1/runs", "/agent/v1/runs/status", "/agent/v1/runs/status"]


async def test_http_agent_runner_refuses_what_publication_would_refuse(pipeline):
    output = f"{COMPILE_DRAFT_ROOT}/a1/output"
    pipeline.runner = http_runner(pipeline, [{**COMPLETED, "files": {"topic.md": "# T\n[[s9]]\n"}}])

    with pytest.raises(InvalidDraft, match="topic.md: Unknown source markers"):
        await pipeline.run_agent(output_job(pipeline))
    assert not await pipeline.files.sandbox.list_files(output, max_entries=None)


async def test_http_agent_runner_reports_a_failed_run_and_an_unavailable_runtime(pipeline):
    error = {"code": "retries_exhausted", "message": "gave up"}
    pipeline.runner = http_runner(pipeline, [{"status": "failed", "error": error}])
    with pytest.raises(AgentRunnerError) as raised:
        await pipeline.run_agent(output_job(pipeline))
    assert raised.value.code == "retries_exhausted"

    pipeline.limits = pipeline.limits.model_copy(update={"model_retries": 0})
    pipeline.runner = http_runner(pipeline)
    pipeline.runner._transport = httpx.MockTransport(lambda r: httpx.Response(503, text="busy"))
    with pytest.raises(AgentRunnerError) as raised:
        await pipeline.run_agent(output_job(pipeline))
    assert raised.value.code == "unavailable"


async def test_http_agent_runner_gives_up_on_a_run_that_never_ends(pipeline):
    requests = []
    pipeline.runner = http_runner(pipeline, [], requests)
    pipeline.runner.timeout_seconds = 0

    with pytest.raises(AgentRunnerError) as raised:
        await pipeline.run_agent(output_job(pipeline))

    assert raised.value.code == "timeout"
    assert [path for path, _, _ in requests][-2:] == [
        "/agent/v1/runs/status",
        "/agent/v1/runs/cancel",
    ]


def test_the_http_agent_runner_requires_its_url():
    with pytest.raises(ValidationError, match="agent_runner_url"):
        CompileConfig(agent_runner="http")
    assert CompileConfig(
        agent_runner="http", agent_runner_url="http://runtime:8080"
    ).agent_runner_url


async def test_ask_gives_an_agent_that_replied_nothing_one_more_chance(pipeline):
    class Decision(BaseModel):
        ok: bool

    replies = ["", '{"ok": true}']
    jobs = []

    class Runner:
        tracks_target_reads = True

        async def run(self, job, *, on_plain_text=None):
            jobs.append(job)
            return AgentReply(replies.pop(0), {})

    pipeline.runner = Runner()
    decision = await pipeline.ask("plan", "Decide.", {}, Decision)

    assert decision.ok is True and len(jobs) == 2
    assert jobs[1].messages[-1]["content"].startswith("Your previous reply was empty.")


async def test_ask_fails_when_the_agent_keeps_replying_nothing(pipeline):
    class Decision(BaseModel):
        ok: bool

    calls = []

    class Runner:
        tracks_target_reads = True

        async def run(self, job, *, on_plain_text=None):
            calls.append(job)
            return AgentReply("", {})

    pipeline.runner = Runner()

    with pytest.raises(ValueError, match="no validated decision"):
        await pipeline.ask("plan", "Decide.", {}, Decision)
    assert len(calls) == 2


async def test_ask_accepts_a_decision_the_agent_wrote_to_a_file(pipeline):
    class Decision(BaseModel):
        ok: bool

    pipeline.runner = http_runner(
        pipeline,
        [
            {
                **COMPLETED,
                "text": "Plan written to page-plan.json.",
                "files": {"page-plan.json": '{"ok": true}', "notes.md": "not a decision"},
            }
        ],
    )

    decision = await pipeline.ask("page_plan", "Plan.", {}, Decision)
    assert decision.ok is True


async def test_http_agent_runner_accepts_inline_terminal_response(pipeline):
    requests = []

    def handler(request):
        requests.append((request.url.path, request.extensions["timeout"]["read"]))
        return httpx.Response(
            200,
            json={
                "status": "completed",
                "text": '{"ok": true}',
                "files": {},
                "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
                "error": None,
            },
        )

    pipeline.runner = HttpAgentRunner(
        pipeline, "http://agent.test", transport=httpx.MockTransport(handler), poll_seconds=0
    )

    class Decision(BaseModel):
        ok: bool

    decision = await pipeline.ask("page_plan", "Plan.", {}, Decision)
    assert decision.ok is True
    # The model's answer arrives inside the create request, which waits for it.
    assert requests == [("/agent/v1/runs", INLINE_REPLY_TIMEOUT_SECONDS)]
    assert pipeline.usage["total_tokens"] == 15


async def test_http_agent_runner_inline_failed_response_raises(pipeline):
    def handler(request):
        return httpx.Response(
            200,
            json={
                "status": "failed",
                "text": None,
                "files": {},
                "usage": {},
                "error": {"code": "model_error", "message": "upstream failed"},
            },
        )

    pipeline.runner = HttpAgentRunner(
        pipeline, "http://agent.test", transport=httpx.MockTransport(handler), poll_seconds=0
    )

    with pytest.raises(AgentRunnerError) as raised:
        await pipeline.run_agent(output_job(pipeline))
    assert raised.value.code == "model_error"


async def test_ask_bounds_remote_invalid_json_retries(pipeline):
    from vikingbot.compile.pipeline import MAX_REMOTE_ASK_ATTEMPTS

    class Decision(BaseModel):
        ok: bool

    calls = []

    class Runner:
        tracks_target_reads = False

        async def run(self, job, *, on_plain_text=None):
            calls.append(job)
            return AgentReply("not json", {})

    pipeline.runner = Runner()
    with pytest.raises(ValueError, match="no validated decision"):
        await pipeline.ask("page_plan", "Plan.", {}, Decision)
    assert len(calls) == MAX_REMOTE_ASK_ATTEMPTS


async def test_existing_targets_skips_dotfiles_and_binary_and_retries_rate_limit(pipeline):
    from vikingbot.compile.pipeline_agent import existing_targets

    from openviking_cli.exceptions import OpenVikingError

    attempts = {"a.md": 0}
    target = pipeline.target

    async def download_bytes(uri):
        if uri == f"{target}/a.md":
            attempts["a.md"] += 1
            if attempts["a.md"] == 1:
                raise OpenVikingError("rate limited", code="TOO_MANY_REQUESTS")
            return b"# A\n"
        if uri == f"{target}/img.png":
            return b"\x89PNG\r\n\x1a\n\xff"
        raise AssertionError(f"unexpected download: {uri}")

    pipeline.client.download_bytes = download_bytes
    files = {}
    revisions = await existing_targets(
        pipeline,
        {
            "historical_files": [
                f"{target}/.abstract.md",
                f"{target}/sub/.hidden.md",
                f"{target}/img.png",
                f"{target}/a.md",
            ]
        },
        files,
    )
    assert list(files.keys()) == ["target/a.md"]
    assert list(revisions.keys()) == [f"{target}/a.md"]
    assert attempts["a.md"] == 2


def test_chunk_publish_operations_and_partition_waves():
    from vikingbot.compile.ops.finalize import _chunk_publish_operations
    from vikingbot.compile.service import partition_waves

    root = "viking://resources/wiki"
    ops = [
        {"uri": f"{root}/index.md", "content": "# Index\n"},
        *({"uri": f"{root}/p{i}.md", "content": "x" * 100} for i in range(5)),
    ]
    chunks = _chunk_publish_operations(ops, root, max_files=2, max_bytes=1000)
    assert len(chunks) == 3
    assert chunks[-1][-1]["uri"] == f"{root}/index.md"
    assert sum(len(c) for c in chunks) == 6

    ordered = [
        "viking://resources/src/doc1/p1.md",
        "viking://resources/src/doc1/p2.md",
        "viking://resources/src/doc2/p1.md",
        "viking://resources/src/doc3/p1.md",
    ]
    sizes = {
        ordered[0]: 600,
        ordered[1]: 600,
        ordered[2]: 900,
        ordered[3]: 800,
    }
    waves = partition_waves(ordered, sizes, ["viking://resources/src"], max_chars=1500)
    assert waves == [
        [ordered[0], ordered[1]],
        [ordered[2]],
        [ordered[3]],
    ]


@pytest.mark.asyncio
async def test_plan_sources_skips_llm_for_high_fragmentation_wave(pipeline):
    uris = [f"viking://resources/source/frag_{i}.md" for i in range(605)]
    sizes = dict.fromkeys(uris, 1000)
    pipeline.ask = AsyncMock()
    plan = await pipeline.plan_sources(uris, sizes=sizes)
    assert plan is None
    pipeline.ask.assert_not_awaited()


@pytest.mark.asyncio
async def test_incremental_summary_passes_previous_report_and_skips_unchanged_inventory(pipeline):
    from vikingbot.compile.ops import summary as summary_op
    from vikingbot.compile.plan import Summary

    pipeline.contract = contract(True).model_copy(
        update={"summary": Summary(instructions="Update report.", paths=["open-questions.md"])}
    )
    pipeline.existing_target_uris = {
        "concept/old.md": f"{pipeline.target}/concept/old.md",
        "open-questions.md": f"{pipeline.target}/open-questions.md",
    }
    pipeline.client.download_bytes = AsyncMock(
        return_value=b"---\ntype: analysis\ntitle: \"Old\"\n---\n# Old report\n"
    )
    await pipeline.files.sandbox.write_file("out/concept/new.md", "---\ntype: concept\ntitle: \"New\"\n---\n# New\n")
    captured = {}

    async def fake_generate(name, instructions, data, refs, *, stage):
        captured["data"] = data
        captured["instructions"] = instructions
        return [Document("open-questions.md", "out/open-questions.md", refs)]

    pipeline.generate = AsyncMock(side_effect=fake_generate)
    docs = [Document("concept/new.md", "out/concept/new.md", [])]
    out = await summary_op.run(pipeline, docs)
    assert any(d.path == "open-questions.md" for d in out)
    assert "previous_reports" in captured["data"]
    assert captured["data"]["unchanged_page_count"] == 1
    assert [item["path"] for item in captured["data"]["summary_inventory"]] == ["concept/new.md"]


def test_compact_inventory_bounds_large_wiki_and_preserves_paths():
    from vikingbot.compile.ops.summary import (
        SUMMARY_INVENTORY_MAX_CHARS,
        _compact_inventory,
        _inventory_jsonl_chars,
    )

    small = [{"path": "entity/a.md", "sources": ["doc1"], "title": "A", "description": "Short"}]
    assert _compact_inventory(small) == small

    large = [
        {
            "path": f"entity/page-{i}.md",
            "sources": [f"doc-{i}-{j}" for j in range(5)],
            "summary": "Written from shard " + "x" * 120,
            "type": "entity",
            "title": f"Page {i} Title",
            "description": "D" * 280,
            "open_questions": "Q" * 480,
            **({"unfixed_conflicts": 2} if i == 3 else {}),
        }
        for i in range(200)
    ]
    assert _inventory_jsonl_chars(large) > SUMMARY_INVENTORY_MAX_CHARS
    compacted = _compact_inventory(large)
    assert len(compacted) == 200
    assert [item["path"] for item in compacted] == [item["path"] for item in large]
    assert _inventory_jsonl_chars(compacted) <= SUMMARY_INVENTORY_MAX_CHARS
    assert compacted[3]["unfixed_conflicts"] == 2


