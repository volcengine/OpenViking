# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from openviking.service.index_repair_store_sql import SQLRepairStore
from openviking.storage.mysql_config import mysql_connection_options


class MySQLRepairStore(SQLRepairStore):
    dialect = "mysql"

    @staticmethod
    def _connection_options(params):
        return mysql_connection_options(params)
