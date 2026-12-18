"""Source citations a worker writes as short markers.

A worker names a source by its number in the assignment, as ``[[s3]]``, instead of copying
its long URI. The Skill's script turns markers into links and writes the page's Sources list;
the pipeline numbers the sources, hands each worker its catalog and checks that no marker is
left. A single agent that runs the whole compile runs the same script, so the marker format
is defined here and used by both.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

MARKER = re.compile(r"\[\[\s*s(\d+)\s*\]\]")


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


def to_markers(text: str, sources: dict[int, Source]) -> str:
    """Return the page with its source links written as markers.

    A link to a known source becomes the marker of that source, so a worker that merges
    pages copies short markers instead of long URIs. Links to other targets stay as written.
    """
    by_uri = {source.uri: source for source in sources.values()}
    link = re.compile(r"\[([^\]\n]*)\]\((viking://[^\s)\]>]+)\)")

    def replace(match: re.Match) -> str:
        source = by_uri.get(match.group(2).rstrip(".,;:"))
        return marker(source.number) if source else match.group(0)

    return link.sub(replace, text)


__all__ = [
    "MARKER",
    "Source",
    "cited_numbers",
    "marker",
    "to_markers",
    "sources_of",
]
