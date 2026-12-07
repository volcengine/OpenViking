# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import threading
from unittest.mock import Mock

import pytest

from openviking.storage.vectordb_adapters.opengauss.collection import OpenGaussCollection
from openviking.storage.vectordb_adapters.opengauss_adapter import OpenGaussCollectionAdapter


@pytest.fixture
def collection():
    coll = OpenGaussCollection.__new__(OpenGaussCollection)
    coll._name = "context"
    coll._dim = 2
    coll._distributed = False
    coll._date_time_fields = set()
    coll._meta = {}
    coll._lock = threading.RLock()
    coll._conn = Mock()
    coll._conn.cursor.return_value.rowcount = 1
    coll._get_all_columns = Mock(
        return_value=["id", "vector", "acl_mode", "acl_direct_grants", "tags"]
    )
    coll._get_column_types = Mock(return_value={"acl_direct_grants": "jsonb", "tags": "jsonb"})
    coll._materialize_pending_indexes = Mock()
    return coll


def test_prepared_values_and_latest_acl_commit_without_catalog_lookup(collection):
    data = {"id": "record", "vector": [1, 0], "tags": ["测试"]}
    prepared = collection.prepare_upsert_data([data])
    collection._conn.cursor.assert_not_called()
    # Preparation must own encoded values rather than the caller's mutable lists.
    data["vector"][0] = 99
    data["tags"].append("later")
    collection._get_all_columns.side_effect = AssertionError("catalog lookup during commit")
    collection._get_column_types.side_effect = AssertionError("catalog lookup during commit")
    collection.upsert_prepared_data(
        prepared, {"acl_mode": "restricted", "acl_direct_grants": ["new"]}
    )
    sql, values = collection._conn.cursor.return_value.execute.call_args.args
    assert 'UPDATE "context"' in sql and '"acl_direct_grants" = %s::jsonb' in sql
    assert values == ['["测试"]', "[1.0,0.0]", "restricted", '["new"]', "record"]
    collection._conn.commit.assert_called_once()
    collection._conn.cursor.return_value.close.assert_called_once()


def test_prepared_write_cannot_be_committed_to_another_collection(collection):
    prepared = collection.prepare_upsert_data([{"id": "record", "vector": [1, 0]}])
    other = OpenGaussCollection.__new__(OpenGaussCollection)
    with pytest.raises(ValueError, match="different collection"):
        other.upsert_prepared_data(prepared)
    collection._conn.cursor.assert_not_called()


def test_new_overlay_column_missing_from_snapshot_fails_before_dml(collection):
    prepared = collection.prepare_upsert_data([{"id": "record"}])
    with pytest.raises(ValueError, match="unknown fields"):
        collection.upsert_prepared_data(prepared, {"acl_inherited_grants": ["new"]})
    collection._conn.cursor.assert_not_called()


def test_destructive_schema_change_rolls_back_without_retrying_stale_values(collection):
    prepared = collection.prepare_upsert_data([{"id": "record", "vector": [1, 0]}])
    collection._conn.cursor.return_value.execute.side_effect = RuntimeError("column was dropped")
    with pytest.raises(RuntimeError, match="column was dropped"):
        collection.upsert_prepared_data(prepared)
    collection._conn.rollback.assert_called_once()
    collection._conn.commit.assert_not_called()
    collection._conn.cursor.return_value.close.assert_called_once()


@pytest.mark.parametrize("record", [{"id": "record", "vector": [1]}, {"id": "record", "oops": 1}])
def test_invalid_records_never_open_a_write_cursor(collection, record):
    with pytest.raises(ValueError):
        collection.prepare_upsert_data([record])
    collection._conn.cursor.assert_not_called()


@pytest.mark.parametrize("field", ["id", "account_id", "vector", "uri"])
def test_prepared_adapter_overlay_cannot_replace_record_identity_or_payload(field):
    adapter = OpenGaussCollectionAdapter.__new__(OpenGaussCollectionAdapter)
    adapter.get_collection = Mock()
    with pytest.raises(ValueError, match="only overlay ACL"):
        adapter.upsert_prepared(Mock(), {field: "replacement"})
    adapter.get_collection.assert_not_called()
