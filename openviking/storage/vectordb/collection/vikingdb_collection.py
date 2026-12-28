# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Unified VikingDB V2 collection for private, Volcengine AK/SK, and API-key modes."""

from __future__ import annotations

import json
import math
from copy import deepcopy
from typing import Any, Dict, List, Optional

from openviking.core.item_search import decode_item_attrs
from openviking.observability.log_safety import safe_path_for_log, short_hash
from openviking.storage.errors import ConnectionError, VikingDBException
from openviking.storage.expr import required_account_ids
from openviking.storage.vectordb.collection.collection import Collection, ICollection
from openviking.storage.vectordb.collection.result import (
    AggregateResult,
    DataItem,
    FetchDataInCollectionResult,
    SearchResult,
    parse_remote_search_result,
)
from openviking.storage.vectordb.collection.vikingdb_clients import (
    ClientForConsoleApi,
    ClientForDataApi,
    ClientForDataApiWithApiKey,
    VikingDBClient,
)
from openviking.utils.search_filters import VALID_TIME_FIELDS
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)


def is_account_sharded(meta: dict[str, Any]) -> bool:
    return meta.get("ShardBy", meta.get("PartitionBy")) == "account_id"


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


def _sanitize_uri_value(value: Any) -> Any:
    if not isinstance(value, str):
        return value
    stripped = value.strip()
    if stripped in {"/", "viking://"}:
        return "/"
    if stripped.startswith("viking://"):
        stripped = stripped[len("viking://") :]
    stripped = stripped.strip("/")
    return f"/{stripped}" if stripped else None


def _sanitize_row(row: Dict[str, Any]) -> Dict[str, Any]:
    """Normalize top-level URI fields and omit unset fields without mutating nested JSON values."""
    normalized: Dict[str, Any] = {}
    for key, val in row.items():
        if val is None:
            continue
        if key in ("uri", "parent_uri"):
            cleaned = _sanitize_uri_value(val)
            if cleaned is not None:
                normalized[key] = cleaned
            continue
        if key == "sparse_vector" and val == {}:
            continue
        normalized[key] = val
    return normalized


def _sanitize_payload(obj: Any) -> Any:
    """Normalize URI fields, drop None entries, and map date_time range -> time_range."""
    if isinstance(obj, list):
        return [item for raw in obj if (item := _sanitize_payload(raw)) is not None]
    if not isinstance(obj, dict):
        return obj

    source = obj
    if (
        source.get("field") in ("uri", "parent_uri")
        and "conds" in source
        and isinstance(source["conds"], list)
    ):
        conds = [
            v
            for x in source["conds"]
            if (v := (_sanitize_uri_value(x) if isinstance(x, str) else _sanitize_payload(x)))
        ]
        if not conds:
            return None
        source = {**source, "conds": conds}

    if source.get("op") == "prefix" and "prefix" in source:
        prefix = _sanitize_uri_value(source.get("prefix"))
        if prefix is None:
            return None
        source = {**source, "prefix": prefix}

    normalized: Dict[str, Any] = {}
    for key, val in source.items():
        cleaned = (
            _sanitize_uri_value(val) if key in ("uri", "parent_uri") else _sanitize_payload(val)
        )
        if cleaned is not None:
            normalized[key] = cleaned
    if not normalized:
        return None
    if normalized.get("op") in ("and", "or") and not normalized.get("conds"):
        return None
    if normalized.get("op") == "range" and normalized.get("field") in VALID_TIME_FIELDS:
        normalized["op"] = "time_range"
    return normalized


def _build_response_error(response: Any, action: str) -> ConnectionError:
    try:
        result = response.json()
    except json.JSONDecodeError:
        result = {}

    code: Any = None
    message = response.text
    if isinstance(result, dict):
        meta = result.get("ResponseMetadata")
        meta_err = meta.get("Error") if isinstance(meta, dict) else None
        if isinstance(meta_err, dict):
            code = meta_err.get("Code")
            message = meta_err.get("Message") or response.text
        else:
            code = result.get("code")
            message = (
                result.get("message") or result.get("msg") or result.get("error") or response.text
            )

    status_code = response.status_code
    error_type = (
        "http_client_error"
        if 400 <= status_code < 500
        else "http_server_error"
        if status_code >= 500
        else "http_error"
    )
    detail = f"{code} {message}" if code else str(message)
    return ConnectionError(
        f"Request to {action} failed: {status_code} {detail}",
        status_code=status_code,
        code=str(code) if code is not None else None,
        error_type=error_type,
        retryable=status_code == 429 or status_code >= 500,
        action=action,
    )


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


def get_or_create_volcengine_collection(
    config: Dict[str, Any], meta_data: Dict[str, Any]
) -> Collection:
    """Create (idempotently) and return a Volcengine AK/SK VikingDB collection."""
    ak = config.get("AK")
    sk = config.get("SK")
    region = config.get("Region")
    session_token = config.get("SessionToken")
    console_host = config.get("ConsoleHost")
    data_host = config.get("DataHost")
    if not ak or not sk or not region:
        raise ValueError("AK, SK, and Region are required in config")
    collection_name = meta_data.get("CollectionName")
    if not collection_name:
        raise ValueError("CollectionName is required in config")

    client = ClientForConsoleApi(ak, sk, region, host=console_host, session_token=session_token)
    response = client.console_request("CreateVikingdbCollection", meta_data)
    logger.debug("Collection creation response received http_status=%d", response.status_code)
    if response.status_code != 200:
        error = _build_response_error(response, "CreateVikingdbCollection")
        if "AlreadyExists" not in (error.code or ""):
            raise error

    logger.debug("Collection %s created successfully", short_hash(str(collection_name)))
    return Collection(
        VikingDBCollection.from_volcengine(
            ak,
            sk,
            region,
            session_token=session_token,
            meta_data=meta_data,
            console_host=console_host,
            data_host=data_host,
        )
    )


class VikingDBCollection(ICollection):
    """Unified VikingDB V2 collection implementation across all auth/deployment modes."""

    def __init__(
        self,
        host: Optional[str] = None,
        headers: Optional[Dict[str, str]] = None,
        meta_data: Optional[Dict[str, Any]] = None,
        *,
        data_client: Any = None,
        console_client: Any = None,
        allow_ddl: bool = False,
    ):
        super().__init__()
        if data_client is None:
            if not host:
                raise ValueError("host or data_client is required for VikingDBCollection")
            data_client = VikingDBClient(host, headers)
            console_client = data_client
        self.data_client = data_client
        self.console_client = console_client
        self._allow_ddl = allow_ddl
        self.meta_data = deepcopy(meta_data) if meta_data is not None else {}
        self.project_name = self.meta_data.get("ProjectName", "default")
        self.collection_name = self.meta_data.get("CollectionName", "")
        self.index_name = self.meta_data.get("IndexName", "default")

    @classmethod
    def from_volcengine(
        cls,
        ak: str,
        sk: str,
        region: str,
        host: Optional[str] = None,
        session_token: Optional[str] = None,
        meta_data: Optional[Dict[str, Any]] = None,
        *,
        console_host: Optional[str] = None,
        data_host: Optional[str] = None,
    ) -> VikingDBCollection:
        return cls(
            meta_data=meta_data,
            data_client=ClientForDataApi(
                ak, sk, region, data_host or host, session_token=session_token
            ),
            console_client=ClientForConsoleApi(
                ak, sk, region, console_host or host, session_token=session_token
            ),
            allow_ddl=True,
        )

    @classmethod
    def from_api_key(
        cls,
        api_key: str,
        host: Optional[str] = None,
        region: Optional[str] = None,
        meta_data: Optional[Dict[str, Any]] = None,
    ) -> VikingDBCollection:
        resolved_host = (host or "").rstrip("/") or (
            ClientForDataApi._global_host.get(region or "") if region else None
        )
        if not resolved_host:
            raise ValueError("host or region is required for Volcengine API key data-plane access")
        return cls(
            meta_data=meta_data,
            data_client=ClientForDataApiWithApiKey(api_key, resolved_host),
            console_client=None,
            allow_ddl=False,
        )

    # ── Console / control-plane transport ──

    def _require_console(self, op: str) -> None:
        if self.console_client is None:
            raise NotImplementedError(f"VikingDB data-plane-only mode does not support {op}")

    def _require_ddl(self, op: str) -> None:
        self._require_console(op)
        if not self._allow_ddl:
            raise NotImplementedError(f"{op} is not supported; manage collection/index out of band")

    def _console_call(
        self,
        action: str,
        payload: Dict[str, Any],
        *,
        raise_on_error: bool = False,
        fallback_data_key: bool = False,
    ):
        response = self.console_client.console_request(action, payload)
        if response.status_code != 200:
            if raise_on_error:
                raise _build_response_error(response, action)
            logger.debug("Vector console request failed http_status=%d", response.status_code)
            return {}
        try:
            result = response.json()
            if "Result" in result:
                return result["Result"]
            return result.get("data", {}) if fallback_data_key else {}
        except json.JSONDecodeError:
            if raise_on_error:
                raise _build_response_error(response, action)
            return {}

    # ── Data-plane transport ──

    def _prepare_data_request(self, path: str, data: Dict[str, Any]) -> Dict[str, Any]:
        if path.startswith("/api/vikingdb/data/search/") or path == "/api/vikingdb/data/agg":
            has_console = self.console_client is not None
            account_sharded = has_console and is_account_sharded(self.meta_data)
            shard_field = self.meta_data.get("ShardBy", self.meta_data.get("PartitionBy"))
            if account_sharded or (not has_console and shard_field in (None, "account_id")):
                scopes = required_account_ids(data.get("filter"))
                if len(scopes) == 1:
                    scope = scopes.pop()
                    if data.get("partition", scope) != scope:
                        raise ValueError("VikingDB partition does not match the account_id filter")
                    return {**data, "partition": scope}
                if account_sharded:
                    raise ValueError("VikingDB partitioned queries require one account_id scope")
        return data

    def _data_post(self, path: str, data: Dict[str, Any]):
        if path == "/api/vikingdb/data/upsert":
            safe_data = {
                k: [_sanitize_row(row) for row in v] if k == "data" and isinstance(v, list) else v
                for k, v in data.items()
                if v is not None
            }
        else:
            safe_data = _sanitize_payload(data)
        has_explicit_partition = "partition" in safe_data
        safe_data = self._prepare_data_request(path, safe_data)
        response = self.data_client.do_req("POST", path, req_body=safe_data)
        if (
            self.console_client is None
            and response.status_code == 400
            and not has_explicit_partition
            and "partition" in safe_data
            and not is_account_sharded(self.meta_data)
            and "partition_by not found" in response.text
        ):
            # Data-plane API key cannot describe existing indexes; retry once without
            # inferred partition if the collection is unsharded.
            safe_data = {k: v for k, v in safe_data.items() if k != "partition"}
            response = self.data_client.do_req("POST", path, req_body=safe_data)
        if response.status_code != 200:
            raise _build_response_error(response, path)
        try:
            return response.json().get("result", {})
        except json.JSONDecodeError as exc:
            logger.info(
                "Invalid JSON response from %s error_type=%s",
                safe_path_for_log(str(path)),
                type(exc).__name__,
            )
            raise ConnectionError(
                f"Request to {path} failed: invalid JSON response",
                error_type="invalid_response",
                retryable=False,
                action=path,
            ) from exc

    def _base_payload(self, index_name: Optional[str] = None) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "project": self.project_name,
            "collection_name": self.collection_name,
        }
        if index_name is not None:
            payload["index_name"] = index_name
        return payload

    # ── Collection & index metadata / DDL ──

    def update(self, fields: Optional[Dict[str, Any]] = None, description: Optional[str] = None):
        self._require_console("update")
        data: Dict[str, Any] = {
            "ProjectName": self.project_name,
            "CollectionName": self.collection_name,
        }
        if fields:
            data["Fields"] = fields
        if description is not None:
            data["Description"] = description
        return self._console_call("UpdateVikingdbCollection", data, fallback_data_key=True)

    def get_meta_data(self, *, raise_on_error: bool = False):
        if self.console_client is None:
            if self.meta_data.get("Fields"):
                return deepcopy(self.meta_data)
            from openviking.storage.collection_schemas import CollectionSchemas

            schema = CollectionSchemas.context_collection(
                self.collection_name,
                int(self.meta_data.get("VectorDim") or self.meta_data.get("Dimension") or 0),
            )
            return {
                "ProjectName": self.project_name,
                "CollectionName": self.collection_name,
                "IndexName": self.index_name,
                "Description": "data-plane only backend",
                "Fields": [
                    *schema.get("Fields", []),
                    {"FieldName": "item_uuids", "FieldType": "list<string>"},
                    {"FieldName": "item_attrs", "FieldType": "list<string>"},
                ],
                "ScalarIndex": schema.get("ScalarIndex", []),
                "FullText": schema.get("FullText", []),
            }
        metadata = self._console_call(
            "GetVikingdbCollection",
            {"ProjectName": self.project_name, "CollectionName": self.collection_name},
            raise_on_error=raise_on_error,
        )
        if metadata and metadata.get("CollectionName") == self.collection_name:
            self.meta_data = {**self.meta_data, **metadata}
        return metadata

    def close(self):
        pass

    def drop(self):
        self._require_ddl("drop")
        return self._console_call(
            "DeleteVikingdbCollection",
            {"ProjectName": self.project_name, "CollectionName": self.collection_name},
            fallback_data_key=True,
        )

    def create_index(self, index_name: str, meta_data: Dict[str, Any]):
        self._require_ddl("create_index")
        data = {
            **deepcopy(meta_data),
            "IndexName": index_name,
            "ProjectName": self.project_name,
            "CollectionName": self.collection_name,
        }
        response = self.console_client.console_request("CreateVikingdbIndex", data)
        if response.status_code != 200:
            error = _build_response_error(response, "CreateVikingdbIndex")
            if "AlreadyExists" not in (error.code or ""):
                raise error

    def has_index(self, index_name: str):
        indexes = self.list_indexes()
        return index_name in indexes if isinstance(indexes, list) else False

    def get_index(self, index_name: str):
        if self.console_client is None:
            return None
        return self.get_index_meta_data(index_name)

    def list_indexes(self):
        if self.console_client is None:
            return [self.index_name]
        return self._console_call(
            "ListVikingdbIndex",
            {"ProjectName": self.project_name, "CollectionName": self.collection_name},
        )

    def update_index(
        self,
        index_name: str,
        scalar_index: Optional[List[str]] = None,
        description: Optional[str] = None,
    ):
        self._require_ddl("update_index")
        data: Dict[str, Any] = {
            "ProjectName": self.project_name,
            "CollectionName": self.collection_name,
            "IndexName": index_name,
        }
        if scalar_index is not None:
            data["ScalarIndex"] = scalar_index
        if description is not None:
            data["Description"] = description
        return self._console_call("UpdateVikingdbIndex", data, fallback_data_key=True)

    def get_index_meta_data(self, index_name: str):
        if self.console_client is None:
            if index_name != self.index_name:
                return None
            return {"IndexName": self.index_name, "Description": "data-plane only backend"}
        return self._console_call(
            "GetVikingdbIndex",
            {
                "ProjectName": self.project_name,
                "CollectionName": self.collection_name,
                "IndexName": index_name,
            },
        )

    def drop_index(self, index_name: str):
        self._require_ddl("drop_index")
        return self._console_call(
            "DeleteVikingdbIndex",
            {
                "ProjectName": self.project_name,
                "CollectionName": self.collection_name,
                "IndexName": index_name,
            },
            fallback_data_key=True,
        )

    # ── Data-plane CRUD ──

    def upsert_data(self, data_list: List[Dict[str, Any]], ttl: int = 0):
        return self._data_post(
            "/api/vikingdb/data/upsert",
            {
                **self._base_payload(),
                "data": data_list,
                "ttl": ttl,
                "ignore_unknown_fields": not any(row.get("item_uuids") for row in data_list),
            },
        )

    def fetch_data(
        self, primary_keys: List[Any], output_fields: Optional[List[str]] = None
    ) -> FetchDataInCollectionResult:
        payload: Dict[str, Any] = {
            **self._base_payload(),
            "ids": primary_keys,
            "ignore_unknown_fields": True,
        }
        if output_fields is not None:
            payload["output_fields"] = output_fields
        resp = self._data_post("/api/vikingdb/data/fetch_in_collection", payload)
        result = FetchDataInCollectionResult()
        if isinstance(resp, dict):
            if "fetch" in resp:
                result.items = [
                    DataItem(id=item.get("id"), fields=item.get("fields"))
                    for item in resp.get("fetch", [])
                ]
            if "ids_not_exist" in resp:
                result.ids_not_exist = resp.get("ids_not_exist", [])
        return result

    def delete_data(self, primary_keys: List[Any]):
        return self._data_post(
            "/api/vikingdb/data/delete",
            {**self._base_payload(), "ids": primary_keys},
        )

    def delete_all_data(self):
        return self._data_post(
            "/api/vikingdb/data/delete",
            {**self._base_payload(), "del_all": True},
        )

    # ── Data-plane search & aggregation ──

    def _search(
        self,
        endpoint: str,
        index_name: str,
        *,
        limit: int = 10,
        offset: int = 0,
        filters: Optional[Dict[str, Any]] = None,
        output_fields: Optional[List[str]] = None,
        **extra: Any,
    ) -> SearchResult:
        payload: Dict[str, Any] = {
            **self._base_payload(index_name),
            **{k: v for k, v in extra.items() if v is not None},
            "filter": filters,
            "output_fields": output_fields,
            "limit": limit,
            "offset": offset,
            "ignore_unknown_fields": True,
        }
        return parse_remote_search_result(
            self._data_post(f"/api/vikingdb/data/search/{endpoint}", payload)
        )

    def search_by_vector(
        self,
        index_name: str,
        dense_vector: Optional[List[float]] = None,
        limit: int = 10,
        offset: int = 0,
        filters: Optional[Dict[str, Any]] = None,
        sparse_vector: Optional[Dict[str, float]] = None,
        output_fields: Optional[List[str]] = None,
        advance: Optional[Dict[str, Any]] = None,
        return_detail_info: bool = False,
    ) -> SearchResult:
        if dense_vector is None and sparse_vector is None:
            raise ValueError("At least one of dense_vector or sparse_vector is required")
        return self._search(
            "vector",
            index_name,
            limit=limit,
            offset=offset,
            filters=filters,
            output_fields=output_fields,
            dense_vector=dense_vector,
            sparse_vector=sparse_vector or None,
            advance=advance,
            return_detail_info=True if return_detail_info else None,
        )

    def search_by_id(
        self,
        index_name: str,
        id: Any,
        limit: int = 10,
        offset: int = 0,
        filters: Optional[Dict[str, Any]] = None,
        output_fields: Optional[List[str]] = None,
    ) -> SearchResult:
        return self._search(
            "id",
            index_name,
            limit=limit,
            offset=offset,
            filters=filters,
            output_fields=output_fields,
            id=id,
        )

    def search_by_multimodal(
        self,
        index_name: str,
        text: Optional[str] = None,
        image: Optional[Any] = None,
        video: Optional[Any] = None,
        limit: int = 10,
        offset: int = 0,
        filters: Optional[Dict[str, Any]] = None,
        output_fields: Optional[List[str]] = None,
    ) -> SearchResult:
        return self._search(
            "multi_modal",
            index_name,
            limit=limit,
            offset=offset,
            filters=filters,
            output_fields=output_fields,
            text=text,
            image=image,
            video=video,
        )

    def search_by_random(
        self,
        index_name: str,
        limit: int = 10,
        offset: int = 0,
        filters: Optional[Dict[str, Any]] = None,
        output_fields: Optional[List[str]] = None,
        advance: Optional[Dict[str, Any]] = None,
    ) -> SearchResult:
        return self._search(
            "random",
            index_name,
            limit=limit,
            offset=offset,
            filters=filters,
            output_fields=output_fields,
            advance=advance,
        )

    def search_by_keywords(
        self,
        index_name: str,
        keywords: Optional[List[str]] = None,
        query: Optional[str] = None,
        limit: int = 10,
        offset: int = 0,
        filters: Optional[Dict[str, Any]] = None,
        output_fields: Optional[List[str]] = None,
        mode: Optional[str] = None,
        fields: Optional[List[str]] = None,
        bm25_k1: Optional[float] = None,
        bm25_b: Optional[float] = None,
        advance: Optional[Dict[str, Any]] = None,
    ) -> SearchResult:
        return self._search(
            "keywords",
            index_name,
            limit=limit,
            offset=offset,
            filters=filters,
            output_fields=output_fields,
            keywords=keywords,
            query=query,
            mode=mode,
            fields=fields,
            bm25_k1=bm25_k1,
            bm25_b=bm25_b,
            advance=advance,
        )

    def search_by_scalar(
        self,
        index_name: str,
        field: str,
        order: Optional[str] = "desc",
        limit: int = 10,
        offset: int = 0,
        filters: Optional[Dict[str, Any]] = None,
        output_fields: Optional[List[str]] = None,
    ) -> SearchResult:
        return self._search(
            "scalar",
            index_name,
            limit=limit,
            offset=offset,
            filters=filters,
            output_fields=output_fields,
            field=field,
            order=order,
        )

    def aggregate_data(
        self,
        index_name: str,
        op: str = "count",
        field: Optional[str] = None,
        filters: Optional[Dict[str, Any]] = None,
        cond: Optional[Dict[str, Any]] = None,
    ) -> AggregateResult:
        payload: Dict[str, Any] = {
            **self._base_payload(index_name),
            "op": op,
            "field": field,
            "filter": filters,
        }
        if cond is not None:
            payload["cond"] = cond
        resp = self._data_post("/api/vikingdb/data/agg", payload)
        result = AggregateResult(op=op, field=field)
        if isinstance(resp, dict):
            result.agg = resp["agg"] if "agg" in resp else resp
        return result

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
            **self._base_payload(index_name),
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
