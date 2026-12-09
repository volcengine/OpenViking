# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import copy
import json
from typing import Any, Dict, List, Optional

from openviking.observability.log_safety import short_hash
from openviking.storage.errors import ConnectionError
from openviking.storage.vectordb.collection.collection import Collection, ICollection
from openviking.storage.vectordb.collection.result import (
    AggregateResult,
    DataItem,
    FetchDataInCollectionResult,
    SearchResult,
    parse_remote_search_result,
)
from openviking.storage.vectordb.collection.vikingdb_item_collection import (
    VikingDBItemCollectionMixin,
)
from openviking.storage.vectordb.collection.vikingdb_query_scope import (
    is_account_sharded,
    is_search_or_agg,
    with_account_partition,
)
from openviking.storage.vectordb.collection.volcengine_clients import (
    VIKING_DB_VERSION,
    ClientForConsoleApi,
    ClientForDataApi,
)
from openviking.utils.search_filters import VALID_TIME_FIELDS
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)


def get_or_create_volcengine_collection(config: Dict[str, Any], meta_data: Dict[str, Any]):
    """
    Get or create a Volcengine Collection.

    Args:
        config: Configuration dictionary containing AK, SK, Region.
        meta_data: Collection metadata.

    Returns:
        VolcengineCollection instance
    """
    # Extract configuration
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

    # Initialize Console client for creating Collection
    client = ClientForConsoleApi(ak, sk, region, host=console_host, session_token=session_token)

    # Try to create Collection
    try:
        params = {"Action": "CreateVikingdbCollection", "Version": VIKING_DB_VERSION}
        response = client.do_req("POST", req_params=params, req_body=meta_data)
        logger.debug("Collection creation response received http_status=%d", response.status_code)
        if response.status_code != 200:
            result = response.json()
            if "AlreadyExists" not in result.get("ResponseMetadata", {}).get("Error", {}).get(
                "Code", ""
            ):
                raise Exception(
                    f"Failed to create collection: {response.status_code} {response.text}"
                )
            # A create template is not metadata for a pre-existing collection.
            meta_data = {
                "ProjectName": meta_data.get("ProjectName", "default"),
                "CollectionName": collection_name,
            }
    except Exception as e:
        logger.debug("Failed to create collection: %s", type(e).__name__)
        raise e

    logger.debug("Collection %s created successfully", short_hash(str(collection_name)))
    return Collection(
        VolcengineCollection(
            ak,
            sk,
            region,
            session_token=session_token,
            meta_data=meta_data,
            console_host=console_host,
            data_host=data_host,
        )
    )


class VolcengineCollection(VikingDBItemCollectionMixin, ICollection):
    def __init__(
        self,
        ak: str,
        sk: str,
        region: str,
        host: Optional[str] = None,
        session_token: Optional[str] = None,
        meta_data: Optional[Dict[str, Any]] = None,
        *,
        console_host: Optional[str] = None,
        data_host: Optional[str] = None,
    ):
        self.console_client = ClientForConsoleApi(
            ak,
            sk,
            region,
            console_host or host,
            session_token=session_token,
        )
        self.data_client = ClientForDataApi(
            ak,
            sk,
            region,
            data_host or host,
            session_token=session_token,
        )
        self.meta_data = meta_data if meta_data is not None else {}
        self.project_name = self.meta_data.get("ProjectName", "default")
        self.collection_name = self.meta_data.get("CollectionName", "")

    @staticmethod
    def _build_response_error(response: Any, action: str) -> ConnectionError:
        try:
            result = response.json()
        except json.JSONDecodeError:
            result = {}

        metadata = result.get("ResponseMetadata", {}) if isinstance(result, dict) else {}
        error = metadata.get("Error", {}) if isinstance(metadata, dict) else {}
        code = error.get("Code", "UnknownError")
        message = error.get("Message", response.text)
        return ConnectionError(
            f"Request to {action} failed: {response.status_code} {code} {message}"
        )

    def _console_post(self, data: Dict[str, Any], action: str):
        params = {"Action": action, "Version": VIKING_DB_VERSION}
        response = self.console_client.do_req("POST", req_params=params, req_body=data)
        if response.status_code != 200:
            logger.debug("Vector provider request failed http_status=%d", response.status_code)
            return {}
        try:
            result = response.json()
            if "Result" in result:
                return result["Result"]
            return result.get("data", {})
        except json.JSONDecodeError:
            return {}

    def _console_get(
        self,
        params: Optional[Dict[str, Any]],
        action: str,
        *,
        raise_on_error: bool = False,
    ):
        if params is None:
            params = {}
        req_params = {"Action": action, "Version": VIKING_DB_VERSION}
        req_body = params
        response = self.console_client.do_req("POST", req_params=req_params, req_body=req_body)

        if response.status_code != 200:
            if raise_on_error:
                raise self._build_response_error(response, action)
            logger.debug("Vector provider request failed http_status=%d", response.status_code)
            return {}
        try:
            result = response.json()
            return result.get("Result", {})
        except json.JSONDecodeError:
            if raise_on_error:
                raise self._build_response_error(response, action)
            return {}

    @staticmethod
    def _sanitize_uri_value(v: Any) -> Any:
        """Remove viking:// prefix and normalize to /... format; return None for empty values"""
        if not isinstance(v, str):
            return v
        s = v.strip()
        if s in {"/", "viking://"}:
            return "/"
        if s.startswith("viking://"):
            s = s[len("viking://") :]
        s = s.strip("/")
        if not s:
            return None
        return f"/{s}"

    @classmethod
    def _sanitize_payload(cls, obj: Any) -> Any:
        """Recursively sanitize URI values in payload, including filter DSL."""
        # Dictionary node
        if isinstance(obj, dict):
            return cls._sanitize_dict_payload(obj)
        # List node: recursively process and filter out None elements
        if isinstance(obj, list):
            return cls._sanitize_list_payload(obj)
        # Other types remain unchanged
        return obj

    @classmethod
    def _sanitize_dict_payload(cls, obj: Dict[str, Any]) -> Any:
        """Sanitize dictionary-type payload"""
        # Handle filter DSL: must condition's conds list (for uri/parent_uri fields)
        field_name = obj.get("field")
        if (
            field_name in ("uri", "parent_uri")
            and "conds" in obj
            and isinstance(obj["conds"], list)
        ):
            new_conds = cls._sanitize_filter_conds(obj["conds"])
            if not new_conds:
                return None
            obj["conds"] = new_conds

        # Prefix matching: op=prefix
        if obj.get("op") == "prefix" and "prefix" in obj:
            if not cls._sanitize_prefix(obj):
                return None

        # Recursively process regular keys and directly sanitize uri/parent_uri fields
        new_obj = cls._sanitize_dict_keys(obj)
        if not new_obj:
            return None

        return new_obj

    @classmethod
    def _sanitize_filter_conds(cls, conds: List[Any]) -> List[Any]:
        """Sanitize conds list in filter DSL"""
        new_conds = []
        for x in conds:
            if isinstance(x, str):
                sv = cls._sanitize_uri_value(x)
                if sv:
                    new_conds.append(sv)
            else:
                y = cls._sanitize_payload(x)
                if y is not None:
                    new_conds.append(y)
        return new_conds

    @classmethod
    def _sanitize_prefix(cls, obj: Dict[str, Any]) -> bool:
        """Sanitize prefix value for prefix matching"""
        pv = cls._sanitize_uri_value(obj.get("prefix"))
        if pv is None:
            return False
        obj["prefix"] = pv
        return True

    @classmethod
    def _sanitize_dict_keys(cls, obj: Dict[str, Any]) -> Dict[str, Any]:
        """Sanitize regular keys and uri/parent_uri fields in dictionary"""
        new_obj: Dict[str, Any] = {}
        for k, v in obj.items():
            if k in ("uri", "parent_uri"):
                sv = cls._sanitize_uri_value(v)
                if sv is not None:
                    new_obj[k] = sv
                # Skip the key when sv is None to avoid empty Path
            else:
                y = cls._sanitize_payload(v)
                if y is not None:
                    new_obj[k] = y
        return new_obj

    @classmethod
    def _sanitize_list_payload(cls, obj: List[Any]) -> List[Any]:
        """Sanitize list-type payload"""
        sanitized_list = []
        for x in obj:
            y = cls._sanitize_payload(x)
            if y is not None:
                sanitized_list.append(y)
        return sanitized_list

    @classmethod
    def _normalize_date_time_filter(cls, obj: Any) -> Any:
        """Rewrite ``range`` nodes on date_time fields to VikingDB ``time_range``.

        OpenViking compiles ``TimeRange`` down to the internal ``range`` DSL, but the
        commercial data-plane expects ``time_range`` for date_time fields and ``range``
        only for numeric fields. Numeric ``range`` nodes are left untouched.
        """
        if isinstance(obj, list):
            return [cls._normalize_date_time_filter(item) for item in obj]
        if not isinstance(obj, dict):
            return obj

        normalized = {key: cls._normalize_date_time_filter(value) for key, value in obj.items()}
        if normalized.get("op") == "range" and normalized.get("field") in VALID_TIME_FIELDS:
            normalized["op"] = "time_range"
        return normalized

    def _data_post(self, path: str, data: Dict[str, Any], *, raise_for_status: bool = False):
        # Centralized sanitization at the request exit, covering all data API inputs
        safe_data = self._sanitize_payload(data)
        if isinstance(safe_data, dict) and "filter" in safe_data:
            safe_data["filter"] = self._normalize_date_time_filter(safe_data["filter"])
        if is_account_sharded(self.meta_data):
            if is_search_or_agg(path):
                safe_data = with_account_partition(safe_data)
            elif safe_data.get("partition_by") is not None:
                safe_data = self._prepare_data_request(path, safe_data)
        response = self.data_client.do_req("POST", path, req_body=safe_data)
        if response.status_code != 200:
            error = self._build_response_error(response, path)
            logger.debug("Vector provider request failed error_type=%s", type(error).__name__)
            if raise_for_status:
                raise error
            return {}
        try:
            result = response.json()
            return result.get("result", {})
        except json.JSONDecodeError:
            if raise_for_status:
                raise ConnectionError(f"Request to {path} failed: invalid JSON response")
            return {}

    def _item_metadata(self) -> Dict[str, Any] | None:
        return self.meta_data if "Fields" in self.meta_data else None

    def _item_post(self, path: str, data: Dict[str, Any]):
        return self._data_post(path, data, raise_for_status=True)

    def _data_get(self, path: str, params: Dict[str, Any]):
        response = self.data_client.do_req("GET", path, req_params=params)
        if response.status_code != 200:
            logger.debug("Vector provider request failed http_status=%d", response.status_code)
            return {}
        try:
            result = response.json()
            return result.get("result", {})
        except json.JSONDecodeError:
            return {}

    def update(self, fields: Optional[Dict[str, Any]] = None, description: Optional[str] = None):
        data = {
            "ProjectName": self.project_name,
            "CollectionName": self.collection_name,
        }
        if fields:
            data["Fields"] = fields
        if description is not None:
            data["Description"] = description

        return self._console_post(data, action="UpdateVikingdbCollection")

    def get_meta_data(self, *, raise_on_error: bool = False):
        params = {
            "ProjectName": self.project_name,
            "CollectionName": self.collection_name,
        }
        metadata = self._console_get(
            params,
            action="GetVikingdbCollection",
            raise_on_error=raise_on_error,
        )
        if metadata and metadata.get("CollectionName") == self.collection_name:
            self.meta_data = {**self.meta_data, **metadata}
        return metadata

    def close(self):
        pass

    def drop(self):
        data = {
            "ProjectName": self.project_name,
            "CollectionName": self.collection_name,
        }
        return self._console_post(data, action="DeleteVikingdbCollection")

    def create_index(self, index_name: str, meta_data: Dict[str, Any]):
        data = copy.deepcopy(meta_data)
        data["IndexName"] = index_name
        data["ProjectName"] = self.project_name
        data["CollectionName"] = self.collection_name

        params = {"Action": "CreateVikingdbIndex", "Version": VIKING_DB_VERSION}
        response = self.console_client.do_req("POST", req_params=params, req_body=data)
        if response.status_code != 200:
            result = response.json()
            if "AlreadyExists" in result.get("ResponseMetadata", {}).get("Error", {}).get(
                "Code", ""
            ):
                pass
            else:
                raise Exception(f"Failed to create index: {response.status_code} {response.text}")

    def has_index(self, index_name: str):
        indexes = self.list_indexes()
        return index_name in indexes if isinstance(indexes, list) else False

    def get_index(self, index_name: str):
        return self.get_index_meta_data(index_name)

    def list_indexes(self):
        params = {
            "ProjectName": self.project_name,
            "CollectionName": self.collection_name,
        }
        return self._console_get(params, action="ListVikingdbIndex")

    def update_index(
        self,
        index_name: str,
        scalar_index: Optional[List[str]] = None,
        description: Optional[str] = None,
    ):
        data = {
            "ProjectName": self.project_name,
            "CollectionName": self.collection_name,
            "IndexName": index_name,
        }
        if scalar_index is not None:
            data["ScalarIndex"] = scalar_index
        if description is not None:
            data["Description"] = description

        return self._console_post(data, action="UpdateVikingdbIndex")

    def get_index_meta_data(self, index_name: str):
        params = {
            "ProjectName": self.project_name,
            "CollectionName": self.collection_name,
            "IndexName": index_name,
        }
        return self._console_get(params, action="GetVikingdbIndex")

    def drop_index(self, index_name: str):
        data = {
            "ProjectName": self.project_name,
            "CollectionName": self.collection_name,
            "IndexName": index_name,
        }
        return self._console_post(data, action="DeleteVikingdbIndex")

    def upsert_data(self, data_list: List[Dict[str, Any]], ttl: int = 0):
        has_item = any(row.get("item_uuids") for row in data_list)
        path = "/api/vikingdb/data/upsert"
        data = {
            "project": self.project_name,
            "collection_name": self.collection_name,
            "data": data_list,
            "ttl": ttl,
            "ignore_unknown_fields": not has_item,
        }
        return self._data_post(path, data, raise_for_status=has_item)

    def update_data(self, data_list: List[Dict[str, Any]], *, partition_by: str | None = None):
        path = "/api/vikingdb/data/update"
        has_item = any(row.get("item_uuids") for row in data_list)
        data = {
            "project": self.project_name,
            "collection_name": self.collection_name,
            "data": data_list,
            "ignore_unknown_fields": not has_item,
        }
        if partition_by is not None and is_account_sharded(self.meta_data):
            data["partition_by"] = partition_by
        return self._data_post(path, data, raise_for_status=has_item)

    def fetch_data(
        self, primary_keys: List[Any], *, partition_by: str | None = None
    ) -> FetchDataInCollectionResult:
        path = "/api/vikingdb/data/fetch_in_collection"
        data = {
            "project": self.project_name,
            "collection_name": self.collection_name,
            "ids": primary_keys,
            "ignore_unknown_fields": True,
        }
        if partition_by is not None and is_account_sharded(self.meta_data):
            data["partition_by"] = partition_by
        resp_data = self._data_post(path, data)
        # print(resp_data)
        return self._parse_fetch_result(resp_data)

    def delete_data(self, primary_keys: List[Any], *, partition_by: str | None = None):
        path = "/api/vikingdb/data/delete"
        data = {
            "project": self.project_name,
            "collection_name": self.collection_name,
            "ids": primary_keys,
        }
        if partition_by is not None and is_account_sharded(self.meta_data):
            data["partition_by"] = partition_by
        return self._data_post(path, data, raise_for_status=True)

    def delete_all_data(self):
        path = "/api/vikingdb/data/delete"
        data = {
            "project": self.project_name,
            "collection_name": self.collection_name,
            "del_all": True,
        }
        return self._data_post(path, data, raise_for_status=True)

    def _parse_fetch_result(self, data: Dict[str, Any]) -> FetchDataInCollectionResult:
        result = FetchDataInCollectionResult()
        if isinstance(data, dict):
            if "fetch" in data:
                fetch = data.get("fetch", [])
                result.items = [
                    DataItem(
                        id=item.get("id"),
                        fields=item.get("fields"),
                    )
                    for item in fetch
                ]
            if "ids_not_exist" in data:
                result.ids_not_exist = data.get("ids_not_exist", [])
        return result

    def _parse_search_result(self, data: Dict[str, Any]) -> SearchResult:
        return parse_remote_search_result(data)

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
        path = "/api/vikingdb/data/search/vector"
        data = {
            "project": self.project_name,
            "collection_name": self.collection_name,
            "index_name": index_name,
            "dense_vector": dense_vector,
            "filter": filters,
            "output_fields": output_fields,
            "limit": limit,
            "offset": offset,
            "ignore_unknown_fields": True,
        }
        if sparse_vector:
            data["sparse_vector"] = sparse_vector
        if advance is not None:
            data["advance"] = advance
        if return_detail_info:
            data["return_detail_info"] = True
        resp_data = self._data_post(path, data)
        return self._parse_search_result(resp_data)

    def search_by_id(
        self,
        index_name: str,
        id: Any,
        limit: int = 10,
        offset: int = 0,
        filters: Optional[Dict[str, Any]] = None,
        output_fields: Optional[List[str]] = None,
    ) -> SearchResult:
        path = "/api/vikingdb/data/search/id"
        data = {
            "project": self.project_name,
            "collection_name": self.collection_name,
            "index_name": index_name,
            "id": id,
            "filter": filters,
            "output_fields": output_fields,
            "limit": limit,
            "offset": offset,
            "ignore_unknown_fields": True,
        }
        resp_data = self._data_post(path, data)
        return self._parse_search_result(resp_data)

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
        path = "/api/vikingdb/data/search/multi_modal"
        data = {
            "project": self.project_name,
            "collection_name": self.collection_name,
            "index_name": index_name,
            "text": text,
            "image": image,
            "video": video,
            "filter": filters,
            "output_fields": output_fields,
            "limit": limit,
            "offset": offset,
            "ignore_unknown_fields": True,
        }
        resp_data = self._data_post(path, data)
        return self._parse_search_result(resp_data)

    def search_by_random(
        self,
        index_name: str,
        limit: int = 10,
        offset: int = 0,
        filters: Optional[Dict[str, Any]] = None,
        output_fields: Optional[List[str]] = None,
        advance: Optional[Dict[str, Any]] = None,
    ) -> SearchResult:
        path = "/api/vikingdb/data/search/random"
        data = {
            "project": self.project_name,
            "collection_name": self.collection_name,
            "index_name": index_name,
            "filter": filters,
            "output_fields": output_fields,
            "limit": limit,
            "offset": offset,
            "ignore_unknown_fields": True,
        }
        if advance is not None:
            data["advance"] = advance
        resp_data = self._data_post(path, data, raise_for_status=True)
        return self._parse_search_result(resp_data)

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
        path = "/api/vikingdb/data/search/keywords"
        data = {
            "project": self.project_name,
            "collection_name": self.collection_name,
            "index_name": index_name,
            "keywords": keywords,
            "query": query,
            "mode": mode,
            "fields": fields,
            "filter": filters,
            "output_fields": output_fields,
            "limit": limit,
            "offset": offset,
            "ignore_unknown_fields": True,
        }
        if bm25_k1 is not None:
            data["bm25_k1"] = bm25_k1
        if bm25_b is not None:
            data["bm25_b"] = bm25_b
        if advance is not None:
            data["advance"] = advance
        data = {k: v for k, v in data.items() if v is not None}
        resp_data = self._data_post(path, data)
        return self._parse_search_result(resp_data)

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
        path = "/api/vikingdb/data/search/scalar"
        data = {
            "project": self.project_name,
            "collection_name": self.collection_name,
            "index_name": index_name,
            "field": field,
            "order": order,
            "filter": filters,
            "output_fields": output_fields,
            "limit": limit,
            "offset": offset,
            "ignore_unknown_fields": True,
        }
        resp_data = self._data_post(path, data, raise_for_status=True)
        return self._parse_search_result(resp_data)

    def _parse_aggregate_result(
        self, data: Dict[str, Any], op: str, field: Optional[str]
    ) -> AggregateResult:
        result = AggregateResult(op=op, field=field)
        if isinstance(data, dict):
            if "agg" in data:
                result.agg = data["agg"]
            else:
                result.agg = data
        return result

    def aggregate_data(
        self,
        index_name: str,
        op: str = "count",
        field: Optional[str] = None,
        filters: Optional[Dict[str, Any]] = None,
        cond: Optional[Dict[str, Any]] = None,
    ) -> AggregateResult:
        path = "/api/vikingdb/data/agg"
        data = {
            "project": self.project_name,
            "collection_name": self.collection_name,
            "index_name": index_name,
            "op": op,
            "field": field,
            "filter": filters,
        }
        if cond is not None:
            data["cond"] = cond
        resp_data = self._data_post(path, data)
        return self._parse_aggregate_result(resp_data, op, field)
