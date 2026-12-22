# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Aider RepoMap-style skeleton extraction using vendored tags queries."""

import logging
from functools import lru_cache
from pathlib import Path
from typing import Optional

from openviking.observability.log_safety import safe_log_fields, safe_path_for_log
from openviking.parse.parsers.code.ast.process_engine import (
    _configure_tree_sitter_cache_dir,
)

logger = logging.getLogger(__name__)

_QUERY_DIR = Path(__file__).with_name("queries") / "tree-sitter-language-pack"
_TREE_CONTEXT_OMISSION = "⋮"
_TREE_CONTEXT_CODE_PREFIX = "│"

_LANG_ALIASES = {
    "common_lisp": "commonlisp",
    "emacs_lisp": "elisp",
    "objective_caml": "ocaml",
}


def _query_language_name(lang: str) -> str:
    return _LANG_ALIASES.get(lang, lang)


@lru_cache(maxsize=None)
def _load_tag_query(lang: str) -> Optional[str]:
    """Load a maintained tree-sitter tags query for a grep-ast language."""

    query_file = f"{_query_language_name(lang)}-tags.scm"
    query_path = _QUERY_DIR / query_file
    try:
        query_scm = query_path.read_text(encoding="utf-8")
    except FileNotFoundError:
        logger.debug("No maintained tags query", extra=safe_log_fields({"file_type": lang}))
        return None
    except OSError as exc:
        logger.debug("Tags query load failed error_type=%s", type(exc).__name__)
        return None
    return query_scm.strip() or None


def has_tag_query(file_name: str) -> bool:
    """Return whether a maintained tags query exists for this file."""

    try:
        from grep_ast import filename_to_lang

        lang = filename_to_lang(Path(file_name).name or "source.txt")
    except Exception as exc:
        logger.debug(
            "Tags query language detection failed path=%s error_type=%s",
            safe_path_for_log(file_name),
            type(exc).__name__,
        )
        return False
    return bool(lang and _load_tag_query(lang))


def _extract_with_grep_ast(
    file_name: str,
    rel_name: str,
    content: str,
    verbose: bool,
) -> Optional[str]:
    try:
        from grep_ast import TreeContext
    except Exception as exc:
        logger.debug(
            "RepoMap extractor unavailable error_type=%s",
            type(exc).__name__,
        )
        return None

    try:
        _, captures = _query_captures(rel_name, content)
        def_lines = _definition_lines(captures)
        if not def_lines:
            return None

        context = TreeContext(
            rel_name,
            content if content.endswith("\n") else content + "\n",
            color=False,
            line_number=False,
            child_context=False,
            last_line=False,
            margin=0,
            mark_lois=False,
            loi_pad=0,
            show_top_of_file_parent_scope=False,
        )
        context.add_lines_of_interest(def_lines)
        context.add_context()
        rendered = _clean_repromap_rendered(context.format()).strip()
        if not rendered:
            return None

        mode = "verbose" if verbose else "compact"
        return f"# {file_name} [aider-repomap-lite, {mode}]\n\n{rendered}"
    except Exception as exc:
        logger.debug(
            "RepoMap extraction failed path=%s error_type=%s",
            safe_path_for_log(file_name),
            type(exc).__name__,
        )
        return None


def _clean_repromap_rendered(rendered: str) -> str:
    """Remove TreeContext visual gutter before skeleton usefulness checks."""

    lines: list[str] = []
    for line in rendered.splitlines():
        if line.strip() == _TREE_CONTEXT_OMISSION:
            continue
        if line.startswith(_TREE_CONTEXT_CODE_PREFIX):
            line = line[len(_TREE_CONTEXT_CODE_PREFIX) :]
        lines.append(line.rstrip())
    return "\n".join(lines)


def _query_captures(rel_name: str, content: str):
    from grep_ast import filename_to_lang
    from grep_ast.tsl import get_parser

    lang = filename_to_lang(rel_name)
    if not lang:
        raise ValueError(f"unsupported file language: {rel_name}")
    query_scm = _load_tag_query(lang)
    if not query_scm:
        raise ValueError(f"missing tags query for language: {lang}")

    query_lang = _query_language_name(lang)
    _configure_tree_sitter_cache_dir()
    # get_parser() downloads with the GIL held in the native extension, which
    # would freeze the whole process even inside asyncio.to_thread. prefetch()
    # performs the same on-demand download without holding the GIL, so run it
    # first in this worker thread. Do not swallow failures: the caller
    # (_extract_with_grep_ast) catches and falls back to LLM, and catching here
    # would make get_parser() retry the same download a second time.
    from tree_sitter_language_pack import prefetch

    prefetch([query_lang])
    parser = get_parser(query_lang)
    tree = parser.parse(content.encode("utf-8"))
    query = _compile_tag_query(query_lang, query_scm)
    if hasattr(query, "captures"):
        captures = query.captures(tree.root_node)
    else:
        from tree_sitter import QueryCursor

        captures = QueryCursor(query).captures(tree.root_node)
    return lang, captures


@lru_cache(maxsize=None)
def _compile_tag_query(query_lang: str, query_scm: str):
    """Compile a tags query once per language; compilation dominates small files."""

    from grep_ast.tsl import get_language

    language = get_language(query_lang)
    if hasattr(language, "query"):
        # tree-sitter <= 0.24
        return language.query(query_scm)
    # tree-sitter >= 0.25 moved query construction to Query.
    from tree_sitter import Query

    return Query(language, query_scm)


def _definition_lines(captures) -> list[int]:
    lines: set[int] = set()
    if isinstance(captures, dict):
        for tag, nodes in captures.items():
            if str(tag).startswith("name.definition."):
                lines.update(node.start_point[0] for node in nodes)
        return sorted(lines)

    for node, tag in captures:
        if str(tag).startswith("name.definition."):
            lines.add(node.start_point[0])
    return sorted(lines)
