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
SOURCE_ITEM = re.compile(
    r"^(?:- |\d+\. )\[([^\]\n]*)\]\((viking://[^)\r\n]+)\)(?:[ \t]+([^\r\n]+?))?[ \t]*$", re.M
)
NUMBERED_LINK = re.compile(r"\[(\d+)\]\((viking://[^)\r\n]+)\)")
BARE_URI = re.compile(r"viking://[^\s)\]>\"]+")
CONFLICT_BLOCK = re.compile(r"(<!--\s*CONFLICTS_CONTENT\b)(.*?)(-->)", re.DOTALL)
JSON_WS = re.compile(r"[ \t\r\n]*")


def _canonical_uri(uri: str) -> str:
    return uri.replace("%20", " ").replace("%28", "(").replace("%29", ")")


def _encode_uri(uri: str) -> str:
    return uri.replace(" ", "%20").replace("(", "%28").replace(")", "%29")


def label_of(title: str, uri: str) -> str:
    """Return the link text of a source: its title, else its file name."""
    return title or uri.rsplit("/", 1)[-1].removesuffix(".md")


def _split_conflict_tail(text: str) -> tuple[str, str]:
    conflict = CONFLICT_COMMENT.search(text)
    if conflict is None:
        return text.rstrip(), ""
    return text[: conflict.start()].rstrip(), text[conflict.start() :]


def _extract_sources_section(body: str) -> tuple[str, dict[str, str], bool]:
    heading = HEADING.search(body)
    if heading is None:
        return body, {}, False
    end = SECTION_END.search(body, heading.end())
    section = body[heading.end() : end.start() if end else len(body)]
    existing_titles: dict[str, str] = {}
    for match in SOURCE_ITEM.finditer(section):
        title = match.group(1)
        uri = _canonical_uri(match.group(2).rstrip(".,;:"))
        existing_titles.setdefault(uri, title)
    cleaned = body[: heading.start()].rstrip()
    if end is not None:
        cleaned = (cleaned + "\n\n" if cleaned else "") + body[end.start() :]
    return cleaned, existing_titles, True


def _source_numbers(body: str) -> dict[str, int]:
    """Return the citation number each URI has in the body's numbered links."""
    numbers: dict[str, int] = {}
    for match in NUMBERED_LINK.finditer(body):
        numbers.setdefault(_canonical_uri(match.group(2).rstrip(".,;:")), int(match.group(1)))
    return numbers


def _ordered_cited_uris(
    body: str, known: set[str], existing_titles: dict[str, str], include_unknown_numbered: bool
) -> list[str]:
    """Return cited source URIs in citation-number order, then bare links in body order."""
    numbered: dict[int, str] = {}
    extra: list[str] = []
    for match in NUMBERED_LINK.finditer(body):
        uri = _canonical_uri(match.group(2).rstrip(".,;:"))
        if not include_unknown_numbered and uri not in known and uri not in existing_titles:
            continue
        number = int(match.group(1))
        if number not in numbered:
            numbered[number] = uri
        elif uri not in numbered.values() and uri not in extra:
            extra.append(uri)
    ordered = list(dict.fromkeys(numbered[number] for number in sorted(numbered)))
    ordered.extend(uri for uri in extra if uri not in ordered)
    for uri in BARE_URI.findall(body):
        cleaned = _canonical_uri(uri.rstrip(".,;:"))
        if (cleaned in known or cleaned in existing_titles) and cleaned not in ordered:
            ordered.append(cleaned)
    ordered.extend(uri for uri in existing_titles if uri not in ordered)
    return ordered


def with_sources_list(
    text: str, sources: dict[int, dict], *, include_unknown_numbered: bool = False
) -> str:
    """Return the page with a Sources section listing the sources its body cites."""
    body, tail = _split_conflict_tail(text)
    body, existing_titles, had_heading = _extract_sources_section(body)
    numbers = _source_numbers(body + "\n" + tail)

    def rewrite_link(match: re.Match) -> str:
        uri = _canonical_uri(match.group(2).rstrip(".,;:"))
        num = numbers.get(uri)
        return f"[{num}]({_encode_uri(match.group(2))})" if num is not None else match.group(0)

    body = NUMBERED_LINK.sub(rewrite_link, body)
    tail = NUMBERED_LINK.sub(rewrite_link, tail)
    by_uri = {_canonical_uri(source["uri"]): source for source in sources.values()}
    cited_uris = _ordered_cited_uris(body, set(by_uri), existing_titles, include_unknown_numbered)
    for number in (int(value) for value in MARKER.findall(body)):
        if number in sources:
            uri = _canonical_uri(sources[number]["uri"])
            if uri not in cited_uris:
                cited_uris.append(uri)

    lines = []
    for position, uri in enumerate(cited_uris, 1):
        source = by_uri.get(uri)
        title = (source.get("title", "") if source else "") or existing_titles.get(uri, "")
        number = numbers.get(uri, position)
        lines.append(f"{number}. [{label_of(title, uri)}]({_encode_uri(uri)})")
    if not lines:
        return text if not had_heading else body + ("\n\n" + tail if tail else "\n")
    return body + "\n\n## Sources\n\n" + "\n".join(lines) + "\n" + ("\n" + tail if tail else "")


def _rewrite_conflicts(tail: str, replace) -> str:
    """Rewrite source markers in conflict records using the body's links."""
    if not tail or not MARKER.search(tail):
        return tail

    def rewrite(match: re.Match) -> str:
        prefix, payload, suffix = match.groups()
        start = JSON_WS.match(payload).end()
        if start == len(payload):
            return match.group(0)
        decoder = json.JSONDecoder()
        records = []
        changed = False
        position = start
        last_end = start
        while position < len(payload):
            try:
                record, end = decoder.raw_decode(payload, position)
            except ValueError:
                return match.group(0)
            raw = payload[position:end]
            if isinstance(record, dict):
                updated = {}
                record_changed = False
                for key, value in record.items():
                    if isinstance(value, str):
                        text = MARKER.sub(replace, value)
                        if text != value:
                            record_changed = True
                        updated[key] = text
                    else:
                        updated[key] = value
                if record_changed:
                    raw = json.dumps(updated, ensure_ascii=False)
                    changed = True
            records.append(raw)
            last_end = end
            position = JSON_WS.match(payload, end).end()
            if position == len(payload):
                break
            if payload[position] != ",":
                return match.group(0)
            position = JSON_WS.match(payload, position + 1).end()
            if position == len(payload):
                return match.group(0)
        if not changed:
            return match.group(0)
        return prefix + payload[:start] + ",\n".join(records) + payload[last_end:] + suffix

    return CONFLICT_BLOCK.sub(rewrite, tail)


def resolve(text: str, sources: dict[int, dict]) -> str:
    """Return the page with each marker replaced by its source's number in the Sources list.

    The body then cites a source as "[3](viking://...)", and each URI is written in full once,
    in the Sources list. Markers in trailing CONFLICTS_CONTENT records are replaced too.
    Preserves retained citations on incremental updates.
    """
    body, tail = _split_conflict_tail(text)
    body, existing_titles, had_heading = _extract_sources_section(body)

    by_uri = {_canonical_uri(source["uri"]): source for source in sources.values()}
    uri_to_num: dict[str, int] = {}
    used_nums: set[int] = set()
    for match in NUMBERED_LINK.finditer(body + "\n" + tail):
        num = int(match.group(1))
        uri = _canonical_uri(match.group(2).rstrip(".,;:"))
        uri_to_num.setdefault(uri, num)
        used_nums.add(num)

    unknown = []
    next_num = max(used_nums, default=0)
    for match in MARKER.finditer(body + "\n" + tail):
        number = int(match.group(1))
        source = sources.get(number)
        if source is None:
            unknown.append(match.group(0))
            continue
        uri = _canonical_uri(source["uri"])
        if uri not in uri_to_num:
            next_num += 1
            uri_to_num[uri] = next_num
            used_nums.add(next_num)
    if unknown:
        raise ValueError(
            "unknown source markers: "
            + ", ".join(dict.fromkeys(unknown))
            + "; cite a source by a marker from plan_pages.py"
        )

    def replace(match: re.Match) -> str:
        source = sources[int(match.group(1))]
        return f"[{uri_to_num[_canonical_uri(source['uri'])]}]({_encode_uri(source['uri'])})"

    body = MARKER.sub(replace, body)
    tail = _rewrite_conflicts(tail, replace)
    cited_uris = _ordered_cited_uris(body, set(by_uri), existing_titles, False)
    for match in NUMBERED_LINK.finditer(tail):
        uri = _canonical_uri(match.group(2).rstrip(".,;:"))
        if (uri in by_uri or uri in existing_titles) and uri not in cited_uris:
            cited_uris.append(uri)

    def rewrite_link(match: re.Match) -> str:
        uri = _canonical_uri(match.group(2).rstrip(".,;:"))
        num = uri_to_num.get(uri)
        return f"[{num}]({_encode_uri(match.group(2))})" if num is not None else match.group(0)

    body = NUMBERED_LINK.sub(rewrite_link, body)
    tail = NUMBERED_LINK.sub(rewrite_link, tail)
    lines = []
    for position, uri in enumerate(cited_uris, 1):
        source = by_uri.get(uri)
        title = (source.get("title", "") if source else "") or existing_titles.get(uri, "")
        number = uri_to_num.get(uri, position)
        lines.append(f"{number}. [{label_of(title, uri)}]({_encode_uri(uri)})")
    if not lines:
        return body + ("\n\n" + tail if tail else ("\n" if had_heading else ""))
    return body + "\n\n## Sources\n\n" + "\n".join(lines) + "\n" + ("\n" + tail if tail else "")


def normalize_sources(text: str) -> str:
    """Return the page with its Sources list ordered to match its body citation numbers."""
    body, _ = _split_conflict_tail(text)
    body, _, _ = _extract_sources_section(body)
    if not NUMBERED_LINK.search(body):
        return text
    return with_sources_list(text, {}, include_unknown_numbered=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("page")
    parser.add_argument("sources")
    parser.add_argument("--out", help="write the resolved page here instead of in place")
    args = parser.parse_args()
    catalog = json.loads(Path(args.sources).read_text(encoding="utf-8"))
    sources = {}
    for document in catalog["documents"]:
        doc_uri = document.get("id")
        doc_title = document.get("title", "")
        for entry in document.get("files", []):
            match = MARKER.fullmatch(entry["marker"])
            if match:
                sources.setdefault(
                    int(match.group(1)),
                    {
                        "uri": doc_uri or entry["uri"],
                        "title": doc_title or entry.get("title", ""),
                    },
                )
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
