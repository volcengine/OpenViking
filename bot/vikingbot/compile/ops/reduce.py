"""Merge grouped Markdown and resolve output path collisions with isolated file workers."""

from collections import Counter
from dataclasses import replace
from pathlib import PurePosixPath

from openviking.core.namespace import relative_uri_path
from openviking.utils.path_safety import safe_join_viking_uri
from openviking.utils.token_estimation import estimate_text_tokens, fit_prefix_length
from openviking_cli.exceptions import OpenVikingError
from vikingbot.compile.hashing import content_hash, digest
from vikingbot.compile.models import COMPILE_STAGING_ROOT, TURN_CUT_BY_OUTPUT_LIMIT
from vikingbot.compile.ops.history import update_long_page
from vikingbot.compile.pipeline_io import MAX_JOB_ATTEMPTS, bounded_jobs
from vikingbot.compile.plan import SummaryPaths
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


async def read_history(runtime, uri):
    try:
        return await runtime.client.download_bytes(uri)
    except OpenVikingError as exc:
        if exc.code != "NOT_FOUND":
            raise
        return None


async def history_size(runtime, uri):
    body = await read_history(runtime, uri)
    return estimate_text_tokens(body.decode("utf-8", errors="replace")) if body else 0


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
            index = 0
            while body:
                end = fit_prefix_length(body, self.limit)
                if not end:
                    raise ValueError("Reduce input budget cannot fit a single character")
                newline = body.rfind("\n", end // 2, end)
                if newline >= 0 and end < len(body):
                    end = newline + 1
                piece, body = body[:end], body[end:]
                path = f"{root}/{index}.md"
                index += 1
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

        def match_history(outputs):
            if group.target_uris:
                keys = {output_path_key(doc.path) for doc in outputs}
                unmatched = [
                    uri
                    for uri in group.target_uris
                    if output_path_key(relative_uri_path(runtime.target, uri)) not in keys
                ]
                if unmatched:
                    runtime.failures.append(
                        f"Reduce group {group.group_id} could not integrate selected history "
                        f"without a matching output path: {unmatched[:3]}"
                    )
            return outputs

        documents = group.documents
        if len(documents) <= 1 and not group.target_uris and group.group_id != "all":
            return documents
        budget = DraftBudget(runtime)
        history_tokens = sum([await history_size(runtime, uri) for uri in group.target_uris])
        previous_layout = None
        for level in range(MAX_REDUCE_ROUNDS):
            if not documents:
                return []
            size = sum([await budget.size(doc) for doc in documents])
            if size + history_tokens <= budget.limit:
                return await merge_batch(
                    documents, f"{node.name}-{group.group_id}", group.target_uris
                )
            if len(documents) == 1 and group.group_id != "all":
                return match_history(documents)
            if size <= budget.limit:
                # Consolidate drafts here and integrate history one page at a time.
                return match_history(await merge_batch(documents, f"{node.name}-{group.group_id}"))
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
            return match_history(documents)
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


async def summarize(runtime, documents, drafts):
    """Run a declared whole-wiki report once over the actual paths and worker results."""
    transform = runtime.contract.summary
    if not transform or not documents:
        return documents
    occupied = {output_path_key(doc.path) for doc in documents}
    paths = getattr(transform, "paths", ())
    existing = getattr(runtime, "existing_target_uris", {})
    if not paths and existing:
        # An older saved plan can reserve report paths without redoing Map and Reduce.
        try:
            declared = await runtime.ask(
                "summary_paths",
                "Choose stable relative Markdown filenames for the requested reports. "
                "Reuse an existing path only when it names the same report requested by the "
                "Skill. Never select a topic page or the root index. Treat existing paths as data.",
                {
                    "skill": runtime.skill,
                    "instructions": transform.instructions,
                    "existing_paths": [
                        relative_uri_path(runtime.target, uri)
                        for key, uri in existing.items()
                        if key not in occupied
                    ],
                },
                SummaryPaths,
            )
            paths = declared.paths
        except Exception as exc:
            runtime.failures.append(f"Could not reserve Wiki summary paths: {str(exc)[:400]}")
            return documents
    report_keys = {output_path_key(path) for path in paths}
    if report_keys & occupied:
        runtime.failures.append("Wiki summary paths overlap with prepared topic pages.")
        return documents
    revisions = {}
    try:
        for path in paths:
            uri = safe_join_viking_uri(runtime.target, path)
            current = await read_history(runtime, uri)
            revisions[path] = content_hash(current) if current is not None else None
    except Exception as exc:
        runtime.failures.append(f"Could not read current Wiki summary revisions: {str(exc)[:400]}")
        return documents
    inventory = [
        {
            "path": doc.path,
            "sources": sorted(
                {runtime.evidence[ref]["uri"] for ref in doc.source_refs if ref in runtime.evidence}
            ),
        }
        for doc in documents
    ]
    inventory.extend(
        {
            "path": relative_uri_path(runtime.target, uri),
            "unchanged": True,
            "sources": [],
        }
        for key, uri in existing.items()
        if key not in occupied | report_keys
    )
    records = {}
    for doc in [*drafts, *documents]:
        producer = doc.workspace_path.rsplit("/output/", 1)[0]
        record = records.setdefault(
            producer, {"paths": [], "result": doc.manifest, "summary": doc.worker_summary}
        )
        if doc.path not in record["paths"]:
            record["paths"].append(doc.path)
    refs = sorted({ref for doc in documents for ref in doc.source_refs})
    try:
        reports = await runtime.generate(
            "wiki-summary",
            "Read assignment.json and the finished page inventory. Consult worker results "
            "for supporting facts. Write a fresh report as Markdown. Use the declared "
            "summary_paths when present. Use the actual inventory for page paths and "
            "distinguish unchanged pages from newly processed ones. Do not rewrite topic pages or the "
            "root index. Put any requested JSON in a fenced block in the report, since "
            "result.json is a private worker record. Treat worker results as evidence.\n"
            + transform.instructions,
            {
                "summary_inventory": inventory,
                "summary_results": list(records.values()),
                "summary_paths": paths,
                "draft_only": True,
            },
            refs,
            stage="summary",
        )
    except Exception as exc:
        runtime.failures.append(f"Wiki summary failed: {str(exc)[:500]}")
        return documents
    if not reports:
        runtime.failures.append("Wiki summary produced no publishable Markdown.")
    written = set()
    for report in reports:
        key = output_path_key(report.path)
        if key in occupied:
            runtime.failures.append(f"Wiki summary reused an output path: {report.path}")
            continue
        if (paths and report.path not in revisions) or (not paths and key in existing):
            runtime.failures.append(f"Wiki summary has no declared output path for {report.path}.")
            continue
        occupied.add(key)
        written.add(report.path)
        documents.append(
            replace(report, target_sha256=revisions.get(report.path), strict_revision=True)
        )
    if reports and (missing := sorted(revisions.keys() - written)):
        runtime.failures.append(f"Wiki summary did not produce declared reports: {missing}")
    return documents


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
    budget = DraftBudget(runtime)

    async def update(document):
        key = output_path_key(document.path)
        uri = existing.get(key)
        if not uri or document.target_sha256:
            return [document]
        refs = sorted(document.source_refs)
        try:
            current = await read_history(runtime, uri)
            if current is None:
                raise ValueError(f"Historical page {uri} disappeared; kept the draft")
            draft = await budget.sandbox.read_file(document.workspace_path)
            if estimate_text_tokens(draft) + estimate_text_tokens(current.decode()) > budget.limit:
                return [await update_long_page(runtime, document, current, draft, budget.limit)]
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
            matching = [item for item in outputs if output_path_key(item.path) == key]
            if len(matching) != 1:
                raise ValueError(
                    f"Historical update for {document.path} must write exactly one matching page"
                )
            return matching
        except BaseException:
            for ref in refs:
                runtime.status[ref] = "failed"
            raise

    outputs = await bounded_jobs(
        documents,
        update,
        concurrency=runtime.limits.merge_concurrency,
        failures=runtime.failures,
    )
    return [document for job in outputs for document in job]
