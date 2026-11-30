# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Where the official MATLAB example corpus lives.

The corpus is not part of this repository: it holds models, figures and packages
copied from a MATLAB installation and from official example projects, so it sits
in the private ``openviking-engineering-resources`` repository under
``matlab/simulink/tests/matlab-repos``. Set ``OPENVIKING_MATLAB_FIXTURES`` to that
directory to run the tests that read it; without it those tests skip.
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest

CORPUS_ENV = "OPENVIKING_MATLAB_FIXTURES"
_configured = os.environ.get(CORPUS_ENV, "").strip()

# A path that cannot exist, so module-level joins still work and the markers skip.
_UNSET = Path("__matlab_fixtures_not_configured__")
CORPUS: Path = Path(_configured) if _configured else _UNSET
SAMPLE: Path = CORPUS / "matlab-ingest-fixture"
GT_FIXTURES: Path = CORPUS / "fig_gt"

needs_sample = pytest.mark.skipif(
    not SAMPLE.is_dir(),
    reason=f"official MATLAB example corpus is not in the repository; set {CORPUS_ENV}",
)
needs_figure_corpus = pytest.mark.skipif(
    not SAMPLE.is_dir() or not GT_FIXTURES.is_dir(),
    reason=f"official MATLAB example corpus is not in the repository; set {CORPUS_ENV}",
)
