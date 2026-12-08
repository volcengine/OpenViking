"""SpreadsheetBench scoring.

Follows the official evaluation
(https://github.com/RUCKBReasoning/SpreadsheetBench/tree/main/evaluation): recalculate
the submitted workbook with LibreOffice, then compare the cell values of the answer
region with the golden workbook. Formats and styles are not compared.
"""

from __future__ import annotations

import datetime
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

import openpyxl
from openpyxl.utils import column_index_from_string, get_column_letter

from benchmark.spreadsheetbench.common.dataset import SpreadsheetTask
from benchmark.spreadsheetbench.common.recalc import recalc_workbook

_EXCEL_EPOCH = datetime.datetime(1899, 12, 30)
_GOLD_VALUE_RE = re.compile(r"\bgt=.*", re.DOTALL)
_MAX_REASON_CHARS = 500


def score_task(
    task: SpreadsheetTask,
    *,
    output_path: Path,
    solution_path: Path,
    timeout: int = 120,
) -> dict[str, Any]:
    """Score one finished rollout. ``reason`` may contain golden values; see redact_result()."""
    result: dict[str, Any] = {
        "reward": 0.0,
        "instruction_type": task.instruction_type,
        "answer_position": task.answer_position,
        "stage": "exec",
        "reason": "",
    }
    if not output_path.exists():
        if not solution_path.exists():
            result["reason"] = "no output file and no solution.py"
            return result
        error = _run_solution(solution_path, timeout=timeout)
        if error or not output_path.exists():
            result["reason"] = error or "solution.py did not create the output file"
            return result

    result["stage"] = "eval"
    recalc_error = recalc_workbook(output_path, timeout=timeout)
    if recalc_error:
        result["recalc_error"] = recalc_error
    try:
        result["reason"] = compare_workbooks(task.golden_path, output_path, task.answer_position)
    except Exception as exc:
        result["reason"] = f"evaluation error: {type(exc).__name__}: {exc}"
    result["reward"] = 0.0 if result["reason"] else 1.0
    return result


def redact_result(result: dict[str, Any]) -> dict[str, Any]:
    """Return the result without golden values, safe to use as a training signal."""
    reason = _GOLD_VALUE_RE.sub("comparison values withheld", str(result.get("reason") or ""))
    return {**result, "reason": reason[:_MAX_REASON_CHARS]}


def compare_workbooks(golden_path: Path, output_path: Path, answer_position: str) -> str:
    """Return the first mismatch in the answer region, or "" when every cell matches."""
    golden = openpyxl.load_workbook(golden_path, data_only=True)
    output = openpyxl.load_workbook(output_path, data_only=True)
    try:
        for target in answer_position.split(","):
            target = target.strip()
            if not target:
                continue
            if "!" in target:
                sheet, cell_range = target.split("!", 1)
            else:
                sheet, cell_range = golden.sheetnames[0], target
            sheet = sheet.strip().strip("'\"")
            if sheet not in output.sheetnames:
                return f"worksheet not found: {sheet}"
            for cell in _cell_names(cell_range.strip().strip("'\"")):
                expected, actual = golden[sheet][cell].value, output[sheet][cell].value
                if not _values_match(expected, actual):
                    return f"value@{sheet}!{cell}: gt={expected!r} pred={actual!r}"
        return ""
    finally:
        golden.close()
        output.close()


def _run_solution(solution_path: Path, *, timeout: int) -> str:
    try:
        process = subprocess.run(
            [sys.executable, str(solution_path)],
            cwd=solution_path.parent,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            errors="replace",
            timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        return f"solution.py timed out after {timeout}s"
    if process.returncode != 0:
        return (
            f"solution.py failed: {(process.stdout + process.stderr).strip()[-_MAX_REASON_CHARS:]}"
        )
    return ""


def _cell_names(cell_range: str) -> list[str]:
    if ":" not in cell_range:
        return [cell_range]
    (first_column, first_row), (last_column, last_row) = map(_cell_index, cell_range.split(":"))
    return [
        f"{get_column_letter(column)}{row}"
        for column in range(first_column, last_column + 1)
        for row in range(first_row, last_row + 1)
    ]


def _cell_index(cell: str) -> tuple[int, int]:
    # Like the official evaluator, whole-column ranges ("A:G") are not supported and raise.
    letters = "".join(char for char in cell if char.isalpha())
    digits = "".join(char for char in cell if char.isdigit())
    return column_index_from_string(letters), int(digits)


def _values_match(expected: Any, actual: Any) -> bool:
    expected, actual = _normalize(expected), _normalize(actual)
    if expected in ("", None) and actual in ("", None):
        return True
    return type(expected) is type(actual) and expected == actual


def _normalize(value: Any) -> Any:
    if isinstance(value, (int, float)):  # bool included
        return round(float(value), 2)
    if isinstance(value, datetime.time):
        return str(value)[:-3]
    if isinstance(value, datetime.datetime):
        delta = value - _EXCEL_EPOCH
        return round(delta.days + delta.seconds / 86400.0, 0)
    if isinstance(value, str):
        try:
            return round(float(value), 2)
        except ValueError:
            return value
    return value
