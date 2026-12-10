#!/usr/bin/env python3
"""Stage 2 of the LLM Wiki compile: plan the consolidation of the draft pages.

Usage:
    python3 merge_plan.py --workspace <dir> --skill-dir <dir>
        [--semantic-groups <semantic_groups.json>] [--max-group-kb 18] [--max-group-pages 10]

Reads ledger.json and the shard draft pages under extractions/shard_*/pages/. Which drafts
belong on one page is decided by a grouping worker from the draft catalog (titles and
descriptions). Everything else is decided here:

    first run   writes group/ (the catalog listing and the grouping worker's task sheet)
                and exits with status 3
    next run    applies semantic_groups.json: well-sized standalone pages pass through
                unchanged (copied to consolidated/pages/), an oversized group is cut into
                equal parts, and small independent groups are packed into worker batches

Exit status 3 means "a grouping worker is needed"; any other non-zero status is a failure.
Without a grouping worker the run still plans: drafts that share a final path are merged
and every other draft passes through.

The same run compares the hard claims of every shard (fact_cards.json) by subject, so a
merge worker sees what other shards assert about the subjects it is merging.

Outputs in <workspace>:
    merge_plan.json                  full plan (passthrough, merge_groups, expected_sources, expected_conflicts)
    consolidated/pages/**            passthrough pages copied verbatim (anchors intact)
    consolidation/merge_task_NN.md   one task sheet per merge batch for Stage 2 workers
    consolidation/merge_result_NN.json is what each merge worker writes back
"""

import argparse
import hashlib
import json
import re
import shutil
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

import planning
from _common import ANCHOR_RE, HUMAN_FIX_PLAN, TRAILER_RE, parse_frontmatter as _parse_fm, safe_name

LINK_RE = re.compile(r"\[([^\]]*)\]\((?:<([^>]+?)>|([^\s)]+))")
GROUP_FILE = "semantic_groups.json"
ALIASES_FILE = "subject_aliases.json"
NEEDS_GROUPING = 3
GROUPING_SKIP_PAGES = 3


def parse_frontmatter(text: str) -> tuple:
    fm, body, _ = _parse_fm(text, parse_lists=True)
    return (fm or {}), body


def normalize_citations(body: str) -> str:
    body = re.sub(r"\]\(<([^<>\s]+)>(#[^)\s>]*)\)", r"](<\1\2>)", body)
    return re.sub(r"\]\(<([^<>\s]+?)(#[^>\s)]*)?\)", r"](<\1\2>)", body)


def extract_cites(body: str, cite_set: set) -> list:
    found = []
    seen = set()
    for match in LINK_RE.finditer(normalize_citations(body)):
        target = (match.group(2) or match.group(3) or "").split("#", 1)[0]
        if target in cite_set and target not in seen:
            seen.add(target)
            found.append(target)
    return found


def load_human_pages(ledger: dict, workspace: Path) -> set:
    human_rels = set()
    for entry in ledger.get("baseline", []):
        path = Path(entry["local_path"]) if entry.get("local_path") else (workspace / entry["cached_path"])
        try:
            text = path.read_bytes().decode("utf-8")
        except (OSError, UnicodeError):
            continue
        match = TRAILER_RE.search(text)
        if not match:
            continue
        raw = match.group(1).strip()
        try:
            records = json.loads("[" + raw + "]") if raw else []
        except json.JSONDecodeError:
            continue
        if any(isinstance(r, dict) and r.get("fix_plan") == HUMAN_FIX_PLAN for r in records):
            human_rels.add(entry["id"])
    return human_rels


def normalize_aliases(raw) -> dict:
    """Spelling -> subject, both normalised; anything that is not such a mapping is ignored."""
    aliases = {}
    if isinstance(raw, dict):
        for spelling, subject in raw.items():
            if isinstance(spelling, str) and isinstance(subject, str) and spelling.strip() and subject.strip():
                aliases[planning.bucket_key(spelling)] = planning.bucket_key(subject)
    return aliases


def load_aliases(path: Path) -> dict:
    if not path.is_file():
        return {}
    try:
        return normalize_aliases(json.loads(path.read_text(encoding="utf-8")))
    except json.JSONDecodeError:
        return {}


def load_fact_cards(workspace: Path) -> list:
    """Every hard claim the shard workers registered, with the shard that made it."""
    cards = []
    root = workspace / "extractions"
    for shard_dir in sorted(root.glob("shard_*")) if root.is_dir() else []:
        path = shard_dir / "fact_cards.json"
        if not path.is_file():
            continue
        try:
            entries = json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            continue
        if isinstance(entries, dict):
            entries = entries.get("cards") or []
        for card in entries:
            if isinstance(card, dict) and card.get("subject") and card.get("claim"):
                cards.append(dict(card, shard=shard_dir.name))
    return cards


def claims_elsewhere(table: dict, batch_members: set) -> list:
    """Claims about a subject this batch also makes claims about, made by other shards."""
    lines = []
    for subject in sorted(table):
        cards = table[subject]
        inside = [card for card in cards if card.get("_page") in batch_members]
        outside = [card for card in cards if card.get("_page") not in batch_members]
        if not inside or not outside:
            continue
        own = "; ".join(f"{card.get('attribute', '?')}: {card['claim']}" for card in inside[:4])
        lines.append(f"- **{subject}** — yours: {own}")
        for card in outside[:6]:
            lines.append(f"  - elsewhere ({card.get('shard', '?')}): {card.get('attribute', '?')}: {card['claim']} — `{card.get('cite', '')}`")
    return lines


def render_merge_task(batch: dict, by_key: dict, skill_dir: str, workspace: Path, instructions: str, claims: list) -> str:
    subgroups = batch["subgroups"]
    members = [by_key[key] for key in batch["members"]]
    total_kb = sum(member["bytes"] for member in members) / 1024
    all_cites = sorted({cite for member in members for cite in member["cites"]})
    all_conflicts = sorted({cid for member in members for cid in member["anchors"]})
    human_targets = [member["rel"] for member in members if member["has_human"]]

    multi = len(subgroups) > 1
    lines = [
        f"# Consolidation task sheet — {batch['id']}" + (f" ({len(subgroups)} independent sub-groups)" if multi else ""),
        "",
        "Stage 2 of the LLM Wiki compile. "
        + (
            "This batch packs several small, **independent** sub-groups into one worker to save dispatch overhead. Consolidate each sub-group into its own 1 page (NEVER mix drafts from different sub-groups together)."
            if multi
            else "You merge a small group of related or fragmented draft pages into 1 (at most 2 if clearly distinct types) well-structured page."
        )
        + " Preserve every conflict anchor and every source citation, and check for any unrecorded semantic, numeric, or affirmative conflicts across drafts within the same sub-group. If a draft is clearly unrelated to the others in its sub-group, do NOT force-merge it — keep it as its own standalone page in `output_pages`.",
        "",
        "## Read first",
        "",
        f"1. `{skill_dir}/references/04_consolidation_spec.md` — consolidation rules, veto power, anchor/citation conservation, and `merge_result` schema.",
        f"2. `{skill_dir}/references/02_conflict_spec.md` — six-phrase alignment + five questions if you discover a new conflict while merging.",
        "",
    ]
    if instructions.strip():
        lines += [
            "## Task instructions (from this compile run — apply strictly)",
            "",
            instructions.strip(),
            "",
        ]
    lines += [
        f"## Draft pages to consolidate ({len(members)} pages, {total_kb:.1f} KB total)",
        "",
    ]
    for idx, group in enumerate(subgroups):
        if multi:
            label = chr(ord("A") + idx) if idx < 26 else str(idx + 1)
            group_kb = sum(by_key[key]["bytes"] for key in group["members"]) / 1024
            lines += [f"### Sub-group {label} ({group['bucket']}, {len(group['members'])} pages, {group_kb:.1f} KB) — merge independently", ""]
        lines += [
            "| Draft path (read this file) | Current rel | Type | Sources | Size | Anchors |",
            "| --- | --- | --- | --- | --- | --- |",
        ]
        for key in group["members"]:
            member = by_key[key]
            anchors_str = ", ".join(member["anchors"]) or "—"
            lines.append(f"| `{member['file']}` | `{member['rel']}` | {member['type']} | {len(member['cites'])} | {member['bytes'] / 1024:.1f} KB | {anchors_str} |")
        lines.append("")
    if claims:
        lines += [
            "## Claims about your subjects, made by other shards",
            "",
            "Each shard registered the hard claims it put on its pages. The subjects below appear both in your drafts and elsewhere. "
            "Compare your drafts' rules, numbers, dates, defaults and owners with the claims from other shards. "
            "When they are incompatible and no existing `[[Cx]]` anchor records it, verify both sides in the cited sources, "
            "then record a new conflict in `new_conflicts` and anchor it on your page. Do not copy an outside claim onto your page unless your drafts support it.",
            "",
        ]
        lines.extend(claims)
        lines.append("")
    lines += [
        "## Conservation checklist (checked by gate_check.py)",
        "",
        f"- **Required conflict anchors ({len(all_conflicts)})**: " + (", ".join(f"`{c}`" for c in all_conflicts) if all_conflicts else "(none)"),
        f"- **Required cited sources ({len(all_cites)})**: every source cited by the drafts above must still be cited at least once with its line locator.",
    ]
    if human_targets:
        lines.append(f"- **Human-protected canonical path(s)**: {', '.join(f'`{p}`' for p in human_targets)} — keep this path and keep all human-protected sentences verbatim.")
    lines += [
        "",
        "## Semantic conflict check (affirmative / cross-draft rules)",
        "",
        "While combining drafts within a sub-group, compare rules, defaults, limits, responsibilities, and prerequisites for the same subject. If two drafts make mutually exclusive affirmative claims (not already covered by an existing `[[Cx]]` anchor), record a new conflict in `new_conflicts` (using IDs like `" + batch["id"].upper() + "-C1`) and wrap the conflict sentence in `[[...]]...[[/...]]`.",
        "",
        "## Output — write only these",
        "",
        f"- Consolidated page(s): `{workspace.as_posix()}/consolidated/pages/<type>/<Title>.md`",
        f"- Manifest (combining all sub-groups above): `{workspace.as_posix()}/consolidation/merge_result_{batch['id'].split('_')[1]}.json`",
        "",
    ]
    return "\n".join(lines)


def same_path_keys(pages: list) -> set:
    """Keys of drafts that share a final path with another draft: they must be merged together."""
    shared = defaultdict(list)
    for page in pages:
        shared[page["rel"]].append(page["key"])
    return {key for keys in shared.values() if len(keys) > 1 for key in keys}


def grouping_plan(pages: list, answer, forced: set, report=lambda problem: None, max_bytes=18 * 1024, max_sources=18, max_pages=10) -> tuple:
    """Turn a grouping worker's answer into the groups a merge worker can handle.

    Returns (groups, named keys). A draft the answer does not name stands alone. Drafts that
    share a final path are merged whatever the answer says. A comparison page states
    differences, so it is not merged into the subject it compares. ``answer`` is None when no
    grouping worker ran.
    """
    by_key = {page["key"]: page for page in pages}
    sizes = {page["key"]: page["bytes"] for page in pages}
    sources_of = {page["key"]: page["cites"] for page in pages}
    if answer is None:
        plan, named = {"buckets": [], "related": []}, set()
    else:
        entries = [{"id": page["key"], "title": page["title"], "directory": ""} for page in pages]
        plan, problems = planning.normalize_plan(entries, answer)
        for problem in problems:
            report(problem)
        named = set(plan["assigned"]) - forced
        plan["buckets"] = [
            {"name": bucket["name"], "documents": [document for document in bucket["documents"] if document in named]}
            for bucket in plan["buckets"]
        ]
    if forced:
        plan["buckets"].insert(0, {"name": "same path", "documents": sorted(forced)})
    cut = planning.merge_groups(plan, sizes, sources_of, max_bytes, max_sources, max_pages)
    groups = [
        {"bucket": group["bucket"], "members": [key for key in group["members"] if by_key[key]["type"] != "comparison" or group["bucket"] == "same path"]}
        for group in cut
    ]
    return [group for group in groups if len(group["members"]) > 1], named


def write_grouping_inputs(pages: list, workspace: Path, skill_dir: str, cards: list) -> None:
    """The catalog a grouping worker reads: every draft's path, title and description."""
    entries = [
        {
            "id": page["key"],
            "title": page["title"],
            "directory": "",
            "note": page["description"][:160],
            "tokens": max(1, page["bytes"] // 4),
        }
        for page in pages
    ]
    written = planning.write_plan_inputs(
        entries, workspace / "group", skill_dir=skill_dir, output_path=(workspace / GROUP_FILE).as_posix(),
        heading="group the draft pages",
        guidance=(
            "Drafts that explain the same subject, or fragments of one subject, go in one group: they will be merged into one page.",
            "Synonyms and mixed languages name one subject: `Permissions` and `ACL` belong together.",
            "A draft that stands well on its own may be left in no group; it is then kept as it is.",
        ),
    )
    subjects = sorted({planning.bucket_key(card["subject"]) for card in cards})
    (workspace / "group" / "subjects.md").write_text(
        "# Subjects the shards made claims about\n\n"
        "After writing the groups, map every spelling below that names the same subject to one subject spelling "
        f"and write it to `{workspace / ALIASES_FILE}` as JSON (`{{\"acl\": \"Permissions\"}}`). Omit the file when every spelling is its own subject.\n\n"
        + "\n".join(f"- {subject}" for subject in subjects)
        + "\n",
        encoding="utf-8",
    )
    return written


def merge_signature(members: list, drafts: dict) -> str:
    """What a merge batch depends on: its drafts' paths and exact text."""
    digest = hashlib.sha256()
    for key in sorted(members):
        digest.update(key.encode("utf-8"))
        try:
            digest.update(hashlib.sha256(Path(drafts[key]["file"]).read_bytes()).digest())
        except OSError:
            digest.update(b"missing")
    return digest.hexdigest()


def finished_merges(workspace: Path) -> dict:
    """Merge batches an earlier run of this stage completed: {signature: {result, pages}}.

    Re-planning after one merge worker failed used to throw away every finished batch.
    A batch whose drafts did not change is carried over from the plan and results on disk.
    """
    plan_path = workspace / "merge_plan.json"
    if not plan_path.is_file():
        return {}
    try:
        plan = json.loads(plan_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return {}
    finished = {}
    pages_dir = workspace / "consolidated" / "pages"
    for group in plan.get("merge_groups") or []:
        result_path = Path(group.get("result_file") or "")
        if not result_path.is_file() or not group.get("members"):
            continue
        try:
            result = json.loads(result_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            continue
        pages = {}
        for rel in result.get("output_pages") or []:
            path = pages_dir / rel
            if path.is_file():
                pages[rel] = path.read_bytes()
        if not pages:
            continue
        # The signature stored when the batch was planned was taken from the drafts it was
        # planned with; recomputing it now would call a batch finished after its drafts changed.
        signature = group.get("signature")
        if not signature:
            continue  # planned before batches recorded what they depend on
        finished[signature] = {"result": result, "pages": pages}
    return finished


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--workspace", type=Path, required=True)
    parser.add_argument("--skill-dir", required=True)
    parser.add_argument("--semantic-groups", type=Path, default=None, help="groups written by a grouping worker (default: <workspace>/semantic_groups.json)")
    parser.add_argument("--max-group-kb", type=float, default=18.0, help="max draft KB combined in one merge group")
    parser.add_argument("--max-batch-kb", type=float, default=18.0, help="max draft KB packed into one consolidation worker batch")
    parser.add_argument("--max-group-sources", type=int, default=18, help="max unique sources combined in one merge group")
    parser.add_argument("--max-group-pages", type=int, default=10, help="max draft pages combined in one merge group")
    parser.add_argument("--no-grouping", action="store_true", help="plan without a grouping worker: merge only drafts that share a final path")
    args = parser.parse_args()

    workspace = args.workspace
    ledger = json.loads((workspace / "ledger.json").read_text(encoding="utf-8"))
    cite_set = {entry["cite"] for entry in ledger["sources"]}
    human_rels = load_human_pages(ledger, workspace)

    pages = []
    ext_root = workspace / "extractions"
    for shard_dir in sorted(ext_root.glob("shard_*")) if ext_root.is_dir() else []:
        pages_dir = shard_dir / "pages"
        if not pages_dir.is_dir():
            continue
        for path in sorted(pages_dir.rglob("*.md")):
            text = path.read_bytes().decode("utf-8")
            fm, body = parse_frontmatter(text)
            page_type = str(fm.get("type", "")).strip()
            title = str(fm.get("title", path.stem)).strip()
            rel = f"{page_type}/{safe_name(title)}.md" if page_type else path.relative_to(pages_dir).as_posix()
            cites = extract_cites(body, cite_set)
            anchors = [match.group(1) for match in ANCHOR_RE.finditer(body)]
            tags = fm.get("tags") if isinstance(fm.get("tags"), list) else []
            nbytes = len(text.encode("utf-8"))
            pages.append(
                {
                    "key": f"{shard_dir.name}/{path.relative_to(pages_dir).as_posix()}",
                    "shard": shard_dir.name,
                    "file": path.as_posix(),
                    "draft_rel": path.relative_to(pages_dir).as_posix(),
                    "rel": rel,
                    "type": page_type,
                    "title": title,
                    "description": str(fm.get("description", "")).strip(),
                    "tags": tags,
                    "body": body,
                    "bytes": nbytes,
                    "cites": cites,
                    "anchors": anchors,
                    "has_human": rel in human_rels,
                }
            )

    if not pages:
        raise SystemExit(f"no draft pages found under {ext_root}")
    if ledger.get("mode") == "survival" or ledger.get("single_pass") or len(pages) <= GROUPING_SKIP_PAGES:
        print(f"merge_plan: skipped ({len(pages)} draft pages go directly to Stage 3)")
        return 0

    by_key = {page["key"]: page for page in pages}
    sizes = {page["key"]: page["bytes"] for page in pages}
    group_path = args.semantic_groups or (workspace / GROUP_FILE)

    forced = same_path_keys(pages)
    group_path = args.semantic_groups or (workspace / GROUP_FILE)
    answer = None
    if group_path.is_file():
        answer = json.loads(group_path.read_text(encoding="utf-8"))
    elif not args.no_grouping:
        written = write_grouping_inputs(pages, workspace, args.skill_dir, load_fact_cards(workspace))
        print(
            f"merge_plan: {len(pages)} draft pages need grouping; wrote {written['task']} and {len(written['listings'])} listing(s). "
            "Run one grouping worker on the task sheet, then run this command again."
        )
        return NEEDS_GROUPING

    def report(problem: str) -> None:
        print(f"merge_plan: grouping: {problem}", file=sys.stderr)

    groups, grouped = grouping_plan(
        pages, answer, forced, report=report,
        max_bytes=int(args.max_group_kb * 1024), max_sources=args.max_group_sources, max_pages=args.max_group_pages,
    )
    by_key = {page["key"]: page for page in pages}
    merged_keys = {key for group in groups for key in group["members"]}
    # Read what an earlier run of this stage finished before it is cleared below.
    finished = finished_merges(workspace)

    consolidated_pages = workspace / "consolidated" / "pages"
    consolidation_dir = workspace / "consolidation"
    for directory in (consolidated_pages, consolidation_dir):
        if directory.is_dir():
            shutil.rmtree(directory)
        directory.mkdir(parents=True, exist_ok=True)

    passthrough = []
    for page in pages:
        if page["key"] in merged_keys:
            continue
        dest = consolidated_pages / page["rel"]
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(page["file"], dest)
        passthrough.append(
            {
                "key": page["key"],
                "rel": page["rel"],
                "draft_rel": page["draft_rel"],
                "file": page["file"],
                "dest": dest.as_posix(),
                "bytes": page["bytes"],
                "cites": page["cites"],
                "anchors": page["anchors"],
            }
        )

    batches = planning.pack_merge_batches(groups, sizes, int(args.max_batch_kb * 1024))
    table = planning.index_fact_cards(load_fact_cards(workspace), load_aliases(workspace / ALIASES_FILE))
    for card_group in table.values():
        for card in card_group:
            page_path = str(card.get("page", ""))
            card["_page"] = next((key for key in by_key if key.endswith("/" + page_path) or key.split("/", 1)[1] == page_path), "")

    merge_groups = []
    restored = 0
    for batch_idx, batch in enumerate(batches, 1):
        gid = f"merge_{batch_idx:02d}"
        all_members = sorted(key for group in batch["subgroups"] for key in group["members"])
        entry = {
            "id": gid,
            "domain": ", ".join(sorted({group["bucket"] for group in batch["subgroups"] if group["bucket"]})),
            "subgroups": batch["subgroups"],
            "members": all_members,
            "draft_rels": [by_key[key]["rel"] for key in all_members],
            "bytes": batch["bytes"],
            "sources": sorted({cite for key in all_members for cite in by_key[key]["cites"]}),
            "anchors": sorted({anchor for key in all_members for anchor in by_key[key]["anchors"]}),
            "task_sheet": (consolidation_dir / f"merge_task_{batch_idx:02d}.md").as_posix(),
            "result_file": (consolidation_dir / f"merge_result_{batch_idx:02d}.json").as_posix(),
            # What the batch depends on, so a later run can tell that it did not change.
            "signature": merge_signature(all_members, by_key),
        }
        done = finished.get(entry["signature"])
        if done:
            (consolidation_dir / f"merge_result_{batch_idx:02d}.json").write_text(
                json.dumps(done["result"], ensure_ascii=False), encoding="utf-8"
            )
            for rel, content in done["pages"].items():
                target = consolidated_pages / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(content)
            entry["done"] = True
            restored += 1
            merge_groups.append(entry)
            continue
        (consolidation_dir / f"merge_task_{batch_idx:02d}.md").write_text(
            render_merge_task(
                entry, by_key, args.skill_dir, workspace, ledger.get("instructions", ""),
                claims_elsewhere(table, set(all_members)),
            )
            + "\n",
            encoding="utf-8",
        )
        merge_groups.append(entry)

    plan_out = {
        "generated_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "grouping": "worker" if group_path.is_file() else "none",
        "draft_page_count": len(pages),
        "grouped_page_count": len(grouped),
        "passthrough_count": len(passthrough),
        "logical_merge_group_count": len(groups),
        "merge_group_count": len(merge_groups),
        "estimated_final_pages": len(passthrough) + len(groups),
        "expected_sources": sorted({cite for page in pages for cite in page["cites"]}),
        "expected_conflicts": sorted({anchor for page in pages for anchor in page["anchors"]}),
        "passthrough": passthrough,
        "merge_groups": merge_groups,
    }
    (workspace / "merge_plan.json").write_text(json.dumps(plan_out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(
        f"merge_plan: {len(pages)} draft pages -> {len(passthrough)} passthrough + {len(groups)} merge group(s) "
        f"packed into {len(merge_groups)} worker batch(es) (~{plan_out['estimated_final_pages']} target pages); "
        f"largest batch {max((group['bytes'] for group in merge_groups), default=0) / 1024:.1f} KB"
        + (f"; {restored} finished batch(es) carried over" if restored else "")
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
