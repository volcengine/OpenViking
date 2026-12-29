# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""HTTP upserts must surface rejected writes to the vector adapter."""

import json
from typing import Any, Dict
from unittest.mock import Mock, patch

import pytest

from openviking.storage.vectordb.collection.http_collection import HttpCollection

_POST = "openviking.storage.vectordb.collection.http_collection.requests.post"


def _response(status_code: int, body: Dict[str, Any]) -> Mock:
    response = Mock()
    response.status_code = status_code
    response.text = json.dumps(body)
    return response


def _collection() -> HttpCollection:
    return HttpCollection(meta_data={"CollectionName": "test-collection"})


@pytest.mark.parametrize(
    ("status", "body", "error"),
    [
        (500, {"message": "backend down"}, "HTTP 500"),
        (200, {"code": 1001, "message": "write rejected"}, "code 1001"),
    ],
)
def test_http_upsert_raises_on_rejected_write(status, body, error):
    with patch(_POST, return_value=_response(status, body)):
        with pytest.raises(RuntimeError, match=error):
            _collection().upsert_data([{"id": "doc-1"}])


def test_http_upsert_returns_ids_on_success():
    with patch(_POST, return_value=_response(200, {"code": 0, "data": ["doc-1"]})):
        assert _collection().upsert_data([{"id": "doc-1"}]) == ["doc-1"]
