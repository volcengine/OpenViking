#!/usr/bin/env python3
"""Stage 4a of the LLM Wiki compile: the gate every page passes before anything is written back.

Usage:
    python3 gate_check.py --workspace <dir>

Checks staging_to/ against the ledger, the worker output, and the baseline Wiki.
Exit 0 means all gates passed. Otherwise exit 1 and one line per failure:
    CODE  path  detail
The codes and their fixes are listed in references/03_quality_gate_spec.md. Nothing is written.
"""

import argparse
import json
import re
import sys
from pathlib import Path
from urllib.parse import unquote

from _common import (
    ANCHOR_RE,
    FRONTMATTER_RE,
    HUMAN_FIX_PLAN,
    TRAILER_RE,
    is_anchor_text,
    parse_frontmatter,
    prose_bytes,
    read_entry,
)

ALLOWED_TYPES = ("entity", "concept", "method", "comparison", "analysis", "summary", "index")
FORBIDDEN_BASENAMES = {".overview.md", ".abstract.md", "AGENTS.md", "CLAUDE.md"}
REQUIRED_FIELDS = {"match_text", "problem_description", "reason", "severity", "state", "begin_time", "fix_plan", "fix_time", "resolution_basis", "conflict_type", "resolved_by"}
FIELD_RULES = {
    "match_text": str, "problem_description": str, "reason": str, "fix_plan": str, "resolution_basis": str,
    "conflict_type": str, "resolved_by": str,
}
LEFTOVER_RE = re.compile(r"\[\[/?[A-Za-z0-9][A-Za-z0-9_-]*\]\]")
H1_RE = re.compile(r"^# (.+?)\s*$", re.MULTILINE)
H2_RE = re.compile(r"^## (.+?)\s*$", re.MULTILINE)
# Any markdown link target (with or without angle brackets and optional #fragment)
MARKDOWN_LINK_RE = re.compile(r"\]\((?:<([^>#]+?)(?:#[^>]*)?>|([^\s)#]+?)(?:#[^\s)]*)?)\)")
SOURCES_HEADINGS = ("sources", "source", "来源", "参考资料", "references")
SIZE_TOLERANCE = 1.3  # a shard's pages may run this far over their size budget before the gate objects


def is_valid_timestamp(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 0 < value < 10**11


class Gate:
    def __init__(self, workspace: Path):
        self.workspace = workspace
        self.staging = workspace / "staging_to"
        self.failures: list = []
        self.ledger = json.loads((workspace / "ledger.json").read_text(encoding="utf-8"))
        # A page may cite a source of this run, or on an incremental run a source that only
        # an existing baseline page cites.
        self.baseline_cites = self.ledger.get("baseline_cites") or {}
        # A source deleted in this run may not be cited by a page this run rewrote.
        self.deleted_cites = {entry.get("uri") for entry in self.ledger.get("deleted_diffs") or []}
        self.cites = {entry["cite"] for entry in self.ledger["sources"]} | (set(self.baseline_cites) - self.deleted_cites)
        self.results = self._load_results()
        self.pages: dict = {}
        for path in sorted(self.staging.rglob("*.md")) if self.staging.is_dir() else []:
            try:
                self.pages[path.relative_to(self.staging).as_posix()] = path.read_bytes().decode("utf-8")
            except UnicodeError as error:
                self.fail((path.relative_to(self.staging).as_posix(), f"not UTF-8: {error}"), "PAGE_FORMAT")
        # A page carried over unchanged may keep citing a source this run deleted.
        self.unchanged: set = set()
        for entry in self.ledger.get("baseline", []):
            try:
                if entry["id"] in self.pages and self.pages[entry["id"]] == read_entry(entry, workspace):
                    self.unchanged.add(entry["id"])
            except (OSError, UnicodeError):
                continue

    def fail(self, where: tuple, code: str) -> None:
        path, detail = where
        if isinstance(path, tuple):
            path = f"{path[0]}:{path[1]}"
        self.failures.append((code, path, detail))

    def _load_results(self) -> dict:
        results = {}
        root = self.workspace / "extractions"
        for shard_dir in sorted(root.glob("shard_*")) if root.is_dir() else []:
            path = shard_dir / "result.json"
            if path.is_file():
                try:
                    results[shard_dir.name] = json.loads(path.read_text(encoding="utf-8"))
                except json.JSONDecodeError:
                    results[shard_dir.name] = {}
        return results

    def _indexes(self) -> dict:
        """One resolution table for worker keys, task-sheet numbers, and conflict claims.

        Units are logical documents when the ledger has them, because that is what a task
        sheet numbers; otherwise they are physical sources. Chunk-level keys still resolve,
        so a worker may name any chunk it read.
        """
        sources = self.ledger["sources"]
        units = self.ledger.get("logical_docs") or sources
        by_id, by_cite, by_stem, chunks = {}, {}, {}, {}
        for entry in sources:
            unit_id = entry.get("doc_id") or entry["id"]
            by_id[entry["id"]] = unit_id
            by_cite[entry["cite"]] = unit_id
            by_stem.setdefault(Path(entry["id"]).stem, unit_id)
            chunks.setdefault(unit_id, []).append(entry)
        refs = {}
        for unit in units:
            by_id[unit["id"]] = unit["id"]
            by_cite.setdefault(unit["cite"], unit["id"])
            by_stem.setdefault(Path(unit["id"]).stem, unit["id"])
            members = chunks.setdefault(unit["id"], [])
            refs[unit["id"]] = {unit["cite"], unit["id"]} | {
                ref for entry in members for ref in (entry["cite"], entry["id"])
            }
        for unit_id, members in chunks.items():
            refs.setdefault(unit_id, {unit_id} | {entry["cite"] for entry in members})
        return {
            "units": units,
            "by_id": by_id,
            "by_cite": by_cite,
            "by_stem": by_stem,
            "by_number": {str(number): unit["id"] for number, unit in enumerate(units, 1)},
            "refs": refs,
        }

    @staticmethod
    def _resolve(raw_key, indexes: dict) -> str:
        key = str(raw_key).strip().lstrip("#")
        if key in indexes["by_id"]:
            return indexes["by_id"][key]
        if key in indexes["by_cite"]:
            return indexes["by_cite"][key]
        if key in indexes["by_number"]:
            return indexes["by_number"][key]
        if (key + ".md") in indexes["by_id"]:
            return indexes["by_id"][key + ".md"]
        return indexes["by_stem"].get(key, key)

    def _skipped_units(self, indexes: dict) -> dict:
        """Units a worker put on record as skipped, and the reason it gave."""
        skipped = {}
        for _, result in self.results.items():
            for entry in result.get("skipped") or []:
                if isinstance(entry, dict) and entry.get("reason"):
                    skipped[self._resolve(entry.get("source", ""), indexes)] = entry["reason"]
        return skipped

    # Gate 1: every logical document (or source) was reviewed, or its skip is on record (relaxed in survival mode)
    def coverage(self) -> None:
        # A worker may key coverage by doc id, chunk id, bare stem (without .md), cite path, or task-sheet number.
        indexes = self._indexes()
        covered = set()
        for shard_id, result in self.results.items():
            for source_key, entry in (result.get("coverage") or {}).items():
                unit_id = self._resolve(source_key, indexes)
                page = entry.strip() if isinstance(entry, str) else (entry.get("page") if isinstance(entry, dict) else None)
                if not page or not (self.workspace / "extractions" / shard_id / "pages" / page).is_file():
                    self.fail(("extractions/" + shard_id + "/result.json", f"coverage for {unit_id} names no page you wrote: {page!r}"), "COVERAGE_MISSING")
                covered.add(unit_id)
        skipped = self._skipped_units(indexes)
        if self.ledger.get("mode") == "survival":
            # In survival mode, require each shard to produce at least one valid page instead of per-file coverage.
            for shard_path in sorted((self.workspace / "shards").glob("shard_*.json")) if (self.workspace / "shards").is_dir() else []:
                shard_id = shard_path.stem
                pages_dir = self.workspace / "extractions" / shard_id / "pages"
                if not pages_dir.is_dir() or not any(pages_dir.rglob("*.md")):
                    self.fail((f"extractions/{shard_id}/pages", "survival shard wrote no overview page"), "COVERAGE_MISSING")
            return
        for unit in indexes["units"]:
            if unit["id"] not in covered and unit["id"] not in skipped:
                self.fail((f"extractions/{unit['shard']}/result.json", f"source {unit['cite']} has no coverage entry and no skip reason"), "COVERAGE_MISSING")

    # Gate 2: the shape of every page
    def page_contract(self) -> None:
        for rel, text in self.pages.items():
            if Path(rel).name in FORBIDDEN_BASENAMES:
                self.fail((rel, "forbidden file"), "PAGE_FORMAT")
                continue
            frontmatter, body, duplicates = parse_frontmatter(text)
            if frontmatter is None:
                self.fail((rel, "missing YAML frontmatter"), "PAGE_FORMAT")
                continue
            for key in duplicates:
                self.fail((rel, f"duplicate frontmatter key {key}"), "PAGE_FORMAT")
            page_type, title = frontmatter.get("type", ""), frontmatter.get("title", "")
            description = frontmatter.get("description", "")
            expected = "index" if rel == "index.md" else page_type
            if page_type not in ALLOWED_TYPES or page_type != expected:
                self.fail((rel, f"invalid type {page_type!r}"), "PAGE_FORMAT")
            if not title:
                self.fail((rel, "empty title"), "PAGE_FORMAT")
            if not description or "\n" in description:
                self.fail((rel, "description must be a non-empty single line"), "PAGE_FORMAT")
            h1 = H1_RE.findall(body)
            if len(h1) != 1 or h1[0].strip() != title:
                self.fail((rel, f"expected one H1 equal to the title, found {h1}"), "PAGE_FORMAT")

    # Gate 3: citations are real, Sources is unique, links resolve
    def evidence(self) -> None:
        for rel, text in self.pages.items():
            if rel == "index.md":
                continue
            body = re.sub(r"<!--.*?-->", "", text, flags=re.DOTALL)
            body = FRONTMATTER_RE.sub("", body, count=1)
            targets = [unquote(match[0] or match[1]) for match in MARKDOWN_LINK_RE.findall(body)]
            sources_headings = [heading.lower() for heading in H2_RE.findall(body) if heading.strip().lower() in SOURCES_HEADINGS]
            if len(sources_headings) != 1:
                self.fail((rel, f"expected exactly one Sources heading, found {len(sources_headings)}"), "SOURCES_SECTION")
            if not any(target in self.cites for target in targets):
                self.fail((rel, "the page cites no source"), "SOURCES_SECTION")
            for target in targets:
                if target in self.deleted_cites and rel not in self.unchanged:
                    self.fail((rel, f"cites a source deleted in this run: {target}"), "SOURCE_DELETED")
                if target in self.cites or target.startswith(("http://", "https://")):
                    continue
                if target not in self.pages and target != "index.md":
                    self.fail((rel, f"link leads nowhere: {target}"), "LINK_BROKEN")

    # Gate 4: conflict records and their anchors
    def conflicts(self) -> None:
        for rel, text in self.pages.items():
            body_with_comments = FRONTMATTER_RE.sub("", text, count=1)
            blocks = list(TRAILER_RE.finditer(text))
            if len(blocks) != 1 or text[blocks[0].end():].strip():
                self.fail((rel, "expected exactly one closed, trailing CONFLICTS_CONTENT comment"), "CONFLICT_SCHEMA")
                continue
            raw = blocks[0].group(1).strip()
            try:
                records = json.loads("[" + raw + "]") if raw else []
            except json.JSONDecodeError as error:
                self.fail((rel, f"invalid JSON in CONFLICTS_CONTENT: {error}"), "CONFLICT_SCHEMA")
                continue
            body = re.sub(r"<!--.*?-->", "", body_with_comments, flags=re.DOTALL)
            if LEFTOVER_RE.search(body):
                self.fail((rel, "a [[...]] marker is left in the body"), "ANCHOR_MARKER_LEFT")
            for index, record in enumerate(records):
                where = (rel, f"conflict[{index}]")
                if not isinstance(record, dict):
                    self.fail((where, "record is not an object"), "CONFLICT_SCHEMA")
                    continue
                human = record.get("fix_plan") == HUMAN_FIX_PLAN
                if not human:
                    missing = REQUIRED_FIELDS - set(record)
                    if missing:
                        self.fail((where, f"missing fields {sorted(missing)}"), "CONFLICT_SCHEMA")
                        continue
                    for field, kind in FIELD_RULES.items():
                        if not isinstance(record[field], kind):
                            self.fail((where, f"{field} must be a string"), "CONFLICT_SCHEMA")
                    if record["severity"] not in ("high", "medium", "low"):
                        self.fail((where, f"invalid severity {record['severity']!r}"), "CONFLICT_SCHEMA")
                    if record["conflict_type"] not in ("fact", "opinion", "human_conclusion"):
                        self.fail((where, f"invalid conflict_type {record['conflict_type']!r}"), "CONFLICT_SCHEMA")
                if record.get("state") not in ("fixed", "unfixed"):
                    self.fail((where, f"invalid state {record.get('state')!r}"), "CONFLICT_SCHEMA")
                if not is_valid_timestamp(record.get("begin_time")):
                    self.fail((where, f"begin_time must be integer Unix seconds, got {record.get('begin_time')!r}"), "CONFLICT_SCHEMA")
                if record.get("state") == "unfixed" and record.get("fix_time") is not None:
                    self.fail((where, "fix_time must be null for an unfixed conflict"), "CONFLICT_SCHEMA")
                if record.get("state") == "fixed":
                    if not human:
                        self.fail((where, "auto-fixed conflict is disallowed; non-human conflicts must be unfixed"), "CONFLICT_SCHEMA")
                    if not is_valid_timestamp(record.get("fix_time")):
                        self.fail((where, f"fix_time must be integer Unix seconds for a fixed conflict, got {record.get('fix_time')!r}"), "CONFLICT_SCHEMA")
                    elif is_valid_timestamp(record.get("begin_time")) and record["fix_time"] < record["begin_time"]:
                        self.fail((where, "fix_time earlier than begin_time"), "CONFLICT_SCHEMA")
                match_text = record.get("match_text")
                if not isinstance(match_text, str) or not match_text.strip():
                    self.fail((where, "match_text is empty"), "ANCHOR_NOT_SENTENCE")
                elif match_text not in body:
                    self.fail((where, "match_text not found verbatim in the page body"), "ANCHOR_NOT_SENTENCE")
                elif not is_anchor_text(match_text):
                    self.fail((where, f"match_text must be one sentence, or two that belong together: {match_text[:60]!r}"), "ANCHOR_NOT_SENTENCE")

    # Gate 5: sentences and records a human resolution protects are untouched
    def human_conclusions(self) -> None:
        for entry in self.ledger.get("baseline", []):
            rel = entry["id"]
            try:
                baseline_text = read_entry(entry, workspace=self.workspace)
            except (OSError, UnicodeError):
                continue
            humans = [record for record in self._records(baseline_text) if isinstance(record, dict) and record.get("fix_plan") == HUMAN_FIX_PLAN]
            if not humans:
                continue
            if rel not in self.pages:
                self.fail((rel, "a page with human resolutions is missing from the staged Wiki"), "HUMAN_RECORD_CHANGED")
                continue
            staged_text = self.pages[rel]
            staged_humans = [record for record in self._records(staged_text) if isinstance(record, dict) and record.get("fix_plan") == HUMAN_FIX_PLAN]
            for record in humans:
                if record not in staged_humans:
                    self.fail((rel, f"a human resolution record changed: {str(record.get('match_text'))[:60]!r}"), "HUMAN_RECORD_CHANGED")
                if record.get("match_text") and record["match_text"] not in re.sub(r"<!--.*?-->", "", staged_text, flags=re.DOTALL):
                    self.fail((rel, f"a sentence protected by a human resolution is missing: {str(record.get('match_text'))[:60]!r}"), "HUMAN_RECORD_CHANGED")

    @staticmethod
    def _records(text: str) -> list:
        match = TRAILER_RE.search(text)
        if not match:
            return []
        raw = match.group(1).strip()
        try:
            return json.loads("[" + raw + "]") if raw else []
        except json.JSONDecodeError:
            return []

    # Gate 6: the index lists every page and links only to pages that exist
    def index(self) -> None:
        index = self.pages.get("index.md")
        if index is None:
            self.fail(("index.md", "missing"), "INDEX_PAGE_UNKNOWN")
            return
        targets = {unquote(match[0] or match[1]) for match in MARKDOWN_LINK_RE.findall(index)}
        for target in targets:
            if target != "index.md" and target not in self.pages and target not in self.cites:
                self.fail(("index.md", f"lists a page that does not exist: {target}"), "INDEX_PAGE_UNKNOWN")
        for rel in self.pages:
            if rel != "index.md" and rel not in targets:
                self.fail(("index.md", f"does not list {rel}"), "INDEX_PAGE_UNKNOWN")

    def _claim_cited(self, claim: dict, joined: str, indexes: dict) -> bool:
        """True when the anchored sentence names one of the claim source's references.

        A reference the ledger does not know is left to the schema checks instead of
        failing here.
        """
        refs = indexes["refs"].get(self._resolve(claim.get("source", ""), indexes))
        return not refs or any(ref in joined for ref in refs)

    # Gate 3 continued: every source is really cited, and every conflict sentence cites each of its sides
    def citations(self) -> None:
        indexes = self._indexes()
        staged_text = "\n".join(self.pages.values())
        if self.ledger.get("mode") != "survival":
            skipped = self._skipped_units(indexes)
            for unit in indexes["units"]:
                if unit["id"] in skipped:
                    continue
                # A logical document counts as cited once any chunk it owns is cited.
                refs = indexes["refs"].get(unit["id"]) or {unit["id"]}
                if not any(ref in staged_text for ref in refs):
                    self.fail((f"extractions/{unit.get('shard', '')}/pages", f"source {unit['cite']} is mapped in coverage but never cited on a page"), "COVERAGE_MISSING")
        plan_path = self.workspace / "merge_plan.json"
        cons_dir = self.workspace / "consolidated" / "pages"
        use_cons = plan_path.is_file() and cons_dir.is_dir()
        dedup_conflicts: dict = {}
        extra_conflicts: list = []
        if use_cons:
            plan = json.loads(plan_path.read_text(encoding="utf-8"))
            for group in plan.get("merge_groups") or []:
                res_path = Path(group["result_file"])
                if res_path.is_file():
                    try:
                        res = json.loads(res_path.read_text(encoding="utf-8"))
                        dedup_conflicts.update(res.get("dedup_conflicts") or {})
                        for c in res.get("new_conflicts") or []:
                            if isinstance(c, dict):
                                extra_conflicts.append((group["id"], c))
                    except json.JSONDecodeError:
                        pass
            all_pages = [path.read_text(encoding="utf-8") for path in cons_dir.rglob("*.md")]
            conflict_items = [
                (shard_id, c) for shard_id, result in self.results.items() for c in (result.get("conflicts") or [])
            ] + extra_conflicts
            for origin, conflict in conflict_items:
                if not isinstance(conflict, dict) or conflict.get("conflict_type") == "human_conclusion":
                    continue
                cid = str(conflict.get("id"))
                if cid in dedup_conflicts:
                    continue
                pattern = re.compile(r"\[\[" + re.escape(cid) + r"\]\](.+?)\[\[/" + re.escape(cid) + r"\]\]", re.DOTALL)
                joined = " ".join(match.group(1) for page in all_pages for match in pattern.finditer(page))
                for claim in conflict.get("claims") or []:
                    if self._claim_cited(claim, joined, indexes):
                        continue
                    src_id = self._resolve(claim.get("source", ""), indexes)
                    self.fail(("consolidated/pages", f"the anchored sentence of {cid} does not cite its claim source {src_id[:12]}…; cite each side inside the sentence"), "CONFLICT_CITATION_MISSING")
        else:
            for shard_id, result in self.results.items():
                pages_dir = self.workspace / "extractions" / shard_id / "pages"
                pages = [path.read_text(encoding="utf-8") for path in pages_dir.rglob("*.md")] if pages_dir.is_dir() else []
                for conflict in result.get("conflicts") or []:
                    if not isinstance(conflict, dict) or conflict.get("conflict_type") == "human_conclusion":
                        continue  # the human sentence stays as it is
                    pattern = re.compile(r"\[\[" + re.escape(str(conflict.get("id"))) + r"\]\](.+?)\[\[/" + re.escape(str(conflict.get("id"))) + r"\]\]", re.DOTALL)
                    joined = " ".join(match.group(1) for page in pages for match in pattern.finditer(page))
                    for claim in conflict.get("claims") or []:
                        if self._claim_cited(claim, joined, indexes):
                            continue
                        src_id = self._resolve(claim.get("source", ""), indexes)
                        self.fail((f"extractions/{shard_id}/pages", f"the anchored sentence of {conflict.get('id')} does not cite its claim source {src_id[:12]}…; cite each side inside the sentence"), "CONFLICT_CITATION_MISSING")

    # Gate 9 (Stage 2c): consolidation conservation — no cited source or conflict anchor dropped
    def consolidation(self) -> None:
        plan_path = self.workspace / "merge_plan.json"
        cons_dir = self.workspace / "consolidated" / "pages"
        if not plan_path.is_file() or not cons_dir.is_dir():
            return
        plan = json.loads(plan_path.read_text(encoding="utf-8"))
        staged_text = "\n".join(self.pages.values())
        for cite in plan.get("expected_sources") or []:
            if cite not in staged_text:
                self.fail(("consolidated/pages", f"source {cite} was cited before consolidation but dropped after"), "MERGE_SOURCE_DROPPED")
        dedup_conflicts: dict = {}
        for group in plan.get("merge_groups") or []:
            res_path = Path(group["result_file"])
            if res_path.is_file():
                try:
                    dedup_conflicts.update(json.loads(res_path.read_text(encoding="utf-8")).get("dedup_conflicts") or {})
                except json.JSONDecodeError:
                    pass
        anchored = set()
        for page in cons_dir.rglob("*.md"):
            anchored.update(cid for cid, _ in ANCHOR_RE.findall(page.read_text(encoding="utf-8")))
        for cid in plan.get("expected_conflicts") or []:
            if cid not in anchored and not (dedup_conflicts.get(cid) in anchored):
                self.fail(("consolidated/pages", f"conflict anchor {cid} was present before consolidation but dropped after"), "MERGE_CONFLICT_DROPPED")

    # Last: a shard's pages stay near the size budget the task sheet gave, so the Wiki stays a reference
    def size_budget(self) -> None:
        if self.ledger.get("mode") == "survival":
            return
        for shard_path in sorted((self.workspace / "shards").glob("shard_*.json")) if (self.workspace / "shards").is_dir() else []:
            shard = json.loads(shard_path.read_text(encoding="utf-8"))
            pages_dir = self.workspace / "extractions" / shard["id"] / "pages"
            if not shard.get("budget_bytes") or not pages_dir.is_dir():
                continue
            used = sum(prose_bytes(path) for path in pages_dir.rglob("*.md"))
            budget = max(shard["budget_bytes"], 4 * 1024)
            if used > budget * SIZE_TOLERANCE:
                self.fail((f"extractions/{shard['id']}/pages", f"{used / 1024:.0f} KB of prose (excluding citation URLs) against a budget of {budget / 1024:.0f} KB; condense prose"), "SIZE_BUDGET")

    def run(self) -> int:
        for gate in (self.coverage, self.page_contract, self.evidence, self.citations, self.conflicts, self.human_conclusions, self.index, self.consolidation, self.size_budget):
            gate()
        counts: dict = {}
        for code, _, _ in self.failures:
            counts[code] = counts.get(code, 0) + 1
        if self.failures:
            print(f"gate: FAILED, {len(self.failures)} problem(s): " + ", ".join(f"{code}={count}" for code, count in sorted(counts.items())), file=sys.stderr)
            for code, where, detail in self.failures:
                print(f"  {code}  {where}  {detail}", file=sys.stderr)
            return 1
        records = sum(len(self._records(text)) for text in self.pages.values())
        print(f"gate: OK ({len(self.pages)} pages, {records} conflict records)")
        return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--workspace", type=Path, required=True)
    return Gate(parser.parse_args().workspace).run()


if __name__ == "__main__":
    sys.exit(main())
