# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Shared Item operations for VikingDB private and API-key data-plane collections."""

from __future__ import annotations

import math
from typing import Any, Dict, List, Optional

from openviking.storage.errors import VikingDBException
from openviking.storage.expr import required_account_ids
from openviking.storage.vector_ids import vector_record_id
from openviking.utils.tags import item_tags_filter

from .vikingdb_query_scope import is_account_sharded, is_search_or_agg, with_account_partition

_BATCH_SIZE = 100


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


def _uri(value: Any) -> str:
    if not isinstance(value, str) or not value.startswith("/"):
        raise ValueError("Catalog URI must be an absolute path")
    if "\0" in value or any(p in (".", "..") for p in value.split("/")):
        raise ValueError("Invalid Catalog URI")
    return value.rstrip("/") or "/"


def _id(scope: str, uri: str) -> str:
    return vector_record_id(scope, "viking://" + uri.lstrip("/"), level=0)


def _attrs(values: Any) -> list[str]:
    if not isinstance(values, list) or any(
        not isinstance(v, str) or "\0" in v or "=" not in v or not v.split("=", 1)[0]
        for v in values
    ):
        raise ValueError("item_attrs must contain key=value strings")
    return sorted(values)


class DirectoryItemDeclarations:
    """Item identity is the explicit directory L0 record, not a separate catalog."""

    def catalog_execute(self, request: dict[str, Any]) -> dict[str, Any]:
        op = request["op"]
        if op not in (
            "declare_item",
            "validate_resource_update",
        ):
            # The ordinary vector lifecycle already moves and deletes Item roots.
            raise NotImplementedError(f"VikingDB Catalog operation is not supported: {op}")
        if op == "validate_resource_update" and request.get("as_item") is False:
            # The ordinary update plan removes the L0 records of deleted directories.
            return {"valid": True}
        scope = request.get("scope")
        if not isinstance(scope, str) or not scope or "\0" in scope:
            raise ValueError("Catalog requires an account scope")
        uri = _uri(request["uri"])
        if op == "declare_item":
            # A new Skill seeds its identity in the normal L0 merge, which already
            # reads the stored record and keeps any existing declaration.
            own = (
                {}
                if request.get("new_skill")
                else self._fetch_item_roots(scope, [uri]).get(uri, {})
            )
            existing = own.get("item_uuids") or []
            attrs = _attrs(request["item_attrs"]) if "item_attrs" in request else None
            if existing and attrs is not None and attrs != sorted(own.get("item_attrs") or []):
                raise ValueError("item_attrs cannot change after an Item is declared")
            ids = request.get("item_uuids", [])
            if "item_uuids" in request and (
                not isinstance(ids, list)
                or len(ids) != 1
                or not isinstance(ids[0], str)
                or not ids[0]
                or "\0" in ids[0]
            ):
                raise ValueError("Item declaration requires one item_uuids value")
            if not (existing or ids):
                return {"has_root_record": bool(own)}
            return {
                "uri": uri,
                "item_uuid": (existing or ids)[0],
                "item_attrs": own.get("item_attrs") if existing else attrs or [],
                "index_with_root": not existing,
                "has_root_record": bool(own),
            }

        rows = self._fetch_item_roots(scope, [_uri(p) for p in request.get("uris", [])])
        if any(p != uri and row.get("item_uuids") for p, row in rows.items()):
            raise ValueError("Cannot replace a resource root containing independent child Items")
        return {"valid": True}


class VikingDBItemCollectionMixin(DirectoryItemDeclarations):
    def _item_metadata(self) -> Dict[str, Any] | None:
        return self.meta_data

    def _prepare_data_request(self, path: str, data: Dict[str, Any]) -> Dict[str, Any]:
        is_query = is_search_or_agg(path)
        meta = self._item_metadata()
        account_sharded = meta is not None and is_account_sharded(meta)
        if is_query:
            shard_field = self.meta_data.get("ShardBy", self.meta_data.get("PartitionBy"))
            if account_sharded or (meta is None and shard_field in (None, "account_id")):
                data = with_account_partition(data, require_scope=account_sharded)
        elif meta is None or account_sharded:
            if (
                meta is not None
                and ("ids" in data or path.endswith("/update"))
                and not data.get("partition_by")
            ):
                raise ValueError("VikingDB partitioned point operations require partition_by")
            if path.endswith("/update") and data.get("partition_by"):
                scope = data["partition_by"]
                rows = data.get("data", [])
                if any(row.get("account_id", scope) != scope for row in rows):
                    raise ValueError("VikingDB updates cannot change the account_id partition")
                # ShardBy selects the record's partition and cannot be updated,
                # even when a full OV record repeats its current account_id.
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
        item_tags: Optional[List[str]] = None,
        max_groups: int = 10,
        aggregation: str = "max",
        score_threshold: Optional[float] = None,
        filter_only: bool = False,
        keywords_query: Optional[str] = None,
        keywords_args: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        if not filter_only and keywords_query is None and not dense_vector:
            raise ValueError("VikingDB Item search requires a dense query vector")
        if aggregation not in ("max", "sum"):
            raise ValueError("Item aggregation must be max or sum")
        if type(max_groups) is not int or max_groups <= 0:
            raise ValueError("Item group limit must be a positive integer")

        meta = self._item_metadata()
        if meta is not None and not supports_item_catalog(meta):
            raise NotImplementedError(
                "VikingDB Item search requires a pre-created account-partitioned collection "
                "with union-inherited item_uuids and non-inherited item_attrs"
            )
        partitions = required_account_ids(filters)
        if len(partitions) != 1:
            raise ValueError("VikingDB Item search requires one unconditional account_id equality")
        request = {
            "project": self.project_name,
            "collection_name": self.collection_name,
            "index_name": index_name,
            "partition": partitions.pop(),
            "filter": filters,
        }
        if filter_only:
            return self._filter_item_groups(
                request, max_groups=max_groups, score_threshold=score_threshold, item_tags=item_tags
            )

        if item_tags:
            request["filter"] = item_tags_filter(filters or {}, item_tags)
        request["group_by"] = {
            "item_ids_field": "item_uuids",
            "item_attrs_field": "item_attrs",
            "op": aggregation,
            "group_limit": max_groups,
            # Only group metadata is used. VikingDB requires at least one member.
            "record_per_group_limit": 1,
            "found_records_output_fields": [],
        }
        if keywords_query is not None:
            path = "/api/vikingdb/data/search/keywords"
            request["query"] = keywords_query
            if keywords_args:
                for key in ("bm25_k1", "bm25_b"):
                    if key in keywords_args:
                        request[key] = keywords_args[key]
                input_limit = keywords_args.get("post_process_input_limit")
                if input_limit is not None:
                    request["advance"] = {"post_process_input_limit": max(input_limit, max_groups)}
        else:
            path = "/api/vikingdb/data/search/vector"
            request["dense_vector"] = dense_vector
            if sparse_vector:
                request["sparse_vector"] = sparse_vector
        return _parse_item_groups(self._data_post(path, request), score_threshold, path)

    def _fetch_item_roots(self, scope: str, uris: list[str]) -> dict[str, dict[str, Any]]:
        paths = {_id(scope, uri): uri for uri in uris}
        ids = list(paths)
        rows = {}
        for start in range(0, len(ids), _BATCH_SIZE):
            request = {
                "project": self.project_name,
                "collection_name": self.collection_name,
                "partition_by": scope,
                "ids": ids[start : start + _BATCH_SIZE],
                "output_fields": ["account_id", "uri", "level", "item_uuids", "item_attrs"],
            }
            if self._item_metadata() is None:
                request["ignore_unknown_fields"] = True
            result = self._data_post("/api/vikingdb/data/fetch_in_collection", request)
            if not isinstance(result.get("fetch"), list):
                raise VikingDBException("Invalid VikingDB Catalog fetch response")
            for item in result["fetch"]:
                row = item["fields"]
                uri = _uri(row.get("uri"))
                item_ids = row.get("item_uuids")
                if (
                    row.get("account_id") != scope
                    or row.get("level") != 0
                    or paths.get(item["id"]) != uri
                    or item_ids is not None
                    and (
                        not isinstance(item_ids, list)
                        or len(item_ids) > 1
                        or any(not isinstance(v, str) or not v or "\0" in v for v in item_ids)
                    )
                ):
                    raise ValueError("Invalid account-scoped Catalog record")
                rows[uri] = row
        return rows

    def _resolve_item_roots(self, scope: str, uris: list[str]):
        chains = {}
        for uri in uris:
            chain = []
            current = uri
            while current:
                chain.append(current)
                current = current.rsplit("/", 1)[0]
            chains[uri] = chain
        rows = self._fetch_item_roots(scope, [p for chain in chains.values() for p in chain])
        return {
            uri: [rows[p] for p in chain if rows.get(p, {}).get("item_uuids")]
            for uri, chain in chains.items()
        }

    def _filter_item_groups(
        self,
        request: dict[str, Any],
        *,
        max_groups: int,
        score_threshold: float | None,
        item_tags: list[str] | None = None,
    ) -> dict[str, Any]:
        """Enumerate scalar matches without an ANN recall window or similarity scores."""
        scope = request["partition"]
        groups: dict[str, dict[str, Any]] = {}
        offset = 0
        while True:
            result = self._data_post(
                "/api/vikingdb/data/search/scalar",
                {
                    **request,
                    "limit": _BATCH_SIZE,
                    "offset": offset,
                    "output_fields": ["uri", "item_uuids", "search_tags"]
                    if item_tags
                    else ["uri", "item_uuids"],
                },
            )
            page = result.get("data")
            if not isinstance(page, list):
                raise VikingDBException("Invalid VikingDB Item scalar response")
            if not page:
                break
            members = []
            for item in page:
                fields = item["fields"]
                item_uuids = fields.get("item_uuids")
                if not item_uuids:
                    continue
                uri = _uri(fields["uri"])
                for item_uuid in item_uuids:
                    root = groups.get(item_uuid)
                    root_uri = root["entity_uri"].rstrip("/") if root is not None else None
                    if root_uri is None or (uri != root_uri and not uri.startswith(root_uri + "/")):
                        members.append((uri, item_uuids, fields.get("search_tags") or []))
                        break
            if members:
                self._validate_schema()
                roots = self._resolve_item_roots(
                    scope, list(dict.fromkeys(uri for uri, _, _ in members))
                )
                for uri, item_uuids, member_tags in members:
                    for root in roots[uri]:
                        item_id = root["item_uuids"][0]
                        if item_tags and not all(
                            tag.lower() in member_tags or tag in (root.get("item_attrs") or [])
                            for tag in item_tags
                        ):
                            continue
                        if item_id in item_uuids:
                            groups[item_id] = {
                                "entity_id": item_id,
                                "entity_uri": root["uri"],
                                "entity_attrs": root.get("item_attrs"),
                                "entity_score": 0.0,
                            }
            if len(page) < _BATCH_SIZE:
                break
            offset += len(page)
        ordered = sorted(groups.values(), key=lambda g: g["entity_id"])
        if score_threshold is not None and score_threshold > 0:
            ordered = []
        return {"groups": ordered[:max_groups]}

    def _validate_schema(self) -> None:
        meta = self.meta_data
        if "Fields" not in meta and self._item_metadata() is None:
            # The engine checks the public data-plane Item schema.
            return
        fields = {f["FieldName"]: f for f in meta.get("Fields", [])}
        required = {"id": "string", "account_id": "string", "level": "int64"}
        if not supports_item_catalog(meta) or any(
            fields.get(name, {}).get("FieldType") != kind for name, kind in required.items()
        ):
            raise NotImplementedError(
                "VikingDB Catalog requires an account-partitioned collection with union inheritance"
            )

    def catalog_execute(self, request: dict[str, Any]) -> dict[str, Any]:
        if request.get("op") == "declare_item" or request.get("as_item") is not False:
            self._validate_schema()
        return super().catalog_execute(request)


def _parse_item_groups(result: Any, score_threshold: float | None, action: str) -> dict[str, Any]:
    def invalid() -> None:
        raise VikingDBException(
            "Invalid VikingDB Item group response",
            error_type="invalid_response",
            retryable=False,
            action=action,
        )

    if not isinstance(result, dict) or not isinstance(result.get("groups"), list):
        invalid()
    groups = []
    seen = set()
    for row in result["groups"]:
        if not isinstance(row, dict):
            invalid()
        item_id = row.get("item_id")
        uri = row.get("item_uri")
        score = row.get("item_score")
        attrs = row.get("item_attrs")
        if (
            not isinstance(item_id, str)
            or not item_id
            or item_id in seen
            or not isinstance(uri, str)
            or not uri.startswith(("/", "viking://"))
            or not uri.strip("/")
            or isinstance(score, bool)
            or not isinstance(score, (int, float))
            or not math.isfinite(score)
            or "item_attrs" not in row
            or (
                attrs is not None
                and (not isinstance(attrs, list) or any(not isinstance(a, str) for a in attrs))
            )
        ):
            invalid()
        seen.add(item_id)
        group = {
            "entity_id": item_id,
            "entity_score": float(score),
            "entity_uri": uri,
            "entity_attrs": attrs,
        }
        if score_threshold is None or score >= score_threshold:
            groups.append(group)
    return {"groups": groups}
