"""Write Wiki Markdown with tags derived from its conflict trailer.

    write_wiki.py <uri> --from-file <page.md> [--mode create|replace|append]
    write_wiki.py --batch-manifest <manifest.json>

A batch manifest names the target and the pages to write, and the pages are sent
together instead of one process and one request per page:

    {"root_uri": "viking://resources/wiki",
     "pages": [{"path": "index.md", "file": "drafts/index.md", "mode": "create"}]}

Each page of a batch is reported as one JSON receipt on stdout:
{"uri": ..., "content_updated": true}. A page that was not written reports
"content_updated": false.

Every page carries one closed, trailing CONFLICTS_CONTENT comment.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.request
from pathlib import Path
from tempfile import TemporaryDirectory

_MANUAL_FIX_PLAN = "用户手动解决内容冲突，修正后的内容如正文所示"
_JSON_WHITESPACE = re.compile(r"[ \t\r\n]*")


def parse_conflict_records(payload: str) -> list[tuple[dict, str]]:
    """Parse comma-separated records and retain their original JSON for lossless filtering."""
    decoder = json.JSONDecoder()
    records = []
    start = _JSON_WHITESPACE.match(payload).end()
    while start < len(payload):
        record, end = decoder.raw_decode(payload, start)
        if not isinstance(record, dict) or record.get("state") not in ("fixed", "unfixed"):
            raise ValueError("each conflict record must be an object with state fixed or unfixed")
        records.append((record, payload[start:end]))
        end = _JSON_WHITESPACE.match(payload, end).end()
        if end == len(payload):
            break
        if payload[end] != ",":
            raise ValueError("conflict records must be separated by commas")
        start = _JSON_WHITESPACE.match(payload, end + 1).end()
        if start == len(payload):
            raise ValueError("conflict records must not end with a trailing comma")
    return records


def prepare_page(content: str) -> tuple[str, int, int]:
    """Return cleaned Markdown, the unresolved count, and the number of dropped records.

    Keep all human resolutions and prefer unresolved records for matching text.
    A missing human resolution anchor prevents the write.
    """
    blocks = list(re.finditer(r"<!--\s*CONFLICTS_CONTENT\b(.*?)-->", content, re.DOTALL))
    if len(blocks) != 1 or content[blocks[0].end() :].strip():
        raise ValueError("expected exactly one closed, trailing CONFLICTS_CONTENT comment")
    block = blocks[0]
    records = parse_conflict_records(block.group(1))
    body = re.sub(
        r"\A\ufeff?---[ \t]*\r?\n.*?^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)",
        "",
        content[: block.start()],
        flags=re.MULTILINE | re.DOTALL,
    )
    # Match the Wiki viewer's search scope, including its treatment of HTML comments.
    body = re.sub(
        r"<!--.*?(?:-->|$)",
        lambda comment: re.sub(r"[^\r\n]", " ", comment.group()),
        body,
        flags=re.DOTALL,
    )
    human_records = set()
    human_anchors = set()
    automatic_records = {}
    for index, (record, _) in enumerate(records):
        anchor = record.get("match_text")
        anchored = isinstance(anchor, str) and bool(anchor.strip()) and anchor in body
        if record.get("fix_plan") == _MANUAL_FIX_PLAN:
            if not anchored:
                raise ValueError(f"cannot locate human resolution anchor: {anchor!r}")
            human_records.add(index)
            human_anchors.add(anchor)
        elif anchored:
            previous = automatic_records.get(anchor)
            if previous is None or (
                records[previous][0]["state"] == "fixed" and record["state"] == "unfixed"
            ):
                automatic_records[anchor] = index

    keep = human_records | {
        index
        for anchor, index in automatic_records.items()
        if anchor not in human_anchors or records[index][0]["state"] == "unfixed"
    }
    retained = [item for index, item in enumerate(records) if index in keep]
    unresolved = sum(record["state"] == "unfixed" for record, _ in retained)
    dropped = len(records) - len(retained)
    if dropped:
        payload = ",\n".join(raw for _, raw in retained)
        payload = f"\n{payload}\n" if payload else "\n"
        content = content[: block.start(1)] + payload + content[block.end(1) :]
    return content, unresolved, dropped


BATCH_PAGES = 40
BATCH_BYTES = 2 * 1024 * 1024
_MODES = ("create", "replace", "append")


def tags_of(unresolved: int) -> list[str]:
    return [f"has_conflict={'true' if unresolved else 'false'}", f"conflict_num={unresolved}"]


def write_one(uri: str, content: str, mode: str, file: str = "") -> int:
    """Write one page through ov and return the exit status."""
    command = [
        "ov", "write", uri, "--mode", mode, "--processing-mode", "semantic_and_vectors",
        "--tags", ",".join(tags_of(content[1])), "--tag-mode", "append",
    ]
    try:
        if file:
            if content[2]:
                # Records were dropped: write the cleaned page, not the file the caller kept.
                with TemporaryDirectory(prefix="ov-wiki-") as directory:
                    cleaned = Path(directory) / "page.md"
                    cleaned.write_bytes(content[0].encode("utf-8"))
                    return subprocess.run(
                        [*command, "--from-file", str(cleaned)], check=False
                    ).returncode
            command.extend(["--from-file", file])
        else:
            command.append("--content=" + content[0])
        return subprocess.run(command, check=False).returncode
    except OSError as error:
        print(f"write_wiki: {error}", file=sys.stderr)
        return 1


def batch_request(root: str, operations: list[dict]) -> dict | None:
    """Send pages to the batch write API with the CLI's identity; None when it cannot be used."""
    config_path = os.environ.get("OPENVIKING_CLI_CONFIG_FILE")
    try:
        config = json.loads(Path(config_path).read_text(encoding="utf-8")) if config_path else {}
        url = str(config.get("url") or "").rstrip("/")
        if not url:
            raise ValueError("the CLI config has no url")
        headers = {"Content-Type": "application/json"}
        for key, header in (
            ("account", "X-OpenViking-Account"),
            ("user", "X-OpenViking-User"),
            ("actor_peer_id", "X-OpenViking-Actor-Peer"),
        ):
            if config.get(key):
                headers[header] = str(config[key])
        if config.get("api_key"):
            headers["X-API-Key"] = str(config["api_key"])
        body = json.dumps(
            {"root_uri": root, "operations": operations, "wait": True, "skip_conflicts": True},
            ensure_ascii=False,
        ).encode("utf-8")
        request = urllib.request.Request(
            f"{url}/api/v1/content/batch-write", data=body, headers=headers, method="POST"
        )
        with urllib.request.urlopen(request, timeout=300) as response:
            answer = json.loads(response.read().decode("utf-8"))
    except (OSError, ValueError) as error:
        print(f"write_wiki: batch write is unavailable ({error}); writing pages one by one", file=sys.stderr)
        return None
    if isinstance(answer, dict) and isinstance(answer.get("result"), dict):
        return answer["result"]
    return answer if isinstance(answer, dict) else {}


def batches(operations: list[dict]):
    """Cut the pages into requests of a bounded count and size."""
    current, size = [], 0
    for operation in operations:
        length = len(operation["content"].encode("utf-8"))
        if current and (len(current) >= BATCH_PAGES or size + length > BATCH_BYTES):
            yield current
            current, size = [], 0
        current.append(operation)
        size += length
    if current:
        yield current


def write_batch(manifest: dict) -> int:
    """Write every page of a manifest and report one receipt per page."""
    root = str(manifest.get("root_uri") or "").rstrip("/")
    pages = manifest.get("pages")
    if not root or not isinstance(pages, list) or not pages:
        raise ValueError("the manifest needs root_uri and a non-empty pages list")
    prepared = []
    for page in pages:
        if not isinstance(page, dict):
            raise ValueError("each page is an object with a path and a file or content")
        path = str(page.get("path") or "").strip("/")
        mode = page.get("mode") or "replace"
        file = str(page.get("file") or "")
        if not path or mode not in _MODES:
            raise ValueError(f"page {path!r} needs a path and a mode of {', '.join(_MODES)}")
        content = (
            Path(file).read_bytes().decode("utf-8")
            if file
            else str(page.get("content") or "")
        )
        content, unresolved, dropped = prepare_page(content)
        if dropped:
            print(f"write_wiki: dropped {dropped} invalid or duplicate conflict records in {path}", file=sys.stderr)
        prepared.append((f"{root}/{path}", content, mode, unresolved, file))
    failed = 0
    operations = [
        {
            "uri": uri, "content": content, "mode": mode,
            "tags": tags_of(unresolved), "tag_mode": "append",
        }
        for uri, content, mode, unresolved, _ in prepared
    ]
    pages_of = {id(operation): page for operation, page in zip(operations, prepared)}
    for batch in batches(operations):
        answer = batch_request(root, batch)
        if answer is None:
            # Without the batch API a page takes the path it always had, and ov reports it.
            for operation in batch:
                uri, content, mode, unresolved, file = pages_of[id(operation)]
                failed += write_one(uri, (content, unresolved, 0), mode, file) != 0
            continue
        written = set()
        for key in ("created", "updated"):
            written.update(answer.get(key) or [])
        unchanged = set(answer.get("unchanged") or [])
        conflicts = {
            item.get("uri") for item in answer.get("conflicts") or [] if isinstance(item, dict)
        }
        for operation in batch:
            uri = operation["uri"]
            if uri in written or uri in unchanged:
                print(json.dumps({"uri": uri, "content_updated": uri in written}))
                continue
            failed += 1
            print(json.dumps({"uri": uri, "content_updated": False, "conflict": uri in conflicts}))
    return failed


def main() -> int:
    """Parse CLI arguments, validate input, and return ov's exit status."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("uri", nargs="?", help="target Viking URI")
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--content", help="complete Wiki Markdown")
    source.add_argument("--from-file", help="UTF-8 file containing complete Wiki Markdown")
    source.add_argument("--batch-manifest", help="JSON file listing the pages to write in one request")
    parser.add_argument(
        "--mode",
        choices=("replace", "append", "create"),
        default="replace",
        help="write mode; append counts conflicts in submitted content only",
    )
    args = parser.parse_args()
    try:
        if args.batch_manifest is not None:
            if args.uri or not Path(args.batch_manifest).is_file():
                raise ValueError("--batch-manifest takes a manifest file and no uri")
            return write_batch(json.loads(Path(args.batch_manifest).read_text(encoding="utf-8")))
        if not args.uri:
            raise ValueError("a target URI is required")
        content = (
            Path(args.from_file).read_bytes().decode("utf-8")
            if args.from_file is not None
            else args.content
        )
        # shortcut: append counts input only; read remote content if whole-page counts are needed.
        prepared = prepare_page(content)
    except (OSError, UnicodeError, ValueError) as error:
        parser.error(str(error))
    if prepared[2]:
        print(
            f"write_wiki: dropped {prepared[2]} invalid or duplicate conflict records", file=sys.stderr
        )
    return write_one(args.uri, prepared, args.mode, args.from_file or "")


if __name__ == "__main__":
    sys.exit(main())
