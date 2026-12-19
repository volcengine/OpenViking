from dataclasses import dataclass
from types import SimpleNamespace
from unittest.mock import AsyncMock

from vikingbot.compile.ops.shuffle import Shuffle
from vikingbot.compile.results import Document


@dataclass
class Routing:
    mode: str = "all"

    def model_dump(self):
        return {"mode": self.mode}


async def test_shuffle_deduplicates_equal_queries_before_recall():
    sandbox = SimpleNamespace(read_file_bytes=AsyncMock(side_effect=[b"same", b"other", b"same"]))
    runtime = SimpleNamespace(
        files=SimpleNamespace(sandbox=sandbox),
        contract=SimpleNamespace(routing=Routing()),
        limits=SimpleNamespace(shuffle_concurrency=3),
        resume=None,
    )
    shuffle = Shuffle(runtime)
    shuffle.candidates = AsyncMock(side_effect=lambda text: [{"uri": f"viking://resources/{text}"}])
    documents = [Document(f"{index}.md", f"drafts/{index}.md") for index in range(3)]
    result = await shuffle.run(SimpleNamespace(against_target=True, name="shuffle"), documents)

    assert result[0].documents == documents
    assert result[0].target_uris == ["viking://resources/other", "viking://resources/same"]
    assert shuffle.candidates.await_count == 2
    assert shuffle.inputs_hash
