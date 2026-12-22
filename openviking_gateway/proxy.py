# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""HTTP routing, forwarding and response observation for one gateway request."""

import asyncio
import json
import logging
import re
import time
import uuid
from typing import NamedTuple
from urllib.parse import quote, unquote_plus

import aiohttp
import async_timeout
import orjson
from fastapi import HTTPException
from fastapi.responses import Response, StreamingResponse
from pydantic import ValidationError

from openviking.core.peer_id import normalize_peer_id
from openviking.observability.log_safety import short_hash

from .billing import UpstreamBilling
from .client import PEER_HEADER
from .kernel import Budget
from .models import KEY_PLACEHOLDER, Policy, validation_detail
from .observe import GatewayError, RequestRecord, degrade, elapsed_ms, error_code
from .protocols import HEARTBEAT_SECONDS, SSEDecoder, heartbeat, parse_body, session_id
from .sealing import (
    SealError,
    Unsealer,
    UnsealRelay,
    defines_tools,
    inbound,
    seal_failure,
    unseal_failure,
    with_note,
)
from .storage import digest
from .tool_executor import ToolExecutor
from .tool_loop import HiddenToolLoop, ToolLoopError
from .tool_protocols import ResponseCapture, stream_failure, tool_protocol
from .tool_protocols.common import SummaryError
from .tool_protocols.responses import without_notice_references
from .vendors import ARK_VENDORS, apply_vendor

logger = logging.getLogger(__name__)
HOP_HEADERS = {
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
}
PATH_PROTOCOL = {
    "/v1/messages": "anthropic",
    "/v1/messages/count_tokens": "anthropic",
    "/v1/chat/completions": "chat",
    "/v1/responses": "responses",
    "/v1/interactions": "interactions",
}
PREFIX_HEADER = "X-OpenViking-Session-Prefix"
# Well inside what OpenViking accepts as a session id; the gateway adds "-<uuid hex>".
SESSION_PREFIX = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,31}")
# Each bookkeeping step after a reply gets this long; the record is written either way.
BOOKKEEPING_SECONDS = 30
PRIMARY_PATH = {
    "anthropic": "/v1/messages",
    "chat": "/v1/chat/completions",
    "responses": "/v1/responses",
    "interactions": "/v1/interactions",
}
# Calls on one stored reply; its id is the next path segment.
ITEM_PREFIX = {"/v1/responses/": "responses", "/v1/interactions/": "interactions"}


async def open_upstream(http, method, url, wait, total=None, **kwargs):
    """Start a model call that waits at most ``wait`` seconds at a time on the upstream.

    The reply must start within ``wait`` (connecting, sending the body and receiving the
    headers), and its body may then pause for at most ``wait`` between reads, so a reply that
    keeps arriving is never cut. ``total``, when given, also bounds the whole call.
    """
    # aiohttp's sock_read covers the headers and every body read but starts only after the
    # request body is written; the outer bound covers connecting and sending the body.
    timeout = aiohttp.ClientTimeout(total=total, sock_read=wait)
    async with async_timeout.timeout(wait):
        return await http.request(method, url, timeout=timeout, **kwargs)


def upstream_failure(error):
    """The model-route error for a failed upstream call; never the exception's own text."""
    # aiohttp's ServerTimeoutError is a ClientError too: the timeout check comes first.
    if isinstance(error, asyncio.TimeoutError):
        return GatewayError("upstream_timeout", "Model upstream did not answer in time")
    if isinstance(error, aiohttp.ClientConnectorError):
        return GatewayError("upstream_unreachable", "Model upstream is unreachable")
    return GatewayError("upstream_disconnected", "Model upstream closed the connection")


def tool_failure(error):
    """A tool-loop failure as the loop reports it; a transport error gets its fixed detail."""
    if isinstance(error, ToolLoopError):
        return error
    failure = upstream_failure(error)
    return ToolLoopError(
        failure.detail["detail"], failure.status_code, code=failure.detail["reason"]
    )


def announced_id(events):
    """The reply ID a stored reply's stream announces first; its capture reads one only at the end."""
    replies = (e.get("response") or e.get("interaction") for e in events)
    return next((reply.get("id") or "" for reply in replies if isinstance(reply, dict)), "")


def provider_error(event):
    """The part of a stream event that reports the provider's own error, or None."""
    if event.get("type") == "response.failed":
        return event.get("response") or event
    interaction = event.get("interaction")
    if isinstance(interaction, dict) and interaction.get("status") == "failed":
        return interaction
    if event.get("type") == "error" or isinstance(event.get("error"), dict):
        return event
    return None


class _ClosingStreamingResponse(StreamingResponse):
    """A stream that runs ``cleanup`` however it ends, the client leaving included."""

    def __init__(self, content, *, cleanup, close_upstream=None, **kwargs):
        super().__init__(content, **kwargs)
        self._close_upstream = close_upstream
        self._cleanup = cleanup

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            try:
                if self._close_upstream:
                    self._close_upstream()
            finally:
                try:
                    if close := getattr(self.body_iterator, "aclose", None):
                        await close()
                finally:
                    await self._cleanup()


class _FinishingResponse(Response):
    """A reply that runs ``cleanup`` once it was sent, or failed to be."""

    def __init__(self, content, *, cleanup, **kwargs):
        super().__init__(content, **kwargs)
        self._cleanup = cleanup

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            await self._cleanup()


def filtered_headers(headers, request=False):
    blocked = HOP_HEADERS | {
        part.strip().lower() for part in headers.get("connection", "").split(",")
    }
    if request:
        blocked |= {
            "host",
            "content-length",
            "authorization",
            "x-api-key",
            "cookie",
            "accept-encoding",
        }
    # Neither a client nor a provider may set the gateway's own headers on the other side.
    return {
        k: v
        for k, v in headers.items()
        if k.lower() not in blocked and not k.lower().startswith("x-openviking-")
    }


def query_names(pairs):
    return {unquote_plus(pair.partition("=")[0]) for pair in pairs}


def upstream_url(upstream, path, query="", version="/v1"):
    """The upstream address for a client path; ``{api_key}`` stays unfilled.

    ``version`` is the path prefix the client used, which an Interactions upstream gets too.
    """
    base, _, stored = upstream["base_url"].partition("?")
    base = base.rstrip("/")
    if not upstream.get("append_endpoint_path", True):
        primary = PRIMARY_PATH[upstream["protocol"]]
        if path != primary and not path.startswith(primary + "/"):
            raise GatewayError(
                "upstream_endpoint_mismatch",
                f"This upstream is an exact endpoint for {primary} only",
            )
        path = path[len(primary) :]
    elif upstream["protocol"] == "interactions":
        path = version + path.removeprefix("/v1")
    elif upstream["protocol"] != "anthropic":
        path = path.removeprefix("/v1")
    pairs = [pair for pair in stored.split("&") if pair]
    names = query_names(pairs)
    pairs += [pair for pair in query.split("&") if pair and not query_names([pair]) & names]
    return base + path + ("?" + "&".join(pairs) if pairs else "")


def upstream_key(upstream, incoming):
    key = (
        upstream.get("api_key", "")
        if upstream.get("auth_mode") != "passthrough"
        else incoming.get("x-openviking-upstream-key", "")
    )
    if key.startswith("sk-ant-oat"):
        raise GatewayError(
            "oauth_credential_unsupported",
            "Claude subscription OAuth credentials are not supported; use an API key",
        )
    if not key:
        raise GatewayError("upstream_key_missing", "Upstream API key is missing")
    return key


def context_error(detail, status=400, reason="context_override_invalid"):
    """An ``X-OpenViking-Context`` error, in the management API's ``{reason, detail}`` shape."""
    return GatewayError(reason, detail, status=status)


# Profile limits on what one request may spend; None, where allowed, means no limit.
LOWER_ONLY_LIMITS = (
    "tool_max_rounds",
    "tool_timeout_seconds",
    "tool_result_bytes",
    "tool_total_seconds",
    "tool_total_tokens",
    "recall_timeout",
)


def context_override(policy, header):
    """The stored policy with the fields of an ``X-OpenViking-Context`` header applied."""
    if not policy.get("client_overrides", True):
        raise context_error(
            "This key's context profile does not accept X-OpenViking-Context.",
            403,
            "context_override_not_allowed",
        )
    try:
        override = json.loads(header)
    except (ValueError, RecursionError):
        raise context_error("X-OpenViking-Context is not valid JSON")
    if not isinstance(override, dict):
        raise context_error("X-OpenViking-Context must be a JSON object")
    # The profile's name and its switches are not per-conversation settings; sealing
    # is a deployment's choice that a client must not turn off.
    if blocked := override.keys() & {
        "name",
        "client_overrides",
        "seal_secrets",
        "enroll_tool_secrets",
    }:
        raise context_error("X-OpenViking-Context cannot set " + ", ".join(sorted(blocked)))
    try:
        merged = Policy.model_validate({**policy, **override})
        saved = Policy.model_validate(policy)
    except ValidationError as error:
        raise context_error(validation_detail(error))
    # Tool access only narrows: the header cannot offer a tool the profile withholds.
    merged.gateway_tools = merged.gateway_tools and saved.gateway_tools
    merged.disabled_tools = list(dict.fromkeys([*saved.disabled_tools, *merged.disabled_tools]))
    # So do limits: the header can lower them, never raise or remove (null) the profile's.
    for name in LOWER_ONLY_LIMITS:
        limit, value = getattr(saved, name), getattr(merged, name)
        if limit is not None:
            setattr(merged, name, limit if value is None else min(value, limit))
    return {**policy, **merged.model_dump()}, sorted(override)


def request_peer(headers, credential):
    """The peer of an ``X-OpenViking-Actor-Peer`` header, else the key's default peer.

    A blank header falls back to the default, so a client cannot drop a key's peer.
    """
    header = headers.get(PEER_HEADER)
    try:
        peer = normalize_peer_id(header)
    except ValueError:
        raise context_error(
            PEER_HEADER + " must be one path segment of letters, digits, '_', '.', '-' "
            "and at most one '@'.",
            reason="peer_invalid",
        ) from None
    return peer or credential.get("default_peer_id")


def session_prefix(headers):
    """The ``X-OpenViking-Session-Prefix`` header, else None; a blank one is no prefix."""
    prefix = (headers.get(PREFIX_HEADER) or "").strip()
    if prefix and not SESSION_PREFIX.fullmatch(prefix):
        raise context_error(
            PREFIX_HEADER + " must be 1 to 32 letters, digits, '_' and '-', "
            "starting with a letter or digit.",
            reason="session_prefix_invalid",
        )
    return prefix or None


def fill_key(url, key):
    return url.replace(KEY_PLACEHOLDER, quote(key, safe=""))


def upstream_headers(upstream, incoming):
    headers = filtered_headers(incoming, request=True)
    if upstream["protocol"] == "interactions":
        # Google's clients send the gateway key here.
        headers = {k: v for k, v in headers.items() if k.lower() != "x-goog-api-key"}
    headers.update(upstream.get("headers", {}))
    key = upstream_key(upstream, incoming)
    name = upstream.get("key_header", "authorization")
    # Drop configured copies of the auth headers set below.
    if KEY_PLACEHOLDER in upstream.get("base_url", ""):
        own, auth = {"authorization", "x-api-key", "api-key"}, {}
    elif name == "authorization":
        own, auth = {"authorization"}, {"Authorization": "Bearer " + key}
        # Anthropic-compatible services accept either header; some require Bearer.
        if upstream["protocol"] == "anthropic":
            own, auth = own | {"x-api-key"}, {**auth, "x-api-key": key}
    else:
        own, auth = {"authorization", name}, {name: key}
    headers = {k: v for k, v in headers.items() if k.lower() not in own}
    headers.update(auth)
    headers["accept-encoding"] = "identity"
    return headers


def check_coding_plan(upstream):
    if upstream.get("coding_plan") and not upstream.get("allow_coding_plan"):
        raise GatewayError(
            "coding_plan_disabled", "Coding Plan upstreams are disabled; configure a model API key"
        )


OVERDUE_CODES = {"AccountOverdueError", "OperationDenied.ServiceOverdue", "InvalidSubscription"}


def failed_status(status, body=None):
    """Provider failures that allow another upstream, before any client response starts."""
    return (
        status in {402, 429}
        or 500 <= status < 600
        or (status == 403 and error_code(body) in OVERDUE_CODES)
    )


def failover_target(upstream):
    return (
        upstream.get("auth_mode") != "passthrough"
        and bool(upstream.get("api_key"))
        and not (upstream.get("coding_plan") and not upstream.get("allow_coding_plan"))
    )


def matches(upstream, protocol, model):
    return (
        upstream.get("enabled", True)
        and (
            upstream["protocol"] == protocol
            if protocol
            else upstream.get("append_endpoint_path", True)
        )
        and (
            not model
            or not upstream.get("models")
            or model in upstream["models"]
            or model in upstream.get("aliases", {})
        )
    )


def continuation_seal_failure(error):
    failure = seal_failure(error)
    return ToolLoopError(
        failure.detail["detail"], failure.status_code, code=failure.detail["reason"]
    )


class Binding(NamedTuple):
    policy: dict | None
    # Disabled ones included; callers skip them.
    upstreams: list[dict]
    # Empty allows every model.
    models: list[str]


async def default_policy(management, config, account):
    """Use the account's default profile, or the deployment's when none is stored."""
    policy = await management.get(account, "policies", "default")
    return policy or config.default_profile.model_dump()


async def resolve_binding(management, config, credential):
    """The context profile, upstreams and models a credential's requests use."""
    account = credential["account"]
    upstreams = await management.list(account, "upstreams")
    if credential.get("source") == "openviking":
        # An OpenViking key stores no binding: it uses the account's defaults.
        return Binding(
            await default_policy(management, config, account),
            upstreams or [{**u.model_dump(), "id": i} for i, u in config.default_upstreams.items()],
            [],
        )
    return Binding(
        await management.get(account, "policies", credential["policy_id"]),
        [u for u in upstreams if u["id"] in credential["upstream_ids"]],
        credential["models"],
    )


class ProxyRequest:
    # Set from the current profile once routed; ``secrets`` seals for this request.
    sealing, secrets = False, None
    # The record of the stored reply this request continues.
    parent = None
    # Whether its own reply's record was decided, and the record until it is written.
    settled, unwritten = False, None
    # Whether the kernel was asked to enhance the request, and its hidden tool loop.
    followed, loop = False, None
    # Whether the upstream continues another reply than the one the client named.
    rewired = False

    def __init__(self, app, request, path, credential, record=None):
        self.app, self.request, self.credential = app, request, credential
        self.config, self.store, self.management = (
            app.state.config,
            app.state.store,
            app.state.management,
        )
        self.path = "/" + path
        for prefix in ("/api/v3/", "/api/compatible/v1/"):
            if self.path.startswith(prefix):
                self.path = "/v1/" + self.path.removeprefix(prefix)
                break
        self.version = "/v1"
        if self.path.startswith("/v1beta/"):
            # Google serves Interactions under two versions; the upstream gets the client's.
            self.version, self.path = "/v1beta", "/v1/" + self.path.removeprefix("/v1beta/")
        self.protocol = PATH_PROTOCOL.get(self.path)
        # The protocol of a call on one stored reply.
        self.item = next((p for k, p in ITEM_PREFIX.items() if self.path.startswith(k)), None)
        self.prepared = None
        self.peer = None
        self.record = record or RequestRecord(app, request)
        # The record under construction: what the request writes however it ends.
        self.metrics = self.record.metrics
        self.metrics.setdefault("kind", "passthrough")
        self.billing = UpstreamBilling(self.metrics)
        self.model_call = None
        self.started = None

    async def run(self):
        if self.request.headers.get("upgrade", "").lower() == "websocket":
            self.record.fail(426, "websocket_unsupported")
            return Response(status_code=426, headers={"Upgrade": "HTTP/1.1"})
        raw = bytearray()
        with self.record.stage("read"):
            async for chunk in self.request.stream():
                raw.extend(chunk)
                if len(raw) > self.config.max_body_bytes:
                    raise GatewayError("body_too_large", "Request exceeds configured body limit")
            self.raw = bytes(raw)
            self.body = await asyncio.to_thread(parse_body, self.raw) if raw else None
        if isinstance(self.body, dict):
            self.metrics["stream"] = bool(self.body.get("stream"))
        original, original_raw = self.body, self.raw
        with self.record.stage("route"):
            await self.route()
        # Only a model call may fail over; every other path is forwarded once.
        self.call_kind = (
            "model"
            if self.request.method == "POST" and self.path in PRIMARY_PATH.values()
            else "passthrough"
        )
        kept = {}
        while True:
            with self.record.stage("prepare"):
                await self.prepare()
            # A replay reports zero recalls; the tool loop merges prepared.metrics again.
            if self.prepared:
                for name in ("recall_count", "recall_ms"):
                    kept[name] = kept.get(name, 0) + self.prepared.metrics.get(name, 0)
                self.prepared.metrics.update(kept)
            self.record.merge(kept)
            if self.body != original:
                self.raw = await asyncio.to_thread(orjson.dumps, self.body)
            self.target = self.url(self.upstream)
            self.headers = upstream_headers(self.upstream, self.request.headers)
            if self.raw:
                self.headers.setdefault("content-type", "application/json")
            if self.started is None:
                self.started = time.monotonic()
                self.metrics["added_ms"] = elapsed_ms(self.record.started)
            self.record.attempted = True
            self.model_call = self.begin_call(
                self.call_kind, self.upstream, self.body, self.headers
            )
            self.response, failure, retry = None, None, False
            rest = self.fallbacks(self.upstream)
            try:
                self.response = await open_upstream(
                    self.app.state.http,
                    self.request.method,
                    self.target,
                    self.config.upstream_timeout_seconds,
                    data=self.raw or None,
                    headers=self.headers,
                    allow_redirects=False,
                )
                if rest:
                    # read() caches the body, so a 403 that does not qualify is relayed as is.
                    stream = "text/event-stream" in self.response.headers.get("content-type", "")
                    content = None
                    if self.response.status == 403 and not stream:
                        content = await self.response.read()
                    retry = failed_status(self.response.status, content)
            except asyncio.CancelledError:
                self.billing.end(self.model_call, error="client_disconnected")
                raise
            except (aiohttp.ClientError, asyncio.TimeoutError) as error:
                failure = upstream_failure(error)
                # Once a status has arrived, a broken body read is that status's failure.
                retry = self.response is None and failure.detail["reason"] != "upstream_timeout"
            if not (rest and retry):
                if failure:
                    status = None
                    if self.response is not None:
                        status = self.response.status
                        self.response.close()
                    self.billing.end(self.model_call, status=status, error=failure.detail["reason"])
                    self.metrics["duration_ms"] = elapsed_ms(self.started)
                    raise failure from None
                break
            status = self.response.status if self.response is not None else None
            reason = failure.detail["reason"] if failure else "upstream_error"
            self.billing.end(self.model_call, status=status, error=reason)
            if self.response is not None:
                self.response.close()
            self.record_failover(self.upstream, status, reason)
            self.candidates, self.upstream = rest, rest[0]
            self.body, self.raw = original, original_raw
        self.metrics.update(
            status=self.response.status,
            upstream_status=self.response.status,
            upstream_ttfb_ms=elapsed_ms(self.started),
            upstream_id=self.upstream["id"],
        )
        self.capture = ResponseCapture(self.protocol or self.upstream["protocol"])
        # Only the tool loop rewrites a reply, so the recall notice and the client's own
        # parent id go through it too.
        if (
            self.prepared
            and (self.prepared.tools_active or self.prepared.reply_lead or self.rewired)
            and self.response.status < 300
            and not self.path.endswith("count_tokens")
        ):
            return await self.tool_response()
        # Elsewhere a sealed request's client tool calls are unsealed on the way through.
        # On Interactions an agent or an earlier turn may hold tools the request does not show.
        relay = None
        if (
            self.sealing
            and (self.protocol == "interactions" or defines_tools(self.body))
            and self.protocol
            and self.response.status < 300
            and not self.path.endswith("count_tokens")
        ):
            relay = UnsealRelay(Unsealer(self.secrets), self.protocol)
        return await self.observe_response(relay)

    async def route(self):
        routing = self.body
        if routing is None and self.raw:
            # Unsafe numbers/duplicate keys can still be forwarded byte for byte;
            # the model ACL must also apply on this uncommon fallback path.
            try:
                routing = json.loads(self.raw)
            except (ValueError, RecursionError):
                pass
        self.model = routing.get("model", "") if isinstance(routing, dict) else ""
        if self.protocol == "interactions" and isinstance(routing, dict):
            # An agent request names no model; keys and upstreams list the agent instead.
            self.model = self.model or routing.get("agent") or ""
        binding = await resolve_binding(self.management, self.config, self.credential)
        # Calls on a stored response are pinned to its upstream and carry no model.
        if binding.models and self.raw and not self.item:
            if self.request.headers.get("content-encoding", "identity").lower() != "identity":
                raise GatewayError(
                    "compressed_body_unsupported", "Compressed request bodies are not supported"
                )
            if not self.model or not isinstance(self.model, str):
                raise GatewayError("model_missing", "Request model is missing")
        if binding.models and self.model and self.model not in binding.models:
            raise GatewayError("model_not_allowed", "Model is not allowed by this key")
        self.metrics["model"] = self.model
        self.policy = binding.policy
        # The header is checked on every request that carries it, enhanced or not.
        header = self.request.headers.get("x-openviking-context")
        if header is not None and self.policy:
            self.policy, self.metrics["context_override"] = context_override(self.policy, header)
        # Like the context header, a peer is checked on every request, enhanced or not.
        self.peer = request_peer(self.request.headers, self.credential)
        if self.peer:
            self.metrics["peer"] = self.peer
        # Checked on every request too, though only a conversation's first capture keeps it.
        self.session_prefix = session_prefix(self.request.headers)
        self.upstreams = binding.upstreams
        # A host in front of the gateway may pick the upstream, but only an allowed one.
        url = self.request.headers.get("x-openviking-upstream-url")
        if url is not None:
            self.upstreams = [u for u in self.upstreams if u["base_url"] == url.rstrip("/")]
            if not self.upstreams:
                raise GatewayError("upstream_url_not_allowed", "Upstream URL is not allowed")
        # A stored response is pinned below; its protocol's exact endpoint may hold it.
        candidates = sorted(
            [
                u
                for u in self.upstreams
                if matches(u, self.protocol, self.model)
                or (self.item and matches(u, self.item, self.model))
            ],
            key=lambda u: (-u["priority"], u["id"]),
        )
        if not candidates:
            raise GatewayError(
                "no_matching_upstream", "No allowed upstream matches this protocol and model"
            )
        self.upstream = candidates[0]
        previous = ""
        if self.protocol and self.request.method == "POST" and isinstance(routing, dict):
            previous = tool_protocol(self.protocol).parent_id(routing)
        if previous:
            self.parent = await self.management.get(
                self.credential["account"], "responses", self.record_key(previous)
            )
            self.metrics["chain"] = "hit" if self.parent else "miss"
            pinned = self.parent and next(
                (u for u in candidates if u["id"] == self.parent["upstream_id"]), None
            )
            if pinned:
                # A chain lives on the upstream that holds it: no other candidate, so no failover.
                candidates, self.upstream = [pinned], pinned
        if self.item:
            mapping = await self.management.get(
                self.credential["account"], "responses", self.record_key(self.path.split("/")[3])
            )
            if not mapping:
                raise GatewayError("response_unknown", "Unknown response for this key")
            self.upstream = next(
                (u for u in self.upstreams if u["id"] == mapping["upstream_id"]), None
            )
            if not self.upstream or not self.upstream.get("enabled", True):
                raise GatewayError(
                    "response_upstream_disallowed", "Response upstream is no longer allowed"
                )
        # Pinned upstream selection in the kernel is restricted to allowed models.
        self.candidates = candidates
        # A missing client key fails before the request freezes a session or calls OpenViking.
        # A conversation may stay pinned to a candidate with its own key; url() checks that one.
        if all(u.get("auth_mode") == "passthrough" for u in candidates):
            upstream_key(self.upstream, self.request.headers)

    def record_key(self, response_id):
        """Where a stored reply's record is kept: another key does not resolve the id."""
        return digest(self.credential["id"] + response_id)

    def fallbacks(self, current):
        if not current.get("failover") or self.call_kind != "model":
            return []
        return [
            upstream
            for upstream in self.candidates
            if upstream["id"] != current["id"] and failover_target(upstream)
        ]

    def record_failover(self, upstream, status, reason, *, kind=None):
        entry = {"upstream_id": upstream["id"], "status": status, "reason": reason}
        if kind:
            entry["kind"] = kind
        self.metrics.setdefault("failover", []).append(entry)

    async def prepare(self):
        # Read from the current profile, never the session's copy; the context header
        # cannot set it.
        self.sealing = bool(self.policy and self.policy.get("seal_secrets"))
        temporary, replaced = [], False
        if self.protocol == "responses" and self.body:
            self.body = without_notice_references(self.body)
        if self.sealing:
            self.secrets = self.secrets or self.app.state.sealer.session(
                self.credential, self.metrics
            )
            original = self.body
            self.body, temporary = await inbound(
                self.secrets,
                self.body,
                self.raw,
                dict(self.request.headers),
                self.protocol,
                self.path,
                tool_output=bool(self.policy.get("enroll_tool_secrets")),
            )
            # Sealing copies only a body it changed.
            replaced = self.body is not original
        adapter = tool_protocol(self.protocol) if self.protocol else None
        self.followed = bool(
            adapter
            and self.body
            and adapter.enhanced_supported(self.body)
            and (not adapter.parent_id(self.body) or (self.parent or {}).get("session"))
            and not self.request.headers.get("content-encoding")
        )
        if self.followed:
            if not self.policy:
                raise GatewayError("policy_unavailable", "Context policy is unavailable")
            self.body, self.prepared, metrics = await self.app.state.kernel.enhance(
                self.body,
                self.protocol,
                dict(self.request.headers),
                self.credential,
                self.upstream,
                self.policy,
                self.path.endswith("count_tokens"),
                self.candidates,
                self.summarize,
                peer=self.peer,
                session_prefix=self.session_prefix,
                budget=Budget(self.config.prepare_timeout_seconds),
                sealed=self.sealing,
                temporary=temporary,
                parent=self.parent,
            )
            self.record.merge(metrics)
            if self.prepared:
                self.upstream = self.prepared.upstream
        if (temporary or replaced) and (not self.prepared or self.prepared.disabled):
            # The kernel records the note only where it injects; elsewhere every request
            # of the turn carries it alike, and the session text's short form with it.
            self.body = with_note(
                self.body,
                None if self.path.endswith("count_tokens") else self.protocol,
                dict(self.request.headers),
                temporary,
                self.prepared.kind if self.prepared else None,
                replaced=replaced,
            )
        elif self.raw and self.body is None:
            degrade(self.metrics, "unsafe_json")
        if self.parent and self.body:
            # With or without the kernel, the upstream goes on from the reply's last round
            # and gets the results of the gateway calls that round made.
            named = adapter.parent_id(self.body)
            tail = self.parent.get("tail") or named
            self.rewired = tail != named
            self.body = adapter.chained(self.body, tail, self.parent.get("pending") or [])
        check_coding_plan(self.upstream)
        if self.body:
            self.body = await self.outgoing(self.body, self.upstream, self.prepared)
            if self.sealing:
                self.body = await self.egress(self.body)
            if self.prepared:
                self.prepared.body = self.body
                self.record.merge(self.prepared.metrics)

    def url(self, upstream):
        key = upstream_key(upstream, self.request.headers)
        filled = {**upstream, "base_url": fill_key(upstream["base_url"], key)}
        query = self.request.url.query
        if "interactions" in (self.protocol, self.item):
            # The client's own key; see request_credential.
            query = "&".join(p for p in query.split("&") if query_names([p]) != {"key"})
        return upstream_url(filled, self.path, query, self.version)

    async def outgoing(self, body, upstream, prepared):
        """Vendor fields and the model alias, for the client request and its summary."""
        body = await apply_vendor(body, upstream, prepared, self.store)
        mapped = upstream.get("aliases", {}).get(self.model)
        return {**body, "model": mapped} if mapped and "model" in body else body

    async def egress(self, body, error=seal_failure):
        """The last sweep before a body goes to a model upstream."""
        try:
            return await self.secrets.egress(body)
        except SealError as failure:
            raise error(failure) from None

    async def summarize(self, prepared, body):
        """Send the kernel's summary request, failing over like the main request."""
        upstream, tried = prepared.upstream, set()
        while True:
            try:
                return await self.summary_call(prepared, body, upstream)
            except SummaryError as error:
                tried.add(upstream["id"])
                rest = [u for u in self.fallbacks(upstream) if u["id"] not in tried]
                if not (rest and error.switch):
                    raise
                self.record_failover(upstream, *error.switch, kind="summary")
                upstream = rest[0]

    async def summary_call(self, prepared, body, upstream):
        """Send one summary request to ``upstream`` and parse the reply."""
        try:
            check_coding_plan(upstream)
            headers = upstream_headers(upstream, self.request.headers)
            target = self.url(upstream)
        except HTTPException as error:
            raise SummaryError(f"summary_http_{error.status_code}") from error
        headers.setdefault("content-type", "application/json")
        body = await self.outgoing(body, upstream, prepared)
        if self.sealing:
            body = await self.egress(body, lambda _: SummaryError("summary_seal_failed"))
        call = self.begin_call("summary", upstream, body, headers)
        self.record.attempted = True
        value, status = None, None
        complete, failure = False, ""
        try:
            async with self.app.state.http.post(
                target,
                data=orjson.dumps(body),
                headers=headers,
                timeout=aiohttp.ClientTimeout(
                    total=self.config.summary_timeout_seconds
                    or self.config.upstream_timeout_seconds
                ),
                allow_redirects=False,
            ) as response:
                status = response.status
                # Every status but 403 qualifies on its own, so do not wait on its body.
                if status >= 300 and failed_status(status):
                    raise SummaryError(f"summary_http_{status}", (status, "upstream_error"))
                raw = await response.read()
                try:
                    value = orjson.loads(raw)
                except ValueError:
                    if response.status < 300:
                        raise
                if response.status >= 300:
                    switch = (status, "upstream_error") if failed_status(status, raw) else None
                    raise SummaryError(f"summary_http_{response.status}", switch)
                try:
                    tool_protocol(upstream["protocol"]).summary_text(value)
                    complete = True
                except SummaryError as error:
                    failure = str(error)
                return value
        except (aiohttp.ClientError, asyncio.TimeoutError) as error:
            failure = "summary_unavailable"
            reason = upstream_failure(error).detail["reason"]
            # Only a request that never got a status may be resent elsewhere.
            switch = (None, reason) if status is None and reason != "upstream_timeout" else None
            raise SummaryError("summary_unavailable", switch) from error
        except ValueError as error:
            failure = "summary_unavailable"
            raise SummaryError("summary_unavailable") from error
        except BaseException as error:
            failure = (
                "client_disconnected" if isinstance(error, asyncio.CancelledError) else str(error)
            )
            raise
        finally:
            self.billing.end(
                call,
                status=status,
                envelope=value,
                usage=value.get("usage") if isinstance(value, dict) else None,
                complete=complete,
                error=failure,
            )

    def begin_call(self, kind, upstream, body, headers):
        return self.billing.begin(
            kind,
            upstream,
            body,
            authenticated=any(
                key.lower()
                in {
                    "authorization",
                    "x-api-key",
                    "api-key",
                    upstream.get("key_header", "authorization").lower(),
                }
                and bool(value)
                for key, value in headers.items()
            )
            or KEY_PLACEHOLDER in upstream["base_url"],
            account_header=any(key.lower() == "chatgpt-account-id" for key in headers),
        )

    async def relay(self):
        """Record a finished reply before the client receives its end."""
        if self.response.status >= 300:
            return
        try:
            # Before anything waits: a client that leaves meanwhile does not change the record.
            self.settle()
            if self.capture.finished and self.prepared:
                await self.app.state.kernel.relayed(self.prepared, self.capture)
        except Exception:
            logger.info(
                "gateway reply bookkeeping failed; preserving response", extra={"degraded": True}
            )
        await self.remember()

    def settle(self):
        """Decide a stored reply's record once: where it lives and how to continue it."""
        if (
            self.settled
            or not self.capture.response_id
            or self.path != PRIMARY_PATH.get(self.protocol)
            or not self.body
            or not tool_protocol(self.protocol).stored(self.body)
        ):
            return
        self.settled = True
        value = {"upstream_id": self.upstream["id"], "user_id": self.credential["user_id"]}
        if self.prepared:
            value.update(self.app.state.kernel.ledger(self.prepared, self.capture))
            if self.loop and self.loop.tail not in {"", self.capture.response_id}:
                value["tail"] = self.loop.tail
            if self.loop and self.loop.pending:
                value["pending"] = self.loop.pending
        elif (self.parent or {}).get("session"):
            # One request without memory does not end the chain's.
            kept = ("session", "anchor", "context", "recall", "hidden")
            value.update({key: self.parent[key] for key in kept if key in self.parent})
        elif self.followed:
            value["session"] = (
                session_id(dict(self.request.headers)) or "anonymous-" + uuid.uuid4().hex
            )
        self.unwritten = value

    async def remember(self):
        """Write the settled record; a failed write is not repeated, a cancelled one is."""
        if not self.unwritten:
            return
        try:
            async with async_timeout.timeout(BOOKKEEPING_SECONDS):
                await self.management.save(
                    self.credential["account"],
                    "responses",
                    self.record_key(self.capture.response_id),
                    self.unwritten,
                    ttl=self.config.response_ttl_seconds,
                )
        except Exception:
            self.bookkeeping_failed("responses")
        self.unwritten = None

    async def finish(self):
        """Book an answered request and write its record; called once per answered request."""
        try:
            assembler = self.capture.assembler
            self.billing.end(
                self.model_call,
                status=self.response.status,
                envelope=assembler.envelope if assembler else None,
                usage=assembler.usage if assembler else None,
                complete=self.capture.finished and not self.metrics.get("error_reason"),
                error=self.metrics.get("error_reason", "")
                or ("upstream_error" if self.response.status >= 300 else ""),
            )
            self.metrics.update(self.capture.usage or {})
            if self.upstream.get("vendor") in ARK_VENDORS:
                self.metrics["cache_min_tokens"] = self.upstream.get("cache_min_tokens", 1024)
                self.metrics["cache_eligible"] = (
                    self.metrics.get("input_tokens", 0) >= self.metrics["cache_min_tokens"]
                )
            self.metrics["duration_ms"] = elapsed_ms(self.started)
            if self.metrics["status"] >= 300 and "error_reason" not in self.metrics:
                self.record.fail(self.metrics["status"], "upstream_error")
            # The client may have left while the reply's record was being written.
            await self.remember()
            # Each step fails on its own: the record is written whatever happens here.
            if self.response.status < 300 and self.prepared:
                try:
                    await self.completed()
                except Exception:
                    self.bookkeeping_failed("completed")
            if self.response.status < 300 and self.request.method == "DELETE" and self.item:
                try:
                    async with async_timeout.timeout(BOOKKEEPING_SECONDS):
                        await self.management.delete(
                            self.credential["account"],
                            "responses",
                            self.record_key(self.path.split("/")[3]),
                        )
                except Exception:
                    self.bookkeeping_failed("responses")
            # Last: a slow OpenViking holds up nothing but this request's record.
            if self.response.status < 300 and self.prepared:
                await self.save()
        finally:
            await self.record.emit()

    async def completed(self):
        async with async_timeout.timeout(BOOKKEEPING_SECONDS):
            if await self.management.get(self.credential["account"], "keys", self.credential["id"]):
                await self.app.state.kernel.completed(self.prepared, self.credential, self.capture)

    async def save(self):
        """Write the turn this reply ends to OpenViking; a failure is recorded, never raised.

        Nothing retries it. The next turn that ends writes what is missing, as long as
        the client resends the history unchanged.
        """
        stats = self.app.state.stats
        try:
            async with async_timeout.timeout(BOOKKEEPING_SECONDS):
                if not await self.management.get(
                    self.credential["account"], "keys", self.credential["id"]
                ):
                    return
                saved = await self.app.state.kernel.save(
                    self.prepared, self.credential, self.capture
                )
        except Exception as error:
            reason = getattr(error, "reason", "")
            if not reason:
                reason = (
                    "save_timeout" if isinstance(error, asyncio.TimeoutError) else "save_failed"
                )
            stats.capture_failed += 1
            self.metrics.update(capture_status="failed", capture_reason=reason)
            logger.error(
                "gateway finished turn save failed; preserving response session_hash=%s error_type=%s",
                short_hash(str(self.prepared.session)),
                type(error).__name__,
                extra={
                    "degraded": True,
                    "operation": "gateway.capture_save",
                    "error_type": type(error).__name__,
                },
            )
            return
        if saved:
            stats.capture_delivered += 1
            self.metrics.update(
                capture_messages=saved,
                openviking_session=self.prepared.capture.value["ov_session"],
            )

    def bookkeeping_failed(self, step):
        logger.info(
            "gateway response bookkeeping failed; preserving response stage=%s",
            step,
            extra={"degraded": True},
        )
        self.metrics.setdefault("bookkeeping_failed", []).append(step)

    async def tool_response(self):
        response, capture = self.response, self.capture
        prepared = self.prepared
        executor = ToolExecutor(
            self.app.state.viking,
            self.store,
            prepared,
            self.credential,
            self.config.public_url,
            self.config.max_body_bytes,
            self.config.mcp_file_links,
        )
        loop = HiddenToolLoop(
            prepared,
            executor,
            self.store,
            capture,
            self.app.state.kernel.capture,
            **({"unsealer": Unsealer(self.secrets)} if self.sealing else {}),
        )
        self.loop = loop
        if self.parent:
            loop.adapter.parent = loop.adapter.parent_id(prepared.original)

        def record_round(adapter, upstream_response, error):
            self.billing.end(
                self.model_call,
                status=upstream_response.status if upstream_response is not None else None,
                envelope=adapter.envelope,
                usage=adapter.usage,
                complete=error is None,
                error=(
                    tool_failure(error).code
                    if isinstance(error, (ToolLoopError, aiohttp.ClientError, asyncio.TimeoutError))
                    else (
                        "client_disconnected"
                        if isinstance(error, (asyncio.CancelledError, GeneratorExit))
                        else "upstream_read_failed"
                    )
                )
                if error
                else "",
            )

        loop.observe_upstream = record_round
        headers = {
            k.lower(): v
            for k, v in filtered_headers(response.headers).items()
            if k.lower() not in {"content-length", "etag", "content-encoding"}
        }

        async def send(payload, timeout):
            if self.sealing:
                payload = await self.egress(payload, continuation_seal_failure)
            # A total tool deadline also bounds the whole continuation, body included.
            self.model_call = self.begin_call(
                "tool_continuation", self.upstream, payload, self.headers
            )
            return await open_upstream(
                self.app.state.http,
                "POST",
                self.target,
                self.config.upstream_timeout_seconds,
                total=timeout,
                data=orjson.dumps(payload),
                headers=self.headers,
                allow_redirects=False,
            )

        completed = False

        async def stream():
            nonlocal completed
            finished = False
            self.record.stream_started()
            chunks = heartbeat(loop.run(response, send), HEARTBEAT_SECONDS)
            try:
                async for chunk in chunks:
                    if chunk is None:
                        yield b": keep-alive\n\n"
                        continue
                    await self.relay()
                    self.metrics.setdefault("first_chunk_ms", elapsed_ms(self.record.started))
                    yield chunk
                finished = True
                completed = True
            except (ToolLoopError, aiohttp.ClientError) as error:
                error = tool_failure(error)
                degrade(self.metrics, "hidden_tool_loop_failed")
                self.record.stream_failed(response.status, error.code, error)
                yield loop.error(error)
            except Exception:
                self.record.stream_failed(response.status, "internal_error")
                raise
            finally:
                await chunks.aclose()
                if not finished:
                    capture.complete = False
                    self.record.stream_failed(response.status, "client_disconnected")
                self.record.merge(prepared.metrics)

        async def cleanup():
            if not completed:
                capture.complete = False
            await self.finish()

        if self.body.get("stream"):
            headers["content-type"] = "text/event-stream"
            self.record.deferred = True
            return _ClosingStreamingResponse(
                stream(), headers=headers, close_upstream=response.close, cleanup=cleanup
            )
        try:
            async for _ in loop.run(response, send):
                pass
        except (ToolLoopError, aiohttp.ClientError) as error:
            error = tool_failure(error)
            capture.complete = False
            degrade(self.metrics, "hidden_tool_loop_failed")
            if error.content is not None:
                self.metrics["upstream_status"] = error.status
                if code := error_code(error.content):
                    self.metrics["upstream_error_code"] = code
                self.record.fail(error.status, "upstream_error")
                failed = Response(
                    error.content, status_code=error.status, headers=filtered_headers(error.headers)
                )
            else:
                failed = self.record.error_response(error)
            await self.finish()
            return failed
        self.record.merge(prepared.metrics)
        await self.relay()
        self.record.deferred = True
        return _FinishingResponse(
            orjson.dumps(loop.sent),
            headers=headers,
            media_type="application/json",
            cleanup=self.finish,
        )

    async def observe_response(self, relay=None):
        """Relay the upstream's reply; ``relay`` unseals its client tool calls."""
        response, capture = self.response, self.capture
        headers = filtered_headers(response.headers)
        if "text/event-stream" in response.headers.get("content-type", ""):
            headers = {k: v for k, v in headers.items() if k.lower() != "content-length"}

            async def stream():
                self.record.stream_started()
                decoder = SSEDecoder()
                observe = not response.headers.get("content-encoding")
                finished, opened = False, ""
                chunks = heartbeat(response.content.iter_any(), HEARTBEAT_SECONDS)
                try:
                    async for chunk in chunks:
                        if chunk is None:
                            if observe and not decoder.buffer:
                                yield b": keep-alive\n\n"
                            continue
                        frames = []
                        if observe:
                            try:
                                # A chunk inside one event completes none: no reply to reread.
                                if frames := decoder.feed(chunk):
                                    events = [d for d in map(decoder.data, frames) if d]
                                    capture.events(events)
                                    opened = opened or announced_id(events)
                                    failed = next(filter(None, map(provider_error, events)), None)
                                    # Relayed as it is; the record notes it.
                                    if failed and "stream_error" not in self.metrics:
                                        self.metrics["stream_error"] = "upstream_event"
                                        if code := error_code(failed):
                                            self.metrics["upstream_error_code"] = code
                                        self.record.fail(response.status, "upstream_error")
                            except Exception:
                                observe = False
                                capture.complete = False
                                degrade(self.metrics, "capture_parse_failure")
                            await self.relay()
                        if relay and not observe:
                            raise ToolLoopError(
                                "The model reply could not be read to unseal its tool calls; "
                                "turn off seal_secrets in the profile to relay such replies",
                                502,
                                code="secret_unseal_failed",
                            )
                        elif relay:
                            chunk = relay.feed(frames)
                            if not chunk:
                                continue
                        self.metrics.setdefault("first_chunk_ms", elapsed_ms(self.record.started))
                        yield chunk
                    if relay:
                        if tail := await relay.flush(decoder.buffer):
                            yield tail
                        self.metrics["secrets_unsealed"] = relay.unsealer.unsealed
                    finished = True
                except ToolLoopError as error:
                    # Only an unsealing failure: the calls must not reach the client sealed.
                    capture.complete = False
                    self.record.stream_failed(response.status, error.code)
                    yield unseal_failure(
                        self.protocol, self.body, capture.response_id or opened, error
                    )
                    finished = True
                except (aiohttp.ClientError, asyncio.TimeoutError) as error:
                    # A provider error event ends the reply as much as its terminal event.
                    ended = capture.finished or "stream_error" in self.metrics
                    capture.complete = False
                    reason = upstream_failure(error).detail["reason"]
                    self.record.stream_failed(response.status, reason)
                    # Only between events and before the reply ended can an event be added
                    # that the client parses; otherwise the connection is cut.
                    if observe and not decoder.buffer and not ended and self.protocol:
                        yield stream_failure(
                            self.protocol, self.body, reason, capture.response_id or opened
                        )
                        return
                    raise
                except Exception:
                    self.record.stream_failed(response.status, "internal_error")
                    raise
                finally:
                    await chunks.aclose()
                    response.close()
                    if not finished:
                        capture.complete = False
                        self.record.stream_failed(response.status, "client_disconnected")

            self.record.deferred = True
            return _ClosingStreamingResponse(
                stream(), status_code=response.status, headers=headers, cleanup=self.finish
            )
        try:
            try:
                content = await response.read()
            except (aiohttp.ClientError, asyncio.TimeoutError) as error:
                capture.complete = False
                self.billing.end(
                    self.model_call,
                    status=response.status,
                    error=upstream_failure(error).detail["reason"],
                )
                self.metrics["duration_ms"] = elapsed_ms(self.started)
                raise upstream_failure(error) from None
            if response.status < 300 and not response.headers.get("content-encoding"):
                try:
                    capture.nonstream(orjson.loads(content))
                except (ValueError, TypeError, KeyError):
                    pass
            elif response.status >= 300 and (code := error_code(content)):
                self.metrics["upstream_error_code"] = code
            if relay:
                try:
                    unsealed = await relay.reply(content)
                except ToolLoopError as error:
                    # The upstream answered in full and bills for it; only the client goes without.
                    capture.complete = False
                    assembler = capture.assembler
                    self.billing.end(
                        self.model_call,
                        status=response.status,
                        envelope=assembler.envelope if assembler else None,
                        usage=assembler.usage if assembler else None,
                        error=error.code,
                    )
                    raise GatewayError(error.code, str(error)) from None
                self.metrics["secrets_unsealed"] = relay.unsealer.unsealed
                if unsealed is not content:
                    content = unsealed
                    headers = {
                        k: v
                        for k, v in headers.items()
                        if k.lower() not in {"content-length", "etag"}
                    }
        except BaseException as error:
            self.billing.end(
                self.model_call,
                status=response.status,
                error="client_disconnected"
                if isinstance(error, asyncio.CancelledError)
                else "upstream_read_failed",
            )
            raise
        finally:
            response.close()
        await self.relay()
        self.record.deferred = True
        return _FinishingResponse(
            content, status_code=response.status, headers=headers, cleanup=self.finish
        )
