# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Compile API models and external task provider."""

from __future__ import annotations

import asyncio
import base64
import json
import re
import weakref
from dataclasses import dataclass
from typing import Any, Mapping

import httpx
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from openviking.concurrency import bounded_map
from openviking.core.identifiers import MAX_IDENTIFIER_LENGTH, validate_user_id
from openviking.core.namespace import classify_uri, uri_parts
from openviking.core.path_variables import resolve_path_variables
from openviking.core.uri_validation import validate_request_viking_uri
from openviking.observability.log_safety import short_hash
from openviking.pyagfs.exceptions import AGFSInternalError
from openviking.server.identity import RequestContext, Role
from openviking.service import compile_graph
from openviking.service.compile_targets import (
    CompileLifecycle,
    CompileName,
    UpdateSchedule,
    execution_signature,
    is_versioned,
    new_record,
    parse_schedule,
    split_control_args,
    validate_compile_name,
)
from openviking.service.external_task_service import (
    ENQUEUE_FAILURE,
    CompileDependencyFailure,
    ExternalTaskCancellation,
    ExternalTaskError,
    ExternalTaskRetryExhaustedError,
    ExternalTaskService,
    ExternalTaskSnapshot,
)
from openviking.service.fs_service import FSService
from openviking.service.memory_compile import MemoryCompileRunner
from openviking.service.task_domain import sanitize_task_result
from openviking.service.task_tracker import TaskRecord
from openviking.storage.acl import AclAction
from openviking.system_assets import SYSTEM_ASSETS_DIR
from openviking.utils.path_safety import normalize_storage_target_uri
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
    UnauthenticatedError,
    UnavailableError,
)
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.open_viking_config import CompileApiConfig
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)

_ACTIVE_STATUSES = frozenset({"accepted", "pending", "running", "committing"})
_TERMINAL_STATUSES = frozenset({"completed", "failed", "cancelled"})
_MAX_SOURCE_DIRECTORIES = 100

# Sentinel --skill value that routes a Compile request to in-process memory
# consolidation instead of the VikingBot agent path. It is not a real Skill URI.
MEMORY_COMPILE_SKILL = "memory"


def _lost_state_lease(error: AGFSInternalError | ValueError) -> bool:
    """Match lease loss, requiring chained write and release errors to name the same lease."""
    release = None
    write: BaseException = error
    if isinstance(error, ValueError):
        release = re.fullmatch(
            r"invalid lock request: owned lease capability does not match ref '([^']+)'", str(error)
        )
        if release is None:
            return False
        if error.__context__ is None:
            return True
        write = error.__context__
    if not isinstance(write, AGFSInternalError):
        return False
    lost = re.fullmatch(
        r"internal error: (?:encrypted write lock context error|lock lease error): "
        r"invalid lock request: unknown pathlock lease ref '([^']+)'",
        str(write),
    )
    return lost is not None and (release is None or release[1] == lost[1])


class CompileInputs(BaseModel):
    """Complete compile inputs; scheduling controls are accepted only when saving a configuration."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    from_: list[str] = Field(default_factory=list, alias="from")
    to: str = Field(min_length=1)
    skill: str = Field(min_length=1)
    instruction: str | None = None
    args: dict[str, Any] | None = Field(
        default=None,
        description=(
            "Runtime arguments. owner_user_id is accepted only for GLOBAL callers; "
            "ordinary users must omit it."
        ),
    )

    @property
    def is_memory_mode(self) -> bool:
        return self.skill == MEMORY_COMPILE_SKILL

    @model_validator(mode="after")
    def _normalize(self) -> "CompileInputs":
        sources: dict[str, None] = {}
        for source in self.from_:
            normalized = source.strip().rstrip("/")
            if not normalized:
                raise ValueError("from must not contain empty values")
            sources[normalized] = None
        self.from_ = list(sources)
        if self.to is not None:
            self.to = self.to.strip().rstrip("/")
        self.skill = self.skill.strip().rstrip("/")
        self.instruction = (
            self.instruction.strip() if self.instruction and self.instruction.strip() else None
        )
        self.args = dict(self.args) if self.args else None
        reserved = {"mode", "last_compile_time", "changes", "shell"}.intersection(self.args or {})
        if reserved:
            raise ValueError(
                f"Compile execution controls are server-owned: {', '.join(sorted(reserved))}"
            )
        if "token_budget" in (self.args or {}):
            compile_graph.token_budget_of(self.args, 0)
        if "resume_from" in (self.args or {}):
            if not isinstance(self.args["resume_from"], str) or not compile_graph.TASK_ID_RE.fullmatch(self.args["resume_from"]):
                raise ValueError("args.resume_from must be the task id of a failed compile")
        if "confirm_no_shell" in (self.args or {}) and not isinstance(self.args["confirm_no_shell"], bool):
            raise ValueError("args.confirm_no_shell must be true or false")
        if self.to is not None and not self.to:
            raise ValueError("to must not be empty")
        if not self.skill:
            raise ValueError("skill must not be empty")
        # Memory mode consolidates the --to space in place and takes no sources;
        # every other skill still requires at least one --from directory.
        if not self.is_memory_mode and not self.from_:
            raise ValueError("from must contain at least one directory")
        if self.is_memory_mode and self.from_:
            raise ValueError("--skill memory consolidates --to in place and takes no --from")
        return self


class CompileCreateRequest(CompileInputs):
    """Save complete inputs under a caller-supplied configuration name unique to its creator within the account."""

    compile_name: CompileName = Field(
        description="Case-sensitive name using Han characters, ASCII letters, digits, underscores or hyphens, with no leading hyphen. Spaces and full-width spaces are converted to underscores. Maximum length: 64 characters for ASCII-only names, 32 for names containing Han characters.",
    )


class CompileRequest(BaseModel):
    """Execute saved inputs for an optional owner, or full one-off inputs."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    compile_name: CompileName | None = Field(
        default=None,
        description="Saved configuration name; omit for a one-off execution with complete inputs.",
    )
    from_: list[str] = Field(default_factory=list, alias="from")
    to: str | None = None
    skill: str | None = None
    instruction: str | None = None
    args: dict[str, Any] | None = Field(
        default=None,
        description=(
            "Runtime arguments. session-id resumes a conversation and loop_turn caps rounds. "
            "owner_user_id is accepted only for GLOBAL callers; ordinary users must omit it."
        ),
    )

    @property
    def is_memory_mode(self) -> bool:
        return self.skill == MEMORY_COMPILE_SKILL

    @model_validator(mode="before")
    @classmethod
    def _normalize(cls, data: Any) -> Any:
        """Check the request shape before parsing fields and normalize one-off execution inputs."""
        if not isinstance(data, Mapping):
            return data
        if "compile_name" in data:
            if set(data) - {"compile_name", "args"}:
                raise ValueError(
                    "To run a saved configuration, send compile_name and optional "
                    "args.owner_user_id or args.session-id to POST /api/v1/compile. "
                    "Save the execution inputs with compile_name using POST /api/v1/compile/create. "
                    "See https://docs.openviking.ai/en/api/23-agent-runtime"
                )
            if data["compile_name"] is None:
                raise ValueError("compile_name must not be null")
            args = data.get("args")
            if args is not None:
                if not isinstance(args, Mapping):
                    raise ValueError("Named Compile args must be a JSON object")
                data = {
                    **data,
                    "args": {
                        k: args[k]
                        for k in ("owner_user_id", "session-id", "loop_turn")
                        if k in args
                    },
                }
                args = data["args"]
        else:
            inputs = CompileInputs.model_validate(data)
            args = inputs.args
            if inputs.is_memory_mode and "owner_user_id" in (args or {}):
                raise ValueError("args.owner_user_id requires compile_name")
            scheduling = {"auto_update", "update_schedule"}.intersection(args or {})
            if scheduling:
                raise ValueError(
                    f"ov compile (POST /api/v1/compile) does not accept scheduling options "
                    f"{', '.join(sorted(scheduling))}. Remove them from args for a one-off run. "
                    "To schedule a new configuration, use 'ov compile create --compile-name <name>' "
                    "or POST /api/v1/compile/create with these options in args. "
                    "For an existing configuration, send them as top-level fields "
                    "to POST /api/v1/compile/config/update. "
                    "See https://docs.openviking.ai/en/api/23-agent-runtime"
                )
            data = inputs.model_dump(by_alias=True)
            args = data.get("args")
        if args is not None:
            if "owner_user_id" in args:
                error = validate_user_id(args["owner_user_id"])
                if error:
                    raise ValueError(f"Invalid args.owner_user_id: {error}")
            if "session-id" in args and (
                not isinstance(args["session-id"], str) or not args["session-id"].strip()
            ):
                raise ValueError("args.session-id must be a non-empty string")
        return data


class CompileConfigUpdate(CompileCreateRequest):
    """Replace a named configuration while keeping its execution timestamps."""

    to: str | None = Field(
        default=None,
        min_length=1,
        description=(
            "Output directory; omission or null preserves the saved directory. "
            "A different directory switches the configuration and resets its incremental baseline."
        ),
    )
    auto_update: bool
    update_schedule: UpdateSchedule | None = None
    updated_by: str | None = Field(
        default=None,
        max_length=MAX_IDENTIFIER_LENGTH,
        description="User credited with this update. Defaults to the requesting user.",
    )


class CompileErrorInfo(BaseModel):
    model_config = ConfigDict(extra="ignore")

    code: str
    message: str


class CompileSessionAccepted(BaseModel):
    model_config = ConfigDict(extra="ignore")

    session_id: str


class CompileSessionStatus(BaseModel):
    model_config = ConfigDict(extra="ignore")

    status: str | None = None
    stage: str
    error: CompileErrorInfo | str | None = None
    meta: dict[str, Any] = Field(default_factory=dict)
    result: dict[str, Any] | None = None


# Pooled clients per event loop: a client is bound to the loop that created it.
_client_pools: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, dict]" = weakref.WeakKeyDictionary()


@dataclass(frozen=True)
class _CompileEndpoint:
    base_url: str
    gateway_token: str
    http_timeout_seconds: float
    poll_interval_ms: int
    local: bool = False


class CompileAPIClient:
    """Client for submitting Compile tasks through the Runtime API."""

    def __init__(self, endpoint: _CompileEndpoint) -> None:
        self._endpoint = endpoint

    def _headers(
        self,
        connection: Mapping[str, Any],
        *,
        idempotency_key: str | None = None,
    ) -> dict[str, str]:
        """Build Runtime headers from saved identity, optional request ID, and retry key."""
        headers = {
            "Content-Type": "application/json",
        }
        if self._endpoint.gateway_token:
            headers["X-Gateway-Token"] = self._endpoint.gateway_token
        for field, header in (
            ("api_key", "X-API-Key"),
            ("account_id", "X-OpenViking-Account"),
            ("user_id", "X-OpenViking-User"),
            ("actor_peer_id", "X-OpenViking-Actor-Peer"),
        ):
            value = str(connection.get(field) or "").strip()
            if value:
                headers[header] = value
        request_id = connection.get("request_id")
        if request_id:
            headers["X-Tt-Logid"] = request_id
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key
        return headers

    async def create(
        self,
        payload: Mapping[str, Any],
        *,
        connection: Mapping[str, Any],
        idempotency_key: str,
    ) -> CompileSessionAccepted:
        response = await self._request(
            "POST",
            "/runtime/v1/tasks",
            json=payload,
            headers=self._headers(connection, idempotency_key=idempotency_key),
        )
        return self._validate(CompileSessionAccepted, response)

    async def get_capabilities(self, connection: Mapping[str, Any] | None = None) -> dict[str, Any]:
        """What the Runtime can do; today only whether it runs a Skill's scripts."""
        body = await self._request("GET", "/runtime/v1/capabilities", headers=self._headers(connection), json={})
        if isinstance(body, dict) and isinstance(body.get("result"), dict):
            return body["result"]
        return body if isinstance(body, dict) else {}

    async def get(
        self,
        session_id: str,
        *,
        connection: Mapping[str, Any],
        args: Mapping[str, Any] | None = None,
    ) -> CompileSessionStatus:
        """Query a session with its original args; omit args for legacy tasks."""
        body = await self._request(
            "POST",
            "/runtime/v1/tasks/status",
            json={"session_id": session_id, **({"args": dict(args)} if args is not None else {})},
            headers=self._headers(connection),
        )
        return self._validate(CompileSessionStatus, body)

    async def cancel(
        self,
        session_id: str,
        *,
        connection: Mapping[str, Any],
        args: Mapping[str, Any] | None = None,
    ) -> CompileSessionStatus:
        """Cancel a session with its original args; omit args for legacy tasks."""
        body = await self._request(
            "POST",
            "/runtime/v1/tasks/cancel",
            json={"session_id": session_id, **({"args": dict(args)} if args is not None else {})},
            headers=self._headers(connection),
        )
        return self._validate(CompileSessionStatus, body)

    async def archive(
        self,
        session_id: str,
        *,
        connection: Mapping[str, Any],
        args: Mapping[str, Any] | None = None,
    ) -> None:
        """Acknowledge archival with the original session args; propagate Runtime errors."""
        await self._request(
            "POST",
            "/runtime/v1/tasks/archive",
            json={"session_id": session_id, **({"args": dict(args)} if args is not None else {})},
            headers=self._headers(connection),
        )

    def _client(self) -> httpx.AsyncClient:
        """One connection pool per endpoint and event loop.

        A compile is polled for minutes and every task talks to the same endpoint, so a
        new connection per request cost more than the request itself.
        """
        loop = asyncio.get_running_loop()
        pools = _client_pools.setdefault(loop, {})
        key = (self._endpoint.base_url, self._endpoint.http_timeout_seconds, self._endpoint.local)
        client = pools.get(key)
        if client is None or client.is_closed:
            client = httpx.AsyncClient(
                timeout=self._endpoint.http_timeout_seconds,
                trust_env=not self._endpoint.local,
                follow_redirects=False,
                limits=httpx.Limits(max_connections=64, max_keepalive_connections=16),
            )
            pools[key] = client
        return client

    @staticmethod
    async def close_clients() -> None:
        """Close every pooled connection; the service calls it when it shuts down."""
        while _client_pools:
            _, pools = _client_pools.popitem()
            while pools:
                _, client = pools.popitem()
                await client.aclose()

    async def _request(
        self,
        method: str,
        path: str,
        *,
        headers: Mapping[str, str],
        json: Mapping[str, Any],
    ) -> Any:
        try:
            response = await self._client().request(
                method,
                f"{self._endpoint.base_url}{path}",
                headers=dict(headers),
                json=dict(json),
            )
        except httpx.RequestError as exc:
            reason = str(exc).strip() or type(exc).__name__
            message = f"Failed to reach the compile kernel service: {reason}"
            raise ExternalTaskError("UNAVAILABLE", message, transient=True) from exc

        try:
            body = response.json()
        except ValueError as exc:
            if response.is_success:
                raise ExternalTaskError(
                    "INVALID_RESPONSE", "Compile API returned a non-JSON response", transient=False
                ) from exc
            body = {}
        if response.is_success:
            return body

        detail = body.get("detail") if isinstance(body, dict) else None
        error = body.get("error") if isinstance(body, dict) else None
        source = detail if isinstance(detail, dict) else error if isinstance(error, dict) else {}
        status = response.status_code
        runtime_not_found = status == 404 and path in {
            "/runtime/v1/tasks",
            "/runtime/v1/tasks/status",
            "/runtime/v1/tasks/cancel",
        }
        if status == 424 or runtime_not_found:
            request_id = (
                body.get("request_id") if isinstance(body, dict) else None
            ) or headers.get("X-Tt-Logid")
            detail_message = source.get("message") or (detail if isinstance(detail, str) else None)
            default_message = (
                "Compile Runtime resource not found"
                if runtime_not_found
                else "Compile dependency failed"
            )
            reason = f"HTTP {status} {path}: {detail_message or default_message}"
            if request_id and str(request_id) not in reason:
                reason += f" (request_id={request_id})"
            default_code = "NOT_FOUND" if runtime_not_found else "CompileDependencyFailed"
            raise CompileDependencyFailure(
                str(source.get("code") or default_code), reason, http_status=status
            )
        default_code = "UNAVAILABLE" if response.status_code >= 500 else "INVALID_ARGUMENT"
        code = str(source.get("code") or default_code)
        message = str(source.get("message") or detail or error or "Compile API request failed")
        raise ExternalTaskError(
            code,
            message,
            transient=response.status_code in {408, 425, 429} or response.status_code >= 500,
        )

    @staticmethod
    def _validate(model: type[BaseModel], body: Any) -> Any:
        try:
            return model.model_validate(body)
        except ValidationError as exc:
            raise ExternalTaskError(
                "INVALID_RESPONSE",
                f"Compile API returned an invalid response: {exc}",
                transient=False,
            ) from exc


def _require_global_owner(args: Mapping[str, Any] | None, ctx: RequestContext) -> None:
    """Only GLOBAL callers may set args.owner_user_id."""
    if (args or {}).get("owner_user_id") is not None and ctx.role != Role.GLOBAL:
        raise PermissionDeniedError(
            "args.owner_user_id is only accepted when the user role is global"
        )


class CompileService:
    """Validate Compile requests and own their external task lifecycle."""

    task_type = "compile"
    task_id_prefix = "cmp_"
    poll_max_attempts = 3
    deferrable = True  # a compile runs remotely for minutes; its queue slot is released meanwhile

    def __init__(
        self,
        config: CompileApiConfig,
        tasks: ExternalTaskService,
        fs: FSService,
    ) -> None:
        self._config = config
        self._tasks = tasks
        self._fs = fs
        self._local_endpoint: _CompileEndpoint | None = None
        self._memory_runner: MemoryCompileRunner | None = None
        self._lifecycle: CompileLifecycle | None = None
        self._scheduler: Any = None

    def configure_lifecycle(self, lifecycle: CompileLifecycle) -> None:
        """Install persistent configurations and recoverable full/incremental execution."""
        self._lifecycle = lifecycle

    @property
    def lifecycle(self) -> CompileLifecycle | None:
        return self._lifecycle

    def configure_memory_runner(
        self,
        vikingdb: Any = None,
        *,
        runtime_config_manager: Any = None,
        vlm_resolver=None,
    ) -> None:
        """Install the in-process memory-consolidation runner for `--skill memory`."""
        self._memory_runner = MemoryCompileRunner(
            self._fs,
            vikingdb=vikingdb,
            runtime_config_manager=runtime_config_manager,
            vlm_resolver=vlm_resolver,
        )

    @property
    def poll_interval_seconds(self) -> float:
        return self._endpoint().poll_interval_ms / 1000.0

    def serialization_key(self, payload: Mapping[str, Any]) -> str:
        return payload["to"]

    def configure_local_backend(self, base_url: str, gateway_token: str) -> None:
        if self._config.base_url:
            return
        self._local_endpoint = _CompileEndpoint(
            base_url=base_url.rstrip("/"),
            gateway_token=gateway_token,
            http_timeout_seconds=self._config.http_timeout_seconds,
            poll_interval_ms=self._config.poll_interval_ms,
            local=True,
        )

    def _endpoint(self) -> _CompileEndpoint:
        if self._config.base_url:
            return _CompileEndpoint(
                base_url=self._config.base_url,
                gateway_token=self._config.gateway_token,
                http_timeout_seconds=self._config.http_timeout_seconds,
                poll_interval_ms=self._config.poll_interval_ms,
            )
        if self._local_endpoint is not None:
            return self._local_endpoint
        raise UnavailableError("compile API", "compile_api.base_url is not configured")

    def _client(self) -> CompileAPIClient:
        return CompileAPIClient(self._endpoint())

    def capabilities(self, ctx: RequestContext) -> dict[str, Any]:
        try:
            endpoint = self._endpoint()
        except UnavailableError:
            return {"configured": False, "can_create": False, "reason_code": "NOT_CONFIGURED"}
        allowed = endpoint.local or bool(ctx.api_key)
        return {
            "configured": True,
            "can_create": allowed,
            "reason_code": None if allowed else "API_KEY_REQUIRED",
        }

    def configure_scheduler(self, scheduler: Any) -> None:
        """Install scheduling for saved configurations; execution remains available without it."""
        self._scheduler = scheduler

    async def _encrypt_private_args(
        self, account_id: str, private: dict[str, Any]
    ) -> dict[str, str]:
        """Encrypt private input subtrees; configuration state contains only their ciphertext."""
        try:
            encrypted = await self._tasks._credential_encryptor().encrypt(
                account_id, json.dumps(private, ensure_ascii=False).encode()
            )
        except Exception as exc:
            raise FailedPreconditionError("Cannot encrypt Compile configuration inputs") from exc
        return {"ciphertext": base64.b64encode(encrypted).decode("ascii")}

    async def _private_args(self, account_id: str, value: Mapping[str, Any]) -> dict[str, Any]:
        """Decrypt saved private inputs only for authenticated execution, never for public views."""
        if not value:
            return {}
        try:
            ciphertext = base64.b64decode(value["ciphertext"], validate=True)
            plaintext = await self._tasks._credential_encryptor().decrypt(account_id, ciphertext)
            decoded = json.loads(plaintext)
            if not isinstance(decoded, dict) or not isinstance(decoded.get("args"), dict):
                raise ValueError("Invalid private Compile inputs")
            return decoded
        except Exception as exc:
            raise FailedPreconditionError("Cannot decrypt Compile configuration inputs") from exc

    async def _configure_schedule(
        self, record: dict[str, Any], ctx: RequestContext, auto_update: bool, schedule: dict | None
    ) -> None:
        """Validate credentials and calculate the first future slot without submitting work."""
        from datetime import datetime

        from openviking.service.compile_scheduler import TZ, next_slot

        changed = auto_update != record["auto_update"] or schedule != record["update_schedule"]
        if auto_update:
            if schedule is None:
                raise InvalidArgumentError("update_schedule is required when auto_update is true")
            if self._scheduler is None or self._scheduler._expiry is None:
                raise FailedPreconditionError("Scheduled Compile requires a configured scheduler")
            record["execution_context"]["credential"] = await self._scheduler.save_credential(ctx)
            if changed or record["next_triggered_slot"] is None:
                record["next_triggered_slot"] = next_slot(schedule, datetime.now(TZ)).isoformat()
                record["last_triggered_slot"] = None
        else:
            record["execution_context"]["credential"] = None
            record["next_triggered_slot"] = None
        record["auto_update"] = auto_update
        record["update_schedule"] = schedule

    @staticmethod
    def _reject_nul(value: Any) -> None:
        if isinstance(value, str):
            if "\x00" in value:
                raise InvalidArgumentError("PostgreSQL Compile settings cannot contain U+0000")
        elif isinstance(value, Mapping):
            for key, item in value.items():
                CompileService._reject_nul(key)
                CompileService._reject_nul(item)
        elif isinstance(value, (list, tuple)):
            for item in value:
                CompileService._reject_nul(item)

    async def _settings(
        self,
        request: CompileInputs,
        ctx: RequestContext,
        owner_user_id: str,
        compile_name: str,
        updated_by: str | None = None,
        *,
        reuse_target: bool = False,
        reuse_sources: frozenset[str] = frozenset(),
        reuse_skill: bool = False,
    ) -> dict[str, Any]:
        """Save the caller's executor identity independently of scheduling."""
        if request.is_memory_mode:
            raise InvalidArgumentError("Persistent Compile does not support skill=memory")
        normalized = await self._normalize_request(
            request,
            ctx,
            reuse_target=reuse_target,
            reuse_sources=reuse_sources,
            reuse_skill=reuse_skill,
        )
        CompileLifecycle.validate_layout(normalized.to, normalized.from_)
        public, private = self._split_payload(normalized)
        control, runtime_args = split_control_args(public.get("args"))
        # Configuration ownership does not enter the Skill's execution arguments.
        runtime_args.pop("owner_user_id", None)
        schedule = control.get("update_schedule")
        if schedule is not None:
            schedule = parse_schedule(schedule, (ctx.account_id, owner_user_id, compile_name))
        public["args"] = runtime_args
        record = new_record(
            public,
            execution_context={
                "executor": {
                    "account_id": ctx.account_id,
                    "user_id": ctx.user.user_id,
                    "role": str(ctx.role),
                    "group_ids": list(ctx.group_ids),
                }
            },
        )
        if getattr(self._require_lifecycle().store, "dialect", None) == "postgresql":
            self._reject_nul((record, updated_by))
        if private:
            record["execution_context"]["private_args"] = await self._encrypt_private_args(
                ctx.account_id, private
            )
        await self._configure_schedule(
            record, ctx, control.get("auto_update", schedule is not None), schedule
        )
        return record

    async def create_compile_task(
        self, request: CompileCreateRequest, ctx: RequestContext
    ) -> dict[str, str]:
        """Save configuration and enqueue target tagging without executing Compile or snapshots."""
        _require_global_owner(request.args, ctx)
        lifecycle = self._require_lifecycle()
        compile_name = validate_compile_name(request.compile_name)
        owner_user_id = (request.args or {}).get("owner_user_id", ctx.user.user_id)
        record = await self._settings(request, ctx, owner_user_id, compile_name)

        async def prepare_target_and_schedule() -> None:
            await self._fs.ensure_compile_target(record["to"], ctx)
            if self._scheduler is not None:
                await self._scheduler.reschedule(
                    ctx.account_id, owner_user_id, compile_name, record, raise_on_error=True
                )

        await lifecycle.create_config(
            ctx.account_id,
            owner_user_id,
            compile_name,
            record,
            before_publish=prepare_target_and_schedule,
        )
        return {"compile_name": compile_name}

    async def create(
        self,
        request: CompileRequest,
        connection: Mapping[str, Any],
        ctx: RequestContext,
        idempotency_key: str | None = None,
        trigger: str = "manual",
        locked_record: dict[str, Any] | None = None,
        scheduled_slot: str | None = None,
    ) -> TaskRecord:
        """Execute frozen configuration inputs or a full request; scheduled callers share this path.

        ``locked_record`` is supplied only by the scheduler while it owns the configuration lock.
        Submission retries recover the original task and do not refresh its invocation timestamps.
        New executions require a search-visible target tag before task creation and enqueueing.
        """
        _require_global_owner(request.args, ctx)
        if trigger not in {"manual", "scheduled"}:
            raise InvalidArgumentError("Invalid Compile trigger")
        if request.is_memory_mode:
            if self._memory_runner is None:
                raise UnavailableError(
                    "memory compile", "memory consolidation runner is not configured"
                )
            return await self._memory_runner.create(
                target=request.to, instruction=request.instruction, ctx=ctx
            )
        compile_name = request.compile_name
        # A locked configuration owns its runs; the executor only supplies execution credentials.
        owner_user_id = (
            locked_record["execution_context"]["owner_user_id"]
            if locked_record is not None
            else (request.args or {}).get("owner_user_id", ctx.user.user_id)
        )
        if compile_name and locked_record is None:
            lifecycle = self._require_lifecycle()
            if (
                await lifecycle.get_config(ctx.account_id, owner_user_id, compile_name, fresh=True)
                is None
            ):
                raise NotFoundError(compile_name, "compile name")
            task = None
            try:
                async with lifecycle.edit_config(
                    ctx.account_id, owner_user_id, compile_name
                ) as record:
                    await lifecycle._fs._ensure_access(record["to"], ctx, action=AclAction.WRITE)
                    task = await self.create(
                        request,
                        connection=connection,
                        ctx=ctx,
                        idempotency_key=idempotency_key,
                        trigger=trigger,
                        locked_record=record,
                        scheduled_slot=scheduled_slot,
                    )
            except (AGFSInternalError, ValueError) as exc:
                if task is None or task.error == ENQUEUE_FAILURE or not _lost_state_lease(exc):
                    raise
                logger.info(
                    "queued compile task state lease lost; retaining accepted task task_id=%s name_hash=%s error_type=%s",
                    task.task_id,
                    short_hash(str(compile_name)),
                    type(exc).__name__,
                    extra={"error_type": type(exc).__name__},
                )
            return task
        if compile_name:
            record = locked_record
            inputs = CompileInputs.model_validate(
                {key: record[key] for key in ("from", "to", "skill", "instruction", "args")}
            )
            submitted, submitted_private = {"compile_name": compile_name}, {}
            # Omitted and explicit self owners share a retry identity.
            if owner_user_id != ctx.user.user_id:
                submitted["args"] = {"owner_user_id": owner_user_id}
            for key in (request.args or {}).keys() - {"owner_user_id"}:
                inputs.args = {**(inputs.args or {}), key: request.args[key]}
                submitted.setdefault("args", {})[key] = request.args[key]
        else:
            record = None
            inputs = self._normalize_request_uris(request, ctx)
            if inputs.args and "owner_user_id" in inputs.args:
                args = dict(inputs.args)
                args.pop("owner_user_id")
                inputs = inputs.model_copy(update={"args": args or None})
            submitted, submitted_private = self._split_payload(inputs)

        # Task storage and retries are owner-scoped. Filesystem admission uses the caller below.
        task_ctx = ctx
        task_connection = {**connection, "role": str(ctx.role), "group_ids": list(ctx.group_ids)}
        if owner_user_id != ctx.user.user_id:
            task_ctx = RequestContext(
                user=UserIdentifier(ctx.account_id, owner_user_id), role=Role.USER
            )
            task_connection.update(
                executor_user_id=ctx.user.user_id, task_owner_user_id=owner_user_id
            )
        if idempotency_key:
            if task_ctx is not ctx:
                submitted["executor_user_id"] = ctx.user.user_id
            existing = await self._tasks.recover_submission(
                self.task_type, submitted, submitted_private, task_ctx, idempotency_key
            )
            if existing is not None:
                if compile_name:
                    await self._require_lifecycle().record_queued(
                        existing, locked_record=locked_record, executor_user_id=ctx.user.user_id
                    )
                return existing
        endpoint = self._endpoint()
        if not endpoint.local and not str(connection.get("api_key") or "").strip():
            raise UnauthenticatedError("Compile requires a forwardable OpenViking API key")
        normalized = await self._normalize_request(inputs, ctx)
        assert normalized.to is not None
        CompileLifecycle.validate_layout(normalized.to, normalized.from_)
        payload, private_payload = self._split_payload(normalized)
        payload["compile"] = {"trigger": trigger}
        if trigger == "scheduled":
            payload["compile"]["scheduled_slot"] = scheduled_slot
        if record is not None:
            private_payload = await self._private_args(
                ctx.account_id, record["execution_context"].get("private_args") or {}
            )
            payload["compile"].update(
                compile_name=compile_name,
                owner_user_id=record["execution_context"]["owner_user_id"],
                auto_update=record["auto_update"],
                update_schedule=record["update_schedule"],
                input_signature=execution_signature(record),
            )

        async def record_created(task: TaskRecord) -> None:
            await self._require_lifecycle().record_queued(
                task, locked_record=locked_record, executor_user_id=ctx.user.user_id
            )

        await self._fs.ensure_compile_target(normalized.to, ctx)
        if (normalized.args or {}).get("resume_from"):
            # Refused here, before a task exists, so the caller sees it as an invalid request.
            problem = await compile_graph.resume_source_problem(
                normalized.args["resume_from"], ctx.account_id, ctx.user.user_id
            )
            if problem:
                raise InvalidArgumentError(problem)
        await self._check_runtime_scripts(normalized, connection, ctx, trigger)
        # Private task state retains the authenticated executor for asynchronous filesystem access.
        return await self._tasks.create(
            self.task_type,
            resource_id=", ".join(normalized.from_),
            payload=payload,
            private_payload=private_payload,
            connection=task_connection,
            ctx=task_ctx,
            idempotency_key=idempotency_key,
            submission_payload=submitted if idempotency_key else None,
            submission_private_payload=submitted_private
            if idempotency_key or compile_name
            else None,
            on_task_created=record_created if compile_name else None,
            retry_enqueue=trigger == "scheduled",
        )

    async def on_start(self, task: TaskRecord) -> str | ExternalTaskSnapshot | None:
        if self._lifecycle is None:
            return "proceed"
        return await self._lifecycle.on_start(task)

    async def on_finish(
        self,
        task: TaskRecord,
        snapshot: ExternalTaskSnapshot,
    ) -> ExternalTaskSnapshot:
        """Finalize local output and skip archival after a Runtime session 404."""
        session_id = task.auth.get("external_task_id")
        if compile_graph.is_graph_handle(str(session_id or "")):
            await self._finish_graph(str(session_id), task, snapshot)
        elif (
            session_id
            and snapshot.status in _TERMINAL_STATUSES
            and task.meta.get("compile_runtime_http_status") != 404
        ):
            try:
                await self._client().archive(
                    session_id,
                    connection={
                        **(task.auth.get("openviking_connection") or {}),
                        "account_id": task.account_id,
                    },
                    args=self._merge_args(
                        task.meta.get("request"), task.auth.get("external_request_private")
                    ),
                )
            except ExternalTaskError as exc:
                logger.info(
                    "compile session archive failed session_hash=%s error_code=%s",
                    short_hash(str(session_id)),
                    exc.code,
                    extra={"degraded": True},
                )
        if self._lifecycle is None:
            return snapshot
        return await self._lifecycle.on_finish(task, snapshot)

    async def _finish_graph(self, handle: str, task: TaskRecord, snapshot: ExternalTaskSnapshot) -> None:
        """Drop the staged files and node records of a graph that reached a terminal state.

        A failed graph keeps them, for the retention period, so that a later compile can be
        resumed from it; the next graph of the user removes them once they are too old.
        """
        graph = self._graph(
            handle[len(compile_graph.GRAPH_HANDLE):],
            task.meta.get("request"),
            {**(task.auth.get("openviking_connection") or {}), "account_id": task.account_id},
        )
        if graph is None or snapshot.status not in _TERMINAL_STATUSES or snapshot.status == "failed":
            return
        try:
            await graph.remove_staging()
            await graph.clear()
        except Exception as exc:
            logger.warning("Compile graph cleanup failed error_type=%s", type(exc).__name__, extra={"degraded": True})

    @staticmethod
    def submission_meta(_external_task_id: str) -> dict[str, Any]:
        return {}

    async def submit(
        self,
        ov_task_id: str,
        payload: Mapping[str, Any],
        private_payload: Mapping[str, Any],
        connection: Mapping[str, Any],
    ) -> str:
        request_payload = dict(payload)
        request_payload.pop("compile", None)
        args = self._merge_args(payload, private_payload)
        changes = None
        if self._lifecycle is not None:
            changes = await self._lifecycle.runtime_changes(
                payload,
                str(connection.get("account_id") or ""),
                ov_task_id,
                user_id=str(
                    connection.get("task_owner_user_id") or connection.get("user_id") or ""
                ),
            )
        runs_scripts = await self._runtime_runs_scripts(connection)
        graph = await self._start_graph(payload, connection, ov_task_id, changes, runs_scripts)
        if graph is not None:
            return graph
        if changes is not None:
            args = {**(args or {}), "changes": changes}
        # The Skill is told whether this run can execute commands. The Runtime repeats in the
        # task's parameters the fact it acts on, since it decides which tools exist.
        args = {**(args or {}), "shell": runs_scripts}
        request_payload["args"] = args
        accepted = await self._client().create(
            {"task_type": self.task_type, "payload": request_payload},
            connection=connection,
            idempotency_key=ov_task_id,
        )
        return accepted.session_id

    async def get(
        self,
        external_task_id: str,
        connection: Mapping[str, Any],
        *,
        payload: Mapping[str, Any] | None = None,
        private_payload: Mapping[str, Any] | None = None,
    ) -> ExternalTaskSnapshot:
        """Query Runtime using args from the task's persisted public and private payloads.

        A compile graph has no session of its own: polling it settles the node sessions
        that ended, expands the next stage and dispatches the nodes that became ready.
        """
        if compile_graph.is_graph_handle(external_task_id):
            return await self._advance_graph(external_task_id, connection, payload, private_payload)
        return self._snapshot(
            await self._client().get(
                external_task_id,
                connection=connection,
                args=self._merge_args(payload, private_payload),
            )
        )

    async def cancel(
        self,
        external_task_id: str,
        connection: Mapping[str, Any],
        *,
        payload: Mapping[str, Any] | None = None,
        private_payload: Mapping[str, Any] | None = None,
    ) -> ExternalTaskSnapshot:
        """Cancel Runtime work using the original task payloads, including restored secrets."""
        if compile_graph.is_graph_handle(external_task_id):
            return await self._cancel_graph(external_task_id, connection, payload, private_payload)
        return self._snapshot(
            await self._client().cancel(
                external_task_id,
                connection=connection,
                args=self._merge_args(payload, private_payload),
            )
        )

    def _graph(
        self,
        task_id: str,
        payload: Mapping[str, Any] | None,
        connection: Mapping[str, Any],
        changes: Mapping[str, Any] | None = None,
    ) -> compile_graph.CompileGraph | None:
        """The compile graph of a task, or None when this compile must not run as one.

        Only the Skill packaged with this kernel runs as a graph: its scripts are what the
        kernel runs between the nodes. A memory compile, a custom Skill, or a deployment
        without node storage keeps the single-session path.
        """
        if self._lifecycle is None or not payload or not compile_graph.uses_packaged_skill(str(payload.get("skill", ""))):
            return None
        account_id = str(connection.get("account_id") or "")
        user_id = str(connection.get("task_owner_user_id") or connection.get("user_id") or "")
        request = dict(payload)
        if changes is not None:
            request["changes"] = changes
        return compile_graph.CompileGraph(
            fs=self._fs._viking_fs,
            store=self._lifecycle.store,
            account_id=account_id,
            task_id=task_id,
            user_id=user_id,
            ctx=RequestContext(
                user=UserIdentifier(account_id=account_id, user_id=user_id),
                role=Role.parse(connection.get("role", Role.USER)),
                group_ids=tuple(connection.get("group_ids") or ()),
                bypass_acl=False,
            ),
            request=request,
            scripts_dir=SYSTEM_ASSETS_DIR / "compile" / "example-skills" / "llm-wiki" / "scripts",
            concurrency=self._config.graph_concurrency,
            token_budget=compile_graph.token_budget_of(request.get("args"), self._config.graph_token_budget),
            retention_seconds=self._config.graph_retry_retention_seconds,
        )

    async def _start_graph(
        self,
        payload: Mapping[str, Any],
        connection: Mapping[str, Any],
        task_id: str,
        changes: Mapping[str, Any] | None,
        runs_scripts: bool,
    ) -> str | None:
        if not self._config.graph_enabled:
            return None
        graph = self._graph(task_id, payload, connection, changes)
        if graph is None:
            return None
        if not runs_scripts:
            # Every node of the graph runs the Skill's scripts. An executor without a shell
            # gets one session, which follows the Skill's procedure for a run without a shell.
            return None
        try:
            resume_from = (payload.get("args") or {}).get("resume_from")
            if resume_from:
                await graph.adopt(str(resume_from))
            await graph.start()
        except compile_graph.GraphUnavailable as exc:
            if (payload.get("args") or {}).get("resume_from"):
                raise InvalidArgumentError(str(exc)) from exc
            logger.warning("Compile graph is off for this deployment: %s", exc)
            return None
        return compile_graph.graph_handle(task_id)

    async def _runtime_runs_scripts(self, connection: Mapping[str, Any]) -> bool:
        """Whether the Runtime can run a Skill's scripts.

        A Runtime that does not answer the capability query is assumed to run them: the
        managed-agent runtime always has a shell, and it predates the query. The answer only
        selects between two ways to run the same compile, so any failure to get it is logged
        and treated as an answer.
        """
        try:
            capabilities = await self._client().get_capabilities(connection)
        except ExternalTaskError as exc:
            logger.info("Compile runtime capabilities unavailable error_code=%s", exc.code)
            return True
        except Exception as exc:
            logger.info(
                "Compile runtime capabilities unavailable error_type=%s",
                type(exc).__name__,
                extra={"degraded": True},
            )
            return True
        return not (isinstance(capabilities, dict) and capabilities.get("exec_enabled") is False)

    async def _check_runtime_scripts(
        self,
        request: CompileInputs,
        connection: Mapping[str, Any],
        ctx: RequestContext,
        trigger: str,
    ) -> None:
        """Refuse, before a task exists, what a Runtime without a shell cannot do well.

        Where the Runtime cannot run the packaged Skill's scripts, the compile is one session
        that reads and writes every file through the agent's tools. Such a session cannot
        continue a failed compile graph. It also covers a large corpus poorly, so a manual
        compile whose source directories hold at least ``no_shell_confirm_files`` files is
        refused until the caller confirms it with ``args.confirm_no_shell``. A scheduled run
        has nobody to ask and simply proceeds.
        """
        if not compile_graph.uses_packaged_skill(request.skill):
            return
        args = request.args or {}
        if args.get("resume_from"):
            if not self._config.graph_enabled:
                raise InvalidArgumentError("args.resume_from needs compile_api.graph_enabled")
        if args.get("confirm_no_shell") or (trigger != "manual" and not args.get("resume_from")):
            return
        if await self._runtime_runs_scripts(connection):
            return
        if args.get("resume_from"):
            raise InvalidArgumentError(
                "args.resume_from needs a Compile Runtime that can run the Skill's scripts"
            )
        threshold = self._config.no_shell_confirm_files
        if threshold <= 0:
            return
        count = await self._count_source_files(request.from_, ctx, threshold)
        if count < threshold:
            return
        raise FailedPreconditionError(
            f"This compile reads at least {count} source files and the Compile Runtime cannot run the "
            "Skill's scripts, so the result may be poor. Enable script execution for the Compile "
            "Runtime (for the built-in VikingBot, set bot.sandbox.backends.direct.allow_compile_exec "
            "to true or select a sandbox backend) and compile again, or send the request again with "
            "args.confirm_no_shell set to true to compile without scripts.",
            details={
                "reason": "confirm_no_shell",
                "file_count": count,
                "threshold": threshold,
                "skill": request.skill,
            },
        )

    async def _count_source_files(self, sources: list[str], ctx: RequestContext, stop_at: int) -> int:
        """Files under the source directories, counted only until ``stop_at`` of them are found."""
        count = 0
        for uri in sources:
            offset = 0
            while count < stop_at:
                page = await self._fs.tree(uri, ctx=ctx, node_limit=500, level_limit=None, offset=offset)
                count += sum(
                    1 for entry in page.entries if isinstance(entry, dict) and not entry.get("isDir")
                )
                offset += len(page.entries)
                if not page.has_more or not page.entries:
                    break
        return count

    async def _advance_graph(
        self,
        handle: str,
        connection: Mapping[str, Any],
        payload: Mapping[str, Any] | None,
        private_payload: Mapping[str, Any] | None,
    ) -> ExternalTaskSnapshot:
        graph = self._graph(handle[len(compile_graph.GRAPH_HANDLE):], payload, connection)
        if graph is None:
            return ExternalTaskSnapshot(status="failed", error_code="COMPILE_GRAPH_UNAVAILABLE", error_message="The compile graph cannot be resumed for this task")
        client, args = self._client(), self._merge_args(payload, private_payload)

        async def get_session(session_id: str) -> dict:
            status = self._snapshot(await client.get(session_id, connection=connection, args=args))
            return {"status": status.status, "meta": status.meta, "error_code": status.error_code, "error_message": status.error_message}

        async def create_session(request: dict, key: str) -> str:
            return (await client.create(request, connection=connection, idempotency_key=key)).session_id

        async def archive_session(session_id: str) -> None:
            await client.archive(session_id, connection=connection, args=args)

        try:
            return ExternalTaskSnapshot(**await graph.advance(
                get_session=get_session, create_session=create_session, archive_session=archive_session
            ))
        except compile_graph.GraphFailed as exc:
            return ExternalTaskSnapshot(status="failed", error_code="COMPILE_NODE_FAILED", error_message=str(exc))

    async def _cancel_graph(
        self,
        handle: str,
        connection: Mapping[str, Any],
        payload: Mapping[str, Any] | None,
        private_payload: Mapping[str, Any] | None,
    ) -> ExternalTaskSnapshot:
        graph = self._graph(handle[len(compile_graph.GRAPH_HANDLE):], payload, connection)
        if graph is not None:
            args = self._merge_args(payload, private_payload)
            for session_id in await graph.running_sessions():
                try:
                    await self._client().cancel(session_id, connection=connection, args=args)
                except ExternalTaskError as exc:
                    logger.info("Compile node session cancel failed error_code=%s", exc.code, extra={"degraded": True})
            await graph.cancel()
        return ExternalTaskSnapshot(status="cancelled")

    async def on_cancel(
        self,
        task: TaskRecord,
        *,
        external_task_id: str | None,
        payload: Mapping[str, Any],
        private_payload: Mapping[str, Any],
        connection: Mapping[str, Any],
        failure: Exception | None,
    ) -> ExternalTaskCancellation:
        """Recover an uncertain Compile submission, then stop its Runtime session."""
        outcome = (
            ExternalTaskSnapshot(
                status="failed",
                error_code=getattr(failure, "code", None) or "INTERNAL",
                error_message=str(failure) or type(failure).__name__,
            )
            if failure is not None
            else ExternalTaskSnapshot(status="cancelled")
        )
        rejected = (
            task.stage == "submitting"
            and isinstance(failure, ExternalTaskError)
            and not isinstance(failure, ExternalTaskRetryExhaustedError)
            and not failure.transient
            and failure.code
            in {
                "INVALID_ARGUMENT",
                "NOT_FOUND",
                "PERMISSION_DENIED",
                "UNAUTHENTICATED",
                "OperationConflict",
            }
        )
        if external_task_id is None and (task.stage in {None, "queued"} or rejected):
            return ExternalTaskCancellation(None, outcome)
        if external_task_id is None:
            external_task_id = await self.submit(
                task.task_id,
                payload,
                private_payload,
                connection,
            )
        snapshot = await self.cancel(
            external_task_id,
            connection,
            payload=payload,
            private_payload=private_payload,
        )
        return ExternalTaskCancellation(
            external_task_id,
            snapshot,
            terminal_snapshot=outcome if failure is not None else None,
        )

    # ---------- saved configurations and run history ----------

    def _require_lifecycle(self) -> CompileLifecycle:
        if self._lifecycle is None:
            raise UnavailableError("compile settings", "Compile lifecycle is not configured")
        return self._lifecycle

    async def _configuration(
        self,
        compile_name: str,
        ctx: RequestContext,
        action: AclAction | None = AclAction.READ,
        owner_user_id: str | None = None,
    ) -> dict[str, Any]:
        """Load the selected owner's config. An action of None checks ownership scope only."""
        compile_name = validate_compile_name(compile_name)
        lifecycle = self._require_lifecycle()
        record = await lifecycle.get_config(
            ctx.account_id,
            ctx.user.user_id if owner_user_id is None else owner_user_id,
            compile_name,
        )
        if record is None:
            raise NotFoundError(compile_name, "compile configuration")
        if action is not None:
            await lifecycle._fs._ensure_access(record["to"], ctx, action=action)
        return record

    @staticmethod
    def _config_view(compile_name: str, record: Mapping[str, Any]) -> dict[str, Any]:
        """Expose configuration inputs and invocation/slot times without private execution context."""
        fields = (
            "from",
            "to",
            "skill",
            "instruction",
            "args",
            "auto_update",
            "update_schedule",
            "task_first_create_time",
            "last_run_time",
            "last_triggered_slot",
            "next_triggered_slot",
        )
        return {"compile_name": compile_name, **{key: record[key] for key in fields}}

    async def get_config(self, compile_name: str, ctx: RequestContext) -> dict[str, Any]:
        return self._config_view(
            compile_name, await self._configuration(compile_name, ctx, action=None)
        )

    async def update_config(self, body: CompileConfigUpdate, ctx: RequestContext) -> dict[str, Any]:
        """Replace mutable settings; only the owner or the saved executor may update it."""
        from copy import deepcopy

        _require_global_owner(body.args, ctx)
        owner_user_id = (body.args or {}).get("owner_user_id", ctx.user.user_id)
        configuration = await self._configuration(
            body.compile_name,
            ctx,
            action=None,
            owner_user_id=owner_user_id,
        )
        owner_user_id = configuration["execution_context"]["owner_user_id"]

        lifecycle = self._require_lifecycle()
        async with lifecycle.edit_config(
            ctx.account_id, owner_user_id, body.compile_name
        ) as record:
            locked_executor = record["execution_context"].get("executor") or {}
            if not (
                record["execution_context"].get("owner_user_id") == ctx.user.user_id
                or (
                    locked_executor.get("account_id") == ctx.account_id
                    and locked_executor.get("user_id") == ctx.user.user_id
                )
            ):
                raise PermissionDeniedError(
                    "Only the configuration owner or its saved executor can update it"
                )

            if body.to is None:
                body = body.model_copy(update={"to": record["to"]})

            normalized = self._normalize_request_uris(body, ctx)
            target = normalized.to
            target_unchanged = target == record["to"]
            saved_sources = set(record["from"])
            reuse_sources = frozenset(saved_sources.intersection(normalized.from_))
            reuse_skill = normalized.skill == record["skill"]

            args = dict(body.args or {})
            if {"auto_update", "update_schedule"}.intersection(args):
                raise InvalidArgumentError(
                    "Use top-level scheduling fields when updating a configuration"
                )
            args.update(
                auto_update=body.auto_update,
                update_schedule=body.update_schedule or record["update_schedule"],
            )
            inputs = CompileInputs.model_validate(
                {
                    "from": body.from_,
                    "to": target,
                    "skill": body.skill,
                    "instruction": body.instruction,
                    "args": args,
                }
            )
            replacement = await self._settings(
                inputs,
                ctx,
                owner_user_id,
                body.compile_name,
                updated_by=body.updated_by,
                reuse_target=target_unchanged,
                reuse_sources=reuse_sources,
                reuse_skill=reuse_skill,
            )
            if not target_unchanged:
                await self._fs.ensure_compile_target(replacement["to"], ctx)

            replacement = deepcopy(replacement)
            replacement["updated_by"] = (
                ctx.user.user_id if body.updated_by is None else body.updated_by
            )
            replacement["execution_context"]["owner_user_id"] = owner_user_id
            old_private = await self._private_args(
                ctx.account_id, record["execution_context"].get("private_args") or {}
            )
            new_private = await self._private_args(
                ctx.account_id, replacement["execution_context"].get("private_args") or {}
            )
            retained = dict(new_private.get("args") or {})
            for key, value in (old_private.get("args") or {}).items():
                if key in retained:
                    continue
                if key in record["args"] and replacement["args"].get(key) != record["args"][key]:
                    if key in replacement["args"]:
                        raise InvalidArgumentError(
                            f"Changing args.{key} requires resubmitting its private fields"
                        )
                    continue
                retained[key] = value
            merged_private = {"args": retained} if retained else {}
            if merged_private == old_private:
                replacement["execution_context"]["private_args"] = record["execution_context"].get(
                    "private_args"
                )
            elif merged_private:
                replacement["execution_context"]["private_args"] = await self._encrypt_private_args(
                    ctx.account_id, merged_private
                )
            else:
                replacement["execution_context"].pop("private_args", None)
            for field in ("task_first_create_time", "last_run_time"):
                replacement[field] = record[field]
            if (record["auto_update"], record["update_schedule"]) == (
                replacement["auto_update"],
                replacement["update_schedule"],
            ):
                for field in ("last_triggered_slot", "next_triggered_slot"):
                    replacement[field] = record[field]
            # A new output directory invalidates the old target's incremental baseline.
            replacement["progress"] = {} if target != record["to"] else record["progress"]
            if self._scheduler is not None:
                await self._scheduler.reschedule(
                    ctx.account_id,
                    owner_user_id,
                    body.compile_name,
                    replacement,
                    raise_on_error=True,
                )
            record.clear()
            record.update(replacement)
        return self._config_view(body.compile_name, record)

    async def list_configs(
        self,
        ctx: RequestContext,
        limit: int,
        cursor: str | None,
        scope: str = "user",
        compile_name: str | None = None,
    ) -> dict[str, Any]:
        """Page configurations by owner within the caller's account. Account scope requires ADMIN."""
        if scope not in {"user", "account"}:
            raise InvalidArgumentError("scope must be user or account")
        if scope == "account" and ctx.role != Role.ADMIN:
            raise PermissionDeniedError("Account Compile listing requires ADMIN")
        if compile_name is not None:
            compile_name = validate_compile_name(compile_name)
        if cursor is not None:
            if scope == "user":
                cursor = validate_compile_name(cursor)
            elif ":" not in cursor:
                raise InvalidArgumentError("Account Compile cursor must include an owner")
        lifecycle = self._require_lifecycle()
        items = []
        async for _, name, record in lifecycle.store.list_configs(
            ctx.account_id,
            user_id=ctx.user.user_id if scope == "user" else None,
            cursor=cursor,
            compile_name=compile_name,
            limit=limit + 1,
        ):
            context = record["execution_context"]
            items.append(
                {
                    **self._config_view(name, record),
                    "owner_user_id": context["owner_user_id"],
                    "executor_user_id": (context.get("executor") or {}).get("user_id"),
                    "updated_by": record.get("updated_by"),
                }
            )
            if len(items) > limit:
                break
        page = items[:limit]
        next_cursor = None
        if len(items) > limit:
            next_cursor = page[-1]["compile_name"]
            if scope == "account":
                next_cursor += ":" + page[-1]["owner_user_id"]
        # shortcut: time ordering is page-local, use time cursors when global ordering is required.
        page.sort(
            key=lambda item: (item["last_run_time"] is not None, item["last_run_time"]),
            reverse=True,
        )
        return {
            "configs": page,
            "next_cursor": next_cursor,
        }

    async def list_runs(
        self, compile_name: str, ctx: RequestContext, limit: int, cursor: str | None
    ) -> dict[str, Any]:
        """Page the caller's run history."""
        runs = await self._require_lifecycle().store.list_runs(
            ctx.account_id, ctx.user.user_id, compile_name, cursor=cursor, limit=limit + 1
        )
        page = runs[:limit]
        return {"runs": page, "next_cursor": page[-1]["task_id"] if len(runs) > limit else None}

    async def get_run(self, compile_name: str, task_id: str, ctx: RequestContext) -> dict[str, Any]:
        """Return the caller's frozen run, raising NotFoundError when the run is absent."""
        run = await self._require_lifecycle().get_run(
            ctx.account_id, ctx.user.user_id, compile_name, task_id
        )
        if run is None:
            raise NotFoundError(task_id, "compile run")
        return run

    async def run_outputs(
        self,
        compile_name: str,
        task_id: str,
        ctx: RequestContext,
        *,
        limit: int,
        cursor: str | None,
    ) -> dict[str, Any]:
        """Page authorized run outputs with each file's latest commit, or null for no history."""
        run = await self.get_run(compile_name, task_id, ctx)
        start, finish = run["meta"]["start_snapshot"], run["meta"]["finish_snapshot"]
        if not start or not finish:
            return {"outputs": [], "next_cursor": None}
        fs = self._require_lifecycle()._fs
        changes = await fs.diff_paths(dirs=[run["params"]["to"]], base=start, head=finish, ctx=ctx)
        outputs = [
            {"uri": item["uri"], "snapshot_id": finish, "change_type": item["change_type"]}
            for item in sorted(changes, key=lambda item: item["uri"])
            if item["change_type"] != "deleted"
            and is_versioned(item["uri"])
            and (not cursor or item["uri"] > cursor)
        ]
        allowed = await fs._can_access_many([item["uri"] for item in outputs], ctx)
        outputs = [item for item in outputs if allowed.get(item["uri"], False)]
        page = outputs[:limit]

        async def fill_latest_snapshot(item: dict[str, Any]) -> None:
            """Set an output's latest commit in place, using None for no history; errors propagate."""
            history = await fs.log(ctx=ctx, paths=[item["uri"]], limit=1)
            item["latest_snapshot_id"] = history[0]["oid"] if history else None

        await bounded_map(page, fill_latest_snapshot, concurrency=8)
        return {"outputs": page, "next_cursor": page[-1]["uri"] if len(outputs) > limit else None}

    @staticmethod
    def _merge_args(
        payload: Mapping[str, Any] | None,
        private_payload: Mapping[str, Any] | None,
    ) -> dict[str, Any] | None:
        """Recombine saved args without mutation, or return None when absent.

        Private values take precedence. The result can contain credentials and
        is only for Runtime request bodies, never logs or public task metadata.
        """
        public_args = (payload or {}).get("args")
        private_args = (private_payload or {}).get("args")
        if not isinstance(public_args, dict) and not isinstance(private_args, dict):
            return None
        return {
            **(public_args if isinstance(public_args, dict) else {}),
            **(private_args if isinstance(private_args, dict) else {}),
        }

    def _normalize_request_uris(
        self, request: CompileInputs | CompileRequest, ctx: RequestContext
    ) -> CompileInputs | CompileRequest:
        """Resolve identity-bound URIs and sanitize target whitespace before checks or persistence."""
        sources = list(
            dict.fromkeys(
                validate_request_viking_uri(
                    resolve_path_variables(source), ctx, field_name=f"from[{index}]"
                ).rstrip("/")
                for index, source in enumerate(request.from_)
            )
        )
        for source in sources:
            if classify_uri(source).is_system:
                raise InvalidArgumentError("Compile source must not be in the system namespace")
        skill = request.skill.removesuffix("/SKILL.md")
        skill = validate_request_viking_uri(
            resolve_path_variables(skill), ctx, field_name="skill"
        ).rstrip("/")
        if not classify_uri(skill).is_skill_root:
            raise InvalidArgumentError(
                "The input skill is not in a supported location. "
                "Select a Skill directory or its SKILL.md, "
                "e.g. viking://user/<user_id>/skills/<skill_name>."
            )
        target = normalize_storage_target_uri(
            validate_request_viking_uri(resolve_path_variables(request.to), ctx, field_name="to")
        )
        self._validate_target(target)
        return request.model_copy(update={"from_": sources, "to": target, "skill": skill})

    async def _normalize_request(
        self,
        request: CompileInputs | CompileRequest,
        ctx: RequestContext,
        *,
        reuse_target: bool = False,
        reuse_sources: frozenset[str] = frozenset(),
        reuse_skill: bool = False,
    ) -> CompileInputs | CompileRequest:
        """Validate inputs; reuse flags skip persisted from/to/skill probes."""
        request = self._normalize_request_uris(request, ctx)
        if len(request.from_) > _MAX_SOURCE_DIRECTORIES:
            raise InvalidArgumentError(
                f"Compile --from supports at most {_MAX_SOURCE_DIRECTORIES} distinct source directories. "
                "Move the source directories into the same folder and use that folder's URI for --from."
            )
        assert request.to is not None
        parts = uri_parts(request.to)
        if parts[:1] == ["user"] and parts[2:4] == ["memories", "experiences"]:
            raise InvalidArgumentError(
                "Compile target must not be inside the user memories/experiences subtree"
            )
        if {"viking://resources", "viking://user"}.intersection(request.from_):
            raise InvalidArgumentError(
                "Compile --from rejects viking://resources and viking://user. Use a "
                "subdirectory such as viking://resources/test or viking://user/default/resources."
            )
        for uri in request.from_:
            if uri in reuse_sources:
                continue
            try:
                stat = await self._fs.stat(uri, ctx)
            except NotFoundError as exc:
                raise NotFoundError(
                    uri,
                    "compile source directory",
                    reason=(
                        "The source directory is not found. "
                        "Update the Compile configuration's source directories before retrying."
                    ),
                ) from exc
            if not stat.get("isDir"):
                raise InvalidArgumentError(f"Compile source must be a directory: {uri}")
        if not reuse_skill:
            skill_stat = await self._fs.stat(request.skill, ctx)
            if not skill_stat.get("isDir"):
                raise InvalidArgumentError("skill must resolve to a Skill directory or SKILL.md")
            skill_file = await self._fs.stat(f"{request.skill}/SKILL.md", ctx)
            if skill_file.get("isDir"):
                raise InvalidArgumentError("Skill directory must contain a SKILL.md file")
        if not reuse_target:
            await self._fs.ensure_write_access(request.to, ctx)
            try:
                target_stat = await self._fs.stat(request.to, ctx)
            except NotFoundError:
                pass
            else:
                if not target_stat.get("isDir"):
                    raise InvalidArgumentError("Compile target must be a directory")
        return request

    @staticmethod
    def _validate_target(target: str) -> None:
        classification = classify_uri(target)
        parts = uri_parts(target)
        if classification.is_system:
            raise InvalidArgumentError("Compile target must not be in the system namespace")
        if classification.context_type == "skill":
            if (
                not classification.is_skill_namespace
                or classification.scope not in {"user", "agent"}
                or (classification.scope == "agent" and parts != ["agent", "skills"])
            ):
                raise InvalidArgumentError(
                    "Compile Skill target must be a supported skills namespace"
                )
            return
        if classification.context_type not in {"resource", "memory"}:
            raise InvalidArgumentError(
                "Compile target must be a resource, memory, or skills directory"
            )
        if classification.context_type == "memory":
            if (
                classification.content_index is None
                or len(parts) <= classification.content_index + 1
            ):
                raise InvalidArgumentError("Compile target must be inside a memory type directory")
        elif parts == ["resources"] or (
            classification.content_index is not None
            and len(parts) <= classification.content_index + 1
        ):
            raise InvalidArgumentError("Compile target must be inside a resource directory")

    @staticmethod
    def _split_payload(
        request: CompileInputs | CompileRequest,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        payload = request.model_dump(
            mode="json", by_alias=True, exclude_none=True, exclude={"compile_name"}
        )
        args = payload.get("args")
        if not isinstance(args, dict):
            return payload, {}
        public_args = sanitize_task_result(args)
        private_args = {
            key: value
            for key, value in args.items()
            if key not in public_args or value != public_args[key]
        }
        if not private_args:
            return payload, {}
        if public_args:
            payload["args"] = public_args
        else:
            payload.pop("args", None)
        return payload, {"args": private_args}

    @staticmethod
    def _snapshot(task: CompileSessionStatus) -> ExternalTaskSnapshot:
        status = (task.status or "").strip().lower()
        if not status:
            normalized_stage = task.stage.strip().lower().replace(" ", "")
            if "cancelled" in normalized_stage or "canceled" in normalized_stage:
                status = "cancelled"
            elif task.error is not None or any(
                marker in normalized_stage for marker in ("failed", "error")
            ):
                status = "failed"
            elif any(
                marker in normalized_stage
                for marker in ("completed", "succeeded", "success", "finished")
            ):
                status = "completed"
            else:
                status = "running"
        if status in _ACTIVE_STATUSES:
            status = "running"
        elif status == "cancelling":
            pass
        elif status not in _TERMINAL_STATUSES:
            raise ExternalTaskError(
                "INVALID_RESPONSE",
                f"Unknown Compile task status: {status}",
                transient=False,
            )

        if isinstance(task.error, CompileErrorInfo):
            error_code = task.error.code
            error_message = task.error.message
        elif task.error:
            error_code = "UNKNOWN"
            error_message = str(task.error)
        else:
            error_code = None
            error_message = None
        return ExternalTaskSnapshot(
            status=status,
            stage=task.stage,
            result=task.result,
            meta={
                key: value
                for key, value in task.meta.items()
                if key != "compile_runtime_http_status"
            },
            error_code=error_code,
            error_message=error_message,
        )


__all__ = [
    "CompileAPIClient",
    "CompileConfigUpdate",
    "CompileCreateRequest",
    "CompileInputs",
    "CompileRequest",
    "CompileService",
    "CompileSessionAccepted",
    "CompileSessionStatus",
]
