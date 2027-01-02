"""The root index of a complex compile: built once from every page, not per worker."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from vikingbot.compile.hashing import content_hash
from vikingbot.compile.models import COMPILE_STAGING_ROOT
from vikingbot.compile.ops import finalize
from vikingbot.compile.renderer import render_root_index, validate_declared_okf_markdown
from vikingbot.compile.results import Document

from openviking_cli.exceptions import NotFoundError

TARGET = "viking://resources/wiki"
INDEX_PATH = f"{COMPILE_STAGING_ROOT}/index.md"


def page(title, description="About the page.", page_type="concept"):
    return f"---\ntype: {page_type}\ntitle: {title}\ndescription: {description}\n---\n\n# {title}\n"


@pytest.fixture
def runtime():
    drafts = {}
    sandbox = SimpleNamespace(
        read_file_bytes=AsyncMock(side_effect=lambda path: drafts[path].encode()),
        write_file=AsyncMock(side_effect=lambda path, text: drafts.__setitem__(path, text)),
    )
    client = SimpleNamespace(
        tree=AsyncMock(return_value=[]),
        download_bytes=AsyncMock(side_effect=NotFoundError("file")),
    )
    return SimpleNamespace(
        target=TARGET,
        client=client,
        files=SimpleNamespace(sandbox=sandbox),
        limits=SimpleNamespace(io_concurrency=1),
        drafts=drafts,
    )


async def test_the_index_lists_the_compiled_pages_and_the_one_already_in_the_target(runtime):
    old_index = b"---\ntype: index\ntitle: Old\n---\n\n# Old\n"
    runtime.drafts["a.md"] = page("A", "About A.", "entity")
    runtime.client.tree.return_value = [
        {"uri": f"{TARGET}/old.md", "isDir": False},
        {"uri": f"{TARGET}/index.md", "isDir": False},
    ]

    def download(uri):
        if uri == f"{TARGET}/index.md":
            return old_index
        if uri == f"{TARGET}/old.md":
            return page("Old", "About the old page.").encode()
        raise NotFoundError("file")

    runtime.client.download_bytes.side_effect = download

    documents = await finalize.add_root_index(runtime, [Document("a.md", "a.md")])

    # The untouched page stays listed, and the write is conditioned on the index just read.
    assert "- [A](<a.md>) — About A." in runtime.drafts[INDEX_PATH]
    assert "- [Old](<old.md>) — About the old page." in runtime.drafts[INDEX_PATH]
    assert documents[-1].target_sha256 == content_hash(old_index)

    # When pages live in subdirectories, the root index automatically groups by directory.
    runtime.drafts["engineering/a.md"] = page("A", "About A.", "entity")
    await finalize.add_root_index(runtime, [Document("engineering/a.md", "engineering/a.md")])
    assert "## engineering" in runtime.drafts[INDEX_PATH]
    assert "## Entity" not in runtime.drafts[INDEX_PATH]


def test_the_index_groups_pages_by_type_and_names_its_subject():
    pages = {
        "entity/Wix.md": ("entity", "Wix", "The Wix platform."),
        "method/Add a video.md": ("method", "Add a video [Wix]", "How to add\na video."),
    }

    text = render_root_index(pages)

    assert validate_declared_okf_markdown(f"{TARGET}/index.md", text.encode()) == "index"
    assert "## Entity" in text and "## Method" in text
    assert "- [Add a video \\[Wix\\]](<method/Add a video.md>) — How to add a video." in text


async def test_shuffle_candidates_retries_quota_exceeded(monkeypatch):
    from types import SimpleNamespace

    from vikingbot.compile import rate_limit
    from vikingbot.compile.ops.shuffle import Shuffle

    from openviking_cli.exceptions import OpenVikingError

    async def no_sleep(_seconds):
        return None

    monkeypatch.setattr(rate_limit.asyncio, "sleep", no_sleep)
    calls = {"find": 0, "stat": 0, "read_raw": 0}

    class FakeClient:
        async def find(self, text, target_uri, limit):
            calls["find"] += 1
            if calls["find"] == 1:
                raise OpenVikingError("quota", code="QuotaExceeded")
            return {"resources": [{"uri": f"{target_uri}/entity/a.md"}]}

        async def stat(self, uri):
            calls["stat"] += 1
            if calls["stat"] == 1:
                raise OpenVikingError("quota", code="QuotaExceeded")
            return {"isDir": False}

        async def read_raw(self, uri, limit):
            calls["read_raw"] += 1
            if calls["read_raw"] == 1:
                raise OpenVikingError("quota", code="QuotaExceeded")
            return "# Entity A"

    runtime = SimpleNamespace(
        client=FakeClient(),
        target="viking://resources/wiki",
        skill_target=False,
        warnings=[],
    )
    hits = await Shuffle(runtime).candidates("Entity A body")
    assert hits == [{"uri": "viking://resources/wiki/entity/a.md", "description": "# Entity A"}]
    assert calls == {"find": 2, "stat": 2, "read_raw": 2}


def test_has_committed_waves_requires_multi_wave_with_published_wave():
    from types import SimpleNamespace

    from openviking.service.compile.targets import CompileLifecycle
    from openviking.service.external_task.service import ExternalTaskSnapshot

    task_empty = SimpleNamespace(meta={})
    snap_multi_done = ExternalTaskSnapshot(
        status="failed",
        meta={"pipeline": {"waves": {"current": 2, "total": 21, "completed": 1}}},
    )
    snap_multi_zero = ExternalTaskSnapshot(
        status="failed",
        meta={"pipeline": {"waves": {"current": 1, "total": 21, "completed": 0}}},
    )
    snap_single = ExternalTaskSnapshot(
        status="failed",
        meta={"pipeline": {"waves": {"current": 1, "total": 1, "completed": 1}}},
    )
    task_with_done = SimpleNamespace(
        meta={"pipeline": {"waves": {"current": 3, "total": 5, "completed": 2}}}
    )
    assert CompileLifecycle._has_committed_waves(task_empty, snap_multi_done) is True
    assert CompileLifecycle._has_committed_waves(task_empty, snap_multi_zero) is False
    assert CompileLifecycle._has_committed_waves(task_empty, snap_single) is False
    assert (
        CompileLifecycle._has_committed_waves(task_with_done, ExternalTaskSnapshot(status="failed"))
        is True
    )


def test_summary_subpage_prefix_matching():
    from vikingbot.compile.ops.summary import _is_summary_subpage, _subpage_prefixes

    prefixes = _subpage_prefixes(["open-questions.md"])
    assert prefixes == ("open-questions/",)
    assert _is_summary_subpage("open-questions/drug-discovery.md", prefixes) is True
    assert _is_summary_subpage("open-questions/nested/topic.md", prefixes) is True
    assert _is_summary_subpage("open-questions.md", prefixes) is False
    assert _is_summary_subpage("analysis/open-questions.md", prefixes) is False
    assert _is_summary_subpage("open-questions/notes.txt", prefixes) is False


def test_wave_checkpoint_signature_binds_instruction_skill_and_inputs():
    from vikingbot.compile.service import wave_checkpoint_signature, wave_inputs_hash

    s1 = wave_checkpoint_signature(
        ["viking://resources/b", "viking://resources/a"],
        "viking://resources/out",
        "viking://user/default/skills/llm-wiki-papers",
        instruction="Compile papers",
        skill_digest="skill-v1",
    )
    s2 = wave_checkpoint_signature(
        ["viking://resources/a", "viking://resources/b"],
        "viking://resources/out",
        "viking://user/default/skills/llm-wiki-papers",
        instruction="  Compile papers  ",
        skill_digest="skill-v1",
    )
    s_other_skill = wave_checkpoint_signature(
        ["viking://resources/a", "viking://resources/b"],
        "viking://resources/out",
        "viking://user/default/skills/other",
        instruction="Compile papers",
        skill_digest="skill-v1",
    )
    s_other_instr = wave_checkpoint_signature(
        ["viking://resources/a", "viking://resources/b"],
        "viking://resources/out",
        "viking://user/default/skills/llm-wiki-papers",
        instruction="Focus on clinical trials",
        skill_digest="skill-v1",
    )
    s_other_skill_content = wave_checkpoint_signature(
        ["viking://resources/a", "viking://resources/b"],
        "viking://resources/out",
        "viking://user/default/skills/llm-wiki-papers",
        instruction="Compile papers",
        skill_digest="skill-v2",
    )
    assert s1 == s2
    assert s1 != s_other_skill
    assert s1 != s_other_instr
    assert s1 != s_other_skill_content

    files = ["viking://resources/src/p1/a.md", "viking://resources/src/p1/b.md"]
    h1 = wave_inputs_hash(
        files,
        {
            files[0]: {"size": 100, "modTime": "2026-12-30T01:00:00Z"},
            files[1]: {"size": 200, "modTime": "2026-12-30T01:00:00Z"},
        },
    )
    h_same = wave_inputs_hash(
        files,
        {
            files[0]: {"modTime": "2026-12-30T01:00:00Z", "size": 100},
            files[1]: {"size": 200, "modTime": "2026-12-30T01:00:00Z"},
        },
    )
    h_mtime_changed = wave_inputs_hash(
        files,
        {
            files[0]: {"size": 100, "modTime": "2026-12-30T02:00:00Z"},
            files[1]: {"size": 200, "modTime": "2026-12-30T01:00:00Z"},
        },
    )
    h_size_changed = wave_inputs_hash(
        files,
        {
            files[0]: {"size": 101, "modTime": "2026-12-30T01:00:00Z"},
            files[1]: {"size": 200, "modTime": "2026-12-30T01:00:00Z"},
        },
    )
    assert h1 == h_same
    assert h1 != h_mtime_changed
    assert h1 != h_size_changed


def test_multi_wave_failure_preserves_waves_through_finally_for_rollback_guard(tmp_path):
    """End-to-end: Wave 1 publishes -> Wave 2 fails/cancels -> _run_pipeline finally runs
    -> persisted task.meta['pipeline']['waves']['completed'] == 1 -> _has_committed_waves is True.
    """
    import asyncio
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, MagicMock, patch

    import pytest
    from vikingbot.compile.models import CompileLimits, CompileTask, SanitizedCompileRequest
    from vikingbot.compile.service import BotCompileService
    from vikingbot.compile.store import CompileTaskStore

    from openviking.service.compile.targets import CompileLifecycle, ExternalTaskSnapshot

    async def _exercise(wave2_exc: BaseException):
        store = CompileTaskStore(tmp_path / type(wave2_exc).__name__)
        f1 = "viking://resources/src/doc1/a.md"
        f2 = "viking://resources/src/doc2/b.md"
        request = SanitizedCompileRequest(
            from_=["viking://resources/src"],
            to="viking://resources/out",
            skill="viking://user/default/skills/llm-wiki",
            instruction="Compile docs",
        )
        task = CompileTask(
            task_id="cmp_e2e_wave",
            principal_scope="default:default",
            sanitized_request=request,
            status="accepted",
            stage="queued",
            created_at="2026-12-30T00:00:00+00:00",
            updated_at="2026-12-30T00:00:00+00:00",
            meta={},
        )
        await store.create(task)

        service = object.__new__(BotCompileService)
        service.store = store
        service.limits = CompileLimits(wave_max_chars=100)

        client = MagicMock()
        client.stat = AsyncMock(
            side_effect=lambda uri: (
                {"uri": uri, "isDir": True}
                if uri == "viking://resources/src"
                else {"uri": uri, "isDir": False, "size": 80, "modTime": "2026-12-30T00:00:00Z"}
            )
        )
        client.list_resources = AsyncMock(
            return_value=[
                {"uri": f1, "isDir": False, "size": 80, "modTime": "2026-12-30T00:00:00Z"},
                {"uri": f2, "isDir": False, "size": 80, "modTime": "2026-12-30T00:00:00Z"},
            ]
        )
        client.download_bytes = AsyncMock(side_effect=Exception("not found"))
        client.read_raw = AsyncMock(return_value="x" * 80)
        client.write = AsyncMock(return_value={})
        client.rm = AsyncMock(return_value={})

        loop_mock = MagicMock()
        loop_mock.sessions = MagicMock()
        loop_mock.sessions.get_or_create = AsyncMock(return_value=SimpleNamespace(messages=[]))
        loop_mock.conversation_key = "conv"
        loop_mock.record = AsyncMock()

        sandbox_mock = MagicMock()
        sandbox_mock.remove_tree = AsyncMock()

        wave_calls = 0

        def make_pipeline():
            p = MagicMock()
            p.client = client
            p.request = request
            p.usage = {
                "prompt_tokens": 1234,
                "completion_tokens": 56,
                "cache_read_input_tokens": 78,
            }
            p.failures = []
            p.warnings = []
            p.artifacts = []
            p.skill = "# Skill v1"
            p.skill_dir = None
            p.skill_files = []
            p.loop = loop_mock
            p.session_key = "sess"
            p.files = SimpleNamespace(sandbox=sandbox_mock)
            p.fully_published = MagicMock(return_value=True)

            async def _run(shards, notices=None):
                nonlocal wave_calls
                wave_calls += 1
                if wave_calls == 1:
                    return SimpleNamespace(
                        operations=[{"uri": "viking://resources/out/doc1.md", "content": "ok"}],
                        unchanged=[],
                        link_count=0,
                        used_publication_receipt=False,
                        deleted_on_resume=set(),
                    )
                raise wave2_exc

            p.run = _run
            p.for_next_wave = make_pipeline
            return p

        pipeline = make_pipeline()
        fake_publish = AsyncMock(
            return_value={
                "created": ["viking://resources/out/doc1.md"],
                "updated": [],
                "unchanged": [],
                "conflicts": [],
            }
        )

        with patch("vikingbot.compile.service.publish", fake_publish):
            with pytest.raises(type(wave2_exc)):
                await service._run_pipeline("cmp_e2e_wave", pipeline)

        persisted = await store.get("cmp_e2e_wave")
        pl = persisted.meta.get("pipeline")
        assert isinstance(pl, dict)
        assert persisted.meta["token_usage"]["input_tokens"] == 1234
        assert pl["waves"] == {"current": 2, "total": 2, "completed": 1}

        snap = ExternalTaskSnapshot(status="failed", meta=persisted.meta)
        assert CompileLifecycle._has_committed_waves(SimpleNamespace(meta={}), snap) is True

    asyncio.run(_exercise(RuntimeError("wave 2 exploded")))
    asyncio.run(_exercise(asyncio.CancelledError()))


def test_sanitize_source_text_strips_inline_base64_and_rejects_pure_blobs():
    import pytest
    from vikingbot.compile.sources import UnsupportedSource, sanitize_source_text

    prose = "# Study\nThis paper analyzes TB diagnostics in 200 patients.\n"
    b64 = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUG" * 8
    mixed = f"{prose}\n![Figure 1](data:image/jpeg;base64,{b64})\nMore findings follow.\n"
    cleaned = sanitize_source_text(mixed, "viking://resources/a.md")
    assert "data:image/jpeg;base64," not in cleaned
    assert b64 not in cleaned
    assert "[embedded image omitted]" in cleaned
    assert "TB diagnostics" in cleaned and "More findings follow." in cleaned

    pure_blob = f"data:image/jpeg;base64,{b64}\n{b64}\n"
    with pytest.raises(UnsupportedSource):
        sanitize_source_text(pure_blob, "viking://resources/slice_2.md")

    sliced_raw_b64 = f"{b64}\n{b64}\n"
    with pytest.raises(UnsupportedSource):
        sanitize_source_text(sliced_raw_b64, "viking://resources/slice_3.md")

    # Scientific sequences and hex digests must never be falsely stripped.
    dna = "ACGTACGTACGT" * 30
    protein = (
        "MVLSPADKTNVKAAWGKVGAHAGEYGAEALERMFLSFPTTKTYFPHFDLSHGSAQVKGHGKKVADALTNAVAHVDDMPNALSALSDLHAHKLRVDPVNFKLLSHCLLVTLAAHLPAEFTPAVHASLDKFLASVSTVLTSKYR"
        * 2
    )
    hex_digest = "0123456789abcdef" * 15
    scientific = f"# Sequence\n{dna}\n{protein}\n{hex_digest}\n"
    assert sanitize_source_text(scientific, "viking://resources/seq.md") == scientific
    assert sanitize_source_text(prose, "viking://resources/clean.md") == prose


def test_summary_bounds_oversized_hub_and_sends_empty_subpages():
    import asyncio
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, MagicMock, patch

    from vikingbot.compile.ops import summary as summary_op
    from vikingbot.compile.plan import Summary
    from vikingbot.compile.results import Document

    huge = ("A" * 50_000) + ("B" * 50_000)
    bounded = summary_op._bound_previous_report(huge, summary_op.PREVIOUS_HUB_MAX_CHARS)
    assert len(bounded) < len(huge)
    assert "omitted" in bounded

    captured = {}

    async def fake_generate(worker, prompt, payload, refs, stage="summary"):
        captured["prompt"] = prompt
        captured["payload"] = payload
        return [
            Document(
                path="open-questions.md",
                workspace_path="/tmp/open-questions.md",
                source_refs=[],
            ),
            Document(
                path="open-questions/diagnostics.md",
                workspace_path="/tmp/open-questions/diagnostics.md",
                source_refs=[],
            ),
        ]

    runtime = MagicMock()
    runtime.contract = SimpleNamespace(
        summary=Summary(paths=["open-questions.md"], instructions="Write hub + subpages")
    )
    runtime.existing_target_uris = {}
    runtime.target = "viking://resources/out"
    runtime.failures = []
    runtime.evidence = {}
    runtime.request = SimpleNamespace(from_=["viking://resources/src"])
    runtime.files = SimpleNamespace(
        sandbox=SimpleNamespace(read_file_bytes=AsyncMock(return_value=b"# Topic\n"))
    )
    runtime.generate = fake_generate

    docs = [Document(path="analysis/p1.md", workspace_path="/tmp/p1.md", source_refs=[])]
    with patch.object(summary_op, "read_existing", AsyncMock(return_value=huge.encode("utf-8"))):
        out = asyncio.run(summary_op.run(runtime, docs))

    assert captured["payload"]["existing_summary_subpages"] == []
    assert "omitted" in captured["payload"]["previous_reports"]["open-questions.md"]
    assert {d.path for d in out} == {
        "analysis/p1.md",
        "open-questions.md",
        "open-questions/diagnostics.md",
    }


def test_shuffle_preattaches_exact_path_existing_targets():
    import asyncio
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, MagicMock

    from vikingbot.compile.models import CompileLimits
    from vikingbot.compile.ops.shuffle import Shuffle
    from vikingbot.compile.plan import Node, Routing
    from vikingbot.compile.results import Document

    doc = Document(
        path="entity/pgdh.md",
        workspace_path="/tmp/drafts-1/output/entity/pgdh.md",
        source_refs=["s1"],
    )
    runtime = MagicMock()
    runtime.limits = CompileLimits()
    runtime.contract = SimpleNamespace(
        routing=Routing(mode="semantic", instructions="Group same subject")
    )
    runtime.existing_target_uris = {"entity/pgdh.md": "viking://resources/out/entity/pgdh.md"}
    runtime.resume = None
    runtime.source_plan = None
    runtime.split_cluster_ids = set()
    runtime.request = SimpleNamespace(from_=["viking://resources/src"])
    runtime.evidence = {}
    runtime.warnings = []
    runtime.files = SimpleNamespace(
        sandbox=SimpleNamespace(read_file_bytes=AsyncMock(return_value=b"# PGDH\nBody.\n"))
    )

    shuffler = Shuffle(runtime)
    shuffler.candidates = AsyncMock(return_value=[])
    node = Node("groups", "shuffle", "drafts", "routing", against_target=True)
    groups = asyncio.run(shuffler.run(node, [doc]))

    assert len(groups) == 1
    assert groups[0].target_uris == ["viking://resources/out/entity/pgdh.md"]


def test_streaming_wave_packing_skips_base64_bloat_without_double_downloads(tmp_path):
    import asyncio
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, MagicMock, patch

    from vikingbot.compile.models import CompileLimits, CompileTask, SanitizedCompileRequest
    from vikingbot.compile.service import BotCompileService
    from vikingbot.compile.store import CompileTaskStore

    async def _run():
        store = CompileTaskStore(tmp_path / "stream_wave")
        f1 = "viking://resources/src/doc1/a.md"
        f2 = "viking://resources/src/doc2/b.md"
        request = SanitizedCompileRequest(
            from_=["viking://resources/src"],
            to="viking://resources/out",
            skill="viking://user/default/skills/llm-wiki",
            instruction="Compile docs",
        )
        task = CompileTask(
            task_id="cmp_stream_b64",
            principal_scope="default:default",
            sanitized_request=request,
            status="accepted",
            stage="queued",
            created_at="2026-12-30T00:00:00+00:00",
            updated_at="2026-12-30T00:00:00+00:00",
            meta={},
        )
        await store.create(task)

        service = object.__new__(BotCompileService)
        service.store = store
        service.limits = CompileLimits(wave_max_chars=500)
        service._finish_task = AsyncMock()

        b64 = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUG" * 10
        raw_content = (
            "# Paper\nThis study reports clinical findings across 200 TB patients.\n"
            f"![fig](data:image/jpeg;base64,{b64})\n"
        )
        read_counts = {f1: 0, f2: 0}

        async def fake_read_raw(uri):
            read_counts[uri] += 1
            return raw_content

        client = MagicMock()
        client.stat = AsyncMock(return_value={"uri": "viking://resources/src", "isDir": True})
        # Raw disk sizes (400 + 400 > 500) look like 2 waves, but sanitized text (~50 + 50 < 500) fits in 1 wave!
        client.list_resources = AsyncMock(
            return_value=[
                {"uri": f1, "isDir": False, "size": 400, "modTime": "2026-12-30T00:00:00Z"},
                {"uri": f2, "isDir": False, "size": 400, "modTime": "2026-12-30T00:00:00Z"},
            ]
        )
        client.read_raw = fake_read_raw
        client.download_bytes = AsyncMock(side_effect=Exception("not found"))
        client.write = AsyncMock(return_value={})
        client.rm = AsyncMock(return_value={})

        loop_mock = MagicMock()
        loop_mock.sessions = MagicMock()
        loop_mock.sessions.get_or_create = AsyncMock(return_value=SimpleNamespace(messages=[]))
        loop_mock.conversation_key = "conv"
        loop_mock.record = AsyncMock()

        wave_runs = 0

        def make_pipeline():
            p = MagicMock()
            p.client = client
            p.request = request
            p.usage = {"prompt_tokens": 10, "completion_tokens": 5, "cache_read_input_tokens": 0}
            p.failures = []
            p.warnings = []
            p.artifacts = []
            p.skill = "# Skill"
            p.skill_dir = None
            p.skill_files = []
            p.loop = loop_mock
            p.session_key = "sess"
            p.files = SimpleNamespace(sandbox=SimpleNamespace(remove_tree=AsyncMock()))
            p.plan_sources = AsyncMock()
            p.fully_published = MagicMock(return_value=True)

            async def _run_wave(shards, notices=None):
                nonlocal wave_runs
                wave_runs += 1
                async for _ in shards:
                    pass
                return SimpleNamespace(
                    operations=[{"uri": "viking://resources/out/p.md", "content": "ok"}],
                    unchanged=[],
                    link_count=0,
                    used_publication_receipt=False,
                    deleted_on_resume=set(),
                )

            p.run = _run_wave
            p.for_next_wave = make_pipeline
            return p

        fake_publish = AsyncMock(
            return_value={
                "created": ["viking://resources/out/p.md"],
                "updated": [],
                "unchanged": [],
                "conflicts": [],
            }
        )
        with patch("vikingbot.compile.service.publish", fake_publish):
            await service._run_pipeline("cmp_stream_b64", make_pipeline())

        # Both docs packed into 1 single Wave after base64 stripping, and each file read only ONCE!
        assert wave_runs == 1
        assert read_counts == {f1: 1, f2: 1}

    asyncio.run(_run())


def test_worker_prompt_prefix_caching_and_parallel_writes(tmp_path):
    """System prompt keeps static Skill prefix before stage guidance, omits dynamic timestamp,
    and allows parallel multi-file writes within a single response.
    """
    import asyncio
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, MagicMock

    from vikingbot.compile import pipeline_agent
    from vikingbot.compile.models import CompileLimits, SanitizedCompileRequest
    from vikingbot.compile.pipeline import Pipeline

    captured_jobs = []

    async def fake_run_agent(job):
        captured_jobs.append(job)
        return SimpleNamespace(text="done", target_revisions={})

    sandbox = MagicMock()
    sandbox.write_file = AsyncMock()
    sandbox.read_file = AsyncMock(return_value="# Draft\n")

    runtime = MagicMock()
    runtime.files = SimpleNamespace(sandbox=sandbox)
    runtime.runner = SimpleNamespace(file_tools=False, tracks_target_reads=True)
    runtime.request = SanitizedCompileRequest(
        from_=["viking://resources/src"],
        to="viking://resources/out",
        skill="viking://user/default/skills/llm-wiki",
        instruction="Compile docs",
    )
    runtime.timestamp = "2026-12-31T01:00:00Z"
    runtime.skill_dir = "/tmp/skill"
    runtime.turn_budget = 10
    runtime.run_agent = fake_run_agent

    asyncio.run(
        pipeline_agent.write_drafts(
            runtime,
            "Skill:\n# Static Skill\nUser instruction:\nCompile docs\nStage task:\nExtract",
            {"inputs": [], "documents": [], "draft_only": True},
            stage="map",
            worker="drafts-1",
            attempt_id="a1",
        )
    )
    assert len(captured_jobs) == 1
    sys_msg = captured_jobs[0].messages[0]["content"]
    usr_msg = captured_jobs[0].messages[1]["content"]
    assert "Write one file per response" not in sys_msg
    assert "in parallel within a single response" in sys_msg
    assert "2026-12-31T01:00:00Z" not in sys_msg
    assert "2026-12-31T01:00:00Z" in usr_msg

    # Verify Pipeline.for_next_wave preserves timestamp across waves.
    loop_mock = MagicMock()
    loop_mock.workspace = str(tmp_path)
    p1 = Pipeline(
        client=MagicMock(),
        sandbox=sandbox,
        loop=loop_mock,
        session_key=MagicMock(),
        connection=MagicMock(),
        limits=CompileLimits(),
        request=runtime.request,
        skill="# Skill",
        usage={},
    )
    p1.timestamp = "2026-12-31T01:00:00Z"
    p1.time_unix = 1798678800
    p2 = p1.for_next_wave()
    assert p2.timestamp == p1.timestamp
    assert p2.time_unix == p1.time_unix


def test_parse_inline_files_and_truncation():
    """parse_inline_files strictly parses <<<FILE relative/path.md>>> blocks and rejects truncation."""
    import pytest
    from vikingbot.compile.pipeline_agent import parse_inline_files
    from vikingbot.compile.renderer import validate_relative_file_path

    reply = (
        "Here are the files:\n"
        "<<<FILE topics/alpha.md>>>\n"
        "# Alpha\n\nBody.\n"
        "<<<END_FILE>>>\n"
        "<<<FILE ./topics/beta.md>>>\n"
        "# Beta\n"
        "<<<END_FILE>>>\n"
        "<<<FILE result.json>>>\n"
        '{"skipped": []}\n'
        "<<<END_FILE>>>\n"
    )
    files, complete = parse_inline_files(reply)
    assert complete is True
    assert set(files.keys()) == {"topics/alpha.md", "topics/beta.md", "result.json"}
    assert "# Alpha" in files["topics/alpha.md"]

    # Ambiguous space-bearing headers are rejected cleanly rather than creating bad dirs.
    assert parse_inline_files("<<<FILE PATH analysis/foo.md>>>\n# Foo\n<<<END_FILE>>>\n") == (
        {},
        False,
    )

    # validate_relative_file_path must reject quotes and angle brackets.
    with pytest.raises(ValueError):
        validate_relative_file_path('"analysis/bad.md')

    # Truncated second block must be marked incomplete so caller falls back to MA.
    truncated = (
        "<<<FILE topics/alpha.md>>>\n"
        "# Alpha\n"
        "<<<END_FILE>>>\n"
        "<<<FILE topics/beta.md>>>\n"
        "# Beta partial..."
    )
    files2, complete2 = parse_inline_files(truncated)
    assert complete2 is False
    assert "topics/alpha.md" in files2

    # Plain prose without delimiters is incomplete.
    assert parse_inline_files("I will write files now.") == ({}, False)


def test_without_reserved_reports_drops_summary_subpages():
    """without_reserved_reports drops both summary hub paths and their subpage trees outside summary."""
    from types import SimpleNamespace

    from vikingbot.compile.pipeline import Pipeline

    p = Pipeline.__new__(Pipeline)
    p.contract = SimpleNamespace(summary=SimpleNamespace(paths=("open-questions.md",)))
    docs = [
        SimpleNamespace(path="analysis/a.md"),
        SimpleNamespace(path="open-questions.md"),
        SimpleNamespace(path="open-questions/diagnostics.md"),
    ]
    kept = p.without_reserved_reports(docs, stage="reduce")
    assert [d.path for d in kept] == ["analysis/a.md"]
    # Summary stage keeps all of them.
    assert len(p.without_reserved_reports(docs, stage="summary")) == 3


def test_single_shot_delivery_success_and_ma_fallback():
    """Remote pure-text workers deliver in one inline call and fall back to MA on bad output."""
    import asyncio
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, MagicMock

    from vikingbot.compile import pipeline_agent
    from vikingbot.compile.models import SanitizedCompileRequest

    written_bytes: dict[str, bytes] = {}

    async def fake_write_bytes(path, data):
        written_bytes[path] = data

    async def fake_read_bytes(path):
        return written_bytes[path]

    async def fake_list_files(root, max_entries=None):
        prefix = root.rstrip("/") + "/"
        return [SimpleNamespace(path=p) for p in written_bytes if p.startswith(prefix)]

    async def fake_remove_tree(root):
        prefix = root.rstrip("/")
        for k in list(written_bytes):
            if k == prefix or k.startswith(prefix + "/"):
                written_bytes.pop(k, None)

    sandbox = MagicMock()
    sandbox.write_file = AsyncMock()
    sandbox.write_file_bytes = AsyncMock(side_effect=fake_write_bytes)
    sandbox.read_file = AsyncMock(return_value="# Draft\n")
    sandbox.read_file_bytes = AsyncMock(side_effect=fake_read_bytes)
    sandbox.list_files = AsyncMock(side_effect=fake_list_files)
    sandbox.remove_tree = AsyncMock(side_effect=fake_remove_tree)

    runtime = MagicMock()
    runtime.files = SimpleNamespace(sandbox=sandbox)
    runtime.runner = SimpleNamespace(file_tools=False, tracks_target_reads=True)
    runtime.skill_target = False
    runtime.target = "viking://resources/out"
    runtime.target_has_content = True
    runtime.warnings = []
    runtime.request = SanitizedCompileRequest(
        from_=["viking://resources/src"],
        to="viking://resources/out",
        skill="viking://user/default/skills/llm-wiki",
        instruction="Compile docs",
    )
    runtime.timestamp = "2026-12-31T01:00:00Z"
    runtime.turn_budget = 10

    # Case 1: Single-shot succeeds in 1 inline call (output=None, reads=()).
    jobs_ok = []

    async def fake_run_ok(job):
        jobs_ok.append(job)
        return SimpleNamespace(
            text=(
                "<<<FILE topics/foo.md>>>\n"
                "---\n"
                "type: topic\n"
                'title: "Foo"\n'
                "---\n\n"
                "# Foo\n\nContent.\n"
                "<<<END_FILE>>>\n"
            ),
            target_revisions={},
        )

    runtime.run_agent = fake_run_ok
    out_root, summary, _ = asyncio.run(
        pipeline_agent.write_drafts(
            runtime,
            "Skill:\n# Static Skill",
            {"inputs": [], "documents": [], "draft_only": True},
            stage="map",
            worker="drafts-1",
            attempt_id="att-ok",
        )
    )
    assert len(jobs_ok) == 1
    assert jobs_ok[0].output is None
    assert jobs_ok[0].reads == ()
    assert jobs_ok[0].attempt_id == "att-ok-inline"
    assert f"{out_root}/topics/foo.md" in written_bytes
    assert "Single-shot delivered 1 file(s)" in summary

    # Case 2: Single-shot returns unparseable text -> falls back to MA with draft_only reads=(skill,).
    written_bytes.clear()
    jobs_fb = []

    async def fake_run_fb(job):
        jobs_fb.append(job)
        if job.output is None:
            return SimpleNamespace(text="Sorry, let me run bash...", target_revisions={})
        return SimpleNamespace(text="MA completed", target_revisions={})

    runtime.run_agent = fake_run_fb
    _, summary_fb, _ = asyncio.run(
        pipeline_agent.write_drafts(
            runtime,
            "Skill:\n# Static Skill",
            {"inputs": [], "documents": [], "draft_only": True},
            stage="map",
            worker="drafts-2",
            attempt_id="att-fb",
        )
    )
    assert len(jobs_fb) == 2
    assert jobs_fb[0].output is None
    assert jobs_fb[1].output is not None
    assert jobs_fb[1].attempt_id == "att-fb"
    assert jobs_fb[1].reads == (runtime.request.skill,)
    assert summary_fb == "MA completed"


def test_map_op_sets_draft_only_for_multistage_pipeline():
    """ops/map passes draft_only=True when contract.reduce exists and no deleted notices."""
    import asyncio
    from types import SimpleNamespace
    from unittest.mock import MagicMock

    from vikingbot.compile.ops import map as map_op

    captured = []

    async def fake_generate(worker, instructions, data, refs, stage):
        captured.append(data)
        return [SimpleNamespace(path="topics/a.md")]

    runtime = MagicMock()
    runtime.contract = SimpleNamespace(
        map=SimpleNamespace(instructions="Extract"),
        reduce=SimpleNamespace(instructions="Merge"),
    )
    runtime.skill_target = False
    runtime.shard_topics = None
    runtime.limits = SimpleNamespace(source_concurrency=2)
    runtime.failures = []
    runtime.status = {}
    runtime.generate = fake_generate

    node = SimpleNamespace(name="drafts", task="map")
    normal_shard = [
        SimpleNamespace(source_id="s1", metadata={"uri": "viking://resources/src/a.md"})
    ]
    deleted_shard = [
        SimpleNamespace(
            source_id="s2",
            metadata={"uri": "viking://resources/src/b.md", "change_type": "deleted"},
        )
    ]
    asyncio.run(map_op.run(runtime, node, [normal_shard, deleted_shard]))
    assert len(captured) == 2
    normal_data = next(d for d in captured if d["inputs"][0]["id"] == "s1")
    deleted_data = next(d for d in captured if d["inputs"][0]["id"] == "s2")
    assert normal_data.get("draft_only") is True
    assert "draft_only" not in deleted_data


def test_http_agent_runner_retries_408_and_424():
    """HttpAgentRunner._post retries transient HTTP 408 and 424 responses."""
    import asyncio
    from types import SimpleNamespace
    from unittest.mock import MagicMock

    import httpx
    from vikingbot.compile.runner import HttpAgentRunner

    statuses = [424, 408, 200]
    calls = 0

    def handler(request):
        nonlocal calls
        code = statuses[calls]
        calls += 1
        if code == 200:
            return httpx.Response(200, json={"status": "completed", "text": "ok", "files": {}})
        return httpx.Response(code, text="transient dependency failure")

    pipeline = MagicMock()
    pipeline.connection = {}
    pipeline.session_key = SimpleNamespace(chat_id="task-1")
    pipeline.limits = SimpleNamespace(model_retries=3)

    runner = HttpAgentRunner(pipeline, "http://agent.local", transport=httpx.MockTransport(handler))
    result = asyncio.run(runner._post("/agent/v1/runs", {"stage": "map"}))
    assert calls == 3
    assert result["status"] == "completed"


def test_multi_wave_tail_slack_absorbs_small_remainder(monkeypatch):
    """Streaming wave packing absorbs a <=20% tail remainder into Wave 1 instead of a tiny Wave 2."""
    import asyncio
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, MagicMock

    from vikingbot.compile import service as compile_service_mod
    from vikingbot.compile.models import CompileLimits, SanitizedCompileRequest
    from vikingbot.compile.service import BotCompileService

    # 3 documents: 500 + 450 + 150 = 1100 chars with wave_max_chars=1000 (10% tail <= 20% slack).
    doc_texts = {
        "viking://resources/src/d1.md": "a" * 500,
        "viking://resources/src/d2.md": "b" * 450,
        "viking://resources/src/d3.md": "c" * 150,
    }

    async def fake_read_source(client, uri):
        return doc_texts[uri]

    monkeypatch.setattr(compile_service_mod, "read_source", fake_read_source)
    monkeypatch.setattr(compile_service_mod, "_pipeline_skill_digest", AsyncMock(return_value="d"))

    waves_run = []

    class FakePipeline:
        def __init__(self):
            self.request = SanitizedCompileRequest(
                from_=["viking://resources/src"],
                to="viking://resources/out",
                skill="viking://user/default/skills/llm-wiki",
                instruction="Compile",
            )
            self.client = MagicMock()
            self.client.download_bytes = AsyncMock(side_effect=Exception("not found"))
            self.client.write_file_bytes = AsyncMock()
            self.client.rm = AsyncMock()
            self.session_key = MagicMock()
            self.loop = MagicMock()
            self.loop.record = AsyncMock()
            self.loop.sessions = MagicMock()
            self.loop.sessions.get_or_create = AsyncMock(return_value=SimpleNamespace(messages=[]))
            self.warnings = []
            self.failures = []
            self.links_added = 0
            self.status = {}
            self.skipped_ranges = {}
            self.artifacts = []

        def fully_published(self, expected, pub, deleted):
            return True

        def for_next_wave(self):
            return self

        async def run(self, shards, notices=None):
            waves_run.append(list(shards))
            return SimpleNamespace(
                operations=[],
                unchanged=[],
                link_count=0,
                used_publication_receipt=False,
                deleted_on_resume=set(),
            )

    svc = BotCompileService.__new__(BotCompileService)
    svc.limits = CompileLimits(wave_max_chars=1000)
    svc.store = MagicMock()
    svc.store.get = AsyncMock(return_value=SimpleNamespace(status="running", meta={}))
    svc.store.update = AsyncMock()
    svc._persist_wave_checkpoint = AsyncMock()

    pipeline = FakePipeline()
    asyncio.run(
        svc._run_multi_wave_pipeline(
            task_id="t1",
            pipeline=pipeline,
            ordered_files=list(doc_texts.keys()),
            raw_waves_estimate=2,
            deleted_notices=[],
            make_source_shards=lambda p, files, notices, prefetched=None: files,
            record_metrics=lambda task: None,
            unsupported=set(),
        )
    )
    # All 3 docs (1100 chars <= 1200) should be absorbed into 1 single wave!
    assert len(waves_run) == 1
    assert len(waves_run[0]) == 3


def test_parse_root_index_roundtrip_and_cached_untouched_pages(monkeypatch):
    """parse_root_index round-trips render_root_index and avoids re-downloading untouched pages."""
    import asyncio
    from types import SimpleNamespace
    from unittest.mock import MagicMock

    from vikingbot.compile.ops import finalize as finalize_op
    from vikingbot.compile.renderer import parse_root_index, render_root_index

    pages = {
        "analysis/foo.md": ("analysis", "Alpha [v1] study", "Key findings on Alpha."),
        "concept/bar.md": ("concept", "Beta mechanism", ""),
    }
    rendered = render_root_index(pages, by_directory=True)
    parsed = parse_root_index(rendered)
    assert parsed == {
        "analysis/foo.md": ("analysis", "Alpha [v1] study", "Key findings on Alpha."),
        "concept/bar.md": ("concept", "Beta mechanism", ""),
    }

    async def fake_target_markdown(client, target):
        yield ("analysis/foo.md", "viking://resources/out/analysis/foo.md")
        yield ("concept/bar.md", "viking://resources/out/concept/bar.md")

    read_calls = []

    async def fake_read_existing(client, uri):
        read_calls.append(uri)
        return b"---\ntype: concept\ntitle: Beta\n---\n# Beta\n"

    monkeypatch.setattr(finalize_op, "target_markdown", fake_target_markdown)
    monkeypatch.setattr(finalize_op, "read_existing", fake_read_existing)

    runtime = MagicMock()
    runtime.target = "viking://resources/out"
    runtime.limits = SimpleNamespace(io_concurrency=4)
    untouched = asyncio.run(finalize_op._untouched_pages(runtime, {}, cached=parsed))
    assert untouched == parsed
    # Zero network reads when every untouched page is already cached from index.md!
    assert read_calls == []
