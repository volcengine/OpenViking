"""Regenerate whole-Wiki reports from the prepared and existing page inventory."""

import re
from dataclasses import replace

from openviking.core.namespace import relative_uri_path
from openviking.storage.manual_conflicts import conflict_tags_from_content
from openviking.utils.path_safety import safe_join_viking_uri
from vikingbot.compile.hashing import content_hash
from vikingbot.compile.page_plan import document_id
from vikingbot.compile.pipeline_io import read_existing
from vikingbot.compile.renderer import declared_frontmatter, output_path_key

_OPEN_QUESTIONS_SECTION = re.compile(
    r"(?mi)^##[ \t]+(?:open[ \t]+questions|gaps|limitations|unresolved)[^\r\n]*\r?\n(.*?)(?=\r?\n##[ \t]+|\r?\n<!--|\Z)",
    re.DOTALL,
)


def _page_metadata(path: str, raw: bytes) -> dict:
    """Extract compact page metadata (title, type, description, open questions, conflicts)."""
    meta: dict = {}
    fm = declared_frontmatter(path, raw) or {}
    for key in ("type", "title", "description"):
        val = fm.get(key)
        if isinstance(val, str) and val.strip():
            meta[key] = " ".join(val.split())[:300]
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        return meta
    match = _OPEN_QUESTIONS_SECTION.search(text)
    if match:
        excerpt = " ".join(match.group(1).split())[:500]
        if excerpt:
            meta["open_questions"] = excerpt
    try:
        conflicts = conflict_tags_from_content(text)
    except Exception:
        conflicts = []
    unfixed = [c for c in conflicts if isinstance(c, dict) and c.get("state") == "unfixed"]
    if unfixed:
        meta["unfixed_conflicts"] = len(unfixed)
    return meta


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
    previous_reports: dict[str, str] = {}
    try:
        for path in paths:
            current = await read_existing(
                runtime.client, safe_join_viking_uri(runtime.target, path)
            )
            revisions[path] = content_hash(current) if current is not None else None
            if current is not None:
                try:
                    previous_reports[path] = current.decode("utf-8")
                except UnicodeDecodeError:
                    pass
    except Exception as exc:
        runtime.failures.append(f"Could not read current Wiki summary revisions: {str(exc)[:400]}")
        return documents
    roots = getattr(getattr(runtime, "request", None), "from_", ()) or ()
    inventory = []
    for doc in documents:
        raw_sources = sorted(
            {runtime.evidence[ref]["uri"] for ref in doc.source_refs if ref in runtime.evidence}
        )
        doc_sources = sorted({document_id(uri, roots) for uri in raw_sources})
        entry = {
            "path": doc.path,
            "sources": doc_sources if len(documents) > 20 else raw_sources,
            **({"summary": doc.worker_summary} if doc.worker_summary else {}),
        }
        try:
            raw = await runtime.files.sandbox.read_file_bytes(doc.workspace_path)
            entry.update(_page_metadata(doc.path, raw))
        except Exception:
            pass
        inventory.append(entry)
    unchanged_uris = [
        relative_uri_path(runtime.target, uri)
        for key, uri in existing.items()
        if key not in occupied | report_keys
    ]
    if not previous_reports:
        inventory.extend(
            {"path": rel, "unchanged": True, "sources": []}
            for rel in unchanged_uris
        )
    refs = sorted({ref for doc in documents for ref in doc.source_refs})
    incremental_hint = (
        " Previous report(s) are staged in previous_summary_files; update them by integrating "
        "the newly processed pages in summary_inventory while preserving still-relevant themes "
        "and keeping the report concise."
        if previous_reports
        else ""
    )
    payload = {
        "summary_inventory": inventory,
        "summary_paths": paths,
        "draft_only": True,
        **({"previous_reports": previous_reports, "unchanged_page_count": len(unchanged_uris)} if previous_reports else {}),
    }
    try:
        reports = await runtime.generate(
            "wiki-summary",
            "Read assignment.json and the finished page inventory. Write fresh Markdown "
            "reports using summary_paths when present, distinguishing unchanged pages from "
            "newly processed ones. Include valid YAML frontmatter (type, title, description, "
            "tags), link only to page paths listed in summary_inventory or retained from "
            "previous_summary_files, and end with an empty CONFLICTS_CONTENT comment. Do not "
            "rewrite topic pages or the root index."
            + incremental_hint
            + "\n"
            + transform.instructions,
            payload,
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
