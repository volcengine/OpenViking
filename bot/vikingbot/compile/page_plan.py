"""Plan the subjects of a Wiki before any worker reads source text.

A plan assigns every source document to one subject and gives the subject a file name. Workers
then write the subject's pages under that name instead of choosing names from one shard's view,
so pages about one subject keep one path across shards.
"""

from __future__ import annotations

import asyncio
import re
from typing import Any, Awaitable, Callable, Iterable

from pydantic import BaseModel, ConfigDict, Field, field_validator

from vikingbot.agent.tools.ov_file import VikingMultiReadTool
from vikingbot.compile.hashing import digest
from vikingbot.compile.models import CompileFailure
from vikingbot.compile.pipeline_io import bounded_jobs
from vikingbot.compile.renderer import (
    output_path_key,
    output_title_key,
    validate_relative_file_path,
)

# Characters of a document's first file kept when the document has no L0 or L1.
HEAD_CHARS = 600
# Documents per planning request. A request holds each document's abstract, so its size
# grows with the number of documents, not with the size of the corpus.
PLAN_BATCH = 120
# Source text one page may hold. A page with more is split when the pages are planned, so a
# reader gets a page about one subject and a worker writes a page that fits one reply.
PAGE_SOURCE_CHARS = 28_000
PAGE_TYPES = ("entity", "concept", "method", "comparison", "analysis")
_FRONTMATTER = re.compile(r"\A---[ \t]*\r?\n(.*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|\Z)", re.DOTALL)
_FRONTMATTER_TITLE = re.compile(r"^title:[ \t]*(.+?)[ \t]*$", re.M)
_TITLE = re.compile(r"^#{1,6}[ \t]+(.+?)[ \t]*\r?$", re.M)
_WS = re.compile(r"\s+")
_SEPARATOR_LINES = {"---", "..."}

_PLANNING = """You plan the pages of a Wiki from a catalog of source documents.
Work in two steps. First list the subjects the documents are about, then assign every document
to the one subject it is about. A subject is what a group of documents have in common, named
by a short noun phrase: a product, a feature area of a product, or a concept. Documents about
one product or feature area share one page even when their titles describe different tasks:
"Editor X: Adding an Accordion" and "Editor X: Changing a Section Background" both belong to
the subject "Editor X". Most documents have such a subject; a document whose subject no other
document shares joins the page of the closest subject, or gets a page of its own when none is
close. A page usually gathers several documents. Name a page after its subject, not after one
document's task. """
_PATH_BY_NAME = (
    "The path is <name>.md, the subject's file name: a short lowercase name with spaces "
    "replaced by hyphens and no directory."
)
_PATH_BY_DIRECTORY = (
    "The path is <directory>/<name>.md with spaces replaced by hyphens, where <name> is a "
    "short lowercase file name for the subject. `directory_rule` is the Skill's description of the "
    "directories of this Wiki: place each page under the directory whose description covers "
    "its subject."
)
_PLANNER_TAIL = """ A page listed in existing_pages that the documents extend keeps its
path and title, and a subject that is already listed joins that page even when this is the first
document of it in this batch. A document with deleted_files is a deletion notice for those
sources, not source text: assign it to the existing page whose subject it belongs to so that
page is revised to remove or update content derived from the deleted sources. Return one JSON
object: {"pages": [{"path": "...", "title": "...", "documents":
["<document number>"]}]}, where a document is named by its number in documents, such as "d17".
"""
_PLANNER = _PLANNING + _PATH_BY_NAME + _PLANNER_TAIL
_TYPE_DIRECTORIES = {kind.casefold() for kind in PAGE_TYPES}
_DIRECTORY_PLANNER = _PLANNING + _PATH_BY_DIRECTORY + _PLANNER_TAIL

_SPLIT = """You planned the Wiki pages below. Some pages hold too many documents to be read and
summarized well: the source text of each is longer than the page budget. Split each page that
is over the budget into smaller pages by feature area, so that each new page holds source text
within the budget and keeps a name a reader would look up. Keep every document on exactly one
page. A page that is within the budget stays as it is. Return the pages of this batch again as
one JSON object: {"pages": [{"path": "...", "title": "...", "documents":
["<document number>"]}]}.
"""


class Page(BaseModel):
    """One subject of the Wiki and the documents assigned to it.

    ``path`` is the subject's file name, under a directory only when the Skill describes
    directories. Workers write the subject's pages under it, each in the directory of its type.
    """

    model_config = ConfigDict(extra="forbid")

    path: str
    title: str
    documents: list[str] = Field(min_length=1)

    @field_validator("path")
    @classmethod
    def _path(cls, value: str) -> str:
        path = value.strip("/")
        return validate_relative_file_path(path if path.lower().endswith(".md") else path + ".md")

    @field_validator("documents")
    @classmethod
    def _documents(cls, value: list[str]) -> list[str]:
        if len(set(value)) != len(value):
            raise ValueError("a document is listed twice on one page")
        return value


class PagePlan(BaseModel):
    """Subjects of one compile. Every planned document belongs to exactly one subject."""

    model_config = ConfigDict(extra="forbid")

    pages: list[Page] = Field(min_length=1)

    @property
    def assignment(self) -> dict[str, Page]:
        """Map each document ID to its page."""
        return {document: page for page in self.pages for document in page.documents}

    def assigned(self, document: str) -> Page | None:
        """Return the page a document was assigned to, or None."""
        return self.assignment.get(document)


class _Reply(BaseModel):
    """Shape of one planning reply; validation of the whole plan happens after merging."""

    model_config = ConfigDict(extra="forbid")

    pages: list[Page]


def subject_path(path: str) -> str:
    """Return an existing page's path as the planner names it, without its type directory."""
    directory, _, name = path.partition("/")
    return name if directory.casefold() in _TYPE_DIRECTORIES and name else path


def document_id(uri: str, roots: Iterable[str] = ()) -> str:
    """Return the stable ID of the document a source URI belongs to.

    A document is the directory that holds the file, because a long document is split into
    several files under its own directory. A file directly under one of the input roots is
    its own document.
    """
    normalized = uri.rstrip("/")
    parent, _, name = normalized.rpartition("/")
    if isinstance(roots, str):
        roots = (roots,)
    matching = [
        root.rstrip("/") for root in roots if root and normalized.startswith(root.rstrip("/") + "/")
    ]
    if matching:
        root = max(matching, key=len)
        return normalized if parent == root else parent
    return parent if parent else name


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
    without either uses its first text file or, for images alone, a filename. Deleted source
    URIs are described from their paths alone, as deletion notices for the document they
    belonged to, without reading the missing files.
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
                return int((await client.stat(uri)).get("size") or 0)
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
                    text = await client.read_raw(f"{document}/{name}")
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
            (uri for uri in members if VikingMultiReadTool._media_kind(uri) != "image"), None
        )
        first_head = ""
        if first_text:
            if heads is not None and first_text in heads:
                first_head = heads[first_text]
            else:
                try:
                    first_head = await client.read_raw(first_text, limit=max(head_chars // 40, 5))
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
        description = {
            "abstract": abstract,
            "overview": overview,
            "head": "" if (abstract or overview) else summary[:head_chars].strip(),
            "title": document_title(first_head or summary, first_text or members[0]),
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


async def plan_pages(
    ask: Callable[[str, str, dict[str, Any], type[_Reply]], Awaitable[_Reply]],
    documents: dict[str, dict[str, str]],
    *,
    existing: list[dict[str, str]] | None = None,
    batch_size: int = PLAN_BATCH,
    directory_rule: str | None = None,
) -> PagePlan:
    """Return a page plan that assigns every described document to one subject.

    Documents are planned in batches. Each batch is shown the pages planned so far, so a topic
    keeps one path across batches; pages of different batches that share a path are one page.
    Each document is named by a short number in the request and the answer, because copying a
    long ID character for character is error-prone. ``directory_rule`` is the text of the file
    the Skill declares as its directory description; it is handed to the planner as written.
    Without it a subject's path is a file name, since workers put each page under a type
    directory of their own choice.
    """

    def file_names_only(reply: _Reply) -> None:
        nested = sorted({page.path for page in reply.pages if "/" in page.path})
        if nested:
            raise ValueError(f"Each path must be a file name without a directory: {nested[:3]}")

    system = _PLANNER if directory_rule is None else _DIRECTORY_PLANNER
    validate = file_names_only if directory_rule is None else None

    ids = sorted(documents)
    pages: dict[str, dict[str, Any]] = {}
    for start in range(0, len(ids), batch_size):
        batch = {key: documents[key] for key in ids[start : start + batch_size]}
        numbers = {f"d{index}": key for index, key in enumerate(batch, 1)}
        planned: dict[str, dict[str, Any]] = {}
        # A reply may leave a document out or list one twice. The documents left out are
        # planned again against the pages this batch already has.
        for _ in range(2):
            assigned = {key for page in planned.values() for key in page["documents"]}
            left = [key for key in batch if key not in assigned]
            if not left:
                break
            data = {
                "documents": {
                    number: {**batch[key], "id": key}
                    for number, key in numbers.items()
                    if key in left
                },
                "existing_pages": [
                    *(existing or []),
                    *({"path": page["path"], "title": page["title"]} for page in pages.values()),
                    *({"path": page["path"], "title": page["title"]} for page in planned.values()),
                ],
            }
            if directory_rule is not None:
                data["directory_rule"] = directory_rule
            reply = await ask("page_plan", system, data, _Reply, validate)
            taken: set[str] = set()
            for page in reply.pages:
                resolved = [resolve_document(name, numbers, left) for name in page.documents]
                entry = planned.setdefault(
                    output_path_key(page.path),
                    {
                        "path": page.path,
                        "title": page.title,
                        "documents": [],
                    },
                )
                # A document named on two pages of one reply stays on the first of them.
                for key in resolved:
                    if key is not None and key in left and key not in taken:
                        taken.add(key)
                        entry["documents"].append(key)
        # A page left without a document is not planned.
        for key, entry in planned.items():
            if entry["documents"]:
                merged = pages.setdefault(key, {**entry, "documents": []})
                merged["documents"].extend(entry["documents"])
    plan = PagePlan.model_validate({"pages": list(pages.values())})
    assigned = plan.assignment
    missing = [key for key in ids if key not in assigned]
    if missing:
        raise CompileFailure(
            "PIPELINE_ERROR",
            f"The page plan must list every document once: missing={missing[:3]}",
            stage="pipeline",
        )
    return plan


def plan_batches(pages: list[Page], max_chars: int, sizes: dict[str, int]) -> list[Page]:
    """Split pages whose documents exceed one worker's budget into parts of that budget.

    A part holds whole documents in the page's document order. A single document longer than
    the budget stays alone in its part and is split into ranges when the shard is packed.
    """
    parts: list[Page] = []
    for page in pages:
        current, size = [], 0
        for document in page.documents:
            document_size = sizes.get(document, 0)
            if current and size + document_size > max_chars:
                parts.append(page.model_copy(update={"documents": current}))
                current, size = [], 0
            current.append(document)
            size += document_size
        if current or not page.documents:
            parts.append(page.model_copy(update={"documents": current}))
    return parts


def shard_pages(
    pages: list[Page], sizes: dict[str, int], max_chars: int
) -> list[list[dict[str, Any]]]:
    """Group planned pages into shards of at most max_chars for the Map workers.

    Sources of one page stay together. A page larger than the budget is split into parts that
    each hold whole documents; the parts share the page path, so the pipeline merges them.
    Small pages share a shard up to the budget. Each shard lists its pages with the documents
    of the page that the shard holds.
    """
    shards: list[list[dict[str, Any]]] = []
    current: list[dict[str, Any]] = []
    size = 0
    for page in pages:
        parts = plan_batches([page], max_chars, sizes)
        for part_number, part in enumerate(parts, 1):
            entry = {
                "path": part.path,
                "title": part.title,
                "documents": list(part.documents),
                "part": part_number,
                "parts": len(parts),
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


def assign_volumes(shards: list[list[dict]], limit: int) -> None:
    """Number drafts in place, reserving planned paths and titles before naming extra volumes."""
    by_path: dict[str, list[dict]] = {}
    titles = set()
    for shard in shards:
        for page in shard:
            by_path.setdefault(output_path_key(page["path"]), []).append(page)
            titles.add(output_title_key(page["title"]))

    reserved = set(by_path)
    for entries in by_path.values():
        stem = entries[0]["path"].rsplit(".", 1)[0]
        volume = 1
        for start in range(0, len(entries), limit):
            batch = entries[start : start + limit]
            if start:
                while True:
                    volume += 1
                    path = f"{stem}-part-{volume}.md"
                    title = f"{entries[0]['title']} (Part {volume})"
                    if (
                        output_path_key(path) not in reserved
                        and output_title_key(title) not in titles
                    ):
                        break
                reserved.add(output_path_key(path))
                titles.add(output_title_key(title))
                for entry in batch:
                    entry.update(path=path, title=title)
            for index, entry in enumerate(batch, 1):
                entry.update(part=index, parts=len(batch))


def oversize_pages(plan: PagePlan, sizes: dict[str, int], budget: int) -> list[Page]:
    """Return the planned pages whose documents hold more source text than the budget."""
    return [
        page
        for page in plan.pages
        if sum(sizes.get(document, 0) for document in page.documents) > budget
    ]


async def split_oversize_pages(
    ask: Callable[[str, str, dict[str, Any], type[_Reply]], Awaitable[_Reply]],
    plan: PagePlan,
    documents: dict[str, dict[str, Any]],
    *,
    budget: int = PAGE_SOURCE_CHARS,
    concurrency: int = 1,
    directory_rule: str | None = None,
) -> PagePlan:
    """Return the plan with every page over the budget replaced by smaller pages.

    The documents of each oversize page are planned again on their own, with their sizes.
    A document the answer leaves out is asked for again with the pages the answer made. A page
    the answer keeps whole, or that is still over the budget, stays as planned: one document
    alone can exceed the budget. Under a directory rule, each part stays in the directory of
    its page.
    """
    sizes = {key: int(details.get("size") or 0) for key, details in documents.items()}
    candidates = {
        page.path for page in oversize_pages(plan, sizes, budget) if len(page.documents) > 1
    }
    if not candidates:
        return plan

    async def split_batch(page: Page) -> list[Page]:
        """Keep the original assignment unless the split covers each document exactly once."""
        if page.path not in candidates or len(page.documents) == 1:
            return [page]
        numbers = {f"d{index}": key for index, key in enumerate(page.documents, 1)}
        parts: list[Page] = []
        for _ in range(2):
            placed = {key for part in parts for key in part.documents}
            left = [key for key in page.documents if key not in placed]
            if not left:
                break
            data = {
                "page": page.model_dump(),
                "budget_chars": budget,
                "documents": {
                    number: {**documents[key], "id": key}
                    for number, key in numbers.items()
                    if key in left
                },
                "planned_pages": [part.model_dump() for part in parts],
            }
            reply = await ask("page_split", _SPLIT, data, _Reply)
            for part in reply.pages:
                kept = [
                    key
                    for key in (resolve_document(name, numbers, left) for name in part.documents)
                    if key is not None and key in left
                ]
                if kept and directory_rule is not None:
                    directory = page.path.rpartition("/")[0]
                    part = part.model_copy(
                        update={"path": f"{directory}/{part.path.rpartition('/')[2]}"}
                    )
                if kept:
                    parts.append(part.model_copy(update={"documents": kept}))
        # A page the planner keeps whole stays as planned; the worker budget still splits
        # its sources when the page is written.
        assigned = [key for part in parts for key in part.documents]
        if len(parts) > 1 and sorted(assigned) == sorted(page.documents):
            return parts
        return [page]

    # bounded_jobs preserves plan order even when batches finish out of order.
    batches = []
    for page in plan.pages:
        if page.path not in candidates:
            batches.append(page)
            continue
        for start in range(0, len(page.documents), PLAN_BATCH):
            documents_in_batch = page.documents[start : start + PLAN_BATCH]
            batches.append(page.model_copy(update={"documents": documents_in_batch}))
    groups = await bounded_jobs(batches, split_batch, concurrency=concurrency)
    return PagePlan(pages=[part for group in groups for part in group])


def plan_digest(
    ids: list[str],
    described: dict[str, dict[str, str]],
    directory_rule: str | None = None,
) -> str:
    """Return the digest of the inputs a page plan was made from."""
    inputs: dict[str, Any] = {"ids": ids, "documents": described}
    if directory_rule is not None:
        inputs["directory_rule"] = directory_rule
    return digest(inputs)


def covers(plan: PagePlan, described: dict[str, dict[str, str]]) -> bool:
    """Return whether a plan assigns exactly the described documents."""
    assigned = plan.assignment
    return len(assigned) == len(described) and all(key in described for key in assigned)


def plan_from_json(content: str) -> PagePlan | None:
    """Return a page plan recorded in a session, or None when the record is not a valid plan."""
    try:
        return PagePlan.model_validate_json(content)
    except ValueError:
        return None


def pages_for(plan: PagePlan, uris: list[str], roots: Iterable[str] = ()) -> list[dict[str, Any]]:
    """Return the planned pages a group of source URIs contributes to, in plan order.

    Each entry carries the page and the documents of the group that belong to it. A document
    that is not in the plan is reported under its own ID so the caller can fail the task.
    """
    grouped: dict[str, list[str]] = {}
    for uri in uris:
        grouped.setdefault(document_id(uri, roots), []).append(uri)
    result = []
    for page in plan.pages:
        documents = [document for document in page.documents if document in grouped]
        if documents:
            result.append(
                {
                    "path": page.path,
                    "title": page.title,
                    "documents": documents,
                    "all_documents": len(page.documents),
                }
            )
    unplanned = [document for document in grouped if plan.assigned(document) is None]
    if unplanned:
        raise CompileFailure(
            "PIPELINE_ERROR",
            f"Sources without a planned page: {unplanned[:3]}",
            stage="pipeline",
        )
    return result


__all__ = [
    "HEAD_CHARS",
    "PAGE_TYPES",
    "PLAN_BATCH",
    "Page",
    "PagePlan",
    "describe_documents",
    "document_id",
    "document_title",
    "pages_for",
    "plan_batches",
    "shard_pages",
    "plan_from_json",
    "plan_digest",
    "covers",
    "oversize_pages",
    "plan_pages",
    "split_oversize_pages",
    "subject_path",
    "resolve_document",
]
