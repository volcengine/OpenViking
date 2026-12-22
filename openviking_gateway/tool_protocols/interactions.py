# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Gemini Interactions steps and a single stream of re-indexed step events."""

import copy

import orjson

from ..notices import without_recall_notice
from ..protocols import prefix_chain, string_type, text_content
from .common import (
    PREFIX,
    SummaryError,
    ToolLoopError,
    ToolProtocol,
    ToolRound,
    append,
    call,
    edit_replies,
    sse,
    strip_notices,
    without,
)

CONTENT_TYPES = {"text", "image", "audio", "document", "video"}
ROLES = {"user_input": "user", "model_output": "assistant", "system_input": "system"}
# Steps a request brings; a reply that lists them only echoes the request.
INPUT_STEPS = {"user_input", "function_result", "system_input"}
ANNOUNCEMENTS = {"interaction.created", "interaction.status_update"}
# Statuses of a reply that holds what the model wrote, cut off or not.
ENDINGS = {"completed", "requires_action", "incomplete", "requires_continuation"}
MEDIA_CONFIG = ("image_config", "video_config", "transcription_config", "structured_speech_config")


def is_output(step):
    return string_type(step) == "model_output"


def is_call(step):
    return string_type(step) == "function_call"


class InteractionsProtocol(ToolProtocol):
    field = "input"
    canonicalizes_history = True
    reply_ends = frozenset({"completed", "requires_action"})
    cuts_history = False

    @classmethod
    def messages(cls, body):
        value = body.get("input", [])
        if isinstance(value, str):
            value = [{"type": "text", "text": value}]
        elif isinstance(value, dict):
            value = [value]
        if (
            isinstance(value, list)
            and value
            and all(string_type(v) in CONTENT_TYPES for v in value)
        ):
            return [{"type": "user_input", "content": value}]
        return value

    @classmethod
    def view(cls, messages):
        return [cls.seen(m) for m in messages]

    @staticmethod
    def seen(step):
        kind = string_type(step)
        if kind in ROLES:
            return {"role": ROLES[kind], "content": step.get("content") or []}
        if kind == "function_result":
            return {
                "role": "tool",
                "tool_call_id": step.get("call_id"),
                "content": step.get("result", ""),
            }
        return step

    @classmethod
    def read(cls, body):
        steps = cls.messages(body)
        added = [s["added_tools"] for s in steps if isinstance(s.get("added_tools"), list)]
        return {
            **body,
            "instructions": body.get("system_instruction") or "",
            "input": cls.view(steps),
            "additional_tools": [tool for tools in added for tool in tools],
        }

    @staticmethod
    def canonical(message):
        """What identifies a viewed step, however a client rebuilt it from its own parts."""
        content = message.get("content")
        if message.get("role") == "assistant" and isinstance(content, list):
            parts = [
                {"type": "text", "text": p.get("text", "")} if string_type(p) == "text" else p
                for p in content
            ]
            return {"role": "assistant", "content": parts}
        if message.get("role") or not string_type(message):
            return message
        if is_call(message):
            return {k: message.get(k) for k in ("type", "id", "name", "arguments")}
        # Thoughts and built-in tool steps: their place and identity, not their payload.
        return {k: message[k] for k in ("type", "id", "call_id") if k in message}

    @classmethod
    def places(cls, messages):
        # Some clients merge adjacent model_output steps when they resend a reply.
        places, previous = [], False
        for message in cls.view(messages):
            output = message.get("role") == "assistant" and isinstance(message["content"], list)
            places.append((places[-1] if places else -1) + (not (output and previous)))
            previous = output
        return places

    @classmethod
    def history_chain(cls, messages, after=()):
        places, joined = cls.places(messages), {}
        for place, message in zip(places, cls.view(messages), strict=True):
            step = cls.canonical(message)
            if place in joined:
                step["content"] = [*joined[place]["content"], *step["content"]]
            joined[place] = step
        chain = prefix_chain(list(joined.values()), after)
        return [chain[place] for place in places]

    @staticmethod
    def text_reply(body):
        """Whether the body asks for a text reply, as far as the body says."""
        modalities = body.get("response_modalities") or []
        formats = body.get("response_format") or []
        formats = formats if isinstance(formats, list) else [formats]
        config = body.get("generation_config") or {}
        return (
            isinstance(modalities, list)
            and all(str(m).lower() == "text" for m in modalities)
            and all(isinstance(f, dict) and f.get("type", "text") == "text" for f in formats)
            and isinstance(body.get("response_mime_type") or "", str)
            and isinstance(config, dict)
            and all(config.get(key) is None for key in MEDIA_CONFIG)
        )

    @classmethod
    def enhanced_supported(cls, body):
        # An agent runs its own loop, and a background reply is not followed.
        if "agent" in body or body.get("background") or not cls.text_reply(body):
            return False
        # A reply that is not stored cannot be continued by id, so hidden rounds could not chain.
        return cls.stored(body) or not cls.parent_id(body)

    @staticmethod
    def stored(body):
        return body.get("store") is not False

    @staticmethod
    def parent_id(body):
        parent = body.get("previous_interaction_id")
        return parent if isinstance(parent, str) else ""

    @classmethod
    def chained(cls, body, tail, pending):
        body = {**body, "previous_interaction_id": tail}
        if pending:
            body["input"] = [*pending, *cls.messages(body)]
        return body

    @staticmethod
    def is_reply(message):
        if role := message.get("role"):
            return role == "assistant"
        kind = string_type(message)
        return bool(kind) and kind not in INPUT_STEPS

    @staticmethod
    def tool_choice(body):
        config = body.get("generation_config")
        return (config.get("tool_choice") if isinstance(config, dict) else None) or "auto"

    @classmethod
    def block_reason(cls, body):
        tools = body.get("tools") or []
        if tools and not any(string_type(t) == "function" for t in tools):
            # Function tools beside built-in ones turn on a preview mode with its own limits.
            return "tools_builtin_only"
        allowed = cls.tool_choice(body) in ("auto", "validated", "none")
        return "" if allowed else "tools_forced_choice"

    @staticmethod
    def wire_tools(tools):
        return [{"type": "function", **t["function"]} for t in tools]

    @classmethod
    def strip_lead(cls, messages):
        # A reply is a run of steps that starts with the lead; a step that held nothing
        # else was the gateway's own.
        def rebuild(message, content, previous):
            if cls.is_reply(previous):
                return message
            return {**message, "content": content} if content else None

        return edit_replies(messages, without_recall_notice, rebuild, first=True, where=is_output)

    @staticmethod
    def omit_hidden_history(messages):
        return strip_notices(messages, where=is_output)

    @staticmethod
    def summary_text(response):
        steps = response.get("steps") or []
        if any(map(is_call, steps)):
            raise SummaryError("summary_tool_call")
        if response.get("status") != "completed":
            raise SummaryError("summary_incomplete")
        return "\n".join(text_content(step) for step in steps if is_output(step))

    def __init__(self, body):
        super().__init__(body)
        # The first round's id, whatever it is: a reply that is not stored has none.
        self.identifier = None
        self.first_usage = {}

    def begin(self):
        super().begin()
        self.steps, self.arguments, self.indices, self.buffered = {}, {}, {}, {}
        self.closed, self.invalid_arguments = set(), set()
        self.first, self.completed = not self.started, False

    def encode(self, value):
        if value is None:
            return b"event: done\ndata: [DONE]\n\n"
        # A resume cursor belongs to one upstream round's stream, not to this one.
        value = {k: v for k, v in value.items() if k != "event_id"}
        if "interaction_id" in value:
            value["interaction_id"] = self.identifier or ""
        if isinstance(value.get("interaction"), dict):
            value["interaction"] = self.public(value["interaction"])
        return b"event: " + value["event_type"].encode() + b"\n" + sse(value)

    def public(self, interaction):
        value = {**interaction, "id": self.identifier}
        if isinstance(value.get("tools"), list):
            value["tools"] = [t for t in value["tools"] if not t.get("name", "").startswith(PREFIX)]
        if "previous_interaction_id" in value:
            # The upstream names the reply the gateway continued, which the client may not know.
            value["previous_interaction_id"] = self.parent or None
        for key in ("id", "previous_interaction_id"):
            if value.get(key, "") is None:
                del value[key]
        return value

    def adopt(self, interaction):
        """Show the reply under its first round's id, which the provider can resolve."""
        if not self.started:
            self.identifier = interaction.get("id")
        self.started = True

    def accumulate(self, value):
        kind, index = value.get("event_type"), value.get("index")
        if kind == "interaction.completed":
            self.envelope = copy.deepcopy(value["interaction"])
            self.finish, self.usage = self.envelope.get("status"), self.envelope.get("usage") or {}
            self.completed = True
        elif kind == "step.start":
            self.steps[index] = copy.deepcopy(value["step"])
        elif index not in self.steps:
            # A stream resumed by event id can start in the middle of a step.
            return
        elif kind == "step.delta":
            self.extend(index, value["delta"])
        elif kind == "step.stop":
            self.closed.add(index)
            if arguments := self.arguments.get(index):
                step = self.steps[index]
                try:
                    step["arguments"] = orjson.loads(arguments)
                except orjson.JSONDecodeError:
                    step["arguments"] = {}
                    self.invalid_arguments.add(step.get("id"))

    def extend(self, index, delta):
        step, kind = self.steps[index], string_type(delta)
        if kind == "arguments_delta":
            append(self.arguments, index, delta.get("arguments") or "")
        elif kind == "text":
            content = step.setdefault("content", [])
            if not content or string_type(content[-1]) != "text":
                content.append({"type": "text", "text": ""})
            append(content[-1], "text", delta["text"])
        elif kind in ("text_annotation_delta", "image_annotation_delta"):
            if content := step.get("content"):
                annotations = content[-1].setdefault("annotations", [])
                annotations.extend(copy.deepcopy(delta.get("annotations") or []))
        elif kind == "thought_summary":
            # Each delta is a new summary item, not more of the last one.
            if "content" in delta:
                step.setdefault("summary", []).append(copy.deepcopy(delta["content"]))
        elif kind in CONTENT_TYPES:
            step.setdefault("content", []).append(copy.deepcopy(delta))
        else:
            # A signature, or a built-in tool step's fields under the step's own type.
            step.update({k: copy.deepcopy(v) for k, v in delta.items() if k != "type"})

    def event(self, value):
        self.accumulate(value)
        # The lead is step 0, after the announcements; upstream steps follow it.
        lead = [] if value["event_type"] in ANNOUNCEMENTS else self.lead_notice()
        return [*lead, *self.project(value)]

    def project(self, value):
        """The client-visible events for one accumulated upstream event."""
        kind = value["event_type"]
        if kind == "interaction.created":
            if not self.first:
                return []
            self.adopt(value["interaction"])
            return [value]
        if kind == "interaction.status_update":
            # Any other status is a round's own, such as one that ends in a hidden call.
            return [value] if self.first and value.get("status") == "in_progress" else []
        if kind == "interaction.completed":
            return []
        if not self.first:
            # Counts since the start of this round's stream, not of the reply.
            value = without(without(value, "usage"), "metadata.total_usage")
        if "index" not in value:
            return [value]
        index = value["index"]
        if kind == "step.start":
            step = self.steps[index]
            if is_call(step):
                self.buffered[index] = []
            elif string_type(step) not in INPUT_STEPS:
                self.indices[index] = len(self.visible)
                self.visible.append(step)
        if index in self.buffered:
            self.buffered[index].append(value)
        return [{**value, "index": self.indices[index]}] if index in self.indices else []

    def load(self, value):
        self.envelope = copy.deepcopy(value)
        self.finish, self.usage = value.get("status"), value.get("usage") or {}
        self.steps = dict(enumerate(self.envelope.get("steps") or []))
        self.completed = True
        self.lead_notice()
        self.visible.extend(step for step in self.model_steps() if not is_call(step))

    def model_steps(self):
        """The reply's own steps, as the terminal event has them when it has any."""
        steps = self.envelope.get("steps") or [self.steps[i] for i in sorted(self.steps)]
        return [step for step in steps if string_type(step) not in INPUT_STEPS]

    def assembled(self):
        if not self.completed:
            return None, None
        output = self.model_steps()
        text = "\n".join(text_content(step) for step in output if is_output(step))
        return {"role": "assistant", "content": text}, output

    @staticmethod
    def has_calls(output):
        return any(map(is_call, output))

    def end(self):
        if (
            not self.completed
            or self.finish not in ENDINGS
            or (
                self.body.get("stream")
                and not (self.closed == set(self.steps) == set(range(len(self.steps))))
            )
        ):
            raise ToolLoopError("Incomplete interaction", code="tool_upstream_incomplete")
        self.adopt(self.envelope)
        if self.first:
            self.first_usage = self.usage
        self.output = self.model_steps()
        self.calls = [
            {
                **call(step["id"], step["name"], orjson.dumps(step["arguments"]).decode()),
                **({"invalid_arguments": True} if step["id"] in self.invalid_arguments else {}),
            }
            for step in self.output
            if is_call(step)
        ]
        # A reply that is not stored goes on from a token and what the client resends: a hidden
        # round would lack the part before it, and the client's next request the hidden round.
        resumed = self.body.get("continuation_token") and any(
            c["function"]["name"] in self.gateway_tools for c in self.calls
        )
        cut_off = not self.first and self.envelope.get("continuation_token")
        if (resumed or cut_off) and not self.stored(self.body):
            raise ToolLoopError(
                "A cut-off reply cannot be continued across OpenViking tool calls",
                code="tool_upstream_incomplete",
            )
        return ToolRound(
            self.output,
            self.calls,
            self.usage,
            self.finish == "requires_action",
            self.envelope.get("id") or "",
        )

    def publish_calls(self, client):
        ids, events = {c["id"] for c in client}, []
        for original_index, step in sorted(self.steps.items()):
            if not is_call(step) or step["id"] not in ids:
                continue
            index = len(self.visible)
            self.visible.append(step)
            events.extend(
                {**event, "index": index} for event in self.buffered.get(original_index, [])
            )
        return events

    def open_notice(self):
        # Notices are a gateway-written model_output step, streamed like a model's.
        index = len(self.visible)
        self.visible.append({"type": "model_output", "content": [{"type": "text", "text": ""}]})
        return [{"event_type": "step.start", "index": index, "step": {"type": "model_output"}}]

    def notice(self, text):
        self.visible[-1]["content"][0]["text"] += text
        delta = {"type": "text", "text": text}
        return [{"event_type": "step.delta", "index": len(self.visible) - 1, "delta": delta}]

    def close_notice(self):
        return [{"event_type": "step.stop", "index": len(self.visible) - 1}]

    def results(self, results):
        names = {c["id"]: c["function"]["name"] for c in self.calls}
        return [
            {
                "type": "function_result",
                "call_id": r["tool_call_id"],
                "name": names[r["tool_call_id"]],
                "result": [{"type": "text", "text": r["content"]}],
                **({"is_error": True} if r.get("failed") else {}),
            }
            for r in results
        ]

    def continuation(self, body, round, results):
        # The token resumed the round that has now ended.
        body = without(body, "continuation_token")
        if round.id and self.stored(body):
            # The provider holds everything up to the round.
            return {**body, "previous_interaction_id": round.id, "input": results}
        return super().continuation(body, round, results)

    def final(self, usage):
        # Sums hold for counters only: breakdown lists are the last round's, and the
        # initial input is the first round's.
        usage = {k: v for k, v in usage.items() if not isinstance(v, list)}
        usage.update({k: v for k, v in self.usage.items() if isinstance(v, list)})
        if "initial_input_tokens" in self.first_usage:
            usage["initial_input_tokens"] = self.first_usage["initial_input_tokens"]
        return self.public({**self.envelope, "steps": self.visible, "usage": usage})

    def terminal(self, final):
        interaction = without(final, "steps")
        return [{"event_type": "interaction.completed", "interaction": interaction}, None]

    def error(self, message, kind="gateway_tool_error"):
        return [{"event_type": "error", "error": {"code": kind, "message": message}}]

    def upstream_error(self, event):
        detail = event.get("error") or event
        error = {key: detail[key] for key in ("code", "message") if key in detail}
        return [{"event_type": "error", "error": error}]
