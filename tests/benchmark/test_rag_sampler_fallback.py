# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json
from pathlib import Path


def test_stratified_document_fallback_matches_random(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "benchmark/RAG/scripts"))
    from sample_dataset import sample_docs_random, sample_docs_stratified

    documents = {"zero": {}, "two": {"x": ["a"], "y": ["b"]}, "one": {"y": ["c"]}}
    categories = {"x": [("two", "a")], "y": [("two", "b"), ("one", "c")]}
    counts = {"zero": 0, "two": 2, "one": 1}
    for seed in range(4):
        result = sample_docs_stratified(1, categories, documents, list(documents), seed)
        assert result == sample_docs_random(1, counts, list(documents), seed)
        assert len(result) == 1 and result[0] != "zero"


def test_small_qasper_sample_falls_back_within_selected_papers(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "benchmark/RAG/scripts"))
    from sample_dataset import sample_qasper

    qas = [
        {"answers": [{"answer": {"free_form_answer": "blue"}}]},
        {"answers": [{"answer": {"yes_no": False}}]},
        {"answers": [{"answer": {"unanswerable": True}}]},
    ]
    filename = "qasper-test-v0.3.json"
    (tmp_path / filename).write_text(json.dumps({"paper": {"qas": qas}}))
    sample_qasper(tmp_path, tmp_path / "random", 1, 1, seed=42, sample_mode="random")
    meta = sample_qasper(tmp_path, tmp_path / "strat", 1, 1, seed=42, sample_mode="stratified")
    result = (tmp_path / "strat" / filename).read_bytes()
    assert result == (tmp_path / "random" / filename).read_bytes()
    assert qas[-1] in json.loads(result)["paper"]["qas"]
    assert meta["sampled_total_qas"] == 1
