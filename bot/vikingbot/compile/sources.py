"""Lossless source ranges prepared in memory for bounded compile assignments."""

from __future__ import annotations

import re
from bisect import bisect_right
from dataclasses import asdict, dataclass
from typing import Iterable
from urllib.parse import urlsplit

from loguru import logger

from openviking.parse.parsers.media.utils import get_media_type, is_degraded_image_summary
from openviking.service.filesystem.service import is_binary_read_error
from openviking.utils.compile_recovery import source_set_digest
from openviking_cli.exceptions import InvalidArgumentError, NotFoundError
from vikingbot.compile.hashing import content_hash
from vikingbot.compile.models import CompileFailure, CompileLimits
from vikingbot.compile.rate_limit import retry_rate_limited

_HEADING = re.compile(r"^ {0,3}(#{1,6})[ \t]+\S")
_FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})")
_FRONTMATTER = re.compile(r"\A---\r?\n.*?\r?\n(?:---|\.\.\.)(?:\r?\n|$)", re.DOTALL)
_TABLE_SEPARATOR = re.compile(r"\s*\|(?:\s*:?-{3,}:?\s*\|)+\s*")

IMAGE_ABSTRACT_REPRESENTATION = "index_abstract"


@dataclass(frozen=True)
class CompileSourceRange:
    """A prepared representation of one source, with separately repeated reading context.

    ``start_char``/``end_char`` are zero-based, half-open Unicode character offsets;
    ``start_line``/``end_line`` are inclusive, one-based line numbers. ``content``
    preserves original source text, including line endings; image abstracts instead carry
    derived VLM-generated text and an ``index_abstract`` representation. ``context`` repeats
    source frontmatter, enclosing headings and a table header when they fit the repeat budget.
    Continuation flags identify cuts inside an oversized line or table row;
    these fragments require their adjacent ranges for complete interpretation.
    """

    uri: str
    start_char: int
    end_char: int
    start_line: int
    end_line: int
    content: str
    context: str = ""
    continues_before: bool = False
    continues_after: bool = False
    representation: str | None = None

    def as_assignment(self) -> dict:
        """Return this range as an assignment payload."""
        return asdict(self)

    @property
    def input_chars(self) -> int:
        """Count source text and repeated context against the batch character budget."""
        return len(self.content) + len(self.context)


class UnsupportedSource(CompileFailure):
    """Input with no Compile reader. Transport, access and decoding failures remain errors."""


_DATA_IMAGE_MD = re.compile(
    r"!\[[^\]]*\]\(data:image/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+\)",
    re.IGNORECASE,
)
_DATA_IMAGE_URI = re.compile(
    r"data:image/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+",
    re.IGNORECASE,
)
_RAW_BASE64_BLOB = re.compile(
    r"(?<![A-Za-z0-9+/=_:-])[A-Za-z0-9+/]{160,}={0,2}(?![A-Za-z0-9+/=_-])"
)
_OMITTED_IMAGE_PLACEHOLDER = "[embedded image omitted]"
_OMITTED_BINARY_PLACEHOLDER = "[embedded binary data omitted]"


def _looks_like_base64_blob(token: str) -> bool:
    """Distinguish encoded binary payloads from DNA/protein sequences, hex digests, or prose."""
    has_upper = any("A" <= ch <= "Z" for ch in token)
    has_lower = any("a" <= ch <= "z" for ch in token)
    has_digit = any("0" <= ch <= "9" for ch in token)
    return has_upper and has_lower and has_digit and len(set(token)) >= 20


def sanitize_source_text(text: str, uri: str = "") -> str:
    """Strip inline base64 images/blobs and reject chunks that are pure encoded binary payload."""
    if not text:
        return text
    cleaned = _DATA_IMAGE_MD.sub(_OMITTED_IMAGE_PLACEHOLDER, text)
    cleaned = _DATA_IMAGE_URI.sub(_OMITTED_IMAGE_PLACEHOLDER, cleaned)
    cleaned = _RAW_BASE64_BLOB.sub(
        lambda m: (
            _OMITTED_BINARY_PLACEHOLDER if _looks_like_base64_blob(m.group(0)) else m.group(0)
        ),
        cleaned,
    )
    if cleaned == text:
        return text
    orig_nonws = sum(1 for ch in text if not ch.isspace())
    stripped_body = cleaned.replace(_OMITTED_IMAGE_PLACEHOLDER, "").replace(
        _OMITTED_BINARY_PLACEHOLDER, ""
    )
    remain_nonws = sum(1 for ch in stripped_body if not ch.isspace())
    if orig_nonws >= 200 and remain_nonws < 30 and (orig_nonws - remain_nonws) / orig_nonws >= 0.85:
        raise UnsupportedSource(
            "INVALID_ARGUMENT",
            f"Encoded base64/binary payload without readable text: {uri}",
            stage="pipeline",
        )
    return cleaned


async def read_source(client, uri) -> str | CompileSourceRange:
    """Keep text reads intact and use stored VLM abstracts for image sources."""
    if get_media_type(urlsplit(uri).path, None) == "image":
        try:
            abstract = await retry_rate_limited(
                lambda: client.read_content(uri, level="abstract", raise_on_error=True)
            )
        except NotFoundError as exc:
            if exc.details.get("type") != "index":
                raise
            abstract = ""
        except InvalidArgumentError as exc:
            if "abstract is not supported for namespace" not in str(exc):
                raise
            abstract = ""
        if is_degraded_image_summary(abstract):
            raise UnsupportedSource(
                "IMAGE_ABSTRACT_UNAVAILABLE",
                f"Image abstract is unavailable: {uri}",
                stage="pipeline",
            )
        return CompileSourceRange(
            uri=uri,
            start_char=0,
            end_char=len(abstract),
            start_line=1,
            end_line=max(1, len(abstract.splitlines())),
            content=abstract,
            representation=IMAGE_ABSTRACT_REPRESENTATION,
        )
    try:
        text = await retry_rate_limited(lambda: client.read_raw(uri))
    except InvalidArgumentError as exc:
        if not is_binary_read_error(exc):
            raise
        raise UnsupportedSource(exc.code, str(exc), stage="pipeline") from exc
    if "\x00" in text:
        raise UnsupportedSource("INVALID_ARGUMENT", f"Binary content: {uri}", stage="pipeline")
    return sanitize_source_text(text, uri)


async def verify_recovery_sources(
    client,
    changes,
    source_hashes: dict[str, str],
    target_hashes: dict[str, str] | None = None,
) -> str | None:
    """Verify the processed source set and the bytes used against the frozen plan."""
    expected = changes.get("recovery_sources")
    head = changes.get("head")
    if (
        not expected
        or not head
        or not source_hashes
        or source_set_digest(source_hashes) != expected
    ):
        return None
    for uri, digest in {**source_hashes, **(target_hashes or {})}.items():
        try:
            frozen = await client.git_show_bytes(uri, head)
        except Exception as error:
            logger.warning("Could not verify Compile recovery source ({})", type(error).__name__)
            return None
        if not isinstance(frozen, bytes) or content_hash(frozen) != digest:
            return None
    return expected


def split_source(
    uri: str, content: str | CompileSourceRange, max_chars: int
) -> list[CompileSourceRange]:
    """Partition original text by characters, preferring headings, paragraphs and whole lines.

    Complete table rows fit together with their header whenever the budget permits.
    An oversized line uses explicitly marked character continuations. Repeated
    frontmatter/headings/table headers use at most one quarter of the budget; their
    original text remains in the source ranges. Empty files retain one empty range.
    """
    representation = None
    if isinstance(content, CompileSourceRange):
        representation = content.representation
        content = content.content
    if max_chars < 1:
        raise ValueError("Source character budget must be positive")
    lines = content.splitlines(keepends=True)
    offsets = [0]
    contexts = []
    preferred = [0]
    headings = []
    table_header = ""
    match = _FRONTMATTER.match(content)
    frontmatter = match[0] if match else ""
    fence = ""
    for i, line in enumerate(lines):
        start = offsets[-1]
        offsets.append(start + len(line))
        marker = _FENCE.match(line)
        if marker:
            if not fence:
                fence = marker[1]
            elif marker[1][0] == fence[0] and len(marker[1]) >= len(fence):
                fence = ""
        if not fence and start >= len(frontmatter):
            heading = _HEADING.match(line)
            if heading:
                depth = len(heading[1])
                headings = [(level, text) for level, text in headings if level < depth]
                headings.append((depth, line.rstrip()))
                preferred.append(start)
            if _TABLE_SEPARATOR.fullmatch(line) and i:
                table_header = lines[i - 1] + line
            elif not line.lstrip().startswith("|"):
                table_header = ""
            if not line.strip():
                preferred.append(offsets[-1])
        contexts.append(
            frontmatter
            + "\n".join(text for _, text in headings)
            + ("\n" + table_header if table_header else "")
        )

    def context_at(offset: int) -> str:
        """Return enclosing source context when it fits the repeat budget."""
        if not offset or not contexts:
            return ""
        value = contexts[min(bisect_right(offsets, offset) - 1, len(contexts) - 1)]
        return value if len(value) <= max_chars // 4 else ""

    ranges = []
    start = 0
    while start < len(content) or not ranges:
        context = context_at(start)
        target = min(len(content), start + max_chars - len(context))
        end = target
        if target < len(content):
            boundary = preferred[bisect_right(preferred, target) - 1]
            line_index = bisect_right(offsets, target) - 1
            line_end = offsets[line_index]
            if boundary > start and boundary >= (start + target) // 2:
                end = boundary
            elif line_end > start:
                next_line_size = offsets[line_index + 1] - line_end
                if line_end >= (start + target) // 2 or next_line_size <= max_chars - len(
                    context_at(line_end)
                ):
                    end = line_end
        start_line = bisect_right(offsets, start)
        end_line = bisect_right(offsets, max(start, end - 1))
        ranges.append(
            CompileSourceRange(
                uri=uri,
                start_char=start,
                end_char=end,
                start_line=start_line,
                end_line=end_line,
                content=content[start:end],
                context=context,
                continues_before=start != offsets[start_line - 1],
                continues_after=end < len(content)
                and end != offsets[bisect_right(offsets, end) - 1],
                representation=representation,
            )
        )
        start = end
    return ranges


class SourceShards:
    """Pack exact source ranges into shards.

    A shard is one Map worker's assignment. It holds at most ``shard_chars`` of source text
    and repeated context. Sources join the open shard in reading order, so small files share
    a worker and files of one directory stay together. Original URIs remain the citation
    targets for all ranges.
    """

    def __init__(self, limits: CompileLimits):
        self.limits = limits
        self.shard: list[CompileSourceRange] = []
        self.size = 0

    def _fits(self, chars: int) -> bool:
        """Report whether a range fits the open shard."""
        return not self.shard or self.size + chars <= self.limits.shard_chars

    def add(self, uri, content) -> list[list[CompileSourceRange]]:
        """Add one source and return every shard that filled up to make room for it."""
        closed = []
        for part in split_source(uri, content, self.limits.shard_chars):
            chars = part.input_chars
            if not self._fits(chars):
                closed.append(self.shard)
                self.shard, self.size = [], 0
            self.shard.append(part)
            self.size += chars
        return closed

    def flush(self) -> list[list[CompileSourceRange]]:
        """Return the open shard, if any."""
        shard, self.shard = self.shard, []
        return [shard] if shard else []


def pack_source_shards(
    sources: Iterable[tuple[str, str | CompileSourceRange]], limits: CompileLimits
) -> list[list[CompileSourceRange]]:
    """Pack all sources into shards; see ``SourceShards`` for the limits of one shard."""
    packer = SourceShards(limits)
    shards = []
    for uri, content in sources:
        shards.extend(packer.add(uri, content))
    return shards + packer.flush()
