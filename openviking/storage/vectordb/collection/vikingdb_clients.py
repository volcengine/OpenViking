# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Unified Rust-backed HTTP clients for private and Volcengine VikingDB."""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Dict, Optional
from urllib.parse import urlsplit

import openviking
from openviking.pysvr.volcengine import (
    BearerAuth,
    Credential,
    HttpClient,
    SignatureV4Auth,
    TransportError,
    sign_request,
)
from openviking.storage.errors import ConnectionError
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)

# Default request timeout (seconds); enforced by the Rust transport
# (crates/ov_svr/volcengine/src/http.rs) and reused by VikingDB embedders.
DEFAULT_TIMEOUT = 30
VIKING_DB_VERSION = "2025-06-09"
_SERVICE = "vikingdb"

# SDK Action to private VikingDB API path and HTTP method mapping.
VIKINGDB_APIS = {
    "ListVikingdbCollection": ("/api/vikingdb/ListCollection", "POST"),
    "CreateVikingdbCollection": ("/api/vikingdb/CreateCollection", "POST"),
    "DeleteVikingdbCollection": ("/api/vikingdb/DeleteCollection", "POST"),
    "UpdateVikingdbCollection": ("/api/vikingdb/UpdateCollection", "POST"),
    "GetVikingdbCollection": ("/api/vikingdb/GetCollection", "POST"),
    "ListVikingdbIndex": ("/api/vikingdb/ListIndex", "POST"),
    "CreateVikingdbIndex": ("/api/vikingdb/CreateIndex", "POST"),
    "DeleteVikingdbIndex": ("/api/vikingdb/DeleteIndex", "POST"),
    "UpdateVikingdbIndex": ("/api/vikingdb/UpdateIndex", "POST"),
    "GetVikingdbIndex": ("/api/vikingdb/GetIndex", "POST"),
    "ListVikingdbApiKey": ("/api/vikingdb/list", "POST"),
    "CreateVikingdbApiKey": ("/api/vikingdb/create", "POST"),
    "DeleteVikingdbApiKey": ("/api/vikingdb/delete", "POST"),
    "UpdateVikingdbApiKey": ("/api/vikingdb/update", "POST"),
    "ListVikingdbApiKeyResources": ("/api/apikey/resource/list", "POST"),
}


@dataclass(frozen=True)
class PreparedRequest:
    """A signed request that the caller sends with its own transport."""

    method: str
    host: str
    path: str
    query: Dict[str, Any]
    headers: Dict[str, str]
    body: Optional[str]


class _VikingDBHttpClient:
    """Base pooled native HTTP transport shared by all VikingDB clients."""

    def __init__(self) -> None:
        self._client = HttpClient()
        self._user_agent = f"openviking/{openviking.__version__}"

    def _send(
        self,
        *,
        method: str,
        scheme: str,
        host: str,
        path: str,
        query: Optional[Dict[str, Any]] = None,
        headers: Optional[Dict[str, str]] = None,
        body: Optional[Dict[str, Any]] = None,
        auth: Any = None,
        action: Optional[str] = None,
    ):
        try:
            return self._client.request(
                method=method,
                scheme=scheme,
                host=host,
                path=path,
                query=query,
                headers=headers,
                user_agent=self._user_agent,
                body=json.dumps(body) if body is not None else None,
                auth=auth,
            )
        except TransportError as exc:
            target = action or path
            logger.debug("Request to %s failed: %s", target, type(exc).__name__)
            raise ConnectionError(
                str(exc),
                error_type="connection_error",
                retryable=True,
                action=target,
            ) from exc


class VikingDBClient(_VikingDBHttpClient):
    """Client for private VikingDB deployments using custom host and headers."""

    def __init__(self, host: str, headers: Optional[Dict[str, str]] = None):
        self.host = host.rstrip("/")
        self.headers = headers or {}
        if not self.host:
            raise ValueError("Host is required for VikingDBClient")
        super().__init__()

    def do_req(
        self,
        method: str,
        path: str = "/",
        req_params: Optional[Dict[str, Any]] = None,
        req_body: Optional[Dict[str, Any]] = None,
    ):
        if not path.startswith("/"):
            path = "/" + path
        split = urlsplit(self.host)
        if not split.netloc:
            split = urlsplit("//" + self.host)
        return self._send(
            method=method,
            scheme=split.scheme or "https",
            host=split.netloc or self.host,
            path=split.path.rstrip("/") + path,
            query=req_params,
            headers=self.headers,
            body=req_body,
            action=path,
        )

    def console_request(self, action: str, body: Dict[str, Any]):
        path, method = VIKINGDB_APIS[action]
        return self.do_req(method, path=path, req_body=body)


class _VolcengineSigV4Client(_VikingDBHttpClient):
    _service = _SERVICE
    _global_host: Dict[str, str] = {}

    def __init__(self, ak, sk, region, host=None, session_token=None):
        self.ak = ak
        self.sk = sk
        self.region = region
        self.host = host if host else self._global_host[region]
        self.session_token = session_token or ""
        if not all([self.ak, self.sk, self.host, self.region]):
            raise ValueError(f"AK, SK, Host, and Region are required for {type(self).__name__}")
        super().__init__()

    def _credential(self) -> Credential:
        return Credential(self.ak, self.sk, self._service, self.region, self.session_token)


class ClientForConsoleApi(_VolcengineSigV4Client):
    """Volcengine VikingDB console-plane client (OpenAPI Action+Version, SigV4)."""

    _global_host = {
        "cn-beijing": "vikingdb.cn-beijing.volcengineapi.com",
        "cn-shanghai": "vikingdb.cn-shanghai.volcengineapi.com",
        "cn-guangzhou": "vikingdb.cn-guangzhou.volcengineapi.com",
        "ap-southeast-1": "vikingdb.ap-southeast-1.volcengineapi.com",
    }

    def do_req(self, req_method, req_params=None, req_body=None):
        return self._send(
            method=req_method,
            scheme="https",
            host=self.host,
            path="/",
            query=req_params,
            body=req_body,
            auth=SignatureV4Auth(self._credential()),
        )

    def console_request(self, action: str, body: Dict[str, Any]):
        return self.do_req(
            "POST",
            req_params={"Action": action, "Version": VIKING_DB_VERSION},
            req_body=body,
        )


class ClientForDataApi(_VolcengineSigV4Client):
    """Volcengine VikingDB data-plane client (SigV4)."""

    _global_host = {
        "cn-beijing": "api-vikingdb.vikingdb.cn-beijing.volces.com",
        "cn-shanghai": "api-vikingdb.vikingdb.cn-shanghai.volces.com",
        "cn-guangzhou": "api-vikingdb.vikingdb.cn-guangzhou.volces.com",
        "ap-southeast-1": "api-vikingdb.vikingdb.ap-southeast-1.volces.com",
    }

    def prepare_request(self, method, path, params=None, data=None) -> PreparedRequest:
        """Sign a data-plane request without sending it (used by async embedders)."""
        headers = {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Host": self.host,
            "User-Agent": self._user_agent,
        }
        body = json.dumps(data) if data is not None else None
        headers.update(
            sign_request(
                method=method,
                host=self.host,
                path=path,
                query=params,
                headers=headers,
                body=body,
                credential=self._credential(),
            )
        )
        return PreparedRequest(
            method=method,
            host=self.host,
            path=path,
            query=params or {},
            headers=headers,
            body=body,
        )

    def do_req(self, req_method, req_path, req_params=None, req_body=None):
        return self._send(
            method=req_method,
            scheme="https",
            host=self.host,
            path=req_path,
            query=req_params,
            body=req_body,
            auth=SignatureV4Auth(self._credential()),
        )


class ClientForKnowledgeBaseApi(ClientForDataApi):
    """Knowledge Base requests use a separate host and signing service."""

    _service = "air"
    _global_host = {"cn-beijing": "api-knowledgebase.mlp.cn-beijing.volces.com"}


class ClientForDataApiWithApiKey(_VikingDBHttpClient):
    """Data-plane-only client for Volcengine VikingDB using Bearer API key."""

    def __init__(self, api_key: str, host: str):
        self.api_key = api_key
        self.host = host.rstrip("/")
        if not self.api_key or not self.host:
            raise ValueError("api_key and host are required for ClientForDataApiWithApiKey")
        super().__init__()

    def do_req(self, req_method, req_path, req_params=None, req_body=None):
        return self._send(
            method=req_method,
            scheme="https",
            host=self.host,
            path=req_path,
            query=req_params,
            body=req_body,
            auth=BearerAuth(self.api_key),
        )
