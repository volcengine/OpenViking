"""Tests for document-level citation rollup and generic Skill-declared citation metadata."""

from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from vikingbot.compile import citations
from vikingbot.compile.citation_meta import (
    CitationSpec,
    extract_citation_metas,
    extract_frontmatter_fields,
    load_citation_spec,
    parse_citation_spec_yaml,
    render_citation_meta,
)
from vikingbot.compile.page_plan import document_id
from vikingbot.compile.pipeline_agent import assigned_sources


def _make_runtime(
    *,
    roots=("viking://resources/papers",),
    titles: dict[str, str] | None = None,
    source_metas: dict[str, str] | None = None,
):
    return SimpleNamespace(
        request=SimpleNamespace(from_=list(roots)),
        titles=dict(titles or {}),
        source_metas=dict(source_metas or {}),
    )


def test_document_id_is_idempotent_across_single_and_nested_directories():
    roots = ("viking://resources/papers",)
    assert (
        document_id("viking://resources/papers/note.md", roots)
        == "viking://resources/papers/note.md"
    )
    doc = document_id("viking://resources/papers/hydrazones/part11.md", roots)
    assert doc == "viking://resources/papers/hydrazones"
    assert document_id(doc, roots) == doc

    nested = document_id("viking://resources/papers/tb/hydrazones/part3.md", roots)
    assert nested == "viking://resources/papers/tb/hydrazones"
    assert document_id(nested, roots) == nested
    assert document_id(nested, roots, known_docs={nested}) == nested


def test_assigned_sources_rolls_up_split_document_parts_with_style1_meta():
    doc = "viking://resources/papers/hydrazones"
    runtime = _make_runtime(
        titles={doc: "A class of hydrazones"},
        source_metas={doc: "Zhang et al. (2024), Institute of Microbiology"},
    )
    inputs = [{"id": f"r{i}", "payload": {"uri": f"{doc}/part{i}.md"}} for i in (11, 12, 3, 4, 10)]
    numbered = assigned_sources(runtime, inputs, drafts=[])
    sources = {src.number: src for src in numbered.values()}

    assert len(sources) == 1
    assert sources[1] == citations.Source(
        1,
        doc,
        "A class of hydrazones",
        "Zhang et al. (2024), Institute of Microbiology",
    )
    for item in inputs:
        assert numbered[item["payload"]["uri"]] == sources[1]

    page = "# Concept\n\nHydrazones inhibit Mtb [[s1]].\n"
    resolved = citations.resolve(page, sources)
    assert f"[1]({doc})" in resolved
    assert "(part " not in resolved
    assert (
        f"1. [A class of hydrazones]({doc}) — Zhang et al. (2024), Institute of Microbiology"
        in resolved
    )

    # Second resolve preserves existing style-1 meta idempotently.
    assert citations.resolve(resolved, {}) == resolved


def test_compress_draft_collapses_legacy_part_links_into_one_document_marker():
    doc = "viking://resources/papers/hydrazones"
    runtime = _make_runtime(
        titles={doc: "A class of hydrazones"},
        source_metas={doc: "Zhang et al. (2024), MIT"},
    )
    legacy_draft = (
        "# Concept\n\n"
        f"Claim A [1]({doc}/part3.md) and Claim B [2]({doc}/part11.md).\n\n"
        "## Sources\n\n"
        f"1. [A class of hydrazones (part 3)]({doc}/part3.md)\n"
        f"2. [A class of hydrazones (part 11)]({doc}/part11.md)\n"
    )
    numbered = assigned_sources(runtime, inputs=[], drafts=[legacy_draft])
    sources = {src.number: src for src in numbered.values()}
    assert len(sources) == 1

    compressed = citations.compress_draft(legacy_draft, sources, uri_map=numbered)
    assert "Claim A [[s1]] and Claim B [[s1]]." in compressed
    assert "## Sources" not in compressed

    resolved = citations.resolve(compressed, sources)
    assert f"1. [A class of hydrazones]({doc}) — Zhang et al. (2024), MIT" in resolved
    assert "part3.md" not in resolved and "part11.md" not in resolved


def test_render_citation_meta_handles_missing_fields_and_title_placeholder():
    spec = CitationSpec(
        fields={
            "authors": "First author et al.",
            "year": "4-digit year",
            "affiliation": "Institution",
        },
        format="{title} — {authors} ({year}), {affiliation}",
    )
    assert (
        render_citation_meta(
            spec,
            {"authors": "Zhang et al.", "year": "2024", "affiliation": "Tsinghua"},
            title="Hydrazones",
        )
        == "Zhang et al. (2024), Tsinghua"
    )
    assert (
        render_citation_meta(
            spec,
            {"authors": "Zhang et al.", "year": "", "affiliation": "Tsinghua"},
            title="Hydrazones",
        )
        == "Zhang et al., Tsinghua"
    )
    assert (
        render_citation_meta(
            spec,
            {"authors": "", "year": "", "affiliation": ""},
            title="Hydrazones",
        )
        == ""
    )

    spec_no_title = CitationSpec(
        fields={"owner": "Author", "team": "Team", "date": "Date"},
        format="{owner} ({team}, {date})",
    )
    assert (
        render_citation_meta(spec_no_title, {"owner": "Alice", "team": "", "date": "2026-12-01"})
        == "Alice (2026-12-01)"
    )


def test_extract_frontmatter_fields_and_parse_yaml():
    cfg = """
directories:
  - concept
  - open-questions
citation:
  fields:
    authors: "First author et al."
    year: "Publication year"
    affiliation: "Primary institution"
  format: "{authors} ({year}), {affiliation}"
"""
    spec = parse_citation_spec_yaml(cfg)
    assert spec is not None
    assert list(spec.fields) == ["authors", "year", "affiliation"]

    head = "---\ntitle: Hydrazones\nauthors:\n  - Zhang Wei\n  - Li Ming\nyear: 2024\n---\n# Body"
    found = extract_frontmatter_fields(head, spec.fields)
    assert found == {"authors": "Zhang Wei, Li Ming", "year": "2024"}


@pytest.mark.asyncio
async def test_load_citation_spec_prefers_okf_config_yaml():
    files = {
        "/skill/references/other.yaml": (
            "citation:\n  fields:\n    owner: Owner\n  format: '{owner}'\n"
        ),
        "/skill/references/OKF_CONFIG.yaml": (
            "citation:\n  fields:\n    authors: Authors\n    year: Year\n"
            "  format: '{authors} ({year})'\n"
        ),
    }

    class FakeSandbox:
        async def read_file(self, path: str) -> str:
            return files[path]

    spec = await load_citation_spec(
        "/skill",
        ["references/other.yaml", "references/OKF_CONFIG.yaml", "references/write-pages.md"],
        FakeSandbox(),
    )
    assert spec is not None
    assert list(spec.fields) == ["authors", "year"]


@pytest.mark.asyncio
async def test_extract_citation_metas_uses_frontmatter_first_and_batches_missing():
    spec = CitationSpec(
        fields={
            "authors": "First author et al.",
            "year": "4-digit year",
            "affiliation": "Primary institution",
        },
        format="{authors} ({year}), {affiliation}",
    )
    doc_a = "viking://resources/papers/paper_a"
    doc_b = "viking://resources/papers/paper_b"
    doc_heads = {
        doc_a: ("---\nauthors: Alice et al.\nyear: 2023\naffiliation: Stanford\n---\n# Paper A"),
        doc_b: "# Paper B\nBob Chen, Carol Lin\nDepartment of Biology, MIT\nPublished 2025\n",
    }
    titles = {doc_a: "Paper A", doc_b: "Paper B"}
    ask_calls = []

    async def fake_ask(stage, prompt, data, model_cls):
        ask_calls.append((stage, data))
        assert list(data["documents"]) == ["d1"]
        return model_cls.model_validate(
            {
                "documents": {
                    "d1": {
                        "authors": "Chen et al.",
                        "year": "2025",
                        "affiliation": "MIT",
                    }
                }
            }
        )

    metas = await extract_citation_metas(fake_ask, doc_heads, titles, spec)
    assert len(ask_calls) == 1
    assert ask_calls[0][0] == "citation_meta"
    assert metas == {
        doc_a: "Alice et al. (2023), Stanford",
        doc_b: "Chen et al. (2025), MIT",
    }


@pytest.mark.asyncio
async def test_pipeline_end_to_end_metadata_extraction_and_rollup(tmp_path):
    """End-to-end check: OKF_CONFIG.yaml -> prepare_source_metadata -> assigned_sources -> resolve."""
    from vikingbot.compile.pipeline import Pipeline

    skill_dir = tmp_path / "skill"
    (skill_dir / "references").mkdir(parents=True)
    (skill_dir / "references" / "OKF_CONFIG.yaml").write_text(
        "directories:\n  - concept\n"
        "citation:\n"
        "  fields:\n"
        "    authors: First author et al.\n"
        "    year: 4-digit year\n"
        "    affiliation: Primary author institution\n"
        "  format: '{authors} ({year}), {affiliation}'\n",
        encoding="utf-8",
    )

    class LocalSandbox:
        async def read_file(self, path: str) -> str:
            from pathlib import Path

            return Path(path).read_text(encoding="utf-8")

    loop = SimpleNamespace(record=AsyncMock())
    pipeline = Pipeline.__new__(Pipeline)
    pipeline.target = "viking://resources/wiki"
    pipeline.request = SimpleNamespace(from_=["viking://resources/papers"])
    pipeline.limits = SimpleNamespace(io_concurrency=4, source_concurrency=2, shard_chars=50_000)
    pipeline.client = SimpleNamespace(read_raw=AsyncMock())
    pipeline.files = SimpleNamespace(sandbox=LocalSandbox())
    pipeline.loop = loop
    pipeline.session_key = SimpleNamespace(chat_id="test_citation_e2e")
    pipeline.resume = None
    pipeline.skill_dir = str(skill_dir)
    pipeline.skill_files = ["references/OKF_CONFIG.yaml"]
    pipeline.titles = {}
    pipeline.source_metas = {}
    pipeline.citation_spec = await load_citation_spec(
        pipeline.skill_dir, pipeline.skill_files, pipeline.files.sandbox
    )

    async def fake_ask(stage, prompt, data, model_cls):
        assert stage == "citation_meta"
        return model_cls.model_validate(
            {
                "documents": {
                    "d1": {
                        "authors": "Early et al.",
                        "year": "2019",
                        "affiliation": "Infectious Disease Research Institute",
                    }
                }
            }
        )

    pipeline.ask = fake_ask
    doc = "viking://resources/papers/hydrazones"
    uris = [f"{doc}/part1.md", f"{doc}/part2.md", f"{doc}/part3.md"]
    heads = {
        f"{doc}/part1.md": (
            "# A class of hydrazones are active against non-replicating Mycobacterium tuberculosis\n"
            "Julie V. Early, et al.\n"
            "Infectious Disease Research Institute, Seattle, WA, USA (2019)\n"
        ),
        f"{doc}/part2.md": "## Methods\nCompound screening...\n",
        f"{doc}/part3.md": "## Results\nMIC90 = 0.5 uM...\n",
    }

    await pipeline.prepare_source_metadata(uris, heads=heads)
    assert pipeline.titles[doc].startswith("A class of hydrazones")
    assert (
        pipeline.source_metas[doc] == "Early et al. (2019), Infectious Disease Research Institute"
    )
    loop.record.assert_awaited_once()
    assert json.loads(loop.record.await_args.args[1]) == {
        doc: "Early et al. (2019), Infectious Disease Research Institute"
    }

    inputs = [{"id": f"r{i}", "payload": {"uri": uri}} for i, uri in enumerate(uris, 1)]
    numbered = assigned_sources(pipeline, inputs, drafts=[])
    sources = {src.number: src for src in numbered.values()}
    assert len(sources) == 1
    draft = "# Hydrazones\n\nActive against non-replicating Mtb [[s1]].\n"
    resolved = citations.resolve(draft, sources)
    assert (
        f"1. [A class of hydrazones are active against non-replicating Mycobacterium tuberculosis]"
        f"({doc}) — Early et al. (2019), Infectious Disease Research Institute" in resolved
    )
    assert "(part " not in resolved
