#!/usr/bin/env python3
"""Stage 0 of the LLM Wiki compile: bring inputs together once, cluster, shard, and write worker task sheets.

Usage:
    python3 workspace_init.py --from <dir-or-viking-uri> --to <dir-or-viking-uri> --workspace <dir>
        [--skill-dir <dir>] [--include "*.md"] [--shard-kb 80] [--pack-kb 20] [--pack-size 12] [--ov ov]

Local directories are mapped in place (nothing is copied). viking:// URIs are pulled once
with the ov CLI into <workspace>/raw_from and <workspace>/baseline_to. Either way the later
stages read only through ledger.json and never touch the source system again.

Outputs in <workspace>:
    ledger.json                every candidate source (id, cite path, title, size, pack, shard, neighbours) and baseline pages
    shards/shard_NN.json       worker shards, each <= --shard-kb of sources with whole topic packs kept together
    shards/sources_NN*.md      pre-bundled 1-based line-numbered source text per shard (standard mode, <= 36 KB each)
    shards/worker_task_NN.md   self-contained task sheet per shard (with cross-shard neighbour & human-conclusion pointers)
    shards/digest_NN.md        bounded digest per shard (survival mode only, >2000 files or >8 MB)

Clustering is domain-agnostic:
1. Top subdirectory when sources are nested.
2. Data-driven recurring title prefix before a delimiter (:, -, |), rejecting dates/IDs and
   automatically stripping statistically dominant corpus affixes. Only prefixes with >= 2 docs
   form a domain group.
3. Greedy TF-IDF centroid clustering for remaining documents, followed by domain-block
   nearest-centroid chaining into shards so related topics stay together.
"""

import argparse
import concurrent.futures
import fnmatch
import json
import math
import re
import subprocess
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

from _common import (
    HUMAN_FIX_PLAN,
    ID_OR_DATE_RE,
    PREFIX_RE,
    SOURCES_HEADING_RE,
    STOP_WORDS,
    TRAILER_RE,
    atomic_write,
    centroid,
    cosine,
    detect_corpus_affixes,
    link_references,
    read_entry,
    strip_affixes,
    text_token_estimate,
    tokenize,
    with_retries,
)

LOOSE_JOIN_SIMILARITY = 0.14   # prefix-less source joins an existing pack at this cosine or better
LOOSE_CLUSTER_SIMILARITY = 0.16  # loose sources cluster together by TF-IDF at this cosine or better
ABSORB_SIMILARITY = 0.22       # a pack of <= 2 sources merges into a neighbour pack at this cosine or better
CROSS_SHARD_HINT_SIM = 0.22    # minimum cosine for cross-shard neighbour hints on a worker task sheet
HUMAN_MATCH_OVERLAP = 0.35     # minimum weighted token overlap to flag a human-protected sentence
BUNDLE_MAX_BYTES = 36 * 1024   # split pre-bundled source files around this size so each fits in one Read call
BASELINE_BUNDLE_MAX_BYTES = 24 * 1024  # one existing page injected into a task sheet
MAX_DELETED_DIFFS = 50         # per-file deleted diffs are fetched concurrently up to this many
DELETED_DIFF_CHARS = 2000      # a deleted diff is context, not a whole file
LS_PAGE_SIZE = 2000            # `ov ls` page size; see list_viking for why it is large
CHUNK_FILE_RE = re.compile(r"^.+_[0-9a-f]{6,12}_\d{2,4}\.md$", re.I)
DOC_CONTAINER_EXTS = {".md", ".pdf", ".docx", ".doc", ".txt", ".html", ".htm", ".pptx", ".xlsx", ".csv", ".json"}


def read_doc_text(entry: dict, workspace: Path) -> str:
    """Read full text of a logical document (joining ordered chunks) or a single physical source."""
    chunks = entry.get("chunks")
    if chunks:
        return "\n".join(read_entry(c, workspace) for c in chunks)
    return read_entry(entry, workspace)


def group_logical_docs(sources: list) -> list:
    """Group OpenViking chunked-document directories into logical documents while preserving chunk-level entries.

    A leaf directory is treated as one logical document when it contains only direct files (no deeper subdirs)
    and either its directory name carries a document extension (e.g. `foo.md/`) or all files inside match
    OpenViking's `<stem>_<hex>_<seq>.md` chunk pattern. Normal files stay 1-chunk logical documents.
    """
    by_parent: dict = defaultdict(list)
    non_leaf_dirs: set = set()
    for entry in sources:
        rel = entry["id"]
        if "/" in rel:
            parts = rel.split("/")
            parent = "/".join(parts[:-1])
            by_parent[parent].append(entry)
            for i in range(1, len(parts) - 1):
                non_leaf_dirs.add("/".join(parts[:i]))

    chunk_parents: set = set()
    for parent, items in by_parent.items():
        if parent in non_leaf_dirs:
            continue
        base = parent.rsplit("/", 1)[-1]
        has_doc_ext = Path(base).suffix.lower() in DOC_CONTAINER_EXTS
        all_chunk_names = all(CHUNK_FILE_RE.match(it["id"].rsplit("/", 1)[-1]) for it in items)
        if has_doc_ext or (len(items) >= 2 and all_chunk_names):
            chunk_parents.add(parent)

    docs: list = []
    emitted_parents: set = set()
    for entry in sources:
        rel = entry["id"]
        parent = rel.rsplit("/", 1)[0] if "/" in rel else ""
        if parent and parent in chunk_parents:
            if parent in emitted_parents:
                continue
            emitted_parents.add(parent)
            chunks = sorted(by_parent[parent], key=lambda c: c["id"])
            for c in chunks:
                c["doc_id"] = parent
            title = next((c["title"] for c in chunks if c.get("title")), parent.rsplit("/", 1)[-1])
            docs.append(
                {
                    "id": parent,
                    "cite": chunks[0]["cite"],
                    "title": title,
                    "bytes": sum(c["bytes"] for c in chunks),
                    "lines": sum(c["lines"] for c in chunks),
                    "chunks": chunks,
                }
            )
        else:
            entry["doc_id"] = rel
            docs.append(
                {
                    "id": rel,
                    "cite": entry["cite"],
                    "title": entry["title"],
                    "bytes": entry["bytes"],
                    "lines": entry["lines"],
                    "chunks": [entry],
                }
            )
    return docs


def title_of(text: str) -> str:
    for line in text.splitlines():
        stripped = line.strip().lstrip("#").strip()
        if stripped:
            return stripped[:200]
    return ""


def infer_domains(sources: list) -> dict:
    """Data-driven domain inference with zero hardcoded corpus words.

    1. Top subdirectory when sources are nested.
    2. Recurring title prefix before a delimiter (:, -, |), rejecting dates and doc IDs.
       Statistically dominant leading/trailing affixes are stripped automatically.
    3. Only normalized prefixes shared by >=2 documents form a domain group.
    """
    raw: dict = {}
    for entry in sources:
        rel = entry["id"]
        if "/" in rel:
            top_dir = rel.split("/", 1)[0].strip(" -_")
            if top_dir and top_dir.lower() not in STOP_WORDS:
                raw[rel] = ("dir", top_dir)
                continue
        match = PREFIX_RE.match(entry["title"].strip())
        if match:
            cand = match.group(1).strip(" -_")
            if cand and not ID_OR_DATE_RE.match(cand):
                raw[rel] = ("prefix", cand)

    prefixed = [val for kind, val in raw.values() if kind == "prefix"]
    lead_strip, trail_strip = detect_corpus_affixes(prefixed)

    normalized: dict = {}
    for rel, (kind, val) in raw.items():
        if kind == "dir":
            normalized[rel] = val
            continue
        norm = strip_affixes(val, lead_strip, trail_strip)
        if norm:
            normalized[rel] = norm

    counts = Counter(v.lower() for v in normalized.values())
    canonical: dict = {}
    for v in normalized.values():
        canonical.setdefault(v.lower(), v)
    return {rel: canonical[v.lower()] for rel, v in normalized.items() if counts[v.lower()] >= 2}


def run_ov_raw(command: list, ov: str) -> tuple:
    """Return (returncode, stdout_text, stderr_text) without raising."""
    result = subprocess.run([ov] + command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
    return (
        result.returncode,
        result.stdout.decode("utf-8", "replace"),
        result.stderr.decode("utf-8", "replace"),
    )


def parse_ov_json(stdout: str) -> dict:
    """Parse JSON from `ov --output json`, skipping any leading `cmd: ...` diagnostic lines."""
    text = stdout.strip()
    if not text:
        return {}
    if text.startswith("{"):
        return json.loads(text)
    for line in text.splitlines():
        s = line.strip()
        if s.startswith("{") and s.endswith("}"):
            return json.loads(s)
    start = text.find("{")
    if start != -1:
        return json.loads(text[start:])
    raise ValueError(f"no JSON object found in ov output: {text[:200]!r}")


def is_not_found_error(payload: dict, stderr: str) -> bool:
    err = payload.get("error") if isinstance(payload, dict) else None
    code = str(err.get("code", "")).upper() if isinstance(err, dict) else ""
    msg = (str(err.get("message", "")) if isinstance(err, dict) else "") + " " + stderr
    return code == "NOT_FOUND" or "not found" in msg.lower() or "no such" in msg.lower()


def is_permission_error(payload: dict, stderr: str) -> bool:
    err = payload.get("error") if isinstance(payload, dict) else None
    code = str(err.get("code", "")).upper() if isinstance(err, dict) else ""
    msg = (str(err.get("message", "")) if isinstance(err, dict) else "") + " " + stderr
    low = msg.lower()
    return any(k in code for k in ("PERMISSION", "FORBIDDEN", "UNAUTHORIZED")) or any(
        k in low for k in ("permission denied", "forbidden", "access denied", "403")
    )


def matches_patterns(rel_path: str, patterns: list) -> bool:
    p = Path(rel_path)
    if any(part.startswith(".") for part in p.parts):
        return False
    return any(p.match(pat) or fnmatch.fnmatch(p.name, pat) or fnmatch.fnmatch(rel_path, pat) for pat in patterns)


def list_viking(ov: str, uri: str, patterns: list, allow_not_found: bool = False) -> list:
    """List every matching non-hidden file URI under a viking:// directory via paginated `ov ls --recursive`."""
    matches = []
    offset = 0
    limit = LS_PAGE_SIZE
    seen_offsets = set()
    while True:
        if offset in seen_offsets:
            break
        seen_offsets.add(offset)
        # `ov ls` re-walks the tree for every page, so a large page size is what keeps
        # enumeration near O(n); the offset loop below is the correctness net.
        rc, stdout, stderr = with_retries(
            lambda: run_ov_raw(["--output", "json", "ls", uri, "--recursive", "--limit", str(limit), "--offset", str(offset)], ov)
        )
        payload = {}
        try:
            payload = parse_ov_json(stdout)
        except ValueError:
            pass
        if rc != 0 or payload.get("ok") is False:
            if allow_not_found and is_not_found_error(payload, stderr):
                return []
            # If uri itself is a single file rather than a directory, fall back to returning [uri].
            if offset == 0 and not uri.endswith("/") and matches_patterns(uri.rsplit("/", 1)[-1], patterns):
                rc_r, _, _ = run_ov_raw(["read", uri], ov)
                if rc_r == 0:
                    return [uri]
            detail = (payload.get("error") or {}).get("message") if isinstance(payload, dict) else ""
            raise SystemExit(f"{ov} ls {uri} failed ({rc}): {(detail or stderr or stdout)[:400]}")
        items = payload.get("result")
        if not isinstance(items, list):
            items = []
        base = uri.rstrip("/") + "/"
        for item in items:
            if isinstance(item, str):
                item_uri = item
                rel = item_uri[len(base):] if item_uri.startswith(base) else item_uri.rsplit("/", 1)[-1]
                if matches_patterns(rel, patterns):
                    matches.append(item_uri)
                continue
            if not isinstance(item, dict) or item.get("isDir"):
                continue
            item_uri = item.get("uri") or ""
            rel = item.get("rel_path") or (item_uri[len(base):] if item_uri.startswith(base) else item_uri.rsplit("/", 1)[-1])
            if item_uri and matches_patterns(rel, patterns):
                matches.append(item_uri)
        has_more = bool(payload.get("has_more"))
        if not has_more or not items:
            break
        offset += len(items)
    return sorted(set(matches))


def list_viking_diff_paths(ov: str, diff_dirs: list, base_commit: str, head_commit: str, patterns: list) -> tuple:
    """Call `ov --output json snapshot diff-paths` with pagination; return (changed_uris, deleted_uris)."""
    if not diff_dirs:
        return [], []
    changed, deleted = [], []
    offset = 0
    limit = 256
    seen = set()
    while True:
        if offset in seen:
            break
        seen.add(offset)
        cmd = [
            "--output", "json", "snapshot", "diff-paths",
            "--paths", *diff_dirs,
            "--from", base_commit, "--to", head_commit,
            "--offset", str(offset), "--limit", str(limit),
        ]
        rc, stdout, stderr = run_ov_raw(cmd, ov)
        payload = {}
        try:
            payload = parse_ov_json(stdout)
        except ValueError:
            pass
        if rc != 0 or payload.get("ok") is False:
            detail = (payload.get("error") or {}).get("message") if isinstance(payload, dict) else ""
            raise SystemExit(f"{ov} snapshot diff-paths failed ({rc}): {(detail or stderr or stdout)[:400]}")
        result = payload.get("result") or payload
        items = result.get("paths") or result.get("changes") or result.get("files") or (result if isinstance(result, list) else [])
        for item in items:
            if isinstance(item, str):
                if matches_patterns(item.rsplit("/", 1)[-1], patterns):
                    changed.append(item)
            elif isinstance(item, dict):
                uri = item.get("uri") or item.get("path") or ""
                status = str(item.get("status") or item.get("change_type") or "").lower()
                if not uri or not matches_patterns(uri.rsplit("/", 1)[-1], patterns):
                    continue
                if status in ("deleted", "delete", "d", "removed"):
                    deleted.append(uri)
                else:
                    changed.append(uri)
        has_more = bool(result.get("has_more") if isinstance(result, dict) else payload.get("has_more"))
        next_offset = result.get("next_offset") if isinstance(result, dict) else payload.get("next_offset")
        if not has_more or not items:
            break
        offset = int(next_offset) if next_offset is not None else (offset + len(items))
    return sorted(set(changed)), sorted(set(deleted))


def fetch_viking_files(ov: str, uri_pairs: list, cache_dir: Path, max_workers: int = 8) -> tuple:
    """Concurrently `ov read` a list of (rel, uri) pairs into cache_dir. Returns (entries, skipped_perm)."""
    entries, skipped = [], []

    def _fetch_one(pair: tuple) -> tuple:
        rel, uri = pair
        cached = cache_dir / rel
        if not cached.is_file():
            rc, stdout, stderr = with_retries(lambda: run_ov_raw(["read", uri], ov))
            if rc != 0:
                payload = {}
                try:
                    payload = parse_ov_json(stdout)
                except ValueError:
                    pass
                if is_permission_error(payload, stderr):
                    reason = (payload.get("error") or {}).get("message") if isinstance(payload, dict) else ""
                    return None, {"source": uri, "reason": f"permission denied: {(reason or stderr or stdout).strip()[:200]}"}
                raise SystemExit(f"{ov} read {uri} failed ({rc}): {(stderr or stdout)[:400]}")
            atomic_write(cached, stdout)
        return {"id": rel, "cite": uri, "cached_path": cached.relative_to(cache_dir.parent).as_posix()}, None

    workers = max(1, min(max_workers, len(uri_pairs))) if uri_pairs else 1
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        for entry, skip in pool.map(_fetch_one, uri_pairs):
            if entry is not None:
                entries.append(entry)
            elif skip is not None:
                skipped.append(skip)
    return entries, skipped


def fetch_deleted_diffs(ov: str, uris: list, base: str, head: str, max_workers: int = 8) -> list:
    """Diff each deleted source concurrently; the diff is what lets a worker rewrite a page safely."""
    targets = sorted(uris)[:MAX_DELETED_DIFFS]
    if not targets:
        return []

    def _fetch_one(uri: str) -> dict:
        rc, stdout, _ = with_retries(lambda: run_ov_raw(["snapshot", "diff", uri, "--from", base, "--to", head], ov))
        return {"uri": uri, "diff": stdout[:DELETED_DIFF_CHARS] if rc == 0 else "(diff unavailable)"}

    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, min(max_workers, len(targets)))) as pool:
        entries = list(pool.map(_fetch_one, targets))
    if len(uris) > len(targets):
        entries.append({"uri": f"({len(uris) - len(targets)} further deleted sources)", "diff": "(diff omitted: deletion set too large)"})
    return entries


def make_unique_rel(uri: str, base_roots: list, used_ids: set) -> str:
    rel = uri.rsplit("/", 1)[-1]
    for idx, root in enumerate(base_roots):
        prefix = root.rstrip("/") + "/"
        if uri.startswith(prefix):
            cand = uri[len(prefix):]
            if cand not in used_ids:
                used_ids.add(cand)
                return cand
            cand = f"src{idx + 1}/{cand}"
            used_ids.add(cand)
            return cand
    if rel in used_ids:
        n = 2
        while f"s{n}_{rel}" in used_ids:
            n += 1
        rel = f"s{n}_{rel}"
    used_ids.add(rel)
    return rel


def stage_in(args) -> tuple:
    """Return (sources, baseline, skipped_stage_in, deleted_diffs); viking inputs are cached concurrently."""
    sources, baseline, skipped_stage_in, deleted_diffs = [], [], [], []
    src_roots = args.src if isinstance(args.src, list) else [args.src]
    changes = None
    if args.changes_json:
        raw_c = Path(args.changes_json).read_text(encoding="utf-8") if Path(args.changes_json).is_file() else args.changes_json
        changes = json.loads(raw_c)

    # 1. Stage-in sources (supports multiple --from dirs/files and optional incremental --changes-json)
    used_src_ids: set = set()
    viking_pairs = []
    if changes and changes.get("base") and changes.get("head"):
        full_dirs = changes.get("full_dirs") or []
        diff_dirs = changes.get("diff_dirs") or []
        all_uris = []
        for fdir in full_dirs:
            if fdir.startswith("viking://"):
                all_uris.extend(list_viking(args.ov, fdir, args.include, allow_not_found=False))
        diff_changed, diff_deleted = list_viking_diff_paths(
            args.ov, [d for d in diff_dirs if d.startswith("viking://")], changes["base"], changes["head"], args.include
        )
        all_uris = sorted(set(all_uris) | set(diff_changed))
        if args.limit:
            all_uris = all_uris[: args.limit]
        for uri in all_uris:
            viking_pairs.append((make_unique_rel(uri, src_roots + full_dirs + diff_dirs, used_src_ids), uri))
        deleted_diffs.extend(
            fetch_deleted_diffs(args.ov, diff_deleted, changes["base"], changes["head"], max_workers=args.workers)
        )
    else:
        for target in src_roots:
            if target.startswith("viking://"):
                uris = list_viking(args.ov, target, args.include, allow_not_found=False)
                for uri in uris:
                    viking_pairs.append((make_unique_rel(uri, src_roots, used_src_ids), uri))
            else:
                root = Path(target).resolve()
                if root.is_file():
                    rel = make_unique_rel(str(root), [str(root.parent)], used_src_ids)
                    sources.append({"id": rel, "local_path": str(root), "cite": str(root) if args.absolute_cites else Path(target).as_posix()})
                    continue
                if not root.is_dir():
                    raise SystemExit(f"source directory not found: {target}")
                shown = Path(target).as_posix().rstrip("/")
                files = sorted(
                    p for p in root.rglob("*")
                    if p.is_file() and matches_patterns(p.relative_to(root).as_posix(), args.include)
                )
                for path in files:
                    rel = path.relative_to(root).as_posix()
                    uid = rel if rel not in used_src_ids else f"src_{len(used_src_ids)}_{rel}"
                    used_src_ids.add(uid)
                    sources.append({"id": uid, "local_path": str(path), "cite": str(path.resolve()) if args.absolute_cites else f"{shown}/{rel}"})

    if viking_pairs:
        if args.limit:
            viking_pairs = viking_pairs[: args.limit]
        v_entries, v_skipped = fetch_viking_files(args.ov, viking_pairs, args.workspace / "raw_from", max_workers=args.workers)
        sources.extend(v_entries)
        skipped_stage_in.extend(v_skipped)
    elif args.limit and len(sources) > args.limit:
        sources = sources[: args.limit]

    # 2. Stage-in baseline (`to`); missing target directory is treated as an empty baseline.
    if args.to.startswith("viking://"):
        base = args.to.rstrip("/") + "/"
        uris = list_viking(args.ov, args.to, ["*.md"], allow_not_found=True)
        b_pairs = [(u[len(base):] if u.startswith(base) else u.rsplit("/", 1)[-1], u) for u in uris]
        b_entries, _ = fetch_viking_files(args.ov, b_pairs, args.workspace / "baseline_to", max_workers=args.workers)
        baseline.extend(b_entries)
    else:
        root = Path(args.to).resolve()
        shown = Path(args.to).as_posix().rstrip("/")
        files = sorted(
            p for p in root.rglob("*")
            if p.is_file() and matches_patterns(p.relative_to(root).as_posix(), ["*.md"])
        ) if root.is_dir() else []
        for path in files:
            rel = path.relative_to(root).as_posix()
            baseline.append({"id": rel, "local_path": str(path), "cite": str(path.resolve()) if args.absolute_cites else f"{shown}/{rel}"})

    for entry in sources + baseline:
        try:
            text = read_entry(entry, args.workspace)
        except (OSError, UnicodeError) as error:
            raise SystemExit(f"cannot read {entry['id']}: {error}")
        entry["title"] = title_of(text)
        entry["bytes"] = len(text.encode("utf-8"))
        entry["lines"] = max(1, len(text.splitlines()))
    return sources, baseline, skipped_stage_in, deleted_diffs


def build_vectors(sources: list, workspace: Path) -> tuple:
    """Return (L2-normalised TF-IDF vectors, idf weights); title tokens count four times, opening twice."""
    counts = {}
    for entry in sources:
        text = read_doc_text(entry, workspace)
        counter = Counter(tokenize(text[:400]))
        counter.update(tokenize(text))
        counter.update({token: count * 3 for token, count in Counter(tokenize(entry["title"])).items()})
        counts[entry["id"]] = counter
    total = max(1, len(sources))
    frequency = Counter(token for counter in counts.values() for token in counter)
    weight = {token: math.log(total / frequency[token]) + 1.0 for token, count in frequency.items() if count < 0.45 * total}
    vectors = {}
    for key, counter in counts.items():
        vector = {token: (1.0 + math.log(count)) * weight[token] for token, count in counter.items() if token in weight}
        norm = math.sqrt(sum(value * value for value in vector.values())) or 1.0
        vectors[key] = {token: value / norm for token, value in vector.items()}
    return vectors, weight


def build_neighbours(sources: list, vectors: dict, top_k: int = 16) -> dict:
    """Populate top-8 neighbours on each source entry and return full top-K map using an inverted index."""
    inverted: dict = defaultdict(list)
    for entry in sources:
        vec = vectors[entry["id"]]
        for token, w in sorted(vec.items(), key=lambda kv: -kv[1])[:20]:
            inverted[token].append((entry["id"], w))
    neigh_map: dict = {}
    for entry in sources:
        src_id = entry["id"]
        vec = vectors[src_id]
        scores: dict = defaultdict(float)
        for token, w in vec.items():
            postings = inverted.get(token)
            if not postings or len(postings) > 250:
                continue
            for other_id, other_w in postings:
                if other_id != src_id:
                    scores[other_id] += w * other_w
        near = [(other, score) for other, score in sorted(scores.items(), key=lambda kv: (-kv[1], kv[0]))[:top_k] if score > 0.05]
        neigh_map[src_id] = near
        entry["neighbours"] = [{"id": other, "cosine": round(score, 3)} for other, score in near[:8]]
    return neigh_map


def split_group(members: list, sizes: dict, vectors: dict, pack_size: int, limit: int) -> list:
    """Greedy seeding: the most central unassigned source starts a pack and takes its nearest neighbours."""
    unassigned = set(members)
    packs = []
    while unassigned:
        seed = max(unassigned, key=lambda item: sum(cosine(vectors[item], vectors[other]) for other in unassigned if other != item))
        pack, used = [seed], sizes[seed]
        unassigned.remove(seed)
        for item in sorted(unassigned, key=lambda other: (-cosine(vectors[seed], vectors[other]), other)):
            if len(pack) >= pack_size or used + sizes[item] > limit:
                break
            pack.append(item)
            used += sizes[item]
            unassigned.remove(item)
        packs.append(pack)
    return packs


def build_packs(sources: list, vectors: dict, neigh_map: dict, pack_size: int, pack_kb: int) -> list:
    """Build topic packs from data-driven domains + greedy TF-IDF clustering, then chain related domain blocks."""
    sizes = {entry["id"]: entry["bytes"] for entry in sources}
    limit = pack_kb * 1024
    dom_map = infer_domains(sources)
    groups: dict = defaultdict(list)
    for entry in sources:
        groups[dom_map.get(entry["id"], "")].append(entry["id"])
    loose = groups.pop("", [])

    packs = []
    for domain in sorted(groups):
        members = groups[domain]
        if len(members) <= pack_size and sum(sizes[item] for item in members) <= limit:
            packs.append({"domain": domain, "members": members})
        else:
            packs.extend({"domain": domain, "members": pack} for pack in split_group(members, sizes, vectors, pack_size, limit))

    def has_room(pack: dict, item: str) -> bool:
        return len(pack["members"]) < pack_size and sum(sizes[m] for m in pack["members"]) + sizes[item] <= limit

    # 1. Attach loose docs to an existing domain pack when clearly related.
    unassigned_loose = []
    for item in sorted(loose, key=lambda other: (-sizes[other], other)):
        best = None
        for index, pack in enumerate(packs):
            if has_room(pack, item):
                score = cosine(vectors[item], centroid(vectors, pack["members"]))
                if score >= LOOSE_JOIN_SIMILARITY and (best is None or score > best[0]):
                    best = (score, index)
        if best:
            packs[best[1]]["members"].append(item)
        else:
            unassigned_loose.append(item)

    # 2. Cluster remaining loose docs via greedy TF-IDF centroid clustering.
    unassigned = set(unassigned_loose)
    while unassigned:
        seed = max(
            unassigned,
            key=lambda x: (sum(s for o, s in neigh_map.get(x, ()) if o in unassigned and s >= LOOSE_CLUSTER_SIMILARITY), -sizes[x], x),
        )
        members, used = [seed], sizes[seed]
        unassigned.remove(seed)
        cent = dict(vectors[seed])
        while len(members) < pack_size:
            cands = {o for m in members for o, _ in neigh_map.get(m, ()) if o in unassigned}
            best_o, best_s = None, -1.0
            for o in cands:
                if used + sizes[o] <= limit:
                    sc = cosine(vectors[o], cent)
                    if sc > best_s:
                        best_s, best_o = sc, o
            if best_o is None or best_s < LOOSE_CLUSTER_SIMILARITY:
                break
            members.append(best_o)
            used += sizes[best_o]
            unassigned.remove(best_o)
            cent = centroid(vectors, members)
        packs.append({"domain": "", "members": members})

    # 3. Absorb tiny packs (<=2 sources) into their closest pack with room.
    centroids = [centroid(vectors, pack["members"]) for pack in packs]
    idx = 0
    while idx < len(packs):
        if len(packs[idx]["members"]) <= 2:
            small = packs[idx]
            best_j, best_sc = None, ABSORB_SIMILARITY
            for j, pack in enumerate(packs):
                if j == idx or len(pack["members"]) + len(small["members"]) > pack_size:
                    continue
                if sum(sizes[m] for m in pack["members"]) + sum(sizes[m] for m in small["members"]) > limit:
                    continue
                sc = cosine(centroids[idx], centroids[j])
                if sc >= best_sc:
                    best_sc, best_j = sc, j
            if best_j is not None:
                packs[best_j]["members"].extend(small["members"])
                centroids[best_j] = centroid(vectors, packs[best_j]["members"])
                packs.pop(idx)
                centroids.pop(idx)
                continue
        idx += 1

    # 4. Keep same-domain packs consecutive, then order domain blocks by nearest-centroid chain
    #    so semantically related domains land in the same shard.
    dom_blocks: dict = defaultdict(list)
    for idx, pack in enumerate(packs):
        key = pack["domain"] if pack["domain"] else f"__anon_{idx}"
        dom_blocks[key].append(pack)
    block_list = list(dom_blocks.values())
    block_cents = [centroid(vectors, [m for p in blk for m in p["members"]]) for blk in block_list]
    ordered: list = []
    remaining = list(range(len(block_list)))
    if remaining:
        cur = max(remaining, key=lambda i: sum(len(p["members"]) for p in block_list[i]))
        remaining.remove(cur)
        ordered.extend(block_list[cur])
        cur_cent = block_cents[cur]
        while remaining:
            nxt = max(remaining, key=lambda i: (cosine(cur_cent, block_cents[i]), sum(len(p["members"]) for p in block_list[i])))
            remaining.remove(nxt)
            ordered.extend(block_list[nxt])
            cur_cent = block_cents[nxt]
    for index, pack in enumerate(ordered, 1):
        pack["id"] = f"pack_{index:03d}"
    return ordered


def name_pack(pack: dict, vectors: dict) -> str:
    counts: Counter = Counter()
    for key in pack["members"]:
        counts.update(vectors[key])
    words = [token for token, _ in counts.most_common(4)]
    return (pack["domain"] + ": " if pack["domain"] else "") + " ".join(words)


def build_shards(packs: list, sizes: dict, shard_kb: int, max_packs: int) -> list:
    """Bin-pack whole packs into shards; a pack larger than one shard is cut into consecutive pieces."""
    limit = shard_kb * 1024
    shards: list = []
    current: list = []
    used = 0
    for pack in packs:
        pieces, piece, piece_bytes = [], [], 0
        for item in pack["members"]:
            if piece and piece_bytes + sizes[item] > limit:
                pieces.append(piece)
                piece, piece_bytes = [], 0
            piece.append(item)
            piece_bytes += sizes[item]
        pieces.append(piece)
        for members in pieces:
            block = {"pack": pack["id"], "domain": pack["domain"], "name": pack["name"], "members": members, "bytes": sum(sizes[m] for m in members)}
            if current and (used + block["bytes"] > limit or len(current) >= max_packs):
                shards.append({"blocks": current})
                current, used = [], 0
            current.append(block)
            used += block["bytes"]
    if current:
        shards.append({"blocks": current})
    if len(shards) > 1 and sum(block["bytes"] for block in shards[-1]["blocks"]) < 8 * 1024:
        tail = shards.pop()["blocks"]
        shards[-1]["blocks"].extend(tail)
    return shards


def build_survival_shards(sources: list, workspace: Path, max_shards: int, digest_kb: int = 56) -> tuple:
    """O(N) survival bucketing for huge corpora (>2000 files or >8 MB): hard-cap shards and pre-build digests."""
    ordered = sorted(sources, key=lambda e: (e["id"].split("/", 1)[0] if "/" in e["id"] else "", e["id"]))
    n_shards = max(1, min(max_shards, len(ordered)))
    per_shard = math.ceil(len(ordered) / n_shards)
    packs, shards = [], []
    shards_dir = workspace / "shards"
    shards_dir.mkdir(parents=True, exist_ok=True)

    for idx in range(0, len(ordered), per_shard):
        chunk = ordered[idx : idx + per_shard]
        number = len(shards) + 1
        shard_id = f"shard_{number:02d}"
        pack_id = f"pack_{number:03d}"
        top_dirs = Counter(e["id"].split("/", 1)[0] if "/" in e["id"] else "(root)" for e in chunk)
        dom = top_dirs.most_common(1)[0][0]
        pack_name = f"survival:{dom} ({len(chunk)} files)"
        packs.append({"id": pack_id, "domain": dom, "name": pack_name, "members": [e["id"] for e in chunk]})

        max_digest_bytes = digest_kb * 1024
        overhead_per_item = 140
        preview_chars = max(0, min(220, (max_digest_bytes // max(1, len(chunk))) - overhead_per_item))
        digest_lines = [
            f"# Survival Digest — {shard_id} ({len(chunk)} sources, {sum(e['bytes'] for e in chunk) / 1024:.0f} KB raw)",
            "",
            "This corpus exceeded standard compile limits and entered **survival mode**. Synthesize 1–2 concise directory/topic overview pages from this digest; spot-check at most 3–5 representative files if needed, and do NOT open every file.",
            "",
        ]
        used_bytes = sum(len(line.encode("utf-8")) + 1 for line in digest_lines)
        for entry in chunk:
            preview = ""
            if preview_chars >= 40:
                try:
                    raw = read_doc_text(entry, workspace)
                    body_lines = [ln.strip() for ln in raw.splitlines()[1:] if ln.strip() and not ln.strip().startswith("#")]
                    snippet = re.sub(r"\s+", " ", " ".join(body_lines))[:preview_chars].strip()
                    if snippet:
                        preview = f" — {snippet}"
                except (OSError, UnicodeError):
                    pass
            line = f"- `{entry['cite']}` | **{entry['title']}**{preview}"
            line_bytes = len(line.encode("utf-8")) + 1
            if used_bytes + line_bytes > max_digest_bytes:
                line = f"- `{entry['cite']}` | **{entry['title']}**"
                line_bytes = len(line.encode("utf-8")) + 1
            if used_bytes + line_bytes > max_digest_bytes + 4096:
                digest_lines.append(f"- *(...remaining files omitted from digest due to size cap; total {len(chunk)} files)*")
                break
            digest_lines.append(line)
            used_bytes += line_bytes

        digest_path = shards_dir / f"digest_{number:02d}.md"
        digest_path.write_text("\n".join(digest_lines) + "\n", encoding="utf-8")
        block = {
            "pack": pack_id,
            "domain": dom,
            "name": pack_name,
            "members": chunk,
            "bytes": sum(e["bytes"] for e in chunk),
        }
        shards.append({"blocks": [block], "digest_path": digest_path.as_posix()})
    return packs, shards


def baseline_cite_index(baseline: list, workspace: Path) -> dict:
    """Cite path -> {title, pages}: what the existing Wiki already cites.

    A rewritten page keeps citing sources this run does not cover, and the gate has to
    accept those; the same index says which existing pages a change affects.
    """
    index: dict = {}

    def add(cite: str, label: str, page_id: str) -> None:
        entry = index.setdefault(cite, {"title": "", "pages": []})
        if not entry["title"]:
            entry["title"] = label
        if page_id not in entry["pages"]:
            entry["pages"].append(page_id)

    for page in baseline:
        try:
            text = read_entry(page, workspace)
        except (OSError, UnicodeError):
            continue
        heading = SOURCES_HEADING_RE.search(text)
        if heading:
            for cite, label in link_references(text[heading.start():]).items():
                add(cite, label or page.get("title", ""), page["id"])
            continue
        # Without a Sources section, an inline citation is recognisable by its line locator.
        for match in re.finditer(r"\]\((?:<([^>#\n]+#L\d[^>\n]*)>|([^\s)#]+#L\d[^\s)]*))\)", text):
            cite = (match.group(1) or match.group(2) or "").split("#", 1)[0].strip()
            if cite:
                add(cite, page.get("title", ""), page["id"])
    return index


def affected_pages_for_shard(docs: list, baseline_index: dict, deleted: list) -> list:
    """Existing pages that any source of this shard — changed or deleted — contributes to."""
    pages: dict = {}
    for doc in docs:
        for entry in doc.get("chunks") or [doc]:
            for rel in baseline_index.get(entry["cite"], {}).get("pages", []):
                pages.setdefault(rel, set()).add(entry["cite"])
    for item in deleted:
        for rel in baseline_index.get(item["uri"], {}).get("pages", []):
            pages.setdefault(rel, set())
    return sorted(pages)


def build_baseline_bundles(affected: list, baseline_by_rel: dict, workspace: Path, shards_dir: Path, num_str: str) -> str:
    """Write the full text of the existing pages a shard must rewrite, so nothing is invented."""
    parts = []
    used = 0
    for rel in affected:
        entry = baseline_by_rel.get(rel)
        if not entry:
            continue
        try:
            text = read_entry(entry, workspace)
        except (OSError, UnicodeError):
            continue
        block = f"## Existing page: `{rel}`\n\n{text.rstrip()}\n"
        size = len(block.encode("utf-8"))
        if used and used + size > BASELINE_BUNDLE_MAX_BYTES:
            parts.append(f"## Further existing pages omitted\n\nThis shard also rewrites: {', '.join(f'`{r}`' for r in affected[affected.index(rel):])}\n")
            break
        parts.append(block)
        used += size
    if not parts:
        return ""
    path = shards_dir / f"baseline_{num_str}.md"
    header = (
        "# Existing Wiki pages affected by this shard\n\n"
        "These pages already exist in the target Wiki. Rewrite them at the same path. "
        "Keep every paragraph and citation that comes from a source this shard does not list as changed or deleted.\n\n"
    )
    path.write_text(header + "\n---\n\n".join(parts) + "\n", encoding="utf-8")
    return path.as_posix()


def human_protected_sentences(baseline: list, workspace: Path) -> list:
    """Sentences protected by a human resolution in the existing Wiki: [(page_id, match_text)]."""
    protected = []
    for page in baseline:
        try:
            text = read_entry(page, workspace)
        except (OSError, UnicodeError):
            continue
        blocks = list(TRAILER_RE.finditer(text))
        if not blocks:
            continue
        try:
            records = json.loads("[" + blocks[0].group(1).strip() + "]")
        except json.JSONDecodeError:
            continue
        for record in records:
            if isinstance(record, dict) and record.get("fix_plan") == HUMAN_FIX_PLAN and isinstance(record.get("match_text"), str):
                protected.append((page["id"], record["match_text"]))
    return protected


def human_hints_for_shard(shard: dict, protected: list, vectors: dict, idf: dict) -> list:
    """Find human-protected baseline sentences overlapping any source in this shard (polarity-agnostic)."""
    if not protected:
        return []
    shard_members = [m for block in shard["blocks"] for m in block["members"]]
    hits = []
    for page_id, sentence in protected:
        plain = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", sentence)
        toks = set(tokenize(plain))
        if len(toks) < 2:
            continue
        weights = {t: idf.get(t, 1.0) for t in toks if t in idf}
        total = sum(weights.values())
        if total <= 0:
            continue
        best_src, best_score = None, 0.0
        for member in shard_members:
            vec = vectors.get(member["id"], {})
            overlap = sum(w for t, w in weights.items() if t in vec) / total
            if overlap > best_score:
                best_score, best_src = overlap, member
        if best_src and best_score >= HUMAN_MATCH_OVERLAP:
            hits.append((best_score, page_id, sentence, best_src))
    hits.sort(key=lambda item: -item[0])
    return hits[:10]


def build_source_bundles(shard: dict, mine: list, number_of: dict, workspace: Path, shards_dir: Path) -> list:
    """Write pre-bundled, 1-based line-numbered source files for a standard shard so workers read in 1-2 calls."""
    num_str = shard["id"].split("_")[1]
    bundles: list = []
    current: list = []
    current_bytes = 0
    for doc in mine:
        doc_chunks = doc.get("chunks") or [doc]
        if len(doc_chunks) == 1:
            entry = doc_chunks[0]
            try:
                raw = read_entry(entry, workspace)
            except (OSError, UnicodeDecodeError):
                raw = "[UNREADABLE SOURCE — open original file or record in skipped]"
            numbered = "\n".join(f"L{idx}: {line}" for idx, line in enumerate(raw.splitlines(), 1))
            block = (
                f"## Source #{number_of[doc['id']]} | id: `{doc['id']}` | cite: `{entry['cite']}`\n"
                f"Title: {doc['title']}\n\n"
                f"{numbered}\n"
            )
        else:
            parts = [
                f"## Source #{number_of[doc['id']]} | id: `{doc['id']}` ({len(doc_chunks)} chunks)\n"
                f"Title: {doc['title']}\n"
            ]
            for c_idx, entry in enumerate(doc_chunks, 1):
                try:
                    raw = read_entry(entry, workspace)
                except (OSError, UnicodeDecodeError):
                    raw = "[UNREADABLE SOURCE — open original file or record in skipped]"
                numbered = "\n".join(f"L{idx}: {line}" for idx, line in enumerate(raw.splitlines(), 1))
                parts.append(f"### Chunk {c_idx}/{len(doc_chunks)} | cite: `{entry['cite']}`\n\n{numbered}\n")
            block = "\n".join(parts)
        block_bytes = len(block.encode("utf-8"))
        if current and current_bytes + block_bytes > BUNDLE_MAX_BYTES:
            bundles.append(current)
            current = []
            current_bytes = 0
        current.append(block)
        current_bytes += block_bytes
    if current:
        bundles.append(current)

    paths = []
    total = len(bundles)
    for idx, bundle in enumerate(bundles, 1):
        filename = f"sources_{num_str}.md" if total == 1 else f"sources_{num_str}_p{idx}.md"
        header = (
            f"# Pre-bundled sources — {shard['id']}"
            + (f" (part {idx}/{total})" if total > 1 else "")
            + "\n\n"
            + "Every source line below is prefixed with its exact 1-based line number (`L<n>: `). "
            + "Copy each section's `cite` and line numbers directly; do not include the `L<n>: ` prefix in verbatim quotes.\n\n"
        )
        out = shards_dir / filename
        out.write_text(header + "\n---\n\n".join(bundle) + "\n", encoding="utf-8")
        paths.append(out.as_posix())
    return paths


def render_task_sheet(
    shard: dict,
    sources: list,
    by_id: dict,
    number_of: dict,
    skill_dir: str,
    workspace: Path,
    human_hits: list,
    bundle_paths: list,
    instructions: str = "",
    affected: list = None,
    baseline_bundle: str = "",
    deleted: list = None,
) -> str:
    """Stage 1 task sheet for standard mode: sources, packs, neighbours, human conclusions, affected pages."""
    mine = [entry for entry in sources if entry["shard"] == shard["id"]]
    lines = [
        f"# Worker task sheet — {shard['id']}",
        "",
        "Stage 1 of the LLM Wiki compile. Several workers run in parallel; each owns the sources of one shard and writes only into its own output directory.",
        "",
        "## Read first",
        "",
        f"1. `{skill_dir}/references/01_output_spec.md` — what pages to write and in what format.",
        f"2. `{skill_dir}/references/02_conflict_spec.md` — how to identify, judge, and record conflicts.",
        "",
    ]
    if instructions.strip():
        lines += [
            "## Task instructions (from this compile run — apply strictly)",
            "",
            instructions.strip(),
            "",
        ]
    if affected and baseline_bundle:
        lines += [
            "## Existing Wiki pages affected by this shard — update them in place",
            "",
            "These pages already exist in the target Wiki and may cite sources you are not asked to change. "
            "Rewrite each at its existing path; keep every paragraph and citation that comes from a source this shard does not list as changed or deleted. "
            "Do not create a second page for the same subject.",
            "",
            f"- Existing page text: `{baseline_bundle}`",
            "",
        ]
        for rel in affected:
            lines.append(f"- `{rel}`")
        lines.append("")
    if deleted:
        lines += [
            "## Deleted sources",
            "",
            "These sources no longer exist in `from`. Remove only the statements they supported: keep what the remaining sources state. "
            "When every source of an existing page is deleted, do not rewrite that page — list its path in `deleted_pages` in `result.json`.",
            "",
        ]
        for item in deleted[:12]:
            lines.append(f"- `{item['uri']}`")
            lines.append("")
            lines.append("```diff")
            lines.append(str(item.get("diff") or "")[:1200])
            lines.append("```")
            lines.append("")
    lines += [
        "## Pre-bundled sources — read completely (replaces opening files one by one)",
        "",
        "All sources of this shard are concatenated below with exact 1-based `L<n>: ` line prefixes. Read every bundle file completely instead of opening individual source files one by one (omit the `L<n>: ` prefix when copying verbatim `quote` text):",
        "",
    ]
    for path in bundle_paths:
        lines.append(f"- `{path}`")
    lines += [
        "",
        f"## Your sources ({len(mine)} files, {shard['bytes'] / 1024:.0f} KB) — reference index",
        "",
        "| # | Source id | Cite path (copy exactly) | Title | Size |",
        "| --- | --- | --- | --- | --- |",
    ]
    for entry in mine:
        n_chunks = len(entry.get("chunks") or [entry])
        cite_col = f"`{entry['cite']}`" if n_chunks == 1 else f"`{entry['cite']}` (+{n_chunks - 1} chunks in bundle)"
        lines.append(f"| {number_of[entry['id']]} | `{entry['id']}` | {cite_col} | {entry['title'].replace('|', '/')} | {entry['bytes'] / 1024:.1f} KB |")
    lines += ["", "## Topic packs (a suggested grouping, not a page plan)", ""]
    for block in shard["blocks"]:
        numbers = ", ".join(str(number_of[member["id"]]) for member in block["members"])
        lines.append(f"- **{block['name']}** ({len(block['members'])} sources): #{numbers}")
    if shard["single_pass"]:
        lines += ["", "This shard is small enough for a single pass: no delegation is needed."]
    if shard.get("budget_bytes"):
        lines += ["", f"Size budget: your pages' prose together (excluding citation URL targets, Sources sections, and conflict records) should stay under about {shard['budget_bytes'] / 1024:.0f} KB. The Wiki is a reference, not a transcript; never drop conflicts or abbreviate link labels to save bytes."]

    # Lightweight zero-regex cross-shard neighbour hints
    cross_links = []
    for entry in mine:
        added = 0
        for nb in entry.get("neighbours", []):
            other = by_id.get(nb["id"])
            if not other or other["shard"] == shard["id"] or nb["cosine"] < CROSS_SHARD_HINT_SIM:
                continue
            cross_links.append((nb["cosine"], entry, other))
            added += 1
            if added >= 2:
                break
    cross_links.sort(key=lambda item: (-item[0], item[1]["id"], item[2]["id"]))
    cross_links = cross_links[:20]
    if cross_links:
        lines += [
            "",
            "## Cross-shard related sources (check if a claim here may contradict another shard)",
            "",
            "These sources in other shards share strong topic overlap with yours. If your source states a concrete rule, limit, date, default, or owner that might clash with a related source below, open that file to verify; if they genuinely conflict, record it in `result.json` and anchor it on your page. Otherwise Stage 2 consolidation will also cross-check overlapping drafts.",
            "",
        ]
        for sim, src_entry, other_entry in cross_links:
            lines.append(
                f"- #{number_of[src_entry['id']]} ({src_entry['title']}) ↔ `{other_entry['cite']}` "
                f"({other_entry['shard']}, sim={sim:.2f}) — {other_entry['title']}"
            )

    if human_hits:
        lines += [
            "",
            "## Human-protected baseline conclusions overlapping this shard",
            "",
            "The sentences below were manually settled by a human in the existing Wiki. Keep them verbatim. If any source in your shard contradicts one (affirmative or negative), record a `human_conclusion` conflict anchored to that sentence.",
            "",
        ]
        for _, page_id, sentence, src_entry in human_hits:
            lines.append(f"- `{page_id}` (near #{number_of[src_entry['id']]} {src_entry['title']}): {sentence}")

    lines += [
        "",
        "## Output — write only these",
        "",
        f"- Pages: `{workspace.as_posix()}/extractions/{shard['id']}/pages/<type>/<title>.md`",
        f"- `{workspace.as_posix()}/extractions/{shard['id']}/result.json` — `coverage`, `skipped`, and any `conflicts` you found (within-source, across your shard, against cross-shard related sources, or against human-protected conclusions)",
        "",
        "## Self-check (run once after writing)",
        "",
        "After writing all pages and `result.json`, run this single read-only validator:",
        "",
        "```bash",
        f"python3 {skill_dir}/scripts/render_staging.py --workspace {workspace.as_posix()} --shard {shard['id']} --check-only",
        "```",
        "",
        "It checks JSON validity, coverage, frontmatter, conflict anchors, verbatim quotes, and size budget in one shot. If it reports problems, fix them in one batch and re-run once. Do **not** run ad-hoc `grep` or Python commands to verify line numbers, JSON, or file sizes one by one.",
        "",
    ]
    return "\n".join(lines)


def render_survival_task_sheet(shard: dict, skill_dir: str, workspace: Path, instructions: str = "") -> str:
    """Survival-mode task sheet: synthesize overview pages from the pre-built digest without opening every file."""
    count = sum(len(block["members"]) for block in shard["blocks"])
    lines = [
        f"# Worker task sheet (SURVIVAL MODE) — {shard['id']}",
        "",
        f"This corpus exceeded standard compile limits (>2000 files or >8 MB) and entered **survival mode** to guarantee completion without overflowing context. This shard covers {count} sources ({shard['bytes'] / 1024:.0f} KB raw). Stage 2 consolidation is skipped.",
        "",
        "## Read first",
        "",
        f"1. `{skill_dir}/references/01_output_spec.md` — page format (frontmatter, single H1, inline citations, no hand-written Sources).",
        f"2. `{shard['digest_path']}` — pre-built digest of this shard's sources (exact cite paths, titles, and previews).",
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
        "## Rules in survival mode",
        "",
        "- **Do NOT open all source files.** Read the digest above and synthesize **1–2 concise directory/topic overview pages** covering the main subjects in this shard.",
        "- Spot-check at most 3–5 representative source files if you need concrete rules or limits.",
        "- Cite only real cite paths copied verbatim from the digest (e.g. `([Title](<cite path#L1>))`).",
        "- Only record a conflict if you directly verify both sides in the raw files.",
        "",
        "## Output — write only these",
        "",
        f"- Pages: `{workspace.as_posix()}/extractions/{shard['id']}/pages/<type>/<title>.md`",
        f"- `{workspace.as_posix()}/extractions/{shard['id']}/result.json`: `{{\"shard\": \"{shard['id']}\", \"coverage\": {{ \"<source id you cited>\": {{\"page\": \"<type>/<file>.md\"}} }}, \"skipped\": [], \"conflicts\": []}}`",
        "",
        "## Self-check (run once after writing)",
        "",
        "```bash",
        f"python3 {skill_dir}/scripts/render_staging.py --workspace {workspace.as_posix()} --shard {shard['id']} --check-only",
        "```",
        "",
        "Run this once after writing; fix any reported problems in one batch and re-run once.",
        "",
    ]
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--from", dest="src", action="append", required=True, help="source directory/file or viking:// URI (repeatable)")
    parser.add_argument("--to", dest="to", required=True, help="target directory or viking:// URI (existing Wiki baseline)")
    parser.add_argument("--workspace", type=Path, required=True)
    parser.add_argument("--skill-dir", default="", help="skill directory for spec paths in task sheets (defaults to parent of scripts/)")
    parser.add_argument("--instructions", default="", help="task instructions from this compile run to inject into worker sheets")
    parser.add_argument("--instructions-file", type=Path, default=None, help="UTF-8 file containing task instructions")
    parser.add_argument("--changes-json", default="", help="incremental compile changes JSON string or file path")
    parser.add_argument("--include", action="append", default=None, help="glob for candidate sources (default *.md; repeatable)")
    parser.add_argument("--shard-kb", type=int, default=120, help="source bytes one worker reads, at most (standard mode)")
    parser.add_argument("--pack-kb", type=int, default=20)
    parser.add_argument("--pack-size", type=int, default=12)
    parser.add_argument("--max-packs-per-shard", type=int, default=9)
    parser.add_argument("--budget", type=float, default=0.20, help="Wiki bytes allowed per byte of source text, per shard")
    parser.add_argument("--survival-files", type=int, default=2500, help="switch to survival mode above this many logical documents")
    parser.add_argument("--survival-mb", type=float, default=8.0, help="switch to survival mode above this many MB of sources")
    parser.add_argument("--max-survival-shards", type=int, default=20, help="hard shard cap in survival mode")
    parser.add_argument("--workers", type=int, default=8, help="concurrent ov read workers when staging viking:// URIs")
    parser.add_argument("--ov", default="ov")
    parser.add_argument("--absolute-cites", action="store_true", help="cite local sources by absolute path instead of <from>/<relative path>")
    parser.add_argument("--limit", type=int, default=0, help="debug: only the first N sources")
    args = parser.parse_args()
    args.include = args.include or ["*.md"]
    skill_dir = args.skill_dir or str(Path(__file__).resolve().parent.parent)
    instructions = args.instructions
    if args.instructions_file and args.instructions_file.is_file():
        instructions = args.instructions_file.read_text(encoding="utf-8")

    args.workspace.mkdir(parents=True, exist_ok=True)
    sources, baseline, skipped_stage_in, deleted_diffs = stage_in(args)
    # Only an incremental run needs the existing Wiki's citations: there a rewritten page may
    # still cite sources that this run's candidates do not cover.
    baseline_index = baseline_cite_index(baseline, args.workspace) if args.changes_json else {}
    if not sources and not deleted_diffs:
        if args.changes_json:
            ledger = {
                "generated_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
                "mode": "empty_diff",
                "from": args.src,
                "to": args.to,
                "instructions": instructions,
                "include": args.include,
                "source_count": 0,
                "source_bytes": 0,
                "single_pass": True,
                "sources": [],
                "baseline": baseline,
                "baseline_cites": baseline_index,
                "skipped_stage_in": skipped_stage_in,
                "deleted_diffs": [],
                "packs": [],
            }
            (args.workspace / "ledger.json").write_text(json.dumps(ledger, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            print("ledger: 0 changed sources (empty incremental diff); nothing to write")
            return 0
        raise SystemExit(f"no candidate sources under {args.src}")
    docs = group_logical_docs(sources)
    doc_sizes = {doc["id"]: doc["bytes"] for doc in docs}
    total_bytes = sum(doc_sizes.values())
    mode = "survival" if (len(docs) > args.survival_files or total_bytes > int(args.survival_mb * 1024 * 1024)) else "standard"
    doc_by_id = {doc["id"]: doc for doc in docs}

    vectors: dict = {}
    idf: dict = {}
    if mode == "survival":
        for doc in docs:
            doc["neighbours"] = []
        packs, shards = build_survival_shards(docs, args.workspace, args.max_survival_shards)
        single_pass = False
    else:
        vectors, idf = build_vectors(docs, args.workspace)
        neigh_map = build_neighbours(docs, vectors)
        packs = build_packs(docs, vectors, neigh_map, args.pack_size, args.pack_kb)
        for pack in packs:
            pack["name"] = name_pack(pack, vectors)
        shards = build_shards(packs, doc_sizes, args.shard_kb, args.max_packs_per_shard)
        single_pass = len(docs) <= 12 and total_bytes < 30 * 1024

    for number, shard in enumerate(shards, 1):
        shard["id"] = f"shard_{number:02d}"
        shard["mode"] = mode
        shard["single_pass"] = single_pass
        shard["bytes"] = sum(block["bytes"] for block in shard["blocks"])
        shard["budget_bytes"] = int(shard["bytes"] * args.budget)
        for block in shard["blocks"]:
            if block["members"] and isinstance(block["members"][0], str):
                block["members"] = [doc_by_id[item] for item in block["members"]]
            for member in block["members"]:
                member["pack"], member["shard"] = block["pack"], shard["id"]
                mapped_nbs = [
                    {"id": doc_by_id[nb["id"]]["chunks"][0]["id"], "cosine": nb["cosine"]}
                    for nb in member.get("neighbours", [])
                    if nb["id"] in doc_by_id
                ]
                for chunk in member.get("chunks") or [member]:
                    chunk["pack"], chunk["shard"] = block["pack"], shard["id"]
                    chunk["neighbours"] = mapped_nbs

    ledger = {
        "generated_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "mode": mode,
        "from": args.src if len(args.src) > 1 else args.src[0],
        "from_list": args.src,
        "to": args.to,
        "instructions": instructions,
        "include": args.include,
        "limits": {
            "shard_kb": args.shard_kb, "pack_kb": args.pack_kb, "pack_size": args.pack_size, "budget": args.budget,
            "survival_files": args.survival_files, "survival_mb": args.survival_mb, "max_survival_shards": args.max_survival_shards,
        },
        "source_count": len(sources),
        "doc_count": len(docs),
        "source_bytes": total_bytes,
        "single_pass": single_pass,
        "sources": sources,
        "logical_docs": [
            {
                "id": doc["id"], "cite": doc["cite"], "title": doc["title"], "bytes": doc["bytes"],
                "shard": doc.get("shard", ""), "pack": doc.get("pack", ""),
                "chunks": [c["id"] for c in doc.get("chunks") or [doc]],
            }
            for doc in docs
        ],
        "baseline": baseline,
        "baseline_cites": baseline_index,
        "skipped_stage_in": skipped_stage_in,
        "deleted_diffs": deleted_diffs,
        "packs": [
            {
                "id": pack["id"], "domain": pack["domain"], "name": pack["name"],
                "members": [doc_by_id[item]["id"] if isinstance(item, str) else item["id"] for item in pack["members"]],
            }
            for pack in packs
        ],
    }

    shards_dir = args.workspace / "shards"
    shards_dir.mkdir(exist_ok=True)
    number_of = {doc["id"]: number for number, doc in enumerate(docs, 1)}
    protected = human_protected_sentences(baseline, args.workspace) if mode != "survival" else []

    for shard in shards:
        num_str = shard["id"].split("_")[1]
        shard_json = {
            **shard,
            "blocks": [
                {
                    **blk,
                    "members": [
                        {k: v for k, v in m.items() if k != "chunks"}
                        for m in blk["members"]
                    ],
                }
                for blk in shard["blocks"]
            ],
        }
        if mode == "survival":
            (shards_dir / f"{shard['id']}.json").write_text(json.dumps(shard_json, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            sheet = render_survival_task_sheet(shard, skill_dir, args.workspace, instructions=instructions)
        else:
            mine = [doc for doc in docs if doc["shard"] == shard["id"]]
            bundle_paths = build_source_bundles(shard, mine, number_of, args.workspace, shards_dir)
            shard["bundle_paths"] = bundle_paths
            shard_json["bundle_paths"] = bundle_paths
            affected = affected_pages_for_shard(mine, baseline_index, deleted_diffs) if baseline_index else []
            baseline_bundle = build_baseline_bundles(affected, {entry["id"]: entry for entry in baseline}, args.workspace, shards_dir, num_str) if affected else ""
            if affected:
                shard["affected_pages"] = affected
                shard_json["affected_pages"] = affected
            (shards_dir / f"{shard['id']}.json").write_text(json.dumps(shard_json, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            human_hits = human_hints_for_shard(shard, protected, vectors, idf)
            sheet = render_task_sheet(
                shard, docs, doc_by_id, number_of, skill_dir, args.workspace, human_hits, bundle_paths,
                instructions=instructions, affected=affected, baseline_bundle=baseline_bundle, deleted=deleted_diffs,
            )
        (shards_dir / f"worker_task_{num_str}.md").write_text(sheet + "\n", encoding="utf-8")

    (args.workspace / "ledger.json").write_text(json.dumps(ledger, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    tag = " [SURVIVAL MODE]" if mode == "survival" else (" [single pass]" if single_pass else "")
    skip_note = f", {len(skipped_stage_in)} permission-skipped" if skipped_stage_in else ""
    doc_note = f" ({len(docs)} logical docs)" if len(docs) != len(sources) else ""
    print(
        f"ledger: {len(sources)} sources{doc_note} ({total_bytes / 1024:.0f} KB){skip_note}, {len(baseline)} baseline pages, "
        f"{len(packs)} packs, {len(shards)} shard(s){tag}; "
        f"largest shard {max((s['bytes'] for s in shards), default=0) / 1024:.0f} KB; wrote {len(shards)} worker task sheet(s)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
