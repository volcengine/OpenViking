# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import json
from typing import Any, Dict, Optional
from urllib.parse import urlsplit

import openviking
from openviking.pysvr.volcengine import HttpClient, TransportError
from openviking.storage.errors import ConnectionError
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)

# Default request timeout (seconds); enforced by the Rust transport
# (crates/ov_svr/volcengine/src/http.rs).
DEFAULT_TIMEOUT = 30

# VikingDB API Version
VIKING_DB_VERSION = "2025-06-09"


# SDK Action to VikingDB API path and method mapping
VIKINGDB_APIS = {
    # Collection APIs
    "ListVikingdbCollection": ("/api/vikingdb/ListCollection", "POST"),
    "CreateVikingdbCollection": ("/api/vikingdb/CreateCollection", "POST"),
    "DeleteVikingdbCollection": ("/api/vikingdb/DeleteCollection", "POST"),
    "UpdateVikingdbCollection": ("/api/vikingdb/UpdateCollection", "POST"),
    "GetVikingdbCollection": ("/api/vikingdb/GetCollection", "POST"),
    # Index APIs
    "ListVikingdbIndex": ("/api/vikingdb/ListIndex", "POST"),
    "CreateVikingdbIndex": ("/api/vikingdb/CreateIndex", "POST"),
    "DeleteVikingdbIndex": ("/api/vikingdb/DeleteIndex", "POST"),
    "UpdateVikingdbIndex": ("/api/vikingdb/UpdateIndex", "POST"),
    "GetVikingdbIndex": ("/api/vikingdb/GetIndex", "POST"),
    # ApiKey APIs
    "ListVikingdbApiKey": ("/api/vikingdb/list", "POST"),
    "CreateVikingdbApiKey": ("/api/vikingdb/create", "POST"),
    "DeleteVikingdbApiKey": ("/api/vikingdb/delete", "POST"),
    "UpdateVikingdbApiKey": ("/api/vikingdb/update", "POST"),
    "ListVikingdbApiKeyResources": ("/api/apikey/resource/list", "POST"),
}


class VikingDBClient:
    """
    Client for VikingDB private deployment.
    Uses custom host and headers for authentication/context.

    Transport is the pooled Rust HTTP client from ``ov_svr_python``; network
    failures raise ``openviking.storage.errors.ConnectionError`` with
    ``retryable=True``, exactly like the previous requests-based transport.
    """

    def __init__(self, host: str, headers: Optional[Dict[str, str]] = None):
        """
        Initialize VikingDB client.

        Args:
            host: VikingDB service host (e.g., "http://localhost:8080"); a
                path prefix (reverse proxy, e.g. "http://proxy.internal/vikingdb")
                is kept ahead of every request path
            headers: Custom headers for requests
        """
        self.host = host.rstrip("/")
        self.headers = headers or {}

        if not self.host:
            raise ValueError("Host is required for VikingDBClient")

        # One long-lived pooled native client so repeated data-plane calls
        # reuse keep-alive connections, like the previous requests.Session.
        self._client = HttpClient()

    def do_req(
        self,
        method: str,
        path: str = "/",
        req_params: Optional[Dict[str, Any]] = None,
        req_body: Optional[Dict[str, Any]] = None,
    ):
        """
        Perform HTTP request to VikingDB service.

        Args:
            method: HTTP method (GET, POST, etc.)
            path: Request path
            req_params: Query parameters
            req_body: Request body

        Returns:
            HttpResponse object with status_code / json() / text.

        Raises:
            openviking.storage.errors.ConnectionError: On network failure
                (retryable=True), like the previous transport.
        """
        if not path.startswith("/"):
            path = "/" + path

        split = urlsplit(self.host)
        if not split.netloc:
            # Scheme-less "host:port/prefix": urlsplit would read the host as
            # a scheme, so re-parse with a protocol-relative prefix.
            split = urlsplit("//" + self.host)
        scheme = split.scheme or "https"
        netloc = split.netloc or self.host
        # A reverse-proxy path prefix on the host (e.g.
        # "http://proxy.internal/vikingdb") stays ahead of the API path.
        path_prefix = split.path.rstrip("/")
        try:
            return self._client.request(
                method=method,
                scheme=scheme,
                host=netloc,
                path=path_prefix + path,
                query=req_params,
                headers=self.headers,
                user_agent=f"openviking/{openviking.__version__}",
                body=json.dumps(req_body) if req_body is not None else None,
            )
        except TransportError as e:
            logger.debug("Request to %s failed: %s", path, type(e).__name__)
            raise ConnectionError(
                str(e),
                error_type="connection_error",
                retryable=True,
                action=path,
            ) from e
