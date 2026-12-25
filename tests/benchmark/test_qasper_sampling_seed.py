# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest


@pytest.mark.parametrize("cap", [[], ["--num-docs", "12"]])
def test_qasper_seed_reproduces_mixed_annotations_across_processes(tmp_path, cap):
    script = Path(__file__).resolve().parents[2] / "benchmark/RAG/scripts/sample_dataset.py"
    raw = tmp_path / "raw" / "Qasper"
    raw.mkdir(parents=True)
    answers = [{"extractive_spans": ["blue"]}, {"free_form_answer": "blue"}, {"yes_no": True}]
    papers = {}
    for i in range(18):
        types = [[i % 3], [(i + 1) % 3], [i % 3, (i + 1) % 3], [0, 1, 2]]
        papers[str(i)] = {
            "qas": [
                {"question_id": f"{i}:{j}", "answers": [{"answer": answers[t]} for t in group]}
                for j, group in enumerate(types)
            ]
        }
    filename = "qasper-test-v0.3.json"
    (raw / filename).write_text(json.dumps(papers))
    outputs = []
    for hash_seed in (1, 2, 5, 6):
        out = tmp_path / str(hash_seed)
        subprocess.run(
            [
                sys.executable,
                str(script),
                "--dataset",
                "Qasper",
                "-i",
                str(raw.parent),
                "-o",
                str(out),
                "--sample-size",
                "12",
                "--seed",
                "42",
                *cap,
            ],
            env={**os.environ, "PYTHONHASHSEED": str(hash_seed)},
            capture_output=True,
            check=True,
        )
        output = json.loads((out / "Qasper" / filename).read_text())
        ids = {qa["question_id"] for paper in output.values() for qa in paper["qas"]}
        assert ids
        outputs.append(ids)
    assert all(ids == outputs[0] for ids in outputs[1:])
