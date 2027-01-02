# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Cuts: replacing the history up to an anchor with text, and the summaries that make them.

A REPLACEMENT record keyed by a cut anchor holds the text that stands in for
the history up to and including that anchor. Compaction writes model-written
summaries this way; every later request applies the latest cut in its history.
"""

import re

import orjson

from .blocks import block, history_hint, token_estimate
from .records import RecordKind as K
from .tool_protocols import tool_protocol

# Used when neither the upstream nor the policy gives the model's window.
DEFAULT_WINDOW = 1_000_000
BACKOFF_SECONDS = 60
# Inline base64 media costs the model far fewer tokens than its length suggests.
MEDIA = re.compile(r"[A-Za-z0-9+/=]{1024,}")
MEDIA_TOKENS = 1600
OPENING = re.compile(
    r'<openviking-context source="gateway-session-start">.*?</openviking-context>', re.S
)
HEADER = (
    "The OpenViking Gateway replaced the earlier part of this conversation with the "
    "summary below. The user did not write it, and the client does not show it."
)
INSTRUCTION = (
    "Summarize the conversation above. Your summary will replace it, and you will continue the "
    "work from the summary alone, so keep everything needed to carry on:\n"
    "- the user's goals, quoting the user's most recent request above verbatim;\n"
    "- key decisions and the current state of the work;\n"
    "- files, paths, URLs, identifiers and commands that matter;\n"
    "- errors met and how they were corrected;\n"
    "- open items and next steps;\n"
    "- key facts from the latest tool results.\n"
    "If an earlier summary from the OpenViking Gateway appears above, fold its content "
    "into this one. Leave out the gateway's opening notes; the gateway adds them again. Write "
    "plain text, do not call tools, and stay under {tokens} tokens."
)
# The result of each tool call a summary reply makes; the summary is then asked for once more.
TOOLS_UNAVAILABLE = "Tools are unavailable while summarizing. Write the summary as plain text."
# With session_history the cut part stays searchable, but only by exact strings.
LOOKUP_STRINGS = (
    'End the summary with a short section "Strings to look up later": exact strings from the '
    "conversation above that a later search of the saved conversation could use, such as file "
    "paths, error messages, commands, identifiers and the user's exact wording of requirements."
)
# A continuation is cut while the model is still working on the latest request.
# Models summarizing their own tool loop tend to report that work as delivered.
UNFINISHED = (
    "The conversation above stops while you are still working on the user's most recent "
    "request: you have not answered it yet. Say so, and say what remains to be done."
)
IN_PROGRESS = (
    "When this summary was written, you had not yet answered the user's most recent request "
    "that it quotes; you were in the middle of working on it."
)


def estimate(value):
    """Tokens of a JSON value, counting each inline media blob like one image."""
    text, blobs = MEDIA.subn("", orjson.dumps(value).decode())
    return token_estimate(text) + blobs * MEDIA_TOKENS


def model_window(upstream, model, profile_window):
    model = upstream.get("aliases", {}).get(model, model)
    size = upstream.get("context_windows", {}).get(model)
    if size:
        return size, "upstream"
    if profile_window:
        return profile_window, "profile_default"
    return DEFAULT_WINDOW, "fallback"


def window_size(request, policy):
    size, _ = model_window(
        request.upstream, request.original.get("model", ""), policy.context_window
    )
    return size


def active_cut(request):
    """Index of the latest cut in the request's history, or -1."""
    for index in range(len(request.capture_chain) - 1, -1, -1):
        if (K.REPLACEMENT, request.capture_chain[index]) in request.records:
            return index
    return -1


def cut_point(request):
    """A new cut goes before the latest user message, or after a continuation's last message.

    Nothing generated before the cut stays, so thinking signatures and paired
    reasoning items after it always belong to the context they were made in.
    """
    end = request.anchor if request.kind == "user" else len(request.capture_chain)
    return next((i for i in range(end - 1, -1, -1) if request.capture_chain[i]), -1)


def cut_messages(messages, index, text):
    """Replace messages up to ``index`` with one user message; system messages stay first."""
    prefix = [m for m in messages[: index + 1] if m.get("role") in {"system", "developer"}]
    return [*prefix, {"role": "user", "content": text}, *messages[index + 1 :]]


def apply_cut(request):
    """Replace the history up to the latest cut with that cut's text."""
    index = active_cut(request)
    if index < 0:
        return
    anchor = request.capture_chain[index]
    field = tool_protocol(request.protocol).field
    rest = request.body_chain[index + 1 :]
    request.body[field] = cut_messages(
        request.body[field], index, request.records[K.REPLACEMENT, anchor]["text"]
    )
    request.body_chain = [""] * (len(request.body[field]) - len(rest)) + rest
    request.metrics["compaction_applied"] = anchor


def opening_block(records, chain):
    """The history's gateway-session-start block, verbatim, or ""."""
    for anchor in chain:
        decision = records.get((K.INJECTION, anchor))
        if decision is not None:
            match = OPENING.search(decision["text"])
            return match[0] if match else ""
    return ""


def cut_hint(request, user_id, policy, place="summary"):
    """The history hint at a cut; the current session comes first, as it gets the cut part."""
    capture = request.capture.value
    sessions = [capture["ov_session"], *capture.get("previous", [])] if capture else []
    return history_hint(user_id, sessions, request.root["tools"], policy.capture, place)


def summary_instruction(tokens, in_progress, lookup=False):
    instruction = INSTRUCTION.format(tokens=tokens)
    if lookup:
        instruction += "\n" + LOOKUP_STRINGS
    return instruction + "\n" + UNFINISHED if in_progress else instruction


def replacement_text(summary, hint, opening, in_progress=False):
    header = HEADER + " " + IN_PROGRESS if in_progress else HEADER
    text = block(
        "gateway-compaction", "\n\n".join(part for part in (header, summary, hint) if part)
    )
    return text + "\n\n" + opening if opening else text
