"""Regression tests for the llm-wiki-v2 deterministic gates.

Covers the two defects that made incremental compiles either fail on legal output or
silently drop content: coverage/citation checks keyed by physical sources instead of
logical documents, and citations of unchanged sources rejected as unknown.
"""

import json
import subprocess
import sys
from pathlib import Path

SKILL_DIR = (
    Path(__file__).resolve().parents[2]
    / "openviking"
    / "system_assets"
    / "compile"
    / "example-skills"
    / "llm-wiki-v2"
)
SCRIPTS_DIR = SKILL_DIR / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import gate_check  # noqa: E402
import render_staging  # noqa: E402
import workspace_init  # noqa: E402

A1 = "viking://src/docs/A.md/c1.md"
A2 = "viking://src/docs/A.md/c2.md"
B = "viking://src/b.md"
C = "viking://src/c.md"


def make_ledger(baseline_cites=None):
    """Three units: A owns two chunks, B and C one each.

    Physical source #3 is b.md while logical document #3 is c.md, so a task-sheet
    ordinal only resolves correctly when the checks use logical documents.
    """
    return {
        "mode": "standard",
        "sources": [
            {"id": "docs/A.md/c1.md", "cite": A1, "title": "A", "bytes": 10, "shard": "shard_01", "doc_id": "docs/A.md"},
            {"id": "docs/A.md/c2.md", "cite": A2, "title": "A", "bytes": 10, "shard": "shard_01", "doc_id": "docs/A.md"},
            {"id": "b.md", "cite": B, "title": "B", "bytes": 10, "shard": "shard_01", "doc_id": "b.md"},
            {"id": "c.md", "cite": C, "title": "C", "bytes": 10, "shard": "shard_01", "doc_id": "c.md"},
        ],
        "logical_docs": [
            {"id": "docs/A.md", "cite": A1, "title": "A", "bytes": 20, "shard": "shard_01", "chunks": ["docs/A.md/c1.md", "docs/A.md/c2.md"]},
            {"id": "b.md", "cite": B, "title": "B", "bytes": 10, "shard": "shard_01", "chunks": ["b.md"]},
            {"id": "c.md", "cite": C, "title": "C", "bytes": 10, "shard": "shard_01", "chunks": ["c.md"]},
        ],
        "baseline": [],
        "baseline_cites": baseline_cites or {},
    }


def make_workspace(root: Path, result: dict, pages: dict, ledger: dict = None, staged: dict = None) -> Path:
    workspace = root / "ws"
    (workspace / "extractions" / "shard_01" / "pages").mkdir(parents=True)
    (workspace / "shards").mkdir()
    (workspace / "staging_to").mkdir()
    (workspace / "ledger.json").write_text(json.dumps(ledger or make_ledger()), encoding="utf-8")
    (workspace / "extractions" / "shard_01" / "result.json").write_text(json.dumps(result), encoding="utf-8")
    for rel, text in pages.items():
        path = workspace / "extractions" / "shard_01" / "pages" / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    for rel, text in (staged or {}).items():
        path = workspace / "staging_to" / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    return workspace


def codes(gate: gate_check.Gate) -> list:
    return [item[0] for item in gate.failures]


def all_covered(page: str) -> dict:
    return {
        "coverage": {"docs/A.md": page, "b.md": page, "c.md": page},
        "skipped": [],
        "conflicts": [],
    }


PAGE = (
    "A note ([A](<viking://src/docs/A.md/c1.md#L1>)) "
    "and ([B](<viking://src/b.md#L1>)) and ([C](<viking://src/c.md#L1>)).\n\n"
    "## Sources\n"
)


def test_chunked_document_counts_as_cited_when_any_chunk_is_cited(tmp_path):
    """A logical document whose second chunk nobody quoted must not fail the gate."""
    workspace = make_workspace(tmp_path, all_covered("concept/A.md"), {"concept/A.md": PAGE}, staged={"concept/A.md": PAGE})
    gate = gate_check.Gate(workspace)
    gate.citations()
    assert codes(gate) == [], gate.failures


def test_missing_citation_fails(tmp_path):
    page = "Only A and B ([A](<viking://src/docs/A.md/c1.md#L1>)) ([B](<viking://src/b.md#L1>)).\n"
    workspace = make_workspace(tmp_path, all_covered("concept/A.md"), {"concept/A.md": page}, staged={"concept/A.md": page})
    gate = gate_check.Gate(workspace)
    gate.citations()
    assert codes(gate) == ["COVERAGE_MISSING"], gate.failures
    assert "c.md" in gate.failures[0][2]


def test_worker_skip_exempts_unit(tmp_path):
    """A recorded skip is not an unread source."""
    result = all_covered("concept/A.md")
    result["skipped"] = [{"source": "c.md", "reason": "permission denied"}]
    page = "A and B ([A](<viking://src/docs/A.md/c1.md#L1>)) ([B](<viking://src/b.md#L1>)).\n"
    workspace = make_workspace(tmp_path, result, {"concept/A.md": page}, staged={"concept/A.md": PAGE})
    gate = gate_check.Gate(workspace)
    gate.citations()
    assert codes(gate) == [], gate.failures


def test_task_sheet_number_resolves_to_logical_document(tmp_path):
    """Claim source "#3" is logical document C, not physical source b.md."""
    page = "[[S1-C1]]C is the third source ([C](<viking://src/c.md#L1>)).[[/S1-C1]]\n"
    result = all_covered("concept/A.md")
    result["conflicts"] = [
        {"id": "S1-C1", "conflict_type": "fact", "severity": "low", "claims": [{"source": "3", "quote": "q", "line": 1}]}
    ]
    workspace = make_workspace(tmp_path, result, {"concept/A.md": page}, staged={"concept/A.md": PAGE})
    gate = gate_check.Gate(workspace)
    gate.citations()
    assert codes(gate) == [], gate.failures


def test_claim_citing_the_wrong_side_is_reported(tmp_path):
    """Control for the ordinal test: citing b.md while claiming C must still fail."""
    page = "[[S1-C1]]The third source says no ([B](<viking://src/b.md#L1>)).[[/S1-C1]]\n"
    result = all_covered("concept/A.md")
    result["conflicts"] = [
        {"id": "S1-C1", "conflict_type": "fact", "severity": "low", "claims": [{"source": "3", "quote": "q", "line": 1}]}
    ]
    workspace = make_workspace(tmp_path, result, {"concept/A.md": page}, staged={"concept/A.md": PAGE})
    gate = gate_check.Gate(workspace)
    gate.citations()
    assert codes(gate) == ["CONFLICT_CITATION_MISSING"], gate.failures


def test_baseline_citation_is_known(tmp_path):
    """An unchanged source's cite path stays legal on an incremental run."""
    ledger = make_ledger({"viking://baseline/terms.md": {"title": "Terms", "pages": ["concept/Terms.md"]}})
    staged = {"concept/X.md": "Refunds follow the terms ([Terms](<viking://baseline/terms.md#L3>)).\n\n## Sources\n"}
    workspace = make_workspace(tmp_path, all_covered("concept/A.md"), {"concept/A.md": PAGE}, ledger=ledger, staged=staged)
    gate = gate_check.Gate(workspace)
    gate.evidence()
    assert codes(gate) == [], gate.failures


def test_unknown_citation_is_still_rejected(tmp_path):
    staged = {"concept/X.md": "Refunds follow the terms ([Terms](<viking://nope/terms.md#L3>)).\n\n## Sources\n"}
    workspace = make_workspace(tmp_path, all_covered("concept/A.md"), {"concept/A.md": PAGE}, staged=staged)
    gate = gate_check.Gate(workspace)
    gate.evidence()
    assert "SOURCES_SECTION" in codes(gate), gate.failures


def test_render_accepts_baseline_citation(tmp_path):
    """render_staging must not call an unchanged source's citation unknown."""
    ledger = make_ledger({"viking://baseline/terms.md": {"title": "Terms", "pages": ["concept/Terms.md"]}})
    ledger["to"] = str(tmp_path / "to")
    workspace = make_workspace(tmp_path, all_covered("concept/A.md"), {}, ledger=ledger)
    page = (
        "---\ntype: concept\ntitle: Refunds\ndescription: How refunds work.\n---\n"
        "# Refunds\n\nRefunds follow the terms ([Terms](<viking://baseline/terms.md#L3>)).\n\n"
        "## Sources\n\n- [Terms](<viking://baseline/terms.md>)\n"
    )
    extractions = {
        "shard_01": {"pages": [{"file": workspace / "extractions" / "shard_01" / "pages" / "concept" / "Refunds.md", "text": page}], "result": {}}
    }
    problems = render_staging.Problems()
    sources = render_staging.Sources(ledger, workspace)
    pages, _ = render_staging.compile_pages(extractions, {}, ledger, sources, workspace, problems, 1_700_000_000)
    assert not problems.items, problems.items
    assert "concept/Refunds.md" in pages
    assert "[Terms](<viking://baseline/terms.md>)" in pages["concept/Refunds.md"]["text"]


def test_baseline_index_takes_sources_section_only(tmp_path):
    """The reverse index holds citation targets, not links to other Wiki pages."""
    page = (
        "---\ntype: concept\ntitle: Refunds\ndescription: d\n---\n"
        "# Refunds\n\nSee [the other page](<concept/Other.md>) and "
        "([Terms](<viking://src/terms.md#L3>)).\n\n"
        "## Sources\n\n- [Terms](<viking://src/terms.md>)\n- [Policy](<viking://src/policy.md>)\n"
    )
    path = tmp_path / "Refunds.md"
    path.write_text(page, encoding="utf-8")
    baseline = [{"id": "concept/Refunds.md", "local_path": str(path), "title": "Refunds"}]
    index = workspace_init.baseline_cite_index(baseline, tmp_path)
    assert set(index) == {"viking://src/terms.md", "viking://src/policy.md"}, index
    assert index["viking://src/terms.md"]["title"] == "Terms"
    assert index["viking://src/terms.md"]["pages"] == ["concept/Refunds.md"]


def test_affected_pages_map_changes_and_deletions(tmp_path):
    index = {
        "viking://src/a.md": {"title": "A", "pages": ["concept/One.md", "concept/Two.md"]},
        "viking://src/b.md": {"title": "B", "pages": ["concept/Two.md"]},
    }
    docs = [{"id": "a.md", "cite": "viking://src/a.md", "chunks": [{"id": "a.md", "cite": "viking://src/a.md"}]}]
    affected = workspace_init.affected_pages_for_shard(docs, index, [{"uri": "viking://src/b.md", "diff": ""}])
    assert affected == ["concept/One.md", "concept/Two.md"]


def make_render_workspace(root: Path, deleted, human=False):
    """A minimal workspace whose render pass must classify the declared deletions."""
    workspace = root / "ws"
    (workspace / "shards").mkdir(parents=True)
    (workspace / "extractions" / "shard_01" / "pages" / "concept").mkdir(parents=True)
    gone = root / "gone.md"
    gone.write_text(
        "---\ntype: concept\ntitle: Gone\ndescription: old.\n---\n# Gone\n\nOld text.\n\n"
        "## Sources\n\n- [A](<viking://src/a.md>)\n\n<!-- CONFLICTS_CONTENT\n-->\n",
        encoding="utf-8",
    )
    protected = root / "human.md"
    record = {
        "match_text": "Old text.",
        "problem_description": "p", "reason": "r", "severity": "low", "state": "fixed",
        "begin_time": 1_600_000_000, "fix_plan": "用户手动解决内容冲突，修正后的内容如正文所示",
        "fix_time": 1_600_000_100, "resolution_basis": "b", "conflict_type": "fact", "resolved_by": "u",
    }
    protected.write_text(
        "---\ntype: concept\ntitle: Human\ndescription: kept.\n---\n# Human\n\nOld text.\n\n"
        "## Sources\n\n- [A](<viking://src/a.md>)\n\n<!-- CONFLICTS_CONTENT\n"
        + json.dumps(record, ensure_ascii=False)
        + "\n-->\n",
        encoding="utf-8",
    )
    ledger = {
        "mode": "standard",
        "to": str(root / "to"),
        "instructions": "",
        "sources": [{"id": "a.md", "cite": "viking://src/a.md", "title": "A", "bytes": 5, "shard": "shard_01", "doc_id": "a.md"}],
        "logical_docs": [{"id": "a.md", "cite": "viking://src/a.md", "title": "A", "bytes": 5, "shard": "shard_01", "chunks": ["a.md"]}],
        "baseline": [
            {"id": "concept/Gone.md", "local_path": str(gone), "title": "Gone"},
            {"id": "concept/Human.md", "local_path": str(protected), "title": "Human"},
        ],
        "baseline_cites": {},
        "deleted_diffs": [{"uri": "viking://src/a.md", "diff": ""}],
        "packs": [],
    }
    (workspace / "ledger.json").write_text(json.dumps(ledger), encoding="utf-8")
    (workspace / "shards" / "shard_01.json").write_text(json.dumps({"id": "shard_01", "blocks": [], "budget_bytes": 0}), encoding="utf-8")
    (workspace / "extractions" / "shard_01" / "result.json").write_text(
        json.dumps({"coverage": {"a.md": "concept/New.md"}, "skipped": [], "conflicts": [], "deleted_pages": deleted}),
        encoding="utf-8",
    )
    (workspace / "extractions" / "shard_01" / "pages" / "concept" / "New.md").write_text(
        "---\ntype: concept\ntitle: New\ndescription: new.\n---\n# New\n\nText ([A](<viking://src/a.md#L1>)).\n\n"
        "## Sources\n\n- [A](<viking://src/a.md>)\n",
        encoding="utf-8",
    )
    return workspace


def test_render_guards_deleted_pages(tmp_path):
    """An unknown page or one with a human resolution cannot be deleted."""
    workspace = make_render_workspace(tmp_path, ["concept/Gone.md", "concept/Human.md", "concept/Nope.md"])
    result = subprocess.run(
        [sys.executable, str(SCRIPTS_DIR / "render_staging.py"), "--workspace", str(workspace)],
        capture_output=True, text=True, check=False,
    )
    assert result.returncode == 1, result.stdout + result.stderr
    assert "DELETE_UNKNOWN" in result.stderr
    assert "HUMAN_RECORD_CHANGED" in result.stderr


def test_render_emits_delete_entry(tmp_path):
    workspace = make_render_workspace(tmp_path, ["concept/Gone.md"])
    result = subprocess.run(
        [sys.executable, str(SCRIPTS_DIR / "render_staging.py"), "--workspace", str(workspace)],
        capture_output=True, text=True, check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    manifest = json.loads((workspace / "write_manifest.json").read_text(encoding="utf-8"))
    modes = {item["path"]: item["mode"] for item in manifest["pages"]}
    assert modes["concept/Gone.md"] == "delete"
    assert not (workspace / "staging_to" / "concept" / "Gone.md").exists()
    index = (workspace / "staging_to" / "index.md").read_text(encoding="utf-8")
    assert "concept/Gone.md" not in index


if __name__ == "__main__":
    import tempfile

    failures = 0
    for name, func in sorted(globals().items()):
        if not name.startswith("test_") or not callable(func):
            continue
        with tempfile.TemporaryDirectory() as directory:
            try:
                func(Path(directory))
                print(f"ok   {name}")
            except AssertionError as error:
                failures += 1
                print(f"FAIL {name}: {error}")
    raise SystemExit(1 if failures else 0)
