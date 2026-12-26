# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from types import SimpleNamespace

import pytest

from openviking.parse.parsers.anydoc_renderer import _AnyDocMarkdownRenderer


@pytest.mark.parametrize(
    ("title", "expected"),
    [("Order #", r"## Order \#"), ("Mask ###", r"## Mask \###"), ("C#", "## C#")],
)
def test_heading_keeps_literal_trailing_hashes(title, expected):
    text = SimpleNamespace(kind="text", text=title, style=None)
    heading = SimpleNamespace(kind="heading", level=2, content=[text], anchor=None)
    renderer = _AnyDocMarkdownRenderer(
        SimpleNamespace(assets=[], blocks=[heading], notes=[]),
        source_format="docx",
        resource_name="headings",
        storage=SimpleNamespace(),
    )
    assert renderer.render().strip() == expected
