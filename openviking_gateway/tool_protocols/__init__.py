# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Native protocol adapters: what the gateway knows about each wire protocol."""

from bisect import bisect_left
from collections.abc import Sequence
from dataclasses import dataclass, field

from ..records import RecordKind as K
from .anthropic import AnthropicProtocol
from .chat import ChatProtocol
from .common import ToolProtocol
from .interactions import InteractionsProtocol
from .responses import ResponsesProtocol

PROTOCOLS = {
    "chat": ChatProtocol,
    "responses": ResponsesProtocol,
    "anthropic": AnthropicProtocol,
    "interactions": InteractionsProtocol,
}


def tool_protocol(protocol: str) -> type[ToolProtocol]:
    return PROTOCOLS[protocol]


def stream_failure(protocol: str, body: dict, reason: str, response_id: str = "") -> bytes:
    """The error event that ends a relayed stream the provider broke off."""
    adapter = tool_protocol(protocol)(body or {})
    adapter.begin()
    if response_id:
        # The client knows the reply by the provider's ID, not by one the gateway makes up.
        adapter.identifier = response_id
    message = f"{reason}: the model provider stopped before the reply finished"
    return b"".join(adapter.encode(event) for event in adapter.error(message, kind=reason))


@dataclass
class ResponseCapture:
    """The reply relayed to the client, as bookkeeping reads it.

    ``nonstream`` and ``event`` feed the protocol adapter's assembler, the one the
    hidden tool loop uses, so every path reads replies and their completion alike.
    """

    protocol: str
    message: dict | None = None
    usage: dict | None = None
    response_id: str = ""
    # The reply ended the user's turn.
    complete: bool = False
    # The reply ended in calls to the client's tools; the turn goes on in the next request.
    handoff: bool = False
    output_items: list | None = None
    context_usage: dict | None = None
    assembler: ToolProtocol | None = field(default=None, repr=False, compare=False)

    @property
    def finished(self):
        """The whole reply arrived, whether it ended the turn or handed it to client tools."""
        return self.complete or self.handoff

    @property
    def output(self) -> list[dict]:
        """The reply as native history items, as the client's next request resends it.

        The recall notice a reply starts with is the gateway's: the next request strips
        it before anything is matched, so every reader of the reply goes without it too.
        """
        output = self.output_items or ([self.message] if self.message else [])
        return tool_protocol(self.protocol).strip_lead(output)

    def nonstream(self, body):
        adapter = tool_protocol(self.protocol)({})
        adapter.begin()
        self.assembler = adapter
        adapter.load(body)
        vars(self).update(adapter.reply())

    def event(self, body):
        self.events([body])

    def events(self, bodies):
        """Events that arrived together; the reply is read once, after the last of them."""
        if self.assembler is None:
            self.assembler = tool_protocol(self.protocol)({})
            self.assembler.begin()
        try:
            for body in bodies:
                self.assembler.accumulate(body)
        finally:
            vars(self).update(self.assembler.reply())


def hidden_chain(messages: list[dict], protocol: str, after: Sequence[str] = ()) -> list[str]:
    """Anchors of ``messages``; ``after``, the chain of the history before them, continues it."""
    return tool_protocol(protocol).history_chain(messages, after)


def reply_chain(request, output: list[dict]) -> list[str]:
    """``hidden_chain`` of the request's history followed by ``output``.

    The request's ``capture_chain`` is that history's chain already, so only ``output``
    is hashed: a reply costs its own size, not the whole history's. ``after`` anchors
    the history before the request's.
    """
    before = [request.after, *request.capture_chain]
    return [*request.capture_chain, *hidden_chain(output, request.protocol, before)]


def replay_hidden(
    messages: list[dict], chain: list[str], records: dict, protocol: str
) -> list[dict]:
    """Expand each matching visible span into its immutable native transcript."""
    result, offsets = [], []
    places = tool_protocol(protocol).places(messages)
    for index, (message, anchor) in enumerate(zip(messages, chain, strict=True)):
        offsets.append(len(result))
        result.append(message)
        record = records.get((K.HIDDEN, anchor))
        if record:
            count = record["visible_count"]
            if 0 < count <= places[index] + 1:
                start = bisect_left(places, places[index] + 1 - count)
                result[offsets[start] :] = record["messages"]
    return tool_protocol(protocol).join_replayed_history(result)
