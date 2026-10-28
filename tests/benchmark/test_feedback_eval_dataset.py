# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Validate real-session fixtures and score-only annotations without model calls."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest

from openviking.message import Message
from openviking.session.memory.experience.trajectory_context import trajectory_source_steps

DATASET = Path(__file__).resolve().parents[2] / "benchmark" / "feedback_eval"
CASES = [json.loads(line) for line in (DATASET / "cases.jsonl").read_text().splitlines() if line]
LABELS = {"positive", "negative", "unscored"}


def test_session_ids_are_unique_and_seed_labels_cover_all_classes():
    assert CASES
    assert len({case["session_id"] for case in CASES}) == len(CASES)
    assert {label["label"] for case in CASES for label in case["labels"]} == LABELS


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["session_id"])
def test_real_session_messages_and_label_bindings(case):
    path = (DATASET / case["input_file"]).resolve()
    assert path.is_relative_to(DATASET / "sessions")
    data = json.loads(path.read_text())
    assert set(data) == {"session_id", "messages", "cases"}
    assert data["session_id"] == case["session_id"]
    assert data["messages"]
    assert case["source"]["archive_uri"].split("/sessions/")[1].split("/")[0] == data["session_id"]
    assert case["source"]["trace_id"]
    assert case["source"]["messages_file"].startswith("result/")
    canonical = json.dumps(
        data["messages"], ensure_ascii=False, sort_keys=True, separators=(",", ":")
    )
    assert hashlib.sha256(canonical.encode()).hexdigest() == case["source"]["messages_sha256"]
    messages = [Message.from_dict(message) for message in data["messages"]]
    assert trajectory_source_steps(messages)

    targets = {}
    for target in data["cases"]:
        name = target["case"]["name"]
        for action in target["injected_actions"]:
            key = (name, action["id"])
            assert key not in targets
            assert action["instruction"].strip()
            targets[key] = action["slot_name"]
    assert case["labels"]
    annotated = set()
    for label in case["labels"]:
        assert set(label) == {"case_name", "action_id", "slot_name", "label"}
        key = (label["case_name"], label["action_id"])
        assert key not in annotated
        annotated.add(key)
        assert targets[key] == label["slot_name"]
        assert label["label"] in LABELS
