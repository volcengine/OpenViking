# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""SQLAlchemy models for the relational Task/Work store."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Optional

from sqlalchemy import JSON as SQLJSON
from sqlalchemy import Boolean, Double, Index, Integer, UniqueConstraint
from sqlalchemy import String as SQLString
from sqlalchemy import Text as SQLText
from sqlalchemy.dialects import mysql, postgresql
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

# The longest derived name is ix_<prefix>_owner_internal_created (26 extra chars).
_MAX_TABLE_PREFIX_LENGTH = 64 - len("ix__owner_internal_created")


def validate_table_prefix(value: object, dialect: str = "mysql") -> str:
    max_length = _MAX_TABLE_PREFIX_LENGTH - (1 if dialect == "postgresql" else 0)
    if (
        not isinstance(value, str)
        or len(value) > max_length
        or not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]*", value)
    ):
        raise ValueError(
            "task_store.table must start with a letter, contain only letters, "
            f"digits, or underscores, and be at most {max_length} characters"
        )
    return value


@dataclass(frozen=True)
class TaskStoreModels:
    Base: type[DeclarativeBase]
    Task: Any
    Work: Any
    Event: Any
    table_prefix: str

    @property
    def table_names(self) -> tuple[str, str, str]:
        return self.Task.__tablename__, self.Work.__tablename__, self.Event.__tablename__


def make_task_store_models(
    table_prefix: str = "ov_tasks", dialect: str = "mysql"
) -> TaskStoreModels:
    """Build isolated mappings for one configured table namespace."""
    if dialect not in {"mysql", "postgresql", "sqlite"}:
        raise ValueError(f"Unsupported Task/Work SQL dialect: {dialect}")
    table_prefix = validate_table_prefix(table_prefix, dialect)
    postgres = dialect == "postgresql"
    sqlite = dialect == "sqlite"
    DOUBLE = Double if sqlite else postgresql.DOUBLE_PRECISION if postgres else mysql.DOUBLE
    JSON = SQLJSON if sqlite else postgresql.JSONB if postgres else mysql.JSON

    def resolve_collation(collation: str | None) -> str | None:
        if collation is None:
            return None
        return "BINARY" if sqlite else "C" if postgres else collation

    def String(length: int, collation: str | None = None):
        return SQLString(length, collation=resolve_collation(collation))

    def Text(collation: str | None = None):
        return SQLText(collation=resolve_collation(collation))

    work_table = f"{table_prefix}_works"
    event_table = f"{table_prefix}_execution_events"

    class Base(DeclarativeBase):
        pass

    class Task(Base):
        __tablename__ = table_prefix
        __table_args__ = (
            UniqueConstraint(
                "service_name",
                "active_business_key",
                name=f"uq_{table_prefix}_active_business_key",
            ),
            Index(
                f"ix_{table_prefix}_owner_created",
                "service_name",
                "account_id",
                "user_id",
                "created_at",
                *(("task_id",) if sqlite else ()),
            ),
            Index(
                f"ix_{table_prefix}_account_created",
                "service_name",
                "account_id",
                "created_at",
                "task_id",
            ),
            Index(
                f"ix_{table_prefix}_created",
                "service_name",
                "created_at",
                "task_id",
            ),
            Index(
                f"ix_{table_prefix}_watch_created",
                "service_name",
                "watch_task_id",
                *(("account_id", "user_id") if sqlite else ()),
                "created_at",
                "task_id",
            ),
            Index(
                f"ix_{table_prefix}_owner",
                "service_name",
                "account_id",
                "user_id",
            ),
            Index(
                f"ix_{table_prefix}_owner_internal_created",
                "service_name",
                "account_id",
                "user_id",
                "is_internal",
                "created_at",
                *(("task_id",) if sqlite else ()),
            ),
            Index(
                f"ix_{table_prefix}_acct_type_created",
                "service_name",
                "account_id",
                "task_type",
                "created_at",
            ),
            Index(
                f"ix_{table_prefix}_acct_status_created",
                "service_name",
                "account_id",
                "status",
                "created_at",
            ),
            Index(
                f"ix_{table_prefix}_acct_resource_created",
                "service_name",
                "account_id",
                "resource_id_hash",
                "created_at",
            ),
            Index(
                f"ix_{table_prefix}_acct_internal_created",
                "service_name",
                "account_id",
                "is_internal",
                "created_at",
            ),
            Index(
                f"ix_{table_prefix}_expiry",
                "service_name",
                "status",
                "updated_at",
                "task_id",
            ),
            {
                "mysql_engine": "InnoDB",
                "mysql_charset": "utf8mb4",
                "mysql_row_format": "DYNAMIC",
            },
        )

        service_name: Mapped[str] = mapped_column(
            String(255, collation="utf8mb4_bin"), primary_key=True
        )
        task_id: Mapped[str] = mapped_column(String(255, collation="utf8mb4_bin"), primary_key=True)
        task_type: Mapped[str] = mapped_column(String(255, collation="utf8mb4_bin"))
        status: Mapped[str] = mapped_column(String(16, collation="ascii_bin"))
        created_at: Mapped[float] = mapped_column(DOUBLE(asdecimal=False))
        updated_at: Mapped[float] = mapped_column(DOUBLE(asdecimal=False))
        resource_id: Mapped[Optional[str]] = mapped_column(
            Text(collation="utf8mb4_bin"), nullable=True
        )
        resource_id_hash: Mapped[Optional[str]] = mapped_column(
            String(64, collation="ascii_bin"), nullable=True
        )
        account_id: Mapped[str] = mapped_column(String(255, collation="utf8mb4_bin"))
        user_id: Mapped[str] = mapped_column(String(255, collation="utf8mb4_bin"))
        meta: Mapped[Optional[dict]] = mapped_column(JSON, nullable=True)
        watch_task_id: Mapped[Optional[str]] = mapped_column(
            mysql.VARCHAR(255, charset="ascii", collation="ascii_bin")
            if dialect == "mysql"
            else String(255, collation="utf8mb4_bin"),
            nullable=True,
        )
        stage: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
        result: Mapped[Optional[dict]] = mapped_column(JSON, nullable=True)
        error: Mapped[Optional[str]] = mapped_column(Text(), nullable=True)
        auth: Mapped[Optional[dict]] = mapped_column(JSON, nullable=True)
        processing_seconds: Mapped[Optional[float]] = mapped_column(
            DOUBLE(asdecimal=False), nullable=True
        )
        reject_if_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
        is_internal: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
        active_business_key: Mapped[Optional[str]] = mapped_column(
            String(64, collation="ascii_bin"), nullable=True
        )

    class Work(Base):
        __tablename__ = work_table
        __table_args__ = (
            Index(
                f"ix_{work_table}_state",
                "service_name",
                "task_id",
                "state",
            ),
            Index(
                f"ix_{work_table}_queue",
                "service_name",
                "task_id",
                "queue_name",
            ),
            Index(
                f"ix_{work_table}_owner",
                "service_name",
                "account_id",
                "user_id",
            ),
            Index(
                f"ix_{work_table}_acct_state",
                "service_name",
                "account_id",
                "state",
            ),
            {
                "mysql_engine": "InnoDB",
                "mysql_charset": "utf8mb4",
                "mysql_row_format": "DYNAMIC",
            },
        )

        service_name: Mapped[str] = mapped_column(
            String(255, collation="utf8mb4_bin"), primary_key=True
        )
        task_id: Mapped[str] = mapped_column(String(255, collation="utf8mb4_bin"), primary_key=True)
        work_id: Mapped[str] = mapped_column(String(255, collation="utf8mb4_bin"), primary_key=True)
        account_id: Mapped[str] = mapped_column(String(255, collation="utf8mb4_bin"))
        user_id: Mapped[str] = mapped_column(String(255, collation="utf8mb4_bin"))
        queue_name: Mapped[str] = mapped_column(String(255, collation="utf8mb4_bin"))
        state: Mapped[str] = mapped_column(String(16, collation="ascii_bin"))
        requeue_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
        error: Mapped[Optional[str]] = mapped_column(Text(), nullable=True)
        errors: Mapped[Optional[list]] = mapped_column(JSON, nullable=True)
        context_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
        token_usage: Mapped[Optional[list]] = mapped_column(JSON, nullable=True)
        enqueued_at: Mapped[float] = mapped_column(DOUBLE(asdecimal=False))
        started_at: Mapped[Optional[float]] = mapped_column(DOUBLE(asdecimal=False), nullable=True)
        finished_at: Mapped[Optional[float]] = mapped_column(DOUBLE(asdecimal=False), nullable=True)
        updated_at: Mapped[float] = mapped_column(DOUBLE(asdecimal=False))

    class Event(Base):
        __tablename__ = event_table
        __table_args__ = (
            {
                "mysql_engine": "InnoDB",
                "mysql_charset": "utf8mb4",
                "mysql_row_format": "DYNAMIC",
            },
        )

        service_name: Mapped[str] = mapped_column(
            String(255, collation="utf8mb4_bin"), primary_key=True
        )
        task_id: Mapped[str] = mapped_column(String(255, collation="utf8mb4_bin"), primary_key=True)
        seq: Mapped[int] = mapped_column(Integer, primary_key=True)
        recorded_at: Mapped[str] = mapped_column(String(64, collation="ascii_bin"))
        kind: Mapped[str] = mapped_column(String(64, collation="utf8mb4_bin"))
        status: Mapped[str] = mapped_column(String(16, collation="ascii_bin"))
        stage: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)
        operation: Mapped[Optional[str]] = mapped_column(Text(), nullable=True)
        error: Mapped[Optional[str]] = mapped_column(Text(), nullable=True)
        dropped_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
        started_mid_task: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)

    return TaskStoreModels(Base, Task, Work, Event, table_prefix)
