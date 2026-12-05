from unittest.mock import AsyncMock

import pytest
from vikingbot.compile.ops.shuffle import Shuffle
from vikingbot.compile.plan import parse_plan
from vikingbot.compile.results import Document

from bot.tests.test_compile_markdown import MERGE, contract
from bot.tests.test_compile_markdown import pipeline as pipeline
from openviking_cli.exceptions import OpenVikingError


async def test_shuffle_keeps_vector_candidates_when_one_batch_fails(pipeline):
    pipeline.contract = contract(True)
    docs = [Document(f"{i}.md", f"drafts/{i}.md") for i in range(33)]
    for i, doc in enumerate(docs):
        text = "first" if i == 0 else "second" if i == 1 else f"first {i}"
        await pipeline.files.sandbox.write_file(doc.workspace_path, text)
    outage = OpenVikingError(
        "Provider chain exhausted",
        code="CONFLICT",
        details={"upstream_error_type": "AllCredentialsFailedError"},
    )
    pipeline.client.compile_embeddings = AsyncMock(
        side_effect=[
            {"model": "test"},
            {"model": "test", "vectors": [[1, 0], [1, 0]] + [[0, 1]] * 30},
            outage,
        ]
    )
    captured = []

    async def route(stage, system, data, schema, validate, **kwargs):
        captured.extend(data["assignments"])
        return schema(decisions=[{"document": item["document"]} for item in data["assignments"]])

    pipeline.ask = route
    node = parse_plan(MERGE, pipeline.contract)[1]
    await Shuffle(pipeline).run(node, docs)
    indices = {item["document"]: item["candidates"] for item in captured}
    assert indices[docs[0].workspace_path][0] == docs[1].workspace_path
    assert docs[0].workspace_path in indices[docs[-1].workspace_path]
    assert pipeline.client.compile_embeddings.await_count == 3


@pytest.mark.parametrize("code", ["INVALID_ARGUMENT", "PERMISSION_DENIED", "UNAVAILABLE"])
async def test_shuffle_propagates_unclassified_errors(pipeline, code):
    pipeline.contract = contract(True)
    doc = Document("topic.md", "drafts/topic.md")
    await pipeline.files.sandbox.write_file(doc.workspace_path, "Topic")
    pipeline.client.compile_embeddings = AsyncMock(
        side_effect=OpenVikingError(
            "Request failed", code=code, details={"upstream_status_code": 451}
        )
    )
    node = parse_plan(MERGE, pipeline.contract)[1]
    with pytest.raises(OpenVikingError):
        await Shuffle(pipeline).run(node, [doc])
