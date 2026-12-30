"""Merge grouped Markdown and resolve output path collisions with isolated file workers."""

from collections import Counter

from openviking.utils.token_estimation import estimate_text_tokens
from vikingbot.compile.hashing import digest
from vikingbot.compile.pipeline_io import MAX_JOB_ATTEMPTS, bounded_jobs
from vikingbot.compile.renderer import output_path_key

MAX_REDUCE_ROUNDS = 3
# Maximum drafts merged by a single Reduce worker so large groups do not exhaust the turn budget.
MAX_DOCS_PER_MERGE = 8


async def _draft_tokens(runtime, doc, sizes):
    if doc.workspace_path not in sizes:
        sizes[doc.workspace_path] = estimate_text_tokens(
            await runtime.files.sandbox.read_file(doc.workspace_path)
        )
    return sizes[doc.workspace_path]


async def _pack_by_tokens(runtime, documents, limit, sizes, max_docs=MAX_DOCS_PER_MERGE):
    """Group drafts into sequential batches under the token and count budgets without splitting files."""
    batches, current, used = [], [], 0
    for doc in documents:
        size = await _draft_tokens(runtime, doc, sizes)
        if current and (used + size > limit or len(current) >= max_docs):
            batches.append(current)
            current, used = [], 0
        current.append(doc)
        used += size
    if current:
        batches.append(current)
    return batches


async def run(runtime, node, groups):
    """Produce Markdown per group; failed groups never contribute partial scratch files."""
    transform = getattr(runtime.contract, node.task)

    async def merge_batch(batch, name, historical_files=(), *, intermediate=False):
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
                "Read selected historical files before updating; preserve unrelated content. "
                "If a merged or updated page would become overly broad or long (>15-20 KB), "
                "split it by meaningful semantic subtopics (e.g. a concise overview page at the "
                "original path linked to focused subtopic pages); NEVER split mechanically into "
                "numbered parts like `_1`, `_2`, or `part-1`.",
                # A merge works from the drafts, which carry their citations, so the
                # worker gets no source list and no tool that opens the sources.
                {
                    "documents": [vars(doc) for doc in batch],
                    "historical_files": list(historical_files),
                    **({"draft_only": True} if not historical_files else {}),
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
        return await merge_batch(batch, f"{name}-b{index}", intermediate=True)

    async def merge(group):
        """Combine compatible facts without erasing version, applicability or source differences.

        A group exceeding the token budget is merged in batches first, and the pages of the
        batches are merged last, so one worker never holds more drafts than the limit.
        A level that does not reduce the page count has reached a stable result and is accepted.
        """
        documents = group.documents
        if len(documents) <= 1 and group.group_id != "all" and not group.target_uris:
            return documents
        limit = runtime.limits.merge_batch_tokens
        sizes = {}
        for level in range(MAX_REDUCE_ROUNDS):
            if not documents:
                return []
            total = sum([await _draft_tokens(runtime, doc, sizes) for doc in documents])
            if (total <= limit and len(documents) <= MAX_DOCS_PER_MERGE) or len(documents) == 1:
                return await merge_batch(
                    documents, f"{node.name}-{group.group_id}", group.target_uris
                )
            batches = await _pack_by_tokens(runtime, documents, limit, sizes)
            if len(batches) == 1:
                return await merge_batch(
                    documents, f"{node.name}-{group.group_id}", group.target_uris
                )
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
                return next_level
            documents = next_level
        return documents

    aliases = getattr(runtime, "merged_path_aliases", None)
    if aliases is None:
        aliases = {}
        try:
            runtime.merged_path_aliases = aliases
        except AttributeError:
            aliases = None

    async def merge_tracked(group):
        result = await merge(group)
        if aliases is not None and len(result) == 1:
            final_path = result[0].path
            final_key = output_path_key(final_path)
            for draft in group.documents:
                draft_key = output_path_key(draft.path)
                if draft_key != final_key:
                    aliases[draft_key] = final_path
        return result

    # Schedule heaviest groups first (LPT) while preserving original group order in returned outputs.
    indexed_groups = list(enumerate(groups))
    scheduled = sorted(
        indexed_groups,
        key=lambda item: (
            len(item[1].documents) + len(item[1].target_uris),
            len(item[1].documents),
        ),
        reverse=True,
    )

    async def merge_indexed(item):
        idx, group = item
        return idx, await merge_tracked(group)

    indexed_outputs = await bounded_jobs(
        scheduled,
        merge_indexed,
        concurrency=runtime.limits.merge_concurrency,
        failures=runtime.failures,
    )
    by_index = dict(indexed_outputs)
    return [document for idx in range(len(groups)) for document in by_index.get(idx, ())]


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
                    "Resolve the assigned Markdown path collision following the Skill. "
                    "Read every candidate; combine compatible contributions, deduplicate equivalent "
                    "content, or rename independent pages. Preserve unique facts, source citations, "
                    "conditions, applicability and conflicting claims. Write only the resolved "
                    "candidate files; do not generate extra indexes or unrelated pages. "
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
