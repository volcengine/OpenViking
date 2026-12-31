#!/usr/bin/env python3
"""Describe the source documents of a Wiki compile so its pages can be planned.

Usage: python3 plan_pages.py <source directory> [<source directory> ...] [--head-chars N]

Writes one JSON object to stdout: {"documents": [{"id": ..., "title": ..., "summary": ...,
"files": [{"marker": "[[s1]]", "uri": ..., "title": ...}]}]}. A document is a directory that
holds the files of one document; a file at the top level of the source is a document of its
own. Its summary is the directory's L0 (.abstract.md), else its L1 (.overview.md), else the
head of its first text file, or its first image abstract when no text file exists. Each usable
file gets a citation marker. Image entries carry their file-level VLM abstract; images without
one are skipped. Files are read through `ov`.
"""

import argparse
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path, PurePosixPath

SIDECARS = (".abstract.md", ".overview.md")
IMAGE_EXTENSIONS = frozenset(
    {
        ".bmp",
        ".dib",
        ".gif",
        ".icns",
        ".ico",
        ".jp2",
        ".jpeg",
        ".jpg",
        ".png",
        ".sgi",
        ".svg",
        ".tif",
        ".tiff",
        ".webp",
    }
)
IMAGE_ABSTRACT_PLACEHOLDERS = frozenset(
    {"Image summary generation failed", "SVG image (format not supported by VLM)"}
)
GENERIC_IMAGE_TITLES = frozenset({"image summary", "summary", "图片摘要", "图像摘要"})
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


def is_image(uri: str) -> bool:
    return PurePosixPath(uri).suffix.lower() in IMAGE_EXTENSIONS


def list_sources(directory: str) -> list[str]:
    """Return Markdown and image URIs under a directory, including hidden ones."""
    listing = ov(
        "ls", directory, "--recursive", "--all", "--simple", "-n", str(MAX_LISTED), required=True
    )
    return [
        line.strip()
        for line in listing.splitlines()
        if line.strip().endswith(".md") or is_image(line.strip())
    ]


def read_abstract(uri: str) -> str:
    """Return a file's stored index abstract, distinguishing absence from request failures."""
    result = subprocess.run(
        ["ov", "--output", "json", "abstract", uri],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "").strip()
        try:
            error = json.loads(detail).get("error") or {}
        except json.JSONDecodeError:
            error = {}
        if error.get("code") == "NOT_FOUND" and (error.get("details") or {}).get("type") == "index":
            return ""
        if error.get("code") == "INVALID_ARGUMENT" and "abstract is not supported for namespace" in (
            error.get("message") or ""
        ):
            return ""
        raise RuntimeError(f"ov abstract failed for {uri}: {detail}")
    try:
        payload = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise RuntimeError(f"ov abstract returned invalid JSON for {uri}") from error
    if isinstance(payload, str):
        return payload
    abstract = payload.get("result") if isinstance(payload, dict) else None
    return abstract if isinstance(abstract, str) else ""


def image_evidence(document: str, uri: str, abstract: str) -> str:
    return (
        "Source type: VLM image abstract\n"
        f"Parent document: {document}\n"
        f"Image URI: {uri}\n\n"
        f"{abstract}"
    )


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
            for uri in list_sources(root):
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
        abstracts = {}
        usable_members = []
        for member in members:
            if not is_image(member):
                usable_members.append(member)
                continue
            try:
                abstract = read_abstract(member)
            except RuntimeError as error:
                print(f"plan_pages: {error}", file=sys.stderr)
                return 1
            summary = abstract.strip()
            if (
                not summary
                or summary in IMAGE_ABSTRACT_PLACEHOLDERS
                or summary.startswith("Unsupported image format:")
            ):
                print(f"plan_pages: skipped image without abstract: {member}", file=sys.stderr)
                continue
            abstracts[member] = abstract
            usable_members.append(member)
        members = usable_members
        if not members:
            continue

        summary = ""
        if not (len(members) == 1 and document == members[0]):
            for sidecar in SIDECARS:
                text = read(f"{document}/{sidecar}")
                if text.strip():
                    summary = text
                    break
        text_members = [member for member in members if not is_image(member)]
        first_head = (
            read_head(text_members[0])
            if text_members
            else "".join(abstracts[members[0]].splitlines(keepends=True)[:HEAD_LINES])
        )
        if not summary:
            summary = first_head
        title = title_of(first_head, text_members[0] if text_members else members[0])
        if not first_head.strip():
            title = title_of(summary, members[0])
        if not text_members and title.casefold() in GENERIC_IMAGE_TITLES:
            title = PurePosixPath(members[0]).name.replace("_", " ")
        cited = []
        for position, member in enumerate(members, 1):
            number += 1
            label = title if len(members) == 1 else f"{title} (part {position})"
            entry = {"marker": f"[[s{number}]]", "uri": member, "title": label}
            if is_image(member):
                entry.update(
                    media_kind="image",
                    abstract=image_evidence(document, member, abstracts[member]),
                )
            cited.append(entry)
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
