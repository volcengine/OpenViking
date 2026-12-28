#!/usr/bin/env python3
"""Describe the source documents of a Wiki compile so its pages can be planned.

Usage: python3 plan_pages.py <source directory> [<source directory> ...] [--head-chars N]

Writes one JSON object to stdout: {"documents": [{"id": ..., "title": ..., "summary": ...,
"files": [{"marker": "[[s1]]", "uri": ..., "title": ...}]}]}. A document is a directory that
holds the files of one document; a file at the top level of the source is a document of its
own. Its summary is the directory's L0 (.abstract.md), else its L1 (.overview.md), else the
head of its first file. Its title comes from the first file itself, never from a summary
sidecar. Each file gets the marker a page cites it with. Files are read through `ov`.
"""

import argparse
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path, PurePosixPath

SIDECARS = (".abstract.md", ".overview.md")
HEAD_LINES = 20
MAX_LISTED = 20000
_FRONTMATTER = re.compile(r"\A---[ \t]*\r?\n(.*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|\Z)", re.DOTALL)
_FRONTMATTER_TITLE = re.compile(r"^title:[ \t]*(.+?)[ \t]*$", re.M)
_SEPARATOR_LINES = {"---", "..."}


def ov(*args: str, required: bool = False) -> str:
    """Return the stdout of one ov command; fail when a required read exits nonzero."""
    result = subprocess.run(
        ["ov", *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if result.returncode == 0:
        return result.stdout
    if required:
        detail = (result.stderr or result.stdout or "").strip()
        raise RuntimeError(f"ov {' '.join(args)} failed with exit {result.returncode}: {detail}")
    return ""


def list_markdown(directory: str) -> list[str]:
    """Return the URIs of the Markdown files under a directory, including hidden ones."""
    listing = ov(
        "ls", directory, "--recursive", "--all", "--simple", "-n", str(MAX_LISTED), required=True
    )
    return [line.strip() for line in listing.splitlines() if line.strip().endswith(".md")]


def read(uri: str) -> str:
    """Return the text of one file."""
    with tempfile.TemporaryDirectory() as folder:
        target = Path(folder) / "content"
        ov("get", uri, str(target))
        return target.read_text(encoding="utf-8", errors="replace") if target.exists() else ""


def read_head(uri: str) -> str:
    """Return the first lines of one file."""
    with tempfile.TemporaryDirectory() as folder:
        target = Path(folder) / "head"
        ov("get", uri, str(target))
        if not target.exists():
            return ""
        with target.open(encoding="utf-8", errors="replace") as handle:
            return "".join(handle.readline() for _ in range(HEAD_LINES))


def document_of(uri: str, root: str) -> str:
    """Return the URI of the document a file belongs to: its directory, or itself at the root."""
    parent = uri.rstrip("/").rpartition("/")[0]
    return uri if parent == root else parent


def title_of(text: str, fallback: str) -> str:
    """Return a document title from its frontmatter title, heading, first line or file name."""
    frontmatter = _FRONTMATTER.match(text)
    if frontmatter:
        declared = _FRONTMATTER_TITLE.search(frontmatter.group(1))
        if declared:
            title = declared.group(1).strip().strip("\"'")
            if title:
                return title
        text = text[frontmatter.end() :]
    lines = [
        line.strip()
        for line in text.splitlines()
        if line.strip() and line.strip() not in _SEPARATOR_LINES
    ]
    heading = next((line.lstrip("#").strip() for line in lines if line.startswith("#")), "")
    if heading:
        return heading
    if lines:
        return lines[0]
    return PurePosixPath(fallback).name.removesuffix(".md").replace("_", " ")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("sources", nargs="+")
    parser.add_argument("--head-chars", type=int, default=600)
    args = parser.parse_args()

    files: dict[str, list[str]] = {}
    try:
        for source in args.sources:
            root = source.rstrip("/")
            for uri in list_markdown(root):
                if uri.rsplit("/", 1)[-1] in SIDECARS:
                    continue
                document = document_of(uri, root)
                members = files.setdefault(document, [])
                if uri not in members:
                    members.append(uri)
    except RuntimeError as error:
        print(f"plan_pages: {error}", file=sys.stderr)
        return 1

    documents = []
    number = 0
    for document, members in sorted(files.items()):
        members.sort()
        summary = ""
        if not (len(members) == 1 and document == members[0]):
            for sidecar in SIDECARS:
                text = read(f"{document}/{sidecar}")
                if text.strip():
                    summary = text
                    break
        first_head = read_head(members[0])
        if not summary:
            summary = first_head
        title = title_of(first_head, members[0])
        if not first_head.strip():
            title = title_of(summary, members[0])
        cited = []
        for position, member in enumerate(members, 1):
            number += 1
            label = title if len(members) == 1 else f"{title} (part {position})"
            cited.append({"marker": f"[[s{number}]]", "uri": member, "title": label})
        documents.append(
            {
                "id": document,
                "title": title,
                "summary": " ".join(summary.split())[: args.head_chars],
                "files": cited,
            }
        )
    json.dump({"documents": documents}, sys.stdout, ensure_ascii=False)
    print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
