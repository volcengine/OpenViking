# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json
from pathlib import Path

import pytest


def test_resampling_qasper_replaces_previous_splits(tmp_path, monkeypatch):
    rag = Path(__file__).resolve().parents[2] / "benchmark/RAG"
    monkeypatch.syspath_prepend(str(rag / "scripts"))
    monkeypatch.syspath_prepend(str(rag))
    from sample_dataset import sample_dataset
    from src.adapters.qasper_adapter import QasperAdapter

    raw, out = tmp_path / "input", tmp_path / "output"
    raw.mkdir()
    for split in ("dev", "test"):
        filename = f"qasper-{split}-v0.3.json"
        answer = {"answers": [{"answer": {"yes_no": True}}], "question": "Ready?"}
        (raw / filename).write_text(json.dumps({split: {"qas": [answer]}}))

    assert sample_dataset("Qasper", raw, out)
    sentinel = out / "notes.txt"
    sentinel.write_text("keep")
    assert sample_dataset("Qasper", raw, out, num_docs=1)
    fresh = tmp_path / "fresh"
    assert sample_dataset("Qasper", raw, fresh, num_docs=1)
    assert {f.name: f.read_bytes() for f in out.glob("*.json")} == {
        f.name: f.read_bytes() for f in fresh.glob("*.json")
    }
    samples = QasperAdapter(str(out)).load_and_transform()
    assert len(samples) == 1 and len(samples[0].qa_pairs) == 1
    assert sentinel.read_text() == "keep"


def test_qasper_refuses_to_replace_source_splits(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "benchmark/RAG/scripts"))
    from sample_dataset import sample_qasper

    raw = tmp_path / "qasper-dev-v0.3.json"
    raw.write_text('{"paper": {"qas": []}}')
    before = raw.read_bytes()
    with pytest.raises(ValueError, match="input"):
        sample_qasper(tmp_path, tmp_path / ".", num_docs=0)
    assert raw.read_bytes() == before
