# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional


@dataclass
class UpsertDataResult:
    ids: List[Any] = field(default_factory=list)


@dataclass
class UpdateResult:
    ok: bool = False
    ids: List[str] = field(default_factory=list)
    updated_count: int = 0
    error_code: Optional[str] = None
    error_message: Optional[str] = None


@dataclass
class DataItem:
    id: Any = None
    fields: Optional[Dict[str, Any]] = None


@dataclass
class FetchDataInCollectionResult:
    items: List[DataItem] = field(default_factory=list)
    ids_not_exist: List[Any] = field(default_factory=list)


def parse_remote_fetch_result(payload: Dict[str, Any]) -> FetchDataInCollectionResult:
    """An unreadable collection response must not look like a missing ACL record."""
    if not isinstance(payload, dict):
        raise ValueError("Invalid vector collection fetch response")
    rows = payload.get("fetch")
    missing = payload.get("ids_not_exist")
    if (rows is None and missing is None) or any(
        value is not None and not isinstance(value, list) for value in (rows, missing)
    ):
        raise ValueError("Invalid vector collection fetch response")
    items = []
    for row in rows or []:
        if (
            not isinstance(row, dict)
            or row.get("id") is None
            or not isinstance(row.get("fields"), dict)
        ):
            raise ValueError("Invalid vector collection record")
        items.append(DataItem(id=row["id"], fields=row["fields"]))
    return FetchDataInCollectionResult(items=items, ids_not_exist=missing or [])


@dataclass
class SearchItemResult:
    id: Any = None
    fields: Optional[Dict[str, Any]] = None
    score: Optional[float] = None
    origin_score: Optional[float] = None
    addition_score: Optional[float] = None


@dataclass
class SearchResult:
    data: List[SearchItemResult] = field(default_factory=list)


def parse_remote_search_result(payload: Dict[str, Any]) -> SearchResult:
    """Parse the common VikingDB search response, including score details."""
    result = SearchResult()
    if not isinstance(payload, dict) or "data" not in payload:
        return result
    result.data = [
        SearchItemResult(
            id=item.get("id"),
            fields=item.get("fields"),
            score=item.get("score"),
            origin_score=item.get("origin_score"),
            addition_score=item.get("addition_score"),
        )
        for item in payload.get("data", [])
    ]
    return result


@dataclass
class AggregateResult:
    """Result of aggregation operation.

    Attributes:
        agg: Aggregation result dictionary
             - Total count: {"_total": <count>}
             - Grouped count: {"value1": count1, "value2": count2, ...}
        op: Aggregation operation name (e.g., "count")
        field: Field name used for grouping (None for total count)
    """

    agg: Dict[str, Any] = field(default_factory=dict)
    op: str = "count"
    field: Optional[str] = None
