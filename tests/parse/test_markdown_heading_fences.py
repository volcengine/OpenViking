# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Heading detection must ignore lines inside every fenced code block form."""

from openviking.parse.parsers.markdown import MarkdownParser


def _heading_titles(content: str) -> list[str]:
    return [title for _, _, title, _ in MarkdownParser()._find_headings(content)]


def test_tilde_fenced_heading_is_not_a_heading() -> None:
    content = "# Real\n\n~~~\n# not a heading\ndef f():\n    pass\n~~~\n\n## Second\n"
    assert _heading_titles(content) == ["Real", "Second"]


def test_attributed_backtick_fenced_heading_is_not_a_heading() -> None:
    content = (
        '# Real\n\n```python linenums="1"\n# not a heading\ndef f():\n    pass\n```\n\n## Second\n'
    )
    assert _heading_titles(content) == ["Real", "Second"]


def test_bare_backtick_fence_still_excludes_heading() -> None:
    content = "# Real\n\n```\n# not a heading\n```\n\n## Second\n"
    assert _heading_titles(content) == ["Real", "Second"]


def test_inline_code_html_comment_delimiters_do_not_hide_headings() -> None:
    content = (
        "# Guide\n\n"
        "Start an HTML comment with `<!--` in inline code.\n\n"
        "## Closing\n\n"
        "End it with `-->` in inline code.\n\n"
        "## Appendix\n"
    )
    assert _heading_titles(content) == ["Guide", "Closing", "Appendix"]


def test_multi_backtick_inline_code_html_comment_delimiters() -> None:
    content = (
        "# Guide\n\n"
        "Use ``<!--`` to open and ``-->`` to close.\n\n"
        "## Middle\n\n"
        "Closing ``-->`` example.\n"
    )
    assert _heading_titles(content) == ["Guide", "Middle"]


def test_real_html_comment_still_hides_headings_even_with_backticks() -> None:
    content = (
        "# Guide\n\n"
        "<!-- comment with `backtick`\n"
        "## Hidden\n"
        "-->\n\n"
        "## Visible\n"
    )
    assert _heading_titles(content) == ["Guide", "Visible"]


def test_fenced_code_unclosed_html_comment_does_not_hide_later_headings() -> None:
    content = (
        "# Guide\n\n"
        "```html\n"
        "<!-- unclosed in fence\n"
        "```\n\n"
        "## Real Section\n\n"
        "Closing `-->` later.\n"
    )
    assert _heading_titles(content) == ["Guide", "Real Section"]
