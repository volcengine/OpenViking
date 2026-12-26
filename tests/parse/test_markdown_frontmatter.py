# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for YAML frontmatter handling in MarkdownParser.

Frontmatter is parsed into ``ParseResult.meta`` but that metadata is never written
to VikingFS, so removing the block from the stored body loses the fields for good.
These tests pin the contract: parse always, remove only when explicitly configured.
"""

from pathlib import Path

import pytest

from openviking.parse.output import LocalParseOutputStore
from openviking.parse.parsers.markdown import MarkdownParser
from openviking_cli.utils.config.parser_config import MarkdownConfig, ParserConfig

FRONTMATTER = """---
id: stuck-pr-watch
name: PR watch
---
"""

BODY = """
# Guide

body text
"""

DOCUMENT = FRONTMATTER + BODY


def _written(layout) -> list[str]:
    return [op.content for op in layout.ops if op.kind == "write"]


@pytest.mark.asyncio
async def test_frontmatter_is_kept_in_stored_body_by_default() -> None:
    layout = await MarkdownParser()._compute_layout(
        DOCUMENT, "viking://temp/test", source_path="/tmp/stuck-pr-watch.md"
    )

    assert _written(layout) == [DOCUMENT]
    assert layout.meta["frontmatter"] == {"id": "stuck-pr-watch", "name": "PR watch"}


@pytest.mark.asyncio
async def test_frontmatter_is_kept_when_config_omits_the_option() -> None:
    # The registry passes a bare ParserConfig when no [parsers.markdown] section
    # exists; that must not silently enable removal.
    layout = await MarkdownParser(config=ParserConfig())._compute_layout(
        DOCUMENT, "viking://temp/test", source_path="/tmp/stuck-pr-watch.md"
    )

    assert _written(layout) == [DOCUMENT]
    assert layout.meta["frontmatter"] == {"id": "stuck-pr-watch", "name": "PR watch"}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "parser",
    [
        MarkdownParser(extract_frontmatter=True),
        MarkdownParser(config=MarkdownConfig(extract_frontmatter=True)),
    ],
)
@pytest.mark.parametrize(
    ("document", "expected_body", "expected_frontmatter"),
    [
        pytest.param(
            "---\ntitle: Guide\n---  \nstatus: visible\n---\nNext\n",
            "status: visible\n---\nNext\n",
            {"title": "Guide"},
            id="closing-spaces-before-body-rule",
        ),
        pytest.param(
            DOCUMENT, BODY, {"id": "stuck-pr-watch", "name": "PR watch"}, id="yaml-mapping"
        ),
        pytest.param(
            "---\n\n# Release notes\n\nDry runs are now supported.\n\n---\n\nSee the guide.\n",
            None,
            None,
            id="horizontal-rules",
        ),
        pytest.param(
            "---\n\n**Change**: Dry runs are now supported.\n\n---\n\nSee the guide.\n",
            None,
            None,
            id="markdown-not-yaml",
        ),
    ],
)
async def test_only_valid_frontmatter_is_removed_when_explicitly_requested(
    parser: MarkdownParser,
    document: str,
    expected_body: str | None,
    expected_frontmatter: dict[str, str] | None,
    tmp_path: Path,
) -> None:
    source = tmp_path / "notes.md"
    source.write_text(document, encoding="utf-8")
    output = tmp_path / "artifacts"

    result = await parser.parse(
        source,
        split_content=False,
        parse_output_store=LocalParseOutputStore(str(output)),
    )

    [stored_document] = output.rglob("*.md")
    assert stored_document.read_text(encoding="utf-8") == (
        document if expected_body is None else expected_body
    )
    assert result.meta.get("frontmatter") == expected_frontmatter


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("newline", "padding"),
    [("\n", ""), ("\r\n", ""), ("\r\n", " \t")],
    ids=["lf", "crlf", "padded"],
)
@pytest.mark.parametrize("extract_frontmatter", [False, True], ids=["keep", "remove"])
async def test_frontmatter_title_and_body(
    newline: str, padding: str, extract_frontmatter: bool
) -> None:
    body = "# Guide\n\nbody text\n".replace("\n", newline)
    document = newline.join(
        [f"---{padding}", "title: Release Notes", "owner: team", f"---{padding}", body]
    )

    layout = await MarkdownParser(extract_frontmatter=extract_frontmatter)._compute_layout(
        document, "viking://temp/test", source_path="/tmp/notes.md"
    )

    assert layout.doc_title == "Release Notes"
    assert layout.meta["frontmatter"] == {"title": "Release Notes", "owner": "team"}
    assert _written(layout) == [body if extract_frontmatter else document]


@pytest.mark.asyncio
async def test_nested_frontmatter_title_does_not_rename_document() -> None:
    document = """---
date: 2026-10-08
sources:
  - id: cited
    title: "Cited document"
---
# Topic
"""

    layout = await MarkdownParser()._compute_layout(
        document, "viking://temp/test", source_path="/tmp/topic.md"
    )

    assert layout.doc_title == "topic"
    assert layout.meta["frontmatter"] == {
        "date": "2026-10-08",
        "sources": [{"id": "cited", "title": "Cited document"}],
    }
