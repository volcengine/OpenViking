"""The root index of a complex compile: written once by the pipeline, not by every worker."""

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from vikingbot.bus.queue import MessageBus
from vikingbot.compile import pipeline as compile_pipeline
from vikingbot.compile import simple
from vikingbot.compile.hashing import content_hash
from vikingbot.compile.models import CompileLimits, SanitizedCompileRequest
from vikingbot.compile.ops import reduce as reduce_op
from vikingbot.compile.pipeline import Pipeline
from vikingbot.compile.plan import (
    PLANNING_RULES,
    Contract,
    PlanProposal,
    Routing,
    Transform,
)
from vikingbot.compile.renderer import render_root_index, validate_declared_okf_markdown
from vikingbot.compile.results import Document
from vikingbot.compile.sources import split_source
from vikingbot.config.schema import Config, SessionKey
from vikingbot.openviking_mount.ov_server import VikingClient
from vikingbot.providers.base import LLMProvider, LLMResponse
from vikingbot.sandbox.backends.direct import DirectBackend
from vikingbot.session.manager import SessionManager

from openviking_cli.exceptions import NotFoundError

MAP_ONLY = "drafts = p.map(sources, task=contract.extract)\np.finalize(drafts, into=target)"
MERGE_ALL = (
    "drafts = p.map(sources, task=contract.extract)\n"
    "groups = p.shuffle(drafts, by=contract.routing)\n"
    "files = p.reduce(groups, task=contract.reduce)\np.finalize(files, into=target)"
)
SKILL_MD = "---\nname: wiki\ndescription: Compile fixture Skill\n---\nWrite Markdown.\n"
TARGET = "viking://resources/wiki"


def page(title, description="About the page.", page_type="concept"):
    """A worker's page as OKF Markdown."""
    return f"---\ntype: {page_type}\ntitle: {title}\ndescription: {description}\n---\n\n# {title}\n"


class Provider(LLMProvider):
    def get_default_model(self):
        return "test-model"

    async def chat(self, **kwargs):
        raise AssertionError("A test response must be configured")


@pytest.fixture
async def pipeline(tmp_path, monkeypatch):
    config = Config()
    key = SessionKey(type="cli", channel_id="test", chat_id="root-index")
    sandbox = DirectBackend(config.sandbox, key, tmp_path)
    await sandbox.start()
    client = SimpleNamespace(
        stat=AsyncMock(side_effect=NotFoundError("file")),
        list_resources=AsyncMock(return_value=[]),
        read_raw=AsyncMock(return_value="source fact"),
        download_bytes=AsyncMock(side_effect=NotFoundError("file")),
        batch_write=AsyncMock(return_value={"created": []}),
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
        provider=Provider(),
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
            to=TARGET,
            skill="viking://agent/skills/wiki",
            instruction="Compile facts.",
        ),
        skill=SKILL_MD,
        usage={},
    )
    pipeline.contract = Contract(extract=Transform(instructions="Write source facts as Markdown."))
    pipeline.timestamp = "2026-11-14T00:00:00Z"
    # A worker started by a test reads the Skill from the task's prepared copy.
    pipeline.skill_dir = ".remote-skill/test/wiki"
    yield pipeline
    await sandbox.stop()


async def run_map_only(pipeline, monkeypatch, files_by_worker, root_index=False):
    """Run one map worker per source with fixed files; return the bundle and each worker's prompt."""
    pipeline.contract = pipeline.contract.model_copy(update={"root_index": root_index})
    proposal = PlanProposal(contract=pipeline.contract, plan=MAP_ONLY)
    pipeline.loop.provider.chat = AsyncMock(return_value=LLMResponse(proposal.model_dump_json()))
    prompts = {}

    async def write_drafts(runtime, system, data, *, stage, worker, attempt_id):
        prompts[worker] = system
        root = f"__compile_staging__/drafts/{attempt_id}/output"
        for path, content in files_by_worker[worker].items():
            await runtime.files.sandbox.write_file(f"{root}/{path}", content)
        return root, "Draft findings.", {}

    monkeypatch.setattr(compile_pipeline, "write_drafts", write_drafts)

    async def sources():
        for index in range(len(files_by_worker)):
            yield split_source(f"viking://resources/source/{index}.md", f"Fact {index}", 1000)

    bundle = await pipeline.run(sources())
    return bundle, prompts


def published(bundle):
    """The content of every page the bundle would write, by output path."""
    return {
        operation["uri"].removeprefix(TARGET + "/"): operation["content"]
        for operation in bundle.operations
    }


async def test_no_worker_writes_the_root_index_when_the_plan_reserves_it(pipeline, monkeypatch):
    files = {
        "drafts-0": {"index.md": "# Index of A\n", "a.md": page("A", "About A.", "entity")},
        "drafts-1": {"index.md": "# Index of B\n", "b.md": page("B", "About B.")},
        "drafts-2": {"c.md": page("C", "About C.")},
    }
    bundle, prompts = await run_map_only(pipeline, monkeypatch, files, root_index=True)

    # Every worker is told from the start; the two that wrote one anyway are not published.
    assert all(
        "The root index.md is written by the pipeline" in prompt for prompt in prompts.values()
    )
    pages = published(bundle)
    assert list(pages) == ["a.md", "b.md", "c.md", "index.md"]
    assert "type: index" in pages["index.md"]
    for entry in ("- [A](<a.md>) — About A.", "- [B](<b.md>) — About B.", "- [C](<c.md>)"):
        assert entry in pages["index.md"]
    assert "# Index of" not in pages["index.md"]


async def test_two_workers_that_wrote_a_root_index_hand_it_to_the_pipeline(pipeline, monkeypatch):
    # A plan made before the contract could reserve the root index.
    files = {
        "drafts-0": {"index.md": "# Index of A\n", "a.md": page("A", "About A.", "entity")},
        "drafts-1": {"index.md": "# Index of B\n", "b.md": page("B", "About B.")},
        # Written although this worker was told not to.
        "drafts-2": {"index.md": "# Index of C\n", "c.md": page("C", "About C.")},
    }
    bundle, prompts = await run_map_only(pipeline, monkeypatch, files)

    assert pipeline.root_index_writers == 3 and pipeline.writes_root_index
    assert "do not write it" not in prompts["drafts-1"]
    assert "The root index.md is written by the pipeline" in prompts["drafts-2"]
    pages = published(bundle)
    assert list(pages) == ["a.md", "b.md", "c.md", "index.md"]
    assert "type: index" in pages["index.md"]
    assert "- [A](<a.md>) — About A." in pages["index.md"]
    assert "- [B](<b.md>) — About B." in pages["index.md"]
    assert "- [C](<c.md>) — About C." in pages["index.md"]
    assert "# Index of" not in pages["index.md"]
    assert [page.path for page in pipeline.artifacts][-1] == "index.md"


async def test_a_root_index_written_by_one_worker_is_published_as_written(pipeline, monkeypatch):
    files = {
        "drafts-0": {"index.md": "# Index\n", "a.md": page("A")},
        "drafts-1": {"b.md": page("B")},
    }
    bundle, prompts = await run_map_only(pipeline, monkeypatch, files)

    assert pipeline.root_index_writers == 1 and not pipeline.writes_root_index
    assert all("do not write it" not in prompt for prompt in prompts.values())
    pages = published(bundle)
    # The worker's index stays where the worker wrote it, ahead of the later page.
    assert list(pages) == ["a.md", "index.md", "b.md"] and pages["index.md"] == "# Index\n"


async def test_a_reduce_stage_hands_its_root_index_to_the_pipeline(pipeline, monkeypatch):
    """Reduce consumes groups, not documents: the index handling must not reach them."""
    pipeline.contract = Contract(
        extract=Transform(instructions="Write source facts as Markdown."),
        routing=Routing(mode="all"),
        reduce=Transform(instructions="Merge Markdown."),
        root_index=True,
    )
    proposal = PlanProposal(contract=pipeline.contract, plan=MERGE_ALL)
    pipeline.loop.provider.chat = AsyncMock(return_value=LLMResponse(proposal.model_dump_json()))
    files = {
        "drafts-0": {"index.md": "# A's index\n", "a.md": page("A", "About A.", "entity")},
        "drafts-1": {"index.md": "# B's index\n", "b.md": page("B", "About B.")},
        "files-all": {"index.md": "# Group index\n", "merged.md": page("Merged", "Both.")},
    }

    async def write_drafts(runtime, system, data, *, stage, worker, attempt_id):
        root = f"__compile_staging__/drafts/{attempt_id}/output"
        for path, content in files[worker].items():
            await runtime.files.sandbox.write_file(f"{root}/{path}", content)
        return root, "Draft findings.", {}

    monkeypatch.setattr(compile_pipeline, "write_drafts", write_drafts)

    async def batch():
        for index in range(2):
            yield split_source(f"viking://resources/source/{index}.md", f"Fact {index}", 1000)

    bundle = await pipeline.run(batch())

    pages = published(bundle)
    assert list(pages) == ["merged.md", "index.md"]
    assert "- [Merged](<merged.md>) — Both." in pages["index.md"]
    assert [page.path for page in pipeline.artifacts] == ["merged.md", "index.md"]


async def test_root_index_lists_pages_already_in_the_target_and_replaces_the_old_one(
    pipeline, monkeypatch
):
    old_index = b"---\ntype: index\ntitle: Old\n---\n\n# Old\n"
    files = {
        "drafts-0": {"index.md": "# Index of A\n", "a.md": page("A")},
        "drafts-1": {"index.md": "# Index of B\n", "b.md": page("B")},
    }
    pipeline.client.list_resources.return_value = [
        {"uri": f"{TARGET}/concept", "isDir": True},
        {"uri": f"{TARGET}/old.md", "isDir": False},
        {"uri": f"{TARGET}/index.md", "isDir": False},
        {"uri": f"{TARGET}/page.md/.overview.md", "isDir": False},
    ]

    def download(uri):
        if uri == f"{TARGET}/old.md":
            return page("Old", "About the old page.").encode()
        if uri == f"{TARGET}/index.md":
            return old_index
        raise NotFoundError("file")

    pipeline.client.download_bytes.side_effect = download
    bundle, _ = await run_map_only(pipeline, monkeypatch, files)

    pages = published(bundle)
    assert list(pages) == ["a.md", "b.md", "index.md"]
    assert "- [Old](<old.md>) — About the old page." in pages["index.md"]
    assert "- [A](<a.md>)" in pages["index.md"] and "- [B](<b.md>)" in pages["index.md"]
    operation = bundle.operations[-1]
    assert operation["mode"] == "replace"
    assert operation["expected_sha256"] == content_hash(old_index)
    assert bundle.updated == [f"{TARGET}/index.md"]


def test_root_index_lists_every_page_once_under_its_type():
    pages = {
        "method/Adding a video.md": ("method", "Adding a video [Wix]", "How to add\na video."),
        "entity/Wix.md": ("entity", "Wix", "The Wix platform."),
        "concept/About Wix.md": ("concept", "About Wix", ""),
        "notes/loose.md": ("", "Loose notes", "Notes without a type."),
        "concept/关于 Wix.md": ("concept", "关于 Wix", "Wix 的介绍。"),
    }
    text = render_root_index(pages)

    assert validate_declared_okf_markdown(f"{TARGET}/index.md", text.encode()) == "index"
    assert text.splitlines()[:4] == [
        "---",
        "type: index",
        'title: "Knowledge Wiki"',
        'description: "Index of every page of this Wiki (5 pages), grouped by page type."',
    ]
    assert text.endswith("<!-- CONFLICTS_CONTENT\n-->\n")
    body = text.split("\n\n", 2)[2]
    assert body.splitlines() == [
        "## Concept",
        "",
        "- [About Wix](<concept/About Wix.md>)",
        "- [关于 Wix](<concept/关于 Wix.md>) — Wix 的介绍。",
        "",
        "## Entity",
        "",
        "- [Wix](<entity/Wix.md>) — The Wix platform.",
        "",
        "## Method",
        "",
        "- [Adding a video \\[Wix\\]](<method/Adding a video.md>) — How to add a video.",
        "",
        "## Page",
        "",
        "- [Loose notes](<notes/loose.md>) — Notes without a type.",
        "",
        "<!-- CONFLICTS_CONTENT",
        "-->",
    ]


def test_root_index_is_named_after_the_subject_shared_by_most_pages():
    pages = {"a.md": ("entity", "Wix Blog", ""), "b.md": ("entity", "Wix Editor", "")}
    assert 'title: "Wix Wiki"' in render_root_index(pages)
    pages.update(
        {
            "c.md": ("entity", "DNS TTL", ""),
            "d.md": ("entity", "Pricing plans", ""),
            "e.md": ("entity", "Staff members", ""),
            "f.md": ("entity", "Order notes", ""),
        }
    )
    assert 'title: "Knowledge Wiki"' in render_root_index(pages)
    single = render_root_index({"a.md": ("entity", "Wix Blog", "")})
    assert "1 page" in single and "pages" not in single


async def collision_candidates(pipeline):
    """Two pages that two workers each wrote, and files a collision worker may answer with."""
    docs = [
        *[Document("a.md", f"a-{i}.md", [f"a-{i}"]) for i in range(2)],
        *[Document("b.md", f"b-{i}.md", [f"b-{i}"]) for i in range(2)],
    ]
    answers = {
        name: Document(path, name)
        for path, name in (("a.md", "own.md"), ("b.md", "foreign.md"), ("b.md", "resolved.md"))
    }
    for document in answers.values():
        await pipeline.files.sandbox.write_file(document.workspace_path, f"# {document.path}\n")
    return docs, answers


async def test_collision_job_keeps_its_own_page_without_a_foreign_file(pipeline):
    docs, answers = await collision_candidates(pipeline)
    # b.md belongs to the other job, so the first job answers again without it.
    pipeline.generate = pipeline.generate_once = AsyncMock(
        side_effect=[[answers["own.md"], answers["foreign.md"]], [answers["resolved.md"]]]
    )

    outputs = await reduce_op.resolve_files(pipeline, docs)

    assert outputs == [answers["own.md"], answers["resolved.md"]]
    assert pipeline.generate.await_count == 2


async def test_collision_job_that_writes_only_a_foreign_file_answers_again(pipeline):
    docs, answers = await collision_candidates(pipeline)
    pipeline.generate = pipeline.generate_once = AsyncMock(
        side_effect=[[answers["foreign.md"]], [answers["own.md"]], [answers["resolved.md"]]]
    )

    outputs = await reduce_op.resolve_files(pipeline, docs)

    assert outputs == [answers["own.md"], answers["resolved.md"]]
    assert pipeline.generate.await_count == 3


def test_the_plan_declares_whether_the_pipeline_writes_the_root_index():
    extract = Transform(instructions="Write source facts as Markdown.")
    assert Contract(extract=extract).root_index is False
    assert Contract(extract=extract, root_index=True).root_index is True
    # A plan recorded before the field existed still loads.
    recorded = json.dumps(
        {"contract": {"extract": {"instructions": "Write facts."}}, "plan": MAP_ONLY}
    )
    assert PlanProposal.model_validate_json(recorded).contract.root_index is False
    assert "contract.root_index" in PLANNING_RULES
