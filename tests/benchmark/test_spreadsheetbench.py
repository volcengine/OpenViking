# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from __future__ import annotations

import json
from datetime import datetime
from types import SimpleNamespace

import pytest

openpyxl = pytest.importorskip("openpyxl")

from benchmark.spreadsheetbench.common import evaluator  # noqa: E402
from benchmark.spreadsheetbench.common.dataset import load_split, load_task  # noqa: E402
from benchmark.spreadsheetbench.train import experience_recall, service_app  # noqa: E402
from benchmark.spreadsheetbench.train import rollout_executor_vikingbot as executor_module  # noqa: E402
from benchmark.spreadsheetbench.train.case_loader import SpreadsheetBenchCaseLoader  # noqa: E402
from openviking.session.train import ExecutionContext, ExperienceSet  # noqa: E402
from openviking.session.train.components.session_commit import _build_commit_messages  # noqa: E402
from openviking_cli.exceptions import NotFoundError, UnavailableError  # noqa: E402

EXPERIENCES_URI = "viking://user/default/memories/experiences"
CASE_URI = "viking://user/default/memories/cases/ssb_train_0.md"
CASE_PAGE = """# ssb_train_0

## Task Signature
spreadsheetbench:train:510-3

## Linked Experiences
- [sum_rows](../experiences/sum_rows.md)

<!-- MEMORY_FIELDS
{"links": ["../experiences/not_linked.md"]}
-->"""


def _write_workbook(path, cells):
    workbook = openpyxl.Workbook()
    workbook.active.title = "Data"
    for cell, value in cells.items():
        workbook.active[cell] = value
    workbook.save(path)


@pytest.fixture
def data_root(tmp_path):
    root = tmp_path / "data"
    records = []
    for task_id in load_split("train")[:2] + load_split("test")[:1]:
        task_dir = root / "spreadsheet" / task_id
        task_dir.mkdir(parents=True)
        _write_workbook(task_dir / f"1_{task_id}_init.xlsx", {"A1": 1})
        _write_workbook(task_dir / f"1_{task_id}_golden.xlsx", {"A1": 1, "A2": 987654})
        records.append(
            {
                "id": task_id,
                "instruction": f"Solve {task_id}",
                "spreadsheet_path": f"spreadsheet/{task_id}",
                "instruction_type": "Cell-Level Manipulation",
                "answer_position": "A1:A2",
                "answer_sheet": "Data",
            }
        )
    (root / "dataset.json").write_text(json.dumps(records))
    return root


@pytest.fixture(autouse=True)
def no_libreoffice(monkeypatch):
    monkeypatch.setattr(evaluator, "recalc_workbook", lambda path, timeout: "")


def _case(data_root, split="train", index=0):
    return SpreadsheetBenchCaseLoader(
        domain="verified_400", split=split, data_root=str(data_root), task_indices=[index]
    ).load_cases()[0]


def _policy_set():
    return ExperienceSet(
        root_uri=EXPERIENCES_URI, policies=[], metadata={"openviking_url": "http://test"}
    )


def test_split_is_disjoint():
    train, test = load_split("train"), load_split("test")
    assert (len(set(train)), len(set(test))) == (66, 40)
    assert not set(train) & set(test)
    assert load_split("val") == []


@pytest.mark.asyncio
async def test_case_loader(data_root):
    loader = SpreadsheetBenchCaseLoader(
        domain="verified_400", split="train", data_root=str(data_root), task_indices=[1, 0]
    )
    cases = [case async for batch in loader.batches() for case in batch]
    assert [case.name for case in cases] == ["ssb_train_1", "ssb_train_0"]
    assert cases[1].task_signature == "spreadsheetbench:train:510-3"
    assert cases[1].input["user_query"] == "Solve 510-3"
    with pytest.raises(ValueError, match="out of range"):
        _case(data_root, index=66)


@pytest.mark.parametrize(
    ("expected", "actual", "match"),
    [
        (1, "1.001", True),
        (1, True, True),
        (None, "", True),
        (0, None, False),
        ("a", "A", False),
        (datetime(2024, 1, 1, 6), datetime(2024, 1, 1), True),
        (datetime(2024, 1, 2), datetime(2024, 1, 1), False),
    ],
)
def test_values_match(expected, actual, match):
    assert evaluator._values_match(expected, actual) is match


@pytest.mark.parametrize(
    ("position", "reason"),
    [
        ("A1", ""),
        ("'Data'!A1:B1", ""),
        ("Data!A1,Data!A2", "value@Data!A2"),
        ("Other!A1", "worksheet not found: Other"),
    ],
)
def test_compare_workbooks(tmp_path, position, reason):
    _write_workbook(tmp_path / "gold.xlsx", {"A1": 1, "A2": 2})
    _write_workbook(tmp_path / "pred.xlsx", {"A1": 1, "A2": 3})
    result = evaluator.compare_workbooks(tmp_path / "gold.xlsx", tmp_path / "pred.xlsx", position)
    assert result.startswith(reason) and bool(result) == bool(reason)


def test_score_runs_solution_when_output_is_missing(data_root, tmp_path):
    task = load_task("510-3", data_root)
    output, solution = tmp_path / "1_pred.xlsx", tmp_path / "solution.py"
    paths = {"output_path": output, "solution_path": solution}
    assert evaluator.score_task(task, **paths)["reason"] == "no output file and no solution.py"
    solution.write_text(f"import shutil; shutil.copy({str(task.golden_path)!r}, {str(output)!r})")
    assert evaluator.score_task(task, **paths)["reward"] == 1.0
    output.unlink()
    solution.write_text("raise SystemExit('boom')")
    assert "boom" in evaluator.score_task(task, **paths)["reason"]


class FakeClient:
    def __init__(self, pages=(), found=()):
        self.pages, self.found, self.calls = dict(pages), found, []

    async def initialize(self):
        pass

    async def close(self):
        self.calls.append("close")

    async def wait_processed(self):
        self.calls.append("wait")

    async def read(self, uri):
        page = self.pages.get(uri)
        if isinstance(page, Exception):
            raise page
        if page is None:
            raise NotFoundError(uri)
        return page

    async def find(self, *, query, target_uri, limit):
        self.calls.append((query, target_uri, limit))
        return {"memories": [{"uri": uri} for uri in self.found]}


async def _recall(monkeypatch, client, case):
    monkeypatch.setattr(experience_recall, "_openviking_client", lambda *args: client)
    return await experience_recall.recall_experiences(
        case, query="the task", policy_set=_policy_set(), config_path=None
    )


@pytest.mark.asyncio
async def test_train_recalls_linked_experiences(monkeypatch, data_root):
    page = f"{EXPERIENCES_URI}/sum_rows.md"
    client = FakeClient({CASE_URI: CASE_PAGE, page: "Sum rows.\n<!-- MEMORY_FIELDS {} -->"})
    recalled = await _recall(monkeypatch, client, _case(data_root))
    assert [(item.uri, item.content) for item in recalled] == [(page, "Sum rows.")]
    assert client.calls == ["close"]

    other_task = CASE_PAGE.replace("510-3", "other")
    assert await _recall(monkeypatch, FakeClient({CASE_URI: other_task}), _case(data_root)) == []
    assert await _recall(monkeypatch, FakeClient(), _case(data_root)) == []
    with pytest.raises(UnavailableError):
        unavailable = FakeClient({CASE_URI: UnavailableError("server")})
        await _recall(monkeypatch, unavailable, _case(data_root))


@pytest.mark.asyncio
async def test_test_split_searches_experiences(monkeypatch, data_root):
    uris = [f"{EXPERIENCES_URI}/{name}.md" for name in ("a", "b", ".overview")]
    client = FakeClient({uri: uri for uri in uris}, found=uris)
    recalled = await _recall(monkeypatch, client, _case(data_root, "test"))
    assert [item.uri for item in recalled] == uris[:2]
    assert client.calls == ["wait", ("the task", EXPERIENCES_URI, 10), "close"]


@pytest.fixture
def run_rollout(monkeypatch, data_root, tmp_path):
    """Run one rollout with a fake agent; each behavior handles one attempt."""

    async def run(*behaviors, stage="train_rollout", **options):
        attempts = iter(behaviors)
        prompts = []

        def build_agent(config_path, sandbox_root, *, max_iterations):
            agent = SimpleNamespace(
                tools=SimpleNamespace(register=lambda tool: None), work_dir=sandbox_root / "shared"
            )
            return agent, None, agent.work_dir

        async def run_agent(agent, session_key, *, system_prompt, user_prompt):
            prompts.append(user_prompt)
            behavior = next(attempts)
            if isinstance(behavior, Exception):
                raise behavior
            _write_workbook(agent.work_dir / "1_pred.xlsx", behavior)
            return executor_module._AgentResult(
                final_content="done",
                tools_used=[{"tool_name": "exec", "args": '{"command": "ls"}', "result": "ok"}],
            )

        async def recall(case, **kwargs):
            return [experience_recall.RecalledExperience(uri="viking://x", content="Use pandas.")]

        monkeypatch.setattr(executor_module, "_build_agent", build_agent)
        monkeypatch.setattr(executor_module, "_make_render_tool", lambda work_dir: None)
        monkeypatch.setattr(executor_module, "_run_agent", run_agent)
        monkeypatch.setattr(executor_module, "recall_experiences", recall)
        executor = executor_module.VikingBotSpreadsheetBenchRolloutExecutor(
            work_root=tmp_path / "work",
            data_root=str(data_root),
            retry_delay_seconds=0,
            **options,
        )
        context = ExecutionContext(policy_snapshot_id="p", metadata={"rollout_stage": stage})
        rollouts = await executor.execute([_case(data_root)], _policy_set(), context)
        return rollouts[0], prompts

    return run


@pytest.mark.asyncio
async def test_rollout_passes_and_pushes_experience(run_rollout):
    rollout, prompts = await run_rollout({"A1": 1, "A2": 987654})
    assert rollout.evaluation.passed
    assert prompts[0].startswith(
        "[Experience Reminder]\n## Relevant Agent Experience\n\nUse pandas.\n\n---\n\n# Instruction"
    )
    assert [message.id for message in rollout.messages] == [
        "ssb-system",
        "ssb-experience",
        "ssb-user",
        "ssb-tool-0",
        "ssb-final",
    ]


@pytest.mark.asyncio
async def test_committed_messages_do_not_contain_golden_values(run_rollout):
    rollout, _ = await run_rollout({"A1": 1, "A2": 5})
    assert rollout.evaluation.score == 0.0
    assert "987654" in json.dumps(rollout.metadata["evaluation_result"])
    committed = json.dumps(_build_commit_messages(rollout))
    assert "value@Data!A2: comparison values withheld" in committed
    assert "987654" not in committed


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("stage", "mode"), [("baseline_test_rollout", "push"), ("epoch_test_rollout", "none")]
)
async def test_rollout_without_memory(run_rollout, stage, mode):
    rollout, prompts = await run_rollout({"A1": 1}, stage=stage, experience_mode=mode)
    assert prompts[0].startswith("# Instruction")
    assert rollout.metadata["experience_uris"] == []


@pytest.mark.asyncio
async def test_rollout_retries_and_never_scores_model_errors(run_rollout):
    error = executor_module.ModelRequestError("overloaded")
    rollout, prompts = await run_rollout(error, {"A1": 1, "A2": 987654})
    assert rollout.evaluation.passed and len(prompts) == 2
    with pytest.raises(executor_module.ModelRequestError):
        await run_rollout(error, error, max_attempts=2)


@pytest.mark.asyncio
async def test_rollout_scores_repeated_timeouts(run_rollout):
    rollout, prompts = await run_rollout(TimeoutError(), TimeoutError(), max_attempts=2)
    assert len(prompts) == 2
    assert rollout.metadata["timed_out"] and rollout.evaluation.score == 0.0


@pytest.mark.asyncio
async def test_model_error_responses_raise():
    response = SimpleNamespace(finish_reason="error", error_kind="overloaded")

    class Provider:
        async def chat(self):
            return response

        async def chat_stream(self):
            yield SimpleNamespace(type="response", response=response)

    provider = Provider()
    executor_module._raise_on_model_error(provider)
    with pytest.raises(executor_module.ModelRequestError):
        await provider.chat()
    with pytest.raises(executor_module.ModelRequestError):
        [event async for event in provider.chat_stream()]


@pytest.mark.asyncio
async def test_agent_cannot_reach_memory_or_web():
    registry_module = pytest.importorskip("vikingbot.agent.tools.registry")
    from vikingbot.agent.tools.factory import register_default_tools
    from vikingbot.config.schema import Config

    tools = registry_module.ToolRegistry()
    register_default_tools(tools, Config())
    executor_module._disable_tools(tools)

    definitions = {item["function"]["name"] for item in tools.get_definitions()}
    assert {"exec", "openviking_search", "web_search"} <= definitions
    for tool_name in ("openviking_search", "openviking_multi_read", "web_search"):
        assert "not available" in await tools.get(tool_name).execute(None, query="x")
    assert "execute" not in vars(tools.get("exec"))


def test_service_serves_cases(data_root, tmp_path):
    from fastapi.testclient import TestClient

    client = TestClient(service_app.create_app(work_root=tmp_path, data_root=str(data_root)))
    request = {"dataset": "spreadsheetbench", "domain": "verified_400", "split": "train"}
    response = client.post("/v1/cases/query", json={**request, "filters": {"task_indices": [1]}})
    assert [case["name"] for case in response.json()["cases"]] == ["ssb_train_1"]
    with pytest.raises(ValueError, match="Unsupported dataset"):
        client.post("/v1/cases/query", json={**request, "dataset": "tau2"})
