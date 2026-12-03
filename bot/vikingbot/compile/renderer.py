"""Compile output paths, Markdown validation and pending write operations."""

from __future__ import annotations

import json
import re
import unicodedata
from collections import Counter
from dataclasses import dataclass, field
from typing import Any

import yaml

from openviking.storage.manual_conflicts import conflict_tags_from_content
from openviking.utils.path_safety import sanitize_relative_viking_path
from openviking_cli.exceptions import InvalidArgumentError
from vikingbot.compile.models import COMPILE_STAGING_ROOT

_FRONTMATTER_RE = re.compile(r"\A---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|\Z)", re.DOTALL)
_CONFLICT_BLOCK = re.compile(r"<!--\s*CONFLICTS_CONTENT\b(.*?)-->", re.DOTALL)
_EMPTY_CONFLICTS = re.compile(
    r"<!--[ \t]*CONFLICTS_CONTENT\b[ \t]*\r?\n[ \t]*(?:\[\s*\]|\{\s*\})[ \t]*\r?\n[ \t]*-->",
    re.DOTALL,
)
_FRONTMATTER_START_RE = re.compile(rb"\A---[ \t]*\r?\n")
_FRONTMATTER_END_RE = re.compile(rb"\r?\n---[ \t]*(?:\r?\n|\Z)")
_OKF_TYPE_DECLARATION_RE = re.compile(rb"""(?m)^[ \t]*(?:type|["']type["'])[ \t]*:""")
_SCALAR_LINE_RE = re.compile(r"^([ \t]*[^:#\s][^:#]*?)[ \t]*:[ \t]*(.*)$")
_RESERVED_FILENAMES = frozenset({".abstract.md", ".overview.md", ".relations.json", ".source.json"})
ROOT_INDEX_PATH = "index.md"


@dataclass(slots=True)
class RenderedBundle:
    operations: list[dict[str, Any]] = field(default_factory=list)
    created: list[str] = field(default_factory=list)
    updated: list[str] = field(default_factory=list)
    unchanged: list[str] = field(default_factory=list)
    wiki_uris: list[str] = field(default_factory=list)
    link_count: int = 0
    # Receipt-only skips do not verify the current target bytes for a recovery proof.
    used_publication_receipt: bool = False
    # Targets changed since the worker's read.
    conflicting_uris: set[str] = field(default_factory=set)
    # Deleted outputs count toward task completion only.
    deleted_on_resume: set[str] = field(default_factory=set)


def _format_yaml_frontmatter_error(exc: yaml.YAMLError) -> str:
    problem = getattr(exc, "problem", None)
    context = getattr(exc, "context", None)
    mark = getattr(exc, "problem_mark", None) or getattr(exc, "context_mark", None)
    if context and problem:
        reason = f"{context}: {problem}"
    else:
        reason = problem or context or str(exc).splitlines()[0].strip()
    if mark is not None:
        # match.group(1) starts on line 2 of the Markdown file (after opening "---").
        location = f"line {mark.line + 2}, column {mark.column + 1}"
        return f"{reason} ({location})" if reason else location
    return reason


def _repair_frontmatter_scalars(block: str) -> str:
    """Quote plain scalars that contain ':' so titles like ``Foo: bar`` parse as YAML."""
    lines: list[str] = []
    for line in block.splitlines():
        stripped = line.lstrip()
        if (
            not stripped
            or stripped.startswith("#")
            or stripped.startswith("-")
            or stripped.startswith("?")
        ):
            lines.append(line)
            continue
        match = _SCALAR_LINE_RE.match(line)
        if match is None:
            lines.append(line)
            continue
        key, value = match.group(1), match.group(2)
        if not value or value[0] in "\"'`|>{[":
            lines.append(line)
            continue
        if ":" not in value and value[-1:] not in {"#"}:
            lines.append(line)
            continue
        quoted = yaml.safe_dump(value, allow_unicode=True, default_style='"', width=10_000).strip()
        lines.append(f"{key}: {quoted}")
    return "\n".join(lines)


def _load_okf_frontmatter(path: str, content: bytes) -> tuple[dict[str, Any] | None, str, str]:
    """Return (frontmatter dict or None, body, original text) for OKF Markdown."""
    if not path.casefold().endswith(".md"):
        return None, "", ""
    opening = _FRONTMATTER_START_RE.match(content)
    if opening is None:
        return None, "", ""

    remainder = content[opening.end() :]
    closing = _FRONTMATTER_END_RE.search(remainder)
    raw_frontmatter = remainder[: closing.start()] if closing else remainder
    raw_declares_type = _OKF_TYPE_DECLARATION_RE.search(raw_frontmatter) is not None

    try:
        text = content.decode("utf-8")
    except UnicodeDecodeError as exc:
        if raw_declares_type:
            raise ValueError(f'OKF Markdown file "{path}" must be UTF-8') from exc
        return None, "", ""

    match = _FRONTMATTER_RE.match(text)
    if match is None:
        if raw_declares_type:
            raise ValueError(f'OKF Markdown file "{path}" has unterminated YAML frontmatter')
        return None, "", text

    block = match.group(1)
    body = text[match.end() :]
    try:
        frontmatter = yaml.safe_load(block)
    except yaml.YAMLError:
        repaired = _repair_frontmatter_scalars(block)
        try:
            frontmatter = yaml.safe_load(repaired)
        except yaml.YAMLError as exc:
            if raw_declares_type:
                detail = _format_yaml_frontmatter_error(exc)
                suffix = f": {detail}" if detail else ""
                raise ValueError(
                    f'OKF Markdown file "{path}" has invalid YAML frontmatter{suffix}'
                ) from exc
            return None, body, text
    if not isinstance(frontmatter, dict):
        if raw_declares_type:
            raise ValueError(f'OKF Markdown file "{path}" frontmatter must be a YAML object')
        return None, body, text
    return frontmatter, body, text


def validate_declared_okf_markdown(path: str, content: bytes) -> str | None:
    """Validate a Markdown artifact and return its declared OKF type, if any."""
    frontmatter, _body, _text = _load_okf_frontmatter(path, content)
    if frontmatter is None:
        return None
    if "type" not in frontmatter:
        return None
    if not isinstance(frontmatter["type"], str) or not frontmatter["type"].strip():
        raise ValueError(
            f'OKF Markdown file "{path}" frontmatter field "type" must be a non-empty string'
        )
    return frontmatter["type"].strip()


def normalize_conflict_blocks(content: str) -> str:
    """Return the page with every empty conflict list written as an empty CONFLICTS_CONTENT comment.

    Storage accepts only comma-separated JSON objects inside the comment, so a page that
    states "no records" as ``[]`` or ``{}`` is rewritten to the empty form.
    """
    return _EMPTY_CONFLICTS.sub("<!-- CONFLICTS_CONTENT\n-->", content)


def validate_resource_markdown(path: str, content: bytes) -> str | None:
    """Return why storage refuses a resource page, or None when it stores the page as written."""
    try:
        validate_declared_okf_markdown(path, content)
    except ValueError as exc:
        return str(exc)
    try:
        text = normalize_conflict_blocks(content.decode("utf-8"))
        for match in _CONFLICT_BLOCK.finditer(text):
            if match.group(1).strip().startswith("["):
                return "CONFLICTS_CONTENT holds comma-separated JSON objects with no outer array"
        conflict_tags_from_content(text)
        body = _CONFLICT_BLOCK.sub("", text)
        for number, match in enumerate(_CONFLICT_BLOCK.finditer(text), 1):
            payload = match.group(1).strip()
            if not payload:
                continue
            for record in json.loads("[" + payload + "]"):
                if record.get("state") == "unfixed" and record["match_text"] not in body:
                    return (
                        f"CONFLICTS_CONTENT record {number}: match_text is not a sentence of "
                        "the page body"
                    )
    except (UnicodeDecodeError, InvalidArgumentError) as exc:
        return str(exc) or type(exc).__name__
    return None


def normalize_okf_markdown(path: str, content: bytes) -> bytes:
    """Re-serialize OKF YAML frontmatter with ``yaml.safe_dump``; unchanged when not OKF."""
    frontmatter, body, _text = _load_okf_frontmatter(path, content)
    if frontmatter is None or "type" not in frontmatter:
        return content
    if not isinstance(frontmatter["type"], str) or not frontmatter["type"].strip():
        raise ValueError(
            f'OKF Markdown file "{path}" frontmatter field "type" must be a non-empty string'
        )
    dumped = yaml.safe_dump(
        frontmatter, allow_unicode=True, sort_keys=False, default_flow_style=False
    ).strip()
    return f"---\n{dumped}\n---\n{body}".encode("utf-8")


def validate_relative_file_path(path: str) -> str:
    """Validate an output-relative path, rejecting metadata and internal staging directories."""
    relative = sanitize_relative_viking_path(path).strip("/")
    segments = relative.split("/")
    if (
        not relative
        or any(not segment or segment in {".", ".."} for segment in segments)
        or any(segment.startswith(".") for segment in segments)
    ):
        raise ValueError(f"invalid output file path: {path}")
    if segments[-1].lower() in _RESERVED_FILENAMES:
        raise ValueError(f"reserved output file path: {path}")
    if COMPILE_STAGING_ROOT.casefold() in (segment.casefold() for segment in segments):
        raise ValueError(f"reserved staging directory in output path: {path}")
    return relative


def output_path_key(path: str) -> str:
    """Identify case and Unicode aliases before writing to portable storage."""
    return unicodedata.normalize("NFC", validate_relative_file_path(path)).casefold()


def output_title_key(title: str) -> str:
    """Identify titles that Shuffle groups together regardless of case or punctuation."""
    return " ".join(character for character in title.casefold() if character.isalnum())


def is_root_index(path: str) -> bool:
    """Whether an output path is the root index page, under case and Unicode aliases."""
    return output_path_key(path) == ROOT_INDEX_PATH


def declared_frontmatter(path: str, content: bytes) -> dict[str, Any] | None:
    """Return the YAML frontmatter a Markdown file declares, or None when it declares none."""
    try:
        text = content.decode("utf-8")
    except UnicodeDecodeError:
        return None
    match = _FRONTMATTER_RE.match(text)
    if match is None:
        return None
    try:
        frontmatter = yaml.safe_load(match.group(1))
    except yaml.YAMLError:
        return None
    return frontmatter if isinstance(frontmatter, dict) else None


def _one_line(value: Any) -> str:
    """Collapse whitespace so a frontmatter value takes one line."""
    return " ".join(str(value).split())


def render_root_index(pages: dict[str, tuple[str, str, str]]) -> str:
    """Return the Markdown of a Wiki's root index from its pages.

    pages maps the output-relative path of every active page to its declared
    (type, title, description). Each page appears once, under its type, with its
    exact title and description, so the index depends on the pages alone.
    """
    count_pages = len(pages)
    pages_word = "page" if count_pages == 1 else "pages"
    first_words = Counter(
        (_one_line(title).split() or [""])[0].strip(",:") for _, title, _ in pages.values()
    )
    label, count = first_words.most_common(1)[0]
    subject = label if label and count >= 0.4 * count_pages else "Knowledge"
    title = f"{subject} Wiki"
    scope = f"every page of this Wiki ({count_pages} {pages_word}), grouped by page type"
    lines = [
        "---",
        "type: index",
        f"title: {json.dumps(title, ensure_ascii=False)}",
        "description: " + json.dumps(f"Index of {scope}.", ensure_ascii=False),
        "---",
        f"# {title}",
        "",
        f"This index lists {scope}.",
        "",
    ]
    for page_type in sorted(
        {declared or "page" for declared, _, _ in pages.values()}, key=str.casefold
    ):
        members = sorted(
            (
                (path, page_title, description)
                for path, (declared, page_title, description) in pages.items()
                if (declared or "page") == page_type
            ),
            key=lambda member: (_one_line(member[1]).casefold(), member[0]),
        )
        lines += [f"## {page_type.capitalize()}", ""]
        for path, page_title, description in members:
            # Brackets would end the link text early.
            link_text = re.sub(r"([\[\]])", r"\\\1", _one_line(page_title))
            entry = f"- [{link_text}](<{path}>)"
            if _one_line(description):
                entry += f" — {_one_line(description)}"
            lines.append(entry)
        lines.append("")
    return "\n".join(lines) + "\n<!-- CONFLICTS_CONTENT\n-->\n"


__all__ = [
    "ROOT_INDEX_PATH",
    "RenderedBundle",
    "declared_frontmatter",
    "is_root_index",
    "normalize_conflict_blocks",
    "normalize_okf_markdown",
    "output_path_key",
    "output_title_key",
    "render_root_index",
    "validate_declared_okf_markdown",
    "validate_resource_markdown",
    "validate_relative_file_path",
]
