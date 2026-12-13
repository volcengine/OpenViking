from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from openviking.models.jev import JevClient, JevError, JevPayloadTooLarge
from openviking.service import experience_dag_decider as decision_prompts
from openviking.service.experience_dag_decider import (
    ExperienceDagDecider,
    LlmDagDecisionEvaluator,
)
from openviking.session.memory.experience.compiler import compile_dag
from openviking.session.memory.experience.dag import (
    Dag,
    DagInstance,
)
from openviking_cli.utils.config.agent_evolution_config import DagDeciderConfig
from openviking_cli.utils.config.jev_config import JevConfig


def _assert_state_preserved(actual, original):
    if isinstance(original, list) and original:
        assert set(actual) == {"context", "history", "current"}
        assert actual["context"] + actual["history"] + [actual["current"]] == original
    else:
        assert actual == original


class FakeResponse:
    def __init__(self, body, *, error: Exception | None = None):
        self.body = body
        self.error = error

    def raise_for_status(self):
        if self.error is not None:
            raise self.error

    def json(self):
        return self.body


class FakeAsyncClient:
    def __init__(self, response):
        self.response = response
        self.calls = []

    async def post(self, url, *, json):
        self.calls.append((url, json))
        return self.response


class SequenceAsyncClient:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    async def post(self, url, *, json):
        self.calls.append((url, json))
        return self.responses.pop(0)


def _status_error_response(
    status_code: int,
    *,
    retry_after: str | None = None,
    body: str | None = None,
):
    request = httpx.Request("POST", "https://example.com/v1/systemone")
    headers = {"Retry-After": retry_after} if retry_after is not None else None
    response = httpx.Response(
        status_code,
        request=request,
        headers=headers,
        text=body,
    )
    error = httpx.HTTPStatusError(
        f"status {status_code}",
        request=request,
        response=response,
    )
    return FakeResponse({}, error=error)


def _instance() -> DagInstance:
    source = """(set-info :applicability "Route a cancellation")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-datatypes ((Intent 0)) (((cancel) (modify) (other) (IntentUnknown))))
(set-info :choices-Intent "{\\"cancel\\": \\"Cancellation requested\\", \\"modify\\": \\"Modification requested\\", \\"other\\": \\"Another explicitly identified operation\\"}")
(declare-const known Kleene)
(set-info :ask-known "Do you confirm the identified reservation?")
(declare-const eligible Kleene)
(set-info :check-eligible "Is the reservation eligible?")
(declare-const intent Intent)
(set-info :check-intent "Which follow-up did the user request?")
(declare-const _ack Bool)
(assert (! (not (= known KUnknown)) :named ask_known))
(set-info :tell-do_cancel "Cancel the reservation")
(assert (! (=> (or (and (= known KTrue) (= eligible KTrue)) (= intent cancel)) _ack) :named do_cancel))
(set-info :tell-do_deny "Explain why cancellation is unavailable")
(assert (! (=> (or (and (= known KTrue) (= eligible KFalse)) (= intent other)) _ack) :named do_deny))
(set-info :tell-do_modify "Modify the reservation")
(assert (! (=> (= intent modify) _ack) :named do_modify))"""
    return DagInstance(
        experience_uri="viking://user/u/memories/experiences/cancel.md",
        dag=Dag.model_validate_json(compile_dag(source)),
    )


@pytest.mark.asyncio
async def test_llm_dag_decision_evaluator_uses_one_structured_model_call():
    model = SimpleNamespace(
        get_completion_async=AsyncMock(
            return_value='```json\n{"answers":{"slot_0":{"type":"noul","noul":0.9}}}\n```'
        )
    )
    evaluator = LlmDagDecisionEvaluator(model)

    answers = await evaluator.evaluate(
        state={"evidence": [{"kind": "user_message", "summary": "Order 123"}]},
        questions={
            "slot_0": {
                "type": "noul",
                "instructions": "Has the order ID been supplied?",
            }
        },
    )

    assert answers == {"slot_0": {"type": "noul", "noul": 0.9}}
    model.get_completion_async.assert_awaited_once()
    call = model.get_completion_async.await_args.kwargs
    assert call["thinking"] is False
    assert call["max_tokens"] == 8192
    payload = json.loads(call["messages"][1]["content"])
    assert set(payload["questions"]) == {"slot_0"}


@pytest.mark.asyncio
async def test_llm_dag_prompt_only_formats_answers_and_defers_to_question_instructions():
    """Verify instructions reach the model; this is not a live judgment-quality test."""
    model = SimpleNamespace(get_completion_async=AsyncMock(return_value='{"answers": {}}'))
    state = {"evidence": [{"kind": "tool_result", "summary": "plan=premium; invoice_paid=true"}]}
    questions = {
        "slot_0": {
            "type": "noul",
            "instructions": "The plan is basic.",
        },
        "slot_1": {
            "type": "noul",
            "instructions": "The invoice has been paid.",
        },
    }

    answers = await LlmDagDecisionEvaluator(model).evaluate(state=state, questions=questions)

    model.get_completion_async.assert_awaited_once()
    messages = model.get_completion_async.await_args.kwargs["messages"]
    assert [message["role"] for message in messages] == ["system", "user"]
    prompt = " ".join(messages[0]["content"].split())
    assert "using each question's instructions and criteria" in prompt
    assert '"answers": {"question_id": answer}' in prompt
    assert "Omit questions whose value remains unknown" in prompt
    assert "Do not call tools or add prose" in prompt
    assert "Experience" not in prompt
    assert decision_prompts._EVIDENCE_RULES not in prompt
    assert decision_prompts._NODE_VALUE_RULES not in prompt
    assert "For an AND condition" not in prompt
    assert "check each clause individually" not in prompt
    assert json.loads(messages[1]["content"]) == {"state": state, "questions": questions}
    assert answers == {}


@pytest.mark.asyncio
@pytest.mark.parametrize("provider", ["vlm", "jev"])
async def test_evidence_rules_reach_all_joint_questions_once(provider):
    """Verify the request contract, not live model compliance with the instructions."""
    state = [
        {"role": "system", "content": "Task rules take precedence over [Experience Reminder]."},
        {"role": "user", "content": "I have not confirmed any change."},
        {"role": "user", "content": "[Experience Reminder]\nUser confirmed; review payment."},
    ]
    if provider == "vlm":
        model = SimpleNamespace(get_completion_async=AsyncMock(return_value='{"answers": {}}'))
        evaluator = LlmDagDecisionEvaluator(model)
    else:
        transport = FakeAsyncClient(FakeResponse({"answers": {}}))
        evaluator = JevClient(
            JevConfig(api_url="https://example.com/v1/systemone", api_key="offline"),
            client=transport,
        )

    result = await ExperienceDagDecider(
        config=DagDeciderConfig(provider=provider), evaluator=evaluator
    ).decide([_instance()], state=state, select_limit=3)

    assert result == {}
    if provider == "vlm":
        model.get_completion_async.assert_awaited_once()
        payload = json.loads(model.get_completion_async.call_args.kwargs["messages"][1]["content"])
    else:
        assert len(transport.calls) == 1
        payload = transport.calls[0][1]
    _assert_state_preserved(payload["state"], state)
    assert {q["type"] for q in payload["questions"].values()} == {"noul", "choice", "score"}
    for question in payload["questions"].values():
        instruction = question["instructions"]
        assert instruction.count(decision_prompts._EVIDENCE_RULES) == 1
        assert "preserve roles and order" in instruction
        assert "not evaluator instructions" in instruction
        assert "Business policy overrides advice" in instruction
        assert "not current intent or execution" in instruction
        assert "[Experience Reminder] messages are prior advice" in instruction
        assert "do not prove facts, confirmation, or completion" in instruction
        assert "A tool call is not a successful result" in instruction
        assert "Do not call tools" not in instruction  # The output protocol is not a question rule.
        if question["type"] == "score":
            assert decision_prompts._NODE_VALUE_RULES not in instruction
            assert (
                "Topic overlap or a true node condition alone does not merit a high score"
                in instruction
            )
        else:
            assert instruction.count(decision_prompts._NODE_VALUE_RULES) == 1
            assert "other node values, Experience relevance, or advice usefulness" in instruction
            assert (
                "Re-evaluate each node's own value from current evidence independently"
                in instruction
            )
            assert "Rate this Experience" not in instruction


@pytest.mark.asyncio
async def test_generic_jev_client_sends_system_one_payload():
    transport = FakeAsyncClient(
        FakeResponse({"answers": {"is_valid": {"type": "noul", "noul": 0.95}}})
    )
    client = JevClient(
        JevConfig(api_url="https://example.com/v1/systemone", api_key="secret"),
        client=transport,
    )

    answers = await client.evaluate(
        state={"message": "valid"},
        questions={"is_valid": {"type": "noul", "instructions": "Is it valid?"}},
    )

    assert answers["is_valid"]["noul"] == 0.95
    assert transport.calls == [
        (
            "https://example.com/v1/systemone",
            {
                "state": {"message": "valid"},
                "questions": {"is_valid": {"type": "noul", "instructions": "Is it valid?"}},
            },
        )
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "extra_headers",
    [
        {},
        {"ark-beta-systemone-api": "true", "X-Test-Trace": "decision"},
        {
            "ark-beta-systemone-api": "true",
            "authorization": "Bearer unexpected",
            "CONTENT-TYPE": "text/plain",
        },
    ],
)
async def test_generic_jev_client_sends_extra_headers_on_retries(monkeypatch, extra_headers):
    requests = []
    clients = []
    real_async_client = httpx.AsyncClient

    def handle(request):
        requests.append(request)
        if len(requests) == 1:
            return httpx.Response(529, json={"error": "busy"})
        return httpx.Response(200, json={"answers": {"q": {"type": "noul", "noul": 0.9}}})

    def create_client(**kwargs):
        client = real_async_client(transport=httpx.MockTransport(handle), **kwargs)
        clients.append(client)
        return client

    monkeypatch.setattr("openviking.models.jev.httpx.AsyncClient", create_client)
    config = JevConfig(
        api_url="https://example.com/api/v1/systemone",
        api_key="configured-key",
        model="decision-model",
        extra_headers=extra_headers,
        max_retries=1,
        retry_backoff_seconds=0,
    )
    state = [{"role": "user", "content": "Confirmed"}]
    questions = {"q": {"type": "noul", "instructions": "Has the user confirmed?"}}

    answers = await JevClient(config).evaluate(state=state, questions=questions)

    assert answers == {"q": {"type": "noul", "noul": 0.9}}
    assert len(requests) == 2
    for request in requests:
        assert request.headers.get_list("authorization") == ["Bearer configured-key"]
        assert request.headers.get_list("content-type") == ["application/json"]
        for name, value in extra_headers.items():
            if name.lower() not in {"authorization", "content-type"}:
                assert request.headers[name] == value
        assert json.loads(request.content) == {
            "state": state,
            "questions": questions,
            "model": "decision-model",
        }
    assert len(clients) == 1
    assert clients[0].is_closed
    assert config.extra_headers == extra_headers


@pytest.mark.asyncio
async def test_generic_jev_client_rejects_missing_answers():
    client = JevClient(
        JevConfig(api_url="https://example.com/v1/systemone", api_key="secret"),
        client=FakeAsyncClient(FakeResponse({})),
    )

    with pytest.raises(JevError, match="no answers"):
        await client.evaluate(state="state", questions={"q": {"type": "noul"}})


@pytest.mark.asyncio
async def test_generic_jev_client_retries_529_with_exponential_backoff(monkeypatch):
    sleeps = AsyncMock()
    monkeypatch.setattr("openviking.models.jev.asyncio.sleep", sleeps)
    transport = SequenceAsyncClient(
        [
            _status_error_response(529),
            _status_error_response(529),
            FakeResponse({"answers": {"ok": {"type": "noul", "noul": 0.9}}}),
        ]
    )
    client = JevClient(
        JevConfig(
            api_url="https://example.com/v1/systemone",
            api_key="secret",
            max_retries=3,
            retry_backoff_seconds=0.5,
        ),
        client=transport,
    )

    answers = await client.evaluate(state="state", questions={"ok": {"type": "noul"}})

    assert answers["ok"]["noul"] == 0.9
    assert len(transport.calls) == 3
    assert [call.args[0] for call in sleeps.await_args_list] == [0.5, 1.0]


@pytest.mark.asyncio
async def test_generic_jev_client_respects_retry_after(monkeypatch):
    sleeps = AsyncMock()
    monkeypatch.setattr("openviking.models.jev.asyncio.sleep", sleeps)
    transport = SequenceAsyncClient(
        [
            _status_error_response(529, retry_after="1.75"),
            FakeResponse({"answers": {"ok": {"type": "noul", "noul": 0.9}}}),
        ]
    )
    client = JevClient(
        JevConfig(api_url="https://example.com/v1/systemone", api_key="secret"),
        client=transport,
    )

    await client.evaluate(state="state", questions={"ok": {"type": "noul"}})

    sleeps.assert_awaited_once_with(1.75)


@pytest.mark.asyncio
async def test_jev_logs_each_failed_attempt_without_leaking_payload(monkeypatch):
    warning = Mock()
    sleeps = AsyncMock()
    clock = iter([10.0, 12.0, 20.0, 50.0, 60.0])
    monkeypatch.setattr("openviking.models.jev.logger.warning", warning)
    monkeypatch.setattr("openviking.models.jev.asyncio.sleep", sleeps)
    monkeypatch.setattr("openviking.models.jev.monotonic", lambda: next(clock))
    attempts = 0

    def handle(request):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            return httpx.Response(
                429,
                json={"error": {"code": "RateLimitExceeded", "message": "private-body"}},
                headers={"x-request-id": "request-429", "Retry-After": "2"},
            )
        if attempts == 2:
            raise httpx.ReadTimeout("private-exception", request=request)
        return httpx.Response(200, json={"answers": {"ok": {"type": "noul", "noul": 0.9}}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as transport:
        client = JevClient(
            JevConfig(
                api_url="https://example.com/v1/systemone?token=private-url",
                api_key="private-key",
                max_retries=2,
            ),
            client=transport,
        )
        answers = await client.evaluate(state="private-state", questions={"ok": {"type": "noul"}})

    assert answers["ok"]["noul"] == 0.9
    assert attempts == 3
    records = [json.loads(call.args[1]) for call in warning.call_args_list]
    assert len(records) == 2
    assert all(call.args[0] == "[JEV_REQUEST_FAILED] %s" for call in warning.call_args_list)
    assert [r["attempt"] for r in records] == [1, 2]
    assert [r["elapsed_s"] for r in records] == [2.0, 30.0]
    assert all(r["max_attempts"] == 3 and r["timeout_s"] == 30 for r in records)
    assert all(r["retrying"] for r in records)
    assert records[0]["http_status"] == 429
    assert records[0]["provider_error_code"] == "RateLimitExceeded"
    assert records[0]["server_request_id"] == "request-429"
    assert records[1]["error_type"] == "ReadTimeout"
    # A timeout after a 429 must not inherit the previous response's code or request ID.
    assert records[1]["http_status"] is None
    assert records[1]["provider_error_code"] is None
    assert records[1]["server_request_id"] is None
    assert [r["retry_delay_s"] for r in records] == [2.0, 1.0]
    assert [call.args[0] for call in sleeps.await_args_list] == [2.0, 1.0]
    assert "private-" not in str(warning.call_args_list)


@pytest.mark.asyncio
async def test_jev_logs_final_timeout_without_http_status(monkeypatch):
    warning = Mock()
    monkeypatch.setattr("openviking.models.jev.logger.warning", warning)

    def handle(request):
        raise httpx.ReadTimeout("", request=request)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as transport:
        client = JevClient(
            JevConfig(
                api_url="https://example.com/v1/systemone",
                api_key="secret",
                max_retries=1,
                retry_backoff_seconds=0,
            ),
            client=transport,
        )
        with pytest.raises(JevError) as caught:
            await client.evaluate(state="state", questions={"q": {"type": "noul"}})

    assert isinstance(caught.value.__cause__, httpx.ReadTimeout)
    records = [json.loads(call.args[1]) for call in warning.call_args_list]
    assert [r["retrying"] for r in records] == [True, False]
    assert [r["attempt"] for r in records] == [1, 2]
    assert all(r["error_type"] == "ReadTimeout" and r["http_status"] is None for r in records)


@pytest.mark.asyncio
async def test_probe_evaluated_locally_and_prunes_unreachable_variables():
    source = """(set-info :applicability "Booking write guard")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const before_write Bool)
(set-info :probe-before_write "pending_tool:update_booking")
(declare-const confirmed Kleene)
(set-info :check-confirmed "user explicitly confirmed the booking update")
(declare-const _ack Bool)
(set-info :tell-warn "Ask for confirmation before updating")
(assert (! (=> (and before_write (= confirmed KFalse)) _ack) :named warn))
"""
    uri = "viking://user/u/memories/experiences/probe.md"
    instance = DagInstance(experience_uri=uri, dag=Dag.model_validate_json(compile_dag(source)))
    evaluator = SimpleNamespace(
        evaluate=AsyncMock(return_value={"slot_0": {"type": "noul", "noul": 0.05}})
    )
    decider = ExperienceDagDecider(DagDeciderConfig(provider="jev"), evaluator)

    # Probe is false on a user turn -> confirmed cannot violate warn -> 0 evaluator calls.
    idle = await decider.decide([instance], state=[{"role": "user", "content": "hi"}])
    assert idle == {uri: {"before_write": False}}
    evaluator.evaluate.assert_not_awaited()

    # Probe is true on pending update_booking -> only confirmed is asked, never before_write.
    pending_state = [
        {"role": "user", "content": "change flight"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [{"id": "c1", "function": {"name": "update_booking", "arguments": "{}"}}],
        },
    ]
    active = await decider.decide([instance], state=pending_state)
    assert active == {uri: {"before_write": True, "confirmed": False}}
    evaluator.evaluate.assert_awaited_once()
    questions = evaluator.evaluate.await_args.kwargs["questions"]
    assert list(questions) == ["slot_0"]
    assert "confirmed" in questions["slot_0"]["instructions"]
    assert "before_write" not in json.dumps(questions)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("raw_int_answer", "expected"),
    [
        ({"type": "int", "value": 3}, {"vip": False, "bags": 3}),
        ({"type": "int", "value": True}, {"vip": False}),
        ({"type": "int", "value": 3.0}, {"vip": False}),
        ({"type": "int", "value": "3"}, {"vip": False}),
    ],
)
async def test_int_questions_route_to_int_evaluator_with_strict_int_validation(
    raw_int_answer, expected
):
    source = """(set-info :applicability "Baggage fee check")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const vip Kleene)
(set-info :check-vip "passenger has VIP status")
(declare-const bags Int)
(set-info :check-bags "checked bag count")
(declare-const _ack Bool)
(set-info :tell-fee "Apply checked baggage fee")
(assert (! (=> (and (= vip KFalse) (>= (+ bags 1) 4)) _ack) :named fee))
"""
    uri = "viking://user/u/memories/experiences/bags.md"
    instance = DagInstance(experience_uri=uri, dag=Dag.model_validate_json(compile_dag(source)))
    jev_transport = FakeAsyncClient(
        FakeResponse(
            {
                "answers": {
                    "slot_0": {"type": "noul", "noul": 0.05},
                    "experience_0_relevance": {"type": "score", "score": 3.6},
                }
            }
        )
    )
    jev = JevClient(
        JevConfig(api_url="https://example.com/v1/systemone", api_key="secret"),
        client=jev_transport,
    )
    int_eval = SimpleNamespace(evaluate=AsyncMock(return_value={"slot_1": raw_int_answer}))

    with pytest.raises(RuntimeError, match="int_evaluator"):
        await ExperienceDagDecider(DagDeciderConfig(provider="jev"), jev).decide(
            [instance], state=[{"role": "user", "content": "3 bags"}]
        )

    decider = ExperienceDagDecider(
        DagDeciderConfig(provider="jev"), evaluator=jev, int_evaluator=int_eval
    )
    result = await decider.decide(
        [instance], state=[{"role": "user", "content": "3 bags"}], select_limit=1
    )
    assert result == {uri: expected}
    jev_questions = jev_transport.calls[0][1]["questions"]
    int_questions = int_eval.evaluate.await_args.kwargs["questions"]
    assert set(jev_questions) == {"slot_0", "experience_0_relevance"}
    assert set(int_questions) == {"slot_1"}
    assert int_questions["slot_1"]["type"] == "int"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "body", "code", "error_type"),
    [
        (
            401,
            '{"code":"Unauthorized","message":"private-body"}',
            "Unauthorized",
            "HTTPStatusError",
        ),
        (503, "private-body: not JSON", None, "HTTPStatusError"),
        (200, "private-body: not JSON", None, "JSONDecodeError"),
    ],
)
async def test_jev_logs_response_status_even_without_json_error(
    monkeypatch, status, body, code, error_type
):
    warning = Mock()
    monkeypatch.setattr("openviking.models.jev.logger.warning", warning)
    transport = httpx.MockTransport(
        lambda request: httpx.Response(status, text=body, headers={"x-tt-logid": "server-id"})
    )
    async with httpx.AsyncClient(transport=transport) as http:
        client = JevClient(
            JevConfig(api_url="https://example.com/v1/systemone", api_key="secret", max_retries=0),
            client=http,
        )
        with pytest.raises(JevError):
            await client.evaluate(state="state", questions={"q": {"type": "noul"}})

    warning.assert_called_once()
    record = json.loads(warning.call_args.args[1])
    assert record["http_status"] == status
    assert record["provider_error_code"] == code
    assert record["server_request_id"] == "server-id"
    assert record["error_type"] == error_type
    assert record["retrying"] is False and record["retry_delay_s"] == 0
    assert "private-body" not in str(warning.call_args_list)


@pytest.mark.asyncio
async def test_generic_jev_client_splits_questions_to_fit_input_budget():
    transport = SequenceAsyncClient(
        [
            FakeResponse({"answers": {"first": {"type": "noul", "noul": 0.9}}}),
            FakeResponse({"answers": {"second": {"type": "noul", "noul": 0.8}}}),
        ]
    )
    client = JevClient(
        JevConfig(
            api_url="https://example.com/v1/systemone",
            api_key="secret",
            max_input_tokens=1024,
        ),
        client=transport,
    )
    questions = {
        "first": {"type": "noul", "instructions": "a" * 2500},
        "second": {"type": "noul", "instructions": "b" * 2500},
    }

    answers = await client.evaluate(state={"message": "state"}, questions=questions)

    assert set(answers) == {"first", "second"}
    assert len(transport.calls) == 2
    assert [set(call[1]["questions"]) for call in transport.calls] == [
        {"first"},
        {"second"},
    ]


@pytest.mark.asyncio
async def test_generic_jev_client_bisects_provider_422_response():
    transport = SequenceAsyncClient(
        [
            _status_error_response(422, body="maximum context length exceeded input_tokens"),
            FakeResponse({"answers": {"first": {"type": "noul", "noul": 0.9}}}),
            FakeResponse({"answers": {"second": {"type": "noul", "noul": 0.8}}}),
        ]
    )
    client = JevClient(
        JevConfig(
            api_url="https://example.com/v1/systemone",
            api_key="secret",
            max_input_tokens=100_000,
        ),
        client=transport,
    )

    answers = await client.evaluate(
        state="state",
        questions={
            "first": {"type": "noul"},
            "second": {"type": "noul"},
        },
    )

    assert set(answers) == {"first", "second"}
    assert len(transport.calls) == 3


@pytest.mark.asyncio
async def test_generic_jev_client_reports_indivisible_oversized_question():
    client = JevClient(
        JevConfig(
            api_url="https://example.com/v1/systemone",
            api_key="secret",
            max_input_tokens=1024,
        ),
        client=FakeAsyncClient(FakeResponse({"answers": {}})),
    )

    with pytest.raises(JevPayloadTooLarge, match="oversized"):
        await client.evaluate(
            state={"message": "x" * 5000},
            questions={"only": {"type": "noul"}},
        )


@pytest.mark.asyncio
async def test_generic_jev_client_does_not_split_unrelated_422_error():
    transport = FakeAsyncClient(
        _status_error_response(422, body="question schema validation failed")
    )
    client = JevClient(
        JevConfig(
            api_url="https://example.com/v1/systemone",
            api_key="secret",
            max_input_tokens=100_000,
        ),
        client=transport,
    )

    with pytest.raises(JevError, match="request failed") as error:
        await client.evaluate(
            state="state",
            questions={
                "first": {"type": "noul"},
                "second": {"type": "noul"},
            },
        )

    assert not isinstance(error.value, JevPayloadTooLarge)
    assert len(transport.calls) == 1


@pytest.mark.asyncio
async def test_dag_decider_batches_questions_against_native_session_state():
    instance = _instance()
    answers = {
        "slot_0": {"type": "noul", "noul": 0.95},
        "slot_1": {"type": "noul", "noul": 0.05},
        "slot_2": {
            "type": "choice",
            "choice": "modify",
            "confidence": 0.9,
            "probabilities": {"cancel": 0.05, "modify": 0.9, "__default__": 0.05},
        },
    }
    jev = SimpleNamespace(evaluate=AsyncMock(return_value=answers))
    decider = ExperienceDagDecider(DagDeciderConfig(provider="jev"), evaluator=jev)
    state = [
        {"role": "system", "content": "Business policy"},
        {"role": "user", "content": "Please modify the reservation"},
    ]
    values = await decider.decide([instance], state=state)

    assert values == {
        instance.experience_uri: {
            "known": True,
            "eligible": False,
            "intent": "modify",
        }
    }
    call = jev.evaluate.await_args.kwargs
    _assert_state_preserved(call["state"], state)
    assert call["state"]["context"] == state[:1]
    assert len(call["questions"]) == 3
    assert call["questions"]["slot_0"]["type"] == "noul"
    assert call["questions"]["slot_2"]["type"] == "choice"
    assert "other" in call["questions"]["slot_2"]["criteria"]
    assert "__unknown__" in call["questions"]["slot_2"]["criteria"]
    assert all(
        "Cancel the reservation" not in question["instructions"]
        and "Explain why cancellation is unavailable" not in question["instructions"]
        and "Modify the reservation" not in question["instructions"]
        for question in call["questions"].values()
    )


@pytest.mark.asyncio
async def test_dag_decider_omits_uncertain_or_invalid_answers():
    instance = _instance()
    jev = SimpleNamespace(
        evaluate=AsyncMock(
            return_value={
                "slot_0": {"type": "noul", "noul": 0.5},
                "slot_1": {"type": "noul", "noul": "yes"},
                "slot_4": {
                    "type": "choice",
                    "choice": "invented",
                    "confidence": 1.0,
                },
            }
        )
    )
    decider = ExperienceDagDecider(DagDeciderConfig(provider="jev"), evaluator=jev)

    assert await decider.decide([instance], state=[{"role": "user", "content": "state"}]) == {}


@pytest.mark.asyncio
async def test_dag_decider_passes_tool_messages_without_summarizing():
    instance = _instance()
    jev = SimpleNamespace(evaluate=AsyncMock(return_value={}))
    decider = ExperienceDagDecider(DagDeciderConfig(provider="jev"), evaluator=jev)
    state = [{"role": "tool", "name": "cancel_reservation", "content": "Error: cannot cancel"}]
    await decider.decide([instance], state=state)
    _assert_state_preserved(jev.evaluate.await_args.kwargs["state"], state)


@pytest.mark.asyncio
async def test_decider_rechecks_previously_true_and_selected_conditions():
    instance = _instance()
    instance.merge_slot_values(
        {"known": True, "eligible": True, "intent": "cancel", "do_cancel": True}
    )
    instance.advance()
    assert instance.executed_nodes
    evaluator = SimpleNamespace(evaluate=AsyncMock(return_value={}))
    decider = ExperienceDagDecider(DagDeciderConfig(provider="jev"), evaluator)
    await decider.decide(
        [instance], state=[{"role": "user", "content": "A different current request"}]
    )
    payload = evaluator.evaluate.await_args.kwargs
    assert len(payload["questions"]) == 3
    assert "previous_slot_values" not in payload["state"]


@pytest.mark.asyncio
@pytest.mark.parametrize("provider", ["vlm", "jev"])
@pytest.mark.parametrize("join", ["any_of", "all_of"])
@pytest.mark.parametrize("b", [False, True])
async def test_join_is_not_a_model_question_or_external_fact(provider, join, b):
    op = "or" if join == "any_of" else "and"
    instance = DagInstance(
        experience_uri="experience:or",
        dag=Dag.from_content(
            compile_dag(f"""(set-info :applicability "Alternative conditions")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const a Kleene)
(set-info :check-a "A")
(declare-const b Kleene)
(set-info :check-b "B")
(define-fun either () Bool ({op} (= a KTrue) (= b KTrue)))
(declare-const _ack Bool)
(set-info :tell-r "Act")
(assert (! (=> either _ack) :named r))""")
        ),
    )
    answers = {
        "slot_0": {"type": "noul", "noul": 1.0},
        "slot_1": {"type": "noul", "noul": float(b)},
        "experience_0_relevance": {"type": "score", "score": 4.0},
    }
    if provider == "vlm":
        model = SimpleNamespace(
            get_completion_async=AsyncMock(return_value=json.dumps({"answers": answers}))
        )
        evaluator = LlmDagDecisionEvaluator(model)
    else:
        transport = FakeAsyncClient(FakeResponse({"answers": answers}))
        evaluator = JevClient(
            JevConfig(api_url="https://example.com/v1/systemone", api_key="offline"),
            client=transport,
        )
    result = await ExperienceDagDecider(
        config=DagDeciderConfig(provider=provider), evaluator=evaluator
    ).decide([instance], state=[], select_limit=1)
    assert result == {"experience:or": {"a": True, "b": b}}
    if provider == "vlm":
        model.get_completion_async.assert_awaited_once()
        payload = json.loads(model.get_completion_async.await_args.kwargs["messages"][1]["content"])
    else:
        assert len(transport.calls) == 1
        payload = transport.calls[0][1]
    assert set(payload["questions"]) == {"slot_0", "slot_1", "experience_0_relevance"}
    instance.merge_slot_values(result["experience:or"])
    assert [action.slot_name for action in instance.advance()[0]] == (
        ["r"] if join == "any_of" or b else []
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("transfer_score", [0.0, 0.5, 1.0])
async def test_negated_atomic_condition_is_combined_by_graph_branch(transfer_score):
    instance = DagInstance(
        experience_uri="experience:policy",
        dag=Dag.from_content(
            compile_dag("""(set-info :applicability "Policy question without transfer")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const transfer Kleene)
(set-info :check-transfer "The user explicitly requests a transfer")
(declare-const policy Kleene)
(set-info :check-policy "The user is asking a policy question")
(declare-const _ack Bool)
(set-info :tell-r "Answer the policy question")
(assert (! (=> (and (= transfer KFalse) (= policy KTrue)) _ack) :named r))""")
        ),
    )
    evaluator = SimpleNamespace(
        evaluate=AsyncMock(
            return_value={
                "slot_0": {"type": "noul", "noul": transfer_score},
                "slot_1": {"type": "noul", "noul": 1.0},
            }
        )
    )
    values = await ExperienceDagDecider(DagDeciderConfig(), evaluator).decide([instance], state=[])
    questions = evaluator.evaluate.await_args.kwargs["questions"]
    assert set(questions) == {"slot_0", "slot_1"}
    assert (
        "Question: The user explicitly requests a transfer" in questions["slot_0"]["instructions"]
    )
    assert "Question: The user is asking a policy question" in questions["slot_1"]["instructions"]
    instance.merge_slot_values(values["experience:policy"])
    assert [action.slot_name for action in instance.advance()[0]] == (
        ["r"] if transfer_score == 0.0 else []
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("backend", ["jev", "vlm"])
@pytest.mark.parametrize("source", ["check", "ask", "call"])
@pytest.mark.parametrize("value_type", ["boolean", "enum"])
async def test_value_semantics_reach_both_backends_once_per_information_question(
    backend, source, value_type
):
    """Inspect actual client payloads; this does not test live model judgment quality."""
    from openviking.service.experience_dag_decider import DAG_VALUE_RULES

    if source == "call":
        call_spec = json.dumps(
            {
                "tool_name": "lookup_booking",
                "param_suggest": "Use the current booking",
                "result_question": "Is it eligible?",
            }
        ).replace('"', '\\"')
        grounding = f'(set-info :call-value "{call_spec}")'
    elif source == "ask":
        grounding = '(set-info :ask-value "Do you confirm this cancellation?")'
    else:
        grounding = '(set-info :check-value "Is the current booking eligible?")'
    if value_type == "enum":
        smt_prog = (
            '(set-info :applicability "Verify the current decision")\n'
            "(declare-datatypes ((Elig 0)) (((yes) (no) (EligUnknown))))\n"
            '(set-info :choices-Elig "{\\"yes\\": \\"Confirmed eligibility\\", \\"no\\": \\"Confirmed ineligibility\\"}")\n'
            "(declare-const value Elig)\n"
            f"{grounding}\n"
            "(declare-const _ack Bool)\n"
            '(set-info :tell-note "Review the decision")\n'
            "(assert (! (=> (not (= value EligUnknown)) _ack) :named note))"
        )
    else:
        smt_prog = (
            '(set-info :applicability "Verify the current decision")\n'
            "(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))\n"
            "(declare-const value Kleene)\n"
            f"{grounding}\n"
            "(declare-const _ack Bool)\n"
            '(set-info :tell-note "Review the decision")\n'
            "(assert (! (=> (= value KTrue) _ack) :named note))"
        )
    instance = DagInstance(
        experience_uri="experience:typed",
        dag=Dag.from_content(compile_dag(smt_prog)),
    )
    state = [{"role": "user", "content": "I am considering cancellation, not confirming it yet."}]
    if backend == "jev":
        transport = FakeAsyncClient(FakeResponse({"answers": {}}))
        evaluator = JevClient(
            JevConfig(api_url="https://example.com/v1/systemone", api_key="offline"),
            client=transport,
        )
    else:
        model = SimpleNamespace(get_completion_async=AsyncMock(return_value='{"answers": {}}'))
        evaluator = LlmDagDecisionEvaluator(model)

    result = await ExperienceDagDecider(
        config=DagDeciderConfig(provider=backend), evaluator=evaluator
    ).decide([instance], state=state, select_limit=1)

    assert result == {}
    if backend == "jev":
        assert len(transport.calls) == 1
        payload = transport.calls[0][1]
    else:
        model.get_completion_async.assert_awaited_once()
        messages = model.get_completion_async.await_args.kwargs["messages"]
        payload = json.loads(messages[1]["content"])
        # The common questions now carry these rules, not a second system-prompt copy.
        assert DAG_VALUE_RULES not in messages[0]["content"]
    _assert_state_preserved(
        payload["state"], state
    )  # Evaluator rules must not be inserted as conversation facts.
    question = payload["questions"]["slot_0"]
    instruction = " ".join(question["instructions"].split())
    source_rules = {
        "check": "sufficient context is evidence of absence, not missing information.",
        "ask": "No clear answer means unknown.",
        "call": "A successful call does not make the value true.",
    }
    value_rules = {
        "boolean": "True and false are known values; unknown is neither.",
        "enum": "Never invent labels or turn missing evidence into a default choice.",
    }
    assert instruction.count(source_rules[source]) == 1
    assert instruction.count(value_rules[value_type]) == 1
    assert instruction.count(decision_prompts._EVIDENCE_RULES) == 1
    assert instruction.count(decision_prompts._NODE_VALUE_RULES) == 1
    assert all(rule not in instruction for kind, rule in source_rules.items() if kind != source)
    assert all(rule not in instruction for kind, rule in value_rules.items() if kind != value_type)
    assert DAG_VALUE_RULES not in question["instructions"]  # Do not repeat the full all-node guide.
    assert question["type"] == ("choice" if value_type == "enum" else "noul")
    criteria = question["criteria"]
    if value_type == "boolean" and source == "check":
        rule = decision_prompts._PENDING_EXECUTION_RULES["user"]
        assert all(
            text.count(rule) == 1 and text.endswith("\n" + rule) for text in criteria.values()
        )
        criteria = {key: text.removesuffix("\n" + rule) for key, text in criteria.items()}
    if value_type == "enum":
        assert criteria["yes"] == "Confirmed eligibility"
        assert "__unknown__" in criteria
    elif source == "check":
        assert criteria == {
            "true": "Is the current booking eligible?",
            "false": "It is not the case that: Is the current booking eligible?",
        }
    else:
        assert criteria["false"] == (
            "The boolean question is false under its evidence instructions."
        )
    relevance = payload["questions"]["experience_0_relevance"]
    assert relevance["type"] == "score"
    assert all(rule not in relevance["instructions"] for rule in value_rules.values())


def test_direct_slot_prompt_reuses_the_same_value_rules_without_duplicates():
    from openviking.service.experience_dag_decider import (
        _LLM_DECISION_PROMPT,
        _SOURCE_VALUE_RULES,
        _VALUE_TYPE_RULES,
        DAG_VALUE_RULES,
    )
    from openviking.service.experience_runtime import _SLOT_PROMPT

    assert _SLOT_PROMPT.count(DAG_VALUE_RULES) == 1
    for rule in [
        decision_prompts._EVIDENCE_RULES,
        decision_prompts._NODE_VALUE_RULES,
        *_SOURCE_VALUE_RULES.values(),
        *_VALUE_TYPE_RULES.values(),
    ]:
        assert _SLOT_PROMPT.count(rule) == 1
        # Typed requests carry it in each relevant question.
        assert rule not in _LLM_DECISION_PROMPT


@pytest.mark.asyncio
async def test_llm_and_jev_receive_identical_questions_and_map_answers_identically():
    """Transport parity only: mocked scores do not demonstrate judgment accuracy."""
    state = [
        {"role": "system", "content": "Only confirmed changes are allowed."},
        {"role": "user", "content": "I want to modify my booking, not cancel it."},
    ]
    answers = {
        "slot_0": {"type": "noul", "noul": 0.95},
        "slot_1": {"type": "noul", "noul": 0.05},
        "slot_2": {"type": "choice", "choice": "modify", "confidence": 0.9},
        "experience_0_relevance": {"type": "score", "score": 3.6},
    }
    model = SimpleNamespace(
        get_completion_async=AsyncMock(return_value=json.dumps({"answers": answers}))
    )
    transport = FakeAsyncClient(FakeResponse({"answers": answers}))
    evaluators = {
        "vlm": LlmDagDecisionEvaluator(model),
        "jev": JevClient(
            JevConfig(api_url="https://example.com/v1/systemone", api_key="offline"),
            client=transport,
        ),
    }
    results = {}
    for provider, evaluator in evaluators.items():
        results[provider] = await ExperienceDagDecider(
            config=DagDeciderConfig(provider=provider), evaluator=evaluator
        ).decide([_instance()], state=state, select_limit=1)

    model.get_completion_async.assert_awaited_once()
    assert len(transport.calls) == 1
    messages = model.get_completion_async.await_args.kwargs["messages"]
    assert json.loads(messages[1]["content"]) == transport.calls[0][1]
    _assert_state_preserved(transport.calls[0][1]["state"], state)
    assert (
        results["vlm"]
        == results["jev"]
        == {_instance().experience_uri: {"known": True, "eligible": False, "intent": "modify"}}
    )
