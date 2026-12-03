# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Lexical recall helpers for retrieval queries that carry no vector signal.

Local vector recall has no lexical arm: ``LocalCollection.search_by_keywords``
raises :class:`NotImplementedError`, and only the remote VikingDB backends index
for keyword search. A query made mostly of symbols -- a file path, a filename, a
command, a commit hash -- therefore has almost no embedding signal, and a
vector-only answer returns unrelated neighbours that happen to score in the
middle band. Measured on a 2,400-memory store: the best semantic hit for
``dauto/core/server/static`` was an unrelated document at 0.73, while ``grep``
found the two documents that literally contain the path in 258 ms.

This module holds the pure parts of the fallback so they can be unit-tested
without a store: which tokens are worth a lexical pass, how to escape them for a
glob, and the score bands that keep an exact match from outranking a correct
semantic one.
"""

from __future__ import annotations

import re
from typing import List

# Below this best-semantic score a query is treated as "vector recall failed" and
# gets a lexical pass. Measured wrong semantic hits sit at 0.43-0.78 while correct
# ones land at 0.92-1.0, so the threshold separates the two populations.
LEXICAL_TRIGGER_SCORE: float = 0.85

# A record whose *name* carries the token is about that thing: comparable to a
# correct semantic hit.
LEXICAL_NAME_HIT_SCORE: float = 0.96

# A record that only mentions the token in its body merely references it: must
# stay below a correct semantic hit, or a passing mention would outrank the
# memory the query is actually after.
LEXICAL_BODY_HIT_SCORE: float = 0.88

# Cap on tokens per query: one is normally enough, three keeps a path plus a
# filename plus a version from exploding into many greps.
LEXICAL_MAX_TERMS: int = 3

# Depth for the body grep. A memory file such as
# ``memories/events/2026/11/04/note.md`` sits five levels below the target directory,
# so a shallow depth matches nothing and the arm silently returns no hits.
LEXICAL_GREP_DEPTH: int = 10

# Match-reason tag for records that came from the lexical pass rather than the
# vector index.
LEXICAL_MATCH_REASON: str = "lexical-exact"

_SPLIT_RE = re.compile("[\\s，。、；：！？（）()\\[\\]「」【】]+")
_DIGIT_RUN_RE = re.compile("[0-9]{4,}")
_QUOTES = "`'\"“”‘’"


def symbolic_terms(query: str) -> List[str]:
    """Return the symbol-like tokens of ``query``.

    A query is worth a lexical pass only when it carries tokens an embedder
    cannot place: separators, a file extension, an underscore, a long digit run,
    or a single unspaced ASCII token such as ``terminals.js``. A natural-language
    query yields an empty list here, so it never triggers the fallback.

    Args:
        query: The raw user query.

    Returns:
        Up to :data:`LEXICAL_MAX_TERMS` tokens, in query order.
    """
    if not query:
        return []
    terms: List[str] = []
    for token in _SPLIT_RE.split(query.strip()):
        stripped = token.strip(_QUOTES)
        if not stripped or len(stripped) < 5:
            continue
        # A bare ASCII word is deliberately NOT symbolic: "asyncio" or
        # "Kubernetes" carry real semantic signal, and treating them as lexical
        # tokens made ordinary English queries score an unrelated file at the
        # body-hit band (measured regression on a live store). Symbols are the
        # things an embedder cannot place: separators, a file extension, an
        # underscore identifier, or a long digit run.
        looks_symbolic = (
            "/" in stripped
            or "\\" in stripped
            or "_" in stripped
            or "." in stripped
            or _DIGIT_RUN_RE.search(stripped) is not None
        )
        if looks_symbolic:
            terms.append(stripped)
        if len(terms) >= LEXICAL_MAX_TERMS:
            break
    return terms


def glob_escape(term: str) -> str:
    """Escape glob metacharacters so a filename token is matched literally."""
    out = []
    for ch in term:
        out.append("[" + ch + "]" if ch in "*?[]" else ch)
    return "".join(out)


def glob_pattern(term: str) -> str:
    """Glob pattern matching any filename that contains ``term``."""
    return "**/*" + glob_escape(term) + "*"


def score_for_hit(name_hit: bool) -> float:
    """Score band for a lexical hit."""
    return LEXICAL_NAME_HIT_SCORE if name_hit else LEXICAL_BODY_HIT_SCORE


__all__ = [
    "LEXICAL_BODY_HIT_SCORE",
    "LEXICAL_GREP_DEPTH",
    "LEXICAL_MATCH_REASON",
    "LEXICAL_MAX_TERMS",
    "LEXICAL_NAME_HIT_SCORE",
    "LEXICAL_TRIGGER_SCORE",
    "glob_escape",
    "glob_pattern",
    "score_for_hit",
    "symbolic_terms",
]
