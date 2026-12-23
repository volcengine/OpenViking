# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import pytest


@pytest.fixture
def pgvector_operations():
    pytest.importorskip("psycopg")
    pytest.importorskip("psycopg_pool")
    from openviking.storage.vectordb_adapters import pgvector_operations

    return pgvector_operations
