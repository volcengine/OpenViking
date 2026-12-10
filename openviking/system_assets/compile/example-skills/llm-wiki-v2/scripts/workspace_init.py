#!/usr/bin/env python3
"""Stage 0 of the LLM Wiki compile: bring inputs together once, plan nodes, and write worker task sheets.

Usage:
    python3 workspace_init.py --from <dir-or-viking-uri> --to <dir-or-viking-uri> --workspace <dir>
        [--skill-dir <dir>] [--include "*.md"] [--token-budget 60000] [--budget 0.20] [--ov ov]
        [--bucket-plan <bucket_plan.json>] [--plan-only] [--max-nodes 24] [--changes-json <changes>]

Local directories are mapped in place (nothing is copied). viking:// URIs are pulled once
with the ov CLI into <workspace>/raw_from and <workspace>/baseline_to. Either way the later
stages read only through ledger.json and never touch the source system again.

Planning has two steps. `--plan-only` writes plan/plan_input.json, the listing files and
plan/plan_task.md, then stops: one plan worker reads the listings and writes a bucket plan
(grouping documents by path and title). A second call with `--bucket-plan` applies it.
Without a bucket plan the documents are grouped by directory, which needs no model.

Outputs in <workspace>:
    ledger.json                every candidate source (id, cite path, title, size, tokens, shard) and baseline pages
    shards/shard_NN.json       worker nodes, each at most --token-budget tokens of sources
    shards/sources_NN*.md      pre-bundled 1-based line-numbered source text per node (<= 36 KB each)
    shards/worker_task_NN.md   self-contained task sheet per node (affected pages, deleted sources, human conclusions)
    shards/digest_NN.md        bounded digest per node (summary mode only, see --max-nodes)
"""

import argparse
import concurrent.futures
import fnmatch
import json
import math
import os
import re
import subprocess
import sys
import zlib
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

import planning
from _common import (
    HUMAN_FIX_PLAN,
    SOURCES_HEADING_RE,
    TRAILER_RE,
    atomic_write,
    link_references,
    normalise_title,
    parse_frontmatter,
    read_entry,
    text_token_estimate,
    tokenize,
    with_retries,
)

BUNDLE_MAX_BYTES = 36 * 1024   # split pre-bundled source files around this size so each fits in one Read call
BASELINE_BUNDLE_MAX_BYTES = 24 * 1024  # one existing page injected into a task sheet
MAX_DELETED_DIFFS = 50         # per-file deleted diffs are fetched concurrently up to this many
DELETED_DIFF_CHARS = 2000      # a deleted diff is context, not a whole file
LS_PAGE_SIZE = 2000            # `ov ls` page size: the server re-walks a directory for every page
LS_WORKERS = 8                 # directories of one level listed at the same time
HUMAN_MATCH_OVERLAP = 0.35     # share of a human-protected sentence's tokens a source must contain to be flagged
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
                    "tokens": sum(c.get("tokens", 0) for c in chunks),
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
                    "tokens": entry.get("tokens", 0),
                    "chunks": [entry],
                }
            )
    return docs


def doc_by_chunk_chunks(docs: list, doc_id: str) -> list:
    """The physical sources of one logical document."""
    return next((doc["chunks"] for doc in docs if doc["id"] == doc_id), [])


def title_of(text: str) -> str:
    for line in text.splitlines():
        stripped = line.strip().lstrip("#").strip()
        if stripped:
            return stripped[:200]
    return ""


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


def list_directory(ov: str, uri: str) -> tuple:
    """One directory's own entries through paginated `ov ls`: (files, subdirectories, ok)."""
    files, directories, offset, seen_offsets = [], [], 0, set()
    while True:
        if offset in seen_offsets:
            break
        seen_offsets.add(offset)
        rc, stdout, stderr = with_retries(
            lambda: run_ov_raw(["--output", "json", "ls", uri, "--limit", str(LS_PAGE_SIZE), "--offset", str(offset)], ov)
        )
        payload = {}
        try:
            payload = parse_ov_json(stdout)
        except ValueError:
            pass
        if rc != 0 or payload.get("ok") is False:
            detail = (payload.get("error") or {}).get("message") if isinstance(payload, dict) else ""
            return files, directories, f"{ov} ls {uri} failed ({rc}): {(detail or stderr or stdout)[:400]}"
        items = payload.get("result")
        if not isinstance(items, list):
            items = []
        for item in items:
            if isinstance(item, str):
                files.append(item)
                continue
            if not isinstance(item, dict):
                continue
            item_uri = item.get("uri") or ""
            if not item_uri:
                continue
            (directories if item.get("isDir") else files).append(item_uri)
        if not payload.get("has_more") or not items:
            break
        offset += len(items)
    return files, directories, ""


def list_viking(ov: str, uri: str, patterns: list, allow_not_found: bool = False) -> list:
    """Every matching non-hidden file URI under a viking:// directory, one directory at a time.

    `ov ls --recursive` stops three levels down on the server and no CLI option lifts that,
    so each directory is listed on its own and its subdirectories are visited in turn.
    Directories of one level are listed concurrently.
    """
    root = uri.rstrip("/")
    matches, listed, pending = [], set(), [root]
    while pending:
        level, pending = pending, []
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(LS_WORKERS, len(level))) as pool:
            results = list(pool.map(lambda current: list_directory(ov, current), level))
        for current, (files, directories, error) in zip(level, results):
            if error:
                missing = "not found" in error.lower() or "not_found" in error.lower()
                if missing and current == root:
                    if allow_not_found:
                        return []
                    # uri itself may be a single file rather than a directory.
                    if not uri.endswith("/") and matches_patterns(uri.rsplit("/", 1)[-1], patterns):
                        rc, _, _ = run_ov_raw(["read", uri], ov)
                        if rc == 0:
                            return [uri]
                raise SystemExit(error)
            base = current + "/"
            for item_uri in files:
                rel = item_uri[len(base):] if item_uri.startswith(base) else item_uri.rsplit("/", 1)[-1]
                if matches_patterns(rel, patterns):
                    matches.append(item_uri)
            for item_uri in directories:
                if item_uri not in listed and not item_uri.rsplit("/", 1)[-1].startswith("."):
                    listed.add(item_uri)
                    pending.append(item_uri.rstrip("/"))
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
        entry["tokens"] = text_token_estimate(text)
    return sources, baseline, skipped_stage_in, deleted_diffs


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


ADDED_RECALL_SHARE = 0.6     # share of a new source's title tokens an existing page must contain
ADDED_RECALL_LIMIT = 2      # existing pages a new source is linked to, at most


def baseline_titles(baseline: list, workspace: Path) -> dict:
    """`<type>|<normalised title>` -> existing page path.

    A page's path follows from its type and title. A page written by another Skill may spell
    that path differently, so a page is found again by what it says it is instead of by its path.
    """
    titles = {}
    for page in baseline:
        try:
            front, _, _ = parse_frontmatter(read_entry(page, workspace))
        except (OSError, UnicodeError):
            continue
        page_type = str((front or {}).get("type", "")).strip()
        title = (front or {}).get("title")
        if page_type and isinstance(title, str) and title.strip():
            titles.setdefault(f"{page_type}|{normalise_title(title)}", page["id"])
    return titles


def assign_affected_pages(shards: list, docs: list, baseline_index: dict, deleted: list) -> None:
    """Give every existing page a change touches to exactly one shard.

    A page that cites a changed source belongs to the shard of that source; sources that
    cite one page are bound into one shard, so the page is never split between workers.
    A page touched only by a deletion still has to lose what the deleted source said, so
    it is given to one shard chosen by its path. Each shard is told only the deletions
    that touch its own pages.
    """
    owners: dict = {}
    for number, shard in enumerate(shards):
        for doc in docs:
            if doc.get("shard") != shard["id"]:
                continue
            for chunk in doc.get("chunks") or [doc]:
                for rel in baseline_index.get(chunk["cite"], {}).get("pages", []):
                    owners.setdefault(rel, number)
    by_page: dict = defaultdict(list)
    for item in deleted:
        for rel in baseline_index.get(item.get("uri"), {}).get("pages", []):
            if item not in by_page[rel]:
                by_page[rel].append(item)
    for rel in by_page:
        if rel not in owners:
            owners[rel] = zlib.crc32(rel.encode("utf-8")) % max(1, len(shards))
    for rel, number in owners.items():
        shard = shards[number]
        shard["affected_pages"] = sorted(shard.get("affected_pages", []) + [rel])
        shard["deleted_diffs"] = sorted({json.dumps(item, sort_keys=True): item for item in shard.get("deleted_diffs", []) + by_page.get(rel, [])}.values(), key=lambda item: str(item.get("uri")))
    for shard in shards:
        shard.setdefault("affected_pages", [])
        shard.setdefault("deleted_diffs", [])


def recall_related_pages(shards: list, docs: list, baseline_index: dict, baseline: list, workspace: Path) -> None:
    """Point a shard at the existing pages that appear to cover the same subject as a new source.

    A source no existing page cites yet would otherwise produce a second page on a subject
    the Wiki already has. A page counts as related when it contains most of the source's
    title tokens; the worker decides whether it really is the same subject.
    """
    if not baseline:
        return
    pages: dict = {}
    inverted: dict = defaultdict(set)
    for page in baseline:
        try:
            front, body, _ = parse_frontmatter(read_entry(page, workspace))
        except (OSError, UnicodeError):
            continue
        heading = " ".join(re.findall(r"(?m)^#{1,3}\s+(.+?)\s*$", body))
        tokens = set(tokenize(" ".join([str((front or {}).get("title", "")), str((front or {}).get("description", "")), heading])))
        pages[page["id"]] = tokens
        for token in tokens:
            inverted[token].add(page["id"])
    for shard in shards:
        related = []
        for doc in docs:
            if doc.get("shard") != shard["id"]:
                continue
            if any(baseline_index.get(chunk["cite"], {}).get("pages") for chunk in doc.get("chunks") or [doc]):
                continue  # an existing page already cites this source
            title_tokens = set(tokenize(doc["title"]))
            if len(title_tokens) < 2:
                continue
            candidates: dict = defaultdict(int)
            for token in title_tokens:
                for rel in inverted.get(token, ()):
                    candidates[rel] += 1
            scored = sorted(((count / len(title_tokens), rel) for rel, count in candidates.items()), key=lambda item: (-item[0], item[1]))
            related += [rel for share, rel in scored[:ADDED_RECALL_LIMIT] if share >= ADDED_RECALL_SHARE and rel not in shard["affected_pages"]]
        shard["related_pages"] = sorted(set(related))
        shard["affected_pages"] = sorted(set(shard["affected_pages"]) | set(shard["related_pages"]))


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


def source_tokens(docs: list, workspace: Path) -> dict:
    """Content tokens of each logical document: {document id: set of tokens}."""
    return {doc["id"]: set(tokenize(read_doc_text(doc, workspace))) for doc in docs}


def human_hints_for_shard(shard: dict, protected: list, doc_tokens: dict) -> list:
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
        best_src, best_score = None, 0.0
        for member in shard_members:
            overlap = len(toks & doc_tokens.get(member["id"], set())) / len(toks)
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
    number_of: dict,
    skill_dir: str,
    workspace: Path,
    human_hits: list,
    bundle_paths: list,
    instructions: str = "",
    affected: list = None,
    baseline_bundle: str = "",
    deleted: list = None,
    related: list = None,
) -> str:
    """Stage 1 task sheet for standard mode: sources, bucket, related nodes, human conclusions, existing pages."""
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
    if related:
        lines += [
            "## Existing pages that may cover the same subject as a new source",
            "",
            "No existing page cites one of your sources, but the pages below look like they are about the same subject. "
            "Open each one: when it does cover your source's subject, update it in place at its existing path instead of "
            "writing a second page on that subject. When it is about something else, leave it alone.",
            "",
        ]
        for rel in related:
            lines.append(f"- `{rel}` (text in the baseline bundle above)")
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
    lines += ["", "## Subject bucket", "", "Your sources were grouped into one subject bucket. Treat it as a reading order, not a page plan.", ""]
    for block in shard["blocks"]:
        numbers = ", ".join(str(number_of[member["id"]]) for member in block["members"])
        lines.append(f"- **{block['name']}** ({len(block['members'])} sources): #{numbers}")
    if shard["single_pass"]:
        lines += ["", "This shard is small enough for a single pass: no delegation is needed."]
    if shard.get("budget_bytes"):
        lines += ["", f"Size budget: your pages' prose together (excluding citation URL targets, Sources sections, and conflict records) should stay under about {shard['budget_bytes'] / 1024:.0f} KB. The Wiki is a reference, not a transcript; never drop conflicts or abbreviate link labels to save bytes."]
    if shard.get("related"):
        lines += [
            "",
            "## Related shards (check if a claim here contradicts one of them)",
            "",
            "The shards below compile sources on an overlapping subject. If your source states a concrete rule, limit, date, default, or owner that might clash with them, open that source to verify; if they genuinely conflict, record it in `result.json` and anchor it on your page. A later stage also compares the hard claims of every shard.",
            "",
        ]
        lines.extend(shard["related"])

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
        f"- `{workspace.as_posix()}/extractions/{shard['id']}/result.json` — `coverage`, `skipped`, `deleted_pages`, and any `conflicts` you found (within-source, across your shard, against related shards, or against human-protected conclusions)",
        f"- `{workspace.as_posix()}/extractions/{shard['id']}/fact_cards.json` — the hard claims your pages make, for the cross-shard comparison (format below)",
        "",
        "### fact_cards.json",
        "",
        "One card per checkable claim you put on a page: a capability switch, a number, date or default, a process rule, or a responsibility. "
        "Skip explanations, background, and anything a reader cannot get wrong. Keep each field short; cite the line the claim rests on.",
        "",
        "```json",
        '[{"subject": "Refunds", "attribute": "deadline", "claim": "Refunds must be requested within 30 days", "scope": "all plans", "cite": "<cite path>#L12", "page": "concept/Refunds.md"}]',
        "```",
        "",
        "Use the same `subject` spelling for the same thing, so claims from different shards about it can be compared.",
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


def load_node_manifest(node_dir: Path) -> dict:
    """The manifest of one compile-graph node, downloaded next to its inputs."""
    path = node_dir / "in" / "manifest.json"
    if not path.is_file():
        raise SystemExit(f"node manifest not found: {path}; run node_io.py pull first")
    return json.loads(path.read_text(encoding="utf-8"))


def load_node_inputs(node_dir: Path, workspace: Path) -> tuple:
    """The sources, baseline pages and deletions a compile-graph node was given.

    The node's pages are uploaded from <node>/out, while the scripts read and write them
    under the workspace; a link lets both be true at once.
    """
    manifest = load_node_manifest(node_dir)
    workspace.mkdir(parents=True, exist_ok=True)
    outputs = node_dir / "out" / "extractions"
    outputs.mkdir(parents=True, exist_ok=True)
    link = workspace / "extractions"
    if not link.exists():
        link.symlink_to(outputs, target_is_directory=True)

    sources = []
    for item in manifest.get("sources") or []:
        path = node_dir / "in" / item["path"]
        text = path.read_bytes().decode("utf-8")
        sources.append(
            {
                "id": item["id"], "cite": item["cite"],
                "cached_path": Path(os.path.relpath(path, workspace)).as_posix(),
                "title": title_of(text), "bytes": len(text.encode("utf-8")),
                "lines": max(1, len(text.splitlines())), "tokens": text_token_estimate(text),
                "doc_id": item.get("doc_id"),
            }
        )
    baseline = [
        {"id": item["id"], "local_path": str(node_dir / "in" / item["path"]), "title": item.get("title", "")}
        for item in manifest.get("baseline_pages") or []
        if (node_dir / "in" / item["path"]).is_file()
    ]
    return sources, baseline, [], list(manifest.get("deleted_diffs") or [])


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--from", dest="src", action="append", help="source directory/file or viking:// URI (repeatable)")
    parser.add_argument("--to", dest="to", help="target directory or viking:// URI (existing Wiki baseline)")
    parser.add_argument("--workspace", type=Path)
    parser.add_argument("--skill-dir", default="", help="skill directory for spec paths in task sheets (defaults to parent of scripts/)")
    parser.add_argument("--instructions", default="", help="task instructions from this compile run to inject into worker sheets")
    parser.add_argument("--instructions-file", type=Path, default=None, help="UTF-8 file containing task instructions")
    parser.add_argument("--changes-json", default="", help="incremental compile changes JSON string or file path")
    parser.add_argument("--include", action="append", default=None, help="glob for candidate sources (default *.md; repeatable)")
    parser.add_argument("--token-budget", type=int, default=planning.DEFAULT_TOKEN_BUDGET, help="source tokens one worker reads, at most (standard mode)")
    parser.add_argument("--budget", type=float, default=0.20, help="Wiki bytes allowed per byte of source text, per shard")
    parser.add_argument("--bucket-plan", default="", help="bucket_plan.json written by a plan worker; without it documents are grouped by directory")
    parser.add_argument("--plan-only", action="store_true", help="write plan/ (listings and the plan worker's task sheet) and stop")
    parser.add_argument("--max-nodes", type=int, default=24, help="switch to survival mode above this many worker nodes (0 disables the cap)")
    parser.add_argument("--max-survival-shards", type=int, default=20, help="hard shard cap in survival mode")
    parser.add_argument("--workers", type=int, default=8, help="concurrent ov read workers when staging viking:// URIs")
    parser.add_argument("--ov", default="ov")
    parser.add_argument("--absolute-cites", action="store_true", help="cite local sources by absolute path instead of <from>/<relative path>")
    parser.add_argument("--limit", type=int, default=0, help="debug: only the first N sources")
    parser.add_argument("--node", type=Path, default=None, help="compile-graph node directory (in/ holds the manifest and the downloaded inputs); writes the workspace to <node>/ws")
    args = parser.parse_args()
    if not args.node and not (args.src and args.to and args.workspace):
        parser.error("--from, --to and --workspace are required unless --node is given")
    args.include = args.include or ["*.md"]
    skill_dir = args.skill_dir or str(Path(__file__).resolve().parent.parent)
    instructions = args.instructions
    if args.instructions_file and args.instructions_file.is_file():
        instructions = args.instructions_file.read_text(encoding="utf-8")

    node_manifest = None
    if args.node:
        # One node of a compile graph: OpenViking already grouped, planned and packed the
        # documents, so this call only builds the bundles and the worker's task sheet.
        node_manifest = load_node_manifest(args.node)
        args.workspace = args.node / "ws"
        args.to = node_manifest["to"]
        args.src = list(node_manifest.get("from") or [""])
        instructions = node_manifest.get("instructions") or ""
    args.workspace.mkdir(parents=True, exist_ok=True)
    node_affected, node_related = [], []
    if node_manifest:
        sources, baseline, skipped_stage_in, deleted_diffs = load_node_inputs(args.node, args.workspace)
        # OpenViking decided which existing pages this node rewrites; inject them whether or
        # not their citations can be parsed here.
        node_affected = [entry["id"] for entry in baseline]
        node_related = [rel for rel in node_manifest.get("related_pages") or [] if rel not in node_affected]
    else:
        sources, baseline, skipped_stage_in, deleted_diffs = stage_in(args)
    # Only an incremental run needs the existing Wiki's citations: there a rewritten page may
    # still cite sources that this run's candidates do not cover.
    baseline_index = baseline_cite_index(baseline, args.workspace) if (args.changes_json or node_manifest) else {}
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
    # A document that repeats another one, or says nothing, is recorded and not compiled.
    duplicates = planning.fold_duplicates({doc["id"]: read_doc_text(doc, args.workspace) for doc in docs})
    for doc_id, (kept, reason) in duplicates.items():
        skipped_stage_in.append({"source": doc_id, "reason": f"duplicate of {kept}" if kept else reason})
        for chunk in doc_by_chunk_chunks(docs, doc_id):
            chunk["duplicate_of"] = kept
    docs = [doc for doc in docs if doc["id"] not in duplicates]
    doc_sizes = {doc["id"]: doc["bytes"] for doc in docs}
    doc_tokens = {doc["id"]: doc["tokens"] for doc in docs}
    total_bytes = sum(doc_sizes.values())
    doc_by_id = {doc["id"]: doc for doc in docs}
    entries = [
        {"id": doc["id"], "title": doc["title"], "directory": planning.directory_of(doc["id"]), "tokens": doc["tokens"]}
        for doc in docs
    ]

    plan_dir = args.workspace / "plan"
    if node_manifest:
        plan = {"buckets": [{"name": node_manifest.get("bucket") or "node", "documents": [doc["id"] for doc in docs]}], "related": []}
        plan_source = "graph"
    elif args.plan_only:
        written = planning.write_plan_inputs(
            entries, plan_dir, skill_dir=skill_dir, output_path=(plan_dir / planning.PLAN_FILE).as_posix(),
            heading="bucket the source documents",
            guidance=(
                "Sources in one directory usually belong together; split a directory only when its titles clearly span subjects.",
                "Documents that rewrite the same existing Wiki page are moved into one bucket for you.",
            ),
        )
        print(
            f"plan: {len(docs)} documents, about {sum(doc_tokens.values())} tokens; wrote {written['input']}, "
            f"{len(written['listings'])} listing(s) and {written['task']}. Run one plan worker on the task sheet, "
            "then run this command again with --bucket-plan."
        )
        return 0
    if args.bucket_plan:
        plan, _ = planning.normalize_plan(entries, json.loads(Path(args.bucket_plan).read_text(encoding="utf-8")), strict=True)
        plan_source = "worker"
    else:
        plan = planning.fallback_plan(entries)
        plan_source = "directory"

    def pages_of(doc: dict) -> list:
        return sorted({rel for chunk in doc["chunks"] for rel in baseline_index.get(chunk["cite"], {}).get("pages", [])})

    if node_manifest:
        nodes = [
            {
                "bucket": plan["buckets"][0]["name"], "buckets": [plan["buckets"][0]["name"]],
                "documents": [doc["id"] for doc in docs], "tokens": sum(doc_tokens.values()), "over_budget": False,
            }
        ]
    else:
        # Two changes that touch one existing page are compiled together, or each rewrites
        # the page without the other's changes.
        units = planning.page_units(docs, pages_of) if baseline_index else {}
        planning.bind_units(plan, units)
        nodes = planning.pack_nodes(plan, doc_tokens, args.token_budget)
    mode = "survival" if (not node_manifest and args.max_nodes and len(nodes) > args.max_nodes) else "standard"

    if mode == "survival":
        packs, shards = build_survival_shards(docs, args.workspace, args.max_survival_shards)
        single_pass = False
    else:
        packs = [
            {"id": f"bucket_{number:03d}", "domain": bucket["name"], "name": bucket["name"], "members": list(bucket["documents"])}
            for number, bucket in enumerate(plan["buckets"], 1)
        ]
        shards = [
            {
                "bucket": node["bucket"], "buckets": node["buckets"], "tokens": node["tokens"], "over_budget": node["over_budget"],
                "blocks": [
                    {
                        "pack": node["bucket"], "domain": node["bucket"], "name": " + ".join(node["buckets"]),
                        "members": [doc_by_id[document] for document in node["documents"]],
                        "bytes": sum(doc_sizes[document] for document in node["documents"]),
                    }
                ],
            }
            for node in nodes
        ]
        single_pass = len(docs) <= 12 and total_bytes < 30 * 1024

    shards_of_bucket, related_buckets = defaultdict(list), defaultdict(set)
    for shard in shards:
        for name in shard.get("buckets", [shard.get("bucket", "")]):
            shards_of_bucket[name].append(shard)
    for left, right in plan.get("related") or []:
        related_buckets[left].add(right)
        related_buckets[right].add(left)

    for number, shard in enumerate(shards, 1):
        # A compile-graph node keeps the shard id OpenViking planned, so its output can be
        # filed under that shard when the nodes are assembled again.
        shard["id"] = (node_manifest.get("shard") if node_manifest else None) or f"shard_{number:02d}"
        shard["mode"] = mode
        shard["single_pass"] = single_pass
        shard["bytes"] = sum(block["bytes"] for block in shard["blocks"])
        shard["budget_bytes"] = int(shard["bytes"] * args.budget)
        for block in shard["blocks"]:
            if block["members"] and isinstance(block["members"][0], str):
                block["members"] = [doc_by_id[item] for item in block["members"]]
            for member in block["members"]:
                member["pack"], member["shard"] = block["pack"], shard["id"]
                for chunk in member.get("chunks") or [member]:
                    chunk["pack"], chunk["shard"] = block["pack"], shard["id"]

    if not shards and deleted_diffs and not node_manifest:
        # A run that only deletes sources still has to rewrite or drop the pages that cited them.
        shards = [{
            "bucket": "deletions", "buckets": ["deletions"], "tokens": 0, "over_budget": False,
            "blocks": [{"pack": "deletions", "domain": "deletions", "name": "deletions", "members": [], "bytes": 0}],
        }]
        for number, shard in enumerate(shards, 1):
            shard.update(id=f"shard_{number:02d}", mode=mode, single_pass=False, bytes=0, budget_bytes=0)
    if baseline_index and not node_manifest:
        assign_affected_pages(shards, docs, baseline_index, deleted_diffs)
        recall_related_pages(shards, docs, baseline_index, baseline, args.workspace)

    # Where to look for a contradicting claim: the rest of this bucket, then related buckets.
    for shard in shards:
        bucket = shard.get("bucket", "")
        related = []
        for name in [bucket] + sorted(related_buckets.get(bucket, ())):
            for other in shards_of_bucket.get(name, []):
                if other is shard:
                    continue
                count = sum(len(block["members"]) for block in other["blocks"])
                relation = "same bucket" if name == bucket else "related bucket"
                related.append(f"- `{other['id']}` — {relation} **{name}**, {count} sources")
        shard["related"] = related[:12]

    ledger = {
        "generated_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "mode": mode,
        "from": args.src if len(args.src) > 1 else args.src[0],
        "from_list": args.src,
        "to": args.to,
        "instructions": instructions,
        "include": args.include,
        "limits": {
            "token_budget": args.token_budget, "budget": args.budget,
            "max_nodes": args.max_nodes, "max_survival_shards": args.max_survival_shards,
        },
        "plan": {"source": plan_source, "buckets": [bucket["name"] for bucket in plan["buckets"]], "related": plan.get("related") or []},
        "source_count": len(sources),
        "doc_count": len(docs),
        "source_bytes": total_bytes,
        "source_tokens": sum(doc_tokens.values()),
        "single_pass": single_pass,
        "sources": sources,
        "logical_docs": [
            {
                "id": doc["id"], "cite": doc["cite"], "title": doc["title"], "bytes": doc["bytes"], "tokens": doc["tokens"],
                "shard": doc.get("shard", ""), "pack": doc.get("pack", ""),
                "chunks": [c["id"] for c in doc.get("chunks") or [doc]],
            }
            for doc in docs
        ],
        "baseline": baseline,
        "baseline_cites": baseline_index,
        "baseline_titles": baseline_titles(baseline, args.workspace) if baseline_index else {},
        "duplicates": {dropped: {"kept": kept, "reason": reason} for dropped, (kept, reason) in duplicates.items()},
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
    doc_token_sets = source_tokens(docs, args.workspace) if protected else {}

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
            # A recalled page is offered to the worker as a lead; a page a change touches must be rewritten.
            related = sorted(set(shard.get("related_pages") or []) | set(node_related))
            affected = sorted((set(shard.get("affected_pages") or []) | set(node_affected)) - set(related))
            bundled = sorted(set(affected) | set(related))
            shard.update(affected_pages=affected, related_pages=related, deleted_diffs=shard.get("deleted_diffs") or [])
            shard_json.update(affected_pages=affected, related_pages=related, deleted_diffs=shard["deleted_diffs"])
            baseline_bundle = build_baseline_bundles(bundled, {entry["id"]: entry for entry in baseline}, args.workspace, shards_dir, num_str) if bundled else ""
            (shards_dir / f"{shard['id']}.json").write_text(json.dumps(shard_json, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            human_hits = human_hints_for_shard(shard, protected, doc_token_sets)
            sheet = render_task_sheet(
                shard, docs, number_of, skill_dir, args.workspace, human_hits, bundle_paths,
                instructions=instructions, affected=affected, baseline_bundle=baseline_bundle,
                deleted=shard["deleted_diffs"], related=shard["related_pages"],
            )
        (shards_dir / f"worker_task_{num_str}.md").write_text(sheet + "\n", encoding="utf-8")

    (args.workspace / "ledger.json").write_text(json.dumps(ledger, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    tag = " [SURVIVAL MODE]" if mode == "survival" else (" [single pass]" if single_pass else "")
    skip_note = f", {len(skipped_stage_in)} permission-skipped" if skipped_stage_in else ""
    doc_note = f" ({len(docs)} logical docs)" if len(docs) != len(sources) else ""
    print(
        f"ledger: {len(sources)} sources{doc_note} ({total_bytes / 1024:.0f} KB, about {ledger['source_tokens']} tokens){skip_note}, "
        f"{len(baseline)} baseline pages, {len(plan['buckets'])} bucket(s) by {plan_source}, {len(shards)} shard(s){tag}; "
        f"largest shard about {max((s.get('tokens', 0) for s in shards), default=0)} tokens; wrote {len(shards)} worker task sheet(s)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
