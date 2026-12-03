"""Compile output paths, Markdown validation and pending write operations."""

from __future__ import annotations

import json
import re
import unicodedata
from collections import Counter
from dataclasses import dataclass, field
from difflib import SequenceMatcher
from typing import Any

import yaml

from openviking.storage.manual_conflicts import conflict_tags_from_content
from openviking.utils.path_safety import sanitize_relative_viking_path
from openviking_cli.exceptions import InvalidArgumentError
from vikingbot.compile.models import COMPILE_STAGING_ROOT

_FRONTMATTER_RE = re.compile(r"\A---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|\Z)", re.DOTALL)
_CONFLICT_BLOCK = re.compile(r"<!--\s*CONFLICTS_CONTENT\b(.*?)-->", re.DOTALL)
_CONFLICT_BLOCK_PARTS = re.compile(r"(<!--\s*CONFLICTS_CONTENT\b)(.*?)(-->)", re.DOTALL)
_CITATION_TOKEN = re.compile(r"\[\[s\d+\]\]|\[\d+\]\(viking://[^)\r\n]+\)")
_SOURCES_SECTION = re.compile(r"\r?\n##[ \t]+Sources[ \t]*(?:\r?\n.*|\Z)", re.DOTALL)
_ANCHOR_MARKS = frozenset("*_`~")
_PUNCTUATION_BEFORE_SPACE = frozenset(".,;:!?，。；：！？）)]")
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


def _content_body(body: str) -> str:
    """Return the Markdown body without YAML frontmatter or trailing Sources list."""
    without_fm = _FRONTMATTER_RE.sub("", body, count=1)
    return _SOURCES_SECTION.sub("", without_fm)


def _normalize_anchor(text: str) -> tuple[str, list[int]]:
    """Return comparable text and the source index of each kept character.

    Citations and Markdown emphasis differ between a model's sentence and the body that
    carries it; whitespace and punctuation spacing are normalized for comparison only.
    """
    skipped = [(match.start(), match.end()) for match in _CITATION_TOKEN.finditer(text)]
    chars: list[str] = []
    positions: list[int] = []
    index = cursor = 0
    while index < len(text):
        if cursor < len(skipped) and index == skipped[cursor][0]:
            index = skipped[cursor][1]
            cursor += 1
            continue
        ch = text[index]
        if ch in _ANCHOR_MARKS:
            index += 1
            continue
        if ch.isspace():
            if chars and chars[-1] != " ":
                chars.append(" ")
                positions.append(index)
            index += 1
            continue
        if ch in _PUNCTUATION_BEFORE_SPACE and chars and chars[-1] == " ":
            chars.pop()
            positions.pop()
        chars.append(ch)
        positions.append(index)
        index += 1
    if chars and chars[-1] == " ":
        chars.pop()
        positions.pop()
    return "".join(chars), positions


def _best_body_line(body: str, wanted: str) -> tuple[float, str]:
    best_ratio, best_line = 0.0, ""
    for line in _content_body(body).splitlines():
        candidate = line.strip()
        if not candidate:
            continue
        ratio = SequenceMatcher(None, wanted, _normalize_anchor(candidate)[0]).ratio()
        if ratio > best_ratio:
            best_ratio, best_line = ratio, candidate
    return best_ratio, best_line


def _conflict_anchor(body: str, match_text: str) -> str | None:
    """Return the exact body text a conflict sentence names, or None when it cannot be found."""
    if match_text in body:
        return match_text
    wanted, _ = _normalize_anchor(match_text)
    if not wanted:
        return None
    content = _content_body(body)
    normalized, positions = _normalize_anchor(content)
    found = normalized.find(wanted)
    if found >= 0:
        return content[positions[found] : positions[found + len(wanted) - 1] + 1]
    return None


def repair_conflict_anchors(text: str, *, drop_unmatched: bool = False) -> str:
    """Point each unfixed conflict's match_text at the exact sentence of the body.

    A model copies a body sentence into match_text imperfectly: emphasis, citations or
    whitespace may differ, and a merge may reword the sentence. This locates the sentence
    the record means and writes its exact body text, so validation and later manual
    resolution share one anchor. Records that cannot be located stay for validation to
    report, or are dropped when ``drop_unmatched`` is set.
    """
    blocks = list(_CONFLICT_BLOCK_PARTS.finditer(text))
    if not blocks:
        return text
    body = _CONFLICT_BLOCK.sub("", text)
    pieces, last, changed_any = [], 0, False
    for match in blocks:
        payload = match.group(2)
        stripped = payload.strip()
        if not stripped:
            continue
        try:
            records = json.loads("[" + stripped + "]")
        except ValueError:
            continue
        if not isinstance(records, list):
            continue
        changed, kept = False, []
        for record in records:
            if (
                isinstance(record, dict)
                and record.get("state") == "unfixed"
                and isinstance(record.get("match_text"), str)
                and record["match_text"]
            ):
                anchor = _conflict_anchor(body, record["match_text"])
                if anchor is None:
                    if drop_unmatched:
                        changed = True
                        continue
                elif anchor != record["match_text"]:
                    record = {**record, "match_text": anchor}
                    changed = True
            kept.append(record)
        if not changed:
            continue
        if not kept:
            new_payload = "\n"
        else:
            lead = payload[: len(payload) - len(payload.lstrip())]
            trail = payload[len(payload.rstrip()) :]
            new_payload = (
                lead + ",\n".join(json.dumps(item, ensure_ascii=False) for item in kept) + trail
            )
        pieces += [text[last : match.start(2)], new_payload]
        last = match.end(2)
        changed_any = True
    if not changed_any:
        return text
    pieces.append(text[last:])
    return "".join(pieces)


def normalize_resource_markdown(text: str, *, drop_unmatched: bool = False) -> str:
    """Repair conflict anchors and normalize empty conflict blocks in one pass."""
    return normalize_conflict_blocks(repair_conflict_anchors(text, drop_unmatched=drop_unmatched))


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
                    _, closest = _best_body_line(body, _normalize_anchor(record["match_text"])[0])
                    hint = f"; closest body text: {closest[:200]}" if closest else ""
                    return (
                        f"CONFLICTS_CONTENT record {number}: match_text is not a sentence of "
                        f"the page body{hint}"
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


def render_root_index(pages: dict[str, tuple[str, str, str]], *, by_directory: bool = False) -> str:
    """Return the Markdown of a Wiki's root index from its pages.

    pages maps the output-relative path of every active page to its declared
    (group, title, description). Each page appears once under its group, with its
    exact title and description, so the index depends on the pages alone. The group
    is the page's directory when pages live in subdirectories, otherwise its type.
    """
    count_pages = len(pages)
    pages_word = "page" if count_pages == 1 else "pages"
    first_words = Counter(
        (_one_line(title).split() or [""])[0].strip(",:") for _, title, _ in pages.values()
    )
    label, count = first_words.most_common(1)[0]
    subject = label if label and count >= 0.4 * count_pages else "Knowledge"
    title = f"{subject} Wiki"
    grouping = "directory" if by_directory else "page type"
    scope = f"every page of this Wiki ({count_pages} {pages_word}), grouped by {grouping}"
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

    def _group_of(path: str, declared: str) -> str:
        return (path.rpartition("/")[0] or "page") if by_directory else (declared or "page")

    for group in sorted(
        {_group_of(path, declared) for path, (declared, _, _) in pages.items()},
        key=str.casefold,
    ):
        members = sorted(
            (
                (path, page_title, description)
                for path, (declared, page_title, description) in pages.items()
                if _group_of(path, declared) == group
            ),
            key=lambda member: (_one_line(member[1]).casefold(), member[0]),
        )
        lines += [f"## {group if by_directory else group.capitalize()}", ""]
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
    "normalize_resource_markdown",
    "output_path_key",
    "output_title_key",
    "render_root_index",
    "repair_conflict_anchors",
    "validate_declared_okf_markdown",
    "validate_resource_markdown",
    "validate_relative_file_path",
]
