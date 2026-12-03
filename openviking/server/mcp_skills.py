# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Stateless MCP skills transport alongside the SDK 1.x legacy transport."""

import base64
from collections.abc import Callable
from typing import Any, cast

from mcp import types
from mcp.server.fastmcp import FastMCP
from mcp.server.lowlevel.server import request_ctx
from mcp.server.session import ServerSession
from mcp.shared.context import RequestContext as MCPRequestContext
from pydantic import ValidationError
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from openviking import __version__
from openviking.server.identity import RequestContext
from openviking.service.skill_catalog import SkillCatalog
from openviking_cli.exceptions import (
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
    ResourceExhaustedError,
)
from openviking_cli.utils import get_logger

PROTOCOL_VERSION = "2026-07-28"
SKILLS_EXTENSION = "io.modelcontextprotocol/skills"
_LEGACY_VERSIONS = {"2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"}
_META_PREFIX = "io.modelcontextprotocol/"
_CACHE = {"ttlMs": 0, "cacheScope": "private"}
logger = get_logger(__name__)


class _ProtocolError(Exception):
    def __init__(self, code: int, message: str, data: dict | None = None):
        self.code, self.message, self.data = code, message, data


def _header_value(value: str) -> str:
    if value.startswith("=?base64?") and value.endswith("?="):
        try:
            return base64.b64decode(value[9:-2], validate=True).decode("utf-8")
        except (ValueError, UnicodeError) as exc:
            raise _ProtocolError(-32020, "Malformed MCP header") from exc
    return value


class SkillsMCPApp:
    """Route explicit stateless requests through the existing identity and tool registry."""

    def __init__(
        self,
        legacy_app: ASGIApp,
        mcp: FastMCP,
        get_service: Callable[[], Any],
        get_context: Callable[[], RequestContext],
    ):
        self.legacy_app = legacy_app
        self.mcp = mcp
        self.get_service = get_service
        self.get_context = get_context

    async def __call__(self, scope: Scope, receive: Receive, send: Send):
        request = Request(scope, receive)
        version = request.headers.get("mcp-protocol-version")
        if scope["method"] != "POST" or version is None or version in _LEGACY_VERSIONS:
            return await self.legacy_app(scope, receive, send)
        request_id = None
        payload: dict[str, Any]
        status = 200
        try:
            if (
                request.headers.get("content-type", "").split(";", 1)[0].lower()
                != "application/json"
            ):
                raise _ProtocolError(-32600, "Content-Type must be application/json")
            try:
                message = await request.json()
            except (ValueError, UnicodeError) as exc:
                raise _ProtocolError(-32700, "Invalid JSON") from exc
            if not isinstance(message, dict):
                raise _ProtocolError(-32600, "Expected one JSON-RPC request")
            request_id = message.get("id")
            if (
                message.get("jsonrpc") != "2.0"
                or not isinstance(request_id, (str, int))
                or isinstance(request_id, bool)
                or not isinstance(message.get("method"), str)
            ):
                request_id = None
                raise _ProtocolError(-32600, "Invalid JSON-RPC request")
            params = message.get("params")
            if not isinstance(params, dict) or not isinstance(params.get("_meta"), dict):
                raise _ProtocolError(-32602, "params._meta is required")
            meta, method = params["_meta"], message["method"]
            if request.headers.get("mcp-method") != method:
                raise _ProtocolError(-32020, "Mcp-Method does not match the request")
            if meta.get(_META_PREFIX + "protocolVersion") != version:
                raise _ProtocolError(-32020, "MCP protocol header and metadata differ")
            if version != PROTOCOL_VERSION:
                raise _ProtocolError(
                    -32022,
                    "Unsupported MCP protocol version",
                    {
                        "requested": version,
                        "supported": [PROTOCOL_VERSION],
                    },
                )
            if not isinstance(meta.get(_META_PREFIX + "clientCapabilities"), dict):
                raise _ProtocolError(-32602, "clientCapabilities must be an object")
            if method in {"resources/read", "tools/call"}:
                name = params.get("uri" if method == "resources/read" else "name")
                header = request.headers.get("mcp-name")
                if not isinstance(name, str) or header is None or _header_value(header) != name:
                    raise _ProtocolError(-32020, "Mcp-Name does not match the request")
            result = await self._dispatch(method, params, request, request_id)
            payload = {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": {
                    **result,
                    "resultType": "complete",
                    "_meta": {
                        **result.get("_meta", {}),
                        _META_PREFIX + "serverInfo": {"name": "openviking", "version": __version__},
                    },
                },
            }
        except _ProtocolError as exc:
            status = 404 if exc.code == -32601 else 400
            error: dict[str, Any] = {"code": exc.code, "message": exc.message}
            if exc.data is not None:
                error["data"] = exc.data
            payload = {"jsonrpc": "2.0", "id": request_id, "error": error}
        except (InvalidArgumentError, NotFoundError) as exc:
            status = 400
            payload = {
                "jsonrpc": "2.0",
                "id": request_id,
                "error": {"code": -32602, "message": exc.message},
            }
        except PermissionDeniedError:
            status = 403
            payload = {
                "jsonrpc": "2.0",
                "id": request_id,
                "error": {"code": -32001, "message": "Skill access denied"},
            }
        except ResourceExhaustedError as exc:
            status = 400
            payload = {
                "jsonrpc": "2.0",
                "id": request_id,
                "error": {"code": -32602, "message": exc.message},
            }
        except Exception as exc:
            logger.error("Stateless MCP request failed error_type=%s", type(exc).__name__)
            status = 500
            payload = {
                "jsonrpc": "2.0",
                "id": request_id,
                "error": {"code": -32603, "message": "Internal MCP error"},
            }
        response = JSONResponse(
            payload, status_code=status, headers={"Cache-Control": "private, no-store"}
        )
        await response(scope, receive, send)

    async def _dispatch(
        self, method: str, params: dict[str, Any], request: Request, request_id: str | int
    ) -> dict[str, Any]:
        if method == "server/discover":
            return {
                **_CACHE,
                "supportedVersions": [PROTOCOL_VERSION],
                "capabilities": {
                    "tools": {},
                    "resources": {},
                    "extensions": {
                        SKILLS_EXTENSION: {"directoryRead": True},
                    },
                },
                "instructions": self.mcp.instructions,
            }
        if method == "tools/list":
            if params.get("cursor") is not None:
                raise InvalidArgumentError("Tools listing has no continuation cursor")
            return {
                **_CACHE,
                "tools": [
                    tool.model_dump(by_alias=True, exclude_none=True)
                    for tool in await self.mcp.list_tools()
                ],
            }
        if method == "tools/call":
            return await self._call_tool(params, request, request_id)
        catalog = SkillCatalog(self.get_service(), self.get_context())
        cursor = params.get("cursor")
        if method == "skills/list":
            return {**_CACHE, **await catalog.list(cursor)}
        if method == "resources/list":
            listing = await catalog.list(cursor)
            return {
                **_CACHE,
                "resources": [
                    {
                        "uri": skill["uri"],
                        "name": skill["frontmatter"]["name"],
                        "description": skill["frontmatter"]["description"],
                        "mimeType": "text/markdown",
                    }
                    for skill in listing["skills"]
                ],
                **({"nextCursor": listing["nextCursor"]} if "nextCursor" in listing else {}),
            }
        if method == "resources/templates/list":
            if cursor is not None:
                raise InvalidArgumentError("Resource templates have no continuation cursor")
            return {**_CACHE, "resourceTemplates": []}
        uri = params.get("uri")
        if method in {"skills/get", "resources/read", "resources/directory/read"}:
            if not isinstance(uri, str):
                raise InvalidArgumentError("uri must be a string")
            if method == "skills/get":
                return {**_CACHE, "skill": await catalog.get(uri)}
            if method == "resources/read":
                return {**_CACHE, **await catalog.read(uri)}
            return {**_CACHE, **await catalog.directory(uri, cursor)}
        raise _ProtocolError(-32601, "Method not found")

    async def _call_tool(
        self, params: dict[str, Any], request: Request, request_id: str | int
    ) -> dict[str, Any]:
        try:
            call = types.CallToolRequest.model_validate({"method": "tools/call", "params": params})
        except ValidationError as exc:
            raise InvalidArgumentError("Invalid tool call parameters") from exc
        # SDK handlers retain schema validation and structured error handling. Registered
        # OV tools only use the HTTP request; no server-to-client session is advertised.
        token = request_ctx.set(
            MCPRequestContext(
                request_id=request_id,
                meta=call.params.meta,
                session=cast(ServerSession, None),
                lifespan_context={},
                request=request,
            )
        )
        try:
            result = await self.mcp._mcp_server.request_handlers[types.CallToolRequest](call)
            return result.model_dump(by_alias=True, exclude_none=True)
        finally:
            request_ctx.reset(token)
