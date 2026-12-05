from unittest.mock import AsyncMock

from vikingbot.compile.ops.shuffle import Shuffle
from vikingbot.compile.plan import parse_plan
from vikingbot.compile.results import Document

from bot.tests.test_compile_markdown import MERGE, contract
from bot.tests.test_compile_markdown import pipeline as pipeline


async def test_single_draft_without_history_skips_model_and_keeps_resume_digest(pipeline):
    pipeline.contract = contract(True)
    doc = Document("topic.md", "drafts/topic.md")
    await pipeline.files.sandbox.write_file(doc.workspace_path, "# Topic")
    pipeline.ask = AsyncMock(side_effect=AssertionError("Unexpected route"))
    node = parse_plan(MERGE, pipeline.contract)[1]
    shuffle = Shuffle(pipeline)
    shuffle.vectors = AsyncMock(side_effect=AssertionError("Unexpected embedding"))

    groups = await shuffle.run(node, [doc])

    assert groups[0].documents == [doc]
    assert groups[0].target_uris == []
    assert shuffle.inputs_hash
    shuffle.vectors.assert_not_awaited()
    pipeline.ask.assert_not_awaited()
