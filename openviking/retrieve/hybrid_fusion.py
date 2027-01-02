# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Hybrid (ANN + full-text) candidate fusion."""

from typing import Any, Dict, List, Mapping, Sequence

from openviking.retrieve.rerank_scoring import finite_score

RRF_K = 60


def _ranked_by_uri(results: Sequence[Mapping[str, Any]]) -> List[tuple[str, Dict[str, Any]]]:
    """Dedupe one modality by URI, keeping the best score, then rank deterministically."""
    best_by_uri: Dict[str, Dict[str, Any]] = {}
    for result in results:
        uri = result.get("uri")
        if not isinstance(uri, str) or not uri:
            continue
        score = finite_score(result.get("_score", 0.0))
        previous = best_by_uri.get(uri)
        if previous is None or score > previous["_score"]:
            best_by_uri[uri] = {**result, "_score": score}
    return sorted(best_by_uri.items(), key=lambda item: (-item[1]["_score"], item[0]))


def fuse_hybrid_candidates(
    semantic_results: Sequence[Mapping[str, Any]],
    keyword_results: Sequence[Mapping[str, Any]],
    *,
    rrf_k: int = RRF_K,
) -> List[Dict[str, Any]]:
    """Fuse ANN and full-text results with normalized reciprocal rank fusion.

    Each active modality contributes ``(rrf_k + 1) / (rrf_k + rank) / active_modalities``
    (ranks are 1-based after per-modality URI dedupe). Scores stay in ``(0, 1]``:
    top in both modalities = 1.0, top in one of two active modalities = 0.5.
    """
    ranked_lists = [_ranked_by_uri(semantic_results), _ranked_by_uri(keyword_results)]
    active = [ranked for ranked in ranked_lists if ranked]
    if not active:
        return []

    semantic_by_uri = dict(ranked_lists[0])
    keyword_by_uri = dict(ranked_lists[1])
    fused: Dict[str, Dict[str, Any]] = {}
    for ranked in active:
        for rank, (uri, record) in enumerate(ranked, start=1):
            contribution = (rrf_k + 1) / (rrf_k + rank) / len(active)
            if uri not in fused:
                if uri in semantic_by_uri:
                    base = {**keyword_by_uri.get(uri, {}), **semantic_by_uri[uri]}
                else:
                    base = dict(record)
                fused[uri] = {**base, "_score": contribution}
            else:
                fused[uri]["_score"] += contribution

    return sorted(fused.values(), key=lambda doc: (-doc["_score"], doc["uri"]))
