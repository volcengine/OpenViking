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


def test_wave_checkpoint_signature_stability():
    from vikingbot.compile.service import wave_checkpoint_signature

    s1 = wave_checkpoint_signature(
        ["viking://resources/b", "viking://resources/a"],
        "viking://resources/out",
        "viking://user/default/skills/llm-wiki-papers",
    )
    s2 = wave_checkpoint_signature(
        ["viking://resources/a", "viking://resources/b"],
        "viking://resources/out",
        "viking://user/default/skills/llm-wiki-papers",
    )
    s3 = wave_checkpoint_signature(
        ["viking://resources/a", "viking://resources/b"],
        "viking://resources/out",
        "viking://user/default/skills/other",
    )
    assert s1 == s2
    assert s1 != s3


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
