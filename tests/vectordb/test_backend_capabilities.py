# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Keep VectorDB registration and prerequisite diagnostics in sync."""

import pytest

from openviking.storage.vectordb_adapters.factory import _ADAPTER_REGISTRY
from openviking_cli.utils.config.vectordb_config import (
    VECTOR_BACKEND_NATIVE_ENGINE_REQUIREMENT,
    requires_native_vector_engine,
)


def test_every_registered_backend_declares_native_engine_requirement():
    assert set(_ADAPTER_REGISTRY) == set(VECTOR_BACKEND_NATIVE_ENGINE_REQUIREMENT)


@pytest.mark.parametrize("backend", ["local", "cuvs"])
def test_native_backends_are_explicit(backend: str):
    assert requires_native_vector_engine(backend) is True


@pytest.mark.parametrize("backend", ["http", "volcengine", "vikingdb", "opengauss", "pgvector"])
def test_remote_backends_are_explicit(backend: str):
    assert requires_native_vector_engine(backend) is False


@pytest.mark.parametrize("backend", ["example.CustomBackend", "unknown", None, ["http"]])
def test_unknown_or_malformed_backends_remain_conservative(backend: object):
    assert requires_native_vector_engine(backend) is None
