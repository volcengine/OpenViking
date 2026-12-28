# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import pytest

from benchmark.RAG.src.core.metrics import MetricsCalculator


@pytest.mark.parametrize("answer", ["Nonetheless, sales rose.", "The account is nonexistent."])
def test_refusal_does_not_match_part_of_a_word(answer):
    assert not MetricsCalculator.check_refusal(answer)


@pytest.mark.parametrize("answer", ["None.", "The answer is UNKNOWN.", "It is not mentioned."])
def test_refusal_matches_complete_phrases(answer):
    assert MetricsCalculator.check_refusal(answer)
