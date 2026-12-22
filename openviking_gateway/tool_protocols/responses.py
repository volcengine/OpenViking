# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Stateless Responses output items and a single numbered event stream."""

import copy
import uuid

from ..notices import without_recall_notice
from ..protocols import string_type, text_content
from .common import (
    PREFIX,
    SUMMARY_HEADROOM,
    StreamEvent,
    SummaryError,
    ToolLoopError,
    ToolProtocol,
    ToolRound,
    append_text,
    call,
    edit_replies,
)

CLIENT_CALLS = {"function_call", "custom_tool_call"}
TOOL_OUTPUTS = {"function_call_output", "custom_tool_call_output"}
ANNOUNCEMENTS = {"response.created", "response.in_progress"}
# How the ids of the gateway's own notice items start.
NOTICE_ID = "msg_ovgw-"
RESPONSE_ERROR_CODES = frozenset(
    {
        "server_error",
        "rate_limit_exceeded",
        "invalid_prompt",
        "data_residency_mismatch",
        "bio_policy",
        "misalignment_policy_violation",
        "vector_store_timeout",
        "invalid_image",
        "invalid_image_format",
        "invalid_base64_image",
        "invalid_image_url",
        "image_too_large",
        "image_too_small",
        "image_parse_error",
        "image_content_policy_violation",
        "invalid_image_mode",
        "image_file_too_large",
        "unsupported_image_media_type",
        "empty_image_file",
        "failed_to_download_image",
        "image_file_not_found",
    }
)
RATE_LIMIT_ERROR_ALIASES = frozenset(
    {"429", "rate_limit", "rate_limit_error", "too_many_requests", "upstream_rate_limit"}
)


def response_error_code(detail):
    """Map provider errors into the Responses API's ResponseError code enum."""
    candidates = (detail.get("code"), detail.get("type"))
    if any(value in RATE_LIMIT_ERROR_ALIASES for value in candidates):
        return "rate_limit_exceeded"
    return next(
        (value for value in candidates if value in RESPONSE_ERROR_CODES),
        "server_error",
    )


def is_reference(item):
    return string_type(item) == "item_reference"


def without_notice_references(body):
    """``body`` without references to the gateway's notices, which no provider stored."""
    items = body.get("input")
    if not isinstance(items, list):
        return body
    kept = [
        item
        for item in items
        if not (is_reference(item) and str(item.get("id")).startswith(NOTICE_ID))
    ]
    return body if len(kept) == len(items) else {**body, "input": kept}


class ResponsesProtocol(ToolProtocol):
    field = "input"
    id_prefix = "resp_"
    summary_drops = ("text.format",)
    reply_ends = frozenset({"completed"})

    @classmethod
    def messages(cls, body):
        content = body.get("input", [])
        return [{"role": "user", "content": content}] if isinstance(content, str) else content

    @classmethod
    def enhanced_supported(cls, body):
        # A conversation object or a background reply is not followed.
        if body.get("conversation") or body.get("background"):
            return False
        if not cls.stored(body):
            # Its reply cannot be continued by id, so hidden rounds could not chain from it.
            return not cls.parent_id(body)
        # Referenced items are with the provider only.
        items = body.get("input")
        return not (isinstance(items, list) and any(map(is_reference, items)))

    @staticmethod
    def stored(body):
        return body.get("store") is not False

    @staticmethod
    def parent_id(body):
        parent = body.get("previous_response_id")
        return parent if isinstance(parent, str) else ""

    @classmethod
    def chained(cls, body, tail, pending):
        body = {**body, "previous_response_id": tail}
        if pending:
            body["input"] = [*pending, *cls.messages(body)]
        return body

    @staticmethod
    def is_reply(message):
        return message.get("role") == "assistant" or string_type(message) in {
            "reasoning",
            *CLIENT_CALLS,
        }

    @staticmethod
    def accepts_context(message):
        return message.get("role") == "user" or string_type(message) in TOOL_OUTPUTS

    @staticmethod
    def append_context(message, text):
        if string_type(message) in TOOL_OUTPUTS:
            append_text(message, "output", text, "input_text", joins_strings=True)
        else:
            append_text(message, "content", text, "input_text")

    @staticmethod
    def wire_tools(tools):
        return [{"type": "function", **t["function"], "strict": False} for t in tools]

    @classmethod
    def strip_lead(cls, messages):
        # A reply is a run of output items: only the first item of each run can hold the
        # lead, and an item that held nothing else was the gateway's own.
        def rebuild(message, content, previous):
            if cls.is_reply(previous):
                return message
            return {**message, "content": content} if content else None

        return edit_replies(messages, without_recall_notice, rebuild, first=True)

    @classmethod
    def block_reason(cls, body):
        if any(m.get("type") == "item_reference" for m in cls.messages(body)):
            return "tools_require_full_history"
        return ToolProtocol.block_reason(body)

    @classmethod
    def add_tools(cls, body, tools):
        super().add_tools(body, tools)
        if cls.stored(body):
            # The provider keeps the reasoning, and no round resends it.
            return
        body["include"] = list(
            dict.fromkeys([*body.get("include", []), "reasoning.encrypted_content"])
        )

    @staticmethod
    def split_reasoning(output):
        # Only plain-text reasoning can be resent; summaries and encrypted content cannot.
        visible, reasoning, pending = [], {}, []
        for item in output:
            if item.get("type") == "reasoning":
                content = item.get("content")
                if isinstance(content, list) and any(
                    isinstance(part, dict) and isinstance(part.get("text"), str) and part["text"]
                    for part in content
                ):
                    pending.append(item)
                continue
            if pending:
                reasoning[len(visible)] = {"items": pending}
                pending = []
            visible.append(item)
        return visible, reasoning

    @staticmethod
    def restore_reasoning(previous, message, value):
        if previous and previous[-1].get("type") == "reasoning":
            return [message]
        return [*value["items"], message]

    @classmethod
    def summary_request(cls, body, messages, instruction, max_tokens, headroom=SUMMARY_HEADROOM):
        request = super().summary_request(body, messages, instruction, max_tokens)
        # OpenAI's prompt cache does not depend on the tool choice.
        if request.get("tools"):
            cls.disable_tools(request)
        # Some models reason without a reasoning field, so the headroom does not depend on it.
        request["max_output_tokens"] = max_tokens + headroom
        # Nothing continues it by id, and the client could not delete a copy it never saw.
        request["store"] = False
        return request

    @staticmethod
    def summary_text(response):
        output = response.get("output") or []
        if any(item.get("type") in CLIENT_CALLS for item in output):
            raise SummaryError("summary_tool_call")
        if response.get("status") != "completed":
            raise SummaryError("summary_incomplete")
        return "\n".join(text_content(item) for item in output if item.get("type") == "message")

    def __init__(self, body):
        super().__init__(body)
        self.sequence = 0

    def begin(self):
        super().begin()
        self.indices, self.buffered, self.items = {}, {}, {}
        self.announce, self.closed = not self.started, set()
        self.completed = False

    def encode(self, value):
        value = {**value, "sequence_number": self.sequence}
        if "response_id" in value:
            value["response_id"] = self.identifier
        if "response" in value:
            value["response"] = self.public_response(value["response"])
        self.sequence += 1
        return super().encode(value)

    def public_response(self, value):
        value = {**value, "id": self.identifier}
        if isinstance(value.get("tools"), list):
            value["tools"] = [t for t in value["tools"] if not t.get("name", "").startswith(PREFIX)]
        if "previous_response_id" in value:
            # The upstream names the reply the gateway continued, which the client may not know.
            value["previous_response_id"] = self.parent or None
        return value

    def adopt(self, response):
        """Show a stored reply under its first round's id, which the provider can resolve."""
        if self.stored(self.body) and not self.started:
            self.identifier = response.get("id") or self.identifier
        self.started = True

    def accumulate(self, value):
        kind = value.get("type")
        if kind in {"response.completed", "response.incomplete", "response.failed"}:
            self.envelope = copy.deepcopy(value["response"])
            self.finish = self.envelope.get("status")
            self.usage = self.envelope.get("usage") or {}
            self.output = self.envelope.get("output") or []
            self.completed = True
        elif kind in {"response.output_item.added", "response.output_item.done"}:
            index = value["output_index"]
            self.items[index] = copy.deepcopy(value["item"])
            if kind == "response.output_item.done":
                self.closed.add(index)

    def event(self, value):
        self.accumulate(value)
        # The lead is output item 0, after the announcements; upstream items follow it.
        lead = [] if value["type"] in ANNOUNCEMENTS else self.lead_notice()
        return [*lead, *self.project(value)]

    def project(self, value):
        """The client-visible events for one accumulated upstream event."""
        kind = value["type"]
        if kind in ANNOUNCEMENTS:
            if self.announce:
                self.envelope = copy.deepcopy(value["response"])
                self.adopt(value["response"])
                return [{**value, "response": {**value["response"], "output": []}}]
            return []
        if kind in {"response.completed", "response.incomplete"}:
            return []
        if kind == "response.failed":
            raise ToolLoopError("Model response failed", code="tool_upstream_stream_error")
        if "output_index" in value:
            index = value["output_index"]
            if kind == "response.output_item.added":
                item = self.items[index]
                if item["type"] in CLIENT_CALLS:
                    self.buffered[index] = []
                else:
                    self.indices[index] = len(self.visible)
                    self.visible.append(copy.deepcopy(item))
            if kind == "response.output_item.done" and index in self.indices:
                self.visible[self.indices[index]] = self.items[index]
            if index in self.buffered:
                self.buffered[index].append(value)
                return []
            return [{**value, "output_index": self.indices[index]}]
        # Events without an output item cannot expose a gateway function call.
        return [{**value, **({"response_id": self.identifier} if "response_id" in value else {})}]

    def load(self, value):
        self.envelope = copy.deepcopy(value)
        self.adopt(value)
        self.finish, self.usage = value.get("status"), value.get("usage") or {}
        self.output = copy.deepcopy(value.get("output") or [])
        self.lead_notice()
        self.visible.extend(item for item in self.output if item["type"] not in CLIENT_CALLS)
        self.completed = True

    def assembled(self):
        # Only the terminal response carries the whole output.
        if not self.completed:
            return None, None
        text = "\n".join(text_content(item) for item in self.output)
        return {"role": "assistant", "content": text}, self.output

    @staticmethod
    def has_calls(output):
        return any(item.get("type") in CLIENT_CALLS for item in output)

    def end(self):
        if not self.completed or self.finish not in {"completed", "incomplete"}:
            raise ToolLoopError(
                "Incomplete Responses event stream", code="tool_upstream_incomplete"
            )
        if self.body.get("stream"):
            # Prefer terminal output for opaque fields; done events are complete
            # items when a sparse terminal omits the entire output.
            if not self.output and self.items:
                indexes = set(self.items)
                if indexes == set(range(len(indexes))) and self.closed == indexes:
                    self.output = [self.items[index] for index in range(len(indexes))]
            if set(self.items) != set(range(len(self.output))) or self.closed != set(self.items):
                raise ToolLoopError("Responses output items are missing")
            for index, item in enumerate(self.output):
                if index in self.indices:
                    self.visible[self.indices[index]] = item
        self.calls = [
            {
                **call(
                    item["call_id"],
                    (item.get("namespace", "") + "." if item.get("namespace") else "")
                    + item["name"],
                    item.get("arguments", item.get("input", "")),
                ),
                **({"custom": True} if item["type"] == "custom_tool_call" else {}),
            }
            for item in self.output
            if item["type"] in CLIENT_CALLS
        ]

        return ToolRound(
            self.output,
            self.calls,
            self.usage,
            self.finish == "completed",
            # Some providers keep no reply, whatever the request asked for.
            "" if self.envelope.get("store") is False else self.envelope.get("id") or "",
        )

    def publish_calls(self, client):
        ids, events = {c["id"] for c in client}, []
        for original_index, item in enumerate(self.output):
            if item["type"] not in CLIENT_CALLS or item["call_id"] not in ids:
                continue
            index = len(self.visible)
            self.visible.append(item)
            events.extend(
                {**event, "output_index": index} for event in self.buffered.get(original_index, [])
            )
        return events

    def open_notice(self):
        # Notices are a gateway-written assistant message, streamed like a model's.
        item = {
            "id": NOTICE_ID + uuid.uuid4().hex,
            "type": "message",
            "status": "in_progress",
            "content": [],
            "role": "assistant",
        }
        part = {"type": "output_text", "annotations": [], "text": ""}
        index = len(self.visible)
        events = [
            {"type": "response.output_item.added", "output_index": index, "item": dict(item)},
            {
                "type": "response.content_part.added",
                "output_index": index,
                "item_id": item["id"],
                "content_index": 0,
                "part": dict(part),
            },
        ]
        self.visible.append({**item, "content": [part]})
        return events

    def notice(self, text):
        item = self.visible[-1]
        item["content"][0]["text"] += text
        return [
            {
                "type": "response.output_text.delta",
                "output_index": len(self.visible) - 1,
                "item_id": item["id"],
                "content_index": 0,
                "delta": text,
            }
        ]

    def close_notice(self):
        item = self.visible[-1]
        item["status"] = "completed"
        part = item["content"][0]
        place = {"output_index": len(self.visible) - 1, "item_id": item["id"], "content_index": 0}
        return [
            {"type": "response.output_text.done", **place, "text": part["text"]},
            {"type": "response.content_part.done", **place, "part": dict(part)},
            {
                "type": "response.output_item.done",
                "output_index": place["output_index"],
                "item": copy.deepcopy(item),
            },
        ]

    def results(self, results):
        # Only a client call the gateway answers itself can be a custom one.
        return [
            {
                "type": ("custom_tool_call" if r.get("custom") else "function_call") + "_output",
                "call_id": r["tool_call_id"],
                "output": r["content"],
            }
            for r in results
        ]

    def continuation(self, body, round, results):
        if round.id and self.stored(body):
            # The provider holds everything up to the round.
            return {**body, "previous_response_id": round.id, "input": results}
        return super().continuation(body, round, results)

    def final(self, usage):
        return self.public_response({**self.envelope, "output": self.visible, "usage": usage})

    def terminal(self, final):
        return [{"type": "response." + self.finish, "response": final}]

    def error(self, message, kind="gateway_tool_error") -> list[StreamEvent]:
        # Responses clients read error codes from a fixed set; the reason stays in the message.
        return self.failed("server_error", message)

    def upstream_error(self, event) -> list[StreamEvent]:
        detail = event.get("error")
        detail = detail if isinstance(detail, dict) else event
        message = detail.get("message") or "Model stream failed"
        return self.failed(response_error_code(detail), message)

    def failed(self, code, message) -> list[StreamEvent]:
        return [
            {
                "type": "response.failed",
                "response": {
                    **self.envelope,
                    "object": "response",
                    "model": self.body.get("model"),
                    "status": "failed",
                    "error": {"code": code, "message": message},
                    "incomplete_details": None,
                    "output": self.visible,
                },
            }
        ]
