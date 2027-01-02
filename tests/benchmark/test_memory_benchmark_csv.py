"""Judge and report commands must be able to read their own long prompt column."""

import csv
import os
import subprocess
import sys
from pathlib import Path

import pytest


@pytest.mark.parametrize("suite", ["locomo", "longmemeval"])
@pytest.mark.parametrize(
    ("command", "expected"),
    [("judge", "All answers already graded"), ("stat_judge_result", "Accuracy: 50.00%")],
)
def test_read_completed_csv_with_long_prompt(tmp_path, suite, command, expected):
    path = tmp_path / "answers.csv"
    with path.open("w", encoding="utf-8", newline="") as output:
        writer = csv.writer(output)
        writer.writerow(["category", "result", "model_input_prompt"])
        for verdict in ("CORRECT", "WRONG"):
            writer.writerow(["1", verdict, "x" * 200_000])

    script = (
        Path(__file__).resolve().parents[2] / "benchmark" / suite / "openviking" / f"{command}.py"
    )
    args = (
        ["--token", "offline", "--base-url", "http://127.0.0.1:1/v1"] if command == "judge" else []
    )
    result = subprocess.run(
        [sys.executable, "-X", "utf8", str(script), "--input", str(path), *args],
        env={**os.environ, "USERPROFILE": str(tmp_path), "HOME": str(tmp_path)},
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=20,
    )
    assert result.returncode == 0, result.stderr
    assert expected in result.stdout
