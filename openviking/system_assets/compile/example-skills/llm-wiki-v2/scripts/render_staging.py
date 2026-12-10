#!/usr/bin/env python3
"""Stage 3 of the LLM Wiki compile: turn worker output into final Wiki pages, deterministically.

Usage:
    python3 render_staging.py --workspace <dir> [--shard <shard_id>] [--check-only]

Reads ledger.json, the baseline pages, and everything the workers wrote under extractions/
(page files with [[Cx]]...[[/Cx]] anchors, and each shard's result.json). It checks the
material it needs in order to compile, then writes:
    staging_to/**            final pages, index.md included
    render_report.json       what was built: pages, records, conflicts, merges
    write_manifest.json      what Stage 4 should write, create or replace, and what is unchanged

Everything a model could get wrong by hand is done here: the exact match_text of a record is
the anchored sentence itself, timestamps are read from the clock, "--" is escaped so the
trailing comment cannot be cut short, Sources is rebuilt from the citations, and human
resolutions from the baseline are carried over untouched. A structural problem is reported
with a code and the file to fix, and nothing is staged until all of them are gone.
"""

import argparse
import json
import re
import shutil
import sys
import time
from collections import Counter, OrderedDict, defaultdict
from datetime import datetime, timezone
from pathlib import Path

from _common import (
    ANCHOR_RE,
    HUMAN_FIX_PLAN,
    is_anchor_text,
    normalise_title,
    parse_frontmatter as _parse_fm,
    prose_bytes,
    read_entry,
    safe_name,
)

ALLOWED_TYPES = ("entity", "concept", "method", "comparison", "analysis", "summary")
FORBIDDEN_BASENAMES = {".overview.md", ".abstract.md", "AGENTS.md", "CLAUDE.md"}
FIELD_ORDER = ("match_text", "problem_description", "reason", "severity", "state", "begin_time", "fix_plan", "fix_time", "resolution_basis", "conflict_type", "resolved_by")
SEVERITIES = ("high", "medium", "low")
CONFLICT_TYPES = ("fact", "opinion", "human_conclusion")
LEFTOVER_RE = re.compile(r"\[\[/?[A-Za-z0-9][A-Za-z0-9_-]*\]\]")
H1_RE = re.compile(r"^# (.+?)\s*$", re.MULTILINE)
H2_RE = re.compile(r"^## (.+?)\s*$", re.MULTILINE)
# [label](target) or [label](<target with spaces>), each optionally followed by #fragment
LINK_RE = re.compile(r"\[([^\]]*)\]\((?:<([^>]+?)>|([^\s)]+))\)?")
SOURCES_HEADINGS = ("sources", "source", "来源", "参考资料", "references")
SIZE_TOLERANCE = 1.3  # matches gate_check.py: max ratio over shard budget_bytes before flagging SIZE_BUDGET


class Problems:
    """Structural problems, each with a gate code, where it is, and what to do."""

    def __init__(self):
        self.items = []

    def add(self, code: str, where: str, detail: str) -> None:
        self.items.append({"code": code, "where": where, "detail": detail})

    def __bool__(self) -> bool:
        return bool(self.items)


def norm(text: str) -> str:
    return re.sub(r"\s+", " ", text.replace("\u00a0", " ").replace("\u200b", "")).strip()


def parse_frontmatter(text: str) -> tuple:
    fm, body, _ = _parse_fm(text, parse_lists=True)
    return fm, body


def load_extractions(workspace: Path, shards: list, ledger: dict, problems: Problems) -> "OrderedDict[str, dict]":
    extractions: "OrderedDict[str, dict]" = OrderedDict()
    for shard in shards:
        root = workspace / "extractions" / shard["id"]
        result_path = root / "result.json"
        if not result_path.is_file():
            problems.add("EXTRACTION_MISSING", shard["id"], f"{result_path.as_posix()} not found; run the worker for this shard")
            continue
        try:
            result = json.loads(result_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as error:
            problems.add("RESULT_JSON", shard["id"], f"invalid JSON: {error}")
            continue
        pages = []
        for path in sorted((root / "pages").rglob("*.md")) if (root / "pages").is_dir() else []:
            try:
                pages.append({"file": path, "text": path.read_bytes().decode("utf-8")})
            except UnicodeError as error:
                problems.add("PAGE_FORMAT", path.as_posix(), f"not UTF-8: {error}")
        # A shard that only handles deletions has no source to write a page about.
        if not pages and any(entry.get("shard") == shard["id"] for entry in ledger.get("sources") or []):
            problems.add("EXTRACTION_MISSING", shard["id"], "no page files under pages/")
        extractions[shard["id"]] = {"pages": pages, "result": result}
    return extractions


class Sources:
    """Source texts for quote checks, read on demand."""

    def __init__(self, ledger: dict, workspace: Path):
        self.workspace = workspace
        self.by_id = {entry["id"]: entry for entry in ledger["sources"]}
        self.by_cite = {entry["cite"]: entry for entry in ledger["sources"]}
        self.by_stem = {Path(entry["id"]).stem: entry for entry in ledger["sources"]}
        self.by_doc_id: dict = {}
        self.by_doc_stem: dict = {}
        for entry in ledger["sources"]:
            doc_id = entry.get("doc_id")
            if doc_id and doc_id not in self.by_doc_id:
                self.by_doc_id[doc_id] = entry
                self.by_doc_stem.setdefault(Path(doc_id).stem, entry)
        # Task sheets number logical docs when present, otherwise physical sources.
        numbered = ledger.get("logical_docs") or ledger["sources"]
        self.by_number = {}
        for number, item in enumerate(numbered, 1):
            target = (item.get("chunks") or [item["id"]])[0]
            self.by_number[str(number)] = target
        self.texts: dict = {}

    def entry(self, reference: str):
        reference = str(reference).strip().lstrip("#")
        if reference in self.by_number:
            reference = self.by_number[reference]
        return (
            self.by_id.get(reference)
            or self.by_cite.get(reference)
            or self.by_id.get(reference + ".md")
            or self.by_doc_id.get(reference)
            or self.by_doc_id.get(reference + ".md")
            or self.by_stem.get(reference)
            or self.by_doc_stem.get(reference)
        )

    def lines(self, entry: dict) -> list:
        if entry["id"] not in self.texts:
            self.texts[entry["id"]] = norm_lines(read_entry(entry, self.workspace))
        return self.texts[entry["id"]]


def norm_lines(text: str) -> list:
    return [norm(line) for line in text.splitlines()]


def locate_quote(sources: Sources, claim: dict, where: str, problems: Problems) -> int:
    """Return the 1-based line a verbatim quote is on, correcting an off-by-one; 0 when absent."""
    entry = sources.entry(str(claim.get("source", "")))
    quote = norm(str(claim.get("quote", "")))
    if entry is None or not quote:
        problems.add("QUOTE_NOT_FOUND", where, f"claim has no known source or empty quote: {claim}")
        return 0
    lines = sources.lines(entry)
    stated = int(claim.get("line") or 0)
    if 1 <= stated <= len(lines) and quote in lines[stated - 1]:
        return stated
    for number, line in enumerate(lines, 1):
        if quote in line:
            return number
    problems.add("QUOTE_NOT_FOUND", where, f"quote not found in {entry['cite']}: {quote[:80]!r}")
    return 0


def load_consolidation(workspace: Path, problems: Problems):
    """Load Stage 2c consolidated pages and merge_result manifests if merge_plan.json exists."""
    plan_path = workspace / "merge_plan.json"
    pages_dir = workspace / "consolidated" / "pages"
    if not plan_path.is_file() or not pages_dir.is_dir():
        return None
    plan = json.loads(plan_path.read_text(encoding="utf-8"))
    redirect_map: dict = {}
    dedup_conflicts: dict = {}
    new_conflicts: list = []
    for group in plan.get("merge_groups") or []:
        res_path = Path(group["result_file"])
        if not res_path.is_file():
            problems.add("CONSOLIDATION_MISSING", group["id"], f"{res_path.as_posix()} not found; run the consolidation worker for {group['id']}")
            continue
        try:
            res = json.loads(res_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as error:
            problems.add("RESULT_JSON", res_path.as_posix(), f"invalid JSON: {error}")
            continue
        for old_rel, new_rel in (res.get("redirect_map") or {}).items():
            if isinstance(old_rel, str) and isinstance(new_rel, str) and old_rel and new_rel:
                redirect_map[old_rel] = new_rel
        for dropped_id, kept_id in (res.get("dedup_conflicts") or {}).items():
            if isinstance(dropped_id, str) and isinstance(kept_id, str) and dropped_id and kept_id:
                dedup_conflicts[dropped_id] = kept_id
        for conflict in res.get("new_conflicts") or []:
            if isinstance(conflict, dict):
                new_conflicts.append((group["id"], conflict))
    pages = []
    for path in sorted(pages_dir.rglob("*.md")):
        try:
            pages.append({"file": path, "text": path.read_bytes().decode("utf-8")})
        except UnicodeError as error:
            problems.add("PAGE_FORMAT", path.as_posix(), f"not UTF-8: {error}")
    if not pages:
        problems.add("CONSOLIDATION_MISSING", "consolidated/pages", "no page files under consolidated/pages/")
    return {
        "plan": plan,
        "pages": pages,
        "redirect_map": redirect_map,
        "dedup_conflicts": dedup_conflicts,
        "new_conflicts": new_conflicts,
    }


def build_registry(extractions: dict, sources: Sources, problems: Problems, extra_conflicts: list = None) -> "OrderedDict[str, dict]":
    """Every conflict the workers recorded, checked, keyed by id."""
    registry: "OrderedDict[str, dict]" = OrderedDict()
    items = [
        (shard_id, f"{shard_id}/result.json", conflict)
        for shard_id, shard in extractions.items()
        for conflict in (shard["result"].get("conflicts") or [])
    ]
    for group_id, conflict in (extra_conflicts or []):
        items.append((group_id, f"consolidation/{group_id}", conflict))
    for shard_id, origin, conflict in items:
        where = f"{origin} conflicts[{conflict.get('id', '?') if isinstance(conflict, dict) else '?'}]"
        if not isinstance(conflict, dict):
            problems.add("CONFLICT_SCHEMA", where, "not an object")
            continue
        conflict_id = str(conflict.get("id", ""))
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", conflict_id):
            problems.add("CONFLICT_SCHEMA", where, "id must be letters, digits, '-' or '_'")
            continue
        if conflict_id in registry:
            problems.add("CONFLICT_SCHEMA", where, f"duplicate id {conflict_id}")
            continue
        for key in ("capability", "problem_description", "reason"):
            if not str(conflict.get(key) or "").strip():
                problems.add("CONFLICT_SCHEMA", where, f"{key} is empty")
        if conflict.get("severity") not in SEVERITIES:
            problems.add("CONFLICT_SCHEMA", where, "severity must be high, medium, or low")
        if conflict.get("state") not in ("fixed", "unfixed"):
            problems.add("CONFLICT_SCHEMA", where, "state must be unfixed")
        if conflict.get("conflict_type") not in CONFLICT_TYPES:
            problems.add("CONFLICT_SCHEMA", where, "conflict_type must be fact, opinion, or human_conclusion")
        claims = conflict.get("claims") or []
        minimum = 1 if conflict.get("conflict_type") == "human_conclusion" else 2
        if len(claims) < minimum:
            problems.add("CONFLICT_SCHEMA", where, f"a conflict needs at least {minimum} claim(s), each with source, line, and a verbatim quote")
        for claim in claims:
            line = locate_quote(sources, claim, where, problems)
            if line and int(claim.get("line") or 0) != line:
                claim["line"] = line
        registry[conflict_id] = dict(conflict, _shard=shard_id)
    return registry


def check_anchors(body: str, path: str, registry: dict, problems: Problems) -> list:
    """Validate every anchor and return [(conflict_id, match_text)] in order of appearance."""
    found = []
    in_code = False
    for number, line in enumerate(body.splitlines(), 1):
        if line.strip().startswith("```"):
            in_code = not in_code
            continue
        for match in ANCHOR_RE.finditer(line):
            conflict_id, text = match.group(1), match.group(2).strip()
            where = f"{path}:{number}"
            if conflict_id not in registry:
                problems.add("ANCHOR_ID_UNKNOWN", where, f"no conflict with id {conflict_id}; ids come from result.json")
                continue
            if in_code or line.lstrip().startswith(("|", "#")):
                problems.add("ANCHOR_PLACEMENT", where, "anchors belong in a paragraph or list item, not a table, heading, or code block")
            if not is_anchor_text(text):
                problems.add("ANCHOR_NOT_SENTENCE", where, f"anchor must hold one sentence, or two that belong together: {text[:70]!r}")
            found.append((conflict_id, text))
        leftover = LEFTOVER_RE.sub("", line)
        if "[[" in leftover or "]]" in leftover:
            problems.add("ANCHOR_MARKER_LEFT", where, "unclosed or malformed [[...]] marker")
    return found


def strip_anchors(body: str) -> str:
    return ANCHOR_RE.sub(lambda match: match.group(2).strip(), body)


def link_target(match) -> str:
    """The destination of a link match, without its fragment."""
    return (match.group(2) or match.group(3) or "").split("#", 1)[0]


def normalize_citations(body: str) -> str:
    """Tidy the two malformed citation targets a worker tends to write.

    "([Title](<path>#L3))" is not a link in Markdown: the locator moves inside the angle
    brackets. "([Title](<path#L3)" lost its closing bracket: it is restored.
    """
    body = re.sub(r"\]\(<([^<>\s]+)>(#[^)\s>]*)\)", r"](<\1\2>)", body)
    return re.sub(r"\]\(<([^<>\s]+?)(#[^>\s)]*)?\)", r"](<\1\2>)", body)


def resolve_links(body: str, link_map: dict) -> str:
    """Point links written against page-file paths at the final pages."""

    def rewrite(match) -> str:
        if link_target(match) in link_map:
            return f"[{match.group(1)}](<{link_map[link_target(match)]}>)"
        return match.group(0)

    return LINK_RE.sub(rewrite, body)


def cited_paths(body: str) -> "OrderedDict[str, str]":
    """Cite path -> the first readable title it was given, in order of first appearance."""
    cited: "OrderedDict[str, str]" = OrderedDict()
    for match in LINK_RE.finditer(body):
        target = link_target(match)
        if target not in cited:
            cited[target] = match.group(1).strip()
    return cited


def output_language_heading(body: str) -> str:
    cjk = len(re.findall(r"[\u4e00-\u9fff]", body))
    latin = len(re.findall(r"[A-Za-z]", body))
    return "## 来源" if cjk > latin else "## Sources"


def drop_handwritten_sources(body: str) -> str:
    """Remove a Sources section a worker wrote by hand; the compiler rebuilds it."""
    lines = body.splitlines()
    out, skipping, in_code = [], False, False
    for line in lines:
        if line.strip().startswith("```"):
            in_code = not in_code
            out.append(line)
            continue
        heading = H2_RE.match(line)
        if heading and not in_code and heading.group(1).strip().lower() in SOURCES_HEADINGS:
            skipping = True
            continue
        if skipping:
            if heading:
                skipping = False
            else:
                continue
        out.append(line)
    return "\n".join(out).rstrip() + "\n"


def render_records(anchors: list, registry: dict, baseline_unfixed: list, now: int) -> list:
    records = []
    for conflict_id, match_text in anchors:
        conflict = registry[conflict_id]
        begin = next((item["begin_time"] for item in baseline_unfixed if item.get("match_text") == match_text), now)
        records.append(
            {
                "match_text": match_text,
                "problem_description": str(conflict["problem_description"]).strip(),
                "reason": str(conflict["reason"]).strip(),
                "severity": conflict["severity"],
                "state": "unfixed",
                "begin_time": begin,
                "fix_plan": "",
                "fix_time": None,
                "resolution_basis": "",
                "conflict_type": conflict["conflict_type"],
                "resolved_by": "",
            }
        )
    return records


def trailer(records: list) -> str:
    """Comma-separated JSON objects without an outer array; "--" escaped so the comment cannot close early."""
    if not records:
        return "<!-- CONFLICTS_CONTENT\n-->\n"
    parts = []
    for record in records:
        # A retained human resolution is written back exactly as it was, whatever fields it has.
        complete = record.get("fix_plan") != HUMAN_FIX_PLAN or all(field in record for field in FIELD_ORDER)
        parts.append(json.dumps({field: record[field] for field in FIELD_ORDER} if complete else record, ensure_ascii=False))
    return "<!-- CONFLICTS_CONTENT\n" + ",\n".join(parts).replace("--", "\\u002d\\u002d") + "\n-->\n"


def human_records(page_text: str) -> list:
    match = re.search(r"<!--\s*CONFLICTS_CONTENT\b(.*?)-->", page_text, re.DOTALL)
    if not match:
        return []
    raw = match.group(1).strip()
    try:
        records = json.loads("[" + raw + "]") if raw else []
    except json.JSONDecodeError:
        return []
    return [record for record in records if isinstance(record, dict) and record.get("fix_plan") == HUMAN_FIX_PLAN]


def unfixed_records(page_text: str) -> list:
    match = re.search(r"<!--\s*CONFLICTS_CONTENT\b(.*?)-->", page_text, re.DOTALL)
    if not match:
        return []
    raw = match.group(1).strip()
    try:
        records = json.loads("[" + raw + "]") if raw else []
    except json.JSONDecodeError:
        return []
    return [record for record in records if isinstance(record, dict) and record.get("state") == "unfixed"]


def cite_title(cite: str, sources: "Sources", baseline_cites: dict) -> str:
    """Title for a citation: this run's ledger first, then the incremental baseline index."""
    entry = sources.by_cite.get(cite)
    if entry:
        return entry["title"]
    return str((baseline_cites.get(cite) or {}).get("title") or "")


def compile_pages(extractions: dict, registry: dict, ledger: dict, sources: Sources, workspace: Path, problems: Problems, now: int, consolidation=None) -> tuple:
    """Merge worker pages by final path, validate them, and return the staged page texts."""
    staged: "OrderedDict[str, dict]" = OrderedDict()
    # On an incremental run a rewritten page may still cite a source that no candidate of
    # this run covers; the baseline index is what makes that citation legal.
    baseline_cites = ledger.get("baseline_cites") or {}
    # A source deleted in this run may not be cited any more. An untouched page that still
    # cites one is carried over as it is and never passes through here.
    deleted_cites = {entry.get("uri") for entry in ledger.get("deleted_diffs") or []}
    cite_set = set(sources.by_cite) | (set(baseline_cites) - deleted_cites)
    # The same page may already exist under a path another Skill derived from its title.
    baseline_titles = ledger.get("baseline_titles") or {}
    baseline_rels = {entry["id"] for entry in ledger.get("baseline", [])}
    link_map: dict = {}
    if consolidation is not None:
        # Map every pre-consolidation draft path and rel to its consolidated target.
        for old_rel, new_rel in consolidation["redirect_map"].items():
            link_map[old_rel] = new_rel
        for pt in consolidation["plan"].get("passthrough") or []:
            if pt.get("draft_rel") and pt.get("rel"):
                link_map[pt["draft_rel"]] = pt["rel"]
        page_sources = [("consolidated", page, workspace / "consolidated" / "pages") for page in consolidation["pages"]]
    else:
        page_sources = [
            (shard_id, page, workspace / "extractions" / shard_id / "pages")
            for shard_id, shard in extractions.items()
            for page in shard["pages"]
        ]
    for shard_id, page, base_dir in page_sources:
        path = page["file"].as_posix()
        frontmatter, body = parse_frontmatter(page["text"])
        body = normalize_citations(body)  # before anchors are read, so match_text carries the final form
        if frontmatter is None:
            problems.add("PAGE_FORMAT", path, "missing YAML frontmatter")
            continue
        page_type, title = str(frontmatter.get("type", "")), str(frontmatter.get("title", "")).strip()
        description = frontmatter.get("description")
        if page_type not in ALLOWED_TYPES:
            problems.add("PAGE_FORMAT", path, f"type must be one of {', '.join(ALLOWED_TYPES)}; the compiler writes the index")
            continue
        if not title or re.search(r"\.[A-Za-z0-9]{1,5}$", title):
            problems.add("PAGE_FORMAT", path, "title is empty or ends in a file extension")
            continue
        if not isinstance(description, str) or not description.strip() or "\n" in description:
            problems.add("PAGE_FORMAT", path, "description must be a non-empty single line")
            continue
        h1 = H1_RE.findall(body)
        if len(h1) != 1 or h1[0].strip() != title:
            problems.add("PAGE_FORMAT", path, f"expected exactly one H1 equal to the title {title!r}, found {h1}")
            continue
        rel = f"{page_type}/{safe_name(title)}.md"
        if rel not in baseline_rels:
            rel = baseline_titles.get(f"{page_type}|{normalise_title(title)}", rel)
        # A worker links the pages it wrote by their page-file path; the compiler maps that to the final path.
        link_map[page["file"].relative_to(base_dir).as_posix()] = rel
        anchors = check_anchors(body, path, registry, problems)
        tags = frontmatter.get("tags") if isinstance(frontmatter.get("tags"), list) else []
        entry = {"rel": rel, "type": page_type, "title": title, "description": description.strip(), "tags": tags, "body": body, "anchors": anchors, "shards": [shard_id]}
        if rel in staged:  # two shards wrote the same page: keep both, drop paragraphs that repeat
            previous = staged[rel]
            previous["body"] = merge_bodies(previous["body"], body)
            previous["anchors"].extend(anchors)
            previous["shards"].append(shard_id)
            previous["tags"] = sorted(set(previous["tags"]) | set(tags))
            if len(description) > len(previous["description"]):
                previous["description"] = description.strip()
            previous["merged"] = True
        else:
            staged[rel] = entry

    baseline_by_rel = {entry["id"]: entry for entry in ledger.get("baseline", [])}
    pages = OrderedDict()
    for rel, entry in staged.items():
        body = drop_handwritten_sources(resolve_links(strip_anchors(entry["body"]), link_map))
        cited = cited_paths(body)
        for cite in cited:
            if cite in cite_set or cite.startswith(("http://", "https://")) or cite in staged or cite == "index.md":
                continue  # a citation, an external link, or a link to a page of this Wiki
            if cite in deleted_cites:
                problems.add("SOURCE_DELETED", rel, f"cited source was deleted in this run; remove what it supported: {cite}")
                continue
            if cite.startswith(tuple(f"{page_type}/" for page_type in ALLOWED_TYPES)):
                problems.add("LINK_BROKEN", rel, f"link to a page nobody wrote: {cite}")
            else:
                problems.add("CITATION_UNKNOWN", rel, f"cited source is not in the ledger: {cite}")
        if not any(cite in cite_set for cite in cited):
            problems.add("SOURCES_SECTION", rel, "the page cites no source")
        baseline_entry = baseline_by_rel.get(rel)
        baseline_text = read_entry(baseline_entry, workspace) if baseline_entry else ""
        humans = human_records(baseline_text)
        for record in humans:
            if record.get("match_text") and record["match_text"] not in re.sub(r"<!--.*?-->", "", body, flags=re.DOTALL):
                problems.add("HUMAN_RECORD_CHANGED", rel, f"a sentence protected by a human resolution is missing: {record['match_text'][:60]!r}")
        records = render_records(entry["anchors"], registry, unfixed_records(baseline_text), now)
        sources_section = output_language_heading(body) + "\n\n" + "\n".join(
            f"- [{cited[cite] or cite_title(cite, sources, baseline_cites)}](<{cite}>)" for cite in cited if cite in cite_set
        )
        text = (
            "---\n" + f"type: {entry['type']}\n" + f"title: {entry['title']}\n" + f"description: {entry['description']}\n"
            + (f"tags: [{', '.join(entry['tags'])}]\n" if entry["tags"] else "") + "---\n" + body.rstrip() + "\n\n" + sources_section + "\n\n" + trailer(records + humans)
        )
        pages[rel] = {
            "text": text, "unchanged": text == baseline_text, "records": len(records), "human": len(humans),
            "shards": entry["shards"], "merged": entry.get("merged", False),
            "type": entry["type"], "title": entry["title"], "description": entry["description"],
        }
    return pages, staged


def merge_bodies(first: str, second: str) -> str:
    seen, out = set(), []
    for block in first.rstrip().split("\n\n") + second.rstrip().split("\n\n"):
        if block.strip() in seen:
            continue
        seen.add(block.strip())
        out.append(block)
    return "\n\n".join(out) + "\n"


def wiki_title(ledger: dict) -> str:
    first_words = Counter((entry["title"].split() or [""])[0].strip(",:") for entry in ledger["sources"])
    label, count = first_words.most_common(1)[0] if first_words else ("", 0)
    return f"{label} Wiki" if count >= 0.4 * max(1, len(ledger["sources"])) and label else "Knowledge Wiki"


def compile_index(pages: "OrderedDict[str, dict]", ledger: dict) -> str:
    title = wiki_title(ledger)
    domains = Counter(pack["domain"] for pack in ledger.get("packs", []) if pack.get("domain"))
    scope = ", ".join(name for name, _ in domains.most_common(12))
    lines = [
        "---", "type: index", f"title: {title}",
        f'description: Index of {len(pages)} knowledge pages compiled from {len(ledger["sources"])} sources.',
        "---", f"# {title}", "",
        f'This Wiki compiles {len(ledger["sources"])} sources' + (f" on {scope}" if scope else "") + ". Every page cites the sources it draws on; pages carrying unresolved conflicts are marked.",
        "",
    ]
    for page_type in ALLOWED_TYPES:
        members = sorted((rel, page) for rel, page in pages.items() if page["type"] == page_type)
        if not members:
            continue
        lines += [f"## {page_type.capitalize()}", ""]
        for rel, page in members:
            note = " (carries conflicts)" if page["records"] or page["human"] else ""
            lines.append(f"- [{page['title']}](<{rel}>) — {page['description']}{note}")
        lines.append("")
    return "\n".join(lines) + "\n" + trailer([])


def check_shard_gates(shards: list, extractions: dict, ledger: dict, sources: Sources, workspace: Path, problems: Problems) -> None:
    """Shard-level coverage and size-budget checks used by --check-only so workers catch gate failures in one shot."""
    survival = ledger.get("mode") == "survival"
    for shard in shards:
        shard_id = shard["id"]
        data = extractions.get(shard_id)
        if not data:
            continue
        result = data["result"]
        pages_dir = workspace / "extractions" / shard_id / "pages"
        covered, skipped = set(), set()
        for source_key, entry in (result.get("coverage") or {}).items():
            resolved = sources.entry(str(source_key))
            source_id = resolved["id"] if resolved else str(source_key).strip().lstrip("#")
            doc_id = (resolved.get("doc_id") or source_id) if resolved else source_id
            page = entry.strip() if isinstance(entry, str) else (entry.get("page") if isinstance(entry, dict) else None)
            if not page or not (pages_dir / page).is_file():
                problems.add("COVERAGE_MISSING", f"extractions/{shard_id}/result.json", f"coverage for {doc_id} names no page you wrote: {page!r}")
            covered.add(source_id)
            covered.add(doc_id)
        for item in result.get("skipped") or []:
            if isinstance(item, dict) and item.get("reason"):
                resolved = sources.entry(str(item.get("source", "")))
                if resolved:
                    skipped.add(resolved["id"])
                    skipped.add(resolved.get("doc_id") or resolved["id"])
                else:
                    skipped.add(str(item.get("source", "")))

        if survival:
            if not pages_dir.is_dir() or not any(pages_dir.rglob("*.md")):
                problems.add("COVERAGE_MISSING", f"extractions/{shard_id}/pages", "survival shard wrote no overview page")
            continue

        expected_units = ledger.get("logical_docs") or ledger["sources"]
        for unit in expected_units:
            if unit.get("shard") == shard_id and unit["id"] not in covered and unit["id"] not in skipped:
                problems.add("COVERAGE_MISSING", f"extractions/{shard_id}/result.json", f"source {unit['cite']} has no coverage entry and no skip reason")

        if shard.get("budget_bytes") and pages_dir.is_dir():
            used = sum(prose_bytes(path) for path in pages_dir.rglob("*.md"))
            budget = max(shard["budget_bytes"], 4 * 1024)
            if used > budget * SIZE_TOLERANCE:
                problems.add("SIZE_BUDGET", f"extractions/{shard_id}/pages", f"{used / 1024:.0f} KB of prose (excluding citation URLs) against a budget of {budget / 1024:.0f} KB; condense prose")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--workspace", type=Path, required=True)
    parser.add_argument("--shard", action="append", default=None, help="compile only these shards (repeatable); default all")
    parser.add_argument("--check-only", action="store_true", help="validate shard output (including coverage & size budget) without writing staging_to or manifests")
    args = parser.parse_args()
    workspace = args.workspace
    ledger = json.loads((workspace / "ledger.json").read_text(encoding="utf-8"))
    shards = [json.loads(path.read_text(encoding="utf-8")) for path in sorted((workspace / "shards").glob("shard_*.json"))]
    shards = [shard for shard in shards if not args.shard or shard["id"] in args.shard]
    problems = Problems()
    sources = Sources(ledger, workspace)
    extractions = load_extractions(workspace, shards, ledger, problems)
    consolidation = load_consolidation(workspace, problems) if not args.shard else None
    registry = build_registry(extractions, sources, problems, extra_conflicts=consolidation["new_conflicts"] if consolidation else None)
    dedup_conflicts = consolidation["dedup_conflicts"] if consolidation else {}
    now = int(time.time())

    anchored_text: dict = defaultdict(list)
    anchor_pages = consolidation["pages"] if consolidation else [page for shard in extractions.values() for page in shard["pages"]]
    for page in anchor_pages:
        for conflict_id, text in ANCHOR_RE.findall(page["text"]):
            anchored_text[conflict_id].append(text)
    anchored = set(anchored_text)
    for conflict_id, conflict in registry.items():
        if conflict_id not in anchored:
            kept_id = dedup_conflicts.get(conflict_id)
            if kept_id and kept_id in anchored:
                continue  # merged into another surviving conflict during Stage 2c
            problems.add("ANCHOR_MISSING", f"{conflict['_shard']}/result.json", f"conflict {conflict_id} is recorded but no page anchors it")
            continue
        if conflict.get("conflict_type") == "human_conclusion":
            continue  # its anchor is the human sentence, which stays as it is
        # Every side of a conflict must be citable from the sentence that presents it.
        joined = " ".join(anchored_text[conflict_id])
        for src_id in sorted({sources.entry(str(claim.get("source", "")))["id"] for claim in conflict.get("claims") or [] if sources.entry(str(claim.get("source", "")))}):
            entry = sources.by_id[src_id]
            if entry["cite"] not in joined and entry["id"] not in joined:
                problems.add(
                    "CONFLICT_CITATION_MISSING", f"{conflict['_shard']}/pages",
                    f"the anchored sentence of {conflict_id} does not cite the claim source {src_id} ({entry['title']}); cite each side inside the sentence",
                )

    pages, staged = compile_pages(extractions, registry, ledger, sources, workspace, problems, now, consolidation=consolidation)
    # Pages whose every source was deleted. Only a worker may ask, only a page that exists
    # and carries no human resolution may go, and only when nothing it cites still exists.
    baseline_by_rel = {entry["id"]: entry for entry in ledger.get("baseline", [])}
    deleted_uris = {entry.get("uri") for entry in ledger.get("deleted_diffs") or []}
    sources_of_page: dict = defaultdict(set)
    for cite, info in (ledger.get("baseline_cites") or {}).items():
        for rel in (info or {}).get("pages") or []:
            sources_of_page[rel].add(cite)
    deleted_pages = []
    for data in extractions.values():
        for rel in data["result"].get("deleted_pages") or []:
            if not isinstance(rel, str) or not rel or rel in deleted_pages:
                continue
            entry = baseline_by_rel.get(rel)
            if entry is None:
                problems.add("DELETE_UNKNOWN", rel, "deleted_pages names a page that is not in the existing Wiki")
                continue
            if human_records(read_entry(entry, workspace)):
                problems.add("HUMAN_RECORD_CHANGED", rel, "a page with a human resolution cannot be deleted")
                continue
            cited = sources_of_page.get(rel, set())
            alive = cited - deleted_uris
            if not cited or alive:
                problems.add("DELETE_BLOCKED", rel, "a source of this page still exists" if alive else "the page cites no source, so it cannot be shown that every source was deleted")
                continue
            deleted_pages.append(rel)
    # A page whose every source was deleted is left over unless a worker rewrites it or
    # declares it; carrying it over would keep what the deleted sources said.
    for entry in ledger.get("baseline", []):
        rel = entry["id"]
        if rel in deleted_pages or rel in pages or rel == "index.md" or Path(rel).name in FORBIDDEN_BASENAMES:
            continue
        cited = sources_of_page.get(rel, set())
        if not cited or cited - deleted_uris:
            continue
        try:
            settled = human_records(read_entry(entry, workspace))
        except (OSError, UnicodeError):
            settled = []
        if not settled:
            problems.add("DELETE_UNDECLARED", rel, "every source of this page was deleted and no worker rewrote it; list it in deleted_pages")
    for rel in deleted_pages:
        pages.pop(rel, None)

    if args.check_only:
        check_shard_gates(shards, extractions, ledger, sources, workspace, problems)
    if consolidation is not None:
        all_staged_text = "\n".join(p["text"] for p in pages.values())
        for cite in consolidation["plan"].get("expected_sources") or []:
            if cite not in all_staged_text:
                problems.add("MERGE_SOURCE_DROPPED", "consolidated/pages", f"source {cite} was cited before consolidation but is missing after")
        for cid in consolidation["plan"].get("expected_conflicts") or []:
            if cid not in anchored and not (dedup_conflicts.get(cid) in anchored):
                problems.add("MERGE_CONFLICT_DROPPED", "consolidated/pages", f"conflict anchor {cid} was present before consolidation but is missing after")
    if problems:
        prefix = "render check" if args.check_only else "render"
        print(f"{prefix}: {len(problems.items)} problem(s); nothing staged:", file=sys.stderr)
        for item in problems.items:
            print(f"  {item['code']}  {item['where']}  {item['detail']}", file=sys.stderr)
        return 1
    if args.check_only:
        total_records = sum(page["records"] for page in pages.values())
        total_kb = sum(len(page["text"].encode("utf-8")) for page in pages.values()) / 1024
        print(f"render check: OK ({len(pages)} pages, {total_records} conflict records, {total_kb:.0f} KB)")
        return 0

    # Pages whose every source was deleted: only a worker may ask, only a page that exists
    # and carries no human resolution may go.
    # Pages of the baseline that no worker touched stay exactly as they are, except a page
    # a merge folded into another one: its links now point at the page that was kept.
    redirected_away = set(consolidation["redirect_map"]) if consolidation else set()
    merged_away = []
    # A merged-away page a node wrote this run goes the same way as an existing one, unless
    # a human resolution on it must be kept.
    for rel in sorted(redirected_away):
        if rel in pages and not pages[rel].get("human"):
            pages.pop(rel)
            merged_away.append(rel)
    for entry in ledger.get("baseline", []):
        rel = entry["id"]
        if rel in pages or rel in deleted_pages or rel == "index.md" or Path(rel).name in FORBIDDEN_BASENAMES:
            continue
        text = read_entry(entry, workspace)
        if rel in redirected_away and not human_records(text):
            merged_away.append(rel)
            continue
        frontmatter, _ = parse_frontmatter(text)
        pages[rel] = {
            "text": text, "unchanged": True, "records": 0, "human": len(human_records(text)), "shards": [], "merged": False,
            "type": str(frontmatter.get("type", "")) if frontmatter else "", "title": str(frontmatter.get("title", rel)) if frontmatter else rel,
            "description": str(frontmatter.get("description", "")) if frontmatter else "",
        }
    pages["index.md"] = {
        "text": compile_index(pages, ledger), "unchanged": False, "records": 0, "human": 0, "shards": [], "merged": False,
        "type": "index", "title": wiki_title(ledger), "description": "",
    }

    staging = workspace / "staging_to"
    if staging.is_dir():
        shutil.rmtree(staging)
    manifest = []
    for rel in sorted(pages):
        target = staging / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(pages[rel]["text"], encoding="utf-8")
        manifest.append(
            {
                "path": rel, "file": target.resolve().as_posix(),
                "mode": "skip" if pages[rel]["unchanged"] else ("replace" if any(e["id"] == rel for e in ledger.get("baseline", [])) else "create"),
                "records": pages[rel]["records"], "human": pages[rel]["human"], "shards": pages[rel]["shards"],
            }
        )
    for rel in deleted_pages + merged_away:
        manifest.append({"path": rel, "file": "", "mode": "delete", "records": 0, "human": 0, "shards": []})
    (workspace / "write_manifest.json").write_text(json.dumps({"to": ledger["to"], "pages": manifest}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    report = {
        "generated_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "pages": len(pages), "written": sum(1 for item in manifest if item["mode"] not in ("skip", "delete")),
        "unchanged": sum(1 for item in manifest if item["mode"] == "skip"), "deleted": len(deleted_pages) + len(merged_away),
        "merged_pages": [item["path"] for item in manifest if pages.get(item["path"], {}).get("merged")],
        "conflicts": len(registry), "records": sum(item["records"] for item in manifest), "human_records": sum(item["human"] for item in manifest),
        "anchored_conflicts": len(anchored), "bytes": sum(len(page["text"].encode("utf-8")) for page in pages.values()),
    }
    (workspace / "render_report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(
        f"render: {report['pages']} pages ({report['written']} to write, {report['unchanged']} unchanged), {report['records']} conflict records "
        f"for {report['anchored_conflicts']}/{report['conflicts']} conflicts, {report['bytes'] / 1024:.0f} KB"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
