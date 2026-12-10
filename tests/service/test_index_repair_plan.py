# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Repair scope never inherits destructive public-maintenance convergence."""

import pytest

from openviking.service.index_repair_store import RepairBlocked, RepairObsolete
from openviking.storage.context_update_plan import (
    IndexAction,
    SemanticAction,
    build_rfv_context_update_plan,
)
from openviking.storage.resource_rfv import RFVEntry, RFVFormalSnapshot, RFVSnapshot
from openviking.storage.resource_rnfv import (
    RequestIntent,
    VectorIndexSnapshot,
    VectorRecordSnapshot,
)
from openviking.utils.ingest_options import IngestOptions

ROOT = "viking://resources/a.txt"


def snapshot(*, directory=False, vectorize=True, records=(), children=()):
    request = RequestIntent.from_ingest_options(
        target_uri=ROOT,
        processing_mode="semantic_and_vectors",
        vectorize=vectorize,
        ingest_options=IngestOptions(),
    )
    levels = {0: "l0-md5", 1: "l1-md5"} if directory else {2: "source-md5"}
    formal = {"": RFVEntry(ROOT, "", directory, levels)}
    formal.update({entry.relative_path: entry for entry in children})
    return RFVSnapshot(
        request,
        RFVFormalSnapshot(formal),
        VectorIndexSnapshot(
            {record.record_id: record for record in records},
            request.required_vector_fields(),
        ),
        source_contents={(ROOT, level): b"source" for level in levels},
    )


def plan(value, stage, level=None):
    return build_rfv_context_update_plan(
        snapshot=value,
        context_type="resource",
        account_id="tenant",
        repair_stage=stage,
        repair_level=level,
    )[1]


def test_embedding_repairs_complete_record_without_deleting_orphans_or_duplicates():
    records = (
        VectorRecordSnapshot("first", ROOT, "", 2, {"md5": "source-md5", "search_tags": ["keep"]}),
        VectorRecordSnapshot("second", ROOT, "", 2),
        VectorRecordSnapshot("orphan", ROOT + "/removed", "removed", 2),
        VectorRecordSnapshot("wrong-level", ROOT, "", 0),
    )
    result = plan(snapshot(records=records), "embedding", 2)
    assert result.content_tree_actions == ()
    assert result.semantic_plan is None
    assert len(result.direct_index_actions) == 1
    action = result.direct_index_actions[0]
    assert action.action is IndexAction.MERGE
    assert action.record_id == "first"
    assert action.field_patch is None
    assert action.md5 == "source-md5"


def test_file_semantic_only_regenerates_root_and_downstream():
    result = plan(snapshot(), "semantic_file")
    assert result.content_tree_actions == result.direct_index_actions == ()
    semantic = result.semantic_plan
    assert len(semantic.tree.entries) == 1
    entry = semantic.tree.entries[0]
    assert entry.relative_path == ""
    assert entry.semantic_action is SemanticAction.GENERATE
    assert entry.slot(2).action is IndexAction.MERGE
    assert semantic.ingest_options == IngestOptions()


def test_semantic_false_vectorize_does_not_schedule_embeddings():
    result = plan(snapshot(vectorize=False), "semantic_file")
    assert result.semantic_plan.vectorize is False
    assert result.semantic_plan.tree.entries[0].slot(2).action is IndexAction.NONE


def test_directory_reuses_children_even_if_their_own_vectors_are_stale():
    children = (
        RFVEntry(ROOT + "/child", "child", False, {2: "new-child-md5"}),
        RFVEntry(ROOT + "/dir", "dir", True, {0: "new-directory-md5"}),
    )
    records = (
        VectorRecordSnapshot("child-id", ROOT + "/child", "child", 2, {"abstract": "child"}),
        VectorRecordSnapshot("dir-id", ROOT + "/dir", "dir", 0, {"abstract": "directory"}),
    )
    result = plan(
        snapshot(directory=True, records=records, children=children), "semantic_directory"
    )
    entries = result.semantic_plan.tree.entries
    assert entries[0].semantic_action is SemanticAction.AGGREGATE
    assert all(entry.semantic_action is SemanticAction.REUSE for entry in entries[1:])
    assert all(
        slot.action is IndexAction.NONE for entry in entries[1:] for slot in entry.index_slots
    )
    assert result.direct_index_actions == ()


def test_missing_child_summary_blocks_without_regenerating_unrelated_content():
    child = RFVEntry(ROOT + "/child", "child", False, {2: "md5"})
    with pytest.raises(RepairBlocked, match="semantic_dependency_unavailable"):
        plan(snapshot(directory=True, children=(child,)), "semantic_directory")


def test_kind_replacement_is_obsolete():
    with pytest.raises(RepairObsolete):
        plan(snapshot(directory=True), "semantic_file")


def test_wrong_embedding_layer_is_blocked():
    with pytest.raises(RepairBlocked, match="artifact_level_unverifiable"):
        plan(snapshot(), "embedding", 0)
