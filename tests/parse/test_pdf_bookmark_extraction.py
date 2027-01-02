# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Tests for PDF bookmark/outline extraction in PDFParser.

Verifies that _extract_bookmarks correctly extracts bookmark entries
and that _convert_local injects them as markdown headings.
"""

import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from pathlib import Path
from threading import Barrier, Lock
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from pdfminer.pdftypes import PDFObjRef
from pdfminer.psparser import LIT

from openviking.parse.output import LocalParseOutputStore
from openviking.parse.parsers.markdown import MarkdownParser
from openviking.parse.parsers.pdf import PDFParser
from openviking_cli.utils.config.parser_config import PDFConfig
from openviking_cli.utils.storage import StoragePath
from tests.parse.test_parser_config_wiring import write_pdf_streams


def _make_page(*, pageid=None, objid=None):
    """Create a minimal page stub for bookmark extraction tests."""
    return SimpleNamespace(page_obj=SimpleNamespace(pageid=pageid, objid=objid))


def _make_ref(objid):
    """Create a minimal PDF object reference stub."""
    return SimpleNamespace(objid=objid)


class _FakePDFStream(dict):
    """Minimal pdfminer PDFStream-like object."""

    def __init__(self, data: bytes, subtype: str = "Image"):
        super().__init__({"Subtype": SimpleNamespace(name=subtype)})
        self._data = data

    def get_data(self):
        return self._data


class _FakePDFObjectRef:
    """Minimal PDF object reference with a resolve() method."""

    def __init__(self, stream):
        self._stream = stream

    def resolve(self):
        return self._stream


def _make_image_page(xobjects):
    return SimpleNamespace(page_obj=SimpleNamespace(resources={"XObject": xobjects}))


class _FakeRenderedImage:
    """Minimal rendered image stub that writes deterministic PNG bytes."""

    def __init__(self, data: bytes):
        self._data = data

    def save(self, buffer, format: str):
        assert format == "PNG"
        buffer.write(self._data)


class _FakeCroppedPage:
    """Minimal cropped page stub for image extraction tests."""

    def __init__(self, rendered_image: _FakeRenderedImage):
        self._rendered_image = rendered_image
        self.resolution_calls = []

    def to_image(self, resolution: int):
        self.resolution_calls.append(resolution)
        return self._rendered_image


class _FakeImagePage:
    """Minimal pdfplumber page stub for _extract_image_from_page tests."""

    def __init__(self, *, width: int = 100, height: int = 200, image_bytes: bytes = b"png-bytes"):
        self.width = width
        self.height = height
        self.crop_calls = []
        self.cropped_page = _FakeCroppedPage(_FakeRenderedImage(image_bytes))

    def crop(self, bbox):
        self.crop_calls.append(bbox)
        return self.cropped_page


class _FakePage:
    """Minimal pdfplumber page stub for _convert_local tests."""

    def __init__(self, text: str):
        self._text = text
        self.chars = [{"text": char} for char in text]
        self.images = []
        self.close_count = 0
        self.flush_count = 0

    def extract_text(self):
        return self._text

    def extract_tables(self):
        return []

    def flush_cache(self):
        self.flush_count += 1

    def close(self):
        self.close_count += 1
        self.flush_cache()


class _FakeFontPage(_FakePage):
    """Minimal page stub with character layout data for font heading detection."""

    def __init__(self, *, page_number: int, chars: list[dict], height: int = 1000):
        super().__init__(f"Page {page_number}")
        self.page_number = page_number
        self.chars = chars
        self.height = height


class TestExtractBookmarks:
    """Test PDF bookmark extraction logic."""

    def setup_method(self):
        self.parser = PDFParser()

    def test_extract_bookmarks_with_outlines(self):
        """Local Dest and GoTo outlines map to pages; remote GoToR does not."""
        # Mock pdfplumber PDF object
        mock_pdf = MagicMock()

        # Real pdfminer outlines point at page.page_obj.pageid
        mock_pdf.pages = [_make_page(pageid=100), _make_page(pageid=200)]

        # Mock page reference objects for bookmark destinations
        mock_ref1 = _make_ref(100)  # Points to page 1
        mock_ref2 = _make_ref(200)  # Points to page 2
        mock_pdf.doc.getobj.return_value = {
            "S": LIT("GoTo"),
            "D": [mock_ref2, LIT("Fit")],
        }

        # Mock document outlines: (level, title, dest, action, structelem)
        mock_pdf.doc.get_outlines.return_value = [
            (1, "Chapter 1", [mock_ref1, LIT("Fit")], None, None),
            (2, "Section 1.1", None, {"S": LIT("GoTo"), "D": [mock_ref1, LIT("Fit")]}, None),
            (1, "Chapter 2", None, PDFObjRef(mock_pdf.doc, 300), None),
            (1, "External", None, {"S": LIT("GoToR"), "D": [0, LIT("Fit")]}, None),
        ]

        bookmarks = self.parser._extract_bookmarks(mock_pdf)

        assert bookmarks == [
            {"title": "Chapter 1", "level": 1, "page_num": 1},
            {"title": "Section 1.1", "level": 2, "page_num": 1},
            {"title": "Chapter 2", "level": 1, "page_num": 2},
            {"title": "External", "level": 1, "page_num": None},
        ]

    def test_extract_bookmarks_falls_back_to_objid_mapping(self):
        """Objid-based mapping remains supported for tests and alternate backends."""
        mock_pdf = MagicMock()
        mock_pdf.pages = [_make_page(objid=100), _make_page(objid=200)]

        mock_pdf.doc.get_outlines.return_value = [
            (1, "Chapter 1", [_make_ref(100), "/Fit"], None, None),
            (1, "Chapter 2", [_make_ref(200), "/Fit"], None, None),
        ]

        bookmarks = self.parser._extract_bookmarks(mock_pdf)
        assert [b["page_num"] for b in bookmarks] == [1, 2]

    def test_extract_bookmarks_no_outlines(self):
        """Returns empty list when PDF has no outlines."""
        mock_pdf = MagicMock()
        mock_pdf.pages = []
        mock_pdf.doc.get_outlines.return_value = []

        bookmarks = self.parser._extract_bookmarks(mock_pdf)
        assert bookmarks == []

    def test_extract_bookmarks_no_get_outlines(self):
        """Returns empty list when document has no get_outlines method."""
        mock_pdf = MagicMock()
        mock_pdf.pages = []
        del mock_pdf.doc.get_outlines  # Remove the method

        bookmarks = self.parser._extract_bookmarks(mock_pdf)
        assert bookmarks == []

    def test_extract_bookmarks_skips_empty_titles(self):
        """Bookmarks with empty or whitespace-only titles are skipped."""
        mock_pdf = MagicMock()
        mock_pdf.pages = []
        mock_pdf.doc.get_outlines.return_value = [
            (1, "", None, None, None),
            (1, "   ", None, None, None),
            (1, "Valid Title", None, None, None),
        ]

        bookmarks = self.parser._extract_bookmarks(mock_pdf)
        assert len(bookmarks) == 1
        assert bookmarks[0]["title"] == "Valid Title"

    def test_extract_bookmarks_caps_level_at_6(self):
        """Heading levels are capped at 6 for markdown compatibility."""
        mock_pdf = MagicMock()
        mock_pdf.pages = []
        mock_pdf.doc.get_outlines.return_value = [
            (10, "Deep Heading", None, None, None),
        ]

        bookmarks = self.parser._extract_bookmarks(mock_pdf)
        assert bookmarks[0]["level"] == 6

    def test_extract_bookmarks_unresolved_pages(self):
        """Bookmarks with unresolvable destinations get page_num=None."""
        mock_pdf = MagicMock()
        mock_pdf.pages = []
        mock_pdf.doc.get_outlines.return_value = [
            (1, "No Destination", None, None, None),
        ]

        bookmarks = self.parser._extract_bookmarks(mock_pdf)
        assert len(bookmarks) == 1
        assert bookmarks[0]["page_num"] is None

    def test_extract_bookmarks_integer_page_index(self):
        """Bookmarks with integer destination (0-based) are resolved correctly."""
        mock_pdf = MagicMock()
        mock_pdf.pages = [_make_page(pageid=100), _make_page(pageid=200)]

        # Integer page indices instead of object references
        mock_pdf.doc.get_outlines.return_value = [
            (1, "Chapter 1", [0, "/Fit"], None, None),
            (1, "Chapter 2", [1, "/Fit"], None, None),
        ]

        bookmarks = self.parser._extract_bookmarks(mock_pdf)
        assert len(bookmarks) == 2
        assert bookmarks[0]["page_num"] == 1
        assert bookmarks[0]["title"] == "Chapter 1"
        assert bookmarks[1]["page_num"] == 2
        assert bookmarks[1]["title"] == "Chapter 2"

    def test_extract_bookmarks_integer_page_index_out_of_range(self):
        """Out-of-range integer page indices are treated as unresolved."""
        mock_pdf = MagicMock()
        mock_pdf.pages = [_make_page(pageid=100)]  # Only 1 page

        mock_pdf.doc.get_outlines.return_value = [
            (1, "Valid", [0, "/Fit"], None, None),
            (1, "Too High", [5, "/Fit"], None, None),
            (1, "Negative", [-1, "/Fit"], None, None),
        ]

        bookmarks = self.parser._extract_bookmarks(mock_pdf)
        assert len(bookmarks) == 3
        assert bookmarks[0]["page_num"] == 1
        assert bookmarks[1]["page_num"] is None
        assert bookmarks[2]["page_num"] is None

    def test_extract_bookmarks_exception_returns_empty(self):
        """Returns empty list on unexpected exceptions (best-effort)."""
        mock_pdf = MagicMock()
        mock_pdf.pages = []
        mock_pdf.doc.get_outlines.side_effect = RuntimeError("Corrupt PDF")

        bookmarks = self.parser._extract_bookmarks(mock_pdf)
        assert bookmarks == []


class TestConvertLocalBookmarks:
    """Test bookmark injection behavior in local PDF conversion."""

    # Reproduce Chromium's radical mappings for 门 and 户.
    _PORTAL_CMAP = (
        b"begincmap 1 begincodespacerange <00> <FF> endcodespacerange "
        b"3 beginbfchar <41> <2ED4> <42> <2F3E> <43> <6587> endbfchar endcmap"
    )

    def test_local_pdf_prefers_single_glyph_actual_text_for_radicals(self, tmp_path):
        # Only the first occurrence of B has an unambiguous single-glyph replacement.
        path = tmp_path / "portal.pdf"
        write_pdf_streams(
            path,
            b"BT /F1 12 Tf 20 TL 50 750 Td "
            b"/P <</MCID 0>> BDC (A) Tj /Span <</ActualText <FEFF6237>>> BDC (B) Tj EMC EMC "
            b"T* (AB) Tj "
            b"T* /Span <</ActualText <FEFF6237>>> BDC (AB) Tj EMC "
            b"T* /Span <</ActualText <FEFF623795E8>>> BDC (B) Tj EMC "
            b"T* /Span <</ActualText <FEFFD800>>> BDC (B) Tj EMC "
            b"T* /Span <</ActualText <FEFF6237>>> BDC (C) Tj EMC ET",
            cmap=self._PORTAL_CMAP,
        )

        markdown, _ = PDFParser()._convert_local_sync(path, storage=MagicMock())
        assert markdown.splitlines() == [
            "<!-- Page 1 -->",
            "门户",
            "门戶",
            "门戶",
            "戶",
            "戶",
            "文",
        ]

    @pytest.mark.asyncio
    async def test_actual_text_restores_font_heading_and_section_filename(self, tmp_path):
        # Four distinct headings avoid the repeated-header filter. Keep each
        # section large enough to be saved as its own Markdown file.
        def page(title: bytes) -> bytes:
            body = b"T* (additional notes about local pdf parsing and storage) Tj " * 12
            return b"BT /F1 18 Tf 20 TL 50 750 Td " + title + b" /F1 10 Tf " + body + b"ET"

        path = tmp_path / "guide.pdf"
        write_pdf_streams(
            path,
            page(b"(A) Tj /Span <</ActualText <FEFF6237>>> BDC (B) Tj EMC"),
            page(b"(Setup) Tj"),
            page(b"(Notes) Tj"),
            page(b"(Help) Tj"),
            cmap=self._PORTAL_CMAP,
        )
        store = LocalParseOutputStore(str(tmp_path / "artifacts"))
        result = await PDFParser().parse(path, parse_output_store=store)

        assert result.meta["heading_source"] == "font_analysis"
        assert result.artifact_ref is not None
        section = await store.read_text(result.artifact_ref, "guide/门户.md")
        assert section.startswith("# 门户\n\n<!-- Page 1 -->\n门户\n")

    @pytest.mark.asyncio
    async def test_convert_local_keeps_multiline_cells_in_one_table_row(self):
        parser = PDFParser()
        # Include Kangxi (U+2F00..U+2FD5) and Radical Supplement (U+2E80..U+2EF3) code points
        # alongside non-radical text (full-width, ligature, superscript, unmapped U+2E80) that
        # whole-text NFKC would alter.
        raw_heading = "\u2f00、\u2f45案 \u2ed4\u2f3e Agent 介绍"
        page = _FakePage(
            "Product Quantity \u2f83\u2f30 的 \u2f45案 \u2ed4禁 \u2ed3\u2eda ＡＢＣ ﬁ x² \u2e80"
        )
        fake_pdf = SimpleNamespace(pages=[page])
        fake_pdfplumber = SimpleNamespace(open=lambda _path: nullcontext(fake_pdf))

        with (
            patch("openviking.parse.parsers.pdf.lazy_import", return_value=fake_pdfplumber),
            patch.object(
                parser,
                "_extract_bookmarks",
                return_value=[{"level": 1, "title": raw_heading, "page_num": 1}],
            ),
            patch.object(
                page,
                "extract_tables",
                return_value=[
                    [
                        ["Product\nname", "说明 \u2f42字"],
                        ["Widget | kit\n\u2f45案 评审", "\u2ed4禁 3"],
                    ]
                ],
            ),
        ):
            markdown, meta = await parser._convert_local(
                "dummy.pdf", storage=MagicMock(), resource_name="dummy"
            )

        assert meta["tables_extracted"] == 1
        folded_heading = next(
            line.removeprefix("# ") for line in markdown.splitlines() if line.startswith("# ")
        )
        assert folded_heading == "一、方案 门戶 Agent 介绍"
        assert MarkdownParser()._sanitize_for_path(folded_heading) == "一方案_门戶_Agent_介绍"
        assert "自己 的 方案 门禁 长页 ＡＢＣ ﬁ x² \u2e80" in markdown
        assert (
            "| Product<br>name | 说明 文字 |\n| --- | --- |\n| Widget \\| kit<br>方案 评审 | 门禁 3 |"
        ) in markdown
        assert not any(0x2E81 <= ord(ch) <= 0x2FDF for ch in markdown)

    @pytest.mark.asyncio
    async def test_convert_local_skips_unresolved_bookmarks(self):
        parser = PDFParser()
        fake_pdf = SimpleNamespace(pages=[_FakePage("Page one"), _FakePage("Page two")])
        fake_pdfplumber = SimpleNamespace(open=lambda _path: nullcontext(fake_pdf))

        with (
            patch("openviking.parse.parsers.pdf.lazy_import", return_value=fake_pdfplumber),
            patch.object(
                parser,
                "_extract_bookmarks",
                return_value=[
                    {"level": 1, "title": "Broken Bookmark", "page_num": None},
                    {"level": 1, "title": "Chapter 2", "page_num": 2},
                ],
            ),
        ):
            markdown, meta = await parser._convert_local(
                "dummy.pdf", storage=MagicMock(), resource_name="dummy"
            )

        assert "Broken Bookmark" not in markdown
        assert "\n# Chapter 2\n" in markdown
        assert meta["bookmarks_found"] == 2
        assert meta["bookmarks_resolved"] == 1
        assert meta["bookmarks_unresolved"] == 1
        assert meta["headings_found"] == 1
        assert meta["heading_source"] == "bookmarks"

    @pytest.mark.asyncio
    async def test_convert_local_falls_back_to_font_when_bookmarks_unresolved(self):
        parser = PDFParser()
        fake_pdf = SimpleNamespace(pages=[_FakePage("Page one"), _FakePage("Page two")])
        fake_pdfplumber = SimpleNamespace(open=lambda _path: nullcontext(fake_pdf))

        with (
            patch("openviking.parse.parsers.pdf.lazy_import", return_value=fake_pdfplumber),
            patch.object(
                parser,
                "_extract_bookmarks",
                return_value=[{"level": 1, "title": "Broken Bookmark", "page_num": None}],
            ),
            patch.object(
                parser,
                "_detect_headings_by_font",
                return_value=[{"level": 1, "title": "Font Heading", "page_num": 2}],
            ),
        ):
            markdown, meta = await parser._convert_local(
                "dummy.pdf", storage=MagicMock(), resource_name="dummy"
            )

        assert "Broken Bookmark" not in markdown
        assert "\n# Font Heading\n" in markdown
        assert meta["bookmarks_found"] == 1
        assert meta["bookmarks_resolved"] == 0
        assert meta["bookmarks_unresolved"] == 1
        assert meta["headings_found"] == 1
        assert meta["heading_source"] == "font_analysis"

    @pytest.mark.asyncio
    async def test_convert_local_skips_images_stacked_on_same_bbox(self):
        """Two image XObjects at the same spot must render (and save) only once."""
        parser = PDFParser()
        stacked = {"x0": 0.0, "top": 0.1, "x1": 595.0, "bottom": 841.9}
        page = _FakePage("Page one")
        page.images = [dict(stacked), dict(stacked)]
        fake_pdf = SimpleNamespace(pages=[page])
        fake_pdfplumber = SimpleNamespace(open=lambda _path: nullcontext(fake_pdf))
        storage = MagicMock()
        storage.save_image.return_value = Path("/media/dummy/images/page1_img1.png")
        storage.media_dir = Path("/media")

        with (
            patch("openviking.parse.parsers.pdf.lazy_import", return_value=fake_pdfplumber),
            patch.object(parser, "_extract_bookmarks", return_value=[]),
            patch.object(parser, "_detect_headings_by_font", return_value=[]),
            patch.object(parser, "_extract_image_from_page", return_value=b"png") as extract,
        ):
            markdown, meta = await parser._convert_local(
                "dummy.pdf", storage=storage, resource_name="dummy"
            )

        # The duplicate is dropped before rendering, so it never costs a render.
        assert extract.call_count == 1
        assert storage.save_image.call_count == 1
        assert meta["images_extracted"] == 1
        assert meta["images_deduplicated"] == 1
        assert markdown.count("![Page 1 Image") == 1

    @pytest.mark.asyncio
    async def test_convert_local_skips_images_rendering_to_same_bytes(self):
        """Distinct bboxes that still render identically are caught by the hash."""
        parser = PDFParser()
        page = _FakePage("Page one")
        page.images = [
            {"x0": 0.0, "top": 0.0, "x1": 100.0, "bottom": 100.0},
            {"x0": 5.0, "top": 5.0, "x1": 105.0, "bottom": 105.0},
        ]
        fake_pdf = SimpleNamespace(pages=[page])
        fake_pdfplumber = SimpleNamespace(open=lambda _path: nullcontext(fake_pdf))
        storage = MagicMock()
        storage.save_image.return_value = Path("/media/dummy/images/page1_img1.png")
        storage.media_dir = Path("/media")

        with (
            patch("openviking.parse.parsers.pdf.lazy_import", return_value=fake_pdfplumber),
            patch.object(parser, "_extract_bookmarks", return_value=[]),
            patch.object(parser, "_detect_headings_by_font", return_value=[]),
            patch.object(parser, "_extract_image_from_page", return_value=b"png") as extract,
        ):
            _markdown, meta = await parser._convert_local(
                "dummy.pdf", storage=storage, resource_name="dummy"
            )

        # Both are rendered (bboxes differ), but only one is saved.
        assert extract.call_count == 2
        assert storage.save_image.call_count == 1
        assert meta["images_extracted"] == 1
        assert meta["images_deduplicated"] == 1

    @pytest.mark.asyncio
    async def test_convert_local_keeps_distinct_images_and_repeats_across_pages(self):
        """Dedup is per-page: a logo on every page survives on every page."""
        parser = PDFParser()
        logo = {"x0": 0.0, "top": 0.0, "x1": 50.0, "bottom": 50.0}
        figure = {"x0": 0.0, "top": 200.0, "x1": 300.0, "bottom": 400.0}
        page1, page2 = _FakePage("Page one"), _FakePage("Page two")
        page1.images = [dict(logo), dict(figure)]
        page2.images = [dict(logo)]
        fake_pdf = SimpleNamespace(pages=[page1, page2])
        fake_pdfplumber = SimpleNamespace(open=lambda _path: nullcontext(fake_pdf))
        storage = MagicMock()
        storage.save_image.return_value = Path("/media/dummy/images/img.png")
        storage.media_dir = Path("/media")

        renders = {
            (0.0, 0.0, 50.0, 50.0): b"logo-png",
            (0.0, 200.0, 300.0, 400.0): b"figure-png",
        }

        with (
            patch("openviking.parse.parsers.pdf.lazy_import", return_value=fake_pdfplumber),
            patch.object(parser, "_extract_bookmarks", return_value=[]),
            patch.object(parser, "_detect_headings_by_font", return_value=[]),
            patch.object(
                parser,
                "_extract_image_from_page",
                side_effect=lambda _page, img: renders[
                    (img["x0"], img["top"], img["x1"], img["bottom"])
                ],
            ),
        ):
            _markdown, meta = await parser._convert_local(
                "dummy.pdf", storage=storage, resource_name="dummy"
            )

        assert meta["images_extracted"] == 3
        assert meta["images_deduplicated"] == 0

    @pytest.mark.asyncio
    async def test_convert_local_closes_page_after_each_page(self):
        parser = PDFParser()
        pages = [_FakePage("Page one"), _FakePage("Page two")]
        fake_pdf = SimpleNamespace(pages=pages)
        fake_pdfplumber = SimpleNamespace(open=lambda _path: nullcontext(fake_pdf))

        with (
            patch("openviking.parse.parsers.pdf.lazy_import", return_value=fake_pdfplumber),
            patch.object(parser, "_extract_bookmarks", return_value=[]),
            patch.object(parser, "_detect_headings_by_font", return_value=[]),
        ):
            await parser._convert_local("dummy.pdf", storage=MagicMock(), resource_name="dummy")

        assert [page.close_count for page in pages] == [1, 1]
        assert [page.flush_count for page in pages] == [1, 1]

    def test_convert_local_places_font_headings_on_their_pages_and_closes_pages(self):
        parser = PDFParser()

        def chars(text: str, size: float, top: float) -> list[dict]:
            return [
                {"text": char, "size": size, "top": top, "x0": idx} for idx, char in enumerate(text)
            ]

        pages = [
            _FakeFontPage(
                page_number=1,
                chars=chars("Body text repeated", 10, 500) + chars("Heading", 14, 100),
            ),
            _FakeFontPage(
                page_number=2,
                chars=chars("Plain body", 10, 500),
            ),
            _FakeFontPage(
                page_number=3,
                chars=chars("More body", 10, 500),
            ),
            _FakeFontPage(
                page_number=4,
                chars=chars("Another heading", 14, 120),
            ),
        ]
        fake_pdf = SimpleNamespace(pages=pages)

        with patch("pdfplumber.open", return_value=nullcontext(fake_pdf)):
            markdown, _ = parser._convert_local_sync(Path("dummy.pdf"), storage=MagicMock())

        assert [line for line in markdown.splitlines() if line.startswith(("# ", "<!-- Page"))] == [
            "# Heading",
            "<!-- Page 1 -->",
            "<!-- Page 2 -->",
            "<!-- Page 3 -->",
            "# Another heading",
            "<!-- Page 4 -->",
        ]
        assert [page.close_count for page in pages] == [3, 2, 2, 2]
        assert [page.flush_count for page in pages] == [3, 2, 2, 2]


class TestExtractImages:
    """Test PDF XObject image extraction."""

    def setup_method(self):
        self.parser = PDFParser()

    def test_extract_image_renders_cropped_bbox_as_png(self, monkeypatch):
        pages = [_FakeImagePage(image_bytes=b"rendered-png") for _ in range(2)]
        parsers = [self.parser, PDFParser()]
        start = Barrier(2)
        rendering = Lock()
        original_render = _FakeCroppedPage.to_image

        def render(page, resolution):
            assert rendering.acquire(blocking=False), "Concurrent PDFium calls"
            try:
                # Native rendering releases the GIL; allow the other thread to run.
                time.sleep(0.05)
                return original_render(page, resolution)
            finally:
                rendering.release()

        monkeypatch.setattr(_FakeCroppedPage, "to_image", render)

        def extract(index):
            start.wait(timeout=5)
            return parsers[index]._extract_image_from_page(
                pages[index],
                {"x0": 10, "top": 20, "x1": 40, "bottom": 60},
            )

        with ThreadPoolExecutor(max_workers=2) as executor:
            assert list(executor.map(extract, range(2))) == [b"rendered-png"] * 2

        for parser, page in zip(parsers, pages, strict=True):
            assert page.crop_calls == [(10, 20, 40, 60)]
            assert page.cropped_page.resolution_calls == [parser.config.image_resolution]

    def test_extract_image_clamps_bbox_to_page_bounds(self):
        page = _FakeImagePage()

        self.parser._extract_image_from_page(
            page,
            {"x0": -5, "top": -10, "x1": 150, "bottom": 250},
        )

        assert page.crop_calls == [(0, 0, page.width, page.height)]

    def test_extract_image_returns_none_for_zero_area_bbox(self):
        page = _FakeImagePage()

        assert (
            self.parser._extract_image_from_page(
                page,
                {"x0": 30, "top": 40, "x1": 30, "bottom": 60},
            )
            is None
        )
        assert page.crop_calls == []

    def test_extract_image_returns_none_when_crop_fails(self):
        page = MagicMock(width=100, height=200)
        page.crop.side_effect = RuntimeError("crop failed")

        assert (
            self.parser._extract_image_from_page(
                page,
                {"x0": 10, "top": 20, "x1": 40, "bottom": 60},
            )
            is None
        )


@pytest.fixture
def pdf_text_source(tmp_path):
    def write(*, unmapped):
        font = (
            b"<< /Type /Font /Subtype /Type0 /BaseFont /Missing /Encoding /Identity-H "
            b"/DescendantFonts [5 0 R] >>"
            if unmapped
            else b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
        )
        text = b"<0001000200030004>" if unmapped else rb"(Healthy text and literal \(cid:123\))"
        stream = b"BT /F1 12 Tf 30 100 Td " + text + b" Tj ET\n"
        objects = [
            b"<< /Type /Catalog /Pages 2 0 R >>",
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 150] "
            b"/Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >>",
            font,
            b"<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Missing "
            b"/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> "
            b"/FontDescriptor << /Type /FontDescriptor /FontName /Missing /Flags 4 "
            b"/FontBBox [0 -200 1000 900] >> "
            b"/DW 500 >>",
            b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"endstream",
        ]
        data = bytearray(b"%PDF-1.4\n")
        offsets = [0]
        for number, obj in enumerate(objects, 1):
            offsets.append(len(data))
            data.extend(f"{number} 0 obj\n".encode() + obj + b"\nendobj\n")
        xref = len(data)
        data.extend(f"xref\n0 {len(offsets)}\n0000000000 65535 f \n".encode())
        for offset in offsets[1:]:
            data.extend(f"{offset:010} 00000 n \n".encode())
        data.extend(
            f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
        )
        source = tmp_path / "text.pdf"
        source.write_bytes(data)
        return source

    return write


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("strategy", "remote_failure"), [("local", False), ("auto", False), ("auto", True)]
)
async def test_pdf_rejects_unmapped_characters_before_writing_markdown(
    pdf_text_source, tmp_path, monkeypatch, strategy, remote_failure
):
    pytest.importorskip("pdfplumber")
    source = pdf_text_source(unmapped=True)
    endpoint = "http://127.0.0.1:1" if remote_failure else None
    parser = PDFParser(
        PDFConfig(strategy=strategy, mineru_endpoint=endpoint, heading_detection="none")
    )
    remote = AsyncMock(side_effect=OSError("offline"))
    monkeypatch.setattr(parser, "_convert_mineru", remote)
    monkeypatch.setattr("openviking_cli.utils.storage.get_storage", lambda: StoragePath(tmp_path))

    monkeypatch.setattr(
        parser,
        "_markdown_parser",
        SimpleNamespace(
            parse_content=AsyncMock(side_effect=AssertionError("PDF reached Markdown storage"))
        ),
    )

    result = await parser.parse(source)

    assert remote.await_count == int(remote_failure)
    assert result.temp_dir_path is None
    assert any("Page 1" in warning and "unmapped" in warning for warning in result.warnings)


@pytest.mark.asyncio
async def test_pdf_auto_prefers_configured_remote_parser(pdf_text_source, tmp_path, monkeypatch):
    pytest.importorskip("pdfplumber")
    parser = PDFParser(
        PDFConfig(strategy="auto", mineru_endpoint="http://127.0.0.1:1", heading_detection="none")
    )
    monkeypatch.setattr("openviking_cli.utils.storage.get_storage", lambda: StoragePath(tmp_path))
    monkeypatch.setattr(parser, "_convert_mineru", AsyncMock(return_value=("Recovered text", {})))

    markdown, _meta = await parser._convert_to_markdown(pdf_text_source(unmapped=True))

    assert markdown == "Recovered text"


@pytest.mark.asyncio
async def test_pdf_keeps_literal_cid_text(pdf_text_source, tmp_path):
    pytest.importorskip("pdfplumber")
    parser = PDFParser(PDFConfig(strategy="local", heading_detection="none"))

    markdown, _meta = await parser._convert_local(
        pdf_text_source(unmapped=False), storage=StoragePath(tmp_path)
    )

    assert "Healthy text and literal (cid:123)" in markdown
