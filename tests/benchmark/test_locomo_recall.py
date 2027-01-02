import json
from pathlib import Path

from benchmark.RAG.src.adapters.locomo_adapter import LocomoAdapter
from benchmark.RAG.src.core.metrics import MetricsCalculator


def test_recall_distinguishes_dialogue_ids_with_a_shared_prefix(tmp_path):
    dataset = {
        "sample_id": "chat",
        "conversation": {"session_1": [{"dia_id": "D1:10", "text": "We visited Rome."}]},
        "qa": [{"question": "Where?", "evidence": ["D1:1", "D1:10"]}],
    }
    path = tmp_path / "chat.json"
    path.write_text(json.dumps(dataset))
    adapter = LocomoAdapter(str(path))
    (doc,) = adapter.data_prepare(str(tmp_path / "docs"))
    (sample,) = adapter.load_and_transform()
    retrieved = [Path(doc.doc_path).read_text()]

    assert MetricsCalculator.check_recall(retrieved, ["D1:10"]) == 1.0
    assert MetricsCalculator.check_recall(retrieved, ["D1:1"]) == 0.0
    assert MetricsCalculator.check_recall(retrieved, sample.qa_pairs[0].evidence) == 0.5
