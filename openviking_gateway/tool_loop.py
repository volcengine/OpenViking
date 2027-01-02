# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""One hidden-tool lifecycle shared by native model protocol adapters."""

import asyncio
import copy
import re
import sys
import time

import async_timeout
import orjson

from .compaction import cut_messages
from .notices import tool_tail
from .observe import degrade, elapsed_ms
from .protocols import SSEDecoder, replays_reasoning, usage_of
from .records import RecordKind as K
from .tool_catalog import notice_head
from .tool_executor import UNKNOWN_OUTCOME
from .tool_protocols import reply_chain, tool_protocol
from .tool_protocols.common import (
    INPUT_USAGE_KEYS,
    PREFIX,
    ToolLoopError,
    ToolRound,
    add_usage,
    client_usage,
)
from .windows import ALONE, NEW_CONTEXT, window_number

REFUSED = "OpenViking tools are unavailable for the rest of this request; continue without them."
# A gateway tool called from the code a client tool runs, such as Codex's exec. Models
# also guess a prefix there (tools.mcp__openviking_search), so the name only has to end it.
NESTED = re.compile(r"\btools(?:\.|\[[\"'])\w*(" + PREFIX + r"\w+)(?:[\"']\])?\s*\(")
RETURNED = (
    "Not run: {} is an OpenViking Gateway tool. The gateway runs it, so it does not exist "
    "inside this tool. Call openviking_* tools directly as function calls and send this "
    "call again without them; if it only mentions the name, send it again unchanged."
)
STREAM_ERROR_MESSAGE = "Model stream failed"
# Transport failures of the model provider; a stream error event carries them as its type.
TRANSPORT_REASONS = {"upstream_timeout", "upstream_disconnected", "upstream_unreachable"}


def added_tokens(value):
    # Client history, schemas and images never consume the continuation budget.
    return (len(orjson.dumps(value)) + 2) // 3


def public_stream_error(value):
    """An upstream error restricted to protocol-level fields."""
    event: dict[str, object] = {"type": "error"}
    for key in ("code", "message"):
        if isinstance(value.get(key), str):
            event[key] = value[key]
    detail = value.get("error")
    if isinstance(detail, dict):
        safe_detail = {
            key: detail[key]
            for key in ("type", "code", "message")
            if isinstance(detail.get(key), str)
        }
        safe_detail.setdefault("message", STREAM_ERROR_MESSAGE)
        event["error"] = safe_detail
    elif "message" not in event:
        event["message"] = STREAM_ERROR_MESSAGE
    return event


class HiddenToolLoop:
    def __init__(self, prepared, executor, store, capture, saver=None, unsealer=None):
        """``saver`` is the kernel's capture pipeline; without one a cut is not saved early.

        ``unsealer`` puts values in the client's copy of its tool calls; the loop's own
        history and records keep the references.
        """
        self.prepared, self.executor, self.store, self.capture = prepared, executor, store, capture
        self.saver, self.unsealer = saver, unsealer
        self.protocol = prepared.protocol
        self.adapter = tool_protocol(self.protocol)(prepared.body)
        self.body = {
            **prepared.body,
            self.adapter.field: list(self.adapter.messages(prepared.body)),
        }
        self.policy = prepared.root["policy"]
        # A request without gateway tools comes here only to show the recall notice: every
        # call is the client's, nothing runs, and the reply takes as long as it takes.
        self.allowed = executor.allowed if prepared.tools_active else set()
        self.adapter.gateway_tools = self.allowed
        seconds = self.policy.get("tool_total_seconds")
        self.deadline = time.monotonic() + seconds if prepared.tools_active and seconds else None
        self.adapter.lead_with(prepared.reply_lead)
        self.transcript, self.usage, self.counted = [], {}, {}
        # Latest round's usage, for the client reply; ``usage`` sums them all.
        self.last_usage = {}
        # ``sent`` is ``final`` as the client gets it.
        self.final = self.sent = None
        self.hidden, self.window = False, None
        self.rounds, self.token_cost, self.refused = 0, 0, False
        self.returned = False
        # Beside each entry of the record's ``tools``: its call's arguments and result text.
        self.tool_content = []
        self.round = ToolRound([], [], {}, False)
        self.observe_upstream = None
        self.failed_response = None
        self.upstream_failed = False

    async def read(self, response):
        error = None
        try:
            async for event in self.read_round(response):
                yield event
        except BaseException as failure:
            error = failure
            self.failed_response = response
            self.upstream_failed = True
            raise
        finally:
            if self.observe_upstream and error is None:
                self.observe_upstream(self.adapter, response, None)

    async def read_round(self, response):
        adapter = self.adapter
        adapter.begin()
        if response.status >= 300:
            raise ToolLoopError(
                "Model upstream rejected a tool continuation",
                response.status,
                await response.read(),
                dict(response.headers),
                code="upstream_error",
            )
        if response.headers.get("content-encoding"):
            raise ToolLoopError("Compressed tool responses are unsupported")
        if not self.body.get("stream"):
            adapter.load(orjson.loads(await response.read()))
        else:
            if "text/event-stream" not in response.headers.get("content-type", ""):
                raise ToolLoopError("Expected an event stream")
            decoder, received = SSEDecoder(), 0
            async for chunk in response.content.iter_any():
                received += len(chunk)
                if received > 64 * 1024 * 1024:
                    raise ToolLoopError(
                        "Model stream exceeds tool response budget", code="tool_loop_limit"
                    )
                # Events that arrive together leave in one write, any before a failure included.
                events = []
                try:
                    events.extend(self.decode(decoder, chunk))
                finally:
                    if events:
                        yield b"".join(events)
            if decoder.buffer.strip():
                raise ToolLoopError(
                    "Incomplete model event stream", code="tool_upstream_incomplete"
                )
        self.round = adapter.end()
        response.close()

    def decode(self, decoder, chunk):
        """Client bytes for the upstream events ``chunk`` completes."""
        for frame in decoder.feed(chunk):
            value = decoder.data(frame)
            if value is None:
                continue
            if "error" in value or value.get("type") == "error":
                self.adapter.accumulate(value)
                raise ToolLoopError(
                    STREAM_ERROR_MESSAGE,
                    event=public_stream_error(value),
                    code="tool_upstream_stream_error",
                )
            for event in self.adapter.event(value):
                yield self.adapter.encode(event)

    def observe(self):
        self.transcript.extend(self.round.output)
        add_usage(self.usage, self.round.usage)
        if any(key in INPUT_USAGE_KEYS for key in self.round.usage) or (
            self.round.usage and not self.last_usage
        ):
            self.last_usage = copy.deepcopy(self.round.usage)
        normalized = usage_of({"usage": self.round.usage}, self.adapter.usage_excludes_cache)
        if normalized["input_tokens"]:
            # The latest round measures the window best; native tools read it here.
            self.capture.context_usage = normalized
            self.prepared.context_tokens = normalized["input_tokens"] + normalized["output_tokens"]
        if self.rounds:
            self.token_cost += normalized["output_tokens"] or added_tokens(self.round.output)
            self.prepared.metrics["hidden_upstream_calls"] = self.rounds
        prefix = "hidden_upstream_" if self.rounds else "first_upstream_"
        for key, value in normalized.items():
            self.prepared.metrics[prefix + key] = self.prepared.metrics.get(prefix + key, 0) + value
            if self.round.usage:
                # Rounds may report usage in different forms, so the log sums them read one by one.
                self.counted[key] = self.counted.get(key, 0) + value

    def stream(self, events):
        # Adapters update visible history either way; only streams send events.
        return [self.adapter.encode(e) for e in events] if self.body.get("stream") else []

    def closed(self):
        """Why gateway calls are refused from here on, or ``""``."""
        budget = self.policy.get("tool_total_tokens") or float("inf")
        rounds = self.policy.get("tool_max_rounds") or float("inf")
        if self.prepared.tools_closed or self.adapter.tool_choice(self.body) == "none":
            return "tools_closed"
        if self.rounds >= rounds:
            return "round_limit"
        return "token_budget" if self.token_cost >= budget else ""

    def nested(self, calls):
        """Each client call with the gateway tool it reaches for from inside its code.

        The client cannot run such a call: gateway tools exist only here. The gateway
        answers instead, once per request and only when it can answer every client call
        of the round; otherwise the calls go to the client as written. Only a call whose
        input is free text can be code: JSON arguments quote a command far more often.
        """
        if not self.allowed or self.returned or not self.round.tool_stop or self.closed():
            return []
        found = []
        for call in calls:
            names = NESTED.findall(call["function"]["arguments"]) if call.get("custom") else ()
            name = next((name for name in names if name in self.allowed), None)
            if not name:
                return []
            found.append((call, name))
        return found

    def tool_entry(self, name, call):
        """The record's entry for a gateway call; ``unknown`` stands if the request ends first."""
        written = self.adapter.invalid_arguments.get(
            call.get("id"), call["function"].get("arguments") or ""
        )
        entry = {"round": self.rounds + 1, "name": name, "outcome": "unknown"}
        self.prepared.metrics.setdefault("tools", []).append(entry)
        self.tool_content.append({"arguments": written})
        return entry

    def finish_entry(self, entry, result, skipped=False):
        """Complete the latest ``entry``; ``reason`` leaves ``result``: only the record gets it."""
        failed, content = result.get("failed", False), result["content"]
        reason = result.pop("reason", "tool_error" if failed else "")
        if skipped:
            entry["outcome"] = "skipped"
        elif content != UNKNOWN_OUTCOME:
            entry["outcome"] = "failed" if failed else "done"
        entry["result_bytes"] = len(content.encode())
        # Results are sealed only on their way to the model, so a sealing request repeats none.
        if not self.unsealer:
            self.tool_content[-1]["result"] = content
        if reason:
            entry["reason"] = reason

    async def execute(self, calls, returned=()):
        """Run gateway-owned calls, yielding the visible notice for each one.

        In a closed request, or once rounds or tokens run out, the calls are refused so
        the model goes on with the client's tools; calling again right after a refused
        round ends the request. ``returned`` are the client calls ``nested`` found: they
        get an answer that names the gateway tool, and no notice.
        """
        budget = self.policy.get("tool_total_tokens") or float("inf")
        closed = self.closed()
        if closed and self.refused:
            raise ToolLoopError(
                "Model exceeded the hidden tool round limit", code="tool_loop_limit"
            )
        self.refused = bool(closed)
        if not self.rounds:
            self.token_cost += added_tokens(calls)
        show = self.policy.get("show_tool_calls", True) and bool(calls)
        events = self.adapter.open_notice() if show else []
        results, window = [], None
        # A new window replaces the whole context, so it cannot share a round.
        crowded = len(self.round.calls) > 1 and any(
            call["function"]["name"] == NEW_CONTEXT for call in calls
        )
        for call in calls:
            skipped = closed or ("token_budget" if self.token_cost >= budget else "")
            if show:
                # The head streams before a slow call runs; its outcome follows.
                events.extend(self.adapter.notice("\n\n" + notice_head(call)))
                for event in self.stream(events):
                    yield event
            entry = self.tool_entry(call["function"]["name"], call)
            if skipped:
                result = {
                    "role": "tool",
                    "tool_call_id": call["id"],
                    "content": REFUSED,
                    "reason": skipped,
                }
            elif call.get("invalid_arguments"):
                result = {
                    "role": "tool",
                    "tool_call_id": call["id"],
                    "content": "Invalid tool arguments. Send a valid JSON object.",
                    "failed": True,
                    "reason": "invalid_arguments",
                }
            elif crowded:
                result = {
                    "role": "tool",
                    "tool_call_id": call["id"],
                    "content": ALONE,
                    "failed": True,
                    "reason": "new_context_not_alone",
                }
            else:
                started = time.monotonic()
                try:
                    result = await self.executor.execute(call)
                finally:
                    entry["duration_ms"] = elapsed_ms(started)
            window = result.pop("cut", window)
            skipped = result.pop("skipped", False) or skipped
            self.finish_entry(entry, result, skipped)
            if show:
                events = self.adapter.notice(tool_tail(result.get("failed", False), skipped))
            results.append(result)
            self.token_cost += added_tokens(result)
        if show:
            events.extend([*self.adapter.notice("\n\n"), *self.adapter.close_notice()])
            for event in self.stream(events):
                yield event
        for call, name in returned:
            result = {
                "role": "tool",
                "tool_call_id": call["id"],
                "content": RETURNED.format(name),
                "failed": True,
                "custom": True,
                "reason": "nested_call",
            }
            self.finish_entry(self.tool_entry(name, call), result)
            results.append(result)
            self.token_cost += added_tokens(result)
            self.returned = True
        if window:
            self.reset(*window)
            # Later rounds of this request may search the part the cut replaced.
            if self.saver:
                await self.saver.save_cut(self.prepared, self.executor.credential, window[0])
        else:
            results = self.adapter.results(results)
            self.transcript.extend(results)
            self.body[self.adapter.field].extend([*self.round.output, *results])
        self.rounds += 1
        self.hidden = True
        self.prepared.metrics.update(hidden_rounds=self.rounds, hidden_added_tokens=self.token_cost)
        if self.token_cost >= budget:
            self.prepared.metrics["tool_stop_reason"] = "token_budget"

    def reset(self, anchor, value):
        """Continue in the window the model started, cut the way the next request replays it."""
        start, chain = self.adapter.messages(self.prepared.body), self.prepared.capture_chain
        # Only system and developer messages follow the anchor in this request's body.
        index = len(start) - len(chain) + chain.index(anchor)
        self.body[self.adapter.field] = cut_messages(start, index, value["text"])
        self.transcript, self.window = [], (anchor, value)
        # Later native calls see the cut the way the next request replays it.
        self.prepared.records[K.REPLACEMENT, anchor] = value
        self.prepared.metrics.update(window=window_number(self.prepared), window_reset=True)

    async def persist(self):
        # The next request strips the recall notice before matching, so the anchor,
        # the visible count and the replaced span all go without it.
        visible = self.adapter.strip_lead(self.adapter.visible)
        anchor = reply_chain(self.prepared, visible)[-1] if visible else ""
        if self.window:
            # new_context refuses an anchor whose cut this request applies, so only a
            # concurrent request can have stored another header here first.
            await self.store.replay.put(
                self.prepared.scope, self.prepared.session, K.REPLACEMENT, *self.window
            )
        if self.hidden and anchor:
            value = {
                "messages": self.transcript,
                "visible_count": len(visible),
                "upstream_id": self.prepared.root["upstream_id"],
            }
            await self.store.replay.put(
                self.prepared.scope, self.prepared.session, K.HIDDEN, anchor, value
            )
            # A client that drops reasoning items resends the reply at another anchor,
            # which relaying recorded as the same reply; the transcript replaces it there too.
            dropped, _ = self.adapter.split_reasoning(visible)
            if dropped is not visible and replays_reasoning(self.prepared.upstream):
                other = reply_chain(self.prepared, dropped)[-1]
                if dropped and other:
                    await self.store.replay.put(
                        self.prepared.scope,
                        self.prepared.session,
                        K.HIDDEN,
                        other,
                        {**value, "visible_count": len(dropped)},
                    )
        elif self.hidden:
            degrade(self.prepared.metrics, "hidden_reply_without_anchor")
        self.final = self.adapter.final(client_usage(self.usage, self.last_usage))
        # The combined reply reads like any relayed one: calls left for the client
        # hand the turn off, and the continuation that ends it is captured.
        self.capture.nonstream(self.final)
        self.capture.usage = self.counted or self.capture.usage
        self.prepared.metrics["hidden_rounds"] = self.rounds

    def error(self, error: Exception) -> bytes:
        code = getattr(error, "code", None)
        if isinstance(error, ToolLoopError) and error.event is not None:
            events = self.adapter.upstream_error(error.event)
        elif code in TRANSPORT_REASONS:
            # A provider failure is named by its reason, as on a stream without tools.
            events = self.adapter.error(str(error), kind=code)
        else:
            events = self.adapter.error(str(error))
        return b"".join(self.adapter.encode(event) for event in events)

    async def run(self, response, send):
        """Publish the terminal event only after the exact transcript is durable."""
        limit = async_timeout.timeout_at(self.deadline)
        try:
            async with limit:
                while True:
                    async for event in self.read(response):
                        yield event
                    self.observe()
                    owned, client = [], []
                    for call in self.round.calls:
                        if not self.prepared.tools_active:
                            # Every call is the client's, whatever its shape: a Chat custom
                            # tool call has no `function` (such tools keep gateway tools out).
                            client.append(call)
                            continue
                        name = call["function"]["name"]
                        if name.startswith(PREFIX) and name not in self.allowed:
                            raise ToolLoopError(
                                "Model called an unavailable gateway tool", code="tool_call_invalid"
                            )
                        (owned if name in self.allowed else client).append(call)
                    if owned and not self.round.tool_stop:
                        raise ToolLoopError(
                            "Gateway tool call has an invalid stop reason",
                            code="tool_call_invalid",
                        )
                    returned = self.nested(client)
                    if returned:
                        client = []
                    if owned or returned:
                        async for event in self.execute(owned, returned):
                            yield event
                    published = self.adapter.publish_calls(client)
                    if self.unsealer and published and self.body.get("stream"):
                        published = await self.unsealer.events(self.protocol, published)
                    for event in self.stream(published):
                        yield event
                    if client or not (owned or returned):
                        await self.persist()
                        self.sent = self.final
                        if self.unsealer:
                            self.sent = await self.unsealer.reply(self.protocol, self.final)
                            self.prepared.metrics["secrets_unsealed"] = self.unsealer.unsealed
                        if self.body.get("stream"):
                            for event in self.adapter.terminal(self.sent):
                                yield self.adapter.encode(event)
                        return
                    remaining = self.deadline and max(0.01, self.deadline - time.monotonic())
                    try:
                        response = await send(self.body, remaining)
                    except BaseException:
                        self.upstream_failed = True
                        self.failed_response = None
                        self.adapter.begin()
                        raise
        except (ValueError, TypeError, KeyError, IndexError) as error:
            raise ToolLoopError("Invalid model tool response") from error
        except asyncio.TimeoutError as error:
            # The upstream's own wait can run out before the loop's deadline. The clock
            # decides, not only the flag: on Python 3.10 an inner timer that fired at the
            # same time turns the cancellation into a TimeoutError and the flag stays unset.
            reached = self.deadline is not None and time.monotonic() >= self.deadline
            if not (limit.expired or reached):
                raise ToolLoopError(
                    "Model upstream did not answer in time", 504, code="upstream_timeout"
                ) from error
            raise ToolLoopError(
                "Hidden tool request timed out", 504, code="tool_loop_timeout"
            ) from error
        finally:
            if self.observe_upstream and self.upstream_failed:
                self.observe_upstream(self.adapter, self.failed_response, sys.exc_info()[1])
                self.failed_response = None
                self.upstream_failed = False
            response.close()
