# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import ipaddress
from typing import Annotated, Literal
from urllib.parse import urlsplit

from aiohttp.helpers import is_ip_address
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    ValidationInfo,
    field_validator,
    model_validator,
)

from openviking.core.peer_id import normalize_peer_id

ProtocolName = Literal["anthropic", "chat", "responses"]
KEY_PLACEHOLDER = "{api_key}"
# Largest integer JSON readers, Studio included, hold exactly.
JSON_INT_MAX = 2**53


NAT64 = ipaddress.ip_network("64:ff9b::/96")


def routable(host: str) -> bool:
    """Whether an IP address is globally routable; ValueError for a host name. An IPv6
    address that carries an IPv4 one (mapped, NAT64, 6to4, Teredo) is judged by that."""
    address = ipaddress.ip_address(host)
    if address.version == 6:
        address = (
            address.ipv4_mapped
            or (ipaddress.IPv4Address(int(address) & 0xFFFFFFFF) if address in NAT64 else None)
            or address.sixtofour
            or (address.teredo or (None, None))[1]
            or address
        )
    return address.is_global and not address.is_multicast


def egress_problem(url: str) -> str | None:
    """Why upstream_egress "public" refuses ``url`` before any lookup, or None: on saving
    and again on connecting."""
    parsed = urlsplit(url)
    if parsed.scheme != "https":
        return "must use https"
    host = parsed.hostname or ""
    try:
        if not routable(host):
            return "must not name a private, loopback or reserved address"
    except ValueError:
        # The HTTP client connects to short and decimal IPv4 forms (127.1, 2130706433)
        # without a lookup; a host name is checked against its DNS answer on connecting.
        if is_ip_address(host):
            return "must not name a private, loopback or reserved address"
    return None


def validation_detail(error: ValidationError) -> str:
    """Each problem with the field it concerns, without echoing submitted values."""
    return "; ".join(
        ".".join(map(str, item["loc"])) + ": " + item["msg"] if item["loc"] else item["msg"]
        for item in error.errors(include_input=False, include_context=False)
    )


def host_validation_detail(error: ValidationError, schema: type[BaseModel], location: str) -> str:
    """Report only a schema field; unknown names and dictionary keys may contain credentials."""
    path = error.errors(include_input=False, include_context=False)[0]["loc"]
    if path and path[0] in schema.model_fields:
        location += "." + path[0]
    return "Invalid field at " + location


class CaptureReset(BaseModel):
    session: str = Field(min_length=1, max_length=128)
    protocol: ProtocolName


class Policy(BaseModel):
    # Session roots keep a copy as JSON, so numbers must be finite and integers exact there.
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    name: str = "Default"
    recall: bool = True
    profile: bool = True
    # The user's soul.md, their standing instructions to the model, added whole.
    soul: bool = True
    profile_max_tokens: int = Field(default=4000, ge=0, le=32000)
    capture: bool = True
    context_types: list[str] = Field(default_factory=lambda: ["memory", "resource", "skill"])
    quotas: dict[str, Annotated[int, Field(ge=0, le=JSON_INT_MAX)]] = Field(default_factory=dict)
    max_tokens: int = Field(default=1600, ge=64, le=32000)
    session_max_tokens: int = Field(default=30000, ge=0, le=JSON_INT_MAX)
    score_threshold: float = Field(default=0.35, ge=0, le=1)
    recall_timeout: float = Field(default=2, gt=0, le=30)
    query_max_chars: int = Field(default=8000, ge=3, le=32000)
    # "actor" keeps recall to the user's own and the request peer's memories. OpenViking tools
    # default to the same; the model can still search every peer.
    recall_peer_scope: Literal["all", "actor"] = "all"
    # Start each turn's reply with a summary of what OpenViking injected; the model never sees it.
    show_recall: bool = False
    commit_tokens: int = Field(default=100000, ge=1, le=JSON_INT_MAX)
    keep_recent_messages: int = Field(default=10, ge=0, le=1000)
    # Memory types OpenViking extracts from saved conversations: None means every enabled
    # type, an empty list none.
    capture_memory_types: list[str] | None = None
    idle_seconds: float = Field(default=1800, ge=1)
    compaction: bool = True
    compaction_threshold: float = Field(default=0.9, ge=0.5, le=0.98)
    summary_max_tokens: int = Field(default=8000, ge=1000, le=32000)
    # Fallback when the upstream lists no window for the model; 1M is assumed when unset.
    context_window: int | None = Field(default=None, ge=1024, le=JSON_INT_MAX)
    gateway_tools: bool = True
    # Offer only the MCP tools the catalog marks read-only (readOnlyHint, not destructiveHint).
    tools_read_only: bool = False
    # MCP tool names; tools the server adds later stay enabled.
    disabled_tools: list[str] = Field(default_factory=list)
    # None means no limit, as in an agent harness's own tool loop.
    tool_max_rounds: int | None = Field(default=None, ge=1, le=JSON_INT_MAX)
    tool_timeout_seconds: float = Field(default=30, gt=0, le=120)
    tool_result_bytes: int = Field(default=65536, ge=1024, le=1048576)
    tool_total_seconds: float | None = Field(default=None, gt=0)
    tool_total_tokens: int | None = Field(default=None, ge=1024, le=JSON_INT_MAX)
    show_tool_calls: bool = True
    # Experimental: the model starts fresh context windows itself (needs gateway tools).
    agent_windows: bool = False
    window_soft_ratio: float = Field(default=0.7, ge=0.3, le=0.95)
    window_hard_ratio: float = Field(default=0.85, ge=0.4, le=0.97)
    # Registered secrets reach the model only as references, typed new tokens are enrolled,
    # and references in client tool-call arguments are unsealed; a request or reply that
    # cannot be sealed fails. The current profile's value applies, also to earlier sessions,
    # and X-OpenViking-Context cannot set it.
    seal_secrets: bool = False
    # With seal_secrets: also enroll new tokens from tool results and blocks the client
    # attached to user messages, in every turn. Read like seal_secrets; the header cannot set it.
    enroll_tool_secrets: bool = False
    # Clients may override the other fields per conversation with X-OpenViking-Context.
    client_overrides: bool = True

    @model_validator(mode="before")
    @classmethod
    def drop_storage_metadata(cls, value):
        """Accept a policy as the management store returns it.

        ``id`` and ``revision`` are storage metadata, not settings; saved
        policies and the copies frozen into session roots carry them.
        """
        if isinstance(value, dict):
            return {key: item for key, item in value.items() if key not in {"id", "revision"}}
        return value

    @model_validator(mode="after")
    def check_window_ratios(self):
        if self.window_soft_ratio >= self.window_hard_ratio:
            raise ValueError("window_soft_ratio must be below window_hard_ratio")
        return self


class ModelPrice(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    input: float = Field(ge=0)
    output: float = Field(ge=0)
    cache_read: float | None = Field(default=None, ge=0)
    cache_write: float | None = Field(default=None, ge=0)


class Upstream(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str
    protocol: ProtocolName
    base_url: str
    append_endpoint_path: bool = True
    # Full address of the model list; None derives it from base_url.
    models_url: str | None = None
    api_key: str = ""
    key_header: Literal["authorization", "api-key", "x-api-key"] = "authorization"
    auth_mode: Literal["managed", "passthrough"] = "managed"
    headers: dict[str, str] = Field(default_factory=dict)
    models: list[str] = Field(default_factory=list)
    aliases: dict[str, str] = Field(default_factory=dict)
    priority: int = 0
    enabled: bool = True
    failover: bool = False
    # Also serve models ``models`` does not name, when no upstream names them.
    accept_unlisted: bool = False
    vendor: Literal["generic", "anthropic", "openai", "deepseek", "ark", "byteplus"] = "generic"
    allow_gateway_tools: bool = True
    # Send back the reasoning a client dropped from replies the gateway relayed.
    # None follows the vendor: on for DeepSeek, Ark and BytePlus, off otherwise.
    replay_reasoning: bool | None = None
    coding_plan: bool = False
    allow_coding_plan: bool = False
    cache_min_tokens: int = Field(default=1024, ge=0)
    context_windows: dict[str, int] = Field(default_factory=dict)
    prices: dict[str, ModelPrice] = Field(default_factory=dict)
    currency: str = Field(default="", max_length=16)

    @field_validator("prices")
    @classmethod
    def validate_prices(cls, value: dict[str, ModelPrice]) -> dict[str, ModelPrice]:
        if any(not name.strip() for name in value):
            raise ValueError("price model names must not be empty")
        return value

    @field_validator("context_windows")
    @classmethod
    def validate_windows(cls, value: dict[str, int]) -> dict[str, int]:
        if any(size < 1024 for size in value.values()):
            raise ValueError("model context windows must be at least 1024 tokens")
        return value

    @field_validator("base_url", "models_url")
    @classmethod
    def validate_url(cls, value: str | None, info: ValidationInfo) -> str | None:
        if value is None:
            return None
        parsed = urlsplit(value)
        if (
            parsed.scheme not in {"http", "https"}
            or not parsed.hostname
            or parsed.username
            or parsed.password
            or "#" in value
        ):
            raise ValueError("expected an HTTP(S) upstream URL without credentials or fragment")
        rest = value.replace(KEY_PLACEHOLDER, "")
        if "{" in rest or "}" in rest or "{" in parsed.netloc:
            raise ValueError(
                f"{info.field_name} may only use the {KEY_PLACEHOLDER} placeholder, outside the host"
            )
        if info.field_name == "models_url":
            return value
        base, mark, query = value.partition("?")
        return base.rstrip("/") + mark + query

    @model_validator(mode="after")
    def validate_protocol_base(self):
        if (
            self.append_endpoint_path
            and self.protocol == "anthropic"
            and urlsplit(self.base_url).path.endswith("/v1")
        ):
            raise ValueError(
                "Anthropic base_url must not end in /v1; the gateway appends /v1/messages"
            )
        return self

    def egress_problem(self) -> str | None:
        """Why upstream_egress "public" refuses an address the upstream names, or None."""
        for field in ("base_url", "models_url"):
            if (url := getattr(self, field)) and (problem := egress_problem(url)):
                return f"{field} {problem}"
        return None

    @field_validator("headers")
    @classmethod
    def validate_headers(cls, value: dict[str, str]) -> dict[str, str]:
        for key, item in value.items():
            if (
                "\r" in key + item
                or "\n" in key + item
                or key.lower() in {"host", "content-length", "transfer-encoding", "connection"}
            ):
                raise ValueError("invalid upstream header")
        return value


HostUpstreamId = Annotated[str, Field(pattern=r"^[A-Za-z0-9._:-]{1,128}$")]


class DraftHostUpstream(Upstream):
    """A credentialed upstream the trusted host may check before assigning a routing id."""

    id: HostUpstreamId | None = None
    name: str = ""
    auth_mode: Literal["managed"] = "managed"
    api_key: str = Field(min_length=1, max_length=1024, pattern=r"^[!-~]+$", repr=False)

    @field_validator("base_url", "models_url")
    @classmethod
    def validate_ascii_url(cls, value: str | None, info: ValidationInfo) -> str | None:
        if value is not None and not value.isascii():
            raise ValueError(f"{info.field_name} must be ASCII")
        return value


class HostUpstream(DraftHostUpstream):
    """A request's routing candidates each require a stable id."""

    id: HostUpstreamId


class UpstreamTestRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    model: str | None = Field(default=None, min_length=1, max_length=256)


class HostUpstreamCheck(UpstreamTestRequest):
    upstream: DraftHostUpstream


class KeyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str
    openviking_key: str = ""
    user_id: str | None = None
    policy_id: str
    upstream_ids: list[str] = Field(min_length=1)
    models: list[str] = Field(default_factory=list)
    # The peer requests use when they send no X-OpenViking-Actor-Peer header.
    default_peer_id: str | None = None

    @field_validator("default_peer_id")
    @classmethod
    def validate_default_peer_id(cls, value: str | None) -> str | None:
        # The rule OpenViking applies to a message's peer_id; blank means none.
        return normalize_peer_id(value)
