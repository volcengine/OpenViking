# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from pathlib import Path

from openviking.service.index_repair_store_sql import SQLRepairStore
from openviking.service.task_store_sqlite import SQLiteTaskWorkStore


class SQLiteRepairStore(SQLRepairStore):
    """Local persistent repair database; not for a cross-host shared file."""

    dialect = "sqlite"

    @staticmethod
    def _connection_options(params):
        url, options = SQLiteTaskWorkStore._connection_options(params)
        if url.database is None:
            raise ValueError("Repair SQLite storage requires a database path")
        Path(url.database).parent.mkdir(parents=True, exist_ok=True)
        return url, options
