# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Sheet grids, rich cells and Markdown table layout."""

import json
from types import SimpleNamespace
from unittest.mock import Mock

from openviking.parse.accessors.feishu_accessor import FeishuAccessor
from openviking.parse.base import format_table_to_markdown


async def test_sheet_export_uses_content_dimensions_and_preserves_column_gaps(monkeypatch):
    def response(data):
        raw = SimpleNamespace(content=json.dumps({"data": data}).encode())
        return SimpleNamespace(raw=raw, success=lambda: True)

    sheets = [{"sheetId": sid, "rowCount": 1000, "columnCount": 20} for sid in ("grid", "blank")]
    values = [
        ["Owner", None, "Answer", None],
        [None, "  "],
        [[{"type": "text", "text": "By "}, {"type": "mention", "text": "@Sam"}], None, 0],
        [{"type": "url", "text": "Guide", "link": "https://example.com"}],
        [False, None, "x" * 900],
        [None] * 20,
    ]
    accessor = FeishuAccessor()
    monkeypatch.setattr(accessor, "_get_client", Mock())
    monkeypatch.setattr(
        accessor,
        "_call_api",
        Mock(
            side_effect=[
                response({"sheets": sheets}),
                response({"valueRange": {"values": values}}),
                response({"valueRange": {"values": [[None], ["  "]]}}),
            ]
        ),
    )
    with await accessor.access("https://example.feishu.cn/sheets/book") as resource:
        text = resource.path.read_text(encoding="utf-8")

    assert "**Dimensions:** 4 rows x 3 columns" in text
    assert "*Empty sheet*" in text
    assert [line for line in text.splitlines() if line.startswith("|")] == [
        "| Owner |  | Answer |",
        "| --- | --- | --- |",
        "| By @Sam |  | 0 |",
        "| [Guide](https://example.com) |  |  |",
        "| False |  | " + "x" * 900 + " |",
    ]


def test_table_alignment_only_pads_short_columns():
    assert format_table_to_markdown([[], []]) == ""
    assert (
        format_table_to_markdown([["short"], ["x" * 40]]).splitlines()[0]
        == "| short" + " " * 36 + "|"
    )
    assert format_table_to_markdown([["short"], ["x" * 41]]).splitlines()[0] == "| short |"
