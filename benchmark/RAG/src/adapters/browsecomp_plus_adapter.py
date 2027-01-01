# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""BrowseComp-Plus questions and fixed-corpus retrieval benchmark."""

import json
import re
from collections import defaultdict
from pathlib import Path

from .base import BaseAdapter, StandardDoc, StandardQA, StandardSample


class BrowseCompPlusAdapter(BaseAdapter):
    def __init__(self, raw_file_path: str, corpus_mode: str = "full"):
        super().__init__(raw_file_path)
        if corpus_mode not in {"full", "qrels"}:
            raise ValueError("corpus_mode must be 'full' or 'qrels'")
        self.corpus_mode = corpus_mode
        self.root = Path(raw_file_path)
        self.questions = self.root / "data" / "browsecomp_plus_decrypted.jsonl"

    def _qrels(self):
        relevant = defaultdict(set)
        for name in ("qrel_evidence.txt", "qrel_golds.txt", "qrel_gold.txt"):
            path = self.root / "topics-qrels" / name
            if path.is_file():
                with path.open(encoding="utf-8") as stream:
                    for line in stream:
                        if line.strip():
                            query_id, _, docid, grade = line.split()
                            if int(grade) > 0:
                                relevant[query_id].add(docid)
        return relevant

    def data_prepare(self, doc_dir: str) -> list[StandardDoc]:
        import pyarrow.parquet as pq

        if not self.questions.is_file():
            raise FileNotFoundError(self.questions)
        shards = sorted((self.root / "corpus").rglob("*.parquet"))
        if not shards:
            raise FileNotFoundError(f"No corpus Parquet shards under {self.root / 'corpus'}")
        selected = None
        if self.corpus_mode == "qrels":
            selected = set().union(*self._qrels().values())
            if not selected:
                raise ValueError("qrels mode requires positive judgments in topics-qrels/")

        target = Path(doc_dir) / self.corpus_mode
        target.mkdir(parents=True, exist_ok=True)
        docs = []
        seen = set()
        for shard in shards:
            for batch in pq.ParquetFile(shard).iter_batches(
                batch_size=128, columns=["docid", "text", "url"]
            ):
                for row in batch.to_pylist():
                    docid = str(row["docid"])
                    if selected is not None and docid not in selected:
                        continue
                    if not re.fullmatch(r"[0-9]+", docid) or docid in seen:
                        raise ValueError(f"Invalid or duplicate corpus document ID: {docid!r}")
                    seen.add(docid)
                    path = target / f"{docid}.md"
                    text = row["text"]
                    if not text or not text.strip():
                        raise ValueError(f"Empty corpus document: {docid}")
                    source = f"Source: {row['url']}\n\n" if row["url"] else ""
                    path.write_text(f"{source}{text}\n", encoding="utf-8")
                    docs.append(StandardDoc(sample_id=docid, doc_path=str(path)))

        if not docs or (selected is not None and seen != selected):
            raise ValueError("Empty corpus or qrels reference documents missing from the corpus")
        # Directory ingestion includes every file under target, including leftovers.
        if {path.name for path in target.iterdir()} != {f"{docid}.md" for docid in seen}:
            raise ValueError(f"Unexpected files in {target}. Use a clean doc_output_dir.")
        return docs

    def load_and_transform(self) -> list[StandardSample]:
        samples = []
        seen = set()
        qrels = self._qrels()
        with self.questions.open(encoding="utf-8") as stream:
            for line in stream:
                if not line.strip():
                    continue
                row = json.loads(line)
                query_id = str(row["query_id"])
                question, answer = row["query"].strip(), row["answer"].strip()
                if not question or not answer or not query_id or query_id in seen:
                    raise ValueError(f"Invalid or duplicate question: {query_id!r}")
                seen.add(query_id)
                evidence = row["evidence_docs"]
                qa = StandardQA(
                    question=question,
                    gold_answers=[answer],
                    category="deep_research",
                    evidence=[doc["text"] for doc in evidence if doc["text"]],
                    metadata={
                        "gold_docids": [str(doc["docid"]) for doc in row["gold_docs"]],
                        "evidence_docids": [str(doc["docid"]) for doc in evidence],
                        "qrel_docids": sorted(qrels.get(query_id, ())),
                    },
                )
                samples.append(StandardSample(sample_id=query_id, qa_pairs=[qa]))
        if not samples:
            raise ValueError(f"No questions in {self.questions}")
        return samples

    def build_prompt(self, qa: StandardQA, context_blocks: list[str]) -> tuple[str, dict]:
        context = "\n\n".join(context_blocks)
        return (
            "Answer the question concisely using only the retrieved documents. "
            "If the evidence is insufficient, say so.\n\n"
            f"Documents:\n{context}\n\nQuestion: {qa.question}\nAnswer:",
            {},
        )
