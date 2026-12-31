"""Group source documents by topic before workers read full source text.

Clustering keeps documents about the same topic in the same Map shard when they fit, and
marks shards that share an oversized topic with one cluster ID so Shuffle can bring their
drafts together for Reduce. Planning knows nothing about output directories, file names,
or page types: those belong exclusively to the Skill.
"""

from __future__ import annotations

import asyncio
import re
from typing import Any, Awaitable, Callable, Iterable
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, field_validator

from openviking.parse.parsers.media.utils import get_media_type
from vikingbot.compile.hashing import digest
from vikingbot.compile.models import CompileFailure
from vikingbot.compile.pipeline_io import bounded_jobs
from vikingbot.compile.rate_limit import retry_rate_limited
from vikingbot.compile.renderer import output_title_key

# Characters of a document's first file kept when the document has no L0 or L1.
HEAD_CHARS = 600
# Compact summary budget used when a wave has multiple planning batches.
COMPACT_HEAD_CHARS = 250
# Documents per clustering request. A request holds each document's abstract, so its size
# grows with the number of documents, not with the size of the corpus.
PLAN_BATCH = 120
# Above this document count in one wave (e.g. thousands of tiny fragments), skip per-document
# LLM planning and rely on path-ordered sharding plus Shuffle semantic routing on drafts.
PLAN_MAX_DOCS = 600
# Source text one topic cluster should hold before splitting into sub-topics so that each
# sub-topic fits comfortably inside one worker shard.
CLUSTER_SOURCE_CHARS = 28_000
_FRONTMATTER = re.compile(r"\A---[ \t]*\r?\n(.*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|\Z)", re.DOTALL)
_FRONTMATTER_TITLE = re.compile(r"^title:[ \t]*(.+?)[ \t]*$", re.M)
_TITLE = re.compile(r"^#{1,6}[ \t]+(.+?)[ \t]*\r?$", re.M)
_WS = re.compile(r"\s+")
_SEPARATOR_LINES = {"---", "..."}

_PLANNER = """You group source documents by topic before workers read the full source text.
Work in two steps. First identify the topics the documents are about, then assign every
document to the one topic it belongs to. A topic is what a group of documents have in common,
named by a short noun phrase: a product, a feature area, a system, or a concept. Documents
about one product or feature area share one cluster even when their titles describe different
tasks: "Editor X: Adding an Accordion" and "Editor X: Changing a Section Background" both
belong to the topic "Editor X". A document whose topic no other document shares joins the
closest cluster, or forms a cluster of its own when none is close.
When existing_topics lists topics already formed in earlier batches, reuse the exact topic
name for documents that belong to that topic.
A document with deleted_files is a deletion notice for those sources, not source text: assign
it to the cluster whose topic it belongs to.
Return one JSON object: {"clusters": [{"topic": "...", "documents": ["<document number>"]}]},
where a document is named by its number in documents, such as "d17".
"""

_SPLIT = """You grouped the source documents below into one topic cluster, but the total
source text exceeds the worker budget. Split this cluster into smaller sub-topic clusters so
that each new cluster holds source text within the budget and groups closely related documents
together. Keep every document in exactly one cluster. A cluster that cannot be split cleanly
stays as it is. Return one JSON object: {"clusters": [{"topic": "...", "documents":
["<document number>"]}]}.
"""


class TopicCluster(BaseModel):
    """One topic cluster of source documents."""

    model_config = ConfigDict(extra="forbid")

    topic: str = Field(min_length=1)
    documents: list[str] = Field(min_length=1)

    @field_validator("topic")
    @classmethod
    def _topic(cls, value: str) -> str:
        cleaned = _WS.sub(" ", value).strip()
        if not cleaned:
            raise ValueError("topic must not be blank")
        return cleaned

    @field_validator("documents")
    @classmethod
    def _documents(cls, value: list[str]) -> list[str]:
        if len(set(value)) != len(value):
            raise ValueError("a document is listed twice in one cluster")
        return value

    @property
    def cluster_id(self) -> str:
        """Stable identifier for this topic cluster across shards."""
        return digest(output_title_key(self.topic) or self.topic.casefold())[:16]


class SourcePlan(BaseModel):
    """Topic clusters of one compile. Every planned document belongs to exactly one cluster."""

    model_config = ConfigDict(extra="forbid")

    clusters: list[TopicCluster] = Field(min_length=1)

    @property
    def assignment(self) -> dict[str, TopicCluster]:
        """Map each document ID to its topic cluster."""
        return {document: cluster for cluster in self.clusters for document in cluster.documents}

    def assigned(self, document: str) -> TopicCluster | None:
        """Return the cluster a document was assigned to, or None."""
        return self.assignment.get(document)


class _Reply(BaseModel):
    """Shape of one clustering reply; validation of the whole plan happens after merging."""

    model_config = ConfigDict(extra="forbid")

    clusters: list[TopicCluster]


def document_id(uri: str, roots: Iterable[str] = (), *, known_docs: Iterable[str] = ()) -> str:
    """Return the stable ID of the document a source URI belongs to.

    A document is the directory that holds the file, because a long document is split into
    several files under its own directory. A file directly under one of the input roots is
    its own document. Document directory URIs are returned idempotently.
    """
    normalized = uri.rstrip("/")
    if known_docs and normalized in known_docs:
        return normalized
    parent, _, name = normalized.rpartition("/")
    if isinstance(roots, str):
        roots = (roots,)
    matching = [
        root.rstrip("/") for root in roots if root and normalized.startswith(root.rstrip("/") + "/")
    ]
    if matching:
        root = max(matching, key=len)
        if parent == root or "." not in name:
            return normalized
        return parent
    if "." not in name:
        return normalized
    return parent if parent else name


_GENERIC_IMAGE_TITLES = frozenset({"image summary", "summary", "图片摘要", "图像摘要"})


def document_title(head: str, uri: str) -> str:
    """Return the title of a document from the first lines of its first file."""
    frontmatter = _FRONTMATTER.match(head)
    if frontmatter:
        declared = _FRONTMATTER_TITLE.search(frontmatter.group(1))
        if declared:
            title = _WS.sub(" ", declared.group(1).strip().strip("\"'")).strip()
            if title:
                return title
        head = head[frontmatter.end() :]
    match = _TITLE.search(head)
    if match:
        return _WS.sub(" ", match.group(1)).strip()
    first = next(
        (
            line.strip()
            for line in head.splitlines()
            if line.strip() and line.strip() not in _SEPARATOR_LINES
        ),
        "",
    )
    return _WS.sub(" ", first).strip() or uri.rsplit("/", 1)[-1]


async def describe_documents(
    client,
    uris: list[str],
    *,
    deleted: Iterable[str] = (),
    roots: Iterable[str] = (),
    head_chars: int = HEAD_CHARS,
    concurrency: int,
    heads: dict[str, str] | None = None,
    sizes: dict[str, int] | None = None,
) -> dict[str, dict[str, Any]]:
    """Return a description of every document, from its L0 or L1 when it has one.

    The description keeps the abstract or overview of the document's directory. A directory
    without either uses its first non-image text head, or a prepared image abstract when no
    text member exists. Deleted source URIs are described from their paths alone, as deletion
    notices for the document they belonged to, without reading the missing files.
    """
    roots = (roots,) if isinstance(roots, str) else tuple(roots)
    files: dict[str, list[str]] = {}
    for uri in dict.fromkeys(uris):
        files.setdefault(document_id(uri, roots), []).append(uri)
    for members in files.values():
        members.sort()
    deleted_files: dict[str, list[str]] = {}
    for uri in dict.fromkeys(deleted):
        deleted_files.setdefault(document_id(uri, roots), []).append(uri)
    for members in deleted_files.values():
        members.sort()
    stat_slots = asyncio.Semaphore(max(1, concurrency))

    async def chars_of(uri: str) -> int:
        """Return the size of one file in bytes, or zero when it cannot be read."""
        try:
            async with stat_slots:
                size = await retry_rate_limited(lambda: client.stat(uri))
                return int(size.get("size") or 0)
        except Exception:  # noqa: BLE001 - a size that cannot be read does not block planning
            return 0

    async def describe(document: str) -> tuple[str, dict[str, Any]]:
        if document not in files:
            members = deleted_files[document]
            names = [uri.rsplit("/", 1)[-1].removesuffix(".md") for uri in members]
            title = names[0] if len(names) == 1 else document.rsplit("/", 1)[-1]
            return document, {
                "abstract": "",
                "overview": "",
                "head": "",
                "title": title,
                "files": 0,
                "size": 0,
                "deleted_files": members,
            }
        members = files[document]
        abstract, overview = "", ""
        # A file directly under an input root is its own document and has no summary files.
        if document not in members:
            for name in (".abstract.md", ".overview.md"):
                try:
                    path = f"{document}/{name}"
                    text = await retry_rate_limited(lambda path=path: client.read_raw(path))
                except Exception:  # noqa: BLE001 - a missing summary is described from the file head
                    continue
                if not text.strip():
                    continue
                if name == ".abstract.md":
                    abstract = text.strip()[:head_chars]
                    break
                overview = text.strip()[:head_chars]
        summary = abstract or overview
        first_text = next(
            (uri for uri in members if get_media_type(urlsplit(uri).path, None) != "image"), None
        )
        image_only = first_text is None
        if image_only and heads is not None:
            first_text = next((uri for uri in members if uri in heads), None)
        first_head = ""
        if first_text:
            if heads is not None and first_text in heads:
                first_head = heads[first_text]
            else:
                try:
                    first_head = await retry_rate_limited(
                        lambda: client.read_raw(first_text, limit=max(head_chars // 40, 5))
                    )
                except Exception as error:  # noqa: BLE001 - reported with the document
                    if not summary:
                        raise CompileFailure(
                            "SOURCE_READ_FAILED",
                            f"{first_text}: {str(error)[:200]}",
                            stage="pipeline",
                        ) from error
        if not summary:
            summary = first_head
        if sizes is not None and all(member in sizes for member in members):
            size = sum(sizes[member] for member in members)
        else:
            size = sum(await asyncio.gather(*(chars_of(member) for member in members)))
        title_source = first_text or members[0]
        title = document_title(first_head or summary, title_source)
        if image_only and title.casefold() in _GENERIC_IMAGE_TITLES:
            title = title_source.rsplit("/", 1)[-1]
        description = {
            "abstract": abstract,
            "overview": overview,
            "head": "" if (abstract or overview) else summary[:head_chars].strip(),
            "title": title,
            "files": len(members),
            "size": size,
        }
        if document in deleted_files:
            description["deleted_files"] = deleted_files[document]
        return document, description

    described: dict[str, dict[str, Any]] = {}
    errors: list[str] = []
    for document, description in await bounded_jobs(
        sorted(files.keys() | deleted_files.keys()),
        describe,
        concurrency=concurrency,
        failures=errors,
    ):
        described[document] = description
    if errors:
        raise CompileFailure("SOURCE_READ_FAILED", errors[0][:400], stage="pipeline")
    return described


def resolve_document(name: str, numbers: dict[str, str], known: Iterable[str]) -> str | None:
    """Return the known document a planner's answer refers to, or None.

    The planner names a document by its number in the request, such as "d17". It may also
    write the document's ID, or a directory that contains it, so a known document is also found
    when the answer is one of its ancestors. A name that contains several known documents is
    ambiguous and matches none.
    """
    if name in numbers:
        return numbers[name]
    known = list(known)
    if name in known:
        return name
    below = [document for document in known if document.startswith(name.rstrip("/") + "/")]
    return below[0] if len(below) == 1 else None


async def plan_clusters(
    ask: Callable[[str, str, dict[str, Any], type[_Reply]], Awaitable[_Reply]],
    documents: dict[str, dict[str, Any]],
    *,
    batch_size: int = PLAN_BATCH,
) -> SourcePlan:
    """Return a source plan that assigns every described document to one topic cluster.

    Documents are clustered in batches. Each batch sees the topics already formed so that
    documents about the same topic share one cluster across batches.
    """
    ids = sorted(documents)
    clusters: dict[str, dict[str, Any]] = {}
    for start in range(0, len(ids), batch_size):
        batch = {key: documents[key] for key in ids[start : start + batch_size]}
        numbers = {f"d{index}": key for index, key in enumerate(batch, 1)}
        planned: dict[str, dict[str, Any]] = {}
        # A reply may leave a document out or list one twice. The documents left out are
        # clustered again against the topics this batch already has.
        for _ in range(2):
            assigned = {key for cluster in planned.values() for key in cluster["documents"]}
            left = [key for key in batch if key not in assigned]
            if not left:
                break
            data = {
                "documents": {
                    number: {**batch[key], "id": key}
                    for number, key in numbers.items()
                    if key in left
                },
                "existing_topics": list(
                    dict.fromkeys(
                        [
                            *(cluster["topic"] for cluster in clusters.values()),
                            *(cluster["topic"] for cluster in planned.values()),
                        ]
                    )
                ),
            }
            reply = await ask("source_plan", _PLANNER, data, _Reply)
            taken: set[str] = set()
            for cluster in reply.clusters:
                resolved = [resolve_document(name, numbers, left) for name in cluster.documents]
                entry = planned.setdefault(
                    cluster.cluster_id,
                    {
                        "topic": cluster.topic,
                        "documents": [],
                    },
                )
                # A document named in two clusters of one reply stays in the first of them.
                for key in resolved:
                    if key is not None and key in left and key not in taken:
                        taken.add(key)
                        entry["documents"].append(key)
        # A cluster left without a document is not kept.
        for key, entry in planned.items():
            if entry["documents"]:
                merged = clusters.setdefault(key, {**entry, "documents": []})
                merged["documents"].extend(entry["documents"])
    plan = SourcePlan.model_validate({"clusters": list(clusters.values())})
    assigned = plan.assignment
    missing = [key for key in ids if key not in assigned]
    if missing:
        raise CompileFailure(
            "PIPELINE_ERROR",
            f"The source plan must list every document once: missing={missing[:3]}",
            stage="pipeline",
        )
    return plan


def plan_batches(
    clusters: list[TopicCluster], max_chars: int, sizes: dict[str, int]
) -> list[TopicCluster]:
    """Split clusters whose documents exceed one worker's budget into parts of that budget.

    A part holds whole documents in the cluster's document order. A single document longer than
    the budget stays alone in its part and is split into ranges when the shard is packed.
    """
    parts: list[TopicCluster] = []
    for cluster in clusters:
        current, size = [], 0
        for document in cluster.documents:
            document_size = sizes.get(document, 0)
            if current and size + document_size > max_chars:
                parts.append(cluster.model_copy(update={"documents": current}))
                current, size = [], 0
            current.append(document)
            size += document_size
        if current or not cluster.documents:
            parts.append(cluster.model_copy(update={"documents": current}))
    return parts


def shard_clusters(
    clusters: list[TopicCluster], sizes: dict[str, int], max_chars: int
) -> list[list[dict[str, Any]]]:
    """Group topic clusters into shards of at most max_chars for the Map workers.

    Sources of one cluster stay together. A cluster larger than the budget is split into parts
    that share one cluster_id so Shuffle can bring their drafts together. Small clusters share
    a shard up to the budget.
    """
    shards: list[list[dict[str, Any]]] = []
    current: list[dict[str, Any]] = []
    size = 0
    for cluster in clusters:
        for part in plan_batches([cluster], max_chars, sizes):
            entry = {
                "cluster_id": cluster.cluster_id,
                "topic": part.topic,
                "documents": list(part.documents),
            }
            part_size = sum(sizes.get(document, 0) for document in part.documents)
            if current and size + part_size > max_chars:
                shards.append(current)
                current, size = [], 0
            current.append(entry)
            size += part_size
    if current:
        shards.append(current)
    return shards


def oversize_clusters(plan: SourcePlan, sizes: dict[str, int], budget: int) -> list[TopicCluster]:
    """Return the clusters whose documents hold more source text than the budget."""
    return [
        cluster
        for cluster in plan.clusters
        if sum(sizes.get(document, 0) for document in cluster.documents) > budget
    ]


async def split_oversize_clusters(
    ask: Callable[[str, str, dict[str, Any], type[_Reply]], Awaitable[_Reply]],
    plan: SourcePlan,
    documents: dict[str, dict[str, Any]],
    *,
    budget: int = CLUSTER_SOURCE_CHARS,
    concurrency: int = 1,
) -> SourcePlan:
    """Return the plan with every cluster over the budget split into smaller sub-topic clusters.

    The documents of each oversize cluster are clustered again on their own, with their sizes.
    A cluster the answer keeps whole stays as planned: shard packing will still split its
    sources into parts sharing one cluster_id.
    """
    sizes = {key: int(details.get("size") or 0) for key, details in documents.items()}
    candidates = {
        cluster.cluster_id
        for cluster in oversize_clusters(plan, sizes, budget)
        if len(cluster.documents) > 1
    }
    if not candidates:
        return plan

    async def split_batch(cluster: TopicCluster) -> list[TopicCluster]:
        """Keep the original assignment unless the split covers each document exactly once."""
        if cluster.cluster_id not in candidates or len(cluster.documents) == 1:
            return [cluster]
        numbers = {f"d{index}": key for index, key in enumerate(cluster.documents, 1)}
        parts: list[TopicCluster] = []
        for _ in range(2):
            placed = {key for part in parts for key in part.documents}
            left = [key for key in cluster.documents if key not in placed]
            if not left:
                break
            data = {
                "cluster": cluster.model_dump(),
                "budget_chars": budget,
                "documents": {
                    number: {**documents[key], "id": key}
                    for number, key in numbers.items()
                    if key in left
                },
                "planned_clusters": [part.model_dump() for part in parts],
            }
            reply = await ask("source_split", _SPLIT, data, _Reply)
            for part in reply.clusters:
                kept = [
                    key
                    for key in (resolve_document(name, numbers, left) for name in part.documents)
                    if key is not None and key in left
                ]
                if kept:
                    parts.append(part.model_copy(update={"documents": kept}))
        assigned = [key for part in parts for key in part.documents]
        if len(parts) > 1 and sorted(assigned) == sorted(cluster.documents):
            return parts
        return [cluster]

    batches = []
    for cluster in plan.clusters:
        if cluster.cluster_id not in candidates:
            batches.append(cluster)
            continue
        for start in range(0, len(cluster.documents), PLAN_BATCH):
            documents_in_batch = cluster.documents[start : start + PLAN_BATCH]
            batches.append(cluster.model_copy(update={"documents": documents_in_batch}))
    groups = await bounded_jobs(batches, split_batch, concurrency=concurrency)
    return SourcePlan(clusters=[part for group in groups for part in group])


def plan_digest(ids: list[str], described: dict[str, dict[str, Any]]) -> str:
    """Return the digest of the inputs a source plan was made from."""
    return digest({"ids": ids, "documents": described})


def covers(plan: SourcePlan, described: dict[str, dict[str, Any]]) -> bool:
    """Return whether a plan assigns exactly the described documents."""
    assigned = plan.assignment
    return len(assigned) == len(described) and all(key in described for key in assigned)


def plan_from_json(content: str) -> SourcePlan | None:
    """Return a source plan recorded in a session, or None when the record is not a valid plan."""
    try:
        return SourcePlan.model_validate_json(content)
    except ValueError:
        return None


def clusters_for(
    plan: SourcePlan, uris: list[str], roots: Iterable[str] = ()
) -> list[dict[str, Any]]:
    """Return the topic clusters a group of source URIs contributes to, in plan order."""
    grouped: dict[str, list[str]] = {}
    for uri in uris:
        grouped.setdefault(document_id(uri, roots), []).append(uri)
    result = []
    for cluster in plan.clusters:
        documents = [document for document in cluster.documents if document in grouped]
        if documents:
            result.append(
                {
                    "cluster_id": cluster.cluster_id,
                    "topic": cluster.topic,
                    "documents": documents,
                }
            )
    unplanned = [document for document in grouped if plan.assigned(document) is None]
    if unplanned:
        raise CompileFailure(
            "PIPELINE_ERROR",
            f"Sources without a planned cluster: {unplanned[:3]}",
            stage="pipeline",
        )
    return result


__all__ = [
    "CLUSTER_SOURCE_CHARS",
    "COMPACT_HEAD_CHARS",
    "HEAD_CHARS",
    "PLAN_BATCH",
    "PLAN_MAX_DOCS",
    "SourcePlan",
    "TopicCluster",
    "clusters_for",
    "covers",
    "describe_documents",
    "document_id",
    "document_title",
    "oversize_clusters",
    "plan_batches",
    "plan_clusters",
    "plan_digest",
    "plan_from_json",
    "resolve_document",
    "shard_clusters",
    "split_oversize_clusters",
]
