#!/usr/bin/env python3
"""Write Wiki Markdown through ov with tags derived from its conflict trailer.

Single page (unchanged CLI):
    write_wiki.py <uri> (--content <text> | --from-file <page.md>) [--mode create|replace|append]

Whole compile (Stage 4b), after gate_check.py passed:
    write_wiki.py --batch-manifest <write_manifest.json> [--ov ov]

The manifest is written by render_staging.py. Pages marked "skip" are left alone; every other
page is validated here and written once, new pages with --mode create and existing ones with
--mode replace. Exit status is 0 only when every page was written.
"""

import argparse
import concurrent.futures
import json
import re
import subprocess
import sys
from pathlib import Path

from _common import with_retries

REQUIRED_FIELDS = {
    "match_text", "problem_description", "reason", "severity", "state", "begin_time",
    "fix_plan", "fix_time", "resolution_basis", "conflict_type", "resolved_by",
}
HUMAN_FIX_PLAN = "用户手动解决内容冲突，修正后的内容如正文所示"
FRONTMATTER_RE = re.compile(r"^---\n(.*?)\n---\n", re.DOTALL)
H1_RE = re.compile(r"^#\s+(.+?)\s*$", re.MULTILINE)


def parse_records(content: str) -> list:
    """The records in a page's sole trailing conflict comment.

    Content contains comma-separated JSON objects without an outer array. Raise ValueError
    for an absent or malformed trailer; invalid metadata must not silently clear a page's
    unresolved-conflict tags.
    """
    blocks = list(re.finditer(r"<!--\s*CONFLICTS_CONTENT\b(.*?)-->", content, re.DOTALL))
    if len(blocks) != 1 or content[blocks[0].end() :].strip():
        raise ValueError("expected exactly one closed, trailing CONFLICTS_CONTENT comment")
    records = json.loads("[" + blocks[0].group(1) + "]")
    for record in records:
        if not isinstance(record, dict) or record.get("state") not in ("fixed", "unfixed"):
            raise ValueError("each conflict record must be an object with state fixed or unfixed")
    return records


def count_unfixed(content: str) -> int:
    return sum(record["state"] == "unfixed" for record in parse_records(content))


def validate_page(content: str) -> None:
    """Raise ValueError when a page would fail the Wiki contract. A human resolution keeps its own fields."""
    front = FRONTMATTER_RE.match(content)
    if not front:
        raise ValueError("missing YAML frontmatter")
    keys = {}
    for line in front.group(1).splitlines():
        if line.strip() and not line.startswith((" ", "\t", "#")) and ":" in line:
            key, value = line.split(":", 1)
            keys[key.strip()] = value.strip().strip("\"'")
    for key in ("type", "title", "description"):
        if not keys.get(key):
            raise ValueError(f"frontmatter needs a non-empty {key}")
    body = content[front.end() :]
    h1 = H1_RE.findall(body)
    if len(h1) != 1 or h1[0].strip() != keys["title"]:
        raise ValueError("expected exactly one H1 equal to the frontmatter title")
    body_without_comments = re.sub(r"<!--.*?-->", "", body, flags=re.DOTALL)
    for index, record in enumerate(parse_records(content)):
        if record.get("fix_plan") != HUMAN_FIX_PLAN and REQUIRED_FIELDS - set(record):
            raise ValueError(f"conflict[{index}] misses fields {sorted(REQUIRED_FIELDS - set(record))}")
        match_text = record.get("match_text")
        if not isinstance(match_text, str) or not match_text.strip() or match_text not in body_without_comments:
            raise ValueError(f"conflict[{index}] match_text not found verbatim in the page body")


def write_page(ov: str, uri: str, content: str, file: str = "", mode: str = "replace") -> bool:
    """One `ov write` with the page's unresolved-conflict count as tags.

    When `mode == "create"` fails because the target already exists, retries once with `replace`.
    """
    count = count_unfixed(content)

    def _run(write_mode: str) -> tuple:
        command = [ov, "write", uri]
        command.extend(["--from-file", file] if file else ["--content=" + content])
        command.extend(
            [
                "--mode", write_mode, "--processing-mode", "semantic_and_vectors",
                "--tags", f"has_conflict={'true' if count else 'false'},conflict_num={count}", "--tag-mode", "append",
            ]
        )
        return with_retries(lambda: run_command(command))

    try:
        code, out, err = _run(mode)
        if code != 0 and mode == "create":
            combined = (out + " " + err).lower()
            if "already exists" in combined or "already_exists" in combined or "exists" in combined:
                code, out, err = _run("replace")
        if code != 0:
            err_msg = (err or out).strip()
            if err_msg:
                print(err_msg, file=sys.stderr)
            return False
        out_msg = out.strip()
        if out_msg:
            print(out_msg)
        return True
    except OSError as error:
        print(f"write_wiki: {error}", file=sys.stderr)
        return False


def run_command(command: list) -> tuple:
    """Run one CLI call and return (returncode, stdout, stderr) so it can be retried."""
    result = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
    return (
        result.returncode,
        result.stdout.decode("utf-8", "replace"),
        result.stderr.decode("utf-8", "replace"),
    )


def remove_page(ov: str, uri: str) -> bool:
    """Remove a page whose every source was deleted. Removing an absent page counts as done."""
    returncode, stdout, stderr = with_retries(lambda: run_command([ov, "rm", uri]))
    if returncode == 0:
        return True
    detail = (stderr + " " + stdout).strip()
    if "not found" in detail.lower() or "no such" in detail.lower():
        return True
    print(f"write_wiki: {detail}", file=sys.stderr)
    return False


def batch(ov: str, manifest_path: Path, workers: int = 8) -> int:
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    base = manifest["to"].rstrip("/")
    is_viking = base.startswith("viking://")
    written, skipped, failed, deleted = 0, 0, 0, 0
    tasks = []
    for page in manifest["pages"]:
        if page.get("mode") == "skip":
            skipped += 1
            continue
        uri = f"{base}/{page['path']}" if is_viking else str(Path(base) / page["path"])
        if page.get("mode") == "delete":
            tasks.append((page["path"], uri, "", "", "delete"))
            continue
        file = page["file"] if Path(page["file"]).is_file() else str(manifest_path.parent / page["file"])
        try:
            content = Path(file).read_bytes().decode("utf-8")
            validate_page(content)
        except (OSError, UnicodeError, ValueError) as error:
            print(f"write_wiki: {page['path']}: {error}", file=sys.stderr)
            failed += 1
            continue
        mode = "create" if page.get("mode") == "create" else "replace"
        tasks.append((page["path"], uri, content, file, mode))

    # Concurrent writes for remote viking://; sequential for local mock ov to avoid .tags.json races.
    pool_workers = max(1, min(workers, len(tasks))) if (is_viking and tasks) else 1

    def _exec(task: tuple) -> tuple:
        rel, uri, content, file, mode = task
        ok = remove_page(ov, uri) if mode == "delete" else write_page(ov, uri, content, file, mode)
        return rel, mode, ok

    if pool_workers == 1:
        results = [_exec(t) for t in tasks]
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=pool_workers) as pool:
            results = list(pool.map(_exec, tasks))

    for rel, mode, ok in results:
        if not ok:
            failed += 1
            continue
        if mode == "delete":
            deleted += 1
            print(f"removed {rel}")
        else:
            written += 1
            print(f"wrote {rel} ({mode})")
    print(f"write_wiki: {written} written, {deleted} removed, {skipped} unchanged, {failed} failed")
    return 1 if failed else 0


def main() -> int:
    """Parse CLI arguments, validate the page, and return ov's exit status.

    Exactly one inline content value or UTF-8 file path is required. Content, URI, file
    path, and write mode pass through unchanged; inherited ov configuration, output
    streams, and credentials apply. Validation errors exit before any write.
    """
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("uri", nargs="?", help="target Viking URI")
    source = parser.add_mutually_exclusive_group(required=False)
    source.add_argument("--content", help="complete Wiki Markdown")
    source.add_argument("--from-file", help="UTF-8 file containing complete Wiki Markdown")
    parser.add_argument(
        "--mode",
        choices=("replace", "append", "create"),
        default="replace",
        help="write mode; append counts conflicts in submitted content only",
    )
    parser.add_argument("--batch-manifest", type=Path, help="write every page listed by render_staging.py")
    parser.add_argument("--workers", type=int, default=8, help="concurrent ov write workers for viking:// batch writes")
    parser.add_argument("--ov", default="ov", help="ov executable")
    args = parser.parse_args()

    if args.batch_manifest:
        return batch(args.ov, args.batch_manifest, workers=args.workers)
    if not args.uri or not (args.content is not None or args.from_file is not None):
        parser.error("a target URI with --content or --from-file is required, or --batch-manifest")
    try:
        if args.from_file is not None:
            content = Path(args.from_file).read_bytes().decode("utf-8")
            validate_page(content)
            return 0 if write_page(args.ov, args.uri, content, args.from_file, args.mode) else 1
        validate_page(args.content)
    except (OSError, UnicodeError, ValueError) as error:
        parser.error(str(error))
    return 0 if write_page(args.ov, args.uri, args.content, "", args.mode) else 1


if __name__ == "__main__":
    sys.exit(main())
