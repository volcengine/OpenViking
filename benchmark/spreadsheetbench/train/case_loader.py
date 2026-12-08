#!/usr/bin/env python3
"""SpreadsheetBench CaseLoader for OpenViking batch policy training."""

from __future__ import annotations

from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Any

from benchmark.spreadsheetbench.common.dataset import load_split, load_task
from openviking.session.train import Case, Rubric, RubricCriterion


@dataclass(slots=True)
class SpreadsheetBenchCaseLoader:
    """Load SpreadsheetBench split tasks as train-domain Cases."""

    domain: str
    split: str
    batch_size: int | None = None
    data_root: str | None = None
    task_indices: list[int] | None = None

    async def batches(self, context: Any = None) -> AsyncIterator[list[Case]]:
        del context
        cases = self.load_cases()
        size = self.batch_size or 1
        if size <= 0:
            raise ValueError("batch_size must be > 0")
        for start in range(0, len(cases), size):
            yield cases[start : start + size]

    def load_cases(self) -> list[Case]:
        task_ids = list(enumerate(load_split(self.split)))
        if self.task_indices is not None:
            for index in self.task_indices:
                if not 0 <= index < len(task_ids):
                    raise ValueError(
                        f"task index out of range for split {self.split!r}: {index} "
                        f"(size={len(task_ids)})"
                    )
            task_ids = [task_ids[index] for index in self.task_indices]
        return [self._case_from_task(task_no, task_id) for task_no, task_id in task_ids]

    def _case_from_task(self, task_no: int, task_id: str) -> Case:
        task = load_task(task_id, self.data_root)
        name = f"ssb_{self.split}_{task_no}"
        return Case(
            name=name,
            task_signature=f"spreadsheetbench:{self.split}:{task_id}",
            input={
                "domain": self.domain,
                "split": self.split,
                "data_split": f"{self.domain}_{self.split}",
                "task_no": task_no,
                "task_id": task_id,
                "user_query": task.instruction,
            },
            rubric=Rubric(
                name=f"{name}_rubric",
                description=(
                    "The workbook written by the submitted solution.py must reproduce the "
                    "expected answer region."
                ),
                criteria=[
                    RubricCriterion(
                        name="ssb_hard",
                        description="Every cell of the answer region matches the golden workbook.",
                        required=True,
                        weight=1.0,
                    )
                ],
            ),
            metadata={"source": "spreadsheetbench", "domain": self.domain, "split": self.split},
        )
