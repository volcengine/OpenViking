#!/usr/bin/env python3
"""Dispatcher for the document-understanding benchmark.

Usage:
    python run.py URL                                            # parse a single URL
    python run.py parse URL_OR_MANIFEST [OUT_DIR] [--concurrency N]
    python run.py score {omni|clean|digital|real} MARKDOWN_DIR
"""

from __future__ import annotations

import runpy
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SCRIPTS = ROOT / "scripts"


def _run(script: str, argv: list[str]) -> None:
    sys.argv = [script, *argv]
    sys.path.insert(0, str(SCRIPTS))
    runpy.run_path(str(SCRIPTS / script), run_name="__main__")


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__)
        return 1
    first = sys.argv[1]
    rest = sys.argv[2:]
    if first.startswith(("http://", "https://")):
        _run("parse.py", sys.argv[1:])
    elif first == "parse":
        _run("parse.py", rest)
    elif first == "score":
        _run("score.py", rest)
    else:
        print(__doc__)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
