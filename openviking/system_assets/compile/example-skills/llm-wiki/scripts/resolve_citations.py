#!/usr/bin/env python3
"""Turn the source markers of a Wiki page into links and write its Sources list.

Usage: python3 resolve_citations.py <page.md> <sources.json> [--out <resolved.md>]

sources.json is the output of plan_pages.py. A page cites a source with its marker, such as
"[[s3]]". Each marker becomes a short numbered link, "[3](viking://...)", whose number is the
source's position in the Sources section. That section is rebuilt from the citations the body
keeps, before the trailing CONFLICTS_CONTENT comment. A marker that names no source is an error. Without --out the page is overwritten.
"""

import argparse
import json
import re
import sys
from pathlib import Path

MARKER = re.compile(r"\[\[\s*s(\d+)\s*\]\]")
HEADING = re.compile(r"^## (?:Sources|来源)[ \t]*\r?$", re.M)
SECTION_END = re.compile(r"^(?:## |<!--)", re.M)
CONFLICT_COMMENT = re.compile(r"<!--[ \t]*CONFLICTS_CONTENT\b")
LINK = re.compile(r"\[([^\]\n]*)\]\((viking://[^\s)\]>]+)\)")


def label_of(title: str, uri: str) -> str:
    """Return the link text of a source: its title, else its file name."""
    return title or uri.rsplit("/", 1)[-1].removesuffix(".md")


def with_sources_list(text: str, sources: dict[int, dict]) -> str:
    """Return the page with a Sources section listing the sources its body cites."""
    conflict = CONFLICT_COMMENT.search(text)
    cut = conflict.start() if conflict else len(text)
    body, tail = text[:cut].rstrip(), text[cut:]
    heading = HEADING.search(body)
    if heading:
        end = SECTION_END.search(body, heading.end())
        body = body[: heading.start()].rstrip() + ("\n\n" + body[end.start() :] if end else "")
    numbers = []
    for number in (int(value) for value in MARKER.findall(body)):
        if number in sources and number not in numbers:
            numbers.append(number)
    by_uri = {source["uri"]: number for number, source in sources.items()}
    for uri in re.findall(r"viking://[^\s)\]>\"]+", body):
        number = by_uri.get(uri.rstrip(".,;:"))
        if number is not None and number not in numbers:
            numbers.append(number)
    lines = [
        f"- [{label_of(sources[n]['title'], sources[n]['uri'])}]({sources[n]['uri']})"
        for n in numbers
    ]
    if not lines:
        return text if not heading else body + ("\n\n" + tail if tail else "")
    return body + "\n\n## Sources\n\n" + "\n".join(lines) + "\n" + ("\n" + tail if tail else "")


def resolve(text: str, sources: dict[int, dict]) -> str:
    """Return the page with each marker replaced by its source's number in the Sources list.

    The body then cites a source as "[3](viking://...)", and each URI is written in full once,
    in the Sources list.
    """
    unknown = []
    text = with_sources_list(text, sources)
    body = text.split("\n## Sources", 1)[0]
    order = []
    for number in (int(value) for value in MARKER.findall(body)):
        if number not in order:
            order.append(number)
    position = {number: index for index, number in enumerate(order, 1)}

    def replace(match: re.Match) -> str:
        source = sources.get(int(match.group(1)))
        if source is None:
            unknown.append(match.group(0))
            return match.group(0)
        return f"[{position[int(match.group(1))]}]({source['uri']})"

    page = MARKER.sub(replace, text)
    if unknown:
        raise ValueError(
            "unknown source markers: "
            + ", ".join(dict.fromkeys(unknown))
            + "; cite a source by a marker from plan_pages.py"
        )
    return page


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("page")
    parser.add_argument("sources")
    parser.add_argument("--out", help="write the resolved page here instead of in place")
    args = parser.parse_args()
    catalog = json.loads(Path(args.sources).read_text(encoding="utf-8"))
    sources = {}
    for document in catalog["documents"]:
        for entry in document.get("files", []):
            match = MARKER.fullmatch(entry["marker"])
            if match:
                sources[int(match.group(1))] = {
                    "uri": entry["uri"],
                    "title": entry.get("title", ""),
                }
    page = Path(args.page)
    try:
        resolved = resolve(page.read_text(encoding="utf-8"), sources)
    except ValueError as error:
        print(f"resolve_citations: {error}", file=sys.stderr)
        return 1
    Path(args.out or args.page).write_text(resolved, encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
