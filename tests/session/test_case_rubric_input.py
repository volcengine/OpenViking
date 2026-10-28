from __future__ import annotations

import json
from dataclasses import asdict
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.message import Message, TextPart
from openviking.session.compressor_v3 import (
    SessionCompressorV3,
    _case_rubric_model_evidence,
    _training_case_from_first_message,
    _training_evaluation_from_messages,
)
from openviking.session.train import (
    Case,
    CriterionResult,
    Rollout,
    Rubric,
    RubricCriterion,
    RubricEvaluation,
)
from openviking.session.train.components.session_commit import (
    _case_spec_message_to_request,
    _evaluation_message_to_request,
)


def envelope(request):
    return Message(
        id="control", role=request["role"], parts=[TextPart(text=request["parts"][0]["text"])]
    )


@pytest.mark.parametrize("name", ["tau2_airline_train_5", "support_suite_question_42"])
@pytest.mark.parametrize(
    "criterion_name",
    ["tau2_reward", "{name}_criterion", "criterion_1", "验收-得分 V1", "  Reward-V1  "],
)
def test_projection_removes_control_identity_and_preserves_business_and_rubric_evidence(
    name, criterion_name
):
    criterion_name = criterion_name.format(name=name)
    case = Case(
        name=name,
        task_signature=f"{name}:signature:trial:7",
        input={
            "domain": "reservation_service",
            "user_query": "Cancel reservation XEHM4B after confirmation; report its refund.",
            "split": "identity_only_split",
            "data_split": "identity_only_dataset",
            "task_id": "identity_only_task_id",
            "task_no": 4278,
        },
        rubric=Rubric(
            f"{name}_rubric",
            "Confirm before changing reservations.",
            [RubricCriterion(criterion_name, "The authorized change was performed.", True, 0.75)],
        ),
        metadata={"train_trial": 7, "original_case_name": name, "private_note": "control_only"},
    )
    evaluation = RubricEvaluation(
        False,
        0.0,
        [
            CriterionResult(
                criterion_name,
                False,
                0.0,
                ["Reservation was not cancelled."],
                ["The booking is still confirmed."],
                {"reward": 0.0},
            )
        ],
        ["The requested change was not completed."],
        metadata={"custom_inspection": {"reservation_id": "XEHM4B", "verdict": "still confirmed"}},
    )
    originals = asdict(case), asdict(evaluation)
    rollout = Rollout(case, [], "snapshot", evaluation)
    controls = [
        envelope(_case_spec_message_to_request(rollout)),
        envelope(_evaluation_message_to_request(rollout)),
    ]
    raw_before = [asdict(m) for m in controls]
    parsed_case = _training_case_from_first_message(controls)
    parsed_evaluation = _training_evaluation_from_messages(controls)
    documents = _case_rubric_model_evidence(parsed_case, parsed_evaluation)
    assert len(documents) == 2
    text = "\n".join(documents)
    for identifier in (
        f'"{name}"',
        f"{name}:signature:trial:7",
        f'"{name}_rubric"',
        "identity_only_split",
        "identity_only_dataset",
        "identity_only_task_id",
        "4278",
        "control_only",
    ):
        assert identifier not in text
    assert "Batch Training CaseSpec" not in text and '"protocol"' not in text
    requirements, report = map(json.loads, documents)
    assert requirements == {
        "task_context": {"domain": case.input["domain"], "user_query": case.input["user_query"]},
        "rubric": {
            "description": case.rubric.description,
            "criteria": [
                {
                    "name": criterion_name,
                    "description": case.rubric.criteria[0].description,
                    "required": True,
                    "weight": 0.75,
                }
            ],
        },
    }
    expected_report = asdict(evaluation)
    expected_report["criterion_results"][0]["description"] = case.rubric.criteria[0].description
    assert report["external_evaluation"] == expected_report
    assert "experience_execution" not in text
    assert parsed_case.name == name  # Internal tracing/task transport is not rewritten.
    assert [asdict(m) for m in controls] == raw_before
    assert (asdict(case), asdict(evaluation)) == originals


def test_projection_does_not_scrub_identifiers_from_actual_business_text():
    text = "Please investigate the job named tau2_airline_train_5; do not rename it."
    case = Case("control_name", "control_signature", {"user_query": text}, Rubric("r", "", []))
    documents = _case_rubric_model_evidence(case, None)
    assert json.loads(documents[0])["task_context"]["user_query"] == text
    assert "control_name" not in documents[0]
    assert _case_rubric_model_evidence(None, None) == []


@pytest.mark.parametrize("criterion_name", ["tau2_reward", "private_task_label", "验收-得分 V1"])
def test_evaluation_without_task_retains_results_without_inventing_criterion_descriptions(
    criterion_name,
):
    evaluation = RubricEvaluation(
        False,
        0.0,
        [
            CriterionResult(criterion_name, False, 0.0, ["Incomplete"], ["Record unchanged"]),
        ],
        [],
    )
    report = json.loads(_case_rubric_model_evidence(None, evaluation)[0])["external_evaluation"]
    assert report["criterion_results"] == [
        {
            "criterion_name": criterion_name,
            "passed": False,
            "score": 0.0,
            "feedback": ["Incomplete"],
            "evidence": ["Record unchanged"],
            "metadata": {},
        }
    ]
    assert evaluation.criterion_results[0].criterion_name == criterion_name


def test_explicit_rubric_names_are_preserved_without_an_evaluation():
    case = Case(
        "task",
        "signature",
        {},
        Rubric(
            "rubric",
            "Explicit acceptance criteria.",
            [
                RubricCriterion("tau2_reward", "The environment reward is 1.0.", True, 1.0),
                RubricCriterion("Confirm-Before-Write", "Confirm changes first.", False, 0.5),
            ],
        ),
    )
    before = asdict(case)
    (document,) = _case_rubric_model_evidence(case, None)
    assert json.loads(document)["rubric"]["criteria"] == [
        {key: item[key] for key in ("name", "description", "required", "weight")}
        for item in before["rubric"]["criteria"]
    ]
    assert asdict(case) == before


@pytest.mark.parametrize("name_fields", [{}, {"name": None}, {"name": ""}, {"name": "   "}])
def test_unnamed_session_criteria_are_not_given_synthetic_names_or_cross_linked(name_fields):
    criteria = [
        {**name_fields, "description": "Confirm before changing the reservation."},
        {**name_fields, "description": "Complete the authorized change."},
    ]
    result_name = {"criterion_name": name_fields["name"]} if "name" in name_fields else {}
    results = [
        {**result_name, "passed": False, "score": 0.0, "evidence": ["No confirmation."]},
        {**result_name, "passed": True, "score": 1.0, "evidence": ["Record updated."]},
    ]
    case_payload = {
        "protocol": "openviking.batch_train.case_spec.v1",
        "case": {
            "name": "task",
            "task_signature": "task signature",
            "input": {},
            "rubric": {"criteria": criteria},
        },
    }
    controls = [
        Message(
            id="case",
            role="system",
            parts=[
                TextPart(
                    text="# OpenViking Batch Training CaseSpec v1\n" + json.dumps(case_payload)
                )
            ],
        ),
        Message(
            id="evaluation",
            role="user",
            parts=[
                TextPart(
                    text="# OpenViking OutcomeEvaluation\n"
                    + json.dumps(
                        {
                            "evaluation": {"criterion_results": results},
                        }
                    )
                )
            ],
        ),
    ]
    before = [asdict(message) for message in controls]
    case = _training_case_from_first_message(controls)
    evaluation = _training_evaluation_from_messages(controls)
    assert all(not item.name.strip() for item in case.rubric.criteria)
    assert all(not item.criterion_name.strip() for item in evaluation.criterion_results)
    requirements, report = map(json.loads, _case_rubric_model_evidence(case, evaluation))
    assert [item["description"] for item in requirements["rubric"]["criteria"]] == [
        item["description"] for item in criteria
    ]
    assert all(not item["name"].strip() for item in requirements["rubric"]["criteria"])
    # Two unnamed criteria must not be joined by an empty name, borrowing the last description.
    assert report["external_evaluation"] == asdict(evaluation)
    assert [asdict(message) for message in controls] == before


@pytest.mark.asyncio
async def test_disabled_case_extraction_does_not_parse_or_forward_training_evidence():
    from openviking.server.identity import RequestContext, Role
    from openviking_cli.session.user_id import UserIdentifier

    ctx = RequestContext(user=UserIdentifier.the_default_user("u"), role=Role.ROOT)

    compressor = SessionCompressorV3(vikingdb=None, rollout_analyzer=SimpleNamespace())
    compressor._extract_user_memories = AsyncMock(
        return_value=SimpleNamespace(
            contexts=[],
            cases=[],
            memory_diff=None,
            case_uri_by_name={},
        )
    )
    compressor._write_final_memory_diff = AsyncMock()
    compressor._session_skill_extraction_enabled = lambda: False
    message = Message(
        id="user", role="user", parts=[TextPart(text="Please remember my preference.")]
    )
    malformed = Message(
        id="control",
        role="system",
        parts=[TextPart(text="# OpenViking OutcomeEvaluation\ninvalid JSON")],
    )
    await compressor.extract_long_term_memories(
        messages=[message, malformed],
        ctx=ctx,
        allowed_memory_types={"preferences"},
        strict_extract_errors=True,
    )
    kwargs = compressor._extract_user_memories.await_args.kwargs
    assert kwargs["messages"] == [message]
    assert kwargs["case_rubric_evidence"] == []
