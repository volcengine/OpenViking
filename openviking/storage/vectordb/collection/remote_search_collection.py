# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Common search operations for remote VikingDB collections."""

from typing import Any, Dict, List, Optional

from .result import SearchResult, parse_remote_search_result


class RemoteSearchCollectionMixin:
    """Build search requests while leaving transport to each backend."""

    _requires_query_vector = False

    def _search_scope(self, index_name: str) -> Dict[str, Any]:
        return {
            "project": self.project_name,
            "collection_name": self.collection_name,
            "index_name": index_name,
        }

    def _post_ordered_or_random_search(self, path: str, data: Dict[str, Any]):
        return self._data_post(path, data)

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
        if self._requires_query_vector and dense_vector is None and sparse_vector is None:
            raise ValueError("At least one of dense_vector or sparse_vector is required")

        path = "/api/vikingdb/data/search/vector"
        data = {
            **self._search_scope(index_name),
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
            **self._search_scope(index_name),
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
            **self._search_scope(index_name),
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
            **self._search_scope(index_name),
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
            **self._search_scope(index_name),
            "filter": filters,
            "output_fields": output_fields,
            "limit": limit,
            "offset": offset,
            "ignore_unknown_fields": True,
        }
        if advance is not None:
            data["advance"] = advance
        resp_data = self._post_ordered_or_random_search(path, data)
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
            **self._search_scope(index_name),
            "field": field,
            "order": order,
            "filter": filters,
            "output_fields": output_fields,
            "limit": limit,
            "offset": offset,
            "ignore_unknown_fields": True,
        }
        resp_data = self._post_ordered_or_random_search(path, data)
        return self._parse_search_result(resp_data)
