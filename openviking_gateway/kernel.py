# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Framework-independent recall, immutable replay, compaction and capture orchestration."""

import asyncio
import logging
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass, field, replace

import async_timeout
import orjson

from .blocks import (
    RECALL_PROVENANCE_NOTE,
    block,
    database_line,
    gateway_note,
    history_hint,
    token_estimate,
)
from .capture import CapturePipeline, lineage
from .capture_store import Document
from .client import VikingError, peer_argument
from .compaction import (
    BACKOFF_SECONDS,
    TOOLS_UNAVAILABLE,
    active_cut,
    apply_cut,
    cut_hint,
    cut_point,
    estimate,
    opening_block,
    replacement_text,
    summary_instruction,
    window_size,
)
from .models import Policy
from .notices import recall_notice
from .observe import degrade
from .profile import build_profile
from .protocols import (
    appended_request,
    classify,
    clean_text,
    client_openviking_tools,
    codex_turn,
    is_user,
    plugin_present,
    prefix_chain,
    replays_reasoning,
    session_id,
    strip_thinking,
    text_content,
    unwrap_client,
)
from .records import RecordKind as K
from .sealing import SESSION_NOTE, secret_note
from .state_store import get_state
from .storage import KernelStore, digest
from .tool_catalog import reply_block_reason, select_tools, tool_block_reason
from .tool_protocols import hidden_chain, replay_hidden, reply_chain, tool_protocol
from .tool_protocols.common import PREFIX, SummaryError
from .vendors import parameter_fingerprint
from .windows import remind, status_line

logger = logging.getLogger(__name__)
# State keys for unsigned thinking the gateway relayed, by digest of its text.
THINKING = "thinking:"


@dataclass
class Prepared:
    body: dict
    original: dict
    protocol: str
    scope: str
    session: str
    chain: list[str]
    messages: list[dict]
    kind: str
    anchor: int
    root: dict
    records: dict
    disabled: bool = False
    metrics: dict = field(default_factory=dict)
    body_chain: list[str] = field(default_factory=list)
    capture_chain: list[str] = field(default_factory=list)
    strip_replayed_thinking: bool = False
    anonymous: bool = False
    capture: Document = field(default_factory=Document)
    observation: Document = field(default_factory=Document)
    tools_active: bool = False
    # Definitions and hidden history replay, but the tool loop refuses every gateway call.
    tools_closed: bool = False
    hidden_history_unavailable: bool = False
    upstream: dict = field(default_factory=dict)
    # The estimated current context and the window it is measured against.
    context_tokens: int = 0
    context_window: int = 0
    # Sessions and thinking digests this request read; it keeps them from expiring.
    ancestors: list[str] = field(default_factory=list)
    thinking: list[str] = field(default_factory=list)
    # Anchors of replies whose thinking the client resent as text.
    thinking_as_text: set[str] = field(default_factory=set)
    # The reply's anchor; ``relayed`` records it once it succeeds.
    relayed: bool = False
    reply_anchor: str = ""
    # What the reply starts with for the user: the recall notice of this turn's injection.
    reply_lead: str = ""
    # The OpenViking peer this conversation is with; None leaves OpenViking unscoped.
    peer: str | None = None
    # What a new OpenViking session of this conversation is named with instead of "gateway".
    session_prefix: str | None = None
    # The current profile seals secrets, and the temporary references in this turn's user
    # text, which the turn's injection notes.
    sealed: bool = False
    temporary: list[str] = field(default_factory=list)
    # The record of the stored reply this request continues, and whether its own reply
    # ended the turn: ``ledger`` decides it once for a reply that can be continued by id,
    # None for any other.
    parent: dict | None = None
    ended: bool | None = None

    @property
    def after(self):
        """The anchor of the stored reply the request continues; its own go on from it."""
        return (self.parent or {}).get("anchor", "")

    @property
    def cuttable(self):
        """Whether the gateway may replace part of the history: its protocol allows it and
        no provider holds it."""
        return not self.parent and tool_protocol(self.protocol).cuts_history

    @property
    def captures(self):
        """Whether the request's turn goes to OpenViking."""
        return (
            not self.disabled
            and self.kind in {"user", "continuation"}
            and Policy.model_validate(self.root["policy"]).capture
        )


def called_gateway(records, chain, parent):
    """Whether the model called a gateway tool in this history or the chain before it."""
    return bool((parent or {}).get("hidden")) or any((K.HIDDEN, a) in records for a in chain)


def injections(request):
    """The history's injections with their indexes, those of a chain's earlier turns as one."""
    carried = (request.parent or {}).get("recall")
    return [
        # A chain is never cut, so the first index keeps it in view.
        *([(0, carried)] if carried else []),
        *(
            (index, request.records[K.INJECTION, anchor])
            for index, anchor in enumerate(request.chain)
            if (K.INJECTION, anchor) in request.records
        ),
    ]


def carried_recall(request):
    """All injections up to this reply as one, for the requests that continue it by id."""
    every, cut = injections(request), active_cut(request)
    if not every:
        return None
    current = [value for index, value in every if index > cut]
    return {
        "uris": list(dict.fromkeys(u for v in current for u in v.get("uris", []))),
        "tokens": sum(v.get("tokens", 0) for v in current),
        **{
            flag: True
            for flag in ("tools_noted", "seal_noted")
            if any(v.get(flag) for _, v in every)
        },
    }


class Budget:
    """A time limit for memory preparation that a compaction summary call does not use up."""

    def __init__(self, seconds):
        self.deadline = asyncio.get_running_loop().time() + seconds if seconds else None
        self.timeout = None

    def limit(self):
        self.timeout = async_timeout.timeout_at(self.deadline)
        return self.timeout

    @property
    def expired(self):
        return self.timeout is not None and self.timeout.expired

    @contextmanager
    def paused(self):
        """Lift the limit inside; on exit, push the deadline back by the time spent there."""
        if self.deadline is None or self.timeout is None:
            yield
            return
        loop = asyncio.get_running_loop()
        started = loop.time()
        # reject() and update() exist on async_timeout's Timeout on every Python;
        # reschedule() only on 3.11+.
        self.timeout.reject()
        try:
            yield
        finally:
            self.deadline += loop.time() - started
            self.timeout.update(self.deadline)


class MemoryKernel:
    def __init__(self, store: KernelStore, viking, auto_commit=False, management=None):
        self.store, self.viking = store, viking
        self.capture = CapturePipeline(store.capture, viking, auto_commit, management)

    @staticmethod
    def degraded_body(body, protocol):
        adapter = tool_protocol(protocol)
        if adapter.signed_thinking:
            return {**body, adapter.field: strip_thinking(body.get(adapter.field, []))}
        return body

    async def enhance(self, body, protocol, *args, budget=None, **kwargs):
        budget = budget or Budget(0)
        try:
            async with budget.limit():
                prepared = await self.prepare(body, protocol, *args, budget=budget, **kwargs)
            return prepared.body, prepared, prepared.metrics
        except Exception as error:
            metrics = {}
            if isinstance(error, asyncio.TimeoutError) and budget.expired:
                logger.info("gateway preparation timed out; forwarding without memory")
                degrade(metrics, "prepare_timeout")
            else:
                logger.info(
                    "gateway preparation failed; forwarding without memory error_type=%s",
                    type(error).__name__,
                    extra={"degraded": True, "error_type": type(error).__name__},
                )
                degrade(metrics, "memory_store_failure")
            return self.degraded_body(body, protocol), None, metrics

    async def sent_history(self, scope, messages, protocol):
        """The history as the gateway relayed it: thinking a client resent as text is dropped.

        Some providers return thinking without a signature, and clients such as pi
        resend it as a text block. Anchors drop thinking, so that text would keep
        every reply from matching its anchors in the next request.
        """
        adapter = tool_protocol(protocol)
        texts = {
            id(b): THINKING + digest(b["text"])
            for m in messages
            for b in adapter.thinking_as_text(m)
        }
        known = await self.store.state.read(scope, list(set(texts.values()))) if texts else {}
        if not known:
            return messages, []
        dropped = {block for block, key in texts.items() if key in known}
        return [
            {**m, "content": [b for b in m["content"] if id(b) not in dropped]}
            if adapter.thinking_as_text(m)
            else m
            for m in messages
        ], sorted(known)

    async def identity(self, scope, messages, protocol, headers, parent=None):
        """Resolve the session and the sessions whose replies the history contains.

        Replies are matched in the chain flavour ``completed`` records them in. A
        request without a session header continues the session that produced the
        latest reply it contains, or starts a new one when two sessions produced it.
        One that continues a stored reply by id stays in the session of its record
        ``parent``, and its anchors go on from that reply's.
        """
        sid = parent["session"] if parent else session_id(headers)
        after = [(parent or {}).get("anchor", "")]
        adapter = tool_protocol(protocol)

        def chains():
            chain = prefix_chain(messages, after)
            if not adapter.canonicalizes_history:
                return chain, chain
            return chain, hidden_chain(messages, protocol, after)

        # Small prompts need no executor; large payloads must not block the loop.
        if len(messages) > 32 or any(len(m.get("content") or "") > 8192 for m in messages):
            chain, body_chain = await asyncio.to_thread(chains)
        else:
            chain, body_chain = chains()
        endpoints = [
            a for a, m in zip(body_chain, messages, strict=True) if a and adapter.is_reply(m)
        ]
        owners = await self.store.replay.replies(scope, endpoints) if endpoints else {}
        anonymous = sid is None
        source = "response" if parent else "header"
        if anonymous:
            latest = next((owners[a] for a in reversed(endpoints) if a in owners), set())
            sid = next(iter(latest)) if len(latest) == 1 else "anonymous-" + uuid.uuid4().hex
            source = "reply_match" if len(latest) == 1 else "new"
        # A reply two sessions produced, such as a greeting, proves no inheritance.
        ancestors = sorted({next(iter(o)) for o in owners.values() if len(o) == 1} - {sid})
        return sid, anonymous, chain, body_chain, ancestors, source

    async def prepare(
        self,
        body,
        protocol,
        headers,
        credential,
        upstream,
        policy,
        counting=False,
        upstreams=(),
        summarize=None,
        peer=None,
        budget=None,
        sealed=False,
        temporary=(),
        session_prefix=None,
        parent=None,
    ):
        """Build the upstream body; ``summarize(prepared, body)`` sends a summary request.

        ``budget`` is the caller's preparation limit; a compaction does not count against it.
        ``parent`` is the record of the stored reply the body continues by id: the body then
        holds only what follows it.
        """
        adapter = tool_protocol(protocol)
        given = adapter.messages(body)
        if not isinstance(given, list) or not all(isinstance(m, dict) for m in given):
            raise ValueError("invalid message list")
        # The lead is the gateway's, not the model's: the client resends it, but nothing
        # matches, captures or forwards it, as replies were recorded without it.
        sent = adapter.strip_lead(given)
        scope = digest(credential["account"] + "\0" + credential["user_id"] + "\0" + protocol)
        # Anchors, capture and recall read the history as the gateway relayed it;
        # the upstream still gets exactly what the client sent.
        messages, thinking = await self.sent_history(scope, sent, protocol)
        messages = adapter.view(messages)
        sid, anonymous, chain, body_chain, ancestors, source = await self.identity(
            scope, messages, protocol, headers, parent
        )
        as_text = (
            {a for a, m, s in zip(body_chain, messages, sent, strict=True) if m != s}
            if thinking
            else set()
        )
        records, observations, capture = await self.store.load(
            scope, sid, list(dict.fromkeys(["", *chain, *body_chain])), ancestors
        )
        seen = adapter.read(body)
        plugin = plugin_present(seen, headers)
        root = await self.session_root(
            records, scope, sid, body, upstream, policy, credential, counting
        )
        upstream = next((u for u in upstreams if u["id"] == root["upstream_id"]), upstream)
        policy = Policy.model_validate(root["policy"])
        kind, anchor = classify(seen, headers, messages)
        # A count measures the client's prompt without changing the session. Registering
        # its tools, or treating its empty tool list as a side request, would make later
        # identical counts depend on what happened to be counted before.
        if not counting:
            if body.get("tools"):
                if (K.CLIENT_TOOLS, "") not in records:
                    await self.store.replay.put(scope, sid, K.CLIENT_TOOLS, "", {})
            elif (
                kind == "user"
                and (K.CLIENT_TOOLS, "") in records
                and not parent
                and not any(adapter.is_reply(m) for m in messages)
            ):
                # Clients such as Claude Code send side requests, like summarizing a fetched
                # page, under the conversation's session header: a fresh exchange without
                # tools. A turn of the conversation itself resends its replies or names one.
                kind = "auxiliary"
        disabled = (K.DISABLED, "") in records
        if plugin and not disabled:
            if not counting:
                await self.store.replay.put(
                    scope, sid, K.DISABLED, "", {"reason": "plugin_present"}
                )
            disabled = True
        # A token count for a request with its own tools gets the gateway catalogue too.
        # Tool-less counts measure context sections separately; each would otherwise
        # repeat the whole catalogue, inflating client totals such as Claude Code /context.
        owner = (
            not disabled
            and kind in {"user", "continuation"}
            and (not counting or bool(body.get("tools")))
        )
        root = await self.session_tools(
            records,
            scope,
            sid,
            root,
            body,
            protocol,
            upstream,
            credential,
            owner,
            body_chain,
            counting,
            sealed,
            parent,
        )
        kind = "count" if counting else kind
        result = {**body, adapter.field: [dict(m) for m in sent]}
        prepared = Prepared(
            result,
            body,
            protocol,
            scope,
            sid,
            chain,
            messages,
            kind,
            anchor,
            root,
            records,
            disabled=disabled,
            anonymous=anonymous,
            body_chain=body_chain,
            capture_chain=body_chain,
            capture=capture,
            observation=observations.get(sid, Document()),
            upstream=upstream,
            ancestors=ancestors,
            thinking=thinking,
            thinking_as_text=as_text,
            peer=peer,
            session_prefix=session_prefix,
            sealed=sealed,
            temporary=list(temporary),
            parent=parent,
            metrics={
                "kind": kind,
                "replay_hits": 0,
                "recall_count": 0,
                "recall_ms": 0,
                "session": sid,
                "session_source": source,
                "protocol": protocol,
                "credential_id": credential["id"],
            },
        )
        CapturePipeline.metrics(prepared, policy)
        # Replay first: it decides whether replies keep their reasoning, which tools depend on.
        self.replay(prepared)
        self.configure_tools(prepared, policy, owner)
        if not disabled and policy.capture and kind == "user" and anchor >= 0:
            await self.capture.open(prepared)
        if kind == "auxiliary" and messages and appended_request(messages[-1]):
            # Claude Code compacts by appending its request to a tool result: the history
            # before it is saved as at a cut, and neither the request nor its reply is.
            *before, last = messages
            last = {**last, "content": last["content"][:-1]}
            kept = [*body_chain[:-1], *hidden_chain([last], protocol, body_chain[:-1])]
            await self.capture.save_cut(prepared, credential, kept[-1], [*before, last], kept)
        elif (codex_turn(headers).get("compaction") or {}).get("phase") == "mid_turn":
            # Codex sends its request as a user message of its own, after the turn so far.
            turn = next((i for i in range(anchor - 1, -1, -1) if is_user(messages[i])), -1)
            cut = next((a for a in reversed(body_chain[: max(anchor, 0)]) if a), "")
            await self.capture.save_cut(replace(prepared, anchor=turn), credential, cut)
        if kind in {"user", "continuation"}:
            prepared.context_window = window_size(prepared, policy)
            prepared.context_tokens = await self.measure(prepared)
            prepared.metrics.update(
                context_tokens=prepared.context_tokens, context_window=prepared.context_window
            )
            if (
                summarize
                and policy.compaction
                and not disabled
                and prepared.cuttable
                and prepared.context_tokens >= policy.compaction_threshold * prepared.context_window
            ):
                with (budget or Budget(0)).paused():
                    await self.compact(prepared, credential, policy, summarize)
        # Recall and window signals come after any new cut, so they describe the
        # context the model actually gets.
        # A request that resumes a cut-off reply repeats its prompt: nothing new to recall for.
        resumed = bool(body.get("continuation_token"))
        if not disabled:
            if (
                kind == "user"
                and not resumed
                and anchor >= 0
                and (K.INJECTION, chain[anchor]) not in records
            ):
                await self.recall(prepared, credential, policy)
            await remind(self.store, prepared, policy)
        if (
            not disabled
            and kind == "user"
            and anchor >= 0
            and policy.show_recall
            and not resumed
            and not reply_block_reason(body)
        ):
            # A retry of the turn shows the same notice: it is part of the immutable decision.
            decision = prepared.records.get((K.INJECTION, chain[anchor]), {})
            prepared.reply_lead = decision.get("notice", "")
        self.assemble(prepared)
        original = body.get(adapter.field)
        if original is not given and result[adapter.field] == given:
            # Nothing was added: the client's own form goes out, also when it sent none.
            if original is None:
                del result[adapter.field]
            else:
                result[adapter.field] = original
        return prepared

    async def session_root(
        self, records, scope, sid, body, upstream, policy, credential, counting=False
    ):
        root = records.get((K.ROOT, ""))
        if root is None:
            root = {
                "upstream_id": upstream["id"],
                "policy": policy,
                "credential_id": credential["id"],
                "vendor": {
                    "prompt_cache_key": body.get("prompt_cache_key")
                    or "ovgw-" + digest(scope + sid)[:40],
                    "parameters": parameter_fingerprint(body),
                },
            }
            # A count does not start the session: its first real request freezes the root.
            if not counting:
                root = await self.store.replay.put(scope, sid, K.ROOT, "", root)
        return root

    async def session_tools(
        self,
        records,
        scope,
        sid,
        root,
        body,
        protocol,
        upstream,
        credential,
        owner,
        body_chain,
        counting=False,
        sealed=False,
        parent=None,
    ):
        """The root with the session's gateway tools and why there are none."""
        policy = root["policy"]
        adapter = tool_protocol(protocol)
        # A branch where the model called a gateway tool keeps the tools, so its
        # history still replays.
        used = called_gateway(records, body_chain, parent)
        # Sessions created before tools had their own record keep them in the root.
        decision = records.get((K.TOOLS, "")) or (root if "tools" in root else None)
        if decision is None:
            # Helper requests, such as a title with structured output, often come first;
            # the first request that could use tools decides for the session. So does
            # one resending tool rounds, as a sub-agent in a session of its own does.
            if not (owner or used) or not policy.get("gateway_tools"):
                return {**root, "tools": [], "tool_skip_reason": ""}
            if tool_block_reason(body, protocol, upstream):
                return {**root, "tools": [], "tool_skip_reason": ""}
            # Window tools cut the history.
            selection = policy if adapter.cuts_history else {**policy, "agent_windows": False}
            try:
                tools = select_tools(
                    await self.viking.tools(credential["openviking_key"]), selection
                )
            except VikingError:
                # Nothing is stored, so the conversation's next request loads again.
                return {**root, "tools": [], "tool_skip_reason": "tools_unavailable"}
            value = {"tools": tools, "tool_skip_reason": ""}
            # Tools that arrive after the first injection are announced on the next one.
            if any(kind == K.INJECTION for kind, _ in records):
                value["late"] = True
            # A count measures the tools without deciding them for the session.
            decision = (
                value if counting else await self.store.replay.put(scope, sid, K.TOOLS, "", value)
            )
            records[K.TOOLS, ""] = decision
        tools, reason = decision["tools"], decision.get("tool_skip_reason", "")
        if sealed:
            # Sealed sessions never offer the value behind a reference, even ones whose
            # tools were chosen before sealing was on.
            tools = [t for t in tools if t["function"]["name"] != PREFIX + "privacy_resolve"]
        closed = records.get((K.TOOLS_CLOSED, ""))
        # Client OpenViking tools may appear late, as when MCP servers connect after the
        # first turn. Until the model has called a gateway tool, they turn gateway tools
        # off for good; the client changed its tool list then, so caches miss anyway.
        # A token count may cover only part of the client's tools, so it never decides.
        if tools and closed is None and owner and not counting and not used:
            names = [t["function"]["name"].removeprefix(PREFIX) for t in tools]
            if client_openviking_tools(adapter.read(body), names):
                closed = await self.store.replay.put(
                    scope, sid, K.TOOLS_CLOSED, "", {"reason": "tool_name_collision"}
                )
        if closed is not None and not used:
            tools, reason = [], closed["reason"]
        return {**root, "tools": tools, "tool_skip_reason": reason}

    @staticmethod
    def configure_tools(request, policy, owner):
        tools = request.root["tools"]
        request.metrics["tools_tokens"] = 0
        adapter = tool_protocol(request.protocol)
        if tools:
            # Assemble restores no reasoning here, and thinking resent as text stays text.
            restores = not (
                request.disabled or request.strip_replayed_thinking or request.thinking_as_text
            )
            reason = tool_block_reason(
                request.original, request.protocol, request.upstream, restores
            )
            # Upstreams reject duplicate tool names, so an exact clash always skips.
            names = {t["function"]["name"] for t in tools}
            collision = any(
                isinstance(t, dict)
                and isinstance(t.get("function", t), dict)
                and t.get("function", t).get("name") in names
                for t in request.original.get("tools") or []
            )
            hidden = any((K.HIDDEN, anchor) in request.records for anchor in request.body_chain)
            if reason or collision:
                request.metrics["tool_skip_reason"] = reason or "tool_name_collision"
                request.hidden_history_unavailable = hidden
            elif owner or hidden or (request.parent or {}).get("hidden"):
                # Only the conversation's own turns get gateway tools. Others that resend
                # history using them still replay it byte for byte, for provider caches and
                # thinking signatures, but the tool loop refuses their calls.
                adapter.add_tools(request.body, tools)
                request.tools_active, request.tools_closed = True, not owner
                request.metrics["tools_tokens"] = token_estimate(
                    orjson.dumps(adapter.wire_tools(tools)).decode()
                )
        elif policy.gateway_tools and owner:
            request.metrics["tool_skip_reason"] = (
                tool_block_reason(request.original, request.protocol, request.upstream)
                or request.root["tool_skip_reason"]
                or "tools_not_selected_at_session_start"
            )

    @staticmethod
    def replay(request):
        adapter = tool_protocol(request.protocol)
        messages = request.body[adapter.field]
        missing = False
        sent = set(request.observation.value.get("sent", []))
        # A cut removes the messages up to it, together with any lost injection.
        cut = active_cut(request)
        for index, anchor in enumerate(request.chain):
            decision = request.records.get((K.INJECTION, anchor))
            if decision is not None:
                if decision["text"]:
                    adapter.append_context(messages[index], decision["text"])
                request.metrics["replay_hits"] += 1
            elif anchor in sent and index > cut:
                missing = True
        reason = ""
        if request.upstream["id"] != request.root["upstream_id"]:
            reason = "upstream_changed"
        elif missing and adapter.signed_thinking:
            reason = "missing_injection_record"
        if reason:
            request.body[adapter.field] = strip_thinking(messages)
            request.strip_replayed_thinking = True
            degrade(request.metrics, reason)
        if request.disabled:
            degrade(request.metrics, "plugin_present")

    async def recall(self, request, credential, policy):
        started = time.monotonic()
        existing = injections(request)
        # The budget is per context window: a cut frees the recall it replaced.
        cut = active_cut(request)
        current = [value for index, value in existing if index > cut]
        used = sum(v.get("tokens", 0) for v in current)
        # ponytail: exclude_uris matches a whole subtree since #5627, so echoing a
        # served directory would hide every file written under it later. A URI
        # without a dot in its last segment is treated as a directory and echoed
        # as its own level files, which excludes the node but not its children;
        # an extensionless file may be served again and a dotted directory still
        # hides its subtree. Upgrade path: a server-reported is_directory flag.
        exclude = list(
            dict.fromkeys(
                x
                for v in current
                for u in v.get("uris", [])
                for x in (
                    [u]
                    if "." in u.rsplit("/", 1)[-1]
                    else [f"{u}/.abstract.md", f"{u}/.overview.md"]
                )
            )
        )
        budget = min(policy.max_tokens, policy.session_max_tokens - used)
        query = clean_text(unwrap_client(text_content(request.messages[request.anchor])))[
            : policy.query_max_chars
        ]
        decision = {"text": "", "uris": [], "tokens": 0, "reason": "disabled"}
        reserved = False
        if policy.recall and budget >= 64 and len(query) >= 3:
            # The window starts at the cut, or at the history's first user message.
            if cut >= 0:
                window = request.capture_chain[cut]
            else:
                window = next(
                    a
                    for m, a in zip(request.messages, request.capture_chain, strict=True)
                    if is_user(m)
                )
            budget = await self.reserve_recall(request, policy, used, window)
            reserved = budget > 0
        tools = request.root["tools"]
        lead = f"Relevant memory from OpenViking. {RECALL_PROVENANCE_NOTE}"
        if any(tool["function"]["name"] == "openviking_read" for tool in tools):
            lead += " Use the openviking_read tool to expand URIs."
        overhead = token_estimate(block("gateway-recall", lead + "\n"))
        # The search entries a recall returned, for the notice.
        entries = []
        # Whether this turn's opening tells the model about the gateway tools, and about
        # secret references.
        noted = False
        seal_noted = False

        async def retrieve():
            if not reserved:
                return decision
            if budget - overhead < 64:
                return {**decision, "reason": "budget"}
            try:
                response = await self.viking.recall(
                    credential["openviking_key"],
                    query,
                    policy,
                    exclude,
                    budget - overhead,
                    **peer_argument(request.peer),
                )
                rendered = response.get("rendered") or ""
                text = lead + "\n" + rendered if rendered else ""
                if text:
                    entries.extend(e for e in response.get("entries", []) if isinstance(e, dict))
                return {
                    "text": text,
                    "uris": [
                        entry["uri"] for entry in response.get("entries", []) if entry.get("uri")
                    ]
                    if text
                    else [],
                    "tokens": token_estimate(block("gateway-recall", text)),
                    "reason": "recalled" if text else "empty",
                }
            except (VikingError, asyncio.TimeoutError) as error:
                return {**decision, "reason": getattr(error, "reason", "recall_timeout")}

        async def opening():
            nonlocal noted, seal_noted
            if existing:
                late = request.records.get((K.TOOLS, ""), {}).get("late")
                noted = bool(late and tools) and not any(v.get("tools_noted") for _, v in existing)
                # Sealing turned on for a session that started without it.
                seal_noted = request.sealed and not any(v.get("seal_noted") for _, v in existing)
                if not (noted or seal_noted):
                    return "", []
                note = gateway_note(
                    policy, tools if noted else [], sealed=SESSION_NOTE if seal_noted else ""
                )
                return block("gateway-session-start", note), []
            noted = bool(tools)
            seal_noted = request.sealed
            profile = await build_profile(self.viking, credential["openviking_key"], policy, tools)
            request.metrics["profile_reason"] = profile["reason"]
            # After client-side compaction, the capture document still names the earlier sessions.
            hint = history_hint(
                credential["user_id"], lineage(request.capture.value), tools, policy.capture
            )
            note = gateway_note(
                policy,
                tools,
                "soul" in profile["parts"],
                sealed=SESSION_NOTE if request.sealed else "",
                database=database_line(
                    self.viking.base_url,
                    credential.get("openviking_account", credential["account"]),
                    credential["user_id"],
                    tools,
                ),
            )
            text = block(
                "gateway-session-start",
                "\n\n".join(part for part in (note, hint, profile["text"]) if part),
            )
            return text, [*profile["parts"], *(["history"] if hint else [])]

        decision, (start, parts) = await asyncio.gather(retrieve(), opening())
        if decision["reason"].startswith("openviking_") or decision["reason"] == "recall_timeout":
            # Recall went on without OpenViking's answer; ``degradation`` keeps its meaning.
            degrade(request.metrics, "recall_failed", primary=False)
        status, reminder = status_line(request, policy)
        recalled = block("gateway-recall", "\n\n".join(p for p in (decision["text"], status) if p))
        # Recorded with the turn, so later turns replay the note byte for byte.
        temporary = block("gateway-secrets", secret_note(request.temporary))
        # The opening block is immutable with recall but has its own budget, and
        # the window status line costs nothing.
        decision["text"] = "\n\n".join(part for part in (start, recalled, temporary) if part)
        if noted:
            decision["tools_noted"] = True
        if seal_noted:
            decision["seal_noted"] = True
        if reminder:
            decision["reminder"] = reminder
        if policy.show_recall:
            # Replay reads only text, so the notice never changes what the model gets.
            decision["notice"] = recall_notice(parts, decision["reason"], entries)
        anchor = request.chain[request.anchor]
        decision = await self.store.replay.put(
            request.scope, request.session, K.INJECTION, anchor, decision
        )
        if reserved:
            await self.settle_recall(request, anchor, decision["tokens"])
        request.records[K.INJECTION, anchor] = decision
        if decision["text"]:
            adapter = tool_protocol(request.protocol)
            adapter.append_context(request.body[adapter.field][request.anchor], decision["text"])
        request.metrics.update(
            recall_count=len(decision["uris"]),
            recall_ms=round((time.monotonic() - started) * 1000, 2),
            recall_reason=decision["reason"],
        )

    async def reserve_recall(self, request, policy, used, window):
        """Reserve a bounded allowance before recall; only this document uses CAS.

        A crash can leave a conservative reservation, never overspend the cap.
        Competing requests for the same anchor share its reservation and the
        immutable decision; settling it twice cannot refund twice. A ledger for
        another context window starts over from the records in this one.
        """
        anchor, old = request.chain[request.anchor], request.observation
        while True:
            ledger = old.value.get("recall", {})
            if ledger.get("window") != window:
                ledger = {"window": window, "spent": used, "pending": {}}
            if anchor in ledger["pending"]:
                request.observation = old
                return ledger["pending"][anchor]
            budget = min(policy.max_tokens, policy.session_max_tokens - ledger["spent"])
            if budget < 64:
                return 0
            value = {
                **old.value,
                "recall": {
                    "window": window,
                    "spent": ledger["spent"] + budget,
                    "pending": {**ledger["pending"], anchor: budget},
                },
            }
            if await self.store.state.swap(request.scope, request.session, old, value):
                request.observation = Document(value, old.version + 1)
                return budget
            old = await get_state(self.store.state, request.scope, request.session)

    async def settle_recall(self, request, anchor, tokens):
        old = request.observation
        while anchor in old.value.get("recall", {}).get("pending", {}):
            ledger = old.value["recall"]
            pending = dict(ledger["pending"])
            reserved = pending.pop(anchor)
            value = {
                **old.value,
                "recall": {
                    **ledger,
                    "spent": ledger["spent"] - reserved + tokens,
                    "pending": pending,
                },
            }
            if await self.store.state.swap(request.scope, request.session, old, value):
                request.observation = Document(value, old.version + 1)
                return
            old = await get_state(self.store.state, request.scope, request.session)

    async def relayed(self, request, response):
        """Record what the client's next request is matched by, before the client can send it."""
        if request.relayed:
            return
        output = response.output
        for text in tool_protocol(request.protocol).unsigned_thinking(output):
            await self.store.state.swap(request.scope, THINKING + digest(text), Document(), {})
        if output and request.kind in {"user", "continuation"}:
            chain = reply_chain(request, output)
            request.reply_anchor = chain[-1]
            if response.finished and not request.disabled and replays_reasoning(request.upstream):
                await self.record_reasoning(request, output, chain)
        if response.finished and request.reply_anchor:
            # A reply that hands the turn to client tools is resent with their results.
            await self.store.replay.put(
                request.scope, request.session, K.REPLY, request.reply_anchor, {}
            )
        request.relayed = True

    async def record_reasoning(self, request, output, chain):
        """Keep the reply's reasoning under the anchors the client resends it by."""
        adapter = tool_protocol(request.protocol)
        visible, reasoning = adapter.split_reasoning(output)
        if not reasoning:
            return
        if visible is not output:
            chain = reply_chain(request, visible)
            # Without its reasoning items the reply ends at another anchor; forks find it there.
            if chain[-1]:
                await self.store.replay.put(request.scope, request.session, K.REPLY, chain[-1], {})
        tail = chain[len(request.messages) :]
        for index, value in reasoning.items():
            if tail[index]:
                await self.store.replay.put(
                    request.scope, request.session, K.REASONING, tail[index], value
                )

    async def completed(self, request, credential, response):
        await self.relayed(request, response)
        endpoint = request.reply_anchor
        chain = set(request.chain)
        sent = [
            a
            for (k, a), v in request.records.items()
            if k == K.INJECTION and v.get("text") and a in chain
        ]
        # The next request measures its context from this usage while the reply stays in it.
        # Without counts from the upstream, it estimates the whole request instead.
        usage = {
            **(response.context_usage or response.usage or {}),
            "anchor": endpoint,
            "time": time.time(),
        }

        def observe(value):
            if (
                usage.get("input_tokens")
                and endpoint
                and usage["time"] >= value.get("usage", {}).get("time", 0)
            ):
                value["usage"] = usage
            if sent:
                value["sent"] = list(dict.fromkeys([*value.get("sent", []), *sent]))
            if request.kind == "user" and usage["time"] >= value.get("user_at", 0):
                value["user_at"] = usage["time"]
            return value

        await self.update_observation(request, observe)
        if request.ancestors or request.thinking:
            await self.store.keep(request.scope, request.ancestors, request.thinking)

    def ledger(self, request, response):
        """What a stored reply's record says about continuing it by id."""
        output, chain = response.output, reply_chain(request, response.output)
        usage = response.context_usage or response.usage or {}
        value = {
            "session": request.session,
            "context": usage.get("input_tokens", 0) + usage.get("output_tokens", 0),
        }
        if anchor := next((a for a in reversed([request.after, *chain]) if a), ""):
            value["anchor"] = anchor
        if recall := carried_recall(request):
            value["recall"] = recall
        # Once the model called a gateway tool, the chain keeps the tools.
        if request.metrics.get("hidden_rounds") or called_gateway(
            request.records, request.body_chain, request.parent
        ):
            value["hidden"] = True
        request.ended = bool(response.complete and response.message)
        if request.captures and output and not request.ended:
            value["open"] = {"messages": output, "chain": chain[len(request.capture_chain) :]}
        return value

    async def save(self, request, credential, response):
        """Write what this reply settles to OpenViking; returns how many messages went.

        A reply that hands the turn to client tools ends nothing: the continuation
        that answers saves the whole turn. One that can be continued by id may never
        be resent, so what the client sent is written at once, and the reply waits in
        its record for the request that continues it.
        """
        ended = request.ended
        if ended is None:
            ended = bool(response.complete and response.message)
            if not ended:
                return 0
        messages, chain = request.messages, request.capture_chain
        if not messages or not request.captures:
            return 0
        if request.parent:
            # The reply the request answers was not written yet.
            held = request.parent.get("open") or {"messages": [], "chain": []}
            messages, chain = [*held["messages"], *messages], [*held["chain"], *chain]
        elif request.anchor < 0:
            return 0
        if not ended:
            return await self.capture.save(request, credential, messages, chain, len(messages))
        reply = reply_chain(request, response.output)[len(request.capture_chain) :]
        messages, chain = [*messages, *response.output], [*chain, *reply]
        return await self.capture.save(request, credential, messages, chain)

    @staticmethod
    def assemble(request):
        """Apply the latest cut, restore dropped reasoning, then expand or drop hidden history."""
        apply_cut(request)
        adapter = tool_protocol(request.protocol)
        if (
            not request.disabled
            and not request.strip_replayed_thinking
            and not (request.hidden_history_unavailable and adapter.omits_reasoning)
            and replays_reasoning(request.upstream)
        ):
            MemoryKernel.restore_reasoning(request)
        messages = request.body[adapter.field]
        if request.tools_active:
            messages = replay_hidden(
                messages, request.body_chain, request.records, request.protocol
            )
            if request.strip_replayed_thinking:
                messages = strip_thinking(messages)
        elif request.hidden_history_unavailable:
            cleaned = adapter.omit_hidden_history(messages)
            if cleaned != messages:
                messages = cleaned
                degrade(request.metrics, "hidden_tool_history_unavailable", keep=True)
        request.body[adapter.field] = messages

    @staticmethod
    def restore_reasoning(request):
        """Give each reply back the reasoning the client dropped, the same bytes every turn.

        Inserted items get no anchor, so the body chain stays aligned with the body.
        Spans a hidden transcript replaces are left alone: the transcript has the
        reasoning, and its visible count is the span as the client sent it.
        """
        adapter = tool_protocol(request.protocol)
        covered = set()
        if request.tools_active:
            for index, anchor in enumerate(request.body_chain):
                record = request.records.get((K.HIDDEN, anchor)) if anchor else None
                if record and 0 < record["visible_count"] <= index + 1:
                    covered.update(range(index + 1 - record["visible_count"], index + 1))
        messages, chain, restored = [], [], 0
        for index, (message, anchor) in enumerate(
            zip(request.body[adapter.field], request.body_chain, strict=True)
        ):
            value = request.records.get((K.REASONING, anchor)) if anchor else None
            items = [message]
            if value and anchor not in request.thinking_as_text and index not in covered:
                items = adapter.restore_reasoning(messages, message, value)
                restored += items != [message]
            messages.extend(items)
            chain.extend(["" for _ in items[1:]] + [anchor])
        request.body[adapter.field], request.body_chain = messages, chain
        if restored:
            request.metrics["reasoning_restored"] = restored

    @classmethod
    def assembled(cls, request):
        """The body the upstream would get now, without changing the request."""
        candidate = replace(request, body=dict(request.body), metrics={})
        cls.assemble(candidate)
        return candidate.body

    async def measure(self, request):
        """Estimate the context: the last reply's usage plus what the client added after it.

        Usage counts only when its reply is still in this history after the latest
        cut, so usage from subagents, other branches or before a cut is ignored.
        Otherwise the estimate covers the whole body the upstream would get.
        """
        if request.parent:
            # The provider holds the history: its last count plus what this request adds.
            added = await asyncio.to_thread(estimate, request.messages)
            return request.parent.get("context", 0) + added
        usage = request.observation.value.get("usage", {})
        anchor, chain = usage.get("anchor"), request.capture_chain
        index = chain.index(anchor) if anchor and anchor in chain else -1
        if index > active_cut(request):
            tokens = usage.get("input_tokens", 0) + usage.get("output_tokens", 0)
            return tokens + await asyncio.to_thread(estimate, request.messages[index + 1 :])
        return await asyncio.to_thread(estimate, self.assembled(request))

    async def compact(self, request, credential, policy, summarize):
        """Replace the history before a new cut with a model-written summary.

        The summary covers only what the cut replaces, so every branch continuing these
        replies can reuse the record. Failures forward the full history and back off.
        """
        failed_at = request.observation.value.get("compaction", {}).get("failed_at", 0)
        cut = cut_point(request)
        if cut <= active_cut(request):
            return
        if time.time() - failed_at < BACKOFF_SECONDS:
            # The full history goes out again; the backoff runs from the failure itself.
            request.metrics["compaction_failed"] = "backoff"
            degrade(request.metrics, "compaction_failed", keep=True)
            return
        adapter = tool_protocol(request.protocol)
        body, kept = self.assembled(request), request.body[adapter.field][cut + 1 :]
        messages = body[adapter.field]
        span = messages[: len(messages) - len(kept)]
        # A continuation is cut in the middle of the turn, before the model answered.
        in_progress = request.kind == "continuation"
        started = time.monotonic()
        try:
            # Messages after the cut are new client input that hidden history never expands.
            if messages[len(span) :] != kept:
                raise SummaryError("cut_not_found")
            lookup = policy.capture and any(
                t["function"]["name"] == "openviking_session_history" for t in request.root["tools"]
            )
            instruction = summary_instruction(policy.summary_max_tokens, in_progress, lookup)
            limit = policy.summary_max_tokens
            ask = adapter.summary_request(body, span, instruction, limit)
            try:
                response = await summarize(request, ask)
            except SummaryError as error:
                # Models with a small output limit reject the headroom; ask for the bare cap.
                if error.reason != "summary_http_400":
                    raise
                ask = adapter.summary_request(body, span, instruction, limit, headroom=0)
                response = await summarize(request, ask)
            try:
                summary = adapter.summary_text(response)
            except SummaryError as error:
                # Anthropic summaries keep the tool choice for the cache, so a model may still
                # call a tool. Refusing its calls extends the request, which keeps the cache.
                if error.reason != "summary_tool_call":
                    raise
                ask = adapter.refuse_calls(ask, response, TOOLS_UNAVAILABLE)
                summary = adapter.summary_text(await summarize(request, ask))
            summary = summary.strip()
            if not summary:
                raise SummaryError("summary_empty")
        except SummaryError as error:
            request.metrics["compaction_ms"] = round((time.monotonic() - started) * 1000, 2)
            await self.compaction_failed(request, error.reason)
            return
        except Exception:
            logger.info(
                "gateway summary failed; using compaction fallback", extra={"degraded": True}
            )
            request.metrics["compaction_ms"] = round((time.monotonic() - started) * 1000, 2)
            await self.compaction_failed(request, "summary_failed")
            return
        anchor = request.capture_chain[cut]
        if in_progress:
            # First, so the hint names the session that receives the part being cut.
            await self.capture.save_cut(request, credential, anchor)
        hint = cut_hint(request, credential["user_id"], policy)
        opening = opening_block(request.records, request.chain)
        text = replacement_text(summary, hint, opening, in_progress)
        # A concurrent request may have written this cut first; its text wins.
        record = await self.store.replay.put(
            request.scope,
            request.session,
            K.REPLACEMENT,
            anchor,
            {"source": "compaction", "text": text, "tokens": token_estimate(text)},
        )
        request.records[K.REPLACEMENT, anchor] = record
        request.metrics.update(
            compaction_tokens=record["tokens"],
            compaction_ms=round((time.monotonic() - started) * 1000, 2),
        )
        # Later readers see the compacted context; the metric keeps the estimate that triggered it.
        request.context_tokens = await self.measure(request)
        if request.context_tokens >= policy.compaction_threshold * request.context_window:
            # What a cut cannot remove fills the window, so summarizing again soon cannot help.
            await self.compaction_failed(request, "still_over_threshold")

    async def compaction_failed(self, request, reason):
        request.metrics["compaction_failed"] = reason
        # Kept behind an earlier degradation, which may explain a cache miss.
        degrade(request.metrics, "compaction_failed", keep=True)
        failure = {"failed_at": time.time(), "reason": reason}
        await self.update_observation(request, lambda value: {**value, "compaction": failure})

    async def update_observation(self, request, change):
        """Apply ``change`` to the session's observation document, retrying on conflicts."""
        old = request.observation
        while True:
            value = change(dict(old.value))
            if value == old.value:
                return
            if await self.store.state.swap(request.scope, request.session, old, value):
                request.observation = Document(value, old.version + 1)
                return
            old = await get_state(self.store.state, request.scope, request.session)
