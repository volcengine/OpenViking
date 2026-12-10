"""Planning is deterministic: whatever a plan worker answers, the nodes it yields are complete,
bounded and reproducible. These tests cover the scaffolding around that decision."""

import importlib.util
import json
import subprocess
import sys
import time
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[2] / "openviking" / "system_assets" / "compile" / "example-skills" / "llm-wiki-v2" / "scripts"


def load(name: str):
    spec = importlib.util.spec_from_file_location(f"llm_wiki_{name}", SCRIPTS / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


planning = load("planning")


def entries(count, prefix="docs/topic/file"):
    return [{"id": f"{prefix}{number:05d}.md", "title": f"Doc {number}", "tokens": 700} for number in range(count)]


def plan_of(buckets):
    return {"buckets": [{"name": name, "documents": documents} for name, documents in buckets], "related": []}


def test_pack_nodes_respects_the_token_budget():
    documents = [f"d{number}" for number in range(6)]
    tokens = {document: 30_000 for document in documents}
    nodes = planning.pack_nodes(plan_of([("A", documents)]), tokens, 60_000)
    assert [node["tokens"] for node in nodes] == [60_000, 60_000, 60_000]
    assert sorted(document for node in nodes for document in node["documents"]) == sorted(documents)
    assert not any(node["over_budget"] for node in nodes)


def test_a_bucket_tail_joins_its_neighbour():
    tokens = {"a": 35_000, "b": 35_000, "c": 5_000}
    nodes = planning.pack_nodes(plan_of([("A", ["a", "b", "c"])]), tokens, 60_000)
    assert [(node["documents"], node["tokens"]) for node in nodes] == [(["a"], 35_000), (["b", "c"], 40_000)]


def test_small_nodes_join_their_small_neighbours():
    buckets = [(f"B{number}", [f"d{number}"]) for number in range(5)]
    tokens = {f"d{number}": 5_000 for number in range(5)}
    nodes = planning.pack_nodes(plan_of(buckets), tokens, 60_000)
    assert len(nodes) == 1
    assert nodes[0]["buckets"] == [f"B{number}" for number in range(5)]
    assert nodes[0]["tokens"] == 25_000


def test_small_nodes_do_not_join_a_full_node():
    tokens = {"a": 50_000, "b": 8_000, "c": 8_000}
    nodes = planning.pack_nodes(plan_of([("A", ["a"]), ("B", ["b"]), ("C", ["c"])]), tokens, 60_000)
    # "a" is not a small node, so "b" starts a new one; "c" then joins "b".
    assert [(node["documents"], node["tokens"]) for node in nodes] == [(["a"], 50_000), (["b", "c"], 16_000)]


def test_units_travel_together_unless_they_exceed_the_budget():
    tokens = {document: 30_000 for document in ["a", "b", "c", "d"]}
    units = {"a": "u", "b": "u"}
    nodes = planning.pack_nodes(plan_of([("A", ["a", "b", "c", "d"])]), tokens, 60_000, units)
    assert [node["documents"] for node in nodes] == [["a", "b"], ["c", "d"]]


def test_one_oversized_document_becomes_its_own_node():
    tokens = {"huge": 90_000, "a": 20_000}
    nodes = planning.pack_nodes(plan_of([("A", ["a", "huge"])]), tokens, 60_000)
    # Documents are packed in path order, so the oversized one keeps its place.
    assert [(node["documents"], node["over_budget"]) for node in nodes] == [(["a"], False), (["huge"], True)]


def test_normalize_repairs_a_plan_workers_answer():
    docs = entries(6)
    for number, entry in enumerate(docs):
        entry["directory"] = "billing" if number < 3 else "api"
    raw = {
        "buckets": [
            {"name": "Billing", "directories": ["billing"]},
            {"name": "Mixed", "documents": ["#1", "#4", "docs/topic/file00009.md"]},
            {"name": "Again", "documents": ["#4"]},
        ],
        "related": [["Billing", "Mixed"], ["Billing", "Nowhere"]],
    }
    plan, problems = planning.normalize_plan(docs, raw)
    # A document's own entry wins over its directory: #1 leaves "billing" for Mixed.
    names = {bucket["name"]: bucket["documents"] for bucket in plan["buckets"]}
    assert names["Mixed"] == ["docs/topic/file00000.md", "docs/topic/file00003.md"]
    assert names["Billing"] == ["docs/topic/file00001.md", "docs/topic/file00002.md"]
    assert "Again" not in names  # its only document was already placed, so the bucket is empty
    # #5 and #6 were never mentioned: each went to a bucket named after its directory.
    assert names["api"] == ["docs/topic/file00004.md", "docs/topic/file00005.md"]
    assert any("two buckets" in problem for problem in problems)
    assert any("unknown document" in problem for problem in problems)
    assert any("in no bucket" in problem for problem in problems)
    # Only what the answer placed counts as named; the two fallback documents do not.
    assert plan["assigned"] == [f"docs/topic/file{number:05d}.md" for number in range(4)]
    assert plan["related"] == [["Billing", "Mixed"]]
    with_import_error = None
    try:
        planning.normalize_plan(docs, raw, strict=True)
    except SystemExit as error:
        with_import_error = str(error)
    assert with_import_error and with_import_error.startswith("plan: ")


def test_a_directory_may_be_split_by_document():
    docs = entries(4, prefix="shop/")
    for entry in docs:
        entry["directory"] = "shop"
    raw = {"buckets": [{"name": "Shop", "directories": ["shop"]}, {"name": "Support", "documents": ["#2"]}]}
    plan, problems = planning.normalize_plan(docs, raw)
    assert not problems
    names = {bucket["name"]: bucket["documents"] for bucket in plan["buckets"]}
    assert names["Support"] == ["shop/00001.md"]
    assert len(names["Shop"]) == 3


def test_page_units_bind_documents_that_rewrite_one_page():
    docs = [{"id": "a"}, {"id": "b"}, {"id": "c"}, {"id": "d"}]
    pages = {"a": ["concept/X.md"], "b": ["concept/X.md", "concept/Y.md"], "c": ["concept/Y.md"], "d": []}
    units = planning.page_units(docs, lambda doc: pages[doc["id"]])
    assert len({units[name] for name in ("a", "b", "c")}) == 1
    assert "d" not in units

    plan = plan_of([("One", ["a", "d"]), ("Two", ["b", "c"])])
    planning.bind_units(plan, units)
    where = {document: bucket["name"] for bucket in plan["buckets"] for document in bucket["documents"]}
    assert where["a"] == where["b"] == where["c"]


def test_fallback_plan_groups_by_directory():
    docs = entries(4, prefix="a/b/file") + entries(2, prefix="c/file")
    for entry in docs:
        entry["directory"] = planning.directory_of(entry["id"])
    plan = planning.fallback_plan(docs)
    assert [bucket["name"] for bucket in plan["buckets"]] == ["a/b", "c"]
    assert planning.covered_by(plan) == {entry["id"] for entry in docs}


def test_merge_groups_cut_an_oversized_bucket_into_equal_parts():
    sizes = {f"p{number}": 5_000 for number in range(7)}
    plan = plan_of([("Big", list(sizes))])
    groups = planning.merge_groups(plan, sizes, {}, max_bytes=18 * 1024, max_sources=18, max_pages=10)
    # Three pages fill a part; the last part then borrows from the one before it.
    assert [group["members"] for group in groups] == [["p0", "p1", "p2"], ["p3", "p4"], ["p5", "p6"]]
    assert all(sum(sizes[member] for member in group["members"]) <= 18 * 1024 for group in groups)


def test_merge_groups_respect_the_source_limit():
    sizes = {"a": 100, "b": 100}
    sources = {"a": [f"s{number}" for number in range(10)], "b": [f"t{number}" for number in range(10)]}
    assert planning.merge_groups(plan_of([("A", ["a", "b"])]), sizes, sources, max_sources=19) == []
    assert planning.merge_groups(plan_of([("A", ["a", "b"])]), sizes, sources, max_sources=20) == [
        {"bucket": "A", "members": ["a", "b"]}
    ]


def test_fact_cards_are_compared_by_subject_across_shards():
    cards = [
        {"subject": "Refunds", "attribute": "deadline", "claim": "30 days", "shard": "shard_01", "page": "concept/Refunds.md"},
        {"subject": "refund policy", "attribute": "deadline", "claim": "14 days", "shard": "shard_02", "page": "entity/Refund.md"},
        {"subject": "Billing", "attribute": "cycle", "claim": "monthly", "shard": "shard_01", "page": "entity/Billing.md"},
    ]
    same = planning.index_fact_cards(cards, {"refund policy": "refunds"})
    assert set(same) == {"refunds", "billing"}
    assert len(same["refunds"]) == 2
    assert len(planning.index_fact_cards(cards)["refund policy"]) == 1  # without aliases the spellings stay apart


def make_draft_workspace(root: Path, drafts):
    """A workspace whose ledger and drafts let merge_plan run end to end."""
    workspace = root / "ws"
    workspace.mkdir()
    cite = "viking://src/a.md"
    (workspace / "ledger.json").write_text(json.dumps({
        "mode": "standard", "instructions": "", "sources": [{"cite": cite}], "baseline": [],
    }), encoding="utf-8")
    for shard, name, title in drafts:
        pages = workspace / "extractions" / shard / "pages" / "concept"
        pages.mkdir(parents=True, exist_ok=True)
        (pages / f"{name}.md").write_text(
            f"---\ntype: concept\ntitle: {title}\ndescription: About {title}.\n---\n# {title}\n\n"
            f"Text ([A](<{cite}#L1>)).\n\n## Sources\n", encoding="utf-8"
        )
    return workspace


def test_merge_plan_asks_for_a_grouping_worker_then_applies_its_groups(tmp_path):
    workspace = make_draft_workspace(tmp_path, [
        ("shard_01", "refunds", "Refunds"), ("shard_01", "a", "Alpha"), ("shard_01", "b", "Beta"),
        ("shard_02", "c", "Gamma"), ("shard_02", "d", "Delta"),
    ])
    skill_dir = str(SCRIPTS.parent)
    result = subprocess_run([sys.executable, str(SCRIPTS / "merge_plan.py"), "--workspace", str(workspace), "--skill-dir", skill_dir])
    assert result.returncode == 3  # NEEDS_GROUPING: a grouping worker has to run first
    assert (workspace / "group" / "plan_task.md").is_file()

    # The grouping worker names two drafts as one group and leaves the rest alone.
    # Rows are numbered in path order: #1 is concept/a.md and #2 is concept/b.md.
    (workspace / "semantic_groups.json").write_text(json.dumps({"buckets": [{"name": "Greek", "documents": ["#1", "#2"]}]}), encoding="utf-8")
    result = subprocess_run([sys.executable, str(SCRIPTS / "merge_plan.py"), "--workspace", str(workspace), "--skill-dir", skill_dir])
    assert result.returncode == 0, result.stderr
    plan = json.loads((workspace / "merge_plan.json").read_text(encoding="utf-8"))
    assert plan["grouping"] == "worker"
    assert [[m for m in group["members"]] for group in [item for batch in plan["merge_groups"] for item in batch["subgroups"]]] == [
        ["shard_01/concept/a.md", "shard_01/concept/b.md"]
    ]
    passthrough = sorted(item["key"] for item in plan["passthrough"])
    # An unnamed draft is never merged, even though normalization had to place it somewhere.
    assert passthrough == ["shard_01/concept/refunds.md", "shard_02/concept/c.md", "shard_02/concept/d.md"]


def test_merge_plan_keeps_drafts_that_share_a_final_path_together(tmp_path):
    workspace = make_draft_workspace(tmp_path, [
        ("shard_01", "one", "Refunds"), ("shard_02", "two", "Refunds"), ("shard_01", "a", "Alpha"), ("shard_02", "b", "Beta"),
    ])
    skill_dir = str(SCRIPTS.parent)
    result = subprocess_run([sys.executable, str(SCRIPTS / "merge_plan.py"), "--workspace", str(workspace), "--skill-dir", skill_dir, "--no-grouping"])
    assert result.returncode == 0, result.stderr
    plan = json.loads((workspace / "merge_plan.json").read_text(encoding="utf-8"))
    subgroups = [item for batch in plan["merge_groups"] for item in batch["subgroups"]]
    assert [sorted(group["members"]) for group in subgroups] == [["shard_01/concept/one.md", "shard_02/concept/two.md"]]


def subprocess_run(command):
    return subprocess.run(command, capture_output=True, text=True, check=False)


def test_thirty_thousand_documents_pack_without_pairwise_comparison():
    docs = entries(30_000)
    tokens = {entry["id"]: entry["tokens"] for entry in docs}
    plan = {"buckets": [{"name": f"B{number // 100}", "documents": [entry["id"] for entry in docs[number : number + 100]]} for number in range(0, 30_000, 100)], "related": []}
    started = time.monotonic()
    nodes = planning.pack_nodes(plan, tokens, 60_000)
    elapsed = time.monotonic() - started
    assert len(nodes) == 600  # 100 documents of 700 tokens fill 70,000: a full node and a 10,500-token tail per bucket
    assert sum(node["tokens"] for node in nodes) == 30_000 * 700
    assert elapsed < 5.0, elapsed
