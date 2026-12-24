#!/usr/bin/env python3
# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Merge account mount databases into the shared database, with services stopped.

Run from the repository root using its Python environment:
    python -m scripts.maintenance.live_context_mount_store.migrate_to_shared \
        --config /path/to/ov.conf --account-id first --account-id second

The default run checks all records without writing the shared database.
Add --execute to persist. Old databases are retained. Identical existing records
are skipped; conflicting shared records abort the entire migration.
"""

from __future__ import annotations

import argparse
import asyncio
import sqlite3
import tempfile
from contextlib import closing
from dataclasses import astuple
from pathlib import Path

from openviking.pyagfs import AGFSNotFoundError
from openviking.pyagfs.async_client import AsyncAGFSClient
from openviking.storage.live_context_mount_store import (
    _RECORD_COLUMNS,
    _UPSERT,
    LiveContextMountRecord,
    SQLiteLiveContextMountStore,
    resolve_mount_database_path,
)
from openviking.utils.agfs_utils import build_runtime_ragfs_binding_config, create_agfs_client
from openviking_cli.utils.config import OpenVikingConfigSingleton


async def migrate(
    agfs: AsyncAGFSClient, db_path: Path, accounts: list[str], *, execute: bool
) -> dict[str, int]:
    records: list[tuple[str, LiveContextMountRecord]] = []
    counts: dict[str, int] = {}
    for account in dict.fromkeys(accounts):
        if not account or account in {".", "..", "_system"} or "/" in account or "\\" in account:
            raise ValueError(f"Invalid account ID: {account!r}")
        source = f"/local/{account}/_system/live_context_nodes.dat"
        try:
            raw = await agfs.read(source)
        except (AGFSNotFoundError, FileNotFoundError) as exc:
            raise ValueError(f"Source mount database not found: {source}") from exc
        if not isinstance(raw, (bytes, str)):
            raw = getattr(raw, "content", None)
        if isinstance(raw, str):
            raw = raw.encode("utf-8")
        if not isinstance(raw, bytes):
            raise ValueError(f"Source mount database must be bytes: {source}")
        with tempfile.TemporaryDirectory(prefix="openviking-mount-migration-") as directory:
            path = Path(directory) / "source.sqlite3"
            path.write_bytes(raw)
            with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as connection:
                connection.row_factory = sqlite3.Row
                rows = connection.execute(
                    "SELECT *, NULL AS user_id FROM live_context_nodes"
                ).fetchall()
            records.extend((account, LiveContextMountRecord(**dict(row))) for row in rows)
            counts[account] = len(rows)

    if execute:
        await SQLiteLiveContextMountStore(db_path).initialize()
    elif not db_path.exists():
        return counts

    mode = "rw" if execute else "ro"
    with closing(sqlite3.connect(f"{db_path.as_uri()}?mode={mode}", uri=True)) as connection:
        connection.row_factory = sqlite3.Row
        with connection:
            connection.execute("BEGIN IMMEDIATE" if execute else "BEGIN")
            _merge(connection, records, execute=execute)
    return counts


def _merge(
    connection: sqlite3.Connection,
    records: list[tuple[str, LiveContextMountRecord]],
    *,
    execute: bool,
) -> None:
    for account, record in records:
        existing = connection.execute(
            f"SELECT {_RECORD_COLUMNS} FROM live_context_nodes "
            "WHERE account_id = ? AND node_uri = ?",
            (account, record.node_uri),
        ).fetchone()
        if existing is not None:
            if LiveContextMountRecord(**dict(existing)) != record:
                raise ValueError(
                    f"Shared mount record conflicts with source: {account} {record.node_uri}"
                )
        elif execute:
            connection.execute(_UPSERT, (account, *astuple(record)))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, help="OpenViking server configuration path")
    parser.add_argument(
        "--account-id", action="append", required=True, help="Repeat for each account"
    )
    parser.add_argument("--execute", action="store_true", help="Write the shared mount database")
    args = parser.parse_args()
    config = OpenVikingConfigSingleton.initialize(config_path=args.config)
    db_path = resolve_mount_database_path(config.storage.workspace)
    binding, _ = build_runtime_ragfs_binding_config(config)
    client = create_agfs_client(binding)
    try:
        counts = asyncio.run(
            migrate(
                AsyncAGFSClient(client),
                db_path,
                args.account_id,
                execute=args.execute,
            )
        )
    finally:
        client.close()
    print(f"Destination: {db_path}")
    for account, count in counts.items():
        print(f"{account}: {count} mount records")
    print(
        "Migration completed; old databases retained."
        if args.execute
        else "Check passed; no records written."
    )


if __name__ == "__main__":
    main()
