# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0

from typing import Optional, get_type_hints

from openviking_sdk import (
    AsyncHTTPClient,
    BatchWriteOperation,
    OpenVikingError,
    SyncHTTPClient,
    WriteOptions,
)


def test_sdk_top_level_imports():
    assert AsyncHTTPClient is not None
    assert SyncHTTPClient is not None
    assert OpenVikingError is not None


def test_timestamp_options_support_runtime_type_hints():
    for options in (WriteOptions, BatchWriteOperation):
        assert get_type_hints(options)["expected_timestamp_version"] == Optional[int]
