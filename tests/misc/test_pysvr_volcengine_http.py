"""End-to-end tests for the Rust-backed VikingDB HTTP transport.

A local ``http.server`` mock receives real requests from the native client so
the full path is exercised (header merging, query encoding, body handling,
status/body parsing). Signature byte-exactness is pinned separately by the
golden vectors (tests/misc/test_pysvr_volcengine.py and the Rust-side
tests/python_signer_vectors.rs); here the Signature V4 transport is checked
for emitting the complete signed header set on the wire.

Native-dependent tests are skipped when the ``ov_svr_python`` extension has
not been built.
"""

import functools
import json
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

import pytest

from openviking.pysvr import load_native
from openviking.pysvr.volcengine import (
    BearerAuth,
    Credential,
    HttpClient,
    SignatureV4Auth,
)
from openviking.storage.errors import ConnectionError as StorageConnectionError
from openviking.storage.vectordb.collection.vikingdb_clients import VikingDBClient

AK = "AKLTtest0000000000000000000000000000000000000000000000000000000000"
SK = "TESTsecret00000000000000000000000000000000=="


def _require_native():
    try:
        return load_native()
    except ImportError as exc:
        pytest.skip(f"ov_svr_python native extension not built: {exc}")


@functools.lru_cache(maxsize=1)
def _native_transport_supported() -> bool:
    """Probe whether the native transport can open loopback sockets here.

    Some sandboxed developer environments block ``connect()`` from native
    (non-Python) code paths while allowing Python's own sockets, which makes
    every end-to-end transport test hang until its timeout. CI runners and
    real deployments are unaffected. The probe uses a short deadline so a
    blocked environment skips quickly instead of stalling.
    """
    try:
        with _MockVikingDB() as server:
            result: dict = {}

            def _probe():
                try:
                    response = HttpClient().request(
                        method="GET",
                        scheme="http",
                        host=server.host,
                        path="/",
                        user_agent="probe",
                    )
                    result["ok"] = response.status_code == 200
                except Exception:
                    result["ok"] = False

            thread = threading.Thread(target=_probe, daemon=True)
            thread.start()
            thread.join(timeout=5)
            return result.get("ok") is True
    except Exception:
        return False


class _MockVikingDB:
    """Local HTTP server recording every request it receives."""

    def __init__(self):
        self.records = []
        handler = type(
            "RecordingHandler",
            (_RecordingHandler,),
            {"server_ref": self},
        )
        self._server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    @property
    def host(self):
        return f"127.0.0.1:{self._server.server_address[1]}"

    @property
    def url(self):
        return f"http://{self.host}"

    def __enter__(self):
        self._thread.start()
        return self

    def __exit__(self, *exc_info):
        self._server.shutdown()
        self._server.server_close()


class _RecordingHandler(BaseHTTPRequestHandler):
    server_ref = None  # injected by _MockVikingDB

    def do_POST(self):
        self._handle()

    def do_GET(self):
        self._handle()

    def _handle(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        parsed = urlsplit(self.path)
        query = {
            key: values[0] if len(values) == 1 else values
            for key, values in parse_qs(parsed.query, keep_blank_values=True).items()
        }
        self.server_ref.records.append(
            {
                "method": self.command,
                "path": parsed.path,
                "query": query,
                "headers": {key: value for key, value in self.headers.items()},
                "body": body,
            }
        )
        payload = json.dumps({"result": {"ok": True, "echo_path": parsed.path}}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args):
        pass  # keep test output clean


@pytest.fixture()
def mock():
    _require_native()
    if not _native_transport_supported():
        pytest.skip(
            "native loopback transport is blocked in this environment "
            "(sandboxed dev shells may block connect() from native code)"
        )
    with _MockVikingDB() as server:
        yield server


def _client():
    return HttpClient()


def test_custom_headers_transport_end_to_end(mock):
    response = _client().request(
        method="POST",
        scheme="http",
        host=mock.host,
        path="/api/vikingdb/data/upsert",
        query={"Action": "Search", "Version": "2025-06-09"},
        headers={"X-Deploy-Token": "private-secret"},
        user_agent="openviking/0.1.0",
        body='{"ProjectName": "default"}',
    )

    record = mock.records[-1]
    assert record["method"] == "POST"
    assert record["path"] == "/api/vikingdb/data/upsert"
    assert record["query"] == {"Action": "Search", "Version": "2025-06-09"}
    assert record["body"] == b'{"ProjectName": "default"}'
    # Header names arrive lowercased (http-crate normalization, protocol-legal
    # and matching the signer's lowercase SignedHeaders list).
    assert record["headers"]["content-type"] == "application/json"
    assert record["headers"]["accept"] == "application/json"
    assert record["headers"]["user-agent"] == "openviking/0.1.0"
    assert record["headers"]["host"] == mock.host
    assert record["headers"]["x-deploy-token"] == "private-secret"
    assert "Authorization" not in record["headers"]

    assert response.status_code == 200
    assert response.json() == {"result": {"ok": True, "echo_path": "/api/vikingdb/data/upsert"}}
    assert '"ok"' in response.text


def test_get_with_query_and_no_body(mock):
    response = _client().request(
        method="GET",
        scheme="http",
        host=mock.host,
        path="/api/vikingdb/data/fetch",
        query={"ids": "doc-1"},
        user_agent="openviking/0.1.0",
        body=None,
    )

    record = mock.records[-1]
    assert record["method"] == "GET"
    assert record["query"] == {"ids": "doc-1"}
    assert record["body"] == b""
    # Python clients always send Content-Type, even for GET without a body.
    assert record["headers"]["content-type"] == "application/json"
    assert response.status_code == 200


def test_signature_v4_transport_sends_signed_headers(mock):
    """The Signature V4 transport emits the full signed header set on the
    wire; byte-level signature correctness is pinned by the golden vectors
    in test_pysvr_volcengine.py and the Rust-side
    tests/python_signer_vectors.rs."""
    credential = Credential(
        AK, SK, "vikingdb", "cn-beijing", "STSth1sIsAf4keSessionT0ken=="
    )
    response = _client().request(
        method="POST",
        scheme="http",
        host=mock.host,
        path="/api/vikingdb/data/search/vector",
        query={"Action": "Search", "Version": "2025-06-09"},
        user_agent="openviking/0.1.0",
        body='{"query": "语义检索", "top_k": 5}',
        auth=SignatureV4Auth(credential),
    )

    assert response.status_code == 200
    headers = mock.records[-1]["headers"]
    # STS token is forwarded as a signed header.
    assert headers["x-security-token"] == "STSth1sIsAf4keSessionT0ken=="
    # X-Date format: %Y%m%dT%H%M%SZ.
    assert len(headers["x-date"]) == 16 and headers["x-date"].endswith("Z")
    # X-Content-Sha256: lowercase hex SHA-256 of the body.
    assert re.fullmatch(r"[0-9a-f]{64}", headers["x-content-sha256"])
    # Authorization: HMAC-SHA256 Credential=AK/scope, SignedHeaders=..., Signature=...
    auth_header = headers["authorization"]
    assert auth_header.startswith(f"HMAC-SHA256 Credential={AK}/")
    assert (
        "SignedHeaders=content-type;host;x-content-sha256;x-date;x-security-token"
        in auth_header
    )
    assert "Signature=" in auth_header


def test_bearer_transport_sets_authorization(mock):
    _client().request(
        method="POST",
        scheme="http",
        host=mock.host,
        path="/api/vikingdb/data/search/vector",
        user_agent="openviking/0.1.0",
        body='{"q": "keywords"}',
        auth=BearerAuth("vk-test-token"),
    )

    record = mock.records[-1]
    assert record["headers"]["authorization"] == "Bearer vk-test-token"
    assert record["headers"]["host"] == mock.host


def test_multi_value_query_keeps_order(mock):
    _client().request(
        method="POST",
        scheme="http",
        host=mock.host,
        path="/",
        query={"Tag": ["beta", "alpha"], "Action": "Search"},
        user_agent="openviking/0.1.0",
        body=None,
    )

    record = mock.records[-1]
    assert record["query"] == {"Tag": ["beta", "alpha"], "Action": "Search"}


def test_vikingdb_client_class_against_mock(mock):
    """The production VikingDBClient (hard-switched to the Rust transport)
    works end to end against a private-deployment-style http endpoint."""
    client = VikingDBClient(mock.url, headers={"X-Deploy-Token": "private-secret"})
    response = client.do_req(
        "POST",
        "/api/vikingdb/data/upsert",
        req_params={"Action": "Search", "Version": "2025-06-09"},
        req_body={"ProjectName": "default"},
    )

    record = mock.records[-1]
    assert record["path"] == "/api/vikingdb/data/upsert"
    assert record["query"] == {"Action": "Search", "Version": "2025-06-09"}
    assert record["headers"]["x-deploy-token"] == "private-secret"
    assert response.status_code == 200
    assert response.json()["result"]["ok"] is True


def test_vikingdb_client_keeps_host_path_prefix(mock):
    """A reverse-proxy path prefix in the host stays on the request path while
    the Host header remains the bare host:port."""
    client = VikingDBClient(f"{mock.url}/vikingdb")
    response = client.do_req(
        "POST", "/api/vikingdb/data/upsert", req_body={"ProjectName": "default"}
    )

    record = mock.records[-1]
    assert record["path"] == "/vikingdb/api/vikingdb/data/upsert"
    assert record["headers"]["host"] == mock.host
    assert response.json()["result"]["echo_path"] == "/vikingdb/api/vikingdb/data/upsert"


def test_transport_error_maps_to_storage_connection_error():
    """A real refused connection surfaces as the storage ConnectionError the
    collection layers already handle (retryable=True, action=path)."""
    _require_native()
    if not _native_transport_supported():
        pytest.skip("native loopback transport is blocked in this environment")
    client = VikingDBClient("http://127.0.0.1:1")
    with pytest.raises(StorageConnectionError) as exc_info:
        client.do_req("POST", "/api/vikingdb/data/upsert", req_body={})

    assert exc_info.value.error_type == "connection_error"
    assert exc_info.value.retryable is True
    assert exc_info.value.action == "/api/vikingdb/data/upsert"
    assert exc_info.value.status_code is None
