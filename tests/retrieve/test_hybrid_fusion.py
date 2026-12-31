# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for hybrid (ANN + full-text) candidate fusion."""

import math

import pytest

from openviking.retrieve.hybrid_fusion import RRF_K, fuse_hybrid_candidates


def _doc(uri, score, **extra):
    return {"uri": uri, "_score": score, **extra}


def test_shared_top_rank_scores_one_and_single_modality_top_scores_half():
    fused = fuse_hybrid_candidates(
        [_doc("viking://resources/a.md", 0.9, abstract="semantic a")],
        [
            _doc("viking://resources/a.md", 2.5, abstract="keyword a"),
            _doc("viking://resources/b.md", 2.0, abstract="keyword b"),
        ],
    )

    assert [doc["uri"] for doc in fused] == [
        "viking://resources/a.md",
        "viking://resources/b.md",
    ]
    assert fused[0]["_score"] == pytest.approx(1.0)
    assert fused[1]["_score"] == pytest.approx((RRF_K + 1) / (RRF_K + 2) / 2)


def test_top_in_one_modality_scores_half_when_both_modalities_active():
    fused = fuse_hybrid_candidates(
        [_doc("viking://resources/a.md", 0.9)],
        [_doc("viking://resources/b.md", 2.5)],
    )

    assert {doc["uri"]: doc["_score"] for doc in fused} == {
        "viking://resources/a.md": pytest.approx(0.5),
        "viking://resources/b.md": pytest.approx(0.5),
    }
    assert [doc["uri"] for doc in fused] == [
        "viking://resources/a.md",
        "viking://resources/b.md",
    ]


def test_single_active_modality_keeps_full_scale():
    fused = fuse_hybrid_candidates(
        [_doc("viking://resources/a.md", 0.9), _doc("viking://resources/b.md", 0.8)],
        [],
    )

    assert [doc["_score"] for doc in fused] == [
        pytest.approx(1.0),
        pytest.approx((RRF_K + 1) / (RRF_K + 2)),
    ]


def test_dedupe_within_modality_keeps_best_score_and_does_not_consume_rank():
    fused = fuse_hybrid_candidates(
        [
            _doc("viking://resources/a.md", 0.2),
            _doc("viking://resources/a.md", 0.9),
            _doc("viking://resources/b.md", 0.8),
        ],
        [],
    )

    assert [doc["uri"] for doc in fused] == [
        "viking://resources/a.md",
        "viking://resources/b.md",
    ]
    assert [doc["_score"] for doc in fused] == [
        pytest.approx(1.0),
        pytest.approx((RRF_K + 1) / (RRF_K + 2)),
    ]


def test_shared_uri_keeps_semantic_fields_fills_missing_and_does_not_mutate_inputs():
    semantic = _doc(
        "viking://resources/a.md",
        0.9,
        abstract="semantic",
        _origin_score=0.7,
        _time_score=0.8,
    )
    keyword = _doc("viking://resources/a.md", 2.5, abstract="keyword", extra="from-keyword")
    fused = fuse_hybrid_candidates([semantic], [keyword])

    assert len(fused) == 1
    assert fused[0]["abstract"] == "semantic"
    assert fused[0]["_origin_score"] == 0.7
    assert fused[0]["_time_score"] == 0.8
    assert fused[0]["extra"] == "from-keyword"
    assert fused[0]["_score"] == pytest.approx(1.0)
    assert semantic["_score"] == 0.9
    assert keyword["_score"] == 2.5


def test_invalid_uris_are_skipped_and_non_finite_scores_are_coerced():
    fused = fuse_hybrid_candidates(
        [
            {"uri": "", "_score": 0.9},
            {"uri": None, "_score": 0.8},
            _doc("viking://resources/a.md", math.nan),
            _doc("viking://resources/b.md", 0.5),
        ],
        [],
    )

    assert [doc["uri"] for doc in fused] == [
        "viking://resources/b.md",
        "viking://resources/a.md",
    ]
    assert [doc["_score"] for doc in fused] == [
        pytest.approx(1.0),
        pytest.approx((RRF_K + 1) / (RRF_K + 2)),
    ]


def test_empty_inputs_return_empty():
    assert fuse_hybrid_candidates([], []) == []


def test_ties_break_by_uri():
    fused = fuse_hybrid_candidates(
        [_doc("viking://resources/z.md", 0.9), _doc("viking://resources/a.md", 0.9)],
        [],
    )
    assert [doc["uri"] for doc in fused] == [
        "viking://resources/a.md",
        "viking://resources/z.md",
    ]
