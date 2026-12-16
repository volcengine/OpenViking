# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Pure planning for turn-aware session retention."""

from __future__ import annotations

import copy
import json
from dataclasses import dataclass, field
from typing import Dict, Iterable, List, Optional

from openviking.message import Message
from openviking.message.part import ContextPart, TextPart, ToolPart
from openviking.utils.token_estimation import (
    estimate_text_token_units,
    estimate_text_tokens,
    truncate_text_to_token_budget,
)

RETENTION_MODE_TURN_BUDGET = "turn_budget"
_CHECKPOINT_TOKEN_RESERVE = 1024


def is_tool_transport(message: Message) -> bool:
    """Return whether a user-role message only transports tool results."""
    if message.message_kind in ("tool_transport", "user_query"):
        return message.message_kind == "tool_transport"
    return (
        bool(message.parts)
        and message.role == "user"
        and all(isinstance(part, ToolPart) for part in message.parts)
    )


def is_user_query(message: Message) -> bool:
    """Return whether a message starts a real logical user turn."""
    if message.message_kind in ("user_query", "tool_transport"):
        return message.message_kind == "user_query"
    return message.role == "user" and not is_tool_transport(message)


@dataclass
class AssistantStep:
    """One assistant response plus any following tool-transport messages."""

    messages: List[Message] = field(default_factory=list)

    @property
    def estimated_tokens(self) -> int:
        return sum(int(m.estimated_tokens or 0) for m in self.messages)


@dataclass
class UserTurn:
    """A real user query and everything before the next real user query."""

    anchor: Optional[Message] = None
    steps: List[AssistantStep] = field(default_factory=list)

    @property
    def messages(self) -> List[Message]:
        return [
            *([self.anchor] if self.anchor is not None else []),
            *(m for step in self.steps for m in step.messages),
        ]

    @property
    def estimated_tokens(self) -> int:
        return sum(int(m.estimated_tokens or 0) for m in self.messages)


@dataclass
class RetentionPlan:
    """The complete, deterministic output of a retention decision."""

    archive_messages: List[Message]
    retained_messages: List[Message]
    turn_anchor: Optional[Message] = None
    checkpoint_source_message_ids: List[str] = field(default_factory=list)
    raw_tail_start_message_id: Optional[str] = None
    estimated_active_tokens: int = 0
    budget_exceeded: bool = False
    partial_turn: bool = False

    @property
    def has_archive_work(self) -> bool:
        return bool(self.archive_messages)


@dataclass
class ActiveMessageBudgetPlan:
    """A non-destructive, budgeted view of active messages."""

    messages: List[Message]
    estimated_tokens: int
    dropped_message_ids: List[str] = field(default_factory=list)
    truncated_message_ids: List[str] = field(default_factory=list)


def build_turns(messages: Iterable[Message]) -> List[UserTurn]:
    """Group messages into logical turns while preserving their original order."""
    turns: List[UserTurn] = []
    current: Optional[UserTurn] = None
    for message in messages:
        if is_user_query(message):
            current = UserTurn(anchor=message)
            turns.append(current)
            continue
        if current is None:
            current = UserTurn()
            turns.append(current)
        if is_tool_transport(message) and current.steps:
            current.steps[-1].messages.append(message)
        else:
            current.steps.append(AssistantStep(messages=[message]))
    return turns


def _flatten_turns(turns: Iterable[UserTurn]) -> List[Message]:
    return [m for turn in turns for m in turn.messages]


def _truncate_message_group(
    messages: List[Message],
    token_budget: int,
    *,
    group_tokens: int,
) -> tuple[List[Message], List[str], int]:
    """Return a virtual atomic group fitting ``token_budget``, truncated IDs, and token count."""
    if token_budget <= 0 or not messages:
        return [], [], 0
    if group_tokens <= token_budget:
        return list(messages), [], group_tokens

    cloned = copy.deepcopy(messages)
    slots: List[tuple[int, Message, object, str, str]] = []
    truncated_ids: set[str] = set()

    # Prefer the most recent material when an atomic Step itself is oversized.
    for msg_idx in range(len(cloned) - 1, -1, -1):
        message = cloned[msg_idx]
        for part in reversed(message.parts):
            attr = (
                "text"
                if isinstance(part, TextPart)
                else "abstract"
                if isinstance(part, ContextPart)
                else "tool_output"
                if isinstance(part, ToolPart)
                else None
            )
            if attr is not None:
                slots.append((msg_idx, message, part, attr, getattr(part, attr) or ""))
                setattr(part, attr, "")

    msg_units = [m.estimated_token_units for m in cloned]
    msg_tokens = [(u + 3) // 4 for u in msg_units]
    total_tokens = sum(msg_tokens)

    def _add_units(msg_idx: int, delta: int) -> int:
        msg_units[msg_idx] += delta
        new_tokens = (msg_units[msg_idx] + 3) // 4
        diff = new_tokens - msg_tokens[msg_idx]
        msg_tokens[msg_idx] = new_tokens
        return diff

    if total_tokens > token_budget:
        for msg_idx, message in enumerate(cloned):
            for part in message.parts:
                if not isinstance(part, ToolPart) or not part.tool_input:
                    continue
                total_tokens += _add_units(
                    msg_idx,
                    -estimate_text_token_units(json.dumps(part.tool_input, ensure_ascii=False)),
                )
                part.tool_input = None
                truncated_ids.add(message.id)
                if total_tokens <= token_budget:
                    break
            if total_tokens <= token_budget:
                break

    if total_tokens > token_budget:
        return [], [], 0

    for msg_idx, message, part, attr, original in slots:
        if not original:
            continue
        remaining = token_budget - total_tokens
        fitted = (
            truncate_text_to_token_budget(original, remaining, head_ratio=0.5)
            if remaining > 0
            else ""
        )
        setattr(part, attr, fitted)
        if fitted:
            total_tokens += _add_units(msg_idx, estimate_text_token_units(fitted))
        if fitted != original:
            truncated_ids.add(message.id)
            if isinstance(part, ToolPart):
                part.tool_output_truncated = True
                if part.tool_output_original_chars is None:
                    part.tool_output_original_chars = len(original)
                part.tool_output_preview_chars = len(fitted)

    return (
        (cloned, sorted(truncated_ids), total_tokens)
        if total_tokens <= token_budget
        else ([], [], 0)
    )


def fit_active_messages_to_budget(
    messages: List[Message],
    *,
    token_budget: int,
) -> ActiveMessageBudgetPlan:
    """Build a strict, non-destructive active-message view under a token budget."""
    token_budget = max(0, int(token_budget or 0))
    if not messages or token_budget == 0:
        return ActiveMessageBudgetPlan(
            messages=[],
            estimated_tokens=0,
            dropped_message_ids=[m.id for m in messages],
        )

    tokens_by_msg = {id(m): int(m.estimated_tokens or 0) for m in messages}
    total_tokens = sum(tokens_by_msg[id(m)] for m in messages)
    if total_tokens <= token_budget:
        return ActiveMessageBudgetPlan(messages=list(messages), estimated_tokens=total_tokens)

    turns = build_turns(messages)
    message_indexes = {id(m): index for index, m in enumerate(messages)}
    selected: Dict[int, Message] = {}
    truncated_ids: set[str] = set()
    used_tokens = 0

    def _select(
        group: List[Message],
        *,
        allow_truncate: bool,
        max_budget: Optional[int] = None,
    ) -> bool:
        nonlocal used_tokens
        if not group:
            return True
        remaining = max(0, token_budget - used_tokens)
        if max_budget is not None:
            remaining = min(remaining, max(0, int(max_budget)))
        group_tokens = sum(tokens_by_msg[id(m)] for m in group)
        chosen, group_truncated, chosen_tokens = list(group), [], group_tokens
        if group_tokens > remaining:
            if not allow_truncate or remaining <= 0:
                return False
            chosen, group_truncated, chosen_tokens = _truncate_message_group(
                group, remaining, group_tokens=group_tokens
            )
            if not chosen:
                return False
        for original, returned in zip(group, chosen, strict=True):
            selected[message_indexes[id(original)]] = returned
        used_tokens += chosen_tokens
        truncated_ids.update(group_truncated)
        return True

    def _min_budget(group: List[Message], group_tokens: int) -> Optional[int]:
        if not group or group_tokens == 0:
            return 0
        fixed = sum(
            estimate_text_tokens(
                "".join(p.tool_id + p.tool_name for p in m.parts if isinstance(p, ToolPart))
            )
            for m in group
        )
        needed = max(1, fixed)
        return needed if needed <= min(group_tokens, token_budget) else None

    latest = turns[-1]
    anchor_group = [latest.anchor] if latest.anchor is not None else []
    final_group = latest.steps[-1].messages if latest.steps else []

    final_reserve = 0
    if anchor_group and final_group:
        anchor_min = _min_budget(anchor_group, sum(tokens_by_msg[id(m)] for m in anchor_group))
        final_tokens = sum(tokens_by_msg[id(m)] for m in final_group)
        final_min = _min_budget(final_group, final_tokens)
        if (
            anchor_min is not None
            and final_min is not None
            and anchor_min + final_min <= token_budget
        ):
            final_reserve = min(
                final_tokens,
                max(final_min, token_budget // 2),
                token_budget - anchor_min,
            )

    if anchor_group:
        _select(anchor_group, allow_truncate=True, max_budget=token_budget - final_reserve)
    if final_group:
        _select(final_group, allow_truncate=True)

    checkpoint_steps = [
        step
        for step in latest.steps[:-1]
        if any(m.message_kind == "checkpoint" for m in step.messages)
    ]
    for step in checkpoint_steps:
        if not _select(step.messages, allow_truncate=True):
            break

    checkpoint_ids = {id(step) for step in checkpoint_steps}
    for step in reversed(latest.steps[:-1]):
        if id(step) not in checkpoint_ids and not _select(step.messages, allow_truncate=False):
            break

    for turn in reversed(turns[:-1]):
        if not _select(turn.messages, allow_truncate=False):
            break

    return ActiveMessageBudgetPlan(
        messages=[selected[index] for index in sorted(selected)],
        estimated_tokens=used_tokens,
        dropped_message_ids=[m.id for index, m in enumerate(messages) if index not in selected],
        truncated_message_ids=sorted(truncated_ids),
    )


def _partial_latest_turn_plan(
    older_turns: List[UserTurn],
    latest_turn: UserTurn,
    *,
    token_budget: int,
    min_raw_tail_steps: int,
) -> RetentionPlan:
    """Keep the latest user anchor and an atomic suffix of assistant steps."""
    anchor, steps = latest_turn.anchor, latest_turn.steps
    min_tail = max(1, int(min_raw_tail_steps or 0)) if steps else 0
    first_retained_step = max(0, len(steps) - min_tail) if min_tail else len(steps)
    anchor_tokens = int(anchor.estimated_tokens or 0) if anchor is not None else 0
    retained_tokens = anchor_tokens + sum(
        step.estimated_tokens for step in steps[first_retained_step:]
    )
    raw_budget = max(0, token_budget - min(_CHECKPOINT_TOKEN_RESERVE, max(0, token_budget // 4)))

    for index in range(first_retained_step - 1, -1, -1):
        step_tokens = steps[index].estimated_tokens
        if retained_tokens + step_tokens > raw_budget:
            break
        retained_tokens += step_tokens
        first_retained_step = index

    retained_steps = steps[first_retained_step:]
    archived_source = [m for step in steps[:first_retained_step] for m in step.messages]
    retained_source = [m for step in retained_steps for m in step.messages]
    anchor_list = [anchor] if anchor is not None else []
    retained_messages = [*anchor_list, *retained_source]

    archive_messages = _flatten_turns(older_turns)
    active_tokens = retained_tokens
    if retained_tokens > token_budget and retained_steps:
        archived_source = [*archived_source, *retained_source]
        fitted, _, fitted_tokens = _truncate_message_group(
            retained_source,
            max(1, token_budget - anchor_tokens),
            group_tokens=retained_tokens - anchor_tokens,
        )
        if fitted:
            retained_messages = [*anchor_list, *fitted]
            active_tokens = anchor_tokens + fitted_tokens

    if archived_source:
        archive_messages.extend(anchor_list)
        archive_messages.extend(archived_source)

    return RetentionPlan(
        archive_messages=archive_messages,
        retained_messages=retained_messages,
        turn_anchor=anchor,
        checkpoint_source_message_ids=[m.id for m in archived_source],
        raw_tail_start_message_id=(
            retained_steps[0].messages[0].id
            if retained_steps and retained_steps[0].messages
            else None
        ),
        estimated_active_tokens=active_tokens,
        budget_exceeded=active_tokens > token_budget,
        partial_turn=bool(archived_source),
    )


def plan_retention(
    messages: List[Message],
    *,
    keep_recent_turn_count: int,
    token_budget: int,
    min_raw_tail_steps: int = 1,
) -> RetentionPlan:
    """Plan Turn-aware retention under both a turn count and token budget."""
    keep_recent_turn_count = max(0, int(keep_recent_turn_count or 0))
    token_budget = max(0, int(token_budget or 0))
    turns = build_turns(messages)

    if not turns or keep_recent_turn_count == 0:
        return RetentionPlan(archive_messages=list(messages), retained_messages=[])

    selected_start = max(0, len(turns) - keep_recent_turn_count)
    turn_tokens = [turn.estimated_tokens for turn in turns[selected_start:]]
    retained_total = sum(turn_tokens)

    drop_offset = 0
    while len(turn_tokens) - drop_offset > 1 and retained_total > token_budget:
        retained_total -= turn_tokens[drop_offset]
        drop_offset += 1
    selected_start += drop_offset
    older_turns, retained_turns = turns[:selected_start], turns[selected_start:]

    latest_turn = retained_turns[-1]
    if turn_tokens[-1] > token_budget:
        if latest_turn.anchor is None:
            return RetentionPlan(
                archive_messages=_flatten_turns([*older_turns, latest_turn]),
                retained_messages=[],
            )
        return _partial_latest_turn_plan(
            older_turns,
            latest_turn,
            token_budget=token_budget,
            min_raw_tail_steps=min_raw_tail_steps,
        )

    return RetentionPlan(
        archive_messages=_flatten_turns(older_turns),
        retained_messages=_flatten_turns(retained_turns),
        estimated_active_tokens=retained_total,
    )


__all__ = [
    "AssistantStep",
    "ActiveMessageBudgetPlan",
    "RETENTION_MODE_TURN_BUDGET",
    "RetentionPlan",
    "UserTurn",
    "build_turns",
    "fit_active_messages_to_budget",
    "is_tool_transport",
    "is_user_query",
    "plan_retention",
]
