from types import SimpleNamespace
from unittest.mock import ANY, AsyncMock

import pytest

from openviking.storage.resource_diff import IndexState
from openviking.storage.resource_rnfv import (
    RequestIntent,
    VectorIndexSnapshot,
    VectorRecordSnapshot,
)


def _record(record_id: str, uri: str, relative_path: str, level: int, md5: str):
    return VectorRecordSnapshot(
        record_id=record_id,
        uri=uri,
        relative_path=relative_path,
        level=level,
        fields={"md5": md5},
    )


def test_rfv_resolver_skips_complete_file_and_marks_changed_or_forced_file_stale():
    from openviking.storage.resource_rfv import (
        RFVEntry,
        RFVFormalSnapshot,
        RFVSnapshot,
        resolve_rfv_state,
    )

    root = "viking://resources/demo"
    record = _record("readme-l2", f"{root}/README.md", "README.md", 2, "same")
    formal = RFVFormalSnapshot(
        entries={
            "": RFVEntry(uri=root, relative_path="", is_dir=True),
            "README.md": RFVEntry(
                uri=f"{root}/README.md",
                relative_path="README.md",
                is_dir=False,
                level_md5s={2: "same"},
            ),
        }
    )
    vectors = VectorIndexSnapshot(
        records_by_id={record.record_id: record},
        projected_fields=frozenset({"id", "uri", "level", "md5"}),
    )

    normal = resolve_rfv_state(RFVSnapshot(RequestIntent(root, "vectors_only"), formal, vectors))
    assert normal.entries["README.md"].content_state.value == "unchanged"
    assert normal.entries["README.md"].index_state == IndexState.COMPLETE
    assert normal.entries["README.md"].level_states == {2: IndexState.COMPLETE}

    changed_formal = RFVFormalSnapshot(
        entries={
            **formal.entries,
            "README.md": RFVEntry(
                uri=f"{root}/README.md",
                relative_path="README.md",
                is_dir=False,
                level_md5s={2: "changed"},
            ),
        }
    )
    changed = resolve_rfv_state(
        RFVSnapshot(RequestIntent(root, "vectors_only"), changed_formal, vectors)
    )
    assert changed.entries["README.md"].index_state == IndexState.STALE

    forced = resolve_rfv_state(
        RFVSnapshot(RequestIntent(root, "vectors_only", force=True), formal, vectors)
    )
    assert forced.entries["README.md"].index_state == IndexState.STALE


def test_rfv_resolver_tracks_directory_levels_independently():
    from openviking.storage.resource_rfv import (
        RFVEntry,
        RFVFormalSnapshot,
        RFVSnapshot,
        resolve_rfv_state,
    )

    root = "viking://resources/demo"
    records = {
        "root-l0": _record("root-l0", root, "", 0, "abstract-same"),
        "root-l1": _record("root-l1", root, "", 1, "overview-old"),
    }
    snapshot = RFVSnapshot(
        RequestIntent(root, "vectors_only"),
        RFVFormalSnapshot(
            entries={
                "": RFVEntry(
                    uri=root,
                    relative_path="",
                    is_dir=True,
                    level_md5s={0: "abstract-same", 1: "overview-new"},
                )
            }
        ),
        VectorIndexSnapshot(
            records_by_id=records,
            projected_fields=frozenset({"id", "uri", "level", "md5"}),
        ),
    )

    resolved = resolve_rfv_state(snapshot)
    assert resolved.entries[""].index_state == IndexState.STALE
    assert resolved.entries[""].level_states == {
        0: IndexState.COMPLETE,
        1: IndexState.STALE,
    }


def test_rfv_resolver_marks_missing_and_orphan_records():
    from openviking.storage.resource_rfv import (
        RFVEntry,
        RFVFormalSnapshot,
        RFVSnapshot,
        resolve_rfv_state,
    )

    root = "viking://resources/demo"
    orphan = _record("old-l2", f"{root}/old.md", "old.md", 2, "old")
    snapshot = RFVSnapshot(
        RequestIntent(root, "vectors_only"),
        RFVFormalSnapshot(
            entries={
                "": RFVEntry(uri=root, relative_path="", is_dir=True),
                "new.md": RFVEntry(
                    uri=f"{root}/new.md",
                    relative_path="new.md",
                    is_dir=False,
                    level_md5s={2: "new"},
                ),
            }
        ),
        VectorIndexSnapshot(
            records_by_id={orphan.record_id: orphan},
            projected_fields=frozenset({"id", "uri", "level", "md5"}),
        ),
    )

    resolved = resolve_rfv_state(snapshot)
    assert resolved.entries["new.md"].index_state == IndexState.MISSING
    assert resolved.entries["old.md"].index_state == IndexState.ORPHAN
    assert resolved.entries["old.md"].content_state.value == "absent"


def test_rfv_single_file_semantic_plan_uses_generate_instead_of_file_refresh():
    from openviking.storage.context_update_plan import SemanticAction, build_rfv_context_update_plan
    from openviking.storage.resource_rfv import (
        RFVEntry,
        RFVFormalSnapshot,
        RFVSnapshot,
    )

    uri = "viking://resources/report.md"
    record = _record("report-l2", uri, "", 2, "old")
    snapshot = RFVSnapshot(
        RequestIntent(uri, "semantic_and_vectors"),
        RFVFormalSnapshot({"": RFVEntry(uri, "", False, {2: "new"})}),
        VectorIndexSnapshot(
            {record.record_id: record},
            frozenset({"id", "uri", "level", "md5", "abstract"}),
        ),
        source_contents={(uri, 2): b"new"},
    )

    _, plan = build_rfv_context_update_plan(
        snapshot=snapshot,
        context_type="resource",
        account_id="acc",
    )

    assert plan.file_refresh is None
    assert plan.semantic_plan is not None
    entry = plan.semantic_plan.tree.entries[0]
    assert entry.kind == "file"
    assert entry.semantic_action is SemanticAction.GENERATE
    assert entry.slot(2).record_id == "report-l2"


def test_rfv_missing_directory_sidecar_is_deleted_for_vectors_only_but_repaired_for_semantic():
    from openviking.storage.resource_rfv import (
        RFVEntry,
        RFVFormalSnapshot,
        RFVSnapshot,
        resolve_rfv_state,
    )

    root = "viking://resources/demo"
    l0 = _record("root-l0", root, "", 0, "old")
    formal = RFVFormalSnapshot({"": RFVEntry(root, "", True, {})})
    vectors = VectorIndexSnapshot({l0.record_id: l0}, frozenset({"id", "uri", "level", "md5"}))

    vectors_only = resolve_rfv_state(
        RFVSnapshot(RequestIntent(root, "vectors_only"), formal, vectors)
    )
    semantic = resolve_rfv_state(
        RFVSnapshot(RequestIntent(root, "semantic_and_vectors"), formal, vectors)
    )

    assert vectors_only.entries[""].level_states == {
        0: IndexState.ABSENT,
        1: IndexState.ABSENT,
    }
    assert semantic.entries[""].level_states == {
        0: IndexState.MISSING,
        1: IndexState.MISSING,
    }


def test_rfv_plan_compiles_per_level_repairs_and_orphan_cleanup_without_content_actions():
    from openviking.storage.context_update_plan import build_rfv_context_update_plan
    from openviking.storage.index_action import IndexAction
    from openviking.storage.resource_rfv import RFVEntry, RFVFormalSnapshot, RFVSnapshot

    root = "viking://resources/demo"
    records = {
        "root-l0": _record("root-l0", root, "", 0, "root-old"),
        "same-l2": _record("same-l2", f"{root}/same.md", "same.md", 2, "same"),
        "stale-l2": _record("stale-l2", f"{root}/stale.md", "stale.md", 2, "old"),
        "orphan-l2": _record("orphan-l2", f"{root}/orphan.md", "orphan.md", 2, "orphan"),
    }
    snapshot = RFVSnapshot(
        RequestIntent(root, "vectors_only"),
        RFVFormalSnapshot(
            entries={
                "": RFVEntry(
                    uri=root,
                    relative_path="",
                    is_dir=True,
                    level_md5s={0: "root-new", 1: "overview-new"},
                ),
                "same.md": RFVEntry(
                    uri=f"{root}/same.md",
                    relative_path="same.md",
                    is_dir=False,
                    level_md5s={2: "same"},
                ),
                "stale.md": RFVEntry(
                    uri=f"{root}/stale.md",
                    relative_path="stale.md",
                    is_dir=False,
                    level_md5s={2: "new"},
                ),
            }
        ),
        VectorIndexSnapshot(
            records_by_id=records,
            projected_fields=frozenset({"id", "uri", "level", "md5"}),
        ),
    )

    diff, plan = build_rfv_context_update_plan(
        snapshot=snapshot,
        context_type="resource",
        account_id="acc",
    )

    assert plan.content_tree_actions == ()
    assert plan.semantic_plan is None
    assert diff.entries["same.md"].level_states == {2: IndexState.COMPLETE}
    assert all(
        action.action is IndexAction.MERGE and action.upsert_fields == {}
        for action in plan.direct_index_actions
        if action.action is not IndexAction.DELETE
    )
    assert {
        (action.action, action.uri, action.level, action.record_id, action.md5)
        for action in plan.direct_index_actions
    } == {
        (IndexAction.MERGE, root, 0, "root-l0", "root-new"),
        (IndexAction.MERGE, root, 1, action_record_id(root, 1), "overview-new"),
        (IndexAction.MERGE, f"{root}/stale.md", 2, "stale-l2", "new"),
        (IndexAction.DELETE, f"{root}/orphan.md", 2, "orphan-l2", None),
    }


def test_rfv_semantic_plan_reuses_existing_semantic_actions_for_stale_nodes():
    from openviking.storage.context_update_plan import (
        SemanticAction,
        build_rfv_context_update_plan,
    )
    from openviking.storage.index_action import IndexAction
    from openviking.storage.resource_rfv import RFVEntry, RFVFormalSnapshot, RFVSnapshot

    root = "viking://resources/demo"
    records = {
        "root-l0": VectorRecordSnapshot(
            "root-l0", root, "", 0, {"md5": "old-l0", "abstract": "old root"}
        ),
        "root-l1": VectorRecordSnapshot(
            "root-l1", root, "", 1, {"md5": "old-l1", "abstract": "old overview"}
        ),
        "a-l2": VectorRecordSnapshot(
            "a-l2",
            f"{root}/a.md",
            "a.md",
            2,
            {"md5": "old-file", "abstract": "old file"},
        ),
    }
    snapshot = RFVSnapshot(
        RequestIntent(root, "semantic_and_vectors"),
        RFVFormalSnapshot(
            {
                "": RFVEntry(root, "", True, {0: "new-l0", 1: "new-l1"}),
                "a.md": RFVEntry(f"{root}/a.md", "a.md", False, {2: "new-file"}),
            }
        ),
        VectorIndexSnapshot(
            records,
            frozenset({"id", "uri", "level", "md5", "abstract"}),
        ),
    )

    _diff, plan = build_rfv_context_update_plan(
        snapshot=snapshot, context_type="resource", account_id="acc"
    )

    assert plan.content_tree_actions == ()
    assert plan.direct_index_actions == ()
    entries = {entry.relative_path: entry for entry in plan.semantic_plan.tree.entries}
    assert entries[""].semantic_action is SemanticAction.AGGREGATE
    assert entries["a.md"].semantic_action is SemanticAction.GENERATE
    assert entries[""].repair is True
    assert entries["a.md"].repair is True
    assert [(slot.level, slot.action) for slot in entries[""].index_slots] == [
        (0, IndexAction.MERGE),
        (1, IndexAction.MERGE),
    ]
    assert [(slot.level, slot.action) for slot in entries["a.md"].index_slots] == [
        (2, IndexAction.MERGE)
    ]


def test_rfv_semantic_plan_generates_complete_file_without_reusable_abstract():
    """A vectors-only L2 cannot satisfy a parent's first semantic aggregation."""
    from openviking.storage.context_update_plan import (
        SemanticAction,
        build_rfv_context_update_plan,
    )
    from openviking.storage.resource_rfv import RFVEntry, RFVFormalSnapshot, RFVSnapshot

    root = "viking://resources/demo"
    snapshot = RFVSnapshot(
        RequestIntent(root, "semantic_and_vectors"),
        RFVFormalSnapshot(
            {
                "": RFVEntry(root, "", True, {}),
                "a.md": RFVEntry(f"{root}/a.md", "a.md", False, {2: "same"}),
            }
        ),
        VectorIndexSnapshot(
            {"a-l2": _record("a-l2", f"{root}/a.md", "a.md", 2, "same")},
            frozenset({"id", "uri", "level", "md5", "abstract"}),
        ),
        source_contents={(f"{root}/a.md", 2): b"current file body"},
    )

    _diff, plan = build_rfv_context_update_plan(
        snapshot=snapshot, context_type="resource", account_id="acc"
    )

    entries = {entry.relative_path: entry for entry in plan.semantic_plan.tree.entries}
    assert entries[""].semantic_action is SemanticAction.AGGREGATE
    assert entries["a.md"].semantic_action is SemanticAction.GENERATE


def test_rfv_semantic_file_uses_minimal_plan_without_duplicate_direct_upsert():
    from openviking.storage.context_update_plan import build_rfv_context_update_plan
    from openviking.storage.resource_rfv import RFVEntry, RFVFormalSnapshot, RFVSnapshot

    uri = "viking://resources/demo.md"
    snapshot = RFVSnapshot(
        RequestIntent(uri, "semantic_and_vectors", force=True),
        RFVFormalSnapshot({"": RFVEntry(uri, "", False, {2: "current"})}),
        VectorIndexSnapshot(
            {"file-l2": _record("file-l2", uri, "", 2, "current")},
            frozenset({"id", "uri", "level", "md5", "abstract"}),
        ),
    )

    _diff, plan = build_rfv_context_update_plan(
        snapshot=snapshot, context_type="resource", account_id="acc"
    )

    assert plan.semantic_plan is not None
    assert plan.direct_index_actions == ()
    assert plan.file_refresh is None
    entry = plan.semantic_plan.tree.entries[0]
    assert entry.semantic_action.value == "generate"
    assert entry.slot(2).record_id == "file-l2"


def test_rfv_semantic_file_is_noop_when_fingerprint_and_scalars_are_complete():
    from openviking.storage.context_update_plan import build_rfv_context_update_plan
    from openviking.storage.resource_rfv import RFVEntry, RFVFormalSnapshot, RFVSnapshot

    uri = "viking://resources/demo.md"
    snapshot = RFVSnapshot(
        RequestIntent(uri, "semantic_and_vectors"),
        RFVFormalSnapshot({"": RFVEntry(uri, "", False, {2: "same"})}),
        VectorIndexSnapshot(
            {"file-l2": _record("file-l2", uri, "", 2, "same")},
            frozenset({"id", "uri", "level", "md5", "abstract"}),
        ),
    )

    _diff, plan = build_rfv_context_update_plan(
        snapshot=snapshot, context_type="resource", account_id="acc"
    )

    assert plan.is_noop()


def test_rfv_semantic_file_applies_scalar_only_update_without_refresh():
    from openviking.storage.context_update_plan import build_rfv_context_update_plan
    from openviking.storage.resource_rfv import RFVEntry, RFVFormalSnapshot, RFVSnapshot
    from openviking.storage.resource_rnfv import ScalarIntent

    uri = "viking://resources/demo.md"
    snapshot = RFVSnapshot(
        RequestIntent(
            uri,
            "semantic_and_vectors",
            scalar_intents=(ScalarIntent("search_tags", "replace", ("team=search",)),),
        ),
        RFVFormalSnapshot({"": RFVEntry(uri, "", False, {2: "same"})}),
        VectorIndexSnapshot(
            {"file-l2": _record("file-l2", uri, "", 2, "same")},
            frozenset({"id", "uri", "level", "md5", "abstract", "search_tags"}),
        ),
    )

    _diff, plan = build_rfv_context_update_plan(
        snapshot=snapshot, context_type="resource", account_id="acc"
    )

    assert plan.file_refresh is None
    assert [action.action.value for action in plan.direct_index_actions] == ["update_fields"]


def test_rfv_semantic_file_missing_l2_uses_minimal_plan_with_request_scalars():
    from openviking.storage.context_update_plan import build_rfv_context_update_plan
    from openviking.storage.resource_rfv import RFVEntry, RFVFormalSnapshot, RFVSnapshot
    from openviking.storage.resource_rnfv import ScalarIntent

    uri = "viking://resources/demo.md"
    snapshot = RFVSnapshot(
        RequestIntent(
            uri,
            "semantic_and_vectors",
            scalar_intents=(ScalarIntent("search_tags", "replace", ("team=search",)),),
        ),
        RFVFormalSnapshot({"": RFVEntry(uri, "", False, {2: "same"})}),
        VectorIndexSnapshot(
            {},
            frozenset({"id", "uri", "level", "md5", "abstract", "search_tags"}),
        ),
    )

    _diff, plan = build_rfv_context_update_plan(
        snapshot=snapshot, context_type="resource", account_id="acc"
    )

    assert plan.file_refresh is None
    assert plan.semantic_plan is not None
    assert plan.direct_index_actions == ()
    entry = plan.semantic_plan.tree.entries[0]
    assert entry.semantic_action.value == "generate"
    assert entry.slot(2).field_patch.values == {"search_tags": ["team=search"]}
    assert entry.slot(2).field_patch.modes == {"search_tags": "replace"}


def action_record_id(uri: str, level: int) -> str:
    from openviking.storage.vector_ids import vector_record_id

    return vector_record_id("acc", uri, level)


class _SnapshotFS:
    def __init__(self, root: str):
        self.root = root
        self.tree = AsyncMock(
            return_value=[
                {"uri": f"{root}/docs", "rel_path": "docs", "isDir": True},
                {
                    "uri": f"{root}/docs/.abstract.md",
                    "rel_path": "docs/.abstract.md",
                    "isDir": False,
                    "size": 113,
                },
                {
                    "uri": f"{root}/docs/.overview.md",
                    "rel_path": "docs/.overview.md",
                    "isDir": False,
                    "size": 213,
                },
                {
                    "uri": f"{root}/docs/a.md",
                    "rel_path": "docs/a.md",
                    "isDir": False,
                    "size": 109,
                },
            ]
        )
        self.stat_raw = AsyncMock(return_value={"isDir": True})
        self.read_file_bytes = AsyncMock(
            side_effect=lambda uri, ctx=None: {
                f"{root}/docs/.abstract.md": b"docs abstract",
                f"{root}/docs/.overview.md": b"docs overview",
                f"{root}/docs/a.md": b"file body",
            }[uri]
        )


class _SnapshotDB:
    def __init__(self):
        self.get_incremental_inventory_under_uri = AsyncMock(return_value={})


@pytest.mark.asyncio
async def test_build_rfv_snapshot_reuses_inventory_and_reads_each_source_once():
    from openviking.storage.resource_rfv import build_rfv_snapshot
    from openviking.utils.content_hash import content_md5

    root = "viking://resources/demo"
    fs = _SnapshotFS(root)
    db = _SnapshotDB()

    inventory = {"old": {"id": "old", "uri": f"{root}/gone.md", "level": 2, "md5": "old"}}
    snapshot = await build_rfv_snapshot(
        viking_fs=fs,
        vikingdb=db,
        target_uri=root,
        ctx=object(),
        request_intent=RequestIntent(root, "vectors_only"),
        recursive=True,
        root_is_dir=True,
        vector_inventory=inventory,
    )

    fs.tree.assert_awaited_once()
    fs.stat_raw.assert_not_awaited()
    db.get_incremental_inventory_under_uri.assert_not_awaited()
    assert snapshot.vectors.records_by_id["old"].relative_path == "gone.md"
    assert fs.read_file_bytes.await_count == 3
    assert snapshot.source_sizes == {
        (f"{root}/docs", 0): 113,
        (f"{root}/docs", 1): 213,
        (f"{root}/docs/a.md", 2): 109,
    }
    assert "description" in snapshot.vectors.projected_fields
    assert snapshot.formal.entries["docs"].level_md5s == {
        0: content_md5(b"docs abstract"),
        1: content_md5(b"docs overview"),
    }
    assert snapshot.formal.entries["docs/a.md"].level_md5s == {2: content_md5(b"file body")}
    assert snapshot.source_contents == {
        (f"{root}/docs", 0): "docs abstract",
        (f"{root}/docs", 1): "docs overview",
        (f"{root}/docs/a.md", 2): b"file body",
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("recursive", [False, True])
async def test_build_rfv_snapshot_reuses_root_stat_size(recursive):
    from openviking.storage.resource_rfv import build_rfv_snapshot
    from openviking.utils.content_hash import content_md5

    uri = "viking://resources/demo/a.md"
    body = b"decrypted file body"
    fs = SimpleNamespace(
        stat_raw=AsyncMock(return_value={"isDir": False, "size": 172}),
        read_file_bytes=AsyncMock(return_value=body),
    )
    ctx = object()
    snapshot = await build_rfv_snapshot(
        viking_fs=fs,
        vikingdb=_SnapshotDB(),
        target_uri=uri,
        ctx=ctx,
        request_intent=RequestIntent(uri, "vectors_only"),
        recursive=recursive,
    )

    fs.stat_raw.assert_awaited_once_with(uri, ctx=ctx)
    assert snapshot.source_sizes == {(uri, 2): 172}
    assert snapshot.formal.entries[""].level_md5s == {2: content_md5(body)}


@pytest.mark.asyncio
@pytest.mark.parametrize("size", [None, True, -1, "172", 1.5])
async def test_build_rfv_snapshot_keeps_unknown_stat_sizes_unknown(size):
    from openviking.storage.resource_rfv import build_rfv_snapshot

    root = "viking://resources/demo"
    fs = _SnapshotFS(root)
    for entry in fs.tree.return_value:
        entry["size"] = size

    snapshot = await build_rfv_snapshot(
        viking_fs=fs,
        vikingdb=_SnapshotDB(),
        target_uri=root,
        ctx=object(),
        request_intent=RequestIntent(root, "vectors_only"),
        root_is_dir=True,
    )

    assert snapshot.source_sizes == {}
    fs.stat_raw.assert_not_awaited()
    assert fs.read_file_bytes.await_count == 3


@pytest.mark.asyncio
async def test_build_rfv_snapshot_non_recursive_directory_reads_only_direct_children():
    from openviking.storage.resource_rfv import build_rfv_snapshot

    root = "viking://resources/demo"
    fs = _SnapshotFS(root)
    fs.ls = AsyncMock(
        return_value=[
            {"uri": f"{root}/docs", "name": "docs", "isDir": True},
            {"uri": f"{root}/a.md", "name": "a.md", "isDir": False},
            {"uri": f"{root}/.abstract.md", "name": ".abstract.md", "isDir": False},
            {"uri": f"{root}/.overview.md", "name": ".overview.md", "isDir": False},
        ]
    )
    db = _SnapshotDB()

    snapshot = await build_rfv_snapshot(
        viking_fs=fs,
        vikingdb=db,
        target_uri=root,
        ctx=object(),
        request_intent=RequestIntent(root, "vectors_only"),
        recursive=False,
    )

    fs.tree.assert_not_awaited()
    fs.ls.assert_awaited_once_with(root, node_limit=None, show_all_hidden=True, ctx=ANY)
    assert set(snapshot.formal.entries) == {"", "docs", "a.md"}
    assert snapshot.input_only_paths == frozenset({"docs", "a.md"})
    assert db.get_incremental_inventory_under_uri.await_args.kwargs["recursive"] is False
    assert (
        db.get_incremental_inventory_under_uri.await_args.kwargs["include_direct_children"] is True
    )


@pytest.mark.asyncio
async def test_vectors_only_force_plan_preserves_existing_file_summary():
    from openviking.storage.context_update_plan import (
        ContextUpdatePlan,
        IndexAction,
        build_rfv_context_update_plan,
    )
    from openviking.storage.resource_rfv import build_rfv_snapshot

    uri = "viking://resources/demo/a.md"
    fs = SimpleNamespace(
        stat_raw=AsyncMock(return_value={"isDir": False}),
        read_file_bytes=AsyncMock(return_value=b"current body"),
    )
    db = SimpleNamespace(
        get_incremental_inventory_under_uri=AsyncMock(
            return_value={
                "a-l2": {
                    "id": "a-l2",
                    "uri": uri,
                    "level": 2,
                    "md5": "old-md5",
                    "abstract": "existing summary",
                }
            }
        )
    )

    snapshot = await build_rfv_snapshot(
        viking_fs=fs,
        vikingdb=db,
        target_uri=uri,
        ctx=object(),
        request_intent=RequestIntent(uri, "vectors_only", force=True),
        recursive=False,
    )
    _, plan = build_rfv_context_update_plan(
        snapshot=snapshot,
        context_type="resource",
        account_id="acc",
    )

    assert db.get_incremental_inventory_under_uri.await_args.kwargs["output_fields"] == [
        "abstract",
        "description",
        "id",
        "level",
        "md5",
        "uri",
    ]
    assert len(plan.direct_index_actions) == 1
    action = plan.direct_index_actions[0]
    assert action.action is IndexAction.MERGE
    assert action.record_id == "a-l2"
    assert action.summary == "existing summary"
    assert (
        ContextUpdatePlan.from_dict(plan.to_dict()).direct_index_actions[0].summary
        == "existing summary"
    )


def test_vectors_only_missing_file_does_not_parse_generated_navigation():
    from openviking.storage.context_update_plan import IndexAction, build_rfv_context_update_plan
    from openviking.storage.resource_rfv import RFVEntry, RFVFormalSnapshot, RFVSnapshot

    root = "viking://resources/demo"
    file_uri = f"{root}/a.md"
    snapshot = RFVSnapshot(
        request=RequestIntent(root, "vectors_only"),
        formal=RFVFormalSnapshot(
            {
                "": RFVEntry(root, "", True, {0: "root-l0", 1: "root-l1"}),
                "a.md": RFVEntry(file_uri, "a.md", False, {2: "a-md5"}),
            }
        ),
        vectors=VectorIndexSnapshot(
            {
                "root-l0": VectorRecordSnapshot(
                    "root-l0", root, "", 0, {"md5": "root-l0", "abstract": "root abstract"}
                ),
                "root-l1": VectorRecordSnapshot(
                    "root-l1", root, "", 1, {"md5": "root-l1", "abstract": "root overview"}
                ),
            },
            frozenset({"id", "uri", "level", "md5"}),
        ),
        source_contents={(root, 1): "### a.md\nCurrent overview summary."},
    )

    _, plan = build_rfv_context_update_plan(
        snapshot=snapshot,
        context_type="resource",
        account_id="acc",
    )

    assert len(plan.direct_index_actions) == 1
    action = plan.direct_index_actions[0]
    assert action.action is IndexAction.MERGE
    assert action.uri == file_uri
    assert action.summary == ""


@pytest.mark.asyncio
async def test_non_recursive_semantic_plan_reuses_direct_child_summaries_without_rebuilding_them():
    from openviking.storage.context_update_plan import (
        SemanticAction,
        build_rfv_context_update_plan,
    )
    from openviking.storage.resource_rfv import build_rfv_snapshot

    root = "viking://resources/demo"

    class _OneLevelFS:
        stat_raw = AsyncMock(return_value={"isDir": True})
        tree = AsyncMock(side_effect=AssertionError("non-recursive plan must not walk descendants"))
        ls = AsyncMock(
            return_value=[
                {"uri": f"{root}/a.md", "name": "a.md", "isDir": False},
                {"uri": f"{root}/child", "name": "child", "isDir": True},
                {"uri": f"{root}/.abstract.md", "name": ".abstract.md", "isDir": False},
                {"uri": f"{root}/.overview.md", "name": ".overview.md", "isDir": False},
            ]
        )
        read_file_bytes = AsyncMock(
            side_effect=lambda uri, ctx=None: {
                f"{root}/.abstract.md": b"root abstract",
                f"{root}/.overview.md": b"root overview",
            }[uri]
        )

    records = {
        "root-l0": {
            "id": "root-l0",
            "uri": root,
            "level": 0,
            "md5": "root-a",
            "abstract": "root abstract",
        },
        "root-l1": {
            "id": "root-l1",
            "uri": root,
            "level": 1,
            "md5": "root-o",
            "abstract": "root overview",
        },
        "a-l2": {
            "id": "a-l2",
            "uri": f"{root}/a.md",
            "level": 2,
            "md5": "a-md5",
            "abstract": "a summary",
        },
        "child-l0": {
            "id": "child-l0",
            "uri": f"{root}/child",
            "level": 0,
            "md5": "child-a",
            "abstract": "child abstract",
        },
    }
    db = SimpleNamespace(get_incremental_inventory_under_uri=AsyncMock(return_value=records))

    snapshot = await build_rfv_snapshot(
        viking_fs=_OneLevelFS(),
        vikingdb=db,
        target_uri=root,
        ctx=object(),
        request_intent=RequestIntent(root, "semantic_and_vectors", force=True),
        recursive=False,
    )
    _, plan = build_rfv_context_update_plan(
        snapshot=snapshot, context_type="resource", account_id="acc"
    )

    assert db.get_incremental_inventory_under_uri.await_args.kwargs == {
        "ctx": ANY,
        "output_fields": ["abstract", "description", "id", "level", "md5", "uri"],
        "recursive": False,
        "include_direct_children": True,
    }
    entries = {entry.relative_path: entry for entry in plan.semantic_plan.tree.entries}
    assert entries[""].semantic_action is SemanticAction.AGGREGATE
    assert entries["a.md"].semantic_action is SemanticAction.REUSE
    assert entries["child"].semantic_action is SemanticAction.REUSE
    assert entries["a.md"].slot(2).record_id == "a-l2"
    assert entries["child"].slot(0).record_id == "child-l0"


@pytest.mark.asyncio
async def test_non_recursive_semantic_plan_rejects_direct_child_without_reusable_abstract():
    from openviking.storage.context_update_plan import build_rfv_context_update_plan
    from openviking.storage.resource_rfv import build_rfv_snapshot

    root = "viking://resources/demo"

    class _OneLevelFS:
        stat_raw = AsyncMock(return_value={"isDir": True})
        ls = AsyncMock(
            return_value=[
                {"uri": f"{root}/child", "name": "child", "isDir": True},
                {"uri": f"{root}/.abstract.md", "name": ".abstract.md", "isDir": False},
                {"uri": f"{root}/.overview.md", "name": ".overview.md", "isDir": False},
            ]
        )
        read_file_bytes = AsyncMock(
            side_effect=lambda uri, ctx=None: {
                f"{root}/.abstract.md": b"root abstract",
                f"{root}/.overview.md": b"root overview",
            }[uri]
        )

    db = SimpleNamespace(
        get_incremental_inventory_under_uri=AsyncMock(
            return_value={
                "root-l0": {
                    "id": "root-l0",
                    "uri": root,
                    "level": 0,
                    "md5": "root-a",
                    "abstract": "root abstract",
                },
                "root-l1": {
                    "id": "root-l1",
                    "uri": root,
                    "level": 1,
                    "md5": "root-o",
                    "abstract": "root overview",
                },
                "child-l0": {
                    "id": "child-l0",
                    "uri": f"{root}/child",
                    "level": 0,
                    "md5": "child-a",
                    "abstract": "",
                },
            }
        )
    )
    snapshot = await build_rfv_snapshot(
        viking_fs=_OneLevelFS(),
        vikingdb=db,
        target_uri=root,
        ctx=object(),
        request_intent=RequestIntent(root, "semantic_and_vectors", force=True),
        recursive=False,
    )

    with pytest.raises(
        ValueError, match="non-recursive semantic plan lacks reusable abstract for child"
    ):
        build_rfv_context_update_plan(snapshot=snapshot, context_type="resource", account_id="acc")


@pytest.mark.asyncio
async def test_non_recursive_plan_keeps_hidden_children_and_never_mutates_input_only_nodes():
    from openviking.storage.context_update_plan import build_rfv_context_update_plan
    from openviking.storage.resource_rfv import build_rfv_snapshot
    from openviking.utils.ingest_options import IngestOptions

    root = "viking://resources/demo"

    class _OneLevelFS:
        stat_raw = AsyncMock(return_value={"isDir": True})
        ls = AsyncMock(
            return_value=[
                {"uri": f"{root}/.env", "name": ".env", "isDir": False},
                {"uri": f"{root}/a.md", "name": "a.md", "isDir": False},
                {"uri": f"{root}/.abstract.md", "name": ".abstract.md", "isDir": False},
                {"uri": f"{root}/.overview.md", "name": ".overview.md", "isDir": False},
            ]
        )
        read_file_bytes = AsyncMock(
            side_effect=lambda uri, ctx=None: {
                f"{root}/.abstract.md": b"root abstract",
                f"{root}/.overview.md": b"root overview",
            }[uri]
        )

    db = SimpleNamespace(
        get_incremental_inventory_under_uri=AsyncMock(
            return_value={
                "root-l0": {"id": "root-l0", "uri": root, "level": 0, "abstract": "old"},
                "root-l1": {"id": "root-l1", "uri": root, "level": 1, "abstract": "old"},
                "env-l2": {
                    "id": "env-l2",
                    "uri": f"{root}/.env",
                    "level": 2,
                    "md5": "old-env",
                    "abstract": "env summary",
                    "search_tags": ["team=old"],
                },
                "a-l2": {
                    "id": "a-l2",
                    "uri": f"{root}/a.md",
                    "level": 2,
                    "md5": "old-a",
                    "abstract": "a summary",
                    "search_tags": ["team=old"],
                },
            }
        )
    )
    request = RequestIntent.from_ingest_options(
        target_uri=root,
        processing_mode="semantic_and_vectors",
        force=True,
        ingest_options=IngestOptions.from_search_tags(["team=new"], mode="replace"),
    )

    snapshot = await build_rfv_snapshot(
        viking_fs=_OneLevelFS(),
        vikingdb=db,
        target_uri=root,
        ctx=object(),
        request_intent=request,
        recursive=False,
    )
    _, plan = build_rfv_context_update_plan(
        snapshot=snapshot,
        context_type="resource",
        account_id="acc",
    )

    assert {".env", "a.md"}.issubset(snapshot.formal.entries)
    assert snapshot.input_only_paths == frozenset({".env", "a.md"})
    assert {action.record_id for action in plan.direct_index_actions}.isdisjoint({"env-l2", "a-l2"})


@pytest.mark.asyncio
async def test_build_rfv_snapshot_keeps_dotfiles_and_excludes_control_files():
    from openviking.storage.resource_rfv import build_rfv_snapshot

    root = "viking://resources/demo"
    fs = _SnapshotFS(root)
    fs.tree.return_value = [
        {"uri": f"{root}/.env", "rel_path": ".env", "isDir": False},
        {"uri": f"{root}/.source.json", "rel_path": ".source.json", "isDir": False},
        {"uri": f"{root}/.path.ovlock", "rel_path": ".path.ovlock", "isDir": False},
    ]
    fs.read_file_bytes.side_effect = lambda uri, ctx=None: b"KEY=value"

    snapshot = await build_rfv_snapshot(
        viking_fs=fs,
        vikingdb=_SnapshotDB(),
        target_uri=root,
        ctx=object(),
        request_intent=RequestIntent(root, "vectors_only"),
    )

    assert set(snapshot.formal.entries) == {"", ".env"}


@pytest.mark.asyncio
async def test_build_rfv_snapshot_reads_skill_source_metadata_from_same_f_inventory():
    from openviking.storage.resource_rfv import build_rfv_snapshot

    root = "viking://user/alice/skills/demo"
    fs = _SnapshotFS(root)
    fs.tree.return_value = [
        {"uri": f"{root}/.source.json", "rel_path": ".source.json", "isDir": False}
    ]
    fs.read_file_bytes.side_effect = lambda uri, ctx=None: (
        b'{"type":"git","source":"https://example/repo"}'
    )

    snapshot = await build_rfv_snapshot(
        viking_fs=fs,
        vikingdb=_SnapshotDB(),
        target_uri=root,
        ctx=object(),
        request_intent=RequestIntent(root, "semantic_and_vectors"),
    )

    assert snapshot.source_metadata == {
        "kind": "git",
        "uri": "https://example/repo",
        "path": "https://example/repo",
    }
    assert ".source.json" not in snapshot.formal.entries


def test_rfv_resolver_rejects_formal_entry_outside_request_scope():
    from openviking.storage.resource_rfv import (
        RFVEntry,
        RFVFormalSnapshot,
        RFVSnapshot,
        resolve_rfv_state,
    )

    root = "viking://resources/demo"
    snapshot = RFVSnapshot(
        RequestIntent(root, "vectors_only"),
        RFVFormalSnapshot(
            {
                "outside.md": RFVEntry(
                    "viking://resources/other.md",
                    "outside.md",
                    False,
                    {2: "fingerprint"},
                )
            }
        ),
        VectorIndexSnapshot({}, frozenset({"id", "uri", "level", "md5"})),
    )

    with pytest.raises(ValueError, match="outside target"):
        resolve_rfv_state(snapshot)


@pytest.mark.asyncio
async def test_build_rfv_snapshot_rejects_denied_reused_formal_inventory():
    from openviking.storage.resource_rfv import build_rfv_snapshot

    root = "viking://resources/demo"
    fs = _SnapshotFS(root)

    with pytest.raises(ValueError, match="incomplete formal tree"):
        await build_rfv_snapshot(
            viking_fs=fs,
            vikingdb=_SnapshotDB(),
            target_uri=root,
            ctx=object(),
            request_intent=RequestIntent(root, "vectors_only"),
            root_is_dir=True,
            formal_inventory=(
                True,
                [
                    {
                        "uri": f"{root}/private.md",
                        "isDir": False,
                        "access": "denied",
                    }
                ],
                True,
            ),
        )
