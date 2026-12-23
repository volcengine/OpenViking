# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Page planning: every source document is assigned to one Wiki page before sharding."""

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
    Page,
    PagePlan,
    describe_documents,
    plan_digest,
    plan_pages,
    shard_pages,
    split_oversize_pages,
)
from vikingbot.compile.results import Document, Group

R = "viking://resources/bench"


def page(path, *documents):
    return {"path": path, "title": path, "documents": list(documents)}


def asked(seen, *replies):
    """Return a planning callable that records each request and answers with the next reply."""

    async def ask(stage, system, data, schema, validate=None):
        seen.append(data)
        reply = schema.model_validate({"pages": replies[len(seen) - 1]})
        if validate is not None:
            validate(reply)
        return reply

    return ask


DIRECTORY_RULE = "engineering/release: publishing images\nmodel/serving: faults of the serving path"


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
    ask = asked(seen, [page("old.md", "d1")])
    plan = await plan_pages(ask, {f"{R}/gone": described[f"{R}/gone"]})
    assert [p.documents for p in plan.pages] == [[f"{R}/gone"]]
    assert seen[0]["documents"]["d1"]["deleted_files"] == [f"{R}/gone/old.md"]


async def test_plan_assigns_every_document_and_joins_pages_of_one_path():
    seen = []
    # Sorted by ID: d0, d2, only/d1, d3. The folder that holds one document names it.
    docs = {f"{R}/d0": {}, f"{R}/only/d1": {}, f"{R}/d2": {}, f"{R}/d3": {}}
    # The second batch leaves d4 out once, then names it by its folder.
    ask = asked(
        seen,
        [page("a.md", "d1"), page("b.md", "d2")],
        [page("c.md", "d1")],
        [page("A.md", "d2")],
    )
    plan = await plan_pages(ask, docs, batch_size=2)
    assert [(p.path, p.documents) for p in plan.pages] == [
        ("a.md", [f"{R}/d0", f"{R}/only/d1"]),
        ("b.md", [f"{R}/d2"]),
        ("c.md", [f"{R}/d3"]),
    ]
    assert [p["path"] for p in seen[2]["existing_pages"]] == [
        "a.md",
        "b.md",
        "c.md",
    ]
    with pytest.raises(ValidationError):
        PagePlan.model_validate({"pages": [page("../a.md", "d1")]})


async def test_a_directory_rule_is_handed_to_the_planner_as_written():
    docs = {f"{R}/d1": {}, f"{R}/d2": {}}
    seen = []

    async def ask(stage, system, data, schema, validate=None):
        seen.append((system, data))
        return schema.model_validate(
            {"pages": [page("engineering/release/a.md", "d1"), page("model/serving/b.md", "d2")]}
        )

    await plan_pages(ask, docs)
    assert "directory_rule" not in seen[0][1] and "<name>.md" in seen[0][0]
    # Without a directory description a subject's path is a file name.
    with pytest.raises(ValueError, match="without a directory"):
        await plan_pages(asked([], [page("entity/a.md", "d1")]), docs)
    plan = await plan_pages(ask, docs, directory_rule=DIRECTORY_RULE)
    system, data = seen[1]
    assert data["directory_rule"] == DIRECTORY_RULE
    assert "<directory>/<name>.md" in system and "<type>/<name>.md" not in system
    assert [p.path for p in plan.pages] == ["engineering/release/a.md", "model/serving/b.md"]
    assert plan_digest([], {}, DIRECTORY_RULE) != plan_digest([], {})


def test_shards_keep_a_page_whole_and_split_one_over_budget():
    pages = [
        Page(path="x.md", title="X", documents=["a", "b", "c"]),
        Page(path="y.md", title="Y", documents=["d"]),
    ]
    shards = shard_pages(pages, {"a": 30, "b": 30, "c": 5, "d": 20}, max_chars=40)
    assert [[(p["path"], p["part"]) for p in shard] for shard in shards] == [
        [("x.md", 1)],
        [("x.md", 2)],
        [("y.md", 1)],
    ]


async def test_an_oversize_page_is_split_and_a_page_within_budget_is_kept():
    # Three documents of 10,000 exceed the budget together; two of them stay within it.
    docs = {f"{R}/big/{i}": {"size": 10_000} for i in range(3)}
    whole = PagePlan.model_validate({"pages": [page("entity/big.md", *docs)]})
    ask = asked([], [page("entity/big/a.md", "d1", "d2")], [page("entity/big/b.md", "d3")])
    split = await split_oversize_pages(ask, whole, docs, budget=28_000)
    assert [p.path for p in split.pages] == ["entity/big/a.md", "entity/big/b.md"]

    async def never(*args):
        raise AssertionError("a page within the budget is not planned again")

    assert await split_oversize_pages(never, split, docs, budget=28_000) == split

    # Under a directory rule a part keeps the directory of the page it splits.
    scoped = PagePlan.model_validate({"pages": [page("engineering/release/big.md", *docs)]})
    ask = asked([], [page("model/a.md", "d1", "d2")], [page("engineering/release/b.md", "d3")])
    split = await split_oversize_pages(
        ask, scoped, docs, budget=28_000, directory_rule=DIRECTORY_RULE
    )
    assert [p.path for p in split.pages] == ["engineering/release/a.md", "engineering/release/b.md"]


async def test_page_split_bounds_the_catalog_across_planning_batches():
    docs = {f"{R}/doc-{i}": {"size": 1000} for i in range(PLAN_BATCH + 1)}
    whole = PagePlan.model_validate({"pages": [page("entity/big.md", *docs)]})
    seen = []
    ask = asked(seen, [page("entity/big.md", *list(docs)[:PLAN_BATCH])])
    split = await split_oversize_pages(ask, whole, docs)
    assert list(split.assignment) == list(docs)
    assert len(seen[0]["documents"]) == len(seen[0]["page"]["documents"]) == PLAN_BATCH


async def test_a_large_group_is_merged_in_batches_without_a_source_list():
    drafts = [Document("t.md", f"d{i}.md", [f"r{i}"], "") for i in range(6)]
    calls = []

    async def generate(name, instructions, data, refs, *, stage):
        calls.append((name, len(data["documents"]), "inputs" in data))
        return [Document("t.md", f"m-{name}.md", list(refs), "")]

    runtime = SimpleNamespace(
        contract=SimpleNamespace(reduce=SimpleNamespace(instructions="merge")),
        profile=SimpleNamespace(map=["a"]),
        limits=CompileLimits(merge_batch_size=4, merge_concurrency=1),
        evidence={},
        status={},
        failures=["Unrelated worker failed"],
        generate=generate,
    )
    single = [Document("s.md", "s.md", ["s0"], "")]
    node = SimpleNamespace(name="r", task="reduce")
    outputs = await reduce_op.run(runtime, node, [Group("g", single, []), Group("h", drafts, [])])
    # One draft is a finished page; six are merged four and two, then once more.
    assert calls == [("r-h-l0-b0", 4, False), ("r-h-l0-b1", 2, False), ("r-h", 2, False)]
    assert [doc.source_refs for doc in outputs] == [["s0"], ["r0", "r1", "r2", "r3", "r4", "r5"]]

    async def keep_separate(name, instructions, data, refs, *, stage):
        assert "-l0-" in name
        return [Document(**item) for item in data["documents"]]

    runtime.generate = keep_separate
    outputs = await reduce_op.run(runtime, node, [Group("h", drafts, [])])
    assert outputs == drafts
