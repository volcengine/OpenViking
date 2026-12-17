# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import json
from dataclasses import dataclass
from typing import Any, Dict, Optional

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
# (crates/ov_svr/volcengine/src/http.rs). Kept because the embedder mixins
# reuse it for their httpx clients.
DEFAULT_TIMEOUT = 30

# VikingDB API Version
VIKING_DB_VERSION = "2025-06-09"

# Signature V4 service name for all VikingDB OpenAPI calls.
_SERVICE = "vikingdb"


def _to_connection_error(path: str, exc: TransportError) -> ConnectionError:
    return ConnectionError(
        str(exc),
        error_type="connection_error",
        retryable=True,
        action=path,
    )


class ClientForConsoleApi:
    _global_host = {
        "cn-beijing": "vikingdb.cn-beijing.volcengineapi.com",
        "cn-shanghai": "vikingdb.cn-shanghai.volcengineapi.com",
        "cn-guangzhou": "vikingdb.cn-guangzhou.volcengineapi.com",
        "ap-southeast-1": "vikingdb.ap-southeast-1.volcengineapi.com",
    }

    def __init__(self, ak, sk, region, host=None, session_token=None):
        self.ak = ak
        self.sk = sk
        self.region = region
        self.host = host if host else ClientForConsoleApi._global_host[region]
        self.session_token = session_token or ""

        if not all([self.ak, self.sk, self.host, self.region]):
            raise ValueError("AK, SK, Host, and Region are required for ClientForConsoleApi")

        # One long-lived pooled native client so repeated console calls reuse
        # keep-alive connections, like the previous requests.Session.
        self._client = HttpClient()
        self._user_agent = f"openviking/{openviking.__version__}"

    def do_req(self, req_method, req_params=None, req_body=None):
        """POST to the console plane (``/``) with Signature V4 auth."""
        try:
            return self._client.request(
                method=req_method,
                scheme="https",
                host=self.host,
                path="/",
                query=req_params,
                user_agent=self._user_agent,
                body=json.dumps(req_body) if req_body is not None else None,
                auth=SignatureV4Auth(
                    Credential(
                        self.ak,
                        self.sk,
                        _SERVICE,
                        self.region,
                        self.session_token,
                    )
                ),
            )
        except TransportError as e:
            logger.debug("Request to / failed: %s", type(e).__name__)
            raise _to_connection_error("/", e) from e


@dataclass(frozen=True)
class PreparedRequest:
    """A signed request that the caller sends with its own transport."""

    method: str
    host: str
    path: str
    query: Dict[str, Any]
    headers: Dict[str, str]
    body: Optional[str]


class ClientForDataApi:
    _global_host = {
        "cn-beijing": "api-vikingdb.vikingdb.cn-beijing.volces.com",
        "cn-shanghai": "api-vikingdb.vikingdb.cn-shanghai.volces.com",
        "cn-guangzhou": "api-vikingdb.vikingdb.cn-guangzhou.volces.com",
        "ap-southeast-1": "api-vikingdb.vikingdb.ap-southeast-1.volces.com",
    }

    def __init__(self, ak, sk, region, host=None, session_token=None):
        self.ak = ak
        self.sk = sk
        self.region = region
        self.host = host if host else ClientForDataApi._global_host[region]
        self.session_token = session_token or ""

        if not all([self.ak, self.sk, self.host, self.region]):
            raise ValueError("AK, SK, Host, and Region are required for ClientForDataApi")

        # One long-lived pooled native client so repeated search/find calls
        # reuse keep-alive connections, like the previous requests.Session.
        self._client = HttpClient()
        self._user_agent = f"openviking/{openviking.__version__}"

    def prepare_request(self, method, path, params=None, data=None):
        """Sign a data-plane request without sending it.

        The VikingDB embedders' async path sends the result through their own
        httpx client, so it needs the signature from the same native signer
        ``do_req`` uses.
        """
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
                credential=Credential(self.ak, self.sk, _SERVICE, self.region, self.session_token),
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
        """Call the data plane at ``req_path`` with Signature V4 auth."""
        try:
            return self._client.request(
                method=req_method,
                scheme="https",
                host=self.host,
                path=req_path,
                query=req_params,
                user_agent=self._user_agent,
                body=json.dumps(req_body) if req_body is not None else None,
                auth=SignatureV4Auth(
                    Credential(
                        self.ak,
                        self.sk,
                        _SERVICE,
                        self.region,
                        self.session_token,
                    )
                ),
            )
        except TransportError as e:
            logger.debug("Request to %s failed: %s", req_path, type(e).__name__)
            raise _to_connection_error(req_path, e) from e


class ClientForDataApiWithApiKey:
    """Data-plane-only client for Volcengine VikingDB using Bearer API key."""

    def __init__(self, api_key: str, host: str):
        self.api_key = api_key
        self.host = host.rstrip("/")

        if not self.api_key or not self.host:
            raise ValueError("api_key and host are required for ClientForDataApiWithApiKey")

        # One long-lived pooled native client, like the previous requests.Session.
        self._client = HttpClient()
        self._user_agent = f"openviking/{openviking.__version__}"

    def do_req(self, req_method, req_path, req_params=None, req_body=None):
        """Call the data plane at ``req_path`` with Bearer auth."""
        try:
            return self._client.request(
                method=req_method,
                scheme="https",
                host=self.host,
                path=req_path,
                query=req_params,
                user_agent=self._user_agent,
                body=json.dumps(req_body) if req_body is not None else None,
                auth=BearerAuth(self.api_key),
            )
        except TransportError as e:
            logger.debug("Request to %s failed: %s", req_path, type(e).__name__)
            raise _to_connection_error(req_path, e) from e
