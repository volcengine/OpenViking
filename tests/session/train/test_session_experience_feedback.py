# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import yaml
from test_case_experience_pipeline import observe, trajectory_program
from test_case_experience_pipeline import setup_observation as setup_observation
from test_gradient_estimator_component import ROOT, analysis

from openviking.session.memory.dataclass import MemoryFile, ResolvedOperation, ResolvedOperations
from openviking.session.memory.experience.experience_context import AgentExperienceContextProvider
from openviking.session.memory.experience.feedback import record_experience_feedback_stats
from openviking.session.memory.memory_type_registry import get_default_registry
from openviking.session.memory.memory_updater import MemoryUpdater
from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils
from openviking.session.train import ExperienceGradientContext, ExperienceGradientEstimator
from openviking_cli.utils.config import get_openviking_config
from openviking_cli.utils.config.memory_config import ActionFeedbackConfig

URI = f"{ROOT}/payment_review.md"
SOURCE = 'dag = workflow("review")\nready = check("Payment needed")\nhint = tell("Review payment scope")\nready.if_true(hint)'


def prepare(fs, *, second=False):
    content = SOURCE + ('\nother = tell("Repeat an already completed check")' if second else "")
    fs.files[URI] = MemoryFileUtils.write(
        MemoryFile(
            uri=URI,
            memory_type="experiences",
            content=content,
            extra_fields={"experience_name": "payment_review", "version": 1},
        )
    )
    run = analysis(name="payment_review", passed=False)
    actions = [
        {"slot_name": "hint", "instruction": "Review payment scope", "provider_type": "TellAgent"}
    ]
    if second:
        actions.append(
            {
                "slot_name": "other",
                "instruction": "Repeat an already completed check",
                "provider_type": "TellAgent",
            }
        )
    run.metadata["experience_execution"] = {
        URI: {"experience_name": "payment_review", "delivered_advice": actions},
        f"{ROOT}/not_delivered.md": {
            "actions": [{"slot_name": "planned", "description": "Not delivered"}],
            "executed_nodes": ["planned"],
            "slot_values": {"planned": True},
        },
    }
    return run


def program(slot="hint", *, second=False):
    scores = [
        {
            "slot_name": slot,
            "score": 1,
            "evidence": "The agent corrected the payment scope after this reminder.",
        }
    ]
    if second:
        scores.append(
            {
                "slot_name": "other",
                "score": -1,
                "evidence": "The proposed check was already completed before injection.",
            }
        )
    scores = [{"experience_uri": URI, "actions": scores}]
    return trajectory_program(case_name="payment_review").replace(
        "steps=", f"action_scores={yaml.safe_dump(scores)!r}, steps=", 1
    )


def feedback(fs):
    return MemoryFileUtils.read(fs.files[URI], uri=URI).extra_fields["action_feedback"]


@pytest.mark.asyncio
@pytest.mark.parametrize("updated_instruction", [False, True])
@pytest.mark.parametrize("min_samples", [1, 10])
async def test_actions_are_scored_in_one_extraction_and_exposed_with_existing_experience(
    setup_observation,
    updated_instruction,
    min_samples,
    monkeypatch,
):
    fs, ctx, model, analyzer, context, policies = setup_observation
    run = prepare(fs, second=True)
    model.get_completion_async.return_value = program(second=True)
    await observe(analyzer, run, policies, context)
    trajectory = run.trajectories[0]
    assert [x["score"] for x in trajectory.metadata["action_scores"][0]["actions"]] == [1, -1]
    assert "action_score_sources" not in trajectory.metadata
    assert trajectory.metadata["action_scores"][0]["experience_uri"] == URI
    assert [x["slot_name"] for x in trajectory.metadata["action_scores"][0]["actions"]] == [
        "hint",
        "other",
    ]
    assert all(
        "instruction" not in item and "id" not in item
        for item in trajectory.metadata["action_scores"][0]["actions"]
    )
    header = yaml.safe_load(trajectory.content.split("```yaml\n", 1)[1].split("\n```", 1)[0])
    assert "action_scores" not in header and "action_score_sources" not in header
    payloads = [
        json.loads(m["content"])
        for m in model.get_completion_async.call_args.kwargs["messages"]
        if isinstance(m.get("content"), str) and m["content"].startswith('{"cases":')
    ]
    group = payloads[0]["cases"][0]["injected_actions"][0]
    assert group["experience_uri"] == URI
    assert group["actions"] == [
        {"slot_name": "hint", "instructions": ["Review payment scope"]},
        {"slot_name": "other", "instructions": ["Repeat an already completed check"]},
    ]
    extraction_prompt = " ".join(
        m["content"]
        for m in model.get_completion_async.call_args.kwargs["messages"]
        if isinstance(m.get("content"), str)
    )
    extraction_prompt = " ".join(extraction_prompt.split())
    for rule in (
        "user's current valid goal, not the action's own demands",
        "Use 1 only when evidence links the action to an achieved user goal or a passed criterion",
        "Use -1 only when evidence links the action to a failed criterion or a blocked user goal",
        "If both positive and negative contributions are supported, use -1 and describe both",
        "action clause -> influenced decision -> outcome or criterion result",
        "Verify actual changes, not merely fields included in an update",
        "Treat advice as a claim to verify, not as policy",
        "Check applied clauses against user requests, policy and tool facts",
        "including each restriction's conditions and scope",
        "If advice causes a valid option to be discarded or avoidable cost contrary to the user's goal",
        "count this negative contribution even when other causes also explain failure",
        "Sequence alone is not causation",
        "Use concrete evaluation results when available",
        "Following advice, tool success or the overall task result alone does not justify a score",
        "Neither does non-adoption or inapplicability",
        "If neither contribution is supported, omit score and explain why",
        "Never output score 0 or null",
    ):
        assert extraction_prompt.count(rule) == 1
    assert "using the action_scores field rules; keep steps factual" in extraction_prompt
    assert "Use 1 for supported user-goal benefit" not in extraction_prompt
    assert "Use -1 only for evidenced side effects" not in extraction_prompt
    model.get_completion_async.assert_awaited_once()
    state = feedback(fs)
    assert state["actions"]["hint"]["useful_count"] == 1
    assert state["actions"]["other"]["not_useful_count"] == 1
    assert trajectory.outcome == "failure"  # Whole-task reward does not label individual actions.

    expected_source = SOURCE
    if updated_instruction:
        experience = MemoryFileUtils.read(fs.files[URI], uri=URI)
        updated_source = experience.content.replace("Review payment scope", "Confirm payment scope")
        updater = MemoryUpdater(registry=get_default_registry())
        updater._viking_fs = fs
        updater._vectorize_memories = AsyncMock(return_value=0)
        updater.generate_overview = AsyncMock()
        updater._sync_resource_refs_for_result = AsyncMock()
        result = await updater.apply_operations(
            ResolvedOperations(
                upsert_operations=[
                    ResolvedOperation(
                        memory_type="experiences",
                        uris=[URI],
                        memory_fields={"content": updated_source},
                    )
                ],
                delete_file_contents=[],
                errors=[],
            ),
            ctx,
        )
        assert not result.errors
        del state["actions"]["hint"]
        assert feedback(fs) == state
        expected_source = SOURCE.replace("Review payment scope", "Confirm payment scope")

    # Exercise the actual exp request, including configured feedback thresholds.
    monkeypatch.setattr(
        get_openviking_config().memory,
        "action_feedback",
        ActionFeedbackConfig(min_samples=min_samples),
    )
    provider = AgentExperienceContextProvider(
        messages=[],
        case=run.rollout.case,
        target_uri=URI,
        source_session_uri=run.metadata["source_session_uri"],
        trajectories=run.trajectories,
    )
    provider._ctx = ctx
    exp_model = SimpleNamespace(
        model="test", get_completion_async=AsyncMock(return_value="sdk.commit()")
    )
    estimator = ExperienceGradientEstimator(viking_fs=fs, vlm=exp_model)
    await estimator._run_extract_loop(provider, ExperienceGradientContext(ctx, []))
    exp_model.get_completion_async.assert_awaited_once()
    messages = exp_model.get_completion_async.call_args.kwargs["messages"]
    existing = next(
        m["content"] for m in messages if m.get("content", "").startswith("# Existing Experience")
    )
    if min_samples == 1:
        assert "## action_feedback (system-owned, read-only)" in existing
        if updated_instruction:
            assert "hint: positive" not in existing
            assert "The agent corrected the payment scope" not in existing
        else:
            assert "### unchanged\n\n- hint: positive 100.0% (1/1)" in existing
            assert "The agent corrected the payment scope" in existing
        assert "### revise\n\n- other: negative 100.0% (1/1)" in existing
        assert (
            "proposed check was already completed" in existing
        )  # Historical negatives are reused.
    else:
        assert "action_feedback" not in existing  # Insufficient scored samples.
    for hidden in (
        "useful_count",
        "not_useful_count",
        "observed_trajectories",
        "action_score_sources",
        "instruction:",
    ):
        assert hidden not in existing
    assert expected_source in existing
    assert (
        existing.count("Confirm payment scope" if updated_instruction else "Review payment scope")
        == 1
    )
    assert feedback(fs) == state  # Rendering itself does not change the retained counters.
    update_prompt = " ".join(" ".join(m.get("content", "") for m in messages).split())
    for rule in (
        "aggregates model assessments by slot_name, not causal proof",
        "Counts and evidence reset when that action's instruction changes",
        "unchanged: do not delete, rename or rewrite these actions, or change when they trigger",
        "revise: check negative evidence against user intent and source steps",
        "while preserving supported benefits",
        "Non-adoption or inapplicability alone does not justify deletion",
        "Unlisted actions are not necessarily useless",
        "Ratios exclude unscored observations",
        "Historical counts are not side-effect rates or proof that revised instructions work",
    ):
        assert rule in update_prompt


@pytest.mark.asyncio
@pytest.mark.parametrize("bad", ["unknown_slot", "malformed", "zero", "null"])
async def test_unusable_scores_do_not_retry_or_block_trajectory(setup_observation, bad):
    fs, ctx, model, analyzer, context, policies = setup_observation
    run = prepare(fs)
    text = program("unknown_slot")
    if bad != "unknown_slot":
        value = (
            "bad yaml: ["
            if bad == "malformed"
            else [
                {
                    "experience_uri": URI,
                    "actions": [
                        {
                            "slot_name": "hint",
                            "score": 0 if bad == "zero" else None,
                            "evidence": "Uncertain.",
                        }
                    ],
                }
            ]
        )
        text = trajectory_program(case_name="payment_review").replace(
            "steps=", f"action_scores={yaml.safe_dump(value)!r}, steps=", 1
        )
    model.get_completion_async.return_value = text
    await observe(analyzer, run, policies, context)
    model.get_completion_async.assert_awaited_once()
    assert "score" not in run.trajectories[0].metadata["action_scores"][0]["actions"][0]
    item = feedback(fs)["actions"]["hint"]
    assert item["unscored_count"] == 1 and item["not_useful_count"] == item["useful_count"] == 0


@pytest.mark.asyncio
async def test_feedback_retry_reuses_persisted_trajectory_after_failed_write(
    setup_observation, monkeypatch
):
    fs, ctx, model, analyzer, context, policies = setup_observation
    run = prepare(fs)
    model.get_completion_async.return_value = program()
    original = fs.write_file
    failed = False

    async def fail_once(uri, *args, **kwargs):
        nonlocal failed
        if uri == URI and not failed:
            failed = True
            raise OSError("temporary write failure")
        return await original(uri, *args, **kwargs)

    monkeypatch.setattr(fs, "write_file", fail_once)
    with pytest.raises(RuntimeError, match="feedback update failed"):
        await observe(analyzer, run, policies, context)
    from openviking.session.memory.memory_type_registry import get_default_registry

    trajectory_uri = next(uri for uri in fs.files if "/trajectories/" in uri)
    persisted = MemoryFileUtils.read(fs.files[trajectory_uri], uri=trajectory_uri)
    await record_experience_feedback_stats(
        persisted, registry=get_default_registry(), viking_fs=fs, ctx=ctx
    )
    model.get_completion_async.assert_awaited_once()
    assert feedback(fs)["actions"]["hint"]["useful_count"] == 1


def test_action_feedback_examples_cover_benefit_harm_and_no_effect():
    """Validate the prompt's examples, not a live model's classification accuracy."""
    from openviking.session.memory.memory_type_registry import get_default_registry

    schema = get_default_registry().get("trajectories")
    description = next(f.description for f in schema.fields if f.name == "action_scores")
    marker = "Example (use the supplied Experience URI, slot names and actual evidence):"
    assert marker in description
    groups = yaml.safe_load(description.split(marker, 1)[1])
    assert groups[0]["experience_uri"] == "<supplied experience_uri>"
    examples = groups[0]["actions"]
    assert all("slot_name" in item and "id" not in item for item in examples)
    assert [x.get("score") for x in examples] == [1, -1, None]
    assert "corrected" in examples[0]["evidence"]
    assert "unwanted paid step" in examples[1]["evidence"]
    assert "confirmed free operation" in examples[1]["evidence"]
    assert "no effect" in examples[2]["evidence"]
    assert "score" not in examples[2]  # No zero or null for neutral/uncertain effects.
    assert "Use -1 for evidenced redundancy" not in description
