from __future__ import annotations

import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from test_case_experience_pipeline import setup_observation as setup_observation
from test_external_case_learning import cases as cases

from openviking.message import Message, TextPart
from openviking.session.memory_policy import MemoryPolicy
from openviking.session.session import Session, SessionMeta, _apply_agent_evolution_setting
from openviking.session.train import ExperienceGradientEstimator
from openviking.session.train.components.experience_learner import RemoteExperienceLearner
from openviking.session.train.components.session_commit import SessionCommitPolicyTrainer
from openviking.session.train.domain import (
    Case,
    ExperienceSet,
    PolicyApplyResult,
    PolicyUpdatePlan,
    Rollout,
    RolloutTrainingResult,
    Rubric,
)
from openviking.session.train.run_batch_train_eval import parse_args
from openviking_cli.exceptions import InvalidArgumentError


@pytest.mark.parametrize("thinking", [None, False, True])
def test_scoped_policy_preserves_explicit_false_and_ordinary_extraction_default(thinking):
    payload = {} if thinking is None else {"trajectory_experience_thinking": thinking}
    policy = MemoryPolicy.from_dict(payload)
    assert policy.trajectory_experience_thinking is thinking
    assert policy.extract_thinking is False
    assert MemoryPolicy.from_dict(policy.to_dict()).trajectory_experience_thinking is thinking
    assert ("trajectory_experience_thinking" in policy.to_dict()) is (thinking is not None)
    assert (
        _apply_agent_evolution_setting(
            policy, agent_evolution_enabled=False
        ).trajectory_experience_thinking
        is thinking
    )


@pytest.mark.parametrize("thinking", [0, 1, "false", "true", [], {}])
def test_scoped_policy_rejects_nonboolean_override(thinking):
    with pytest.raises(InvalidArgumentError, match="trajectory_experience_thinking"):
        MemoryPolicy.from_dict({"trajectory_experience_thinking": thinking})


@pytest.mark.asyncio
async def test_session_scoped_thinking_survives_serialization_and_commit_override():
    provider = AsyncMock(return_value={"trajectory_experience_thinking": True})
    session = Session(viking_fs=None, memory_policy_provider=provider)
    assert (await session._resolve_memory_policy()).trajectory_experience_thinking is True
    session.meta.memory_policy = MemoryPolicy(trajectory_experience_thinking=False).to_dict()
    restored = SessionMeta.from_dict(session.meta.to_dict())
    assert restored.memory_policy["trajectory_experience_thinking"] is False
    assert (await session._resolve_memory_policy()).trajectory_experience_thinking is False
    assert (
        await session._resolve_memory_policy({"trajectory_experience_thinking": True})
    ).trajectory_experience_thinking is True
    provider.assert_awaited_once()


@pytest.mark.parametrize(
    "flag,expected",
    [
        ([], None),
        (["--trajectory-experience-thinking"], True),
        (["--no-trajectory-experience-thinking"], False),
    ],
)
def test_cli_thinking_override_is_optional(monkeypatch, flag, expected):
    monkeypatch.setattr(sys, "argv", ["train", "--dataset", "tau2", "--domain", "airline", *flag])
    assert parse_args().trajectory_experience_thinking is expected


@pytest.mark.asyncio
@pytest.mark.parametrize("thinking", [None, False, True])
@pytest.mark.parametrize("mode", [None, "overwrite", "sed", "edit"])
async def test_commit_forwards_scoped_thinking_and_returns_canonical_case_names(thinking, mode):
    client = SimpleNamespace(
        create_session=AsyncMock(),
        batch_add_messages=AsyncMock(),
        commit_session=AsyncMock(return_value={"task_id": "job"}),
        get_task=AsyncMock(
            return_value={
                "status": "completed",
                "result": {
                    "case_names": ["canonical:one", "canonical:two"],
                    "trajectory_uris": ["viking://user/u/memories/trajectories/encoded/inbox/a.md"],
                },
            }
        ),
    )
    trainer = SessionCommitPolicyTrainer(
        client, run_id="test", trajectory_experience_thinking=thinking, python_edit_mode=mode
    )
    rollout = Rollout(
        case=Case("tau2_task_name", "signature", {}, Rubric("rubric", "", [])),
        messages=[Message(id="m1", role="user", parts=[TextPart(text="Hello")])],
        policy_snapshot_id="snapshot",
    )
    result = await trainer._commit_one(rollout, 0)
    policy = client.create_session.await_args.kwargs["options"]["memory_policy"]
    assert policy.get("trajectory_experience_thinking") is thinking
    assert ("trajectory_experience_thinking" in policy) is (thinking is not None)
    assert "extract_thinking" not in policy
    assert policy.get("python_edit_mode") == mode
    assert ("python_edit_mode" in policy) is (mode is not None)
    assert result["case_names"] == ["canonical:one", "canonical:two"]
    assert result["trajectory_uris"]


@pytest.mark.asyncio
@pytest.mark.parametrize("thinking", [None, False, True])
@pytest.mark.parametrize("mode", [None, "overwrite", "sed", "edit"])
async def test_learner_only_selects_canonical_cases_and_passes_thinking(thinking, mode):
    policies = ExperienceSet("", [])
    batch = RolloutTrainingResult(
        analyses=[],
        gradients=[],
        plan=PolicyUpdatePlan(),
        apply_result=PolicyApplyResult(
            updated_policy_set=policies,
            metadata={
                "commit_results": [
                    {
                        "case_names": ["canonical:one", "canonical:one"],
                        "trajectory_uris": ["opaque-uri"],
                    },
                    {"case_names": ["canonical:two"], "trajectory_uris": []},
                    {"case_names": ["do-not-learn"], "error": "failed commit"},
                ]
            },
        ),
    )
    client = SimpleNamespace(
        learn_experiences=AsyncMock(return_value={"task_id": "job"}),
        get_task=AsyncMock(return_value={"status": "completed", "result": {"results": []}}),
    )
    learned = await RemoteExperienceLearner(client, thinking=thinking, python_edit_mode=mode).learn(
        [batch], policies
    )
    client.learn_experiences.assert_awaited_once_with(
        case_names=["canonical:one", "canonical:two"],
        thinking=thinking,
        python_edit_mode=mode,
        max_cases=1000,
        wait=False,
    )
    assert learned.apply_result.metadata["trajectory_uris"] == ["opaque-uri"]
    client.learn_experiences.reset_mock()
    batch.apply_result.metadata["commit_results"] = []
    await RemoteExperienceLearner(client, thinking=thinking, python_edit_mode=mode).learn(
        [batch], policies
    )
    client.learn_experiences.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 2)], indirect=True)
@pytest.mark.parametrize("thinking", [None, False, True])
@pytest.mark.parametrize("mode", [None, "overwrite", "sed", "edit"])
async def test_inbox_learning_preserves_thinking_through_optimizer(
    cases, monkeypatch, thinking, mode
):
    seen = []

    async def synthesize(estimator, provider, context):
        seen.append((context.thinking, context.python_edit_mode))
        return None

    monkeypatch.setattr(ExperienceGradientEstimator, "_run_extract_loop", synthesize)
    result = await cases.compressor.learn_pending_experiences(
        ctx=cases.ctx, case_names=["case_0"], thinking=thinking, python_edit_mode=mode
    )
    assert result["no_op_count"] == 1
    assert seen == [(thinking, mode)]


@pytest.mark.asyncio
@pytest.mark.parametrize("configured", [False, True])
@pytest.mark.parametrize("override", [None, False, True])
@pytest.mark.parametrize("mode", [None, "overwrite", "sed", "edit"])
async def test_experience_merge_uses_request_override_without_changing_config(
    monkeypatch, configured, override, mode
):
    from test_train_components import (
        FakeVikingFS,
        _experience_set,
        _memory_file,
        _patch_gradient,
        fake_request_context,
    )

    from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils
    from openviking.session.train.components.policy_optimizer import (
        PatchMergePolicyOptimizer,
        PatchMergePolicyOptimizerContext,
    )
    from openviking_cli.utils.config import get_openviking_config

    monkeypatch.setattr(
        get_openviking_config().memory, "trajectory_experience_thinking", configured
    )
    policies = _experience_set()
    current = policies.policies[0]
    current.content = (
        '(set-info :applicability "review")\n'
        "(declare-const _ack Bool)\n"
        '(set-info :tell-r "Verify the current request")\n'
        "(assert (! _ack :named r))"
    )
    current.version = 3
    fs = FakeVikingFS(
        {
            current.uri: MemoryFileUtils.write(
                _memory_file(name=current.name, uri=current.uri, content=current.content, version=3)
            )
        }
    )
    gradient = _patch_gradient(
        uri=current.uri,
        before=current.content,
        after=current.content,
        base_version=1,
        metadata={
            "experience_proposal_gate": {"passed": True},
            "proposal_source_sessions": [
                {"source_session_uri": "viking://session/test/history/archive_001"}
            ],
        },
    )
    model = SimpleNamespace(
        model="test", get_completion_async=AsyncMock(return_value="sdk.commit()")
    )
    await PatchMergePolicyOptimizer(viking_fs=fs, vlm=model).plan(
        [gradient],
        policies,
        PatchMergePolicyOptimizerContext(
            request_context=fake_request_context(), thinking=override, python_edit_mode=mode
        ),
    )
    model.get_completion_async.assert_awaited_once()
    assert model.get_completion_async.await_args.kwargs["thinking"] is (
        configured if override is None else override
    )
    assert get_openviking_config().memory.trajectory_experience_thinking is configured

    expected_mode = mode or get_openviking_config().memory.python_edit_mode
    prompt = model.get_completion_async.await_args.kwargs["messages"][0]["content"]
    assert ("### obj.field.sed(script)" in prompt) is (expected_mode == "sed")


@pytest.mark.parametrize("mode", [None, "overwrite", "sed", "edit"])
def test_edit_mode_cli_and_policy_round_trip(monkeypatch, mode):
    flags = ["--python-edit-mode", mode] if mode is not None else []
    monkeypatch.setattr(sys, "argv", ["train", "--dataset", "tau2", "--domain", "airline", *flags])
    assert parse_args().python_edit_mode == mode
    payload = {"python_edit_mode": mode} if mode is not None else {}
    policy = MemoryPolicy.from_dict(payload)
    assert policy.python_edit_mode == mode
    assert MemoryPolicy.from_dict(policy.to_dict()).python_edit_mode == mode
    assert ("python_edit_mode" in policy.to_dict()) is (mode is not None)
    assert policy.trajectory_experience_thinking is None
    assert (
        _apply_agent_evolution_setting(policy, agent_evolution_enabled=False).python_edit_mode
        == mode
    )


@pytest.mark.parametrize("mode", ["both", "SED", False, 1, [], {}])
def test_edit_mode_policy_rejects_unsupported_values(mode):
    with pytest.raises(InvalidArgumentError, match="python_edit_mode"):
        MemoryPolicy.from_dict({"python_edit_mode": mode})


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 1)], indirect=True)
async def test_invalid_editor_is_rejected_before_claiming_trajectories(cases):
    before = dict(cases.fs.files)
    with pytest.raises(ValueError, match="python_edit_mode"):
        await cases.compressor.learn_pending_experiences(
            ctx=cases.ctx, case_names=["case_0"], python_edit_mode="both"
        )
    assert cases.fs.files == before


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["overwrite", "sed", "edit"])
async def test_selected_experience_editor_applies_its_own_script(setup_observation, mode):
    from test_gradient_estimator_component import ROOT, analysis

    from openviking.session.memory.dataclass import MemoryFile
    from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils

    fs, _, model, _, context, policies = setup_observation
    target = f"{ROOT}/case_a.md"
    original = (
        '(set-info :applicability "review")\n'
        "(declare-const _ack Bool)\n"
        '(set-info :tell-r "Old instruction")\n'
        "(assert (! _ack :named r))"
    )
    fs.files[target] = MemoryFileUtils.write(
        MemoryFile(
            uri=target,
            memory_type="experiences",
            content=original,
            extra_fields={"experience_name": "case_a", "version": 1},
        )
    )
    scripts = {
        "edit": "experience.content.edit(search='Old instruction', replace='New instruction')",
        "sed": "experience.content.sed(r's/Old instruction/New instruction/')",
        "overwrite": f"experience.content.overwrite({original.replace('Old instruction', 'New instruction')!r})",
    }
    context.python_edit_mode = mode
    model.get_completion_async.return_value = scripts[mode] + "\nsdk.commit()"
    proposals = await ExperienceGradientEstimator(viking_fs=fs, vlm=model).estimate(
        analysis(passed=False), policies, context
    )
    assert len(proposals) == 1
    assert proposals[0].after_file.content == original.replace("Old instruction", "New instruction")
    assert MemoryFileUtils.read(fs.files[target]).content == original
    model.get_completion_async.assert_awaited_once()
