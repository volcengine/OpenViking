"""Source citations a worker writes as short markers.

A worker names a source by its number in the assignment, as ``[[s3]]``, instead of copying
its long URI. The pipeline numbers the sources, resolves markers into links in-process, and
rebuilds the page's Sources list while keeping trailing conflict comments and retained
incremental citations intact.
"""

from __future__ import annotations

import json
import posixpath
import re
from collections.abc import Iterable
from dataclasses import dataclass

MARKER = re.compile(r"\[\[\s*s(\d+)\s*\]\]")
HEADING = re.compile(r"^## (?:Sources|来源)[ \t]*\r?$", re.M)
SECTION_END = re.compile(r"^(?:## |<!--)", re.M)
CONFLICT_COMMENT = re.compile(r"<!--[ \t]*CONFLICTS_CONTENT\b")
_SOURCE_ITEM = re.compile(r"^(?:- |\d+\. )\[([^\]\n]*)\]\((viking://[^\r\n]+)\)[ \t]*$", re.M)
_NUMBERED_LINK = re.compile(r"\[(\d+)\]\((viking://[^)\r\n]+)\)")
_BARE_URI = re.compile(r"viking://[^\s)\]>\"]+")
_LINK_DEST = re.compile(r"\]\(\s*<?([^)\r\n>]+?)>?(?:\s+[\"'][^\"']*[\"'])?\s*\)")
_CONFLICT_BLOCK = re.compile(r"(<!--\s*CONFLICTS_CONTENT\b)(.*?)(-->)", re.DOTALL)
_JSON_WS = re.compile(r"[ \t\r\n]*")


@dataclass(frozen=True)
class Source:
    """One source a worker may cite: its number in the assignment, URI and title."""

    number: int
    uri: str
    title: str


def marker(number: int) -> str:
    """Return the marker that cites source ``number``."""
    return f"[[s{number}]]"


def sources_of(uris: list[str], titles: dict[str, str]) -> dict[str, Source]:
    """Return the sources of an assignment keyed by URI, numbered in assignment order.

    Several ranges of one file share a number, because they cite the same URI.
    """
    sources: dict[str, Source] = {}
    for uri in uris:
        if uri not in sources:
            sources[uri] = Source(len(sources) + 1, uri, titles.get(uri, ""))
    return sources


def cited_numbers(text: str) -> list[int]:
    """Return the source numbers a page cites, in order of first appearance."""
    seen: dict[int, None] = {}
    for number in MARKER.findall(text):
        seen.setdefault(int(number), None)
    return list(seen)


def link_targets(text: str) -> list[str]:
    """Return Markdown link destinations and bare viking URIs in a page."""
    targets: list[str] = []

    def collect(match: re.Match) -> str:
        targets.append(match.group(1).strip().rstrip(".,;:"))
        return " "

    rest = _LINK_DEST.sub(collect, text)
    targets.extend(uri.rstrip(".,;:") for uri in _BARE_URI.findall(rest))
    return [target for target in targets if target]


def cited_uris(text: str) -> set[str]:
    """Return the exact source URIs a page cites as links or bare URIs."""
    return {
        target.split("#", 1)[0].split("?", 1)[0]
        for target in link_targets(text)
        if target.startswith("viking://")
    }


def resolve_source_links(
    text: str, sources: Iterable[str], roots: Iterable[str] = (), *, relative: bool = True
) -> set[str]:
    """Return the source URIs a page cites, mapping unique relative links to source URIs."""
    known = set(sources)
    cited = {uri for uri in cited_uris(text) if uri in known}
    if not relative:
        return cited
    normalized_roots = [root.rstrip("/") for root in roots if root]
    for target in link_targets(text):
        path = target.split("#", 1)[0].split("?", 1)[0]
        if path in cited:
            continue
        if path in known:
            cited.add(path)
            continue
        if not path or "://" in path:
            continue
        relative_path = posixpath.normpath(path.lstrip("/"))
        if relative_path in ("", ".") or relative_path.startswith(".."):
            continue
        candidates = {
            f"{root}/{relative_path}"
            for root in normalized_roots
            if f"{root}/{relative_path}" in known
        }
        if not candidates:
            candidates = {uri for uri in known if uri.endswith("/" + relative_path)}
        if len(candidates) == 1:
            cited.add(candidates.pop())
    return cited


def _label_of(title: str, uri: str) -> str:
    """Return the link text of a source: its title, else its file name."""
    return title or uri.rsplit("/", 1)[-1].removesuffix(".md")


def _split_conflict_tail(text: str) -> tuple[str, str]:
    """Split a page into its body (before trailing CONFLICTS_CONTENT) and conflict trailer."""
    conflict = CONFLICT_COMMENT.search(text)
    if conflict is None:
        return text.rstrip(), ""
    return text[: conflict.start()].rstrip(), text[conflict.start() :]


def _extract_sources_section(body: str) -> tuple[str, dict[str, str], bool]:
    """Remove the Sources section from body and return (cleaned_body, existing_titles, had_heading)."""
    heading = HEADING.search(body)
    if heading is None:
        return body, {}, False
    end = SECTION_END.search(body, heading.end())
    section = body[heading.end() : end.start() if end else len(body)]
    existing_titles: dict[str, str] = {}
    for match in _SOURCE_ITEM.finditer(section):
        title, uri = match.group(1), match.group(2).rstrip(".,;:")
        existing_titles.setdefault(uri, title)
    cleaned = body[: heading.start()].rstrip()
    if end is not None:
        cleaned = (cleaned + "\n\n" if cleaned else "") + body[end.start() :]
    return cleaned, existing_titles, True


def strip_sources_section(text: str) -> str:
    """Remove only the Sources section while preserving trailing CONFLICTS_CONTENT and other sections."""
    body, tail = _split_conflict_tail(text)
    cleaned, _, _ = _extract_sources_section(body)
    if tail:
        return (cleaned + "\n\n" if cleaned else "") + tail
    return cleaned + "\n" if cleaned else ""


def _ordered_cited_uris(body: str, known: set[str], existing_titles: dict[str, str]) -> list[str]:
    """Return cited source URIs in citation-number order, then bare links in body order."""
    numbered: dict[int, str] = {}
    extra: list[str] = []
    for match in _NUMBERED_LINK.finditer(body):
        uri = match.group(2).rstrip(".,;:")
        if uri not in known and uri not in existing_titles:
            continue
        number = int(match.group(1))
        if number not in numbered:
            numbered[number] = uri
        elif uri not in numbered.values() and uri not in extra:
            extra.append(uri)
    ordered = [numbered[number] for number in sorted(numbered)]
    ordered = list(dict.fromkeys(ordered))
    ordered.extend(uri for uri in extra if uri not in ordered)
    for uri in _BARE_URI.findall(body):
        cleaned = uri.rstrip(".,;:")
        if (cleaned in known or cleaned in existing_titles) and cleaned not in ordered:
            ordered.append(cleaned)
    ordered.extend(uri for uri in existing_titles if uri not in ordered)
    return ordered


def _rewrite_conflicts(tail: str, replace) -> str:
    """Rewrite source markers in conflict records using the body's links."""
    if not tail or not MARKER.search(tail):
        return tail

    def rewrite(match: re.Match) -> str:
        prefix, payload, suffix = match.groups()
        start = _JSON_WS.match(payload).end()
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
            position = _JSON_WS.match(payload, end).end()
            if position == len(payload):
                break
            if payload[position] != ",":
                return match.group(0)
            position = _JSON_WS.match(payload, position + 1).end()
            if position == len(payload):
                return match.group(0)
        if not changed:
            return match.group(0)
        return prefix + payload[:start] + ",\n".join(records) + payload[last_end:] + suffix

    return _CONFLICT_BLOCK.sub(rewrite, tail)


def resolve(text: str, sources: dict[int, Source]) -> str:
    """Replace ``[[sN]]`` markers in the page body with numbered links and rebuild Sources.

    Pages without any ``[[sN]]`` marker or numbered ``viking://`` citation are returned
    untouched so custom Skills keep their own layout. Markers in trailing
    ``CONFLICTS_CONTENT`` records are replaced too, preserving existing citations on
    incremental updates.
    """
    if not MARKER.search(text) and not _NUMBERED_LINK.search(text):
        return text
    body, tail = _split_conflict_tail(text)
    body, existing_titles, had_heading = _extract_sources_section(body)

    by_uri = {source.uri: source for source in sources.values()}
    uri_to_num: dict[str, int] = {}
    used_nums: set[int] = set()
    for match in _NUMBERED_LINK.finditer(body):
        num = int(match.group(1))
        uri = match.group(2).rstrip(".,;:")
        uri_to_num.setdefault(uri, num)
        used_nums.add(num)

    unknown: list[str] = []
    next_num = max(used_nums, default=0)
    for match in MARKER.finditer(body + "\n" + tail):
        num = int(match.group(1))
        source = sources.get(num)
        if source is None:
            unknown.append(match.group(0))
            continue
        if source.uri not in uri_to_num:
            next_num += 1
            uri_to_num[source.uri] = next_num
            used_nums.add(next_num)
    if unknown:
        raise ValueError(
            "Unknown source markers: "
            + ", ".join(dict.fromkeys(unknown))
            + ". Cite a source by its number from the assignment."
        )

    def replace(match: re.Match) -> str:
        source = sources[int(match.group(1))]
        return f"[{uri_to_num[source.uri]}]({source.uri})"

    body = MARKER.sub(replace, body)
    tail = _rewrite_conflicts(tail, replace)
    cited_uris = _ordered_cited_uris(body, set(by_uri), existing_titles)
    for match in _NUMBERED_LINK.finditer(tail):
        uri = match.group(2).rstrip(".,;:")
        if (uri in by_uri or uri in existing_titles) and uri not in cited_uris:
            cited_uris.append(uri)

    lines = []
    for position, uri in enumerate(cited_uris, 1):
        source = by_uri.get(uri)
        title = (source.title if source and source.title else "") or existing_titles.get(uri, "")
        number = uri_to_num.get(uri, position)
        lines.append(f"{number}. [{_label_of(title, uri)}]({uri})")

    if not lines:
        if not had_heading:
            return body + ("\n\n" + tail if tail else "\n")
        return body + ("\n\n" + tail if tail else "\n")
    return body + "\n\n## Sources\n\n" + "\n".join(lines) + "\n" + ("\n" + tail if tail else "")


def to_markers(text: str, sources: dict[int, Source]) -> str:
    """Return the page with its source links written as markers.

    A link to a known source becomes the marker of that source, so a worker that merges
    pages copies short markers instead of long URIs. Links to other targets stay as written.
    """
    by_uri = {source.uri: source for source in sources.values()}
    link = re.compile(r"\[([^\]\n]*)\]\((viking://[^)\r\n]+)\)")

    def replace(match: re.Match) -> str:
        source = by_uri.get(match.group(2).rstrip(".,;:"))
        return marker(source.number) if source else match.group(0)

    return link.sub(replace, text)


__all__ = [
    "CONFLICT_COMMENT",
    "HEADING",
    "MARKER",
    "SECTION_END",
    "Source",
    "cited_numbers",
    "cited_uris",
    "link_targets",
    "marker",
    "resolve",
    "resolve_source_links",
    "sources_of",
    "strip_sources_section",
    "to_markers",
]
