# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import importlib
import json
from pathlib import Path

import pytest
import yaml

RAG = Path(__file__).resolve().parents[2] / "benchmark" / "RAG"


@pytest.fixture
def dataset(tmp_path):
    pa = pytest.importorskip("pyarrow")
    pq = pytest.importorskip("pyarrow.parquet")
    (tmp_path / "data").mkdir()
    (tmp_path / "topics-qrels").mkdir()
    (tmp_path / "corpus").mkdir()
    (tmp_path / "topics-qrels/qrel_golds.txt").write_text("7 0 12 1\n7 0 99 0\n")
    (tmp_path / "topics-qrels/qrel_evidence.txt").write_text("7 0 14 1\n")
    evidence = {"docid": "14", "text": "held-out evidence"}
    row = {
        "query_id": "7",
        "query": "Which town?",
        "answer": "held-out answer",
        "evidence_docs": [evidence],
        "gold_docs": [{"docid": "12"}],
    }
    (tmp_path / "data/browsecomp_plus_decrypted.jsonl").write_text(json.dumps(row) + "\n")
    for shard, ids in enumerate([["12", "99"], ["14"]]):
        table = pa.table({"docid": ids, "text": [f"body {i}" for i in ids], "url": [""] * len(ids)})
        pq.write_table(table, tmp_path / "corpus" / f"{shard}.parquet")
    return tmp_path


@pytest.fixture
def adapter_type(monkeypatch):
    monkeypatch.syspath_prepend(str(RAG))
    cfg = yaml.safe_load((RAG / "config/browsecomp_plus_config.yaml").read_text())["adapter"]
    return getattr(importlib.import_module(cfg["module"]), cfg["class_name"])


def test_scope_and_prompt(dataset, adapter_type):
    full = adapter_type(str(dataset))
    reduced = adapter_type(str(dataset), corpus_mode="qrels")
    full_docs = full.data_prepare(dataset / "out")
    reduced_docs = reduced.data_prepare(dataset / "out")
    assert {doc.sample_id for doc in full_docs} == {"12", "14", "99"}
    assert {doc.sample_id for doc in reduced_docs} == {"12", "14"}
    assert Path(full_docs[0].doc_path).parent != Path(reduced_docs[0].doc_path).parent
    assert Path(full_docs[0].doc_path).read_text().strip() == "body 12"
    (sample,) = full.load_and_transform()
    (qa,) = sample.qa_pairs
    assert sample.sample_id == "7" and qa.gold_answers == ["held-out answer"]
    assert qa.evidence == ["held-out evidence"]
    assert qa.metadata == {
        "gold_docids": ["12"],
        "evidence_docids": ["14"],
        "qrel_docids": ["12", "14"],
    }
    prompt, _ = full.build_prompt(qa, ["only this retrieved passage"])
    assert "only this retrieved passage" in prompt and qa.question in prompt
    assert all(label not in prompt for label in ("held-out", "12", "14"))


def test_missing_inputs_fail_closed(dataset, adapter_type):
    reduced = adapter_type(str(dataset), corpus_mode="qrels")
    qrels = dataset / "topics-qrels"
    (qrels / "qrel_golds.txt").write_text("7 0 100 1\n")
    with pytest.raises(ValueError, match="missing"):
        reduced.data_prepare(dataset / "out")
    for f in qrels.iterdir():
        f.unlink()
    with pytest.raises(ValueError, match="positive judgments"):
        reduced.data_prepare(dataset / "out")
    (dataset / "corpus").rename(dataset / "other")
    with pytest.raises(FileNotFoundError, match="corpus"):
        adapter_type(str(dataset)).data_prepare(dataset / "out")


def test_run_generation_and_evaluation(dataset, monkeypatch):
    """Exercise the real CLI and pipeline with local stand-ins for OV and the LLM."""
    pytest.importorskip("langchain_openai")
    monkeypatch.syspath_prepend(str(RAG))
    import sys
    from types import SimpleNamespace

    runner = importlib.import_module("run")
    pipeline = importlib.import_module("src.pipeline")
    cfg = yaml.safe_load((RAG / "config/browsecomp_plus_config.yaml").read_text())
    cfg["adapter"]["options"]["corpus_mode"] = "qrels"
    cfg["paths"].update(
        dataset_path=str(dataset),
        doc_output_dir=str(dataset / "prepared"),
        output_dir=str(dataset / "{corpus_mode}"),
        log_file=str(dataset / "test.log"),
    )
    config_path = dataset / "config.yaml"
    config_path.write_text(yaml.safe_dump(cfg))
    indexed = []

    def ingest(docs, **kwargs):
        assert kwargs["ingest_mode"] == "batched_directory"
        assert kwargs["batch_options"]["max_files"] == 128
        indexed.extend(doc.sample_id for doc in docs)
        return {"time": 0, "input_tokens": 0, "output_tokens": 0}

    def generate(prompt):
        assert "body 12" in prompt and "held-out" not in prompt
        return "example prediction"

    def grade(client, model, question, golds, candidate, dataset_name):
        assert question == "Which town?" and golds == ["held-out answer"]
        assert candidate == "example prediction" and dataset_name == "BrowseCompPlus"
        return {"score": 0, "reasoning": "different answer", "prompt_type": "test"}

    db = SimpleNamespace(
        ingest=ingest,
        count_tokens=len,
        read_resource=lambda uri: "body 12",
        retrieve=lambda query, topk: {"resources": [{"uri": "viking://resources/12.md"}]},
    )
    monkeypatch.setattr(runner, "VikingStoreWrapper", lambda: db)
    monkeypatch.setattr(
        runner, "LLMClientWrapper", lambda **kw: SimpleNamespace(generate=generate, llm=None)
    )
    monkeypatch.setattr(pipeline, "llm_grader", grade)
    for step in ("gen", "eval"):
        monkeypatch.setattr(sys, "argv", ["run.py", "--config", str(config_path), "--step", step])
        runner.main()
    assert set(indexed) == {"12", "14"}
    (result,) = json.loads((dataset / "qrels/qa_eval_detailed_results.json").read_text())["results"]
    assert (
        result["sample_id"] == "7" and result["llm_evaluation"]["reasoning"] == "different answer"
    )


def test_batched_ingestion_bounds_and_coverage(dataset, adapter_type):
    import threading
    import zipfile

    from core.batch_ingest import ingest_batches

    docs = adapter_type(str(dataset)).data_prepare(dataset / "out")
    barrier = threading.Barrier(2, timeout=10)
    uploads = {}

    class Client:
        def add_resource(self, path, to, wait, options):
            assert not wait
            with zipfile.ZipFile(path) as archive:
                uploads[to] = {name: archive.read(name) for name in archive.namelist()}
            if to.endswith(("00000", "00001")):
                barrier.wait()
            return {"task_id": to}

        def get_task(self, task):
            return {
                "status": "completed",
                "result": {"telemetry": {"summary": {"tokens": {"llm": {"input": 1}}}}},
            }

    # A byte limit admits one file per batch even though the file limit is two.
    limit = max(Path(d.doc_path).stat().st_size for d in docs)
    stats = ingest_batches(Client(), docs, 2, max_files=2, max_bytes=limit)
    assert stats["input_tokens"] == len(uploads) == 3
    assert {name: data for members in uploads.values() for name, data in members.items()} == {
        Path(d.doc_path).name: Path(d.doc_path).read_bytes() for d in docs
    }
    with pytest.raises(ValueError, match="exceeds the batch byte limit"):
        ingest_batches(Client(), docs, 1, max_bytes=1)


@pytest.mark.parametrize(
    "terminal", [{"status": "failed", "error": "parse failed"}, {"status": "cancelled"}]
)
def test_batch_task_failure_stops_admission(dataset, adapter_type, terminal):
    from core.batch_ingest import ingest_batches

    docs = adapter_type(str(dataset)).data_prepare(dataset / "out")
    submitted = []

    class Client:
        def add_resource(self, path, to, **kwargs):
            submitted.append(to)
            return {"task_id": "failure-1"}

        def get_task(self, task):
            return terminal

    with pytest.raises(RuntimeError, match="failure-1"):
        ingest_batches(Client(), docs, 1, max_files=1)
    assert len(submitted) == 1


def test_batch_timeout_reports_task_id_without_resubmitting(dataset, adapter_type, monkeypatch):
    from types import SimpleNamespace

    from core import batch_ingest

    docs = adapter_type(str(dataset)).data_prepare(dataset / "out")
    submitted = []
    clock = iter([0, 0, 2])
    monkeypatch.setattr(batch_ingest, "time", SimpleNamespace(monotonic=lambda: next(clock)))

    class Client:
        def add_resource(self, path, to, **kwargs):
            submitted.append(to)
            return {"task_id": "slow-task"}

        def get_task(self, task):
            return {"status": "running"}

    with pytest.raises(TimeoutError, match="slow-task"):
        batch_ingest.ingest_batches(Client(), docs, 1, max_files=1, task_timeout=1)
    assert len(submitted) == 1
