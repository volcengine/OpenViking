"""A failed judge call is not a negative verdict on the candidate answer."""

import asyncio
import csv
import importlib
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest


@pytest.mark.parametrize("suite", ["locomo", "longmemeval"])
def test_rerun_only_rows_without_a_verdict(tmp_path, monkeypatch, suite):
    judge = importlib.import_module(f"benchmark.{suite}.openviking.judge")
    answers = tmp_path / "answers.csv"
    with answers.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(["question", "answer", "response", "category", "result"])
        for question in ("correct", "wrong", "api error", "unreadable"):
            writer.writerow([question, "gold", "response", "1", ""])

    def completion(content):
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=content))])

    correct = completion('{"label": "CORRECT", "is_correct": "CORRECT"}')
    wrong = completion('{"label": "WRONG", "is_correct": "WRONG"}')
    create = AsyncMock(
        side_effect=[correct, wrong, RuntimeError("unavailable"), completion("undecided")]
    )
    client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
    monkeypatch.setattr(judge, "create_llm_client", lambda *args, **kwargs: client)
    monkeypatch.setattr(
        sys, "argv", ["judge", "--input", str(answers), "--token", "unused", "--parallel", "1"]
    )

    with pytest.raises(SystemExit) as incomplete:
        asyncio.run(judge.main())
    assert incomplete.value.code == 1
    rows, _ = judge.load_answers(str(answers))
    assert [row["result"] for row in rows] == ["CORRECT", "WRONG", "", ""]
    assert rows[2]["reasoning"].startswith("[API ERROR]")
    assert rows[3]["reasoning"].startswith("[PARSE ERROR]")

    create.side_effect = [correct, wrong]
    asyncio.run(judge.main())
    rows, _ = judge.load_answers(str(answers))
    assert [row["result"] for row in rows] == ["CORRECT", "WRONG", "CORRECT", "WRONG"]
    asyncio.run(judge.main())
    assert create.await_count == 6
