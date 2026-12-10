#!/usr/bin/env python3
"""Stage 2c-1 of the LLM Wiki compile: plan post-compilation page consolidation.

Usage:
    python3 merge_plan.py --workspace <dir> --skill-dir <dir>
        [--max-group-kb 18] [--max-group-sources 18] [--stub-kb 1.2]
        [--merge-sim 0.30] [--stub-sim 0.18]

Reads ledger.json and the shard draft pages under extractions/shard_*/pages/,
clusters fragmented or cross-shard overlapping pages into bounded merge groups,
copies well-sized standalone pages straight through to consolidated/pages/, and
writes one self-contained task sheet per merge group under consolidation/.

Outputs in <workspace>:
    merge_plan.json                  full plan (passthrough, merge_groups, expected_sources, expected_conflicts)
    consolidated/pages/**            passthrough pages copied verbatim (anchors intact)
    consolidation/merge_task_NN.md   one task sheet per merge group for Stage 2c-2 workers
"""

import argparse
import json
import math
import re
import shutil
import sys
from collections import Counter, OrderedDict, defaultdict
from datetime import datetime, timezone
from pathlib import Path

from _common import (
    ANCHOR_RE,
    HUMAN_FIX_PLAN,
    ID_OR_DATE_RE,
    PREFIX_RE,
    STOP_WORDS,
    TRAILER_RE,
    centroid,
    cosine,
    detect_corpus_affixes,
    parse_frontmatter as _parse_fm,
    safe_name,
    stem,
    strip_affixes,
    tokenize,
)

LINK_RE = re.compile(r"\[([^\]]*)\]\((?:<([^>]+?)>|([^\s)]+))")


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


def infer_domains(pages: list) -> tuple:
    """Assign a normalized domain key to each draft page using data-driven prefixes & recurring leading phrases."""
    raw_prefixes = {}
    for page in pages:
        m = PREFIX_RE.match(page["title"].strip())
        if m:
            cand = m.group(1).strip(" -_")
            if cand and not ID_OR_DATE_RE.match(cand):
                raw_prefixes[page["key"]] = cand

    title_leads = [p["title"].strip() for p in pages]
    lead_strip, _ = detect_corpus_affixes(title_leads)
    p_lead, p_trail = detect_corpus_affixes(list(raw_prefixes.values()))
    lead_strip |= p_lead

    explicit_domains = Counter()
    for page in pages:
        raw = raw_prefixes.get(page["key"], "")
        dom = strip_affixes(raw, lead_strip, p_trail).lower() if raw else ""
        if dom:
            explicit_domains[dom] += 1
            page["_explicit_domain"] = dom
        else:
            page["_explicit_domain"] = ""

    def stripped_title(title: str) -> str:
        return strip_affixes(title.strip(), lead_strip, set()) or title.strip()

    lead1: Counter = Counter()
    lead2: Counter = Counter()
    for page in pages:
        words = re.findall(r"[a-z0-9]+|[\u4e00-\u9fff]{2,}", stripped_title(page["title"]).lower())
        if words and words[0] not in STOP_WORDS:
            lead1[stem(words[0])] += 1
        if len(words) >= 2 and words[0] not in STOP_WORDS:
            lead2[f"{words[0]} {words[1]}"] += 1

    known_two = {k for k, v in lead2.items() if v >= 2} | {k for k in explicit_domains if " " in k}
    known_one = {stem(k) for k, v in lead1.items() if v >= 2} | {stem(k) for k in explicit_domains if " " not in k}

    for page in pages:
        if page["_explicit_domain"]:
            dom = page["_explicit_domain"]
            page["domain"] = dom if " " in dom else stem(dom)
            continue
        words = re.findall(r"[a-z0-9]+|[\u4e00-\u9fff]{2,}", stripped_title(page["title"]).lower())
        if len(words) >= 2 and f"{words[0]} {words[1]}" in known_two:
            page["domain"] = f"{words[0]} {words[1]}"
        elif words and stem(words[0]) in known_one:
            page["domain"] = stem(words[0])
        else:
            page["domain"] = ""
    return sorted(lead_strip), sorted(p_trail)


def build_vectors(pages: list) -> dict:
    counts = {}
    for page in pages:
        c = Counter(tokenize(page["body"]))
        c.update({t: n * 4 for t, n in Counter(tokenize(page["title"])).items()})
        c.update({t: n * 2 for t, n in Counter(tokenize(" ".join(page["tags"]))).items()})
        counts[page["key"]] = c
    total = max(1, len(pages))
    df = Counter(t for c in counts.values() for t in c)
    idf = {t: math.log(total / cnt) + 1.0 for t, cnt in df.items() if cnt < 0.45 * total}
    vectors = {}
    for key, c in counts.items():
        vec = {t: (1.0 + math.log(cnt)) * idf[t] for t, cnt in c.items() if t in idf}
        norm = math.sqrt(sum(v * v for v in vec.values())) or 1.0
        vectors[key] = {t: v / norm for t, v in vec.items()}
    return vectors


def split_oversized(group_keys: list, by_key: dict, vectors: dict, max_bytes: int, max_sources: int, max_pages: int) -> list:
    """Split an oversized merge group into coherent sub-groups via greedy TF-IDF seeding."""
    unassigned = set(group_keys)
    subgroups = []
    while unassigned:
        seed = max(unassigned, key=lambda k: (by_key[k]["bytes"], sum(cosine(vectors[k], vectors[o]) for o in unassigned if o != k)))
        sub = [seed]
        used_bytes = by_key[seed]["bytes"]
        used_sources = set(by_key[seed]["cites"])
        unassigned.remove(seed)
        for cand in sorted(unassigned, key=lambda o: (-cosine(vectors[seed], vectors[o]), o)):
            cand_bytes = by_key[cand]["bytes"]
            cand_sources = used_sources | set(by_key[cand]["cites"])
            if len(sub) >= max_pages or used_bytes + cand_bytes > max_bytes or len(cand_sources) > max_sources:
                continue
            sub.append(cand)
            used_bytes += cand_bytes
            used_sources = cand_sources
            unassigned.remove(cand)
        subgroups.append(sub)
    # Fold any tiny leftover singleton back into its closest subgroup if it fits with 25% slack.
    if len(subgroups) > 1:
        kept = []
        singles = []
        for sub in subgroups:
            if len(sub) == 1 and by_key[sub[0]]["is_stub"]:
                singles.append(sub[0])
            else:
                kept.append(sub)
        for s in singles:
            if kept:
                best = max(kept, key=lambda g: cosine(vectors[s], centroid(vectors, g)))
                best.append(s)
            else:
                kept.append([s])
        subgroups = kept
    return subgroups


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


def render_merge_task(batch: dict, by_key: dict, skill_dir: str, workspace: Path, instructions: str = "") -> str:
    subgroups = batch["subgroups"]
    members = [by_key[k] for k in batch["members"]]
    total_kb = sum(m["bytes"] for m in members) / 1024
    all_cites = sorted({c for m in members for c in m["cites"]})
    all_conflicts = sorted({cid for m in members for cid in m["anchors"]})
    human_targets = [m["rel"] for m in members if m["has_human"]]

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
    for idx, sg in enumerate(subgroups):
        if multi:
            label = chr(ord("A") + idx) if idx < 26 else str(idx + 1)
            sg_kb = sum(by_key[k]["bytes"] for k in sg["members"]) / 1024
            lines += [f"### Sub-group {label} ({sg['domain'] or 'related'}, {len(sg['members'])} pages, {sg_kb:.1f} KB) — merge independently", ""]
        lines += [
            "| Draft path (read this file) | Current rel | Type | Sources | Size | Anchors |",
            "| --- | --- | --- | --- | --- | --- |",
        ]
        for k in sg["members"]:
            m = by_key[k]
            anchors_str = ", ".join(m["anchors"]) or "—"
            lines.append(f"| `{m['file']}` | `{m['rel']}` | `{m['type']}` | {len(m['cites'])} | {m['bytes'] / 1024:.1f} KB | {anchors_str} |")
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


def pack_merge_batches(raw_groups: list, by_key: dict, max_batch_bytes: int, max_subgroups: int = 4) -> list:
    """Bin-pack small independent merge groups into worker batches <= max_batch_bytes."""
    ordered = sorted(raw_groups, key=lambda g: -sum(by_key[k]["bytes"] for k in g["members"]))
    batches = []
    for g in ordered:
        g_bytes = sum(by_key[k]["bytes"] for k in g["members"])
        placed = False
        for b in batches:
            if len(b["subgroups"]) < max_subgroups and b["bytes"] + g_bytes <= max_batch_bytes:
                b["subgroups"].append(g)
                b["bytes"] += g_bytes
                placed = True
                break
        if not placed:
            batches.append({"subgroups": [g], "bytes": g_bytes})
    return batches


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--workspace", type=Path, required=True)
    parser.add_argument("--skill-dir", required=True)
    parser.add_argument("--max-group-kb", type=float, default=18.0, help="max draft KB combined in one merge group")
    parser.add_argument("--max-batch-kb", type=float, default=18.0, help="max draft KB packed into one consolidation worker batch")
    parser.add_argument("--max-group-sources", type=int, default=18, help="max unique sources combined in one merge group")
    parser.add_argument("--max-group-pages", type=int, default=10, help="max draft pages combined in one merge group")
    parser.add_argument("--stub-kb", type=float, default=1.2, help="pages smaller than this (or with <=1 source) are stubs")
    parser.add_argument("--merge-sim", type=float, default=0.30, help="cosine threshold to merge cross-domain groups")
    parser.add_argument("--stub-sim", type=float, default=0.28, help="cosine threshold to absorb a stub into a neighbour")
    args = parser.parse_args()

    workspace = args.workspace
    ledger = json.loads((workspace / "ledger.json").read_text(encoding="utf-8"))
    cite_set = {entry["cite"] for entry in ledger["sources"]}
    cite_to_doc = {entry["cite"]: (entry.get("doc_id") or entry["id"]) for entry in ledger["sources"]}
    human_rels = load_human_pages(ledger, workspace)

    # Load all draft pages from extractions/shard_*/pages/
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
            anchors = [m.group(1) for m in ANCHOR_RE.finditer(body)]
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
                    "tags": tags,
                    "body": body,
                    "bytes": nbytes,
                    "cites": cites,
                    "doc_ids": sorted({cite_to_doc[c] for c in cites if c in cite_to_doc}),
                    "anchors": anchors,
                    "is_stub": len(cites) <= 1 or nbytes < int(args.stub_kb * 1024),
                    "has_human": rel in human_rels,
                }
            )

    if not pages:
        raise SystemExit(f"no draft pages found under {ext_root}")

    if ledger.get("mode") == "survival":
        print(f"merge_plan: skipped [SURVIVAL MODE] ({len(pages)} draft pages go directly to Stage 3)")
        return 0

    lead_affixes, trail_affixes = infer_domains(pages)
    vectors = build_vectors(pages)
    by_key = {p["key"]: p for p in pages}

    def is_comparison_only(keys: list) -> bool:
        return all(by_key[k]["type"] == "comparison" for k in keys)

    # Step 0: exact same-rel collisions across shards MUST be grouped together first (never split passthrough vs merge).
    by_rel: dict = defaultdict(list)
    for p in pages:
        by_rel[p["rel"]].append(p["key"])
    collided_keys = set()
    groups = []
    for rel, keys in sorted(by_rel.items()):
        if len(keys) >= 2:
            dom = next((by_key[k]["domain"] for k in keys if by_key[k]["domain"]), "")
            groups.append({"domain": dom, "members": sorted(keys), "locked_rel": rel})
            collided_keys.update(keys)

    # Step 1: initial groups by normalized domain (keep comparison pages separate from non-comparison pages).
    domain_buckets: dict = defaultdict(list)
    singles = []
    for p in pages:
        if p["key"] in collided_keys:
            continue
        if p["type"] == "comparison":
            singles.append(p["key"])
        elif p["domain"]:
            domain_buckets[p["domain"]].append(p["key"])
        else:
            singles.append(p["key"])

    for dom in sorted(domain_buckets):
        members = domain_buckets[dom]
        # Attach to an existing collided group of the same domain if one exists.
        target = next((g for g in groups if g["domain"] == dom and not is_comparison_only(g["members"])), None)
        if target is not None:
            target["members"].extend(members)
        elif len(members) >= 2:
            groups.append({"domain": dom, "members": members})
        else:
            singles.extend(members)
    for k in singles:
        groups.append({"domain": by_key[k]["domain"], "members": [k]})

    # Build high-similarity logical-document pairs from ledger neighbours (both cross-shard and
    # same-shard-split-across-pages) so drafts covering strongly related sources get grouped together
    # for consolidation & conflict checking regardless of which chunk each draft cited.
    # Note: workspace_init.py stores `neighbours` on `ledger["sources"]` (pointing to chunks[0]["id"]),
    # while `doc_id` maps every chunk back to its logical document.
    src_by_id = {e["id"]: e for e in ledger["sources"]}
    related_doc_pairs: dict = {}
    for e in ledger["sources"]:
        doc_a = e.get("doc_id") or e["id"]
        for nb in e.get("neighbours") or []:
            other = src_by_id.get(nb.get("id"))
            score = float(nb.get("cosine", 0.0))
            if other and score >= 0.22:
                doc_b = other.get("doc_id") or other["id"]
                if doc_a != doc_b:
                    pair = frozenset((doc_a, doc_b))
                    if score > related_doc_pairs.get(pair, 0.0):
                        related_doc_pairs[pair] = score

    # Step 2: cross-domain merge for overlapping groups (high page cosine, shared doc, or related source-doc pair)
    max_bytes = int(args.max_group_kb * 1024)
    merged_any = True
    while merged_any:
        merged_any = False
        best_pair = None
        for i in range(len(groups)):
            for j in range(i + 1, len(groups)):
                gi, gj = groups[i]["members"], groups[j]["members"]
                if is_comparison_only(gi) != is_comparison_only(gj):
                    continue  # preserve explicit comparison pages
                if sum(by_key[k]["bytes"] for k in gi + gj) > max_bytes * 1.4:
                    continue
                sim = cosine(centroid(vectors, gi), centroid(vectors, gj))
                docs_i = {d for k in gi for d in by_key[k]["doc_ids"]}
                docs_j = {d for k in gj for d in by_key[k]["doc_ids"]}
                shared_docs = bool(docs_i & docs_j)
                best_doc_sim = max(
                    (related_doc_pairs.get(frozenset((di, dj)), 0.0) for di in docs_i for dj in docs_j),
                    default=0.0,
                )
                qualifies = (
                    sim >= args.merge_sim
                    or (shared_docs and sim >= 0.22)
                    or (best_doc_sim >= 0.22 and sim >= 0.20)
                    or (best_doc_sim >= 0.26 and sim >= 0.08 and len(gi) + len(gj) <= 4)
                )
                rank = sim + 0.5 * best_doc_sim
                if qualifies and (best_pair is None or rank > best_pair[0]):
                    best_pair = (rank, i, j)
        if best_pair:
            _, i, j = best_pair
            groups[i]["members"].extend(groups[j]["members"])
            if not groups[i]["domain"]:
                groups[i]["domain"] = groups[j]["domain"]
            groups.pop(j)
            merged_any = True

    # Step 3: absorb remaining singleton stubs into their closest compatible neighbor group
    remaining_stubs = [g for g in groups if len(g["members"]) == 1 and by_key[g["members"][0]]["is_stub"] and by_key[g["members"][0]]["type"] != "comparison"]
    for stub_group in remaining_stubs:
        if stub_group not in groups:
            continue
        sk = stub_group["members"][0]
        best = None
        for target in groups:
            if target is stub_group or is_comparison_only(target["members"]):
                continue
            if sum(by_key[k]["bytes"] for k in target["members"]) + by_key[sk]["bytes"] > max_bytes * 1.4:
                continue
            sim = cosine(vectors[sk], centroid(vectors, target["members"]))
            if sim >= args.stub_sim and (best is None or sim > best[0]):
                best = (sim, target)
        if best:
            best[1]["members"].append(sk)
            groups.remove(stub_group)

    # Step 4: split oversized groups so we never produce megapages (keeping same-rel pairs together)
    final_groups = []
    for g in groups:
        total_b = sum(by_key[k]["bytes"] for k in g["members"])
        total_s = len({c for k in g["members"] for c in by_key[k]["cites"]})
        if len(g["members"]) > 1 and (total_b > max_bytes or total_s > args.max_group_sources or len(g["members"]) > args.max_group_pages):
            for sub in split_oversized(g["members"], by_key, vectors, max_bytes, args.max_group_sources, args.max_group_pages):
                final_groups.append({"domain": g["domain"], "members": sub})
        else:
            final_groups.append(g)

    # Safety check: if splitting separated two drafts with the exact same rel, re-unify them into one merge group.
    rel_to_group: dict = {}
    reunified = []
    for g in final_groups:
        rels = {by_key[k]["rel"] for k in g["members"]}
        hit = next((rel_to_group[r] for r in rels if r in rel_to_group), None)
        if hit is not None:
            hit["members"].extend(g["members"])
            for r in rels:
                rel_to_group[r] = hit
        else:
            reunified.append(g)
            for r in rels:
                rel_to_group[r] = g
    final_groups = reunified

    # Prepare output directories
    consolidated_pages = workspace / "consolidated" / "pages"
    consolidation_dir = workspace / "consolidation"
    if consolidated_pages.is_dir():
        shutil.rmtree(consolidated_pages)
    if consolidation_dir.is_dir():
        shutil.rmtree(consolidation_dir)
    consolidated_pages.mkdir(parents=True, exist_ok=True)
    consolidation_dir.mkdir(parents=True, exist_ok=True)

    passthrough = []
    raw_merge_groups = []
    for g in final_groups:
        if len(g["members"]) == 1:
            m = by_key[g["members"][0]]
            dest = consolidated_pages / m["rel"]
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(m["file"], dest)
            passthrough.append(
                {
                    "key": m["key"],
                    "rel": m["rel"],
                    "draft_rel": m["draft_rel"],
                    "file": m["file"],
                    "dest": dest.as_posix(),
                    "bytes": m["bytes"],
                    "cites": m["cites"],
                    "anchors": m["anchors"],
                }
            )
        else:
            raw_merge_groups.append({"domain": g["domain"], "members": sorted(g["members"])})

    # Step 5: bin-pack small independent merge groups into worker batches <= max_batch_kb
    batches = pack_merge_batches(raw_merge_groups, by_key, int(args.max_batch_kb * 1024))
    merge_groups = []
    for batch_idx, batch in enumerate(batches, 1):
        gid = f"merge_{batch_idx:02d}"
        all_members = sorted(k for sg in batch["subgroups"] for k in sg["members"])
        entry = {
            "id": gid,
            "domain": ", ".join(sorted({sg["domain"] for sg in batch["subgroups"] if sg["domain"]})),
            "subgroups": batch["subgroups"],
            "members": all_members,
            "draft_rels": [by_key[k]["rel"] for k in all_members],
            "bytes": batch["bytes"],
            "sources": sorted({c for k in all_members for c in by_key[k]["cites"]}),
            "anchors": sorted({a for k in all_members for a in by_key[k]["anchors"]}),
            "task_sheet": (consolidation_dir / f"merge_task_{batch_idx:02d}.md").as_posix(),
            "result_file": (consolidation_dir / f"merge_result_{batch_idx:02d}.json").as_posix(),
        }
        (consolidation_dir / f"merge_task_{batch_idx:02d}.md").write_text(
            render_merge_task(entry, by_key, args.skill_dir, workspace, instructions=ledger.get("instructions", "")) + "\n", encoding="utf-8"
        )
        merge_groups.append(entry)

    plan = {
        "generated_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "detected_affixes": {"lead": lead_affixes, "trail": trail_affixes},
        "draft_page_count": len(pages),
        "passthrough_count": len(passthrough),
        "logical_merge_group_count": len(raw_merge_groups),
        "merge_group_count": len(merge_groups),
        "estimated_final_pages": len(passthrough) + len(raw_merge_groups),
        "expected_sources": sorted({c for p in pages for c in p["cites"]}),
        "expected_conflicts": sorted({a for p in pages for a in p["anchors"]}),
        "passthrough": passthrough,
        "merge_groups": merge_groups,
    }
    (workspace / "merge_plan.json").write_text(json.dumps(plan, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(
        f"merge_plan: {len(pages)} draft pages -> {len(passthrough)} passthrough + {len(raw_merge_groups)} logical group(s) "
        f"packed into {len(merge_groups)} worker batch(es) (~{plan['estimated_final_pages']} target pages); "
        f"largest batch {max((g['bytes'] for g in merge_groups), default=0) / 1024:.1f} KB"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
