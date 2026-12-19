"""Merge grouped Markdown and resolve output path collisions with isolated file workers."""

from collections import Counter
from functools import partial

from vikingbot.compile.hashing import digest
from vikingbot.compile.pipeline_io import MAX_JOB_ATTEMPTS, bounded_jobs
from vikingbot.compile.renderer import output_path_key


async def run(runtime, node, groups):
    """Produce Markdown per group; failed groups never contribute partial scratch files."""
    transform = getattr(runtime.contract, node.task)

    async def merge_batch(batch, name, historical_files=(), *, feedback=""):
        """Merge the drafts of one batch into finished pages."""
        refs = sorted({ref for doc in batch for ref in doc.source_refs})
        try:
            outputs = await runtime.generate(
                name,
                transform.instructions
                + "\nMerge duplicate facts and retain unique details, citations, "
                "conditions, conflicting claims and applicability. One group may produce multiple files. "
                "Read selected historical files before updating; preserve unrelated content."
                + feedback,
                # A merge works from the drafts, which carry their citations, so the
                # worker gets no source list and no tool that opens the sources.
                {
                    "documents": [vars(doc) for doc in batch],
                    "historical_files": list(historical_files),
                },
                refs,
                stage="reduce",
            )
        except BaseException:
            for ref in refs:
                runtime.status[ref] = "failed"
            raise
        if not outputs:
            for ref in refs:
                runtime.status[ref] = "unreferenced"
        return outputs

    async def merge_batch_of(item, name, feedback):
        """Merge one numbered batch of a large group."""
        index, batch = item
        return await merge_batch(batch, f"{name}-b{index}", feedback=feedback)

    async def merge(group):
        """Combine compatible facts without erasing version, applicability or source differences.

        A group larger than the merge batch size is merged in batches first, and the pages of
        the batches are merged last, so one worker never holds more drafts than the limit.
        """
        documents = group.documents
        if len(documents) == 1 and runtime.profile and runtime.profile.map:
            # A declared Skill has its Map workers write finished pages.
            return documents
        limit = runtime.limits.merge_batch_size
        level = 0
        while len(documents) > limit:
            batches = [
                documents[start : start + limit] for start in range(0, len(documents), limit)
            ]
            feedback = ""
            for attempt in range(1, MAX_JOB_ATTEMPTS + 1):
                merged = await bounded_jobs(
                    enumerate(batches),
                    partial(
                        merge_batch_of,
                        name=f"{node.name}-{group.group_id}-l{level}",
                        feedback=feedback,
                    ),
                    concurrency=runtime.limits.merge_concurrency,
                )
                next_level = [document for job in merged for document in job]
                if len(next_level) < len(documents):
                    break
                # Only the final merge can update existing pages.
                if not group.target_uris:
                    return next_level
                feedback = (
                    f"\nAttempt {attempt} did not reduce the group: {len(documents)} input pages "
                    f"produced {len(next_level)} pages across all batches. Consolidate related "
                    "drafts in this batch into fewer pages without losing facts or citations."
                )
            else:
                raise ValueError("Merge made no progress before applying historical edits")
            documents = next_level
            level += 1
        return await merge_batch(documents, f"{node.name}-{group.group_id}", group.target_uris)

    outputs = await bounded_jobs(
        groups,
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
    candidates = {}
    for document in documents:
        candidates.setdefault(output_path_key(document.path), []).append(document)
    if len(candidates) == len(documents):
        return documents
    reserved = {path: path for path in candidates}
    display_paths = {path: items[0].path for path, items in candidates.items()}
    unique = [items[0] for items in candidates.values() if len(items) == 1]

    async def resolve(item):
        """Resolve one path and reserve its chosen output names without an intervening await."""
        path, items = item
        refs = sorted({ref for doc in items for ref in doc.source_refs})
        try:
            for _ in range(MAX_JOB_ATTEMPTS):
                outputs = await runtime.generate(
                    f"reduce_merge-{digest(path)[:24]}",
                    "Resolve the assigned Markdown path collision following the Skill. "
                    "Read every candidate; combine compatible contributions, deduplicate equivalent "
                    "content, or rename independent pages. Preserve unique facts, source citations, "
                    "conditions, applicability and conflicting claims. Write only the resolved "
                    "candidate files; do not generate extra indexes or unrelated pages. "
                    "reserved_paths belong to other outputs and must not be written. "
                    "Output paths must be unique under Unicode NFC normalization and case folding.",
                    # Like a merge, a path collision is resolved from the drafts; the
                    # worker gets no source list and no tool that opens the sources.
                    {
                        "path": items[0].path,
                        "documents": [vars(doc) for doc in items],
                        "reserved_paths": sorted(
                            display_paths[p] for p, owner in reserved.items() if owner != path
                        ),
                    },
                    refs,
                    stage="reduce",
                )
                if not outputs:
                    raise ValueError(f"No Markdown outputs resolve {path}")
                # A file written under another page's path is not this job's to publish.
                # The job's own files stand without it; they are not written again.
                foreign = [
                    doc.path
                    for doc in outputs
                    if reserved.get(output_path_key(doc.path), path) != path
                ]
                kept = [doc for doc in outputs if doc.path not in foreign]
                counts = Counter(output_path_key(doc.path) for doc in kept)
                blocked = {doc.path for doc in kept if counts[output_path_key(doc.path)] > 1}
                if kept and not blocked:
                    reserved.update((output_path_key(doc.path), path) for doc in kept)
                    display_paths.update((output_path_key(doc.path), doc.path) for doc in kept)
                    return kept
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
