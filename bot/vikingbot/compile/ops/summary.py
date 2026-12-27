"""Regenerate whole-Wiki reports from the prepared and existing page inventory."""

from dataclasses import replace

from openviking.core.namespace import relative_uri_path
from openviking.utils.path_safety import safe_join_viking_uri
from vikingbot.compile.hashing import content_hash
from vikingbot.compile.pipeline_io import read_existing
from vikingbot.compile.renderer import output_path_key


async def run(runtime, documents):
    """Run a declared whole-wiki report once over the finished page inventory."""
    transform = runtime.contract.summary
    if not transform or not documents:
        return documents
    occupied = {output_path_key(doc.path) for doc in documents}
    paths = list(getattr(transform, "paths", ()))
    existing = getattr(runtime, "existing_target_uris", {})
    report_keys = {output_path_key(path) for path in paths}
    if report_keys & occupied:
        runtime.failures.append("Wiki summary paths overlap with prepared topic pages.")
        return documents
    revisions = {}
    try:
        for path in paths:
            current = await read_existing(
                runtime.client, safe_join_viking_uri(runtime.target, path)
            )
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
            **({"summary": doc.worker_summary} if doc.worker_summary else {}),
        }
        for doc in documents
    ]
    inventory.extend(
        {"path": relative_uri_path(runtime.target, uri), "unchanged": True, "sources": []}
        for key, uri in existing.items()
        if key not in occupied | report_keys
    )
    refs = sorted({ref for doc in documents for ref in doc.source_refs})
    try:
        reports = await runtime.generate(
            "wiki-summary",
            "Read assignment.json and the finished page inventory. Write fresh Markdown "
            "reports using summary_paths when present, distinguishing unchanged pages from "
            "newly processed ones. Do not rewrite topic pages or the root index.\n"
            + transform.instructions,
            {"summary_inventory": inventory, "summary_paths": paths, "draft_only": True},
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
        documents.append(replace(report, target_sha256=revisions.get(report.path)))
    if reports and (missing := sorted(revisions.keys() - written)):
        runtime.failures.append(f"Wiki summary did not produce declared reports: {missing}")
    return documents
