# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from openviking.service.index_repair_store_sql import SQLRepairStore
from openviking.storage.postgres_config import postgres_connection_options


class PostgresRepairStore(SQLRepairStore):
    dialect = "postgresql"

    @staticmethod
    def _connection_options(params):
        return postgres_connection_options(params, context="repair store")
