# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Diagnostics for rule compiler answers."""

import re
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any


@dataclass(frozen=True)
class PlanProblem:
    index: int | None
    rule: str
    kind: str
    detail: str
    field: str = ""
    position: int = 0


def describe_problems(problems: Sequence[PlanProblem]) -> str:
    lines = []
    for problem in problems[:100]:
        place = "full answer" if problem.index is None else f"mutation {problem.index}"
        if problem.rule:
            place += f' "{problem.rule[:72]}"'
        lines.append(f"{place}: {problem.detail[:300]}")
    if len(problems) > 100:
        lines.append(f"{len(problems) - 100} more problems")
    return "\n".join(lines)


def suggest_source_quote(quote: str, texts: Sequence[str]) -> str | None:
    """Find probable source text for a wrong quote. Never accept it as evidence."""
    words = quote.split()
    if not words:
        return None
    marks = r"[*_`]{0,3}"
    pattern = r"\s+(?!\s)".join(
        marks + marks.join(re.escape(part) for part in re.findall(r"\w+|[^\w\s]", word)) + marks
        for word in words
    )
    left = r"(?<![\w*_`])" if re.match(r"[\w*_`]", words[0]) else ""
    right = r"(?![\w*_`])" if re.search(r"[\w*_`]$", words[-1]) else ""
    pattern = re.compile(rf"(?={left}({pattern}){right})")
    found = [m[1] for text in texts for m in pattern.finditer(text)]
    return found[0] if len(set(found)) == 1 else None


@dataclass
class CompileCorrections:
    attempts: list[dict[str, Any]] = field(default_factory=list)
    corrected_quotes: list[dict[str, Any]] = field(default_factory=list)

    def add_attempt(
        self,
        *,
        batch: int,
        attempt: int,
        mode: str,
        seconds: float,
        response_chars: int,
        problems: Sequence[PlanProblem] = (),
        changes: Sequence[dict[str, Any]] = (),
        error_type: str | None = None,
    ) -> None:
        row = {
            "batch": batch,
            "attempt": attempt,
            "mode": mode,
            "seconds": seconds,
            "response_chars": response_chars,
            "problems": [
                {"index": problem.index, "rule": problem.rule, "kind": problem.kind}
                for problem in problems
            ],
        }
        if error_type is not None:
            row["error_type"] = error_type
        self.attempts.append(row)
        self.corrected_quotes.extend(
            {"batch": batch, "attempt": attempt, **change} for change in changes
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "model_calls": len(self.attempts),
            "attempts": list(self.attempts),
            "corrected_quotes": list(self.corrected_quotes),
        }
