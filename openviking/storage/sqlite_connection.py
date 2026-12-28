# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""SQLite connection shared by the durable local stores."""

import sqlite3
from contextlib import suppress
from typing import Any
from weakref import WeakSet


class SQLiteStoreConnection(sqlite3.Connection):
    """Release its locks on close, even if a cursor still has unread rows.

    Cancelling a statement makes SQLAlchemy close its connection without a rollback.
    From Python 3.11 on, a cursor with unread rows then keeps the closed connection,
    its transaction and its locks alive until the cursor is garbage collected. Other
    writers fail with "database is locked" for as long as that takes.

    Only cursors from ``cursor()`` are covered, which is what SQLAlchemy uses. Those
    made by ``execute()`` on the connection itself are not.
    """

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._open_cursors: WeakSet[sqlite3.Cursor] = WeakSet()

    def cursor(self, *args: Any, **kwargs: Any) -> sqlite3.Cursor:
        cursor = super().cursor(*args, **kwargs)
        self._open_cursors.add(cursor)
        return cursor

    def close(self) -> None:
        # Cleanup must not stop the close itself, also when already closed.
        with suppress(sqlite3.Error):
            for cursor in list(self._open_cursors):
                cursor.close()
            if self.in_transaction:
                self.rollback()
        super().close()
