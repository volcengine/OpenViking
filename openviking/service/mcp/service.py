# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Account-scoped MCP server registry and tool catalog management."""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, AsyncIterator
from urllib.parse import parse_qsl, quote, urlencode, urlsplit

import httpx2
import yaml
from jsonschema import SchemaError, ValidationError, validate
from mcp import Client
from mcp.client.streamable_http import streamable_http_client
from mcp.types import CallToolResult, Implementation, Tool

from openviking.core.identifiers import validate_user_id
from openviking.core.namespace import canonical_user_root
from openviking.core.path_variables import resolve_path_variables
from openviking.core.uri_validation import validate_request_viking_uri
from openviking.privacy.operations import require_privacy_owner, resolve_privacy_field
from openviking.privacy.reference import PrivacyFieldReference, parse_privacy_field_selector
from openviking.privacy.rules import prepare_privacy_extractor
from openviking.privacy.validation import (
    validate_privacy_field_name,
    validate_privacy_identifier,
    validate_privacy_values,
)
from openviking.pyagfs import AGFSNotFoundError, AsyncAGFSClient
from openviking.server.identity import RequestContext, without_view
from openviking.storage.live_context_mount_store import (
    LiveContextMountRecord,
    LiveContextMountStore,
    SQLiteLiveContextMountStore,
)
from openviking.utils.path_safety import normalize_storage_target_uri
from openviking.utils.tags import normalize_search_tags
from openviking_cli.exceptions import (
    AlreadyExistsError,
    ConflictError,
    InvalidArgumentError,
    NotFoundError,
    OpenVikingError,
    PermissionDeniedError,
    ProcessingError,
    UnavailableError,
)

try:
    from builtins import BaseExceptionGroup
except ImportError:
    from exceptiongroup import BaseExceptionGroup

_SERVER_NAME_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_TOOL_NAME_RE = re.compile(r"^[A-Za-z0-9_.-]{1,128}$")
_HEADER_NAME_RE = re.compile(r"^[!#$%&'*+.^_`|~0-9A-Za-z-]+$")
_CREDENTIAL_HEADER_RE = re.compile(
    r"authorization|proxy-authorization|cookie|set-cookie|"
    r".*(?:api[-_]?key|token|secret|password|credential).*",
    re.IGNORECASE,
)
_PRIVACY_PLACEHOLDER_RE = re.compile(r"\{\{[ \t]*ov_privacy:[^{}\r\n]*\}\}")
_TOOL_URI_RE = re.compile(
    r"^viking://(?P<scope>agent|user/[^/]+)/tools/"
    r"(?P<server>[A-Za-z0-9_-]{1,64})/"
    r"(?P<tool>[A-Za-z0-9_.-]{1,128})\.json$"
)
_TOOL_REFERENCE_RE = re.compile(
    r"^(?P<server>[A-Za-z0-9_-]{1,64})/"
    r"(?P<tool>[A-Za-z0-9_.-]{1,128})\.json$"
)
_AGENT_TOOLS_ROOT = "viking://agent/tools"
_REGISTRY_VERSION = 1
_DEFAULT_TIMEOUT_SECONDS = 30.0
_DEFAULT_TOOL_TIMEOUT_SECONDS = 60.0
_MOUNT_STATUSES = ("VALID", "REVIEW", "INVALID", "REMOVED", "UNKNOWN")
_LIVE_CONTEXT_TAG = "node_type=live_context"


def _mcp_error_reason(exc: BaseException) -> str:
    if isinstance(exc, BaseExceptionGroup):
        return "; ".join(_mcp_error_reason(error) for error in exc.exceptions)
    reason = f"{type(exc).__name__}: {exc}" if str(exc) else type(exc).__name__
    if exc.__cause__ is not None:
        reason += f" (caused by {_mcp_error_reason(exc.__cause__)})"
    return reason


@dataclass(frozen=True, slots=True)
class MCPToolMount:
    tool_uri: str
    node_uri: str
    title: str
    description: str | None
    timeout_seconds: int
    arguments: dict[str, Any]
    tags: list[str] | None


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _decode_read_result(result: Any) -> bytes:
    if isinstance(result, bytes):
        return result
    content = getattr(result, "content", None)
    if isinstance(content, bytes):
        return content
    if isinstance(content, str):
        return content.encode("utf-8")
    if isinstance(result, str):
        return result.encode("utf-8")
    raise ValueError("MCP registry content must be bytes or JSON text")


class MCPService:
    """Manage remote Streamable HTTP MCP servers for one OpenViking account."""

    def __init__(self, service: Any, mount_store: LiveContextMountStore | None = None) -> None:
        self._service = service
        self._async_agfs: AsyncAGFSClient | None = None
        self._locks: dict[str, asyncio.Lock] = {}
        self._mount_store = mount_store if mount_store is not None else SQLiteLiveContextMountStore()

    def _agfs(self) -> AsyncAGFSClient:
        if self._async_agfs is None:
            agfs = self._service._agfs
            if agfs is None:
                raise RuntimeError("AGFS is not initialized")
            self._async_agfs = agfs if isinstance(agfs, AsyncAGFSClient) else AsyncAGFSClient(agfs)
        return self._async_agfs

    def _lock(self, account_id: str) -> asyncio.Lock:
        return self._locks.setdefault(account_id, asyncio.Lock())

    def require_mount_store(self, store: LiveContextMountStore) -> None:
        if self._mount_store is not store:
            from openviking_cli.exceptions import FailedPreconditionError

            raise FailedPreconditionError(
                "Full dump requires MCP and pack to share the mount store"
            )

    @staticmethod
    def _registry_path(account_id: str, user_id: str | None = None) -> str:
        if user_id is not None:
            return f"/local/{account_id}/_system/mcps/{user_id}.json"
        return f"/local/{account_id}/_system/mcps.json"

    async def snapshot_registries(
        self, account_id: str, user_ids: list[str] | None = None
    ) -> dict[str, dict]:
        """Capture existing registry documents under the account lock."""
        documents = {}
        async with self._lock(account_id):
            if user_ids is None:
                user_ids = await self._list_registry_owners(account_id)
            for owner in [None, *user_ids]:
                name = "agent" if owner is None else f"user/{owner}"
                try:
                    raw = _decode_read_result(
                        await self._agfs().read(self._registry_path(account_id, owner))
                    )
                except (AGFSNotFoundError, FileNotFoundError):
                    continue
                try:
                    documents[name] = json.loads(raw)
                except ValueError as exc:
                    raise InvalidArgumentError(f"Invalid MCP registry {name}: {exc}") from exc
        self.validate_registry_snapshot(documents, user_ids)
        return documents

    async def _list_registry_owners(self, account_id: str) -> list[str]:
        try:
            entries = await self._agfs().ls(f"/local/{account_id}/_system/mcps")
        except (AGFSNotFoundError, FileNotFoundError):
            return []
        return [
            entry["name"][:-5]
            for entry in entries
            if not entry.get("isDir")
            and entry["name"].endswith(".json")
            and not validate_user_id(entry["name"][:-5])
        ]

    @classmethod
    def validate_registry_snapshot(cls, documents: dict, user_ids: list[str] | None) -> None:
        """Validate owners and registry documents before any restore writes."""
        if not isinstance(documents, dict):
            raise InvalidArgumentError("Invalid MCP registry snapshot: expected an owner mapping")
        for owner, document in documents.items():
            if owner != "agent" and (
                not isinstance(owner, str)
                or not owner.startswith("user/")
                or validate_user_id(owner[5:])
                or (user_ids is not None and owner[5:] not in user_ids)
            ):
                raise InvalidArgumentError(f"Unknown MCP registry owner: {owner}")
            cls._validate_registry_document(owner, document)

    @classmethod
    def _validate_registry_document(cls, owner: str, document: dict) -> None:
        """Check the stored fields used by MCP calls and catalog sync before replay."""
        try:
            if (
                not isinstance(document, dict)
                or document.get("version") != _REGISTRY_VERSION
                or not isinstance(document.get("servers"), dict)
            ):
                raise ValueError("expected a versioned registry with a servers object")
            for name, server in document["servers"].items():
                if not isinstance(server, dict) or server.get("name") != name:
                    raise ValueError(f"{name}.name must match the registry key")
                if not isinstance(server.get("url"), str):
                    raise ValueError(f"{name}.url must be a string")
                headers = server.get("headers", {})
                if not isinstance(headers, dict):
                    raise ValueError(f"{name}.headers must be an object")
                try:
                    cls._validate_server_name(name)
                    cls._validate_url(server["url"])
                    cls._validate_headers(headers)
                except (ValueError, InvalidArgumentError) as exc:
                    raise ValueError(f"{name}: {exc}") from exc
                params = server.get("query_params", {})
                if not isinstance(params, dict) or not all(
                    isinstance(v, str) for v in params.values()
                ):
                    raise ValueError(f"{name}.query_params must map names to strings")
        except ValueError as exc:
            raise InvalidArgumentError(f"Invalid MCP registry {owner}: {exc}") from exc

    async def restore_registries(
        self, account_id: str, documents: dict, user_ids: list[str] | None = None
    ) -> None:
        """Replace all registries, or only shared and explicitly scoped user registries."""
        self.validate_registry_snapshot(documents, user_ids)
        async with self._lock(account_id):
            for owner in await self._list_registry_owners(account_id):
                if (user_ids is None or owner in user_ids) and f"user/{owner}" not in documents:
                    await self._agfs().rm(self._registry_path(account_id, owner))
            if "agent" not in documents:
                path = self._registry_path(account_id)
                try:
                    await self._agfs().stat(path)
                except (AGFSNotFoundError, FileNotFoundError):
                    pass
                else:
                    await self._agfs().rm(path)
            for name, document in documents.items():
                owner = None if name == "agent" else name[5:]
                path = self._registry_path(account_id, owner)
                try:
                    await self._write_document(path, document)
                except Exception as exc:
                    raise RuntimeError(f"Failed restoring MCP registry {path}: {exc}") from exc

    @staticmethod
    def _empty_document() -> dict[str, Any]:
        return {"version": _REGISTRY_VERSION, "servers": {}}

    async def _read_document(self, path: str) -> dict[str, Any]:
        try:
            raw = _decode_read_result(await self._agfs().read(path))
        except (AGFSNotFoundError, FileNotFoundError):
            return self._empty_document()
        try:
            document = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise RuntimeError(f"Invalid MCP registry document: {path}") from exc
        if not isinstance(document, dict) or not isinstance(document.get("servers"), dict):
            raise RuntimeError(f"Invalid MCP registry document: {path}")
        return document

    async def _write_document(self, path: str, document: dict[str, Any]) -> None:
        await self._agfs().ensure_parent_dirs(path)
        payload = json.dumps(
            document,
            ensure_ascii=False,
            indent=2,
            sort_keys=True,
        ).encode("utf-8")
        await self._agfs().write(path, payload)

    @staticmethod
    def _user_tools_root(ctx: RequestContext) -> str:
        return f"{canonical_user_root(ctx)}/tools"

    @classmethod
    def _tools_roots(cls, ctx: RequestContext) -> tuple[str, str]:
        return cls._user_tools_root(ctx), _AGENT_TOOLS_ROOT

    @classmethod
    def _resolve_tools_root(cls, ctx: RequestContext, target_uri: str | None) -> str:
        if target_uri is None:
            return cls._user_tools_root(ctx)
        normalized = validate_request_viking_uri(
            resolve_path_variables(target_uri),
            ctx,
            field_name="target_uri",
        ).rstrip("/")
        allowed = cls._tools_roots(ctx)
        if normalized not in allowed:
            raise InvalidArgumentError(
                f"Unsupported MCP tools root URI: {target_uri}",
                details={
                    "field": "target_uri",
                    "allowed": list(allowed),
                },
            )
        return normalized

    @staticmethod
    def _server_allowed(ctx: RequestContext, tools_root: str, server_name: str) -> bool:
        return ctx.view is None or ctx.view.covers(f"{tools_root}/{server_name}")

    @staticmethod
    def _visible_tool_directories(ctx: RequestContext, tools_root: str) -> list[str]:
        return [
            uri
            for uri in ctx.visible_entries(tools_root)
            if uri == tools_root or _SERVER_NAME_RE.fullmatch(uri.rpartition("/")[2])
        ]

    @classmethod
    def _discovery_roots(cls, ctx: RequestContext, target_uri: str | None) -> tuple[str, ...]:
        if target_uri is not None:
            root = cls._resolve_tools_root(ctx, target_uri)
            if not cls._visible_tool_directories(ctx, root):
                ctx.native_for(root, write=False)
            return (root,)
        return tuple(
            root for root in cls._tools_roots(ctx) if cls._visible_tool_directories(ctx, root)
        )

    @classmethod
    def _registry_path_for_root(cls, ctx: RequestContext, tools_root: str) -> str:
        if tools_root == _AGENT_TOOLS_ROOT:
            return cls._registry_path(ctx.account_id)
        return cls._registry_path(ctx.account_id, ctx.user.user_id)

    @classmethod
    def _parse_tool_uri(
        cls,
        uri: str,
        ctx: RequestContext,
    ) -> tuple[str, str, str, str]:
        normalized = validate_request_viking_uri(
            resolve_path_variables(uri),
            ctx,
            field_name="tool URI",
        ).rstrip("/")
        match = _TOOL_URI_RE.fullmatch(normalized)
        if match is None:
            raise InvalidArgumentError(
                "Tool URI must match viking://agent/tools/<server>/<tool>.json "
                "or viking://~/tools/<server>/<tool>.json"
            )
        suffix = f"/{match.group('server')}/{match.group('tool')}.json"
        tools_root = normalized[: -len(suffix)]
        if tools_root not in cls._tools_roots(ctx):
            raise InvalidArgumentError(
                "Tool URI must belong to the current user's tools space or the shared agent space"
            )
        return normalized, tools_root, match.group("server"), match.group("tool")

    async def _load(
        self,
        ctx: RequestContext,
        tools_root: str = _AGENT_TOOLS_ROOT,
    ) -> dict[str, Any]:
        registry = await self._read_document(self._registry_path_for_root(ctx, tools_root))
        for server in registry["servers"].values():
            if isinstance(server, dict):
                server.pop("tools", None)
        return registry

    async def _resolve_server_registry(
        self,
        name: str,
        ctx: RequestContext,
        target_uri: str | None,
    ) -> tuple[str, dict[str, Any]]:
        """Resolve a visible server by name, preferring the user's registry."""
        name = self._validate_server_name(name)
        roots = (
            (self._resolve_tools_root(ctx, target_uri),)
            if target_uri is not None
            else self._tools_roots(ctx)
        )
        hidden = [root for root in roots if not self._server_allowed(ctx, root, name)]
        for tools_root in roots:
            if tools_root in hidden:
                continue
            registry = await self._load(ctx, tools_root)
            if name in registry["servers"]:
                return tools_root, registry
        if hidden:
            ctx.native_for(f"{hidden[0]}/{name}", write=False)
        raise NotFoundError(name, "MCP server")

    @staticmethod
    def _validate_server_name(name: str) -> str:
        if not _SERVER_NAME_RE.fullmatch(name):
            raise InvalidArgumentError(
                "MCP server name must contain only letters, numbers, '_' or '-' (max 64)"
            )
        return name

    @staticmethod
    def _validate_url(url: str) -> str:
        parsed = urlsplit(url)
        if parsed.username or parsed.password or parsed.fragment:
            raise InvalidArgumentError("MCP URL must not contain credentials or a fragment")
        if parsed.scheme in {"http", "https"} and parsed.hostname:
            return url
        raise InvalidArgumentError("MCP URL must use HTTP or HTTPS and include a host")

    @staticmethod
    def _validate_headers(headers: dict[str, str]) -> dict[str, str]:
        for name, value in headers.items():
            if (
                not isinstance(name, str)
                or _HEADER_NAME_RE.fullmatch(name) is None
                or not isinstance(value, str)
                or not value.strip()
                or any(ord(char) < 32 or ord(char) > 126 for char in value)
            ):
                raise InvalidArgumentError("Invalid MCP HTTP header")
        return dict(headers)

    @classmethod
    def _prepare_credentials(
        cls,
        name: str,
        headers: dict[str, str],
        ctx: RequestContext,
        tools_root: str,
    ) -> tuple[dict[str, str], dict[str, str], str]:
        """Replace secret headers with caller-relative references without writing Privacy."""
        shared_root = tools_root == _AGENT_TOOLS_ROOT
        headers = cls._validate_headers(headers)
        target = f"mcp.{'agent' if shared_root else 'user'}.{name}"
        if len({header.lower() for header in headers}) != len(headers):
            raise InvalidArgumentError("Duplicate MCP HTTP header")
        prepared: dict[str, str] = {}
        values: dict[str, str] = {}
        find_matches = prepare_privacy_extractor()
        for header, value in headers.items():
            sensitive = "ov_privacy:" not in value and bool(
                _CREDENTIAL_HEADER_RE.fullmatch(header) or find_matches(value)
            )
            prepared[header] = cls._prepare_credential_value(
                value, header, target, ctx, sensitive=sensitive
            )
            if sensitive:
                values[header] = value
        validate_privacy_values(values, category="credential")
        return prepared, values, target

    @classmethod
    def _prepare_credential_value(
        cls,
        value: str,
        field: str,
        target: str,
        ctx: RequestContext,
        *,
        sensitive: bool,
    ) -> str:
        if "ov_privacy:" in value:
            placeholders = list(_PRIVACY_PLACEHOLDER_RE.finditer(value))
            if len(placeholders) != value.count("ov_privacy:"):
                raise InvalidArgumentError("Invalid MCP Privacy credential reference")
            return _PRIVACY_PLACEHOLDER_RE.sub(
                lambda match: cls._relative_header_reference(
                    cls._parse_header_reference(match.group(), ctx)
                ),
                value,
            )
        if sensitive:
            return cls._relative_header_reference(
                PrivacyFieldReference(ctx.user.user_id, "credential", target, field)
            )
        return value

    @classmethod
    def _prepare_query_params(
        cls, url: str, target: str, ctx: RequestContext
    ) -> tuple[str, dict[str, str], dict[str, str]]:
        """Keep query parameters separate from the URL and extract their credentials."""
        parsed = urlsplit(url)
        params = dict(parse_qsl(parsed.query, keep_blank_values=True))
        prepared: dict[str, str] = {}
        values: dict[str, str] = {}
        find_matches = prepare_privacy_extractor()
        for name, value in params.items():
            sensitive = (
                bool(value)
                and "ov_privacy:" not in value
                and bool(
                    name.lower() == "key"
                    or _CREDENTIAL_HEADER_RE.fullmatch(name)
                    or find_matches(value)
                )
            )
            prepared[name] = cls._prepare_credential_value(
                value, name, target, ctx, sensitive=sensitive
            )
            if sensitive:
                values[name] = value
        validate_privacy_values(values, category="credential")
        return parsed._replace(query="").geturl(), prepared, values

    @staticmethod
    def _relative_header_reference(reference: PrivacyFieldReference) -> str:
        return (
            f"{{{{ov_privacy:viking://~/privacy/{quote(reference.category, safe='')}/"
            f"{quote(reference.target_key, safe='')}#/values/{quote(reference.field, safe='')}}}}}"
        )

    @staticmethod
    def _parse_header_reference(value: str, ctx: RequestContext) -> PrivacyFieldReference:
        selector = value[2:-2].strip().removeprefix("ov_privacy:")
        reference = parse_privacy_field_selector(
            selector if selector.startswith("viking://") else value,
            current_user_id=ctx.user.user_id,
        )
        if reference is None:
            raise InvalidArgumentError("MCP header requires a field-level Privacy reference")
        require_privacy_owner(reference.owner_user_id, ctx)
        validate_privacy_identifier(reference.category, "category")
        validate_privacy_identifier(reference.target_key, "target_key")
        validate_privacy_field_name(reference.field)
        return reference

    async def _apply_credentials(
        self, target: str, headers: dict[str, str], ctx: RequestContext
    ) -> None:
        """Preserve current fields and reject stale credential values, as Skill ingestion does."""
        if not headers:
            return
        privacy = self._service.privacy_configs
        if privacy is None:
            raise InvalidArgumentError("MCP credentials require an initialized Privacy service")
        async with privacy._config_lock(ctx, "credential", target) as lease:
            current = await privacy.get_current(ctx, "credential", target)
            existing_fields = set(current.values) if current is not None else set()
            changed = {
                field: value
                for field, value in headers.items()
                if current is not None
                and field in current.values
                and current.values[field] != value
            }
            if changed:
                for number in await privacy.list_versions(ctx, "credential", target):
                    previous = await privacy.get_version(ctx, "credential", target, number)
                    if previous is None:
                        continue
                    for field, value in changed.items():
                        if previous.values.get(field) == value:
                            raise ConflictError(
                                "MCP registration contains a previous value of a rotated field; "
                                "use its current value or an explicit Privacy reference.",
                                resource=f"credential/{target}/{field}",
                            )
            await privacy.upsert(
                ctx=ctx,
                category="credential",
                target_key=target,
                values=headers,
                updated_by=ctx.user.user_id,
                change_reason="auto-extracted from add_mcp",
                owner_lease_ref=lease,
                preserve_fields=existing_fields,
            )

    @staticmethod
    def _public_server(
        server: dict[str, Any],
        tool_count: int,
        tools_root: str,
    ) -> dict[str, Any]:
        return {
            key: value for key, value in server.items() if key not in {"header_names", "tools"}
        } | {
            "url": urlsplit(server["url"])._replace(query="").geturl(),
            "root_uri": tools_root,
            "header_names": sorted(server.get("headers", {})),
            "tool_count": tool_count,
        }

    async def _connection_headers(
        self, server: dict[str, Any], ctx: RequestContext
    ) -> dict[str, str]:
        """Resolve current Privacy values only after checking the caller's resource access."""
        headers = self._validate_headers(server.get("headers", {}))
        for header, template in headers.items():
            headers[header] = await self._resolve_credential_value(template, ctx)
        return self._validate_headers(headers)

    async def _resolve_credential_value(self, template: str, ctx: RequestContext) -> str:
        chunks: list[str] = []
        cursor = 0
        placeholders = list(_PRIVACY_PLACEHOLDER_RE.finditer(template))
        if len(placeholders) != template.count("ov_privacy:"):
            raise InvalidArgumentError("Invalid MCP Privacy credential reference")
        for placeholder in placeholders:
            reference = self._parse_header_reference(placeholder.group(), ctx)
            resolved = await resolve_privacy_field(
                self._service.privacy_configs, ctx, reference.render()
            )
            value = resolved["value"]
            if not isinstance(value, str) or not value.strip():
                raise InvalidArgumentError(
                    "MCP Privacy credential value must be a non-empty string"
                )
            chunks.extend((template[cursor : placeholder.start()], value))
            cursor = placeholder.end()
        chunks.append(template[cursor:])
        return "".join(chunks)

    async def _connection_server(
        self, server: dict[str, Any], ctx: RequestContext
    ) -> dict[str, Any]:
        """Resolve query credentials into a temporary connection configuration."""
        params = {
            name: await self._resolve_credential_value(value, ctx)
            for name, value in server.get("query_params", {}).items()
        }
        return {**server, "query_params": params}

    async def _ensure_server_read(self, name: str, ctx: RequestContext, tools_root: str) -> None:
        uri = f"{tools_root}/{name}"
        if not (await self._service.fs.can_read_many([uri], ctx)).get(uri, False):
            raise PermissionDeniedError("MCP server access denied", resource=uri)

    async def _ensure_server_write(
        self, server: dict[str, Any], ctx: RequestContext, tools_root: str
    ) -> None:
        await self._service.fs.ensure_write_access(f"{tools_root}/{server['name']}", ctx)

    @staticmethod
    def _input_revision(tool: dict[str, Any]) -> str:
        revision_input = {
            "name": tool.get("name"),
            "inputSchema": tool.get("inputSchema", {}),
        }
        payload = json.dumps(
            revision_input,
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
        )
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()

    @staticmethod
    def _tool_revision(tool: dict[str, Any]) -> str:
        payload = json.dumps(
            tool,
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
        )
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()

    @staticmethod
    def _tool_document(server: dict[str, Any], tool: Tool, tools_root: str) -> dict[str, Any]:
        raw_tool = tool.model_dump(mode="json", by_alias=True, exclude_none=True)
        return {
            "kind": "mcp_tool",
            "server": server["name"],
            "instruction": (
                "To call this tool, use OpenViking's invoke_mcp_tool with "
                f'tool_uri="{tools_root}/{server["name"]}/{tool.name}.json" '
                "and arguments that conform to tool.inputSchema."
            ),
            "revision": MCPService._tool_revision(raw_tool),
            "input_revision": MCPService._input_revision(raw_tool),
            "tool": raw_tool,
        }

    @asynccontextmanager
    async def _session(
        self,
        server: dict[str, Any],
        headers: dict[str, str],
        timeout_seconds: float = _DEFAULT_TIMEOUT_SECONDS,
    ) -> AsyncIterator[Client]:
        timeout = httpx2.Timeout(timeout_seconds, read=timeout_seconds)
        url = server["url"]
        if server.get("query_params"):
            url = urlsplit(url)._replace(query=urlencode(server["query_params"])).geturl()
        try:
            async with httpx2.AsyncClient(headers=headers, timeout=timeout) as http_client:
                async with Client(
                    streamable_http_client(
                        url, http_client=http_client, max_sse_event_size=10 * 1024 * 1024
                    ),
                    read_timeout_seconds=timeout_seconds,
                ) as client:
                    yield client
        except OpenVikingError:
            raise
        except Exception as exc:
            raise UnavailableError(
                "MCP server",
                f"{server.get('name', 'MCP server')} session failed: {_mcp_error_reason(exc)}",
            ) from exc

    async def _discover(
        self,
        server: dict[str, Any],
        headers: dict[str, str],
    ) -> tuple[str, Implementation | None, list[Tool]]:
        async with self._session(server, headers) as client:
            tools: list[Tool] = []
            cursor: str | None = None
            seen: set[str] = set()
            for _ in range(100):
                result = await client.list_tools(cursor=cursor)
                tools.extend(result.tools)
                cursor = result.next_cursor
                if not cursor:
                    return client.protocol_version, client.server_info, tools
                if cursor in seen:
                    raise InvalidArgumentError(
                        "MCP server returned a repeated tool pagination cursor"
                    )
                seen.add(cursor)
            raise InvalidArgumentError("MCP tool catalog exceeded 100 pages")

    async def _ensure_directory(self, uri: str, ctx: RequestContext) -> None:
        if await self._service.viking_fs.exists(uri, ctx=ctx):
            return
        try:
            await self._service.fs.mkdir(uri, ctx=ctx)
        except AlreadyExistsError:
            return
        except Exception as exc:
            if "already exists" not in str(exc).lower():
                raise

    async def _publish_catalog(
        self,
        server_name: str,
        tools: list[dict[str, Any]],
        removed_names: set[str],
        ctx: RequestContext,
        *,
        tools_root: str = _AGENT_TOOLS_ROOT,
        wait: bool = True,
    ) -> dict[str, Any] | None:
        server_root = f"{tools_root}/{server_name}"
        await self._ensure_directory(tools_root, ctx)
        await self._ensure_directory(server_root, ctx)

        operations = [
            {
                "uri": f"{server_root}/{item['tool']['name']}.json",
                "content": json.dumps(item, ensure_ascii=False, indent=2, sort_keys=True),
                "mode": "upsert",
            }
            for item in tools
        ]
        result = None
        if operations:
            result = await self._service.fs.batch_write(
                root_uri=server_root,
                operations=operations,
                ctx=ctx,
                wait=wait,
            )

        if removed_names:
            await asyncio.gather(
                *(
                    self._service.fs.rm(
                        f"{server_root}/{name}.json",
                        ctx=ctx,
                        recursive=False,
                        wait=wait,
                    )
                    for name in sorted(removed_names)
                )
            )
        return result

    async def _catalog_uris(
        self,
        server_name: str,
        ctx: RequestContext,
        tools_root: str = _AGENT_TOOLS_ROOT,
    ) -> list[str]:
        root = f"{tools_root}/{server_name}"
        uris: list[str] = []
        offset = 0
        while True:
            try:
                page = await self._service.fs.ls(
                    root,
                    ctx=ctx,
                    output="original",
                    node_limit=1000,
                    offset=offset,
                )
            except (AGFSNotFoundError, NotFoundError):
                return []
            entries = page.entries
            uris.extend(
                entry["uri"]
                for entry in entries
                if not entry.get("isDir", False)
                and isinstance(entry.get("uri"), str)
                and entry["uri"].endswith(".json")
            )
            if not page.has_more:
                return uris
            if not entries:
                raise RuntimeError(f"Unable to paginate MCP tool catalog: {root}")
            offset += len(entries)

    async def _catalog_names(
        self,
        server_name: str,
        ctx: RequestContext,
        tools_root: str = _AGENT_TOOLS_ROOT,
    ) -> set[str]:
        prefix = f"{tools_root}/{server_name}/"
        return {
            uri[len(prefix) : -len(".json")]
            for uri in await self._catalog_uris(server_name, ctx, tools_root)
            if uri.startswith(prefix)
        }

    async def _catalog(
        self,
        server_name: str,
        ctx: RequestContext,
        tools_root: str = _AGENT_TOOLS_ROOT,
    ) -> list[dict[str, Any]]:
        uris = await self._catalog_uris(server_name, ctx, tools_root)
        contents = await asyncio.gather(*(self._service.fs.read(uri, ctx=ctx) for uri in uris))
        documents: list[dict[str, Any]] = []
        for uri, content in zip(uris, contents, strict=True):
            try:
                document = json.loads(content)
                tool = document["tool"]
                tool_name = tool["name"]
            except (KeyError, TypeError, json.JSONDecodeError) as exc:
                raise RuntimeError(f"Invalid MCP tool document: {uri}") from exc
            expected_uri = f"{tools_root}/{server_name}/{tool_name}.json"
            if (
                not isinstance(document, dict)
                or not isinstance(tool, dict)
                or not isinstance(tool_name, str)
                or document.get("server") != server_name
                or uri != expected_uri
            ):
                raise RuntimeError(f"Invalid MCP tool document: {uri}")
            documents.append({"uri": uri, **document})
        return documents

    async def _tool(self, uri: str, ctx: RequestContext) -> dict[str, Any]:
        uri, tools_root, server_name, tool_name = self._parse_tool_uri(uri, ctx)
        await self._registered(server_name, ctx, target_uri=tools_root)
        ctx = ctx.native_for(uri, write=False)
        return await self._read_tool_document(uri, server_name, tool_name, ctx)

    async def _read_tool_document(
        self,
        uri: str,
        server_name: str,
        tool_name: str,
        ctx: RequestContext,
    ) -> dict[str, Any]:
        """Read and validate a tool definition after checking its server registration."""
        try:
            content = await self._service.fs.read(uri, ctx=ctx)
            document = json.loads(content)
            tool = document["tool"]
        except (AGFSNotFoundError, NotFoundError, FileNotFoundError) as exc:
            raise NotFoundError(uri, "MCP tool") from exc
        except (KeyError, TypeError, json.JSONDecodeError) as exc:
            raise RuntimeError(f"Invalid MCP tool document: {uri}") from exc
        if (
            not isinstance(document, dict)
            or document.get("server") != server_name
            or not isinstance(document.get("revision"), str)
            or not isinstance(document.get("input_revision"), str)
            or not isinstance(tool, dict)
            or tool.get("name") != tool_name
        ):
            raise RuntimeError(f"Invalid MCP tool document: {uri}")
        return document

    @staticmethod
    def _validate_tool_arguments(tool_document: dict[str, Any], arguments: dict[str, Any]) -> None:
        schema = tool_document["tool"].get("inputSchema", {"type": "object"})
        try:
            validate(instance=arguments, schema=schema)
        except SchemaError as exc:
            raise RuntimeError("Invalid inputSchema in MCP tool document") from exc
        except ValidationError as exc:
            location = ".".join(str(part) for part in exc.absolute_path)
            prefix = (
                f"Invalid MCP tool arguments at '{location}'"
                if location
                else ("Invalid MCP tool arguments")
            )
            raise InvalidArgumentError(f"{prefix}: {exc.message}") from exc

    @staticmethod
    def _tool_is_read_only(tool_document: dict[str, Any]) -> bool:
        annotations = tool_document["tool"].get("annotations")
        if annotations is None:
            return True
        return (
            isinstance(annotations, dict)
            and annotations.get("readOnlyHint") is not False
            and annotations.get("destructiveHint") is not True
        )

    async def _readable_mount_rows(
        self,
        rows: list[LiveContextMountRecord],
        ctx: RequestContext,
    ) -> list[LiveContextMountRecord]:
        if ctx.view:
            rows = [r for r in rows if ctx.view.covers(r.node_uri, r.tool_uri)]
            ctx = without_view(ctx)
        if not rows:
            return []
        access = await self._service.fs.can_read_many(
            [row.node_uri for row in rows],
            ctx,
        )
        return [row for row in rows if access.get(row.node_uri, False)]

    async def _affected_mounts(
        self,
        server_name: str,
        current_tools: dict[str, dict[str, Any]],
        ctx: RequestContext,
        tools_root: str = _AGENT_TOOLS_ROOT,
    ) -> list[dict[str, Any]]:
        rows = await self._mount_store.list(
            ctx, tools_roots=(f"{tools_root}/{server_name}",), mcp_name=server_name
        )

        rows = await self._readable_mount_rows(rows, ctx)
        affected: list[dict[str, Any]] = []
        for row in rows:
            current = current_tools.get(row.tool_name)
            item = {
                "node_uri": row.node_uri,
                "tool_uri": row.tool_uri,
                "tool": row.tool_name,
                "mounted_input_revision": row.input_revision,
                "current_input_revision": (
                    current["input_revision"] if current is not None else None
                ),
            }
            state = self._mount_status(row, current)
            if state["status"] != "VALID":
                affected.append({**item, **state})
        return affected

    def _mount_status(
        self, row: LiveContextMountRecord, current: dict[str, Any] | None
    ) -> dict[str, str]:
        """Classify a mount using the local tool definition, without contacting its server."""
        if current is None:
            return {"status": "REMOVED", "reason": "Tool is no longer provided by the MCP server"}
        if row.input_revision == current["input_revision"]:
            return {
                "status": "VALID",
                "reason": "Tool input revision matches the mounted definition",
            }
        try:
            arguments = json.loads(row.args_json)
            if not isinstance(arguments, dict):
                raise ValueError("mounted arguments are not a JSON object")
            self._validate_tool_arguments(current, arguments)
        except (InvalidArgumentError, RuntimeError, ValueError) as exc:
            return {"status": "INVALID", "reason": f"Tool input revision changed; {exc}"}
        return {
            "status": "REVIEW",
            "reason": (
                "Tool input revision changed; mounted arguments remain valid "
                "under the current input schema"
            ),
        }

    @staticmethod
    def _validate_node_uri(uri: str, ctx: RequestContext) -> str:
        normalized = validate_request_viking_uri(
            uri,
            ctx,
            field_name="live context node URI",
        )
        try:
            normalized = normalize_storage_target_uri(normalized)
        except ValueError as exc:
            raise InvalidArgumentError(f"Invalid live context node URI {uri!r}: {exc}") from exc
        ctx.native_for(normalized)
        if not normalized.endswith(".md"):
            raise InvalidArgumentError("Live context node URI must end with .md")
        return normalized

    @staticmethod
    def _render_live_context_node(
        tool_uri: str,
        tool_document: dict[str, Any],
        title: str,
        description: str | None,
        timeout_seconds: int,
        arguments: dict[str, Any],
    ) -> str:
        metadata: dict[str, Any] = {
            "type": "OpenViking Live Context",
            "title": title,
        }
        if description is not None:
            metadata["description"] = description
        metadata.update(
            {
                "x-openviking": {
                    "schema_version": "v1",
                    "type": "mcp",
                    "definition": tool_uri,
                    "input_revision": tool_document["input_revision"],
                    "args": arguments,
                    "timeout_seconds": timeout_seconds,
                    "retry": {
                        "max_attempts": 3,
                        "backoff_seconds": 1,
                        "backoff_multiplier": 2,
                        "max_backoff_seconds": 5,
                    },
                },
            }
        )
        frontmatter = yaml.safe_dump(
            metadata,
            allow_unicode=True,
            sort_keys=False,
            default_flow_style=False,
        ).rstrip()
        return f"---\n{frontmatter}\n---\n"

    async def add(
        self,
        name: str,
        url: str,
        headers: dict[str, str],
        ctx: RequestContext,
        *,
        target_uri: str | None = None,
        wait: bool = False,
    ) -> dict[str, Any]:
        tools_root = self._resolve_tools_root(ctx, target_uri)
        ctx = ctx.native_for(tools_root)
        name = self._validate_server_name(name)
        url = self._validate_url(url)
        prepared_headers, values, privacy_target = self._prepare_credentials(
            name,
            headers,
            ctx,
            tools_root,
        )
        query_target = f"{privacy_target}.query"
        raw_query_params = dict(parse_qsl(urlsplit(url).query, keep_blank_values=True))
        url, query_params, query_values = self._prepare_query_params(url, query_target, ctx)
        await self._service.fs.ensure_write_access(f"{tools_root}/{name}", ctx)
        registry = await self._load(ctx, tools_root)
        if name in registry["servers"]:
            raise AlreadyExistsError(name, "MCP server")
        candidate = {
            "name": name,
            "url": url,
            "created_by": ctx.user.user_id,
            "headers": {**prepared_headers, **values},
            "query_params": raw_query_params,
        }
        resolved = await self._connection_headers(candidate, ctx)
        connection = await self._connection_server(candidate, ctx)
        protocol_version, _, discovered = await self._discover(connection, resolved)
        tools = [self._tool_document(candidate, tool, tools_root) for tool in discovered]
        invalid_names = [
            tool["tool"]["name"]
            for tool in tools
            if not self._valid_tool_name(tool["tool"]["name"])
        ]
        if invalid_names:
            raise InvalidArgumentError(
                f"MCP tool names are not valid OpenViking filenames: {', '.join(invalid_names)}"
            )

        async with self._lock(ctx.account_id):
            registry = await self._load(ctx, tools_root)
            if name in registry["servers"]:
                raise AlreadyExistsError(name, "MCP server")
            timestamp = _now()
            server = {
                "name": name,
                "url": url,
                "headers": prepared_headers,
                "query_params": query_params,
                "created_by": ctx.user.user_id,
                "created_at": timestamp,
                "updated_at": timestamp,
            }
            await self._apply_credentials(privacy_target, values, ctx)
            await self._apply_credentials(query_target, query_values, ctx)
            processing = await self._publish_catalog(
                name,
                tools,
                set(),
                ctx,
                tools_root=tools_root,
                wait=wait,
            )
            registry["servers"][name] = server
            await self._write_document(
                self._registry_path_for_root(ctx, tools_root),
                registry,
            )

        result = {
            **self._public_server(server, len(tools), tools_root),
            "protocol_version": protocol_version,
        }
        if processing is not None:
            result["processing"] = processing
        return result

    async def remove(
        self,
        name: str,
        ctx: RequestContext,
        *,
        target_uri: str | None = None,
        unmount: bool = False,
    ) -> dict[str, Any]:
        async with self._lock(ctx.account_id):
            tools_root, registry = await self._resolve_server_registry(name, ctx, target_uri)
            view_ctx, ctx = ctx, ctx.native_for(tools_root)
            await self._service.fs.ensure_remove_access(f"{tools_root}/{name}", ctx)
            async with self._mount_store.lock(ctx):
                rows = await self._mount_store.list(
                    ctx, tools_roots=(f"{tools_root}/{name}",), mcp_name=name
                )
            if rows and not unmount:
                raise ConflictError(
                    f"MCP server {name!r} has {len(rows)} live context mounts; "
                    "use --unmount (API: unmount=true) to remove them first",
                    details={"name": name, "root_uri": tools_root, "mount_count": len(rows)},
                )
            unmounted = await self._unmount_server_nodes(name, rows, view_ctx) if rows else 0
            await self._service.fs.rm(
                f"{tools_root}/{name}",
                ctx=ctx,
                recursive=True,
                wait=True,
            )
            registry["servers"].pop(name)
            await self._write_document(
                self._registry_path_for_root(ctx, tools_root),
                registry,
            )
        result = {"name": name, "root_uri": tools_root, "removed": True}
        if unmount:
            result["unmounted"] = unmounted
        return result

    async def _unmount_server_nodes(
        self, name: str, rows: list[LiveContextMountRecord], ctx: RequestContext
    ) -> int:
        """Check all deletion permissions before reusing the batch unmount flow."""
        for row in rows:
            try:
                await self._service.fs.ensure_remove_access(row.node_uri, ctx)
            except PermissionDeniedError:
                if await self._readable_mount_rows([row], ctx):
                    raise
                raise PermissionDeniedError(
                    f"Cannot remove MCP server {name!r}: a live context node "
                    "cannot be deleted by the caller"
                ) from None
        try:
            result = await self.batch_unmount([row.node_uri for row in rows], ctx, wait=True)
        except OpenVikingError as exc:
            exc.details.update({"name": name, "removed": False})
            raise
        if result["failed"]:
            raise OpenVikingError(
                f"Cannot remove MCP server {name!r}: failed to unmount "
                f"{len(result['failed'])} live context nodes",
                code="PROCESSING_ERROR",
                details={
                    "name": name,
                    "removed": False,
                    "unmounted": result["total"],
                    "succeeded": result["succeeded"],
                    "failed": result["failed"],
                    "not_attempted": result["not_attempted"],
                },
            )
        return result["total"]

    async def list(
        self,
        ctx: RequestContext,
        *,
        target_uri: str | None = None,
    ) -> dict[str, Any]:
        roots = self._discovery_roots(ctx, target_uri)
        registries = await asyncio.gather(*(self._load(ctx, root) for root in roots))
        entries = [
            (root, name, server)
            for root, registry in zip(roots, registries, strict=True)
            for name, server in sorted(registry["servers"].items())
            if self._server_allowed(ctx, root, name)
        ]
        ctx = without_view(ctx)
        counts = await asyncio.gather(
            *(self._catalog_names(name, ctx, root) for root, name, _ in entries)
        )
        servers = [
            self._public_server(server, len(tool_names), root)
            for (root, _, server), tool_names in zip(entries, counts, strict=True)
        ]
        result: dict[str, Any] = {"servers": servers, "total": len(servers)}
        if target_uri is not None:
            result["root_uri"] = roots[0]
        else:
            result["root_uris"] = list(roots)
        return result

    async def show(
        self,
        name: str,
        ctx: RequestContext,
        *,
        target_uri: str | None = None,
    ) -> dict[str, Any]:
        tools_root, registry = await self._resolve_server_registry(name, ctx, target_uri)
        ctx = without_view(ctx)
        server = registry["servers"][name]
        tools = await self._catalog(name, ctx, tools_root)
        return {
            **self._public_server(server, len(tools), tools_root),
            "tools": tools,
        }

    async def find(
        self,
        query: str,
        limit: int,
        ctx: RequestContext,
        *,
        include_definition: bool = False,
        target_uri: str | None = None,
    ) -> dict[str, Any]:
        query = query.strip()
        if not query:
            raise InvalidArgumentError("Tool search query must not be empty")

        roots = self._discovery_roots(ctx, target_uri)
        if not roots:
            return {"tools": [], "total": 0, "root_uris": []}
        targets = [uri for root in roots for uri in self._visible_tool_directories(ctx, root)]
        view_ctx, ctx = ctx, without_view(ctx)
        search_target: str | list[str] = targets if len(targets) > 1 else targets[0]
        search_result, *registries = await asyncio.gather(
            self._service.search.find(
                query=query,
                ctx=ctx,
                target_uri=search_target,
                limit=limit,
                level=[2],
            ),
            *(self._load(ctx, root) for root in roots),
        )
        registered_servers = {
            root: set(registry["servers"]) for root, registry in zip(roots, registries, strict=True)
        }
        result_dict = (
            search_result.to_dict()
            if hasattr(search_result, "to_dict")
            else dict(search_result or {})
        )
        candidates: list[tuple[str, str, str, float]] = []
        seen: set[str] = set()
        for hit in result_dict.get("resources", []):
            uri = hit.get("uri")
            match = _TOOL_URI_RE.fullmatch(uri) if isinstance(uri, str) else None
            if match is None or uri in seen:
                continue
            root = next((r for r in roots if uri.startswith(f"{r}/")), None)
            server_name = match.group("server")
            if root is None or server_name not in registered_servers[root]:
                continue
            if not self._server_allowed(view_ctx, root, server_name):
                continue
            seen.add(uri)
            candidates.append((uri, server_name, match.group("tool"), hit.get("score", 0.0)))

        async def _load_candidate(
            uri: str, server_name: str, tool_name: str
        ) -> dict[str, Any] | None:
            try:
                return await self._read_tool_document(uri, server_name, tool_name, ctx)
            except NotFoundError:
                return None

        documents = (
            await asyncio.gather(
                *(
                    _load_candidate(uri, server_name, tool_name)
                    for uri, server_name, tool_name, _ in candidates
                )
            )
            if candidates
            else []
        )
        results: list[dict[str, Any]] = []
        for (uri, server_name, _, score), document in zip(candidates, documents, strict=True):
            if document is None:
                continue
            tool = document["tool"]
            item: dict[str, Any] = {
                "uri": uri,
                "server": server_name,
                "name": tool["name"],
                "description": tool.get("description", ""),
                "revision": document["revision"],
                "input_revision": document["input_revision"],
                "score": score,
            }
            if include_definition:
                item["tool"] = tool
            results.append(item)
        results.sort(key=lambda item: item["score"], reverse=True)
        results = results[:limit]
        result = {"tools": results, "total": len(results)}
        if target_uri is not None:
            result["root_uri"] = roots[0]
        else:
            result["root_uris"] = list(roots)
        return result

    async def _registered(
        self,
        name: str,
        ctx: RequestContext,
        *,
        target_uri: str | None = None,
    ) -> tuple[dict[str, Any], dict[str, str]]:
        _, registry = await self._resolve_server_registry(name, ctx, target_uri)
        server = registry["servers"][name]
        return server, server.get("headers", {})

    async def validate(
        self,
        name: str,
        url: str,
        headers: dict[str, str],
    ) -> dict[str, Any]:
        name = self._validate_server_name(name)
        server = {"name": name, "url": self._validate_url(url)}
        protocol_version, server_info, tools = await self._discover(server, headers)
        return {
            "name": name,
            "valid": True,
            "protocol_version": protocol_version,
            "server_info": server_info.model_dump(mode="json", by_alias=True)
            if server_info
            else None,
            "tool_count": len(tools),
        }

    async def sync(
        self,
        name: str,
        ctx: RequestContext,
        *,
        target_uri: str | None = None,
        wait: bool = False,
    ) -> dict[str, Any]:
        tools_root, registry = await self._resolve_server_registry(name, ctx, target_uri)
        view_ctx, ctx = ctx, ctx.native_for(tools_root)
        server = registry["servers"][name]
        await self._ensure_server_write(server, ctx, tools_root)
        await self._ensure_server_read(name, ctx, tools_root)
        headers = await self._connection_headers(server, ctx)
        connection = await self._connection_server(server, ctx)
        protocol_version, _, discovered = await self._discover(connection, headers)
        tools = [self._tool_document(server, tool, tools_root) for tool in discovered]
        invalid_names = [
            tool["tool"]["name"]
            for tool in tools
            if not self._valid_tool_name(tool["tool"]["name"])
        ]
        if invalid_names:
            raise InvalidArgumentError(
                f"MCP tool names are not valid OpenViking filenames: {', '.join(invalid_names)}"
            )
        current_tools = {document["tool"]["name"]: document for document in tools}

        async with self._lock(ctx.account_id):
            registry = await self._load(ctx, tools_root)
            current = registry["servers"].get(name)
            if current is None:
                raise NotFoundError(name, "MCP server")
            if current != server:
                raise ConflictError(
                    f"MCP server '{name}' changed while syncing; retry sync",
                    resource=name,
                )
            await self._ensure_server_write(current, ctx, tools_root)
            existing_tools = {
                document["tool"]["name"]: document
                for document in await self._catalog(name, ctx, tools_root)
            }
            existing_names = set(existing_tools)
            current_names = set(current_tools)
            added = sorted(current_names - existing_names)
            removed = sorted(existing_names - current_names)
            changed = sorted(
                tool_name
                for tool_name in existing_names & current_names
                if existing_tools[tool_name]["input_revision"]
                != current_tools[tool_name]["input_revision"]
            )
            unchanged = sorted((existing_names & current_names) - set(changed))
            definitions_to_publish = sorted(
                tool_name
                for tool_name in current_names
                if tool_name not in existing_tools
                or {key: value for key, value in existing_tools[tool_name].items() if key != "uri"}
                != current_tools[tool_name]
            )
            await self._publish_catalog(
                name,
                [current_tools[tool_name] for tool_name in definitions_to_publish],
                set(removed),
                ctx,
                tools_root=tools_root,
                wait=wait,
            )
            current.pop("tools", None)
            current["updated_at"] = _now()
            await self._write_document(
                self._registry_path_for_root(ctx, tools_root),
                registry,
            )

        affected_mounts = await self._affected_mounts(
            name,
            current_tools,
            view_ctx,
            tools_root,
        )
        return {
            "name": name,
            "root_uri": tools_root,
            "synced": True,
            "protocol_version": protocol_version,
            "tool_count": len(tools),
            "changes": {
                "added": added,
                "changed": changed,
                "unchanged": unchanged,
                "removed": removed,
            },
            "affected_mounts": affected_mounts,
        }

    @staticmethod
    def _valid_tool_name(name: str) -> bool:
        return name not in {".", ".."} and _TOOL_NAME_RE.fullmatch(name) is not None

    async def status(
        self,
        name: str,
        ctx: RequestContext,
        *,
        target_uri: str | None = None,
    ) -> dict[str, Any]:
        tools_root, registry = await self._resolve_server_registry(name, ctx, target_uri)
        ctx = without_view(ctx)
        server = registry["servers"][name]
        await self._ensure_server_read(name, ctx, tools_root)
        headers = await self._connection_headers(server, ctx)
        try:
            connection = await self._connection_server(server, ctx)
            protocol_version, _, tools = await self._discover(connection, headers)
            return {
                "name": name,
                "root_uri": tools_root,
                "status": "running",
                "protocol_version": protocol_version,
                "tool_count": len(tools),
            }
        except (InvalidArgumentError, UnavailableError) as exc:
            tool_names = await self._catalog_names(name, ctx, tools_root)
            return {
                "name": name,
                "root_uri": tools_root,
                "status": "error",
                "error": str(exc),
                "tool_count": len(tool_names),
            }

    async def _write_mount(
        self,
        record: LiveContextMountRecord,
        previous: LiveContextMountRecord | None,
        content: str,
        ctx: RequestContext,
        *,
        wait: bool,
        tags: list[str] | None,
    ) -> None:
        """Save metadata first and restore it on file errors under the store lock."""
        tags = normalize_search_tags(tags, discard_invalid=True)
        try:
            await self._mount_store.upsert(record, ctx)
        except OpenVikingError as exc:
            if exc.details.get("reconciliation_required"):
                raise
            raise OpenVikingError(
                "Could not save live context mount record; file writing was not attempted",
                code=exc.code,
                details=exc.details,
            ) from exc
        try:
            await self._service.fs.write(
                record.node_uri,
                content,
                ctx=ctx,
                mode="replace",
                wait=wait,
                tags=[*tags, _LIVE_CONTEXT_TAG],
                tag_mode="replace" if tags else "append",
            )
        except (Exception, asyncio.CancelledError):
            try:
                if previous is None:
                    await self._mount_store.remove(record.node_uri, ctx, recursive=False)
                else:
                    await self._mount_store.upsert(previous, ctx)
            except Exception as exc:
                raise OpenVikingError(
                    "File writing failed and the live context mount record could not be rolled back",
                    code="PROCESSING_ERROR",
                    details={"node_uri": record.node_uri, "reconciliation_required": True},
                ) from exc
            raise

    async def mount(
        self,
        tool_uri: str,
        node_uri: str,
        title: str,
        description: str | None,
        timeout_seconds: int,
        arguments: dict[str, Any],
        ctx: RequestContext,
        *,
        tags: list[str] | None = None,
        wait: bool = False,
    ) -> dict[str, Any]:
        if not title.strip():
            raise InvalidArgumentError("Live context node title must not be empty")
        if timeout_seconds <= 0:
            raise InvalidArgumentError("Live context node timeout_seconds must be positive")
        node_uri = self._validate_node_uri(node_uri, ctx)
        async with self._lock(ctx.account_id):
            tool_document = await self._tool(tool_uri, ctx)
            self._validate_tool_arguments(tool_document, arguments)
            tool_uri, _, server_name, tool_name = self._parse_tool_uri(tool_uri, ctx)
            ctx = without_view(ctx)

            async with self._mount_store.lock(ctx):
                existing = await self._mount_store.get(node_uri, ctx)
                content = self._render_live_context_node(
                    tool_uri,
                    tool_document,
                    title,
                    description,
                    timeout_seconds,
                    arguments,
                )
                arguments_json = json.dumps(arguments, ensure_ascii=False, sort_keys=True)
                created_at = existing.created_at if existing is not None else _now()
                mount_data = {
                    "title": title,
                    "description": description,
                    "timeout_seconds": timeout_seconds,
                }
                await self._write_mount(
                    LiveContextMountRecord(
                        node_uri=node_uri,
                        mcp_name=server_name,
                        tool_name=tool_name,
                        tool_uri=tool_uri,
                        input_revision=tool_document["input_revision"],
                        args_json=arguments_json,
                        data=json.dumps(mount_data, ensure_ascii=False, sort_keys=True),
                        created_at=created_at,
                        user_id=ctx.user.user_id,
                    ),
                    existing,
                    content,
                    ctx,
                    wait=wait,
                    tags=tags,
                )

        return {
            "node_uri": node_uri,
            "mcp": server_name,
            "tool": tool_name,
            "tool_uri": tool_uri,
            "input_revision": tool_document["input_revision"],
            "title": title,
            "description": description,
            "timeout_seconds": timeout_seconds,
            "arguments": arguments,
            "created_at": created_at,
            "mounted": True,
        }

    async def batch_mount(
        self,
        mounts: list[MCPToolMount],
        ctx: RequestContext,
        *,
        wait: bool = False,
    ) -> dict[str, Any]:
        if not mounts:
            raise InvalidArgumentError("Batch mount must contain at least one mount")
        node_uris = self._batch_node_uris([mount.node_uri for mount in mounts], ctx)

        roots = self._tools_roots(ctx)
        registries = await asyncio.gather(*(self._load(ctx, root) for root in roots))
        registered_servers = {
            root: set(registry["servers"]) for root, registry in zip(roots, registries, strict=True)
        }
        prepared: list[dict[str, Any]] = []
        failed: list[dict[str, Any]] = []
        unique_tool_uris = list(dict.fromkeys(mount.tool_uri for mount in mounts))

        async def _prefetch_tool(raw_uri: str) -> tuple[str, dict[str, Any] | Exception]:
            try:
                uri, tools_root, server_name, tool_name = self._parse_tool_uri(raw_uri, ctx)
                native = ctx.native_for(uri, write=False)
                if server_name not in registered_servers.get(tools_root, ()):
                    raise NotFoundError(server_name, "MCP server")
                return raw_uri, await self._read_tool_document(uri, server_name, tool_name, native)
            except Exception as exc:
                return raw_uri, exc

        prefetched = dict(
            await asyncio.gather(*(_prefetch_tool(raw_uri) for raw_uri in unique_tool_uris))
        )
        candidates: list[dict[str, Any]] = []
        for mount, node_uri in zip(mounts, node_uris, strict=True):
            try:
                item = await self._prepare_batch_mount(mount, ctx, prefetched)
            except Exception as exc:
                failed.append(self._batch_item_failure(node_uri, exc))
                continue
            candidates.append(item)

        if candidates:
            access_results = await asyncio.gather(
                *(
                    self._service.fs.ensure_write_access(item["node_uri"], ctx)
                    for item in candidates
                ),
                return_exceptions=True,
            )
            for item, outcome in zip(candidates, access_results, strict=True):
                if isinstance(outcome, Exception):
                    failed.append(self._batch_item_failure(item["node_uri"], outcome))
                else:
                    prepared.append(item)

        ctx = without_view(ctx)
        async with self._mount_store.lock(ctx):
            existing_by_uri = {row.node_uri: row for row in await self._mount_store.snapshot(ctx)}
            completed: list[dict[str, Any]] = []
            for index, item in enumerate(prepared):
                existing = existing_by_uri.get(item["node_uri"])
                item["created_at"] = existing.created_at if existing is not None else _now()
                item["data"] = {
                    "title": item["title"],
                    "description": item["description"],
                    "timeout_seconds": item["timeout_seconds"],
                }

                try:
                    await self._write_mount(
                        LiveContextMountRecord(
                            node_uri=item["node_uri"],
                            mcp_name=item["server_name"],
                            tool_name=item["tool_name"],
                            tool_uri=item["tool_uri"],
                            input_revision=item["tool_document"]["input_revision"],
                            args_json=item["arguments_json"],
                            data=json.dumps(item["data"], ensure_ascii=False, sort_keys=True),
                            created_at=item["created_at"],
                            user_id=ctx.user.user_id,
                        ),
                        existing,
                        item["content"],
                        ctx,
                        wait=wait,
                        tags=item.get("tags"),
                    )
                except Exception as exc:
                    if isinstance(exc, OpenVikingError) and exc.details.get(
                        "reconciliation_required"
                    ):
                        self._annotate_batch_failure(
                            exc,
                            completed,
                            failed,
                            node_uris,
                            [remaining["node_uri"] for remaining in prepared[index + 1 :]],
                        )
                        raise
                    failed.append(self._batch_item_failure(item["node_uri"], exc))
                    continue
                completed.append(item)

        results = [
            {
                "node_uri": item["node_uri"],
                "mcp": item["server_name"],
                "tool": item["tool_name"],
                "tool_uri": item["tool_uri"],
                "input_revision": item["tool_document"]["input_revision"],
                "title": item["title"],
                "description": item.get("description"),
                "timeout_seconds": item["timeout_seconds"],
                "arguments": item["arguments"],
                "created_at": item["created_at"],
                "mounted": True,
            }
            for item in completed
        ]
        return {
            "mounts": results,
            "total": len(results),
            "succeeded": self._batch_succeeded(completed, failed),
            "failed": self._batch_failures_in_order(failed, node_uris),
            "not_attempted": [],
        }

    def _batch_node_uris(self, node_uris: list[str], ctx: RequestContext) -> list[str]:
        """Reject duplicates before mutations, leaving invalid targets to item validation."""
        normalized = []
        seen = set()
        for raw_uri in node_uris:
            try:
                uri = self._validate_node_uri(raw_uri, ctx)
            except OpenVikingError:
                uri = raw_uri
            if uri in seen:
                raise InvalidArgumentError(f"Duplicate batch node URI: {uri}")
            seen.add(uri)
            normalized.append(uri)
        return normalized

    async def _prepare_batch_mount(
        self,
        mount: MCPToolMount,
        ctx: RequestContext,
        tool_documents: dict[str, dict[str, Any] | Exception],
    ) -> dict[str, Any]:
        node_uri = self._validate_node_uri(mount.node_uri, ctx)
        if not mount.title.strip():
            raise InvalidArgumentError("Live context node title must not be empty")
        if mount.timeout_seconds <= 0:
            raise InvalidArgumentError("Live context node timeout_seconds must be positive")
        tool_document = tool_documents.get(mount.tool_uri)
        if isinstance(tool_document, Exception):
            raise tool_document
        if tool_document is None:
            tool_document = await self._tool(mount.tool_uri, ctx)
            tool_documents[mount.tool_uri] = tool_document
        self._validate_tool_arguments(tool_document, mount.arguments)
        tool_uri, _, server_name, tool_name = self._parse_tool_uri(mount.tool_uri, ctx)
        return {
            "tool_uri": tool_uri,
            "node_uri": node_uri,
            "title": mount.title,
            "description": mount.description,
            "timeout_seconds": mount.timeout_seconds,
            "arguments": mount.arguments,
            "arguments_json": json.dumps(mount.arguments, ensure_ascii=False, sort_keys=True),
            "tags": mount.tags,
            "tool_document": tool_document,
            "server_name": server_name,
            "tool_name": tool_name,
            "content": self._render_live_context_node(
                tool_uri,
                tool_document,
                mount.title,
                mount.description,
                mount.timeout_seconds,
                mount.arguments,
            ),
        }

    @staticmethod
    def _batch_succeeded(
        completed: list[dict[str, Any]], failed: list[dict[str, Any]]
    ) -> list[str]:
        failed_uris = {item["node_uri"] for item in failed}
        return [item["node_uri"] for item in completed if item["node_uri"] not in failed_uris]

    @staticmethod
    def _batch_failures_in_order(
        failed: list[dict[str, Any]], node_uris: list[str]
    ) -> list[dict[str, Any]]:
        by_uri = {item["node_uri"]: item for item in failed}
        return [by_uri[uri] for uri in node_uris if uri in by_uri]

    def _annotate_batch_failure(
        self,
        error: OpenVikingError,
        completed: list[dict[str, Any]],
        failed: list[dict[str, Any]],
        node_uris: list[str],
        not_attempted: list[str],
    ) -> None:
        failures = [*failed, self._batch_item_failure(error.details["node_uri"], error)]
        error.details.update(
            {
                "succeeded": self._batch_succeeded(completed, failures),
                "failed": self._batch_failures_in_order(failures, node_uris),
                "not_attempted": not_attempted,
            }
        )

    @staticmethod
    def _batch_item_failure(
        node_uri: str, error: Exception, *, applied: bool = False
    ) -> dict[str, Any]:
        return {
            "node_uri": node_uri,
            "code": getattr(error, "code", "UNKNOWN"),
            "message": str(error),
            "applied": applied,
        }

    async def _remove_mount(
        self, record: LiveContextMountRecord, ctx: RequestContext, *, wait: bool
    ) -> None:
        """Delete metadata first and restore it on file errors under the store lock."""
        node_uri = record.node_uri
        try:
            await self._mount_store.remove(node_uri, ctx, recursive=False)
        except OpenVikingError as exc:
            if exc.details.get("reconciliation_required"):
                raise
            raise OpenVikingError(
                "Could not remove live context mount record; file deletion was not attempted",
                code=exc.code,
                details=exc.details,
            ) from exc
        try:
            await self._service.fs.rm(node_uri, ctx=ctx, wait=wait)
        except (Exception, asyncio.CancelledError):
            try:
                await self._mount_store.upsert(record, ctx)
            except Exception as exc:
                raise OpenVikingError(
                    "File removal failed and the live context mount record could not be restored",
                    code="PROCESSING_ERROR",
                    details={"node_uri": node_uri, "reconciliation_required": True},
                ) from exc
            raise

    async def delete_mount_records(
        self, ctx: RequestContext, *, user_id: str | None = None
    ) -> None:
        """Clean up mount metadata when an account or user is deleted."""
        async with self._mount_store.lock(ctx):
            if user_id is None:
                await self._mount_store.remove("viking://", ctx, recursive=True)
                return
            user_root = f"viking://user/{user_id}"
            await self._mount_store.remove(user_root, ctx, recursive=True)
            records = await self._mount_store.list(ctx, tools_roots=(f"{user_root}/tools",))
            for record in records:
                await self._mount_store.remove(record.node_uri, ctx, recursive=False)

    async def unmount(
        self,
        node_uri: str,
        ctx: RequestContext,
        *,
        wait: bool = False,
    ) -> dict[str, Any]:
        node_uri = self._validate_node_uri(node_uri, ctx)
        ctx = without_view(ctx)
        async with self._mount_store.lock(ctx):
            row = await self._mount_store.get(node_uri, ctx)
            if row is None:
                raise NotFoundError(node_uri, "live context mount")
            await self._remove_mount(row, ctx, wait=wait)
        return {
            "node_uri": node_uri,
            "mcp": row.mcp_name,
            "tool": row.tool_name,
            "tool_uri": row.tool_uri,
            "unmounted": True,
        }

    async def batch_unmount(
        self,
        node_uris: list[str],
        ctx: RequestContext,
        *,
        wait: bool = False,
    ) -> dict[str, Any]:
        if not node_uris:
            raise InvalidArgumentError("Batch unmount must contain at least one node URI")

        normalized_node_uris = self._batch_node_uris(node_uris, ctx)

        completed: list[dict[str, Any]] = []
        failed: list[dict[str, Any]] = []
        async with self._mount_store.lock(ctx):
            existing_by_uri = {row.node_uri: row for row in await self._mount_store.snapshot(ctx)}
            for index, node_uri in enumerate(normalized_node_uris):
                try:
                    self._validate_node_uri(node_uri, ctx)
                    row = existing_by_uri.get(node_uri)
                    if row is None:
                        raise NotFoundError(node_uri, "live context mount")
                    await self._remove_mount(row, without_view(ctx), wait=wait)
                    completed.append(
                        {
                            "node_uri": row.node_uri,
                            "mcp": row.mcp_name,
                            "tool": row.tool_name,
                            "tool_uri": row.tool_uri,
                            "unmounted": True,
                        }
                    )
                except Exception as exc:
                    if isinstance(exc, OpenVikingError) and exc.details.get(
                        "reconciliation_required"
                    ):
                        self._annotate_batch_failure(
                            exc,
                            completed,
                            failed,
                            normalized_node_uris,
                            normalized_node_uris[index + 1 :],
                        )
                        raise
                    failed.append(self._batch_item_failure(node_uri, exc))
        return {
            "unmounts": completed,
            "total": len(completed),
            "succeeded": self._batch_succeeded(completed, failed),
            "failed": self._batch_failures_in_order(failed, normalized_node_uris),
            "not_attempted": [],
        }

    async def mounts(
        self,
        mcp_name: str | None,
        tool_name: str | None,
        ctx: RequestContext,
        *,
        target_uri: str | None = None,
        status: str | None = None,
        offset: int = 0,
        limit: int = 100,
    ) -> dict[str, Any]:
        statuses = (
            None if status is None else {value.strip().upper() for value in status.split(",")}
        )
        if statuses is not None and not statuses.issubset(_MOUNT_STATUSES):
            raise InvalidArgumentError(
                "Invalid mount status; expected comma-separated values from "
                + ", ".join(_MOUNT_STATUSES),
                details={"field": "status", "allowed": list(_MOUNT_STATUSES)},
            )
        roots = self._discovery_roots(ctx, None)
        node_uri = None
        if target_uri is not None:
            node_uri = validate_request_viking_uri(
                resolve_path_variables(target_uri), ctx, field_name="target_uri"
            )
        if mcp_name is not None:
            self._validate_server_name(mcp_name)
        if tool_name is not None and not self._valid_tool_name(tool_name):
            raise InvalidArgumentError("Invalid MCP tool name")

        rows = await self._mount_store.list(
            ctx,
            tools_roots=roots,
            mcp_name=mcp_name,
            tool_name=tool_name,
            node_uri=node_uri,
            offset=offset,
            limit=limit,
        )
        next_offset = offset + limit if len(rows) == limit else None
        rows = await self._readable_mount_rows(rows, ctx)
        ctx = without_view(ctx)
        tools: dict[str, dict[str, Any] | None] = {}
        errors: dict[str, str] = {}
        for row in rows:
            uri = row.tool_uri
            if uri in tools or uri in errors:
                continue
            try:
                tools[uri] = await self._read_tool_document(uri, row.mcp_name, row.tool_name, ctx)
            except NotFoundError:
                tools[uri] = None
            except (OpenVikingError, RuntimeError, OSError) as exc:
                errors[uri] = f"Cannot inspect the local tool definition ({type(exc).__name__})"

        counts = dict.fromkeys(_MOUNT_STATUSES, 0)
        selected: list[tuple[LiveContextMountRecord, dict[str, str]]] = []
        for row in rows:
            uri = row.tool_uri
            state = (
                {"status": "UNKNOWN", "reason": errors[uri]}
                if uri in errors
                else self._mount_status(row, tools[uri])
            )
            counts[state["status"]] += 1
            if statuses is None or state["status"] in statuses:
                selected.append((row, state))
        tags_by_uri = await self._service.fs.get_tags_many(
            [row.node_uri for row, _ in selected],
            ctx,
            check_access=False,
        )
        items = []
        for row, state in selected:
            data = json.loads(row.data)
            items.append(
                {
                    "node_uri": row.node_uri,
                    "mcp": row.mcp_name,
                    "tool": row.tool_name,
                    "tool_uri": row.tool_uri,
                    "input_revision": row.input_revision,
                    "arguments": json.loads(row.args_json),
                    "title": data["title"],
                    "description": data.get("description"),
                    "timeout_seconds": data["timeout_seconds"],
                    "tags": tags_by_uri.get(row.node_uri, []),
                    "created_at": row.created_at,
                    **state,
                }
            )
        result = {
            "mounts": items,
            "total": len(items),
            "matched_total": len(rows),
            "next_offset": next_offset,
            "counts": counts,
            "root_uris": list(roots),
        }
        return result

    @staticmethod
    def _parse_live_context_node(content: str) -> tuple[str, dict[str, Any], int] | None:
        lines = content.splitlines()
        if not lines or lines[0] != "---":
            return None
        try:
            closing_index = lines[1:].index("---") + 1
            metadata = yaml.safe_load("\n".join(lines[1:closing_index]))
        except (ValueError, yaml.YAMLError):
            return None
        if not isinstance(metadata, dict) or metadata.get("type") != "OpenViking Live Context":
            return None
        extension = metadata.get("x-openviking")
        if not isinstance(extension, dict) or extension.get("type") != "mcp":
            return None
        tool_uri = extension.get("definition")
        arguments = extension.get("args", {})
        timeout_seconds = extension.get("timeout_seconds", 60)
        if (
            not isinstance(tool_uri, str)
            or not isinstance(arguments, dict)
            or not isinstance(timeout_seconds, int)
            or isinstance(timeout_seconds, bool)
            or timeout_seconds <= 0
        ):
            raise InvalidArgumentError(
                "Live context node requires string x-openviking.definition "
                "object x-openviking.args, and positive integer "
                "x-openviking.timeout_seconds"
            )
        return tool_uri, arguments, timeout_seconds

    async def invoke_live_context(
        self,
        content: str,
        ctx: RequestContext,
    ) -> dict[str, Any] | None:
        invocation = self._parse_live_context_node(content)
        if invocation is None:
            return None
        tool_uri, arguments, timeout_seconds = invocation
        return await self.invoke(
            tool_uri,
            arguments,
            ctx,
            timeout_seconds=timeout_seconds,
        )

    async def read_live_context(
        self,
        uri: str,
        content: str,
        ctx: RequestContext,
    ) -> str | None:
        if ctx.view and ctx.view.subscribed(uri):
            # Another user's file must not run a tool as the reader.
            return None
        invocation = self._parse_live_context_node(content)
        if invocation is None:
            return None
        tool_uri, arguments, timeout_seconds = invocation
        result = await self.invoke(
            tool_uri,
            arguments,
            ctx,
            timeout_seconds=timeout_seconds,
            require_read_only=True,
        )
        live_content = self._live_context_read_value(result, tool_uri)
        return f"{content}\n\n## Live Result\n\n{live_content}"

    @staticmethod
    def _live_context_read_value(
        result: dict[str, Any],
        tool_uri: str,
    ) -> str:
        content = result.get("content")
        text_blocks = (
            [
                block["text"]
                for block in content
                if isinstance(block, dict)
                and block.get("type") == "text"
                and isinstance(block.get("text"), str)
            ]
            if isinstance(content, list)
            else []
        )

        if result.get("isError") is True:
            detail = "\n".join(text_blocks).strip() or "upstream MCP tool returned an error"
            raise ProcessingError(
                f"Live context read failed: {detail}",
                source=tool_uri,
            )

        if isinstance(content, list):
            if text_blocks:
                return "\n".join(text_blocks)

        structured = result.get("structuredContent")
        if structured is not None:
            return json.dumps(structured, ensure_ascii=False, indent=2)

        if isinstance(content, list) and not content:
            return ""

        raise ProcessingError(
            "Live context read only supports text or structured MCP results",
            source=tool_uri,
        )

    async def _resolve_invocation_uri(self, uri: str, ctx: RequestContext) -> str:
        """Resolve a short reference in the user space before the shared space."""
        if uri.startswith("viking://"):
            return uri
        match = _TOOL_REFERENCE_RE.fullmatch(uri)
        if match is None:
            raise InvalidArgumentError(
                "Tool reference must match <server>/<tool>.json or be a full Tool URI"
            )
        server_name = match.group("server")
        hidden = None
        for tools_root in self._tools_roots(ctx):
            if not self._server_allowed(ctx, tools_root, server_name):
                hidden = hidden or f"{tools_root}/{server_name}"
                continue
            candidate = f"{tools_root}/{uri}"
            try:
                await self._tool(candidate, ctx)
            except NotFoundError:
                continue
            return candidate
        if hidden:
            ctx.native_for(hidden, write=False)
        raise NotFoundError(uri, "MCP tool")

    async def invoke(
        self,
        uri: str,
        arguments: dict[str, Any],
        ctx: RequestContext,
        timeout_seconds: float | None = _DEFAULT_TOOL_TIMEOUT_SECONDS,
        *,
        require_read_only: bool = False,
    ) -> dict[str, Any]:
        uri = await self._resolve_invocation_uri(uri, ctx)
        uri, tools_root, server_name, tool_name = self._parse_tool_uri(uri, ctx)
        timeout_seconds = (
            _DEFAULT_TOOL_TIMEOUT_SECONDS if timeout_seconds is None else timeout_seconds
        )
        server, _ = await self._registered(
            server_name,
            ctx,
            target_uri=tools_root,
        )
        ctx = without_view(ctx)
        tool_document = await self._read_tool_document(uri, server_name, tool_name, ctx)
        if require_read_only and not self._tool_is_read_only(tool_document):
            invocation = json.dumps(
                {"tool_uri": uri, "arguments": arguments},
                ensure_ascii=False,
                sort_keys=True,
            )
            raise ProcessingError(
                "Live context read cannot execute a tool explicitly marked as "
                "non-read-only or destructive. Invoke the MCP tool explicitly with "
                f"{invocation}",
                source=uri,
            )
        self._validate_tool_arguments(tool_document, arguments)
        headers = await self._connection_headers(server, ctx)
        # Only the current request may supply the downstream peer identity.
        peer_header = "X-OpenViking-Actor-Peer"
        headers = {
            name: value for name, value in headers.items() if name.lower() != peer_header.lower()
        }
        if ctx.actor_peer_id:
            headers[peer_header] = ctx.actor_peer_id
        connection = await self._connection_server(server, ctx)

        async with self._session(connection, headers, timeout_seconds) as client:
            try:
                result: CallToolResult = await client.call_tool(
                    tool_name,
                    arguments=arguments,
                    read_timeout_seconds=timeout_seconds,
                )
            except Exception as exc:
                raise UnavailableError(
                    "MCP tool",
                    f"{uri} call failed: {_mcp_error_reason(exc)}; "
                    "outcome may be unknown and was not retried",
                ) from exc
        return result.model_dump(mode="json", by_alias=True, exclude_none=True)
