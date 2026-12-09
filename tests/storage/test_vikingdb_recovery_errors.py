"""Collection recovery must distinguish absence from storage failures."""

import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
import requests

from openviking.storage.errors import VikingDBException
from openviking.storage.vectordb.collection.vikingdb_collection import VikingDBCollection
from openviking.storage.vectordb_adapters.vikingdb_private_adapter import (
    VikingDBPrivateCollectionAdapter,
)


def adapter_with_response(monkeypatch, response):
    adapter = VikingDBPrivateCollectionAdapter(
        host="https://vector.example.invalid",
        headers={},
        project_name="default",
        collection_name="context",
        index_name="default",
    )
    client = SimpleNamespace(do_req=Mock(return_value=response))
    monkeypatch.setattr(adapter, "_client", lambda: client)
    return adapter, client


@pytest.mark.parametrize("status", [200, 404, 403, 429, 503])
def test_collection_metadata_preserves_errors(monkeypatch, status):
    body = {"ResponseMetadata": {"Error": {"Code": "AccessDenied", "Message": "denied"}}}
    response = SimpleNamespace(status_code=status, text=json.dumps(body), json=lambda: body)
    adapter, client = adapter_with_response(monkeypatch, response)
    if status == 404:
        assert adapter._fetch_collection_meta() is None
    else:
        with pytest.raises(VikingDBException) as exc:
            adapter._load_existing_collection_if_needed()
        assert exc.value.status_code == status
        assert exc.value.code == "AccessDenied"
        assert exc.value.retryable is (status == 429 or status >= 500)
        assert adapter._collection is None
    assert client.do_req.call_count == 1


@pytest.mark.parametrize("failure", [requests.Timeout("timeout"), requests.ConnectionError("down")])
def test_collection_metadata_propagates_transport_failure(monkeypatch, failure):
    adapter, client = adapter_with_response(monkeypatch, None)
    client.do_req.side_effect = failure
    with pytest.raises(type(failure)):
        adapter._fetch_collection_meta()
    assert client.do_req.call_count == 1


@pytest.mark.parametrize(
    "body",
    [
        {"code": "Unavailable", "message": "try later"},
        {"ResponseMetadata": None, "code": "Unavailable", "message": "try later"},
        {"ResponseMetadata": {"Error": None}, "code": "Unavailable", "message": "try later"},
    ],
)
def test_response_error_retains_flat_error_contract(body):
    response = SimpleNamespace(status_code=503, text=json.dumps(body), json=lambda: body)
    error = VikingDBCollection._build_response_error(response, "/metadata")
    assert error.code == "Unavailable"
    assert error.retryable


def test_collection_metadata_success(monkeypatch):
    body = {"Result": {"CollectionName": "context", "ProjectName": "default"}}
    response = SimpleNamespace(status_code=200, text=json.dumps(body), json=lambda: body)
    adapter, client = adapter_with_response(monkeypatch, response)
    assert adapter._fetch_collection_meta() == body["Result"]
    assert client.do_req.call_count == 1
