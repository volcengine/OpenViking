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


def test_fence_with_trailing_text_does_not_close_example() -> None:
    content = "# Guide\r\n~~~md\r\n~~~py\r\n# comment\r\n~~~~ \r\n## Next\r\n"
    assert _heading_titles(content) == ["Guide", "Next"]


def test_unclosed_fence_keeps_comments_out_of_headings() -> None:
    content = "# Guide\n\n````bash\n```\n# install dependencies"
    assert _heading_titles(content) == ["Guide"]


def test_fence_inside_html_comment_does_not_hide_next_heading() -> None:
    assert _heading_titles("<!--\n```py\n-->\n# Guide") == ["Guide"]
