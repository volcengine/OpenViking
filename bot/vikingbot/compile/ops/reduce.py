"""Merge grouped Markdown and resolve output path collisions with isolated file workers."""

from collections import Counter
from dataclasses import replace
from pathlib import PurePosixPath

from openviking.core.namespace import relative_uri_path
from openviking.utils.token_estimation import estimate_text_tokens
from vikingbot.compile.hashing import digest
from vikingbot.compile.models import COMPILE_STAGING_ROOT, TURN_CUT_BY_OUTPUT_LIMIT
from vikingbot.compile.pipeline_io import MAX_JOB_ATTEMPTS, bounded_jobs, token_chunks
from vikingbot.compile.renderer import output_path_key

MAX_REDUCE_ROUNDS = 3


def unused_path(path, occupied):
    """Allocate a portable path without taking another draft's proposed name."""
    original = PurePosixPath(path)
    suffix = 2
    while True:
        candidate = str(original.with_name(f"{original.stem}-{suffix}{original.suffix}"))
        key = output_path_key(candidate)
        if key not in occupied:
            occupied.add(key)
            return candidate
        suffix += 1


def reserve_group_paths(runtime, groups):
    """Keep separate subjects that routing assigned the same proposed output path."""
    existing = getattr(runtime, "existing_target_uris", {})
    occupied = set(existing) | {
        output_path_key(doc.path) for group in groups for doc in group.documents
    }
    owners = {}
    output = []
    for group in groups:
        if not group.routed:
            output.append(group)
            continue
        aliases = {}
        for doc in group.documents:
            key = output_path_key(doc.path)
            if (
                key not in existing
                and owners.setdefault(key, group.group_id) != group.group_id
                and key not in aliases
            ):
                aliases[key] = unused_path(doc.path, occupied)
        output.append(
            replace(
                group,
                documents=[
                    replace(doc, path=aliases[key], target_sha256=None)
                    if (key := output_path_key(doc.path)) in aliases
                    else doc
                    for doc in group.documents
                ],
                target_uris=[
                    uri
                    for uri in group.target_uris
                    if output_path_key(relative_uri_path(runtime.target, uri)) not in aliases
                ]
                if aliases
                else group.target_uris,
            )
        )
    return output


class DraftBudget:
    """Pack full Markdown bodies by estimated size, splitting oversized files losslessly."""

    def __init__(self, runtime):
        self.sandbox = runtime.files.sandbox
        self.limit = runtime.limits.merge_batch_tokens
        self.sizes = {}

    async def size(self, doc):
        if doc.workspace_path not in self.sizes:
            self.sizes[doc.workspace_path] = estimate_text_tokens(
                await self.sandbox.read_file(doc.workspace_path)
            )
        return self.sizes[doc.workspace_path]

    async def pack(self, documents):
        pieces = []
        for doc in documents:
            size = await self.size(doc)
            if size <= self.limit:
                pieces.append((size, doc))
                continue
            body = await self.sandbox.read_file(doc.workspace_path)
            root = f"{COMPILE_STAGING_ROOT}/reduce-inputs/{digest(doc.workspace_path)}"
            for index, piece in enumerate(token_chunks(body, self.limit)):
                path = f"{root}/{index}.md"
                await self.sandbox.write_file(path, piece)
                size = self.sizes[path] = estimate_text_tokens(piece)
                pieces.append((size, replace(doc, workspace_path=path)))
        batches = []
        remaining = []
        for i, (size, doc) in sorted(enumerate(pieces), key=lambda item: -item[1][0]):
            for j, space in enumerate(remaining):
                if size <= space:
                    remaining[j] -= size
                    batches[j].append((i, doc))
                    break
            else:
                remaining.append(self.limit - size)
                batches.append([(i, doc)])
        return [[doc for _, doc in sorted(batch)] for batch in batches]


async def run(runtime, node, groups):
    """Produce Markdown per group; failed groups never contribute partial scratch files."""
    transform = getattr(runtime.contract, node.task)

    async def merge_batch(batch, name, paths=(), *, intermediate=False):
        """Merge the drafts of one batch into finished pages."""
        refs = sorted({ref for doc in batch for ref in doc.source_refs})
        try:
            outputs = await runtime.generate(
                name,
                (
                    "This is one part of a large topic. Prepare Markdown for a later merge "
                    "using only these drafts. Do not write a wiki-wide report or index.\n"
                    if intermediate
                    else ""
                )
                + transform.instructions
                + "\nMerge duplicate facts and retain unique details, citations, "
                "conditions, conflicting claims and applicability. One group may produce multiple files. "
                "Use an existing path from target_paths only for the same subject.",
                # A merge works from the drafts, which carry their citations, so the
                # worker gets no source list and no tool that opens the sources.
                {
                    "documents": [vars(doc) for doc in batch],
                    "target_paths": list(paths),
                    "draft_only": True,
                },
                refs,
                stage="reduce",
            )
        except BaseException as exc:
            for ref in refs:
                runtime.status[ref] = "failed"
            if isinstance(exc, ValueError) and str(exc) == TURN_CUT_BY_OUTPUT_LIMIT:
                runtime.failures.append(
                    f"Reduce worker {name} hit the output limit; keeping its drafts."
                )
                return [replace(doc, preserve_separate=True) for doc in batch]
            raise
        if not outputs:
            for ref in refs:
                runtime.status[ref] = "unreferenced"
        return outputs

    async def merge_batch_of(item, name):
        """Merge one numbered batch of a large group."""
        index, batch = item
        return await merge_batch(batch, f"{name}-b{index}", intermediate=True)

    async def merge(group):
        """Pass independent pages through; consolidate large subjects in at most three rounds."""
        paths = [relative_uri_path(runtime.target, uri) for uri in group.target_uris]
        documents = group.documents
        if len(documents) <= 1 and group.group_id != "all":
            existing = getattr(runtime, "existing_target_uris", {})
            if (
                documents
                and group.routed
                and len(paths) == 1
                and output_path_key(documents[0].path) not in existing
                and PurePosixPath(paths[0]).parent == PurePosixPath(documents[0].path).parent
            ):
                return [replace(documents[0], path=paths[0], target_sha256=None)]
            return documents
        budget = DraftBudget(runtime)
        previous_layout = None
        for level in range(MAX_REDUCE_ROUNDS):
            if not documents:
                return []
            size = sum([await budget.size(doc) for doc in documents])
            if size <= budget.limit:
                return await merge_batch(documents, f"{node.name}-{group.group_id}", paths)
            batches = await budget.pack(documents)
            layout = sorted(sorted(output_path_key(doc.path) for doc in batch) for batch in batches)
            if layout == previous_layout:
                # Repeating the same batch boundaries cannot bring more drafts together.
                break
            previous_layout = layout
            batch_name = f"{node.name}-{group.group_id}-l{level}"
            merged = await bounded_jobs(
                enumerate(batches),
                lambda item, name=batch_name: merge_batch_of(item, name),
                concurrency=runtime.limits.merge_concurrency,
            )
            documents = [document for job in merged for document in job]
            if any(doc.preserve_separate for doc in documents):
                return [replace(doc, preserve_separate=True) for doc in group.documents]
        keys = {output_path_key(doc.path) for doc in documents}
        if len(keys) == len(documents):
            return documents
        runtime.failures.append(
            f"Reduce group {group.group_id} left multiple drafts for the same output path; "
            "keeping the candidates separately."
        )
        return [replace(doc, preserve_separate=True) for doc in documents]

    outputs = await bounded_jobs(
        reserve_group_paths(runtime, groups),
        merge,
        concurrency=runtime.limits.merge_concurrency,
        failures=runtime.failures,
    )
    return [document for job in outputs for document in job]


async def resolve_files(runtime, documents):
    """Resolve same-path Markdown candidates before publication, preserving unique outputs.

    File workers merge compatible content or rename independent pages. Output paths are
    reserved across workers; retries are bounded. Failed candidates remain unpublished and
    their sources are marked failed; cancellation propagates through the worker queue.
    """
    existing = getattr(runtime, "existing_target_uris", {})
    occupied = set(existing) | {output_path_key(doc.path) for doc in documents}
    candidates = {}
    for document in documents:
        candidates.setdefault(output_path_key(document.path), []).append(document)
    if len(candidates) == len(documents):
        return [items[0] for items in candidates.values()]
    reserved = {path: path for path in occupied}
    unique = [items[0] for items in candidates.values() if len(items) == 1]
    budget = DraftBudget(runtime)

    async def resolve(item):
        """Resolve one path and reserve its chosen output names without an intervening await."""
        path, items = item
        refs = sorted({ref for doc in items for ref in doc.source_refs})
        correction = ""
        try:
            exhausted = any(doc.preserve_separate for doc in items)
            if exhausted or sum([await budget.size(doc) for doc in items]) > budget.limit:
                if not exhausted:
                    runtime.failures.append(
                        f"Collision at {items[0].path} exceeded the Reduce budget; "
                        "keeping the candidates at separate paths."
                    )
                first = next((doc for doc in items if doc.target_sha256), items[0])
                kept = [first]
                for doc in items:
                    if doc is first:
                        continue
                    name = unused_path(doc.path, occupied)
                    reserved[output_path_key(name)] = path
                    kept.append(replace(doc, path=name, target_sha256=None))
                return kept
            for _ in range(MAX_JOB_ATTEMPTS):
                outputs = await runtime.generate(
                    f"reduce_merge-{digest(path)[:24]}",
                    "Resolve only the assigned Markdown path. Read the candidate files in "
                    "assignment.json. Keep the assigned path when merging compatible candidates "
                    "and preserve their unique facts, citations, conditions, and conflicts. "
                    "Rename a candidate only when it describes an independent subject. "
                    "Write only the resolved candidate Markdown and finish. "
                    "Output paths must be unique under Unicode NFC normalization and case folding. "
                    + correction,
                    # Like a merge, a path collision is resolved from the drafts; the
                    # worker gets no source list and no tool that opens the sources.
                    {
                        "path": items[0].path,
                        "documents": [vars(doc) for doc in items],
                        "draft_only": True,
                    },
                    refs,
                    stage="reduce",
                )
                if not outputs:
                    raise ValueError(f"No Markdown outputs resolve {path}")
                foreign = [
                    doc.path
                    for doc in outputs
                    if reserved.get(output_path_key(doc.path), path) != path
                ]
                kept = [doc for doc in outputs if doc.path not in foreign]
                counts = Counter(output_path_key(doc.path) for doc in kept)
                blocked = {doc.path for doc in kept if counts[output_path_key(doc.path)] > 1}
                if kept and not blocked and not foreign:
                    reserved.update((output_path_key(doc.path), path) for doc in kept)
                    occupied.update(output_path_key(doc.path) for doc in kept)
                    return kept
                correction += (
                    f"Choose distinct names in place of {sorted(blocked | set(foreign))}. "
                )
            raise ValueError(
                f"Output paths conflict within or across jobs: {sorted(blocked or foreign)}"
            )
        except BaseException:
            for ref in refs:
                runtime.status[ref] = "failed"
            raise

    resolved = await bounded_jobs(
        ((path, items) for path, items in candidates.items() if len(items) > 1),
        resolve,
        concurrency=runtime.limits.merge_concurrency,
        failures=runtime.failures,
    )
    return unique + [doc for job in resolved for doc in job]
