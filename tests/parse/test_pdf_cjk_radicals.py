# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Radical-block code points in PDF text are folded to unified ideographs."""

from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from openviking.parse.parsers.cjk_radicals import fold_cjk_radicals
from openviking.parse.parsers.markdown import MarkdownParser
from openviking.parse.parsers.pdf import PDFParser

# What Chromium "Print to PDF" yields for "一、方案 门户" and friends: Kangxi
# Radicals (U+2F00 block) and CJK Radicals Supplement (U+2E80 block).
KANGXI_ONE = "⼀"
KANGXI_ONESELF = "⼰"
KANGXI_SCRIPT = "⽂"
KANGXI_SQUARE = "⽅"
KANGXI_SELF = "⾃"
SUPPLEMENT_LONG = "⻓"
SUPPLEMENT_GATE = "⻔"
SUPPLEMENT_LEAF = "⻚"


class _FakePage:
    def __init__(self, text, tables=None):
        self._text = text
        self._tables = tables or []
        self.images = []

    def extract_text(self):
        return self._text

    def extract_tables(self):
        return self._tables

    def flush_cache(self):
        pass

    def close(self):
        pass


def test_folds_kangxi_radicals():
    assert fold_cjk_radicals(f"{KANGXI_SELF}{KANGXI_ONESELF}的{KANGXI_SQUARE}案") == "自己的方案"
    assert fold_cjk_radicals(f"{KANGXI_ONE}、说明{KANGXI_SCRIPT}字") == "一、说明文字"


def test_folds_radicals_supplement_that_nfkc_leaves_alone():
    assert fold_cjk_radicals(f"{SUPPLEMENT_GATE}禁") == "门禁"
    assert fold_cjk_radicals(f"{SUPPLEMENT_LONG}{SUPPLEMENT_LEAF}") == "长页"


def test_every_kangxi_radical_is_folded_out_of_its_block():
    folded = fold_cjk_radicals("".join(chr(cp) for cp in range(0x2F00, 0x2FD6)))
    assert len(folded) == 0x2FD6 - 0x2F00
    assert not any(0x2F00 <= ord(char) <= 0x2FD5 for char in folded)


def test_leaves_other_text_alone():
    # Full-width forms, a ligature, a superscript and unified ideographs are
    # all things a whole-text NFKC would rewrite.
    text = "ＡＢＣ ﬁ x² 方案 门禁 plain ASCII | `code`\n"
    assert fold_cjk_radicals(text) == text
    assert fold_cjk_radicals("") == ""
    # No equivalent ideograph is defined for U+2E80.
    assert fold_cjk_radicals("⺀") == "⺀"


@pytest.mark.asyncio
async def test_convert_local_folds_text_tables_and_headings():
    parser = PDFParser()
    page = _FakePage(
        f"{KANGXI_SELF}{KANGXI_ONESELF} 的 {KANGXI_SQUARE}案 and {SUPPLEMENT_GATE}禁",
        tables=[
            [
                [f"阶段 {KANGXI_ONE}", f"说明 {KANGXI_SCRIPT}字"],
                [f"{KANGXI_SQUARE}案 评审", f"{SUPPLEMENT_GATE}禁 通过"],
            ]
        ],
    )
    fake_pdfplumber = SimpleNamespace(open=lambda _path: nullcontext(SimpleNamespace(pages=[page])))
    heading = f"{KANGXI_ONE}、{KANGXI_SQUARE}案 {SUPPLEMENT_GATE}户"

    with (
        patch("openviking.parse.parsers.pdf.lazy_import", return_value=fake_pdfplumber),
        patch.object(
            parser,
            "_extract_bookmarks",
            return_value=[{"level": 1, "title": heading, "page_num": 1}],
        ),
    ):
        markdown, _meta = await parser._convert_local(
            "dummy.pdf", storage=MagicMock(), resource_name="dummy"
        )

    assert "\n# 一、方案 门户\n" in markdown
    assert "自己 的 方案 and 门禁" in markdown
    assert "| 阶段 一 | 说明 文字 |\n| --- | --- |\n| 方案 评审 | 门禁 通过 |" in markdown
    assert not any(0x2E80 <= ord(char) <= 0x2FDF for char in markdown)


def test_folded_heading_keeps_its_characters_as_a_path_name():
    heading = f"{KANGXI_ONE}、{KANGXI_SQUARE}案 {SUPPLEMENT_GATE}户 Agent 介绍"
    sanitize = MarkdownParser()._sanitize_for_path

    assert sanitize(heading) == "案_户_Agent_介绍"
    assert sanitize(fold_cjk_radicals(heading)) == "一方案_门户_Agent_介绍"
