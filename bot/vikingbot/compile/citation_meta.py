"""Generic Skill-declared citation metadata specification, extraction, and rendering.

A Skill may optionally attach a YAML file (for example ``references/OKF_CONFIG.yaml``)
containing a top-level ``citation`` block:

.. code-block:: yaml

    citation:
      fields:
        authors: "First author et al. (e.g. Zhang et al.)"
        year: "4-digit publication year"
        affiliation: "Primary author institution or organization"
      format: "{authors} ({year}), {affiliation}"

The pipeline stays domain-agnostic: it reads whichever fields the Skill declares, prefers
values already present in each document's YAML frontmatter, batch-extracts any missing
fields once per document from the document's leading text, and renders the suffix shown
after ``[Title](uri)`` in ``## Sources``.
"""

from __future__ import annotations

import asyncio
import json
import re
from typing import Any, Awaitable, Callable, Iterable

import yaml
from loguru import logger
from pydantic import BaseModel, ConfigDict, Field, field_validator

from vikingbot.compile.hashing import digest

META_HEAD_CHARS = 2400
META_EXTRACT_BATCH = 20
_PREFERRED_CONFIG_PATHS = ("references/okf_config.yaml", "references/okf_config.yml")
_FRONTMATTER = re.compile(r"\A---[ \t]*\r?\n(.*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|\Z)", re.DOTALL)
_PLACEHOLDER = re.compile(r"\{([a-zA-Z_][a-zA-Z0-9_]*)\}")
_EMPTY_BRACKETS = re.compile(r"(?:\(\s*\)|\[\s*\]|（\s*）|【\s*】)")
_WS = re.compile(r"[ \t]+")
_MULTI_SEP = re.compile(r"([,;，；、|—–-])(?:\s*[,;，；、|—–-])+")
_OPEN_SEP = re.compile(r"([(\[（【])\s*[,;，；、|—–-]+\s*")
_CLOSE_SEP = re.compile(r"\s*[,;，；、|—–-]+\s*([)\]）】])")
_EDGE_SEP = re.compile(r"^[\s,;，；、|—–:-]+|[\s,;，；、|—–:-]+$")
_MISSING_TOKEN = "\x00"

_EXTRACT_PROMPT = """You extract structured citation metadata fields from the leading text of source documents.
For each document in `documents`, extract the requested `fields` strictly from that document's text.
- Follow each field's description in `fields`.
- If a field is not stated in the document text, return an empty string "" for that field. Never guess or invent values.
- Keep each value concise, plain single-line text without Markdown links or line breaks.
Return one JSON object: {"documents": {"<document number>": {"<field>": "<value>", ...}}}.
"""


class CitationSpec(BaseModel):
    """Generic citation metadata specification declared by a Skill."""

    model_config = ConfigDict(extra="ignore")

    fields: dict[str, str] = Field(min_length=1)
    format: str = Field(min_length=1)

    @field_validator("fields")
    @classmethod
    def _validate_fields(cls, value: dict[str, str]) -> dict[str, str]:
        cleaned: dict[str, str] = {}
        for key, desc in value.items():
            name = str(key).strip()
            text = str(desc).strip()
            if not name or name == "title":
                continue
            if not re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_]*", name):
                raise ValueError(f"Invalid citation field name: {name!r}")
            cleaned[name] = text or name
        if not cleaned:
            raise ValueError("citation.fields must declare at least one non-title field")
        return cleaned

    @field_validator("format")
    @classmethod
    def _validate_format(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("citation.format must not be blank")
        return cleaned

    def fingerprint(self) -> str:
        """Return a stable digest of this specification for resume caching."""
        payload = {"fields": self.fields, "format": self.format}
        return digest(json.dumps(payload, sort_keys=True, ensure_ascii=False))


class _CitationMetaReply(BaseModel):
    """Batch extraction reply keyed by short document number (d1, d2, ...)."""

    model_config = ConfigDict(extra="ignore")

    documents: dict[str, dict[str, Any]] = Field(default_factory=dict)


def _normalize_value(value: Any) -> str:
    """Coerce a frontmatter or LLM field value to clean single-line text."""
    if value is None or isinstance(value, bool):
        return ""
    if isinstance(value, (list, tuple)):
        parts = [_normalize_value(item) for item in value]
        return ", ".join(part for part in parts if part)
    if isinstance(value, dict):
        return ""
    text = re.sub(r"[\r\n]+", " ", str(value))
    return _WS.sub(" ", text).strip()


def parse_citation_spec_yaml(text: str) -> CitationSpec | None:
    """Parse an optional top-level ``citation`` block from a Skill YAML file."""
    try:
        loaded = yaml.safe_load(text)
    except yaml.YAMLError:
        return None
    if not isinstance(loaded, dict):
        return None
    raw = loaded.get("citation")
    if not isinstance(raw, dict):
        return None
    try:
        return CitationSpec.model_validate(raw)
    except Exception as exc:  # noqa: BLE001 - malformed optional config should not crash compile
        logger.warning("Ignoring invalid Skill citation config: {}", exc)
        return None


async def load_citation_spec(
    skill_dir: str | None,
    skill_files: Iterable[str],
    sandbox,
) -> CitationSpec | None:
    """Scan root and ``references/`` YAML files of a Skill for an optional ``citation`` spec."""
    if not skill_dir or not skill_files:
        return None
    yaml_files = [
        path
        for path in skill_files
        if (path.startswith("references/") or "/" not in path)
        and path.lower().endswith((".yaml", ".yml"))
    ]
    if not yaml_files:
        return None

    def priority(path: str) -> tuple[int, str]:
        lower = path.lower()
        if lower in _PREFERRED_CONFIG_PATHS:
            return (0, lower)
        return (1, lower)

    prefix = skill_dir.rstrip("/") + "/"
    for path in sorted(yaml_files, key=priority):
        try:
            content = await sandbox.read_file(prefix + path)
        except Exception as exc:  # noqa: BLE001 - optional config read failure is non-fatal
            logger.warning("Skipping unreadable Skill YAML {}: {}", path, exc)
            continue
        spec = parse_citation_spec_yaml(content)
        if spec is not None:
            return spec
    return None


def extract_frontmatter_fields(head: str, fields: Iterable[str]) -> dict[str, str]:
    """Extract matching citation fields directly from a document's YAML frontmatter."""
    if not head:
        return {}
    match = _FRONTMATTER.match(head)
    if not match:
        return {}
    try:
        loaded = yaml.safe_load(match.group(1))
    except yaml.YAMLError:
        return {}
    if not isinstance(loaded, dict):
        return {}
    lowered = {str(k).strip().casefold(): v for k, v in loaded.items()}
    result: dict[str, str] = {}
    for field in fields:
        raw = loaded.get(field)
        if raw is None:
            raw = lowered.get(field.casefold())
        cleaned = _normalize_value(raw)
        if cleaned:
            result[field] = cleaned
    return result


def render_citation_meta(spec: CitationSpec, values: dict[str, str], title: str = "") -> str:
    """Render the citation metadata suffix shown after ``[Title](uri)`` in ``## Sources``.

    Supports templates both with and without ``{title}`` (for example
    ``"{authors} ({year}), {affiliation}"`` and ``"{title} — {authors} ({year}), {affiliation}"``).
    Missing fields and any empty brackets or dangling separators around them are cleaned up.
    """
    normalized = {k: _normalize_value(v) for k, v in values.items()}
    if not any(normalized.get(field) for field in spec.fields):
        return ""

    def substitute(match: re.Match) -> str:
        key = match.group(1)
        if key == "title":
            # In style 1, the title is already rendered inside [Title](uri).
            return _MISSING_TOKEN
        val = normalized.get(key, "")
        return val if val else _MISSING_TOKEN

    rendered = _PLACEHOLDER.sub(substitute, spec.format)
    # Remove empty brackets that only enclosed missing fields or separators.
    for _ in range(3):
        updated = re.sub(
            rf"(?:\([\s{_MISSING_TOKEN},;，；、|—–:-]*\)|\[[\s{_MISSING_TOKEN},;，；、|—–:-]*\]"
            rf"|（[\s{_MISSING_TOKEN},;，；、|—–:-]*）|【[\s{_MISSING_TOKEN},;，；、|—–:-]*】)",
            "",
            rendered,
        )
        if updated == rendered:
            break
        rendered = updated
    rendered = rendered.replace(_MISSING_TOKEN, "")
    rendered = _EMPTY_BRACKETS.sub("", rendered)
    rendered = _OPEN_SEP.sub(r"\1", rendered)
    rendered = _CLOSE_SEP.sub(r"\1", rendered)
    rendered = _MULTI_SEP.sub(r"\1", rendered)
    rendered = re.sub(r"\s+([,;，；])", r"\1", rendered)
    rendered = _WS.sub(" ", rendered).strip()
    rendered = _EDGE_SEP.sub("", rendered).strip()
    if rendered and title and rendered.casefold() == title.strip().casefold():
        return ""
    return rendered


def citation_meta_digest(spec: CitationSpec, doc_heads: dict[str, str]) -> str:
    """Compute a stable resume fingerprint for citation metadata extraction."""
    payload = {
        "spec": spec.fingerprint(),
        "docs": {doc: digest(doc_heads[doc][:META_HEAD_CHARS]) for doc in sorted(doc_heads)},
    }
    return digest(json.dumps(payload, sort_keys=True, ensure_ascii=False))


async def extract_citation_metas(
    ask: Callable[
        [str, str, dict[str, Any], type[_CitationMetaReply]], Awaitable[_CitationMetaReply]
    ],
    doc_heads: dict[str, str],
    titles: dict[str, str],
    spec: CitationSpec,
    *,
    batch_size: int = META_EXTRACT_BATCH,
    concurrency: int = 4,
) -> dict[str, str]:
    """Extract and render citation metadata suffixes for every document.

    Frontmatter values are used first; only documents with missing fields are sent to the
    model in bounded batches. Batch failures degrade cleanly to empty metadata.
    """
    extracted: dict[str, dict[str, str]] = {}
    need_llm: list[str] = []
    field_names = list(spec.fields)
    for doc in sorted(doc_heads):
        head = doc_heads[doc][:META_HEAD_CHARS]
        found = extract_frontmatter_fields(head, field_names)
        extracted[doc] = found
        if head.strip() and any(not found.get(name) for name in field_names):
            need_llm.append(doc)

    if need_llm:
        step = max(1, batch_size)
        batches = [need_llm[i : i + step] for i in range(0, len(need_llm), step)]
        gate = asyncio.Semaphore(max(1, concurrency))

        async def run_batch(batch_docs: list[str]) -> None:
            numbers = {f"d{idx}": doc for idx, doc in enumerate(batch_docs, 1)}
            data = {
                "fields": spec.fields,
                "documents": {
                    num: {
                        "title": titles.get(doc, ""),
                        "known": extracted[doc],
                        "text": doc_heads[doc][:META_HEAD_CHARS],
                    }
                    for num, doc in numbers.items()
                },
            }
            try:
                async with gate:
                    reply = await ask("citation_meta", _EXTRACT_PROMPT, data, _CitationMetaReply)
            except Exception as exc:  # noqa: BLE001 - metadata extraction must not fail compile
                logger.warning(
                    "Citation metadata extraction batch failed ({} docs): {}",
                    len(batch_docs),
                    str(exc)[:200],
                )
                return
            for num, doc in numbers.items():
                raw_fields = reply.documents.get(num) or reply.documents.get(doc)
                if not isinstance(raw_fields, dict):
                    continue
                for name in field_names:
                    if not extracted[doc].get(name):
                        val = _normalize_value(raw_fields.get(name))
                        if val:
                            extracted[doc][name] = val

        await asyncio.gather(*(run_batch(batch) for batch in batches))

    rendered: dict[str, str] = {}
    for doc in sorted(doc_heads):
        meta = render_citation_meta(spec, extracted.get(doc, {}), title=titles.get(doc, ""))
        if meta:
            rendered[doc] = meta
    return rendered


__all__ = [
    "CitationSpec",
    "META_EXTRACT_BATCH",
    "META_HEAD_CHARS",
    "citation_meta_digest",
    "extract_citation_metas",
    "extract_frontmatter_fields",
    "load_citation_spec",
    "parse_citation_spec_yaml",
    "render_citation_meta",
]
