# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Source clustering: every source document is grouped by topic before sharding."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from pydantic import ValidationError
from vikingbot.compile.models import CompileFailure, CompileLimits
from vikingbot.compile.ops import reduce as reduce_op
from vikingbot.compile.page_plan import (
    HEAD_CHARS,
    PLAN_BATCH,
    SourcePlan,
    TopicCluster,
    describe_documents,
    plan_clusters,
    plan_digest,
    shard_clusters,
    split_oversize_clusters,
)
from vikingbot.compile.results import Document, Group

R = "viking://resources/bench"


def cluster(topic, *documents):
    return {"topic": topic, "documents": list(documents)}


def asked(seen, *replies):
    """Return a planning callable that records each request and answers with the next reply."""

    async def ask(stage, system, data, schema, validate=None):
        seen.append(data)
        reply = schema.model_validate({"clusters": replies[len(seen) - 1]})
        if validate is not None:
            validate(reply)
        return reply

    return ask


async def test_documents_are_described_from_l0_then_l1_then_the_file_head():
    files = {
        f"{R}/a/one.md": "# A\n",
        f"{R}/a/.abstract.md": "L0 of A.",
        f"{R}/a/.overview.md": "L1 must not be read",
        f"{R}/b/.overview.md": "L1" * 1000,
    }
    client = SimpleNamespace(read_raw=AsyncMock(side_effect=lambda uri, limit=-1: files[uri]))
    described = await describe_documents(client, [f"{R}/a/one.md", f"{R}/b/x.md"], concurrency=2)
    assert described[f"{R}/a"]["abstract"] == "L0 of A."
    assert described[f"{R}/a"]["overview"] == ""
    assert described[f"{R}/a"]["title"] == "A"
    assert described[f"{R}/b"]["overview"] == ("L1" * 1000)[:HEAD_CHARS]
    reads = [call.args[0] for call in client.read_raw.await_args_list]
    assert f"{R}/a/.overview.md" not in reads
    with pytest.raises(CompileFailure):
        await describe_documents(client, [f"{R}/missing.md"], concurrency=1)


async def test_a_document_title_comes_from_its_source_file_not_its_abstract():
    files = {
        f"{R}/c/one.md": "Real document title\nBody.\n",
        f"{R}/c/.abstract.md": "---\ndirectory: x\n---\n\nThis directory contains prose.\n",
    }
    client = SimpleNamespace(read_raw=AsyncMock(side_effect=lambda uri, limit=-1: files[uri]))
    described = await describe_documents(client, [f"{R}/c/one.md"], concurrency=1)
    assert described[f"{R}/c"]["title"] == "Real document title"
    assert described[f"{R}/c"]["abstract"].startswith("---")


async def test_documents_use_input_roots_and_bound_shared_stat_requests():
    files = {f"{R}/a.md": "A", f"{R}/b.md": "B", f"{R}/doc/1.md": "1", f"{R}/doc/2.md": "2"}
    client = SimpleNamespace(
        read_raw=AsyncMock(side_effect=lambda uri, limit=-1: files[uri]),
        stat=AsyncMock(return_value={"size": 1}),
    )
    described = await describe_documents(client, list(files), roots=[R], concurrency=2)
    assert set(described) == {f"{R}/a.md", f"{R}/b.md", f"{R}/doc"}
    reads = [call.args[0] for call in client.read_raw.await_args_list]
    assert f"{R}/a.md/.abstract.md" not in reads and f"{R}/a.md/.overview.md" not in reads
    client = SimpleNamespace(read_raw=AsyncMock(), stat=AsyncMock())
    described = await describe_documents(
        client,
        [f"{R}/a.md"],
        roots=[R],
        concurrency=1,
        heads={f"{R}/a.md": "# A\n"},
        sizes={f"{R}/a.md": 123},
    )
    assert described[f"{R}/a.md"]["title"] == "A" and described[f"{R}/a.md"]["size"] == 123
    assert client.read_raw.await_count == 0 and client.stat.await_count == 0
    assert (await describe_documents(client, [f"{R}/chart.png"], roots=[R], concurrency=1, heads={f"{R}/chart.png": "# Chart\nGMV: 49M"}, sizes={f"{R}/chart.png": 20}))[f"{R}/chart.png"]["title"] == "Chart" and (await describe_documents(client, [f"{R}/chart.png"], roots=[R], concurrency=1, heads={f"{R}/chart.png": "### Image Summary\nGMV: 49M"}, sizes={f"{R}/chart.png": 20}))[f"{R}/chart.png"]["title"] == "chart.png" and client.read_raw.await_count == 0
    client.read_raw.side_effect = FileNotFoundError
    described = await describe_documents(client, [f"{R}/mixed/a.ico", f"{R}/mixed/z.md"], roots=[R], concurrency=1, heads={f"{R}/mixed/a.ico": "# Image\n", f"{R}/mixed/z.md": "# Text\n"}, sizes={f"{R}/mixed/a.ico": 20, f"{R}/mixed/z.md": 10})
    assert described[f"{R}/mixed"]["title"] == "Text" and described[f"{R}/mixed"]["head"] == "# Text" and client.stat.await_count == 0

    files = {f"{R}/doc/{index}.md": "x" for index in range(32)}
    active = peak = 0

    async def stat(uri):
        nonlocal active, peak
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(0)
        active -= 1
        return {"size": 1}

    client = SimpleNamespace(
        read_raw=AsyncMock(side_effect=lambda uri, limit=-1: files[uri]), stat=stat
    )
    await describe_documents(client, list(files), roots=[R], concurrency=2)
    assert peak <= 2


async def test_deleted_documents_are_described_as_notices_without_reading_sources():
    live = {f"{R}/a/one.md": "# A\n"}
    client = SimpleNamespace(
        read_raw=AsyncMock(side_effect=lambda uri, limit=-1: live[uri]),
        stat=AsyncMock(return_value={"size": 4}),
    )
    described = await describe_documents(
        client,
        [f"{R}/a/one.md"],
        deleted=[f"{R}/a/two.md", f"{R}/gone/old.md"],
        concurrency=1,
    )
    assert described[f"{R}/a"]["deleted_files"] == [f"{R}/a/two.md"]
    assert described[f"{R}/gone"] == {
        "abstract": "",
        "overview": "",
        "head": "",
        "title": "old",
        "files": 0,
        "size": 0,
        "deleted_files": [f"{R}/gone/old.md"],
    }
    assert all(call.args[0] != f"{R}/gone/old.md" for call in client.read_raw.await_args_list)
    seen = []
    ask = asked(seen, [cluster("Old topic", "d1")])
    plan = await plan_clusters(ask, {f"{R}/gone": described[f"{R}/gone"]})
    assert [c.documents for c in plan.clusters] == [[f"{R}/gone"]]
    assert seen[0]["documents"]["d1"]["deleted_files"] == [f"{R}/gone/old.md"]


async def test_plan_clusters_assigns_every_document_and_merges_same_topic():
    seen = []
    # Sorted by ID: d0, d2, d3, only/d1.
    docs = {f"{R}/d0": {}, f"{R}/only/d1": {}, f"{R}/d2": {}, f"{R}/d3": {}}
    # The second batch leaves d2 (only/d1) out once, then assigns it to topic A (case-insensitive).
    ask = asked(
        seen,
        [cluster("Topic A", "d1"), cluster("Topic B", "d2")],
        [cluster("Topic C", "d1")],
        [cluster("topic a", "d2")],
    )
    plan = await plan_clusters(ask, docs, batch_size=2)
    assert [(c.topic, c.documents) for c in plan.clusters] == [
        ("Topic A", [f"{R}/d0", f"{R}/only/d1"]),
        ("Topic B", [f"{R}/d2"]),
        ("Topic C", [f"{R}/d3"]),
    ]
    assert seen[2]["existing_topics"] == ["Topic A", "Topic B", "Topic C"]
    assert plan_digest(["a"], {"a": {}}) == plan_digest(["a"], {"a": {}})
    with pytest.raises(ValidationError):
        SourcePlan.model_validate({"clusters": [cluster("   ", "d1")]})


def test_shards_keep_a_cluster_whole_and_share_cluster_id_when_split():
    clusters = [
        TopicCluster(topic="X", documents=["a", "b", "c"]),
        TopicCluster(topic="Y", documents=["d"]),
    ]
    shards = shard_clusters(clusters, {"a": 30, "b": 30, "c": 5, "d": 20}, max_chars=40)
    assert [[(c["topic"], c["documents"]) for c in shard] for shard in shards] == [
        [("X", ["a"])],
        [("X", ["b", "c"])],
        [("Y", ["d"])],
    ]
    assert all("part" not in c and "parts" not in c for shard in shards for c in shard)
    assert shards[0][0]["cluster_id"] == shards[1][0]["cluster_id"]
    assert shards[0][0]["cluster_id"] != shards[2][0]["cluster_id"]


async def test_an_oversize_cluster_is_split_and_a_cluster_within_budget_is_kept():
    docs = {f"{R}/big/{i}": {"size": 10_000} for i in range(3)}
    whole = SourcePlan.model_validate({"clusters": [cluster("Big", *docs)]})
    ask = asked([], [cluster("Big Part A", "d1", "d2")], [cluster("Big Part B", "d3")])
    split = await split_oversize_clusters(ask, whole, docs, budget=28_000)
    assert [c.topic for c in split.clusters] == ["Big Part A", "Big Part B"]

    async def never(*args):
        raise AssertionError("a cluster within the budget is not split again")

    assert await split_oversize_clusters(never, split, docs, budget=28_000) == split


async def test_cluster_split_bounds_the_catalog_across_planning_batches():
    docs = {f"{R}/doc-{i}": {"size": 1000} for i in range(PLAN_BATCH + 1)}
    whole = SourcePlan.model_validate({"clusters": [cluster("Big", *docs)]})
    seen = []
    ask = asked(seen, [cluster("Big", *list(docs)[:PLAN_BATCH])])
    split = await split_oversize_clusters(ask, whole, docs)
    assert list(split.assignment) == list(docs)
    assert len(seen[0]["documents"]) == len(seen[0]["cluster"]["documents"]) == PLAN_BATCH


async def test_a_large_group_is_merged_in_batches_without_a_source_list():
    drafts = [Document("t.md", f"d{i}.md", [f"r{i}"], "") for i in range(6)]
    calls = []

    async def generate(name, instructions, data, refs, *, stage):
        calls.append((name, len(data["documents"]), "inputs" in data))
        return [Document("t.md", f"m-{name}.md", list(refs), "")]

    runtime = SimpleNamespace(
        contract=SimpleNamespace(reduce=SimpleNamespace(instructions="merge")),
        profile=SimpleNamespace(map=["a"]),
        limits=CompileLimits(merge_batch_tokens=12, merge_concurrency=1),
        files=SimpleNamespace(sandbox=SimpleNamespace(read_file=AsyncMock(return_value="x" * 12))),
        evidence={},
        status={},
        failures=["Unrelated worker failed"],
        generate=generate,
    )
    single = [Document("s.md", "s.md", ["s0"], "")]
    node = SimpleNamespace(name="r", task="reduce")
    outputs = await reduce_op.run(runtime, node, [Group("g", single, []), Group("h", drafts, [])])
    assert calls == [("r-h-l0-b0", 4, False), ("r-h-l0-b1", 2, False), ("r-h", 2, False)]
    assert [doc.source_refs for doc in outputs] == [["s0"], ["r0", "r1", "r2", "r3", "r4", "r5"]]

    stable_calls = []

    async def keep_separate(name, instructions, data, refs, *, stage):
        assert "-l0-" in name
        stable_calls.append(name)
        return [Document(**item) for item in data["documents"]]

    runtime.generate = keep_separate
    outputs = await reduce_op.run(
        runtime, node, [Group("h", drafts, ["viking://resources/wiki/old.md"])]
    )
    assert outputs == drafts
    assert len(stable_calls) == 2
    assert runtime.failures == ["Unrelated worker failed"]


async def test_page_planning_assigns_documents_in_batches_of_the_configured_size():
    calls = []

    async def ask(stage, system, data, schema):
        calls.append(list(data["documents"]))
        return schema.model_validate(
            {
                "pages": [
                    {
                        "path": f"p{len(calls)}.md",
                        "title": "P",
                        "type": "concept",
                        "documents": list(data["documents"]),
                    }
                ]
            }
        )

    documents = {
        f"d{n}": {"id": f"u{n}.md", "abstract": "a", "overview": "", "head": "h", "title": "T"}
        for n in range(5)
    }
    plan = await plan_pages(ask, documents, batch_size=2)

    assert [len(batch) for batch in calls] == [2, 2, 1]
    assert sorted(page.path for page in plan.pages) == ["p1.md", "p2.md", "p3.md"]
