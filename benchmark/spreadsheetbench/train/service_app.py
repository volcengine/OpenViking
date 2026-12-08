#!/usr/bin/env python3
"""HTTP service exposing SpreadsheetBench cases and rollout execution."""

# ruff: noqa: E402

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path
from typing import Any

import uvicorn

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from benchmark.spreadsheetbench.common.dataset import resolve_data_root
from benchmark.spreadsheetbench.common.recalc import find_soffice
from benchmark.spreadsheetbench.train.case_loader import SpreadsheetBenchCaseLoader
from benchmark.spreadsheetbench.train.rollout_executor_vikingbot import (
    EXPERIENCE_MODES,
    VikingBotSpreadsheetBenchRolloutExecutor,
)
from openviking.session.train.components.dataset_service import create_dataset_service_app

DEFAULT_MAX_ROLLOUT_CONCURRENCY = 40


def create_app(
    *,
    work_root: str | Path,
    data_root: str | None = None,
    config_path: str | None = None,
    experience_mode: str = "push",
    max_rollout_concurrency: int = DEFAULT_MAX_ROLLOUT_CONCURRENCY,
):
    resolved_data_root = str(resolve_data_root(data_root))
    resolved_work_root = Path(work_root).expanduser().resolve()
    if experience_mode not in EXPERIENCE_MODES:
        raise ValueError(f"experience_mode must be one of {EXPERIENCE_MODES}")

    def make_case_loader(
        dataset: str,
        domain: str,
        split: str,
        filters: dict[str, Any],
    ) -> SpreadsheetBenchCaseLoader:
        if dataset != "spreadsheetbench":
            raise ValueError(f"Unsupported dataset: {dataset}")
        return SpreadsheetBenchCaseLoader(
            domain=domain,
            split=split,
            data_root=resolved_data_root,
            task_indices=filters.get("task_indices"),
        )

    def make_rollout_executor(options: dict[str, Any]) -> VikingBotSpreadsheetBenchRolloutExecutor:
        return VikingBotSpreadsheetBenchRolloutExecutor(
            work_root=resolved_work_root,
            data_root=resolved_data_root,
            config_path=config_path,
            experience_mode=experience_mode,
            max_iterations=int(options.get("max_iterations") or 30),
        )

    return create_dataset_service_app(
        service_name="spreadsheetbench",
        make_case_loader=make_case_loader,
        make_rollout_executor=make_rollout_executor,
        max_rollout_concurrency=max_rollout_concurrency,
        rollout_thread_workers=max_rollout_concurrency,
    )


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Start SpreadsheetBench rollout HTTP service")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=1964)
    parser.add_argument("--data-root", default=None, help="Dataset root (default: SSB_DATA_ROOT)")
    parser.add_argument("--work-root", required=True, help="Directory for agent work files")
    parser.add_argument("--config", default=os.getenv("OPENVIKING_CONFIG_FILE"))
    parser.add_argument("--experience-mode", choices=EXPERIENCE_MODES, default="push")
    parser.add_argument(
        "--max-rollout-concurrency", type=int, default=DEFAULT_MAX_ROLLOUT_CONCURRENCY
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    if find_soffice() is None:
        # Without it, formula answers would silently be scored as wrong.
        raise SystemExit("LibreOffice (soffice) not found. Install it or set SSB_SOFFICE_BIN.")

    from loguru import logger as loguru_logger

    loguru_logger.remove()
    loguru_logger.add(sys.stderr, level="WARNING")

    app = create_app(
        work_root=args.work_root,
        data_root=args.data_root,
        config_path=args.config,
        experience_mode=args.experience_mode,
        max_rollout_concurrency=args.max_rollout_concurrency,
    )
    uvicorn.run(app, host=args.host, port=args.port, access_log=False, log_level="warning")


if __name__ == "__main__":
    main()
