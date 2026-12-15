# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import sqlite3
from pathlib import Path

import pytest

from openviking.storage.vectordb.collection.local_collection import get_or_create_local_collection
from openviking.storage.vectordb.collection.local_keyword_index import KEYWORD_INDEX_FILENAME
from openviking_cli.exceptions import FailedPreconditionError

SCHEMA = {
    "CollectionName": "keyword_contract",
    "Fields": [
        {"FieldName": "id", "FieldType": "string", "IsPrimaryKey": True},
        {"FieldName": "content", "FieldType": "text"},
        {"FieldName": "account_id", "FieldType": "string"},
        {"FieldName": "vector", "FieldType": "vector", "Dim": 4},
    ],
    "FullText": [{"Field": "content"}],
}
INDEX = {
    "IndexName": "default",
    "VectorIndex": {"IndexType": "flat", "Distance": "l2"},
    "ScalarIndex": ["account_id"],
}
DOCS = [
    {"id": "a1", "content": "上海天气预报", "account_id": "a", "vector": [1.0, 0.0, 0.0, 0.0]},
    {"id": "a2", "content": "上海美食", "account_id": "a", "vector": [0.0, 1.0, 0.0, 0.0]},
    {"id": "b1", "content": "上海天气", "account_id": "b", "vector": [0.0, 0.0, 1.0, 0.0]},
    {"id": "a3", "content": "shared keyword", "account_id": "a", "vector": [0.0, 0.0, 0.0, 1.0]},
    {"id": "a4", "content": "shared keyword", "account_id": "a", "vector": [0.5, 0.5, 0.0, 0.0]},
]
ACCOUNT_A = {"op": "must", "field": "account_id", "conds": ["a"]}


def _new_collection(path: str):
    collection = get_or_create_local_collection(meta_data=SCHEMA, path=path)
    collection.upsert_data(DOCS)
    collection.create_index("default", INDEX)
    return collection


@pytest.fixture
def collection(tmp_path):
    collection = _new_collection(str(tmp_path))
    try:
        yield collection
    finally:
        collection.close()


def _ids(result):
    return [item.id for item in result.data]


def test_keyword_search_searches_chinese_content_and_applies_filters(collection):
    result = collection.search_by_keywords(
        "default",
        query="上海 天气",
        mode="bm25",
        fields=["content"],
        filters=ACCOUNT_A,
        limit=10,
    )

    assert set(_ids(result)) == {"a1", "a2"}
    assert [item.score for item in result.data] == sorted(
        [item.score for item in result.data],
        reverse=True,
    )

    chinese_without_spaces = collection.search_by_keywords(
        "default",
        query="预报",
        filters=ACCOUNT_A,
    )
    assert _ids(chinese_without_spaces) == ["a1"]


def test_keyword_search_paginates_identical_scores_by_id(collection):
    first = collection.search_by_keywords("default", query="shared", limit=1)
    second = collection.search_by_keywords("default", query="shared", limit=1, offset=1)

    assert _ids(first) == ["a3"]
    assert _ids(second) == ["a4"]


def test_keyword_search_follows_updates_and_deletes(collection):
    collection.update_data([{"id": "a2", "content": "杭州 美食"}])
    assert _ids(
        collection.search_by_keywords(
            "default",
            query="上海",
            filters=ACCOUNT_A,
        )
    ) == ["a1"]

    collection.delete_data(["a1"])
    assert (
        _ids(
            collection.search_by_keywords(
                "default",
                query="上海",
                filters=ACCOUNT_A,
            )
        )
        == []
    )


def test_keyword_search_rebuilds_persisted_index_after_missing_file(tmp_path):
    collection = _new_collection(str(tmp_path))
    collection.close()
    Path(tmp_path, KEYWORD_INDEX_FILENAME).unlink()

    reopened = get_or_create_local_collection(path=str(tmp_path))
    try:
        assert set(
            _ids(
                reopened.search_by_keywords(
                    "default",
                    query="上海",
                    filters=ACCOUNT_A,
                )
            )
        ) == {"a1", "a2"}
    finally:
        reopened.close()


def test_keyword_search_rebuilds_when_tokenizer_version_changes(tmp_path):
    collection = _new_collection(str(tmp_path))
    collection.close()
    conn = sqlite3.connect(Path(tmp_path, KEYWORD_INDEX_FILENAME))
    try:
        conn.execute("UPDATE meta SET value = '0' WHERE key = 'tokenizer_version'")
        conn.commit()
    finally:
        conn.close()

    reopened = get_or_create_local_collection(path=str(tmp_path))
    try:
        assert set(
            _ids(
                reopened.search_by_keywords(
                    "default",
                    query="上海",
                    filters=ACCOUNT_A,
                )
            )
        ) == {"a1", "a2"}
    finally:
        reopened.close()


def test_keyword_search_rebuilds_after_delete_all(collection):
    collection.delete_all_data()

    assert (
        collection.search_by_keywords(
            "default",
            query="上海",
            filters=ACCOUNT_A,
        ).data
        == []
    )


def test_keyword_search_reports_missing_jieba_dependency(tmp_path, monkeypatch):
    def missing_jieba():
        raise ImportError("jieba")

    monkeypatch.setattr(
        "openviking.storage.vectordb.collection.local_collection.load_jieba",
        missing_jieba,
    )
    collection = get_or_create_local_collection(meta_data=SCHEMA, path=str(tmp_path))
    try:
        with pytest.raises(FailedPreconditionError, match="openviking\\[local-bm25\\]"):
            collection.search_by_keywords("default", query="上海")
    finally:
        collection.close()


def test_local_adapter_retains_content_for_keyword_search(tmp_path):
    from openviking.storage.collection_schemas import CollectionSchemas
    from openviking.storage.vectordb_adapters.local_adapter import LocalCollectionAdapter

    adapter = LocalCollectionAdapter("context", str(tmp_path), "default")
    try:
        adapter.create_collection(
            "context",
            CollectionSchemas.context_collection("context", 4),
            distance="cosine",
            sparse_weight=0,
            index_name="default",
        )
        adapter.upsert(
            [
                {
                    "id": "doc-1",
                    "uri": "viking://resources/doc-1",
                    "vector": [1.0, 0.0, 0.0, 0.0],
                    "content": "上海天气预报",
                },
                {
                    "id": "doc-2",
                    "uri": "viking://resources/doc-2",
                    "vector": [0.0, 1.0, 0.0, 0.0],
                    "content": "上海美食",
                },
            ]
        )

        records = adapter.search_by_keywords(query="预报", fields=["content"], limit=10)

        assert [record["id"] for record in records] == ["doc-1"]
    finally:
        adapter.close()
