# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""SQLite FTS5 keyword index used by the local vector collection."""

from __future__ import annotations

import sqlite3
import threading
from typing import Any, Iterable, List, Optional, Tuple

KEYWORD_INDEX_FILENAME = "keyword_fts.sqlite3"

_SCHEMA_VERSION = "1"
_TOKENIZER = "jieba.cut_for_search"
_UINT64_OFFSET = 1 << 64
_SIGNED_MAX = (1 << 63) - 1


def load_jieba() -> Any:
    """Import the optional tokenizer only when local keyword search is enabled."""
    import jieba

    return jieba


def _to_rowid(label: int) -> int:
    """Map an unsigned collection label to SQLite's signed 64-bit rowid."""
    return label if label <= _SIGNED_MAX else label - _UINT64_OFFSET


def _from_rowid(rowid: int) -> int:
    return rowid if rowid >= 0 else rowid + _UINT64_OFFSET


def _quote_fts_token(token: str) -> str:
    return '"' + token.replace('"', '""') + '"'


class LocalKeywordIndex:
    """Per-collection FTS5 index over the local ``content`` field."""

    def __init__(self, path: Optional[str], jieba_module: Any):
        self._jieba = jieba_module
        self._tokenizer_version = str(getattr(jieba_module, "__version__", ""))
        self._lock = threading.RLock()
        self._conn: Optional[sqlite3.Connection] = sqlite3.connect(
            path or ":memory:",
            check_same_thread=False,
        )
        try:
            self._conn.execute(
                "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
            )
            self._conn.execute(
                "CREATE VIRTUAL TABLE IF NOT EXISTS content_fts "
                "USING fts5(tokens, tokenize='unicode61')"
            )
            self._conn.commit()
        except Exception:
            self._conn.close()
            self._conn = None
            raise

    def _connection(self) -> sqlite3.Connection:
        if self._conn is None:
            raise RuntimeError("Local keyword index is closed")
        return self._conn

    def _segment(self, text: str) -> List[str]:
        return [
            token
            for token in self._jieba.cut_for_search(text)
            if token.strip() and any(char.isalnum() for char in token)
        ]

    def _read_meta(self) -> dict[str, str]:
        rows = self._connection().execute("SELECT key, value FROM meta").fetchall()
        return {str(key): str(value) for key, value in rows}

    @property
    def needs_rebuild(self) -> bool:
        """Return True unless a clean, tokenizer-compatible index is persisted."""
        with self._lock:
            meta = self._read_meta()
        return (
            meta.get("schema_version") != _SCHEMA_VERSION
            or meta.get("tokenizer") != _TOKENIZER
            or meta.get("tokenizer_version") != self._tokenizer_version
            or meta.get("clean") != "1"
        )

    def mark_open(self) -> None:
        """Mark the persisted index as being maintained by this process."""
        with self._lock:
            with self._connection():
                self._connection().execute(
                    "INSERT OR REPLACE INTO meta(key, value) VALUES ('clean', '0')"
                )

    def rebuild(self, rows: Iterable[Tuple[int, Optional[str]]]) -> None:
        """Replace the index with content read from the local record store."""
        with self._lock:
            with self._connection():
                self._connection().execute("DELETE FROM content_fts")
                for label, content in rows:
                    self._insert_row(label, content)
                self._write_meta(clean="0")

    def upsert(self, rows: Iterable[Tuple[int, Optional[str]]]) -> None:
        """Replace the indexed text for each local record label."""
        with self._lock:
            with self._connection():
                for label, content in rows:
                    rowid = _to_rowid(label)
                    self._connection().execute(
                        "DELETE FROM content_fts WHERE rowid = ?",
                        (rowid,),
                    )
                    self._insert_row(label, content)

    def delete(self, labels: Iterable[int]) -> None:
        """Remove the given local record labels from the index."""
        with self._lock:
            with self._connection():
                for label in labels:
                    self._connection().execute(
                        "DELETE FROM content_fts WHERE rowid = ?",
                        (_to_rowid(label),),
                    )

    def clear(self) -> None:
        with self._lock:
            with self._connection():
                self._connection().execute("DELETE FROM content_fts")

    def _insert_row(self, label: int, content: Optional[str]) -> None:
        if not isinstance(content, str) or not content.strip():
            return
        tokens = self._segment(content)
        if not tokens:
            return
        self._connection().execute(
            "INSERT INTO content_fts(rowid, tokens) VALUES (?, ?)",
            (_to_rowid(label), " ".join(tokens)),
        )

    def _write_meta(self, clean: str) -> None:
        self._connection().executemany(
            "INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)",
            [
                ("schema_version", _SCHEMA_VERSION),
                ("tokenizer", _TOKENIZER),
                ("tokenizer_version", self._tokenizer_version),
                ("clean", clean),
            ],
        )

    def search(self, query: str) -> List[Tuple[int, float]]:
        """Return matching labels and their BM25 scores, best match first."""
        tokens = list(dict.fromkeys(self._segment(query)))
        if not tokens:
            return []
        match_query = " OR ".join(_quote_fts_token(token) for token in tokens)
        with self._lock:
            rows = (
                self._connection()
                .execute(
                    "SELECT rowid, -bm25(content_fts) AS score FROM content_fts "
                    "WHERE content_fts MATCH ? ORDER BY bm25(content_fts), rowid",
                    (match_query,),
                )
                .fetchall()
            )
        return [(_from_rowid(int(rowid)), float(score)) for rowid, score in rows]

    def close(self, *, mark_clean: bool = True) -> None:
        with self._lock:
            conn = self._conn
            if conn is None:
                return
            self._conn = None
            try:
                if mark_clean:
                    with conn:
                        conn.execute(
                            "INSERT OR REPLACE INTO meta(key, value) VALUES ('clean', '1')"
                        )
            finally:
                conn.close()

    @staticmethod
    def mark_unclean(path: str) -> None:
        """Invalidate a persisted index when the optional tokenizer is unavailable."""
        try:
            conn = sqlite3.connect(path)
        except sqlite3.Error:
            return
        try:
            conn.execute(
                "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
            )
            conn.execute("INSERT OR REPLACE INTO meta(key, value) VALUES ('clean', '0')")
            conn.commit()
        except sqlite3.Error:
            pass
        finally:
            conn.close()
