# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from __future__ import annotations

import json
import sqlite3
from collections import OrderedDict
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from threading import Lock
from uuid import uuid4

from openviking.service.view.model import MountTable
from openviking_cli.exceptions import NotFoundError, PermissionDeniedError

Key = tuple[int, str]
# grantors identifies the owners of the keys given at creation.
_TABLE = """CREATE TABLE IF NOT EXISTS ov_workspace_views (
 service_name TEXT NOT NULL, user_pk INTEGER NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL,
 definition TEXT NOT NULL, grantors TEXT NOT NULL, created_at TEXT NOT NULL,
 PRIMARY KEY(service_name,user_pk,name),
 FOREIGN KEY(service_name,user_pk) REFERENCES ov_accounts_users(service_name,user_pk)
 ON DELETE CASCADE)"""


class ViewStore:
    """Keep version checks and cache replacement in one worker-thread critical section."""

    def __init__(self, path: Path, service: str):
        self.service = service
        self.path = path
        self._lock = Lock()
        self._tables: OrderedDict[Key, tuple[str, MountTable]] = OrderedDict()
        self._db = None

    def _connection(self):
        if self._db is None:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            db = sqlite3.connect(self.path, check_same_thread=False, timeout=5)
            db.execute("PRAGMA foreign_keys=ON")
            db.execute(_TABLE)
            self._db = db
        return self._db

    _active = """SELECT u.user_pk FROM ov_accounts_users u JOIN ov_accounts a
                 USING (service_name, account_pk) WHERE u.service_name=?
                 AND a.deletion_task_id IS NULL AND u.deletion_task_id IS NULL"""

    def owner(self, account, user):
        with self._lock:
            row = (
                self._connection()
                .execute(
                    self._active + " AND a.account_id=? AND u.user_id=?",
                    (self.service, account, user),
                )
                .fetchone()
            )
            if not row:
                raise PermissionDeniedError("View owner unavailable")
            return row[0]

    @contextmanager
    def _transaction(self, owner, *, write=False):
        # The identity fence and the definition must use the same SQLite snapshot.
        with self._connection() as db:
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            if not db.execute(self._active + " AND u.user_pk=?", (self.service, owner)).fetchone():
                raise PermissionDeniedError("View owner unavailable")
            yield db

    def close(self):
        with self._lock:
            if self._db is not None:
                self._db.close()
                self._db = None
            self._tables.clear()

    def _remember(self, key, version, table):
        self._tables[key] = (version, table)
        self._tables.move_to_end(key)
        while len(self._tables) > 128:
            self._tables.popitem(last=False)

    def save(self, key: Key, definition: dict, grantors: list[dict], table: MountTable):
        version = uuid4().hex
        payload = [json.dumps(value, ensure_ascii=False) for value in (definition, grantors)]
        created_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
        with self._lock:
            with self._transaction(key[0], write=True) as db:
                db.execute(
                    "INSERT OR REPLACE INTO ov_workspace_views VALUES (?,?,?,?,?,?,?)",
                    (self.service, *key, version, *payload, created_at),
                )
            self._remember(key, version, table)

    def select(self, key: Key, account: str, user: str) -> MountTable:
        with self._lock:
            cached = self._tables.get(key)
            known = cached[0] if cached else None
            # Check the current identity and version in one snapshot. A cache hit
            # does not load or decode the mount table, even for very large views.
            row = (
                self._connection()
                .execute(
                    "SELECT v.version, CASE WHEN v.version=? THEN NULL ELSE v.definition END,"
                    " CASE WHEN v.version=? THEN NULL ELSE v.grantors END FROM ("
                    + self._active
                    + " AND u.user_pk=?) owner LEFT JOIN ov_workspace_views v ON v.user_pk=owner.user_pk"
                    " AND v.service_name=? AND v.name=?",
                    (known, known, self.service, key[0], self.service, key[1]),
                )
                .fetchone()
            )
            if not row:
                raise PermissionDeniedError("View owner unavailable")
            if not row[0]:
                raise NotFoundError(key[1], "view")
            if cached and row[0] == cached[0]:
                self._tables.move_to_end(key)
                return cached[1]
            table = MountTable.load(json.loads(row[1]), json.loads(row[2]), account, user)
            self._remember(key, row[0], table)
            return table

    def get(self, key: Key):
        with self._lock, self._transaction(key[0]) as db:
            row = db.execute(
                "SELECT definition FROM ov_workspace_views WHERE service_name=? AND user_pk=? AND name=?",
                (self.service, *key),
            ).fetchone()
        if not row:
            raise NotFoundError(key[1], "view")
        return json.loads(row[0])

    def list(self, owner: int):
        with self._lock, self._transaction(owner) as db:
            rows = db.execute(
                "SELECT name FROM ov_workspace_views WHERE service_name=? AND user_pk=? ORDER BY name",
                (self.service, owner),
            ).fetchall()
        return [row[0] for row in rows]

    def delete(self, key: Key):
        with self._lock:
            with self._transaction(key[0], write=True) as db:
                if not db.execute(
                    "DELETE FROM ov_workspace_views WHERE service_name=? AND user_pk=? AND name=?",
                    (self.service, *key),
                ).rowcount:
                    raise NotFoundError(key[1], "view")
            self._tables.pop(key, None)
