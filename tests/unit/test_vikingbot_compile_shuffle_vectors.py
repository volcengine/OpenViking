from collections import Counter
from types import SimpleNamespace

from vikingbot.compile.models import CompileLimits
from vikingbot.compile.ops.shuffle import Shuffle
from vikingbot.compile.pipeline_io import MAX_JOB_ATTEMPTS
from vikingbot.compile.plan import Routing
from vikingbot.compile.results import Document, RouteDecision, RouteResponse


class Files:
    def __init__(self, bodies):
        self.items = {}
        self.bodies = bodies
        self.sandbox = SimpleNamespace(read_file_bytes=self._read)

    async def _read(self, path):
        return self.bodies[path].encode()

    async def get(self, key):
        return self.items.get(key)

    async def put(self, key, value):
        self.items[key] = value


class Embeddings:
    """Fail chosen texts a given number of times, as a rate-limited provider would."""

    def __init__(self, failures):
        self.failures = dict(failures)
        self.batches = []

    async def compile_embeddings(self, batch, target_uri, expected_model=None):
        if not batch:
            return {"model": "embed-test", "vectors": []}
        self.batches.append(list(batch))
        for text in batch:
            if self.failures.get(text, 0):
                self.failures[text] -= 1
                raise RuntimeError("HTTP 429: requests per second limit exceeded")
        return {"model": "embed-test", "vectors": [[float(len(text))] for text in batch]}


class Model:
    """Accept every supplied candidate, so routing links whatever it was offered."""

    def __init__(self):
        self.calls = 0

    async def ask(self, name, instructions, payload, response_type, validate, readers=None):
        self.calls += 1
        response = RouteResponse(
            decisions=[
                RouteDecision(
                    document=item["document"], related=list(item["candidates"]), history=[]
                )
                for item in payload["assignments"]
            ]
        )
        validate(response)
        return response


def _runtime(client, bodies=None):
    return SimpleNamespace(
        client=client,
        target="viking://resources/out",
        files=Files(bodies or {}),
        limits=CompileLimits(),
        metrics=Counter(),
        failures=[],
        warnings=[],
        model=Model(),
        contract=SimpleNamespace(routing=Routing(instructions="group related drafts")),
    )


def _documents(count):
    return [
        Document(path=f"drafts/{index}.md", workspace_path=f"drafts/{index}.md")
        for index in range(count)
    ]


async def test_vectors_retry_failed_batches_and_keep_successful_ones():
    texts = [f"draft text {index}" for index in range(40)]
    client = Embeddings({texts[0]: 1, texts[39]: MAX_JOB_ATTEMPTS})
    runtime = _runtime(client)

    vectors = await Shuffle(runtime).vectors(texts)

    # The first batch recovers on retry; the second keeps failing and only its texts lose vectors.
    assert all(vector is not None for vector in vectors[:32])
    assert vectors[32:] == [None] * 8
    # Both batches retry once, then only the failing batch retries until the budget ends.
    assert runtime.metrics["embedding_batch_retries"] == 2 + (MAX_JOB_ATTEMPTS - 2)
    assert len(runtime.failures) == 1
    assert runtime.failures[0].startswith("8 drafts have no routing vector after 1 embedding")
    assert "HTTP 429" in runtime.failures[0]


async def test_shuffle_routes_by_markdown_overlap_when_batches_exhaust_their_budget():
    documents = _documents(2)
    bodies = {
        document.workspace_path: "shared handbook section for both drafts" for document in documents
    }
    client = Embeddings(dict.fromkeys(bodies.values(), MAX_JOB_ATTEMPTS))
    runtime = _runtime(client, bodies)
    node = SimpleNamespace(name="shuffle", task="route", against_target=False)

    groups = await Shuffle(runtime).run(node, documents)

    # An exhausted budget must not fail the stage: drafts still group by Markdown overlap.
    assert [group.documents for group in groups] == [documents]
    assert runtime.model.calls == 1
    assert len(runtime.failures) == 1
    assert runtime.failures[0].startswith("2 drafts have no routing vector")
    assert runtime.warnings == [
        "Routing uses Markdown text overlap; related content may remain unmerged."
    ]
