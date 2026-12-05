# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Translate OpenViking's filter DSL into Elasticsearch queries.

The DSL is the one the SQL backends receive: ``and`` / ``or`` / ``must`` /
``must_not`` / ``prefix`` / ``range`` / ``contains`` with an optional
``para: "-d=N"`` path-scope depth on ``must``/``must_not``.
"""

from __future__ import annotations

import re
from typing import Any, Optional

from .mapping import URI_DEPTH_FIELD

_PATH_SCOPE_DEPTH = re.compile(r"-d=(-?\d+)")

MATCH_ALL = {"match_all": {}}
MATCH_NONE = {"match_none": {}}


def parse_path_scope_depth(para: Any) -> Optional[int]:
    if not isinstance(para, str):
        return None
    match = _PATH_SCOPE_DEPTH.fullmatch(para)
    if not match:
        return None
    return int(match.group(1))


def _normalize_scope_path(path: str) -> str:
    normalized = (path or "").strip()
    if normalized.startswith("viking://"):
        normalized = normalized[len("viking://") :]
    if not normalized or normalized == "/":
        return "/"
    if not normalized.startswith("/"):
        normalized = "/" + normalized
    return normalized.rstrip("/") or "/"


def path_depth(path: str) -> int:
    """Number of non-empty segments in a normalized URI path."""
    normalized = _normalize_scope_path(path)
    return len([part for part in normalized.split("/") if part])


def _escape_wildcard(value: str) -> str:
    return value.replace("\\", "\\\\").replace("*", "\\*").replace("?", "\\?")


def _exists(field: str) -> dict[str, Any]:
    return {"exists": {"field": field}}


def _path_scope_query(field: str, prefix: Any, depth: int) -> dict[str, Any]:
    """Match ``prefix`` itself plus descendants bounded by relative depth.

    Mirrors the SQL backends: negative depth is unbounded, zero is an exact
    match, positive depth counts path segments below ``prefix``.
    """
    normalized = _normalize_scope_path(str(prefix))
    if depth == 0:
        return {"term": {field: normalized}}
    child_prefix = "/" if normalized == "/" else f"{normalized}/"
    descendants: dict[str, Any] = {"prefix": {field: child_prefix}}
    if depth > 0:
        base_depth = path_depth(normalized)
        descendants = {
            "bool": {
                "must": [
                    {"prefix": {field: child_prefix}},
                    {"range": {URI_DEPTH_FIELD: {"lte": base_depth + depth}}},
                ]
            }
        }
    return {
        "bool": {
            "should": [{"term": {field: normalized}}, descendants],
            "minimum_should_match": 1,
        }
    }


def _term_conditions(field: str, values: list[Any], field_types: dict[str, str]):
    if not values:
        return MATCH_NONE
    if field_types.get(field) == "text":
        return {
            "bool": {
                "should": [{"match_phrase": {field: str(value)}} for value in values],
                "minimum_should_match": 1,
            }
        }
    return {"terms": {field: values}}


def build_query(
    filters: Optional[dict[str, Any]],
    *,
    field_types: dict[str, str],
) -> dict[str, Any]:
    """Return an Elasticsearch query for *filters*; empty filters match all."""
    if not filters:
        return MATCH_ALL

    op = filters.get("op") or ""
    if op in {"and", "or"}:
        clauses = [
            build_query(condition, field_types=field_types)
            for condition in filters.get("conds") or []
            if condition
        ]
        if op == "and":
            clauses = [clause for clause in clauses if clause != MATCH_ALL]
            if not clauses:
                # A vacuous AND is a no-op.
                return MATCH_ALL
            return {"bool": {"must": clauses}} if len(clauses) > 1 else clauses[0]
        if not clauses:
            # A vacuous OR matches nothing: the SQL backends make the same
            # choice so a contradicted ACL filter cannot widen into a full scan.
            return MATCH_NONE
        return {"bool": {"should": clauses, "minimum_should_match": 1}}

    field = filters.get("field") or ""
    if not isinstance(field, str) or not field:
        raise NotImplementedError("Elasticsearch filter requires a field")

    if op == "must":
        conditions = list(filters.get("conds") or [])
        depth = parse_path_scope_depth(filters.get("para"))
        if depth is not None and len(conditions) == 1:
            return _path_scope_query(field, conditions[0], depth)
        return _term_conditions(field, conditions, field_types)

    if op == "must_not":
        conditions = list(filters.get("conds") or [])
        if not conditions:
            # PostgreSQL's NULL NOT IN (…) excludes rows, so an empty deny list
            # is still a no-op rather than "everything".
            return MATCH_ALL
        depth = parse_path_scope_depth(filters.get("para"))
        if depth is not None and len(conditions) == 1:
            denied = _path_scope_query(field, conditions[0], depth)
        else:
            denied = _term_conditions(field, conditions, field_types)
        # Missing fields are treated like SQL NULL: a document without the
        # field does not satisfy NOT (field IN …), so ACL denies stay closed.
        return {"bool": {"must": [_exists(field)], "must_not": [denied]}}

    if op == "prefix":
        return {"prefix": {field: str(filters.get("prefix") or "")}}

    if op == "range":
        bounds = {
            bound: filters[bound]
            for bound in ("gt", "gte", "lt", "lte")
            if filters.get(bound) is not None
        }
        if not bounds:
            return MATCH_ALL
        return {"range": {field: bounds}}

    if op == "contains":
        if field_types.get(field) == "text":
            raise NotImplementedError(
                "Elasticsearch cannot match substrings inside an analyzed text field; "
                "use keyword search instead"
            )
        substring = filters.get("substring")
        pattern = f"*{_escape_wildcard('' if substring is None else str(substring))}*"
        return {"wildcard": {field: {"value": pattern}}}

    raise NotImplementedError(f"Elasticsearch backend does not support filter op={op!r}")
