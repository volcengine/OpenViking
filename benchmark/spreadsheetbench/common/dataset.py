"""SpreadsheetBench Verified-400 dataset access."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

BENCHMARK_DIR = Path(__file__).resolve().parents[1]
DEFAULT_DATA_ROOT = BENCHMARK_DIR / ".generated" / "spreadsheetbench_verified_400"


@dataclass(frozen=True, slots=True)
class SpreadsheetTask:
    task_id: str
    instruction: str
    instruction_type: str
    answer_position: str
    input_path: Path
    golden_path: Path


def resolve_data_root(data_root: str | Path | None = None) -> Path:
    root = Path(data_root or os.getenv("SSB_DATA_ROOT") or DEFAULT_DATA_ROOT).expanduser().resolve()
    if not (root / "dataset.json").is_file():
        raise RuntimeError(
            f"SpreadsheetBench data not found under {root}. "
            "Run benchmark/spreadsheetbench/setup_env.sh or set SSB_DATA_ROOT."
        )
    return root


def load_split(split: str) -> list[str]:
    """Return the task ids of one split, in the fixed order used for task indices."""
    splits = json.loads((BENCHMARK_DIR / "split_tasks.json").read_text(encoding="utf-8"))
    return list(splits.get(split, []))


def load_task(task_id: str, data_root: str | Path | None = None) -> SpreadsheetTask:
    root = resolve_data_root(data_root)
    try:
        record = _records(root)[task_id]
    except KeyError as exc:
        raise ValueError(f"SpreadsheetBench task not found: {task_id}") from exc
    answer_position = record.get("answer_position") or ""
    answer_sheet = record.get("answer_sheet") or ""
    if answer_position and answer_sheet and "!" not in answer_position:
        answer_position = f"{answer_sheet}!{answer_position}"
    input_path, golden_path = _workbooks(root / record["spreadsheet_path"])
    return SpreadsheetTask(
        task_id=task_id,
        instruction=record.get("instruction") or "",
        instruction_type=record.get("instruction_type") or "",
        answer_position=answer_position,
        input_path=input_path,
        golden_path=golden_path,
    )


@lru_cache(maxsize=4)
def _records(root: Path) -> dict[str, dict]:
    records = json.loads((root / "dataset.json").read_text(encoding="utf-8"))
    return {str(record["id"]): record for record in records}


def _workbooks(task_dir: Path) -> tuple[Path, Path]:
    # Verified-400 ships one workbook pair per task, named 1_<id>_init/golden.xlsx or
    # initial/golden.xlsx. The ids are not matched: task 42930 ships 1_43930_golden.xlsx.
    inputs = sorted([*task_dir.glob("*_init.xlsx"), *task_dir.glob("initial.xlsx")])
    goldens = sorted([*task_dir.glob("*_golden.xlsx"), *task_dir.glob("golden.xlsx")])
    if len(inputs) != 1 or len(goldens) != 1:
        raise RuntimeError(f"expected one input/golden workbook pair under {task_dir}")
    return inputs[0], goldens[0]
