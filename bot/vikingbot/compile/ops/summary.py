"""Regenerate whole-Wiki reports from the prepared and existing page inventory."""

import json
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

# Keep summary_inventory.jsonl comfortably within a single read_file turn so the
# summary worker never triggers context compaction / re-read loops on large wikis.
SUMMARY_INVENTORY_MAX_CHARS = 32_000


def _inventory_jsonl_chars(entries: list[dict]) -> int:
    return sum(len(json.dumps(item, ensure_ascii=False)) + 1 for item in entries)


def _compact_inventory(
    entries: list[dict], *, max_chars: int = SUMMARY_INVENTORY_MAX_CHARS
) -> list[dict]:
    """Bound summary_inventory.jsonl size while preserving every page path."""
    if not entries or _inventory_jsonl_chars(entries) <= max_chars:
        return entries

    # Stage 1: drop verbose per-page fields (sources list and worker_summary)
    # while keeping source_count so the worker retains coverage signals.
    compacted: list[dict] = []
    for item in entries:
        narrowed = {k: v for k, v in item.items() if k not in ("sources", "summary")}
        sources = item.get("sources")
        if isinstance(sources, list) and sources:
            narrowed["source_count"] = len(sources)
        compacted.append(narrowed)
    if _inventory_jsonl_chars(compacted) <= max_chars:
        return compacted

    # Stage 2: progressively tighten open_questions and description lengths.
    for oq_limit, desc_limit in ((240, 160), (120, 100), (0, 80), (0, 0)):
        trimmed: list[dict] = []
        for item in compacted:
            copy_item = dict(item)
            if oq_limit == 0:
                copy_item.pop("open_questions", None)
            elif "open_questions" in copy_item and len(copy_item["open_questions"]) > oq_limit:
                copy_item["open_questions"] = copy_item["open_questions"][:oq_limit]
            if desc_limit == 0:
                copy_item.pop("description", None)
            elif "description" in copy_item and len(copy_item["description"]) > desc_limit:
                copy_item["description"] = copy_item["description"][:desc_limit]
            trimmed.append(copy_item)
        if _inventory_jsonl_chars(trimmed) <= max_chars:
            return trimmed
        compacted = trimmed

    # Stage 3: ultra-large wiki fallback — keep path, optional unfixed_conflicts, and short title.
    minimal: list[dict] = []
    for item in compacted:
        base: dict = {"path": item["path"]}
        if item.get("unchanged"):
            base["unchanged"] = True
        if item.get("unfixed_conflicts"):
            base["unfixed_conflicts"] = item["unfixed_conflicts"]
        if item.get("title"):
            base["title"] = str(item["title"])[:60]
        minimal.append(base)
    if _inventory_jsonl_chars(minimal) <= max_chars:
        return minimal
    return [
        {
            "path": item["path"],
            **(
                {"unfixed_conflicts": item["unfixed_conflicts"]}
                if item.get("unfixed_conflicts")
                else {}
            ),
        }
        for item in minimal
    ]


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


# Cap total staged previous summary content (hubs + topic subpages) to keep prompts bounded.
PREVIOUS_SUMMARY_MAX_CHARS = 180_000
# Cap any single previous hub report staged verbatim so oversized legacy monoliths do not
# crowd out incremental inventory or discourage splitting when the Skill requests subpages.
PREVIOUS_HUB_MAX_CHARS = 60_000


def _bound_previous_report(text: str, max_chars: int) -> str:
    """Truncate an oversized previous report preserving head and tail context."""
    if len(text) <= max_chars:
        return text
    head_len = int(max_chars * 0.65)
    tail_len = max_chars - head_len
    omitted = len(text) - max_chars
    return (
        text[:head_len]
        + f"\n\n[... {omitted} chars of oversized previous report omitted ...]\n\n"
        + text[-tail_len:]
    )


def _subpage_prefixes(paths: list[str]) -> tuple[str, ...]:
    """Return allowed subpage directory prefixes (e.g. 'open-questions/') for declared report paths."""
    prefixes: list[str] = []
    for path in paths:
        norm = path.strip("/")
        if norm.lower().endswith(".md") and len(norm) > 3:
            prefixes.append(norm[:-3] + "/")
    return tuple(dict.fromkeys(prefixes))


def _is_summary_subpage(rel_path: str, prefixes: tuple[str, ...]) -> bool:
    """Return whether rel_path is a Markdown subpage under one of the declared report directories."""
    norm = rel_path.strip("/")
    return norm.lower().endswith(".md") and any(norm.startswith(prefix) for prefix in prefixes)


async def run(runtime, documents):
    """Run a declared whole-wiki report once over the finished page inventory."""
    transform = runtime.contract.summary
    if not transform or not documents:
        return documents
    occupied = {output_path_key(doc.path) for doc in documents}
    paths = list(getattr(transform, "paths", ()))
    subpage_prefixes = _subpage_prefixes(paths)
    existing = getattr(runtime, "existing_target_uris", {})
    report_keys = {output_path_key(path) for path in paths}
    existing_subpages: list[tuple[str, str]] = []
    for key, uri in existing.items():
        rel = relative_uri_path(runtime.target, uri)
        if rel and _is_summary_subpage(rel, subpage_prefixes):
            existing_subpages.append((rel, uri))
            report_keys.add(key)
    existing_subpages.sort()
    if report_keys & occupied:
        runtime.failures.append("Wiki summary paths overlap with prepared topic pages.")
        return documents
    revisions: dict[str, str | None] = {}
    previous_reports: dict[str, str] = {}
    staged_chars = 0
    try:
        for path in paths:
            current = await read_existing(
                runtime.client, safe_join_viking_uri(runtime.target, path)
            )
            revisions[path] = content_hash(current) if current is not None else None
            if current is not None:
                try:
                    decoded = current.decode("utf-8")
                    bounded = _bound_previous_report(decoded, PREVIOUS_HUB_MAX_CHARS)
                    previous_reports[path] = bounded
                    staged_chars += len(bounded)
                except UnicodeDecodeError:
                    pass
        for rel, uri in existing_subpages:
            current = await read_existing(runtime.client, uri)
            revisions[rel] = content_hash(current) if current is not None else None
            if current is not None and staged_chars < PREVIOUS_SUMMARY_MAX_CHARS:
                try:
                    decoded = current.decode("utf-8")
                    if staged_chars + len(decoded) <= PREVIOUS_SUMMARY_MAX_CHARS:
                        previous_reports[rel] = decoded
                        staged_chars += len(decoded)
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
        inventory.extend({"path": rel, "unchanged": True, "sources": []} for rel in unchanged_uris)
    inventory = _compact_inventory(inventory)
    refs = sorted({ref for doc in documents for ref in doc.source_refs})
    subpage_hint = (
        f" Subpages under {', '.join(subpage_prefixes)} are allowed when the Skill requests them; "
        "existing_summary_subpages lists the exact subpages currently on disk (an empty list [] "
        "means no subpages exist yet—do not claim subpages are retained on disk unless listed "
        "there). Reuse existing_summary_subpages and output only the hub report plus added or "
        "modified subpages."
        if subpage_prefixes
        else ""
    )
    incremental_hint = (
        " Previous report(s) are staged in previous_summary_files; update them by integrating "
        "the newly processed pages in summary_inventory while preserving still-relevant themes, "
        "details, and links. Untouched subpages listed in existing_summary_subpages remain "
        "preserved on disk."
        if previous_reports
        else ""
    )
    payload = {
        "summary_inventory": inventory,
        "summary_paths": paths,
        "draft_only": True,
        **(
            {"existing_summary_subpages": [rel for rel, _ in existing_subpages]}
            if subpage_prefixes
            else {}
        ),
        **(
            {
                "previous_reports": previous_reports,
                "unchanged_page_count": len(unchanged_uris),
            }
            if previous_reports
            else {}
        ),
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
            + subpage_hint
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
        allowed = (
            report.path in revisions
            or _is_summary_subpage(report.path, subpage_prefixes)
            or (not paths and key not in existing)
        )
        if not allowed:
            runtime.failures.append(f"Wiki summary has no declared output path for {report.path}.")
            continue
        occupied.add(key)
        written.add(report.path)
        documents.append(replace(report, target_sha256=revisions.get(report.path)))
    required_paths = set(paths)
    if reports and (missing := sorted(required_paths - written)):
        runtime.failures.append(f"Wiki summary did not produce declared reports: {missing}")
    return documents
