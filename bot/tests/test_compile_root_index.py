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
        assert pl["tokens"]["input"] == 1234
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
