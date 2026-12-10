# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Shared Item operations for VikingDB private and API-key data-plane collections."""

from __future__ import annotations

import math
from typing import Any, Dict, List, Optional

from openviking.core.item_search import decode_item_attrs
from openviking.storage.errors import VikingDBException
from openviking.storage.expr import required_account_ids

from .vikingdb_query_scope import is_account_sharded, is_search_or_agg, with_account_partition


def supports_item_catalog(meta: dict[str, Any]) -> bool:
    fields = {f["FieldName"]: f for f in meta.get("Fields", [])}
    ids, attrs = fields.get("item_uuids", {}), fields.get("item_attrs", {})
    return (
        is_account_sharded(meta)
        and fields.get("uri", {}).get("FieldType") == "path"
        and ids.get("FieldType") == "list<string>"
        and ids.get("MountPathField") == "uri"
        and ids.get("InheritanceMode") == "union"
        and attrs.get("FieldType") == "list<string>"
        and not attrs.get("MountPathField")
        and not attrs.get("InheritanceMode")
    )


class VikingDBItemCollectionMixin:
    def _item_metadata(self) -> Dict[str, Any] | None:
        return self.meta_data

    def _prepare_data_request(self, path: str, data: Dict[str, Any]) -> Dict[str, Any]:
        if is_search_or_agg(path):
            meta = self._item_metadata()
            account_sharded = meta is not None and is_account_sharded(meta)
            shard_field = self.meta_data.get("ShardBy", self.meta_data.get("PartitionBy"))
            if account_sharded or (meta is None and shard_field in (None, "account_id")):
                data = with_account_partition(data, require_scope=account_sharded)
        elif path.endswith("/update"):
            rows = data.get("data", [])
            data = {
                **data,
                "data": [{k: v for k, v in row.items() if k != "account_id"} for row in rows],
            }
        return data

    def search_item_groups(
        self,
        index_name: str,
        *,
        dense_vector: Optional[List[float]] = None,
        sparse_vector: Optional[Dict[str, float]] = None,
        filters: Optional[Dict[str, Any]] = None,
        max_groups: int = 10,
        aggregation: str = "max",
        score_threshold: Optional[float] = None,
        keywords_query: Optional[str] = None,
        keywords_args: Optional[Dict[str, Any]] = None,
    ) -> list[dict[str, Any]]:
        if keywords_query is None and not dense_vector:
            raise ValueError("VikingDB Item search requires a dense query vector")
        if aggregation not in ("max", "sum"):
            raise ValueError("Item aggregation must be max or sum")
        if type(max_groups) is not int or max_groups <= 0:
            raise ValueError("Item group limit must be a positive integer")

        partitions = required_account_ids(filters)
        if len(partitions) != 1:
            raise ValueError("VikingDB Item search requires one unconditional account_id equality")

        request: dict[str, Any] = {
            "project": self.project_name,
            "collection_name": self.collection_name,
            "index_name": index_name,
            "partition": partitions.pop(),
            "filter": filters,
            "group_by": {
                "item_ids_field": "item_uuids",
                "item_attrs_field": "item_attrs",
                "op": aggregation,
                "group_limit": max_groups,
                "record_per_group_limit": 1,
                "found_records_output_fields": [],
            },
        }
        if keywords_query is not None:
            path = "/api/vikingdb/data/search/keywords"
            request["query"] = keywords_query
            for key in ("bm25_k1", "bm25_b"):
                if keywords_args and key in keywords_args:
                    request[key] = keywords_args[key]
            if keywords_args and keywords_args.get("post_process_input_limit") is not None:
                request["advance"] = {
                    "post_process_input_limit": max(
                        keywords_args["post_process_input_limit"], max_groups
                    )
                }
        else:
            path = "/api/vikingdb/data/search/vector"
            request["dense_vector"] = dense_vector
            if sparse_vector:
                request["sparse_vector"] = sparse_vector
        return _parse_item_groups(self._data_post(path, request), score_threshold, path)


def _parse_item_groups(
    result: Any, score_threshold: float | None, action: str
) -> list[dict[str, Any]]:
    raw_groups = result.get("groups") if isinstance(result, dict) else None
    if not isinstance(raw_groups, list):
        raise VikingDBException(
            "Invalid VikingDB Item group response",
            error_type="invalid_response",
            retryable=False,
            action=action,
        )
    groups: list[dict[str, Any]] = []
    seen: set[str] = set()
    for row in raw_groups:
        item_id = row.get("item_id") if isinstance(row, dict) else None
        uri = row.get("item_uri") if isinstance(row, dict) else None
        score = row.get("item_score") if isinstance(row, dict) else None
        if (
            not isinstance(item_id, str)
            or not item_id
            or item_id in seen
            or not isinstance(uri, str)
            or not uri.strip("/")
            or isinstance(score, bool)
            or not isinstance(score, (int, float))
            or not math.isfinite(score)
        ):
            raise VikingDBException(
                "Invalid VikingDB Item group response",
                error_type="invalid_response",
                retryable=False,
                action=action,
            )
        seen.add(item_id)
        if score_threshold is None or score >= score_threshold:
            groups.append(
                {
                    "item_id": item_id,
                    "item_uri": uri,
                    "item_score": float(score),
                    "item_attrs": decode_item_attrs(row.get("item_attrs")),
                }
            )
    return groups
