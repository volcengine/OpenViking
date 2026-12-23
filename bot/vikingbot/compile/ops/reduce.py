"""Merge grouped Markdown and resolve output path collisions with isolated file workers."""

from collections import Counter

from vikingbot.compile.hashing import digest
from vikingbot.compile.pipeline_io import MAX_JOB_ATTEMPTS, bounded_jobs
from vikingbot.compile.renderer import output_path_key

MAX_REDUCE_LEVELS = 4


async def run(runtime, node, groups):
    """Produce Markdown per group; failed groups never contribute partial scratch files."""
    transform = getattr(runtime.contract, node.task)

    async def merge_batch(batch, name, historical_files=()):
        """Merge the drafts of one batch into finished pages."""
        refs = sorted({ref for doc in batch for ref in doc.source_refs})
        try:
            outputs = await runtime.generate(
                name,
                transform.instructions
                + "\nMerge duplicate facts and retain unique details, citations, "
                "conditions, conflicting claims and applicability. One group may produce multiple files. "
                "Read selected historical files before updating; preserve unrelated content.",
                # A merge works from the drafts, which carry their citations, so the
                # worker gets no source list and no tool that opens the sources.
                {
                    "documents": [vars(doc) for doc in batch],
                    "historical_files": list(historical_files),
                    "draft_only": not historical_files,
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

    async def merge_batch_of(item, name):
        """Merge one numbered batch of a large group."""
        index, batch = item
        return await merge_batch(batch, f"{name}-b{index}")

    async def merge_inventory(group):
        """Resolve page collisions, then apply the full synthesis once to the group handoff."""
        handoff = {}
        for doc in group.documents:
            producer = doc.workspace_path.rsplit("/output/", 1)[0]
            item = handoff.setdefault(
                producer,
                {
                    "paths": [],
                    "sources": [
                        runtime.evidence[ref]["uri"]
                        for ref in doc.source_refs
                        if ref in runtime.evidence
                    ],
                    **(
                        {"manifest": doc.manifest}
                        if doc.manifest is not None
                        else {"worker_summary": doc.worker_summary}
                    ),
                },
            )
            item["paths"].append(doc.path)
        pages = await resolve_files(runtime, group.documents)
        if not pages:
            return []
        refs = sorted({ref for doc in pages for ref in doc.source_refs})
        try:
            reports = await runtime.generate(
                f"{node.name}-{group.group_id}-summary",
                "Implement only the group-wide deliverables in the instructions below. "
                "The individual pages have already been prepared. Use merged_paths as the "
                "inventory of actual draft paths. Read the group handoff, which contains one "
                "record per contributing worker. Manifests are partial evidence. Recompute "
                "totals from deduplicated objects and reconcile their write status against "
                "merged_paths. Keep missing or ambiguous facts explicit. Write only consolidated "
                "group-level Markdown reports or lists, and the optional result.json. "
                "Give consolidated reports new paths outside merged_paths. "
                "Do not regenerate business pages, check the publication directory, or write the "
                "root index.\n" + transform.instructions,
                {
                    "group_handoff": list(handoff.values()),
                    "merged_paths": [doc.path for doc in pages],
                    "draft_only": True,
                },
                refs,
                stage="reduce",
            )
        except Exception as exc:
            runtime.failures.append(f"Group synthesis failed: {str(exc)[:500]}")
            return pages
        occupied = {output_path_key(doc.path) for doc in pages}
        for report in reports:
            path = output_path_key(report.path)
            if path in occupied:
                runtime.failures.append(f"Group synthesis attempted to reuse path: {report.path}")
                continue
            occupied.add(path)
            pages.append(report)
        return pages

    async def merge(group):
        """Combine compatible facts without erasing version, applicability or source differences.

        A group larger than the merge batch size is merged in batches first, and the pages of
        the batches are merged last, so one worker never holds more drafts than the limit.
        A level that does not reduce the page count has reached a stable result and is accepted.
        """
        documents = group.documents
        if len(documents) == 1 and runtime.profile and runtime.profile.map:
            # A declared Skill has its Map workers write finished pages.
            return documents
        limit = runtime.limits.merge_batch_size
        if (
            len(documents) > limit
            and group.group_id == "all"
            and not group.target_uris
            and not runtime.skill_target
            and any(
                isinstance(doc.manifest, dict) and isinstance(doc.manifest.get("objects"), list)
                for doc in documents
            )
        ):
            return await merge_inventory(group)
        level = 0
        while len(documents) > limit and level < MAX_REDUCE_LEVELS:
            batches = [
                documents[start : start + limit] for start in range(0, len(documents), limit)
            ]
            batch_name = f"{node.name}-{group.group_id}-l{level}"
            merged = await bounded_jobs(
                enumerate(batches),
                lambda item, name=batch_name: merge_batch_of(item, name),
                concurrency=runtime.limits.merge_concurrency,
            )
            next_level = [document for job in merged for document in job]
            if not next_level:
                return []
            if len(next_level) >= len(documents):
                documents = next_level
                break
            documents = next_level
            level += 1
        if len(documents) <= limit:
            documents = await merge_batch(
                documents, f"{node.name}-{group.group_id}", group.target_uris
            )
        return documents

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
    unique = [items[0] for items in candidates.values() if len(items) == 1]

    async def resolve(item):
        """Resolve one path and reserve its chosen output names without an intervening await."""
        path, items = item
        refs = sorted({ref for doc in items for ref in doc.source_refs})
        correction = ""
        try:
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


async def apply_history(runtime, documents):
    """Update path-matched existing pages one page at a time.

    Large groups can legitimately produce more pages than one merge batch. Their historical
    updates therefore run per output path instead of being blocked by page-count convergence
    or handed together to one oversized worker.
    """
    if not documents or getattr(runtime, "skill_target", False):
        return documents
    existing = getattr(runtime, "existing_target_uris", None) or {}
    if not existing:
        return documents

    async def update(document):
        key = output_path_key(document.path)
        uri = existing.get(key)
        if not uri or document.target_sha256:
            return [document]
        refs = sorted(document.source_refs)
        try:
            outputs = await runtime.generate(
                f"history-{digest(document.path)[:24]}",
                "Update the assigned existing Markdown page from the supplied draft following "
                "the Skill. Read the historical file first and preserve manual edits, unrelated "
                "content, source citations, conditions, conflicting claims and applicability. "
                "Write exactly one page at the same relative output path. Do not create extra pages.",
                {
                    "documents": [vars(document)],
                    "historical_files": [uri],
                },
                refs,
                stage="reduce",
            )
        except BaseException:
            for ref in refs:
                runtime.status[ref] = "failed"
            raise
        matching = [item for item in outputs if output_path_key(item.path) == key]
        if len(matching) != 1:
            raise ValueError(
                f"Historical update for {document.path} must write exactly one matching page"
            )
        return matching

    outputs = await bounded_jobs(
        documents,
        update,
        concurrency=runtime.limits.merge_concurrency,
        failures=runtime.failures,
    )
    return [document for job in outputs for document in job]
