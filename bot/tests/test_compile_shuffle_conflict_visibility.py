from dataclasses import replace
from unittest.mock import AsyncMock

from vikingbot.compile.ops.shuffle import Shuffle, ranking_text
from vikingbot.compile.plan import parse_plan
from vikingbot.compile.results import Document

from bot.tests.test_compile_markdown import MERGE, contract
from bot.tests.test_compile_markdown import pipeline as pipeline


async def test_conflict_trailer_is_omitted_from_ranking_but_kept_in_draft(pipeline):
    visible = "# Facts\nDetail\u2028continues.\n\n"
    trailer = "<!-- CONFLICTS_CONTENT\nReview notes\n-->\n"
    markdown = visible + trailer
    assert ranking_text(markdown) == visible
    example = "```html\n" + trailer + "```\n"
    assert ranking_text(example) == example
    pipeline.contract = contract(True)
    doc = Document("topic.md", "drafts/topic.md")
    await pipeline.files.sandbox.write_file(doc.workspace_path, markdown)
    node = replace(parse_plan(MERGE, pipeline.contract)[1], against_target=True)
    shuffle = Shuffle(pipeline)
    shuffle.candidates = AsyncMock(return_value=[])
    shuffle.vectors = AsyncMock(return_value=[[1.0]])
    pipeline.ask = AsyncMock(side_effect=AssertionError("stop after ranking"))

    await shuffle.run(node, [doc])

    shuffle.candidates.assert_awaited_once_with(visible)
    shuffle.vectors.assert_awaited_once_with([visible])
    assert await pipeline.files.sandbox.read_file(doc.workspace_path) == markdown
