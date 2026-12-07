# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Event
from unittest.mock import Mock

import pytest

from openviking.storage.collection_schemas import CollectionSchemas
from openviking.storage.expr import And, Eq, PathScope
from openviking.storage.vectordb import engine
from openviking.storage.vectordb_adapters.local_adapter import LocalCollectionAdapter

ACCOUNT = "account"
ROOT = "viking://resources/root"
CHILD = f"{ROOT}/child"
OTHER = "viking://resources/other"
VECTOR = [1.0, 0.0, 0.0, 0.0]

pytestmark = pytest.mark.skipif(
    not hasattr(engine, "ItemCatalog"),
    reason="requires the native Item Search engine",
)


@pytest.fixture(params=[0.0, 0.4], ids=["flat", "flat_hybrid"])
def adapter(tmp_path, request):
    adapter = LocalCollectionAdapter("context", str(tmp_path), "default")
    adapter.create_collection(
        "context",
        CollectionSchemas.context_collection("context", len(VECTOR)),
        distance="cosine",
        sparse_weight=request.param,
        index_name="default",
    )
    try:
        yield adapter
    finally:
        adapter.close()


def declaration(adapter, uri, uuid, attrs=(), account=ACCOUNT):
    return adapter.catalog_execute(
        {
            "op": "declare_item",
            "scope": account,
            "uri": uri,
            "item_uuids": [uuid],
            "item_attrs": list(attrs),
        }
    )


def record(id, uri, account=ACCOUNT):
    return {
        "id": id,
        "uri": uri,
        "account_id": account,
        "vector": VECTOR,
        "sparse_vector": {"term": 0.5},
    }


def groups(adapter, account=ACCOUNT, **options):
    return adapter.search_item_groups(
        query_vector=VECTOR,
        filter=Eq("account_id", account),
        **options,
    )["groups"]


@pytest.mark.parametrize(
    "declares_source", [True, False], ids=["declared_root", "member_directory"]
)
def test_ordinary_search_reads_a_complete_item_move(adapter, monkeypatch, declares_source):
    source, target, control = f"{CHILD}/one", f"{OTHER}/one", f"{ROOT}/control"
    declaration(adapter, CHILD if declares_source else ROOT, "moving")
    adapter.upsert([record("source", source), record("control", control)])
    index = adapter.get_collection()._Collection__collection.indexes.get("default")
    upsert = index.upsert_data
    deleted, finish, reading = Event(), Event(), Event()

    def pause_after_delete(deltas):
        deleted.set()
        assert finish.wait(5)
        return upsert(deltas)

    def query():
        reading.set()
        hits = adapter.query(query_vector=VECTOR, filter=Eq("account_id", ACCOUNT))
        return {hit["uri"] for hit in hits}

    assert query() == {source, control}
    reading.clear()
    monkeypatch.setattr(index, "upsert_data", pause_after_delete)
    with ThreadPoolExecutor(2) as executor:
        move = executor.submit(
            adapter.catalog_execute,
            {
                "op": "move_subtree",
                "scope": ACCOUNT,
                "from_uri": CHILD,
                "to_uri": OTHER,
                "delete_ids": ["source"],
                "target_records": [record("target", target)],
            },
        )
        try:
            assert deleted.wait(5)
            reader = executor.submit(query)
            assert reading.wait(5)
            with pytest.raises(TimeoutError):
                reader.result(timeout=0.1)
        finally:
            finish.set()
        move.result(timeout=5)
        assert reader.result(timeout=5) == {target, control}


@pytest.mark.parametrize("changed_id", ["source", "target"])
def test_item_move_refreshes_prepared_deltas_after_concurrent_write(
    adapter, monkeypatch, changed_id
):
    source = f"{CHILD}/one.md"
    target = f"{OTHER}/one.md"
    changed = f"{OTHER}/renamed-in-store.md"
    declaration(adapter, CHILD, "moving")
    adapter.upsert([record("source", source), record("target", target)])
    local = adapter.get_collection()._Collection__collection
    prepare = local._prepare_item_move_batch
    ready, proceed = Event(), Event()
    preparations = []

    def prepare_while_writing(*args, **kwargs):
        result = prepare(*args, **kwargs)
        ((_, deletes, upserts),) = result[0]
        preparations.append((deletes.deletes[0], upserts.upserts[0]))
        if len(preparations) == 1:
            ready.set()
            assert proceed.wait(5)
        return result

    monkeypatch.setattr(local, "_prepare_item_move_batch", prepare_while_writing)
    with ThreadPoolExecutor() as executor:
        move = executor.submit(
            adapter.catalog_execute,
            {
                "op": "move_subtree",
                "scope": ACCOUNT,
                "from_uri": CHILD,
                "to_uri": OTHER,
                "delete_ids": ["source"],
                "target_records": [record("target", target)],
            },
        )
        try:
            assert ready.wait(5)
            adapter.upsert([record(changed_id, changed)])
        finally:
            proceed.set()
        move.result(timeout=5)
    assert len(preparations) == 2
    first_delete, first_upsert = preparations[0]
    final_delete, final_upsert = preparations[1]
    assert (first_delete is final_delete) == (changed_id == "target")
    assert first_upsert is final_upsert
    assert adapter.query(query_vector=VECTOR, filter=PathScope("uri", changed, depth=0)) == []
    assert groups(adapter)[0]["candidate_members_uri"] == [target]


def test_item_search_opens_ordinary_snapshot_and_keeps_declarations_across_rebuild(
    adapter, tmp_path, monkeypatch
):
    root_members = [f"{ROOT}/file.md", f"{CHILD}/file.md"]
    adapter.upsert(
        [
            record("parent", root_members[0]),
            record("child", root_members[1]),
            record("foreign", f"{CHILD}/foreign.md", "other_account"),
        ]
    )
    ordinary = adapter.query(query_vector=VECTOR, filter=Eq("account_id", ACCOUNT), limit=10)
    metadata = adapter.get_collection().get_index_meta_data("default")
    adapter.close()  # This snapshot has the ordinary schema and no declaration keys.
    assert {hit["id"] for hit in ordinary} == {"parent", "child"}
    assert (
        adapter.query(query_vector=VECTOR, filter=Eq("account_id", ACCOUNT), limit=10) == ordinary
    )
    assert groups(adapter) == []

    assert declaration(adapter, ROOT, "root-id", ["project=A"])["item_uuid"] == "root-id"
    declaration(adapter, CHILD, "child-id", ["project=B"])
    declaration(adapter, ROOT, "foreign-id", account="other_account")

    local = adapter.get_collection()._Collection__collection
    forbid_fetch = Mock(side_effect=AssertionError("grouping must use native URI postings"))
    with monkeypatch.context() as patch:
        patch.setattr(type(local.store_mgr), "fetch_cands_fields", forbid_fetch)
        patch.setattr(type(local.store_mgr), "fetch_cands_data", forbid_fetch)
        expected = groups(adapter, aggregation="sum")
    assert [
        (g["entity_id"], g["entity_attrs"], g["entity_score"], g["candidate_members_count"])
        for g in expected
    ] == [("root-id", ["project=A"], 2.0, 2), ("child-id", ["project=B"], 1.0, 1)]
    assert set(expected[0]["candidate_members_uri"]) == set(root_members)
    assert groups(adapter, "other_account")[0]["entity_id"] == "foreign-id"
    ordinary_hybrid = adapter.query(
        query_vector=VECTOR,
        sparse_query_vector={"term": 1.0},
        filter=Eq("account_id", ACCOUNT),
    )
    item_hybrid = groups(adapter, aggregation="sum", sparse_query_vector={"term": 1.0})
    assert item_hybrid[0]["entity_score"] == pytest.approx(
        sum(hit["_score"] for hit in ordinary_hybrid)
    )
    assert (tmp_path / "context" / "store" / "CURRENT").is_file()
    assert not (tmp_path / "context" / "catalog").exists()

    collection = adapter.get_collection()
    collection.update_index("default", scalar_index=metadata["ScalarIndex"])
    assert groups(adapter, aggregation="sum") == expected
    collection.drop_index("default")
    collection.create_index("default", metadata)
    assert groups(adapter, aggregation="sum") == expected
    del local, collection
    adapter.close()
    assert groups(adapter, aggregation="sum") == expected
    assert declaration(adapter, ROOT, "retry-id", ["project=A"])["item_uuid"] == "root-id"
    with pytest.raises(ValueError, match="cannot change"):
        declaration(adapter, ROOT, "retry-id", ["project=changed"])


def test_item_search_preserves_member_uris_from_older_indexes(adapter):
    declaration(adapter, ROOT, "root-id")
    modern_uri = f"{ROOT}/modern.md"
    legacy_uri = f"{ROOT}/legacy.md"
    adapter.upsert([record("modern", modern_uri)])
    assert groups(adapter)[0]["candidate_members_uri"] == [modern_uri]

    # Earlier indexes can contain the full URI instead of the encoded path.
    adapter.get_collection().upsert_data([record("legacy", legacy_uri)])
    assert set(groups(adapter)[0]["candidate_members_uri"]) == {modern_uri, legacy_uri}

    adapter.close()
    assert set(groups(adapter)[0]["candidate_members_uri"]) == {modern_uri, legacy_uri}


def test_item_search_keeps_semicolon_in_member_uri_after_update_and_rebuild(adapter):
    original_uri = f"{ROOT}/clip;cut.md"
    updated_uri = f"{ROOT}/clip;edited.md"
    declaration(adapter, ROOT, "root-id")
    adapter.upsert([record("clip", original_uri)])
    assert groups(adapter)[0]["candidate_members_uri"] == [original_uri]

    adapter.upsert([record("clip", updated_uri)])
    assert groups(adapter)[0]["candidate_members_uri"] == [updated_uri]
    assert (
        adapter.query(
            query_vector=VECTOR,
            filter=And([Eq("account_id", ACCOUNT), PathScope("uri", original_uri, depth=0)]),
        )
        == []
    )

    collection = adapter.get_collection()
    metadata = collection.get_index_meta_data("default")
    collection.update_index("default", scalar_index=metadata["ScalarIndex"])
    assert groups(adapter)[0]["candidate_members_uri"] == [updated_uri]


def prepare_move_receipt(adapter, paths):
    receipt = {**paths, "operation_id": "test-move"}
    adapter.catalog_execute({**receipt, "op": "begin_move", "is_dir": True})
    adapter.catalog_execute(
        {**receipt, "op": "stage_move", "files": [], "directories": [], "source_entries": {}}
    )
    return receipt["operation_id"]


@pytest.mark.parametrize("receipt", [False, True], ids=["index_only", "file_receipt"])
@pytest.mark.parametrize("commit", [False, True], ids=["before_commit", "after_commit"])
def test_item_move_handles_a_failed_store_acknowledgment(adapter, monkeypatch, receipt, commit):
    source, target = f"{CHILD}/doc.md", f"{OTHER}/doc.md"
    control = f"{ROOT}/control.md"
    declaration(adapter, CHILD, "moving", ["asset=one"])
    adapter.upsert([record("source", source)])
    adapter.close()  # Establish a pre-move checkpoint.
    execute = engine.ItemCatalog.execute

    def interrupt(self, request, *args):
        if json.loads(request)["op"] != "move_subtree":
            return execute(self, request, *args)
        if commit:
            execute(self, request, *args)
        raise OSError("Store acknowledgment failed")

    request = {
        "op": "move_subtree",
        "scope": ACCOUNT,
        "from_uri": CHILD,
        "to_uri": OTHER,
        "delete_ids": ["source"],
        "target_records": [record("target", target)],
    }
    if receipt:
        paths = {key: request[key] for key in ("scope", "from_uri", "to_uri")}
        request["operation_id"] = prepare_move_receipt(adapter, paths)
    with monkeypatch.context() as patch:
        patch.setattr(engine.ItemCatalog, "execute", interrupt)
        with pytest.raises(OSError, match="acknowledgment failed"):
            adapter.catalog_execute(request)

    expected = target if commit else source
    adapter.upsert([record("control", control)])
    for reclose in (False, True):
        if reclose:
            adapter.close()
        assert {row["uri"] for row in adapter.query(query_vector=VECTOR)} == {control, expected}
        (hit,) = groups(adapter, aggregation="sum")
        assert hit["entity_id"] == "moving"
        assert hit["entity_attrs"] == ["asset=one"]
        assert hit["candidate_members_uri"] == [expected]


def test_failed_item_creation_deletes_root_missing_from_catalog_cache(adapter):
    lookup = {"op": "declare_item", "scope": ACCOUNT, "uri": ROOT}
    assert adapter.catalog_execute(lookup) == {}
    collection = adapter.get_collection()._Collection__collection
    store = collection.store_mgr.storage.storage_engine
    committed = json.loads(
        engine.ItemCatalog(store).execute(json.dumps({**lookup, "item_uuids": ["failed-create"]}))
    )
    assert committed["item_uuid"] == "failed-create"
    del store
    assert adapter.catalog_execute(lookup) == {}

    adapter.catalog_execute({**lookup, "op": "delete_subtree", "failed_create": True})
    adapter.close()
    assert adapter.catalog_execute(lookup) == {}


def test_failed_live_rebuild_keeps_move_replayable(adapter, monkeypatch):
    target = f"{ROOT}/renamed"
    declaration(adapter, ROOT, "parent")
    declaration(adapter, CHILD, "child", ["asset=one"])
    source_row = record("source", f"{CHILD}/doc")
    target_row = record("target", f"{target}/doc")
    adapter.upsert([source_row, record("obsolete", f"{target}/obsolete")])
    adapter.close()  # Start from a complete pre-move snapshot.
    local = adapter.get_collection()._Collection__collection
    paths = {"scope": ACCOUNT, "from_uri": CHILD, "to_uri": target}
    operation_id = prepare_move_receipt(adapter, paths)

    with monkeypatch.context() as patch:
        patch.setattr(engine.IndexEngine, "delete_data", lambda *args: -1)
        patch.setattr(local, "_new_index", Mock(side_effect=OSError("rebuild unavailable")))
        with pytest.raises(OSError, match="rebuild unavailable"):
            adapter.catalog_execute(
                {
                    "op": "move_subtree",
                    **paths,
                    "delete_ids": ["source", "obsolete"],
                    "target_records": [target_row],
                    "operation_id": operation_id,
                }
            )

    # No partial checkpoint or write can overtake the unapplied batch.
    assert local.flush_all_indexes() == 0
    with pytest.raises(RuntimeError, match="Store manager"):
        groups(adapter)
    with pytest.raises(RuntimeError, match="Store manager"):
        adapter.upsert([record("later", f"{ROOT}/other")])
    adapter.close()
    hits = groups(adapter, aggregation="sum")
    assert {g["entity_id"] for g in hits} == {"parent", "child"}
    for hit in hits:
        assert hit["candidate_members_uri"] == [target_row["uri"]]
        assert (hit["candidate_members_count"], hit["entity_score"]) == (1, 1.0)
    assert (
        adapter.catalog_execute({"op": "pending_move", **paths})["pending_cleanup"]["operation_id"]
        == operation_id
    )


def test_item_catalog_moves_declarations_in_account_scope(adapter):
    declaration(adapter, ROOT, "root-id")
    declaration(adapter, CHILD, "child-id")
    declaration(adapter, ROOT, "other-id", account="other_account")

    request = {"scope": ACCOUNT, "from_uri": ROOT, "to_uri": OTHER}
    assert adapter.catalog_execute({"op": "validate_move", **request})["has_items"]
    adapter.catalog_execute({"op": "move_subtree", **request})
    assert (
        adapter.catalog_execute({"op": "declare_item", "scope": ACCOUNT, "uri": f"{OTHER}/child"})[
            "item_uuid"
        ]
        == "child-id"
    )
    assert adapter.catalog_execute({"op": "declare_item", "scope": ACCOUNT, "uri": ROOT}) == {}
    adapter.close()
    assert (
        adapter.catalog_execute({"op": "declare_item", "scope": ACCOUNT, "uri": f"{OTHER}/child"})[
            "item_uuid"
        ]
        == "child-id"
    )

    adapter.catalog_execute({"op": "delete_subtree", "scope": ACCOUNT, "uri": OTHER})
    adapter.close()
    assert adapter.catalog_execute({"op": "declare_item", "scope": ACCOUNT, "uri": OTHER}) == {}
    assert (
        adapter.catalog_execute({"op": "declare_item", "scope": "other_account", "uri": ROOT})[
            "item_uuid"
        ]
        == "other-id"
    )


def test_item_projection_tracks_swap_deletes_and_uri_updates_under_concurrent_reads(adapter):
    declaration(adapter, ROOT, "root-id")
    declaration(adapter, OTHER, "other-id")
    fixed = {ROOT: f"{ROOT}/fixed.md", OTHER: f"{OTHER}/fixed.md"}
    adapter.upsert(
        [
            record("noise", "viking://resources/unowned/noise.md"),
            record("fixed-root", fixed[ROOT]),
            record("fixed-other", fixed[OTHER]),
            record("moving", f"{ROOT}/moving.md"),
        ]
    )
    assert sum(group["candidate_members_count"] for group in groups(adapter)) == 3
    launched = Barrier(3)

    def write():
        collection = adapter.get_collection()
        launched.wait(timeout=5)
        for i in range(60):
            target = ROOT if i % 2 else OTHER
            adapter.upsert([record("moving", f"{target}/moving.md")])
            # Swap-delete a row before the moving candidate's dense slot.
            collection.delete_data(["noise"])
            adapter.upsert([record("noise", "viking://resources/unowned/noise.md")])
            if i % 10 == 0:
                empty = f"{OTHER}/empty"
                declaration(adapter, empty, f"empty-{i}", ["empty=yes"])
                adapter.catalog_execute({"op": "delete_subtree", "scope": ACCOUNT, "uri": empty})
            if i == 30:
                meta = collection.get_index_meta_data("default")
                collection.update_index("default", scalar_index=meta["ScalarIndex"])

    def read():
        launched.wait(timeout=5)
        for _ in range(60):
            result = groups(adapter, aggregation="sum")
            assert {group["entity_uri"] for group in result} == {ROOT, OTHER}
            assert sum(group["candidate_members_count"] for group in result) == 3
            for group in result:
                root = group["entity_uri"]
                members = group["candidate_members_uri"]
                assert set(members) in ({fixed[root]}, {fixed[root], f"{root}/moving.md"})
                assert group["candidate_members_count"] == len(members)
                assert group["entity_score"] == pytest.approx(len(members))

    with ThreadPoolExecutor(max_workers=3) as workers:
        futures = [workers.submit(write), workers.submit(read), workers.submit(read)]
        for future in futures:
            future.result(timeout=30)
