# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""The opt-in ``openviking_diagnostics`` object: allowlisted facts of the request record,
and what its gateway tool calls said, which the record never holds."""

import orjson

from .protocols import SSEDecoder, reframe, string_type

KEY = "openviking_diagnostics"
# The events that end a Messages or Responses stream; a Chat stream ends with ``[DONE]``.
TERMINAL = {"message_stop", "response.completed", "response.incomplete", "response.failed"}
CALL_FIELDS = (
    "kind",
    "upstream_id",
    "model",
    "status",
    "duration_ms",
    "usage",
    "stop_reason",
    "provider_status",
    "incomplete_reason",
    "error",
    "response_id",
)
TOOL_FIELDS = ("round", "name", "outcome", "reason", "duration_ms", "result_bytes")
FAILOVER_FIELDS = ("kind", "upstream_id", "status", "reason")
# UTF-8 bytes of a tool result the object repeats.
RESULT_BYTES = 4096


def recorded(**values):
    """``values`` without the ones the record lacks; a missing number never becomes 0."""
    return {key: value for key, value in values.items() if value not in (None, {})}


def entries(metrics, name, fields):
    return [recorded(**{f: entry.get(f) for f in fields}) for entry in metrics.get(name, ())]


def tool_texts(arguments, result=None):
    """A gateway call's fields the record lacks; without a ``result`` the request ended first."""
    try:
        parsed = orjson.loads(arguments)
    except orjson.JSONDecodeError:
        parsed = None
    found = {"arguments": parsed if isinstance(parsed, dict) else arguments}
    if result is not None:
        data = result.encode()
        found["result"] = data[:RESULT_BYTES].decode(errors="ignore")
        if len(data) > RESULT_BYTES:
            found["result_truncated"] = True
    return found


def payload(metrics, tool_content):
    """A new object for the client; never store it back into ``metrics``, which is logged.

    ``tool_content`` holds the ``tool_texts`` arguments of each entry in ``metrics["tools"]``.
    """
    get = metrics.get
    context = {}
    # Neither is set when the request failed before preparation.
    if reason := get("context_skip_reason"):
        context = {"applied": False, "reason": reason}
    elif get("session"):
        context = recorded(
            applied=True,
            recall_count=get("recall_count"),
            recall_reason=get("recall_reason"),
            compaction_tokens=get("compaction_tokens"),
            compaction_failed=get("compaction_failed"),
        )
    return {
        "request_id": metrics["request_id"],
        **recorded(context=context),
        "timings_ms": recorded(
            auth=get("auth_ms"),
            read=get("read_ms"),
            route=get("route_ms"),
            prepare=recorded(
                total=get("prepare_ms"),
                # The kernel starts it at 0, which stays when no recall ran.
                recall=get("recall_ms") or None,
                compaction=get("compaction_ms"),
            ),
            # Sealing also runs on tool continuations, so it is not part of ``prepare``.
            seal=get("seal_ms"),
            upstream_ttfb=get("upstream_ttfb_ms"),
        ),
        "upstream_calls": entries(metrics, "upstream_calls", CALL_FIELDS),
        "tools": [
            {**entry, **tool_texts(**content)}
            for entry, content in zip(
                entries(metrics, "tools", TOOL_FIELDS), tool_content, strict=True
            )
        ],
        **({"failover": entries(metrics, "failover", FAILOVER_FIELDS)} if get("failover") else {}),
        "degradations": list(get("degradations", ())),
    }


class StreamAnnotator:
    """Adds the object ``build`` returns to the frame that ends a streamed reply.

    Every other frame stays as it is. The last chunk of a Chat reply is known only at
    ``[DONE]`` or the end of the stream, so frames are held from the first
    ``finish_reason`` on: the latest chunk, then whatever follows it.
    """

    def __init__(self, build):
        self.build = build
        self.decoder, self.held = SSEDecoder(), []

    def annotated(self, frame):
        event, found = SSEDecoder.data(frame), {KEY: self.build()}
        if string_type(event).startswith("response."):
            found = {"response": {**event["response"], **found}}
        return reframe(frame, {**event, **found})

    def feed(self, chunk):
        """The bytes the client gets now; an event cut by the chunk's end waits for its rest."""
        out = []
        for frame in self.decoder.feed(chunk):
            event = SSEDecoder.data(frame)
            if string_type(event) in TERMINAL:
                out.append(self.annotated(frame))
            elif event is None and b"[DONE]" in frame:
                out += [self.finish(), frame]
            elif (
                event is not None
                and not event.get("error")
                and (self.held or any(c.get("finish_reason") for c in event.get("choices") or []))
            ):
                out += self.held
                self.held = [frame]
            else:
                (self.held if self.held else out).append(frame)
        return b"".join(out)

    def finish(self):
        """The held frames, the object on the reply's last chunk."""
        if self.held:
            self.held[0] = self.annotated(self.held[0])
        frames, self.held = self.held, []
        return b"".join(frames)

    def end(self):
        """What is left when the upstream ends, with or without ``[DONE]``."""
        return self.finish() + self.release()

    def fail(self, data):
        """``data``, the gateway's error event and its terminator, with the object on the event."""
        event, *rest = SSEDecoder().feed(data)
        return b"".join([self.release(), self.annotated(event), *rest])

    def release(self):
        """Everything held, unchanged: this stream gets no object after all."""
        data = b"".join(self.held) + self.decoder.buffer
        self.held, self.decoder.buffer = [], b""
        return data
