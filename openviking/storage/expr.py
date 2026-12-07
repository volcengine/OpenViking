# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Filter expression AST for vector store queries."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Any, Dict, List, Union


@dataclass(frozen=True)
class And:
    conds: List["FilterExpr"]


@dataclass(frozen=True)
class Or:
    conds: List["FilterExpr"]


@dataclass(frozen=True)
class Eq:
    field: str
    value: Any


@dataclass(frozen=True)
class In:
    field: str
    values: List[Any]


@dataclass(frozen=True)
class Range:
    field: str
    gte: Any | None = None
    gt: Any | None = None
    lte: Any | None = None
    lt: Any | None = None


@dataclass(frozen=True)
class Contains:
    field: str
    substring: str


@dataclass(frozen=True)
class TimeRange:
    field: str
    start: datetime | str | None = None
    end: datetime | str | None = None


@dataclass(frozen=True)
class RawDSL:
    payload: Dict[str, Any]


@dataclass(frozen=True)
class PathScope:
    """Path prefix scope expression with optional depth control."""

    field: str
    path: str
    depth: int = -1


FilterExpr = Union[And, Or, Eq, In, Range, Contains, TimeRange, RawDSL, PathScope]


def required_account_ids(condition: Any) -> set[str]:
    """Only unconditional equality predicates can establish the account scope."""
    if not isinstance(condition, dict):
        return set()
    values = condition.get("conds")
    if condition.get("op") == "and" and isinstance(values, (list, tuple)):
        return set().union(*(required_account_ids(child) for child in values))
    if (
        condition.get("op") == "must"
        and condition.get("field") == "account_id"
        and isinstance(values, list)
        and len(values) == 1
        and isinstance(values[0], str)
        and values[0]
    ):
        return {values[0]}
    return set()
