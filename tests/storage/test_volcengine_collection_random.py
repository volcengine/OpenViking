# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json

import pytest

from openviking.storage.errors import ConnectionError
from openviking.storage.vectordb.collection.volcengine_collection import VolcengineCollection


class _FakeResponse:
    status_code = 429
    text = '{"ResponseMetadata":{"Error":{"Code":"TooManyRequests","Message":"rate limited"}}}'

    def json(self):
        return {
            "ResponseMetadata": {
                "Error": {
                    "Code": "TooManyRequests",
                    "Message": "rate limited",
                }
            }
        }


class _InvalidJSONResponse:
    status_code = 200

    def json(self):
        raise json.JSONDecodeError("invalid", "", 0)


class _FailingDataClient:
    def __init__(self, response):
        self.response = response

    def do_req(self, *_args, **_kwargs):
        return self.response


@pytest.mark.parametrize(
    ("response", "message"),
    [(_FakeResponse(), "TooManyRequests"), (_InvalidJSONResponse(), "invalid JSON")],
)
@pytest.mark.parametrize(
    ("method", "kwargs"),
    [("search_by_random", {}), ("search_by_scalar", {"field": "updated_at"})],
)
def test_volcengine_search_error_policy(response, message, method, kwargs):
    collection = object.__new__(VolcengineCollection)
    collection.meta_data = {}
    collection.project_name = "default"
    collection.collection_name = "context"
    collection.data_client = _FailingDataClient(response)

    with pytest.raises(ConnectionError, match=message):
        getattr(collection, method)(index_name="idx", **kwargs)
    assert collection.search_by_id("idx", "rec-1").data == []
