import json
import logging

import pytest
import yaml

from openviking.observability.log_safety import safe_log_fields
from openviking.server.identity import RequestContext, Role
from openviking.service.rule.service import RULE_SCHEMA, SCENARIO_SCHEMA
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.vlm_config import VLMConfig
from tests.server.test_api_resources import _wait_task_terminal

RULES_ROOT = "viking://~/memories/rules"


@pytest.mark.asyncio
async def test_rule_routes_reject_invalid_inputs(client):
    legacy_response = await client.post("/api/v1/rules/compile", json={})
    assert legacy_response.status_code == 404, legacy_response.text
    response = await client.post("/api/v1/compile", json={"to": RULES_ROOT})
    assert response.status_code == 400, response.text
    error = response.json()["error"]
    assert error["code"] == "INVALID_ARGUMENT"
    assert "instruction" in error["message"] and "source" in error["message"]

    skill = "viking://agent/skills/wiki"
    inputs = {"skill": skill, "from": ["viking://resources/a"]}
    response = await client.post(
        "/api/v1/compile", json={"to": "viking://resources/wiki", "from": inputs["from"]}
    )
    assert response.status_code == 400
    assert response.json()["error"]["details"]["validation_errors"][0]["loc"] == ["body", "skill"]

    object_source = {"skill": skill, "from": [{"path": "https://example.com/rules.md"}]}
    for body in (
        {"to": RULES_ROOT, **inputs},
        {"to": RULES_ROOT, "skill": "memory"},
        {"to": RULES_ROOT, "instruction": "x", "args": {"loop_turn": 1}},
        {"to": RULES_ROOT, "from": ["  "]},
        {"to": RULES_ROOT, "from": [{"path": ""}]},
        {"to": f"{RULES_ROOT}/team", **inputs},
        {"to": "viking://user/other/memories/rules", "instruction": "x"},
        {"to": "viking://user/bad id/memories/rules"},
        {"to": "viking://user/{calendar:bad}/memories/rules"},
        {"to": "viking://user/memories/memories/rules"},
        {"to": "viking://user/bad id/memories/rules", **object_source},
        {"to": "viking://user/{calendar:bad}/memories/rules", **object_source},
        {"to": "viking://resources/wiki", **object_source},
    ):
        rejected = await client.post("/api/v1/compile", json=body)
        assert rejected.status_code == 400, (body, rejected.text)

    search_response = await client.post("/api/v1/rules/search", json={"task_context": " "})
    assert search_response.status_code == 400, search_response.text
    search_error = search_response.json()["error"]
    assert search_error["code"] == "INVALID_ARGUMENT"
    assert "task_context" in search_error["message"]


@pytest.mark.asyncio
async def test_rule_compile_rejects_idempotency_key_before_submission(client):
    response = await client.post(
        "/api/v1/compile",
        json={"to": RULES_ROOT, "instruction": "Confirm deletion."},
        headers={"Idempotency-Key": "rule-compile-retry-123"},
    )
    assert response.status_code == 400, response.text
    error = response.json()["error"]
    assert error["code"] == "INVALID_ARGUMENT"
    assert "Idempotency-Key" in error["message"]
    tasks = await client.get("/api/v1/tasks", params={"task_type": "rule_compile"})
    assert tasks.json()["result"] == []


@pytest.mark.asyncio
async def test_rule_compile_route_runs_with_real_task_tracker(client, app, monkeypatch):
    app.state.config.temp_upload.default_mode = "shared"
    content = "# Review guidelines\n\nConfirm before deleting files."
    uploaded = await client.post(
        "/api/v1/resources/temp_upload",
        files={"file": ("guidelines.md", content, "text/markdown")},
    )
    assert uploaded.status_code == 200, uploaded.text
    upload_id = uploaded.json()["result"]["temp_file_id"]
    assert upload_id.startswith("shared_")

    completion = VLMConfig.get_completion_async
    rule_text = "Confirm before deleting files."
    plan_reason = "Reviewed the uploaded guidelines."

    async def complete_rule_plan(vlm, prompt, thinking=False, **kwargs):
        if "You are a semantic compiler." not in prompt:
            return await completion(vlm, prompt, thinking=thinking, **kwargs)
        _, _, encoded_sources = prompt.partition("\nparsed_sources:\n")
        parsed_sources, _ = json.JSONDecoder().raw_decode(encoded_sources)
        assert content in parsed_sources
        return json.dumps(
            {
                "reason": plan_reason,
                "mutations": [
                    {
                        "operation": "NEW",
                        "evidence_spans": [rule_text],
                        "record": {
                            "name": "confirm-delete",
                            "description": rule_text,
                            "content": rule_text,
                            "body": f"# Confirm deletion\n\n{rule_text}",
                        },
                        "scenario": {
                            "scenario_id": "file-deletion",
                            "name": "File deletion",
                            "description": "Operations that delete files.",
                        },
                    }
                ],
            }
        )

    monkeypatch.setattr(VLMConfig, "get_completion_async", complete_rule_plan)

    response = await client.post(
        "/api/v1/compile",
        json={
            "to": RULES_ROOT,
            "from": [{"temp_file_id": upload_id, "wait": False, "internal_task": False}],
        },
    )
    assert response.status_code == 202, response.text
    assert "deprecation" not in response.headers
    accepted = response.json()["result"]
    assert accepted["task_type"] == "rule_compile"
    task_id = accepted["task_id"]
    assert task_id.startswith("rul_")
    task = await _wait_task_terminal(client, task_id)
    assert task["status"] == "completed", task
    assert task["stage"] == "completed"
    result = task["result"]
    assert result["plan_reason"] == plan_reason
    [root] = result["source_uris"]
    read = await client.get("/api/v1/content/read", params={"uri": f"{root}/guidelines.md"})
    assert read.status_code == 200, read.text
    assert read.json()["result"].strip() == content

    tasks = {"task_type": "add_resource", "resource_id": root}
    visible = await client.get("/api/v1/tasks", params=tasks)
    assert visible.json()["result"] == []
    internal = await client.get("/api/v1/tasks", params={**tasks, "include_internal": True})
    assert [item["status"] for item in internal.json()["result"]] == ["completed"]

    details = await client.get(f"/api/v1/tasks/{task_id}", params={"include_events": True})
    assert details.status_code == 200, details.text
    events = details.json()["result"]["execution_events"]["items"]
    assert [event["stage"] for event in events if event["kind"] == "stage_changed"] == [
        "queued",
        "ingesting_sources",
        "recalling_rules",
        "planning_operations",
        "writing_rules",
    ]

    [operation] = result["operations"]
    assert operation["operation"] == "NEW"
    assert operation["atomic_id"] == "confirm-delete"
    rule_uri = operation["uri"]
    write_task_id = result["write_result"]["task_id"]
    assert write_task_id != task_id
    write_task = await _wait_task_terminal(client, write_task_id)
    assert write_task["status"] == "completed", write_task
    assert (await _wait_task_terminal(client, task_id))["result"] == result
    persisted = await client.get("/api/v1/content/read", params={"uri": rule_uri})
    assert persisted.status_code == 200, persisted.text
    contents = persisted.json()["result"]
    metadata = yaml.safe_load(contents.split("---", 2)[1])
    assert metadata["schema"] == RULE_SCHEMA
    assert metadata["status"] == "active"
    assert metadata["source_uris"] == [root]
    assert metadata["confidence"] == "user"
    assert metadata["content"] == rule_text
    assert contents.endswith(f"# Confirm deletion\n\n{rule_text}")
    scenario_uri = rule_uri.rsplit("/", 1)[0] + "/abstract.md"
    assert result["written_uris"] == [scenario_uri, rule_uri]
    scenario = await client.get("/api/v1/content/read", params={"uri": scenario_uri})
    assert scenario.status_code == 200, scenario.text
    scenario_metadata = yaml.safe_load(scenario.json()["result"].split("---", 2)[1])
    assert scenario_metadata["schema"] == SCENARIO_SCHEMA
    assert scenario_metadata["scenario_id"] == "file-deletion"
    assert "rule_uris" not in scenario_metadata

    search = await client.post(
        "/api/v1/rules/search", json={"task_context": "Delete a generated file."}
    )
    assert search.status_code == 200, search.text
    result = search.json()["result"]
    [matched] = result["rules"]
    assert matched["uri"] == rule_uri
    assert matched["atomic_id"] == "confirm-delete"
    assert rule_text in matched["content"]
    assert result["delivery"]["rule_count"] == 1
    assert rule_text in result["rendered"]


@pytest.mark.asyncio
async def test_task_api_includes_compile_report_before_any_model_call(client, service):
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    uri = "viking://resources/retention-policy.md"
    await service.viking_fs.write_file(uri, "   \n", ctx=ctx)
    response = await client.post("/api/v1/compile", json={"to": RULES_ROOT, "from": [uri]})
    assert response.status_code == 202, response.text
    task = await _wait_task_terminal(client, response.json()["result"]["task_id"])
    assert task["status"] == "failed"
    assert task["result"]["corrections"] == {
        "model_calls": 0,
        "attempts": [],
        "corrected_quotes": [],
    }


async def _run_compile_with_answers(client, monkeypatch, answers):
    remaining = iter(answers)

    async def complete(_vlm, **kwargs):
        answer = next(remaining)
        if isinstance(answer, Exception):
            raise answer
        return answer

    monkeypatch.setattr(VLMConfig, "get_completion_async", complete)
    response = await client.post(
        "/api/v1/compile",
        json={"to": RULES_ROOT, "instruction": "Keep secret-marker\nfor review."},
    )
    assert response.status_code == 202, response.text
    return await _wait_task_terminal(client, response.json()["result"]["task_id"])


def _answer_with_quote(quote):
    return json.dumps({"mutations": [{"operation": "UNCERTAIN", "evidence_spans": [quote]}]})


@pytest.mark.asyncio
async def test_task_result_reports_each_model_answer(client, monkeypatch):
    answers = [
        _answer_with_quote(""),
        _answer_with_quote("Keep secret-marker\nfor review."),
    ]
    task = await _run_compile_with_answers(client, monkeypatch, answers)
    assert task["status"] == "completed"
    report = task["result"]["corrections"]
    assert report["model_calls"] == 2
    first, second = report["attempts"]
    assert first["problems"] == [{"index": 0, "rule": "", "kind": "quote_not_found"}]
    assert second["problems"] == []
    for number, (attempt, answer) in enumerate(zip(report["attempts"], answers, strict=False), 1):
        assert (attempt["batch"], attempt["attempt"], attempt["mode"]) == (1, number, "full")
        assert attempt["response_chars"] == len(answer)
        assert attempt["seconds"] >= 0
    assert report["corrected_quotes"] == []


@pytest.mark.asyncio
async def test_failed_task_keeps_the_correction_report(client, monkeypatch):
    mixed = json.dumps(
        {
            "mutations": [
                {
                    "operation": "UNCERTAIN",
                    "evidence_spans": ["", "invented-marker"],
                }
            ]
        }
    )
    task = await _run_compile_with_answers(client, monkeypatch, [mixed] * 3)
    assert task["status"] == "failed"
    report = task["result"]["corrections"]
    assert report["model_calls"] == len(report["attempts"]) == 3
    assert report["corrected_quotes"] == []
    assert all(
        attempt["problems"][0]["kind"] == "quote_not_found" for attempt in report["attempts"]
    )


@pytest.mark.asyncio
async def test_correction_log_has_no_document_text(client, monkeypatch, caplog):
    logger = logging.getLogger("openviking.service.rule.service")
    monkeypatch.setattr(logger, "propagate", False)
    monkeypatch.setattr(logger, "handlers", [*logger.handlers, caplog.handler])
    caplog.set_level(logging.INFO, logger=logger.name)
    mixed = json.dumps(
        {
            "mutations": [
                {
                    "operation": "UNCERTAIN",
                    "evidence_spans": [
                        "Keep secret-marker for review.",
                        "invented-marker",
                    ],
                }
            ]
        }
    )
    correction = json.dumps(
        {
            "corrections": [
                {"id": 1, "quote": "Keep secret-marker\nfor review."},
                {"id": 2, "quote": None, "reason": "explanation-marker"},
            ]
        }
    )
    task = await _run_compile_with_answers(
        client, monkeypatch, [mixed, correction, _answer_with_quote("")]
    )
    assert task["status"] == "failed"
    report = task["result"]["corrections"]
    assert [attempt["mode"] for attempt in report["attempts"]] == ["full", "quotes", "full"]
    assert len(report["corrected_quotes"]) == 1
    records = [r for r in caplog.records if r.getMessage() == "Rule compile answer checked"]
    assert len(records) == 3
    expected = [
        ("full", 2, "quote_not_found:2", 0),
        ("quotes", 2, "no_supporting_quote:1,quote_not_found:1", 1),
        ("full", 1, "quote_not_found:1", 0),
    ]
    for attempt, (record, (mode, count, kinds, changes)) in enumerate(
        zip(records, expected, strict=True), 1
    ):
        fields = safe_log_fields(vars(record))
        assert fields == {
            **fields,
            "task_id": task["task_id"],
            "batch": 1,
            "attempt": attempt,
            "mode": mode,
            "problem_count": count,
            "problem_kinds": kinds,
            "corrected_quote_count": changes,
        }
        assert fields["seconds"] >= 0 and fields["response_chars"] > 0
        assert record.levelno == logging.WARNING
    for marker in ("secret-marker", "invented-marker", "explanation-marker"):
        assert marker not in caplog.text
        assert all(marker not in str(vars(r)) for r in caplog.records if r.name == logger.name)


@pytest.mark.asyncio
async def test_model_error_is_counted_in_failed_task(client, monkeypatch):
    task = await _run_compile_with_answers(
        client, monkeypatch, [RuntimeError("provider unavailable")]
    )
    assert task["status"] == "failed"
    report = task["result"]["corrections"]
    assert report["model_calls"] == 1
    [attempt] = report["attempts"]
    assert attempt["response_chars"] == 0 and attempt["seconds"] >= 0
    assert attempt["error_type"] == "RuntimeError"


@pytest.mark.asyncio
async def test_task_result_shows_a_quote_correction(client, monkeypatch):
    original, used = "Keep secret-marker for review.", "Keep secret-marker\nfor review."
    correction = json.dumps({"corrections": [{"id": 1, "quote": used}]})
    task = await _run_compile_with_answers(
        client, monkeypatch, [_answer_with_quote(original), correction]
    )
    assert task["status"] == "completed"
    report = task["result"]["corrections"]
    assert report["model_calls"] == 2
    assert [attempt["mode"] for attempt in report["attempts"]] == ["full", "quotes"]
    assert report["attempts"][1]["problems"] == []
    assert report["corrected_quotes"] == [
        {
            "batch": 1,
            "attempt": 2,
            "index": 0,
            "rule": "",
            "field": "evidence_spans",
            "original": original,
            "used": used,
        }
    ]


@pytest.mark.asyncio
async def test_task_result_counts_failed_quote_call_in_quote_mode(client, monkeypatch):
    task = await _run_compile_with_answers(
        client,
        monkeypatch,
        [
            _answer_with_quote("Keep secret-marker for review."),
            RuntimeError("provider unavailable"),
        ],
    )
    assert task["status"] == "failed"
    report = task["result"]["corrections"]
    assert report["model_calls"] == 2
    assert [attempt["mode"] for attempt in report["attempts"]] == ["full", "quotes"]
    assert report["attempts"][1]["error_type"] == "RuntimeError"
    assert report["corrected_quotes"] == []
