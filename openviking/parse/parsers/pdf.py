# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
PDF parser for OpenViking.

Unified parser that converts PDF to Markdown then parses the result.
Supports dual strategy:
- Local: pdfplumber for direct conversion
- Remote: MinerU API for advanced conversion

This design simplifies PDF handling by delegating structure analysis
to the MarkdownParser after conversion.
"""

import asyncio
import base64
import hashlib
import io
import re
import threading
import time
import unicodedata
import zipfile
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Union

from pdfminer.layout import LTChar, LTLayoutContainer
from pdfminer.pdfinterp import PDFPageInterpreter
from pdfminer.pdfparser import PDFSyntaxError
from pdfminer.pdftypes import resolve1
from pdfminer.psparser import LIT, PSEOF

from openviking.observability.log_safety import safe_path_for_log, safe_uri_for_log
from openviking.parse.base import (
    NodeType,
    ParseResult,
    ResourceNode,
    create_parse_result,
    lazy_import,
)
from openviking.parse.image_rewrite import rewrite_image_targets, unwrap_link_destination
from openviking.parse.parsers.base_parser import BaseParser
from openviking.utils.time_utils import parse_iso_datetime
from openviking.utils.zip_safe import iter_safe_zip_members
from openviking_cli.exceptions import InvalidArgumentError, OpenVikingError
from openviking_cli.utils import get_logger
from openviking_cli.utils.config.parser_config import PDFConfig

logger = get_logger(__name__)

# PDFium is not thread-safe, even when rendering different documents.
_PDFIUM_LOCK = threading.Lock()

# Unicode EquivalentUnifiedIdeograph (18.0.0) for CJK Radicals Supplement (U+2E80..U+2EF3),
# 8 entries per row starting at 0x2E80; 0 marks unmapped code points (U+2E80, U+2E9A).
_CJK_RADICAL_SUPPLEMENT_HEX = (
    "0 5382 4E5B 4E5A 4E59 4EBB 5182 20628 "  # 2E80..2E87
    "5200 5202 535C 353E 5C0F 5C0F 5140 5C23 "  # 2E88..2E8F
    "5C22 21BC2 5DF3 5E7A 5F51 2B739 5FC4 5FC3 "  # 2E90..2E97
    "624C 6535 0 65E1 65E5 6708 6B7A 6BCD "  # 2E98..2E9F
    "6C11 6C35 6C3A 706C 722B 722B 4E2C 725B "  # 2EA0..2EA7
    "72AD 738B 24D14 76EE 793A 793B 25AD7 7CF9 "  # 2EA8..2EAF
    "7E9F 7F53 7F52 34C1 5197 2626B 7F8A 2634C "  # 2EB0..2EB7
    "2634B 8002 8080 807F 8089 26951 8279 8279 "  # 2EB8..2EBF
    "8279 864E 8864 8980 897F 89C1 89D2 278B2 "  # 2EC0..2EC7
    "8BA0 8D1D 27FB7 8F66 8FB6 8FB6 8FB6 9091 "  # 2EC8..2ECF
    "9485 9577 9578 957F 95E8 28E0F 961D 96E8 "  # 2ED0..2ED7
    "9752 97E6 9875 98CE 98DE 98DF 2967F 98E0 "  # 2ED8..2EDF
    "9963 29810 9A6C 9AA8 9B3C 9C7C 9E1F 5364 "  # 2EE0..2EE7
    "9EA6 9EC4 9EFE 6589 9F50 6B6F 9F7F 7ADC "  # 2EE8..2EEF
    "9F99 9F9C 4E80 9F9F"  # 2EF0..2EF3
)

# Chromium "Print to PDF" and similar producers emit radical-block code points in ToUnicode
# CMaps when a font shares glyphs between radicals and ideographs. Fold only the two radical
# blocks (U+2E80..U+2EF3 and Kangxi U+2F00..U+2FD5) instead of whole-text NFKC so code,
# ligatures, superscripts, and full-width forms stay untouched.
_CJK_RADICAL_TABLE = {
    **{
        0x2E80 + offset: target
        for offset, code in enumerate(_CJK_RADICAL_SUPPLEMENT_HEX.split())
        if (target := int(code, 16))
    },
    **{cp: ord(unicodedata.normalize("NFKC", chr(cp))) for cp in range(0x2F00, 0x2FD6)},
}


def _prepare_actual_text_layout(page: Any) -> None:
    """Use Chromium's per-glyph ActualText before pdfplumber builds words and tables."""
    from pdfplumber.page import Page, PDFPageAggregatorWithMarkedContent

    if not isinstance(page, Page) or hasattr(page, "_layout"):
        return

    class ActualTextAggregator(PDFPageAggregatorWithMarkedContent):
        candidate: Optional[tuple[LTLayoutContainer, int, str]] = None

        def begin_tag(self, tag, props=None):
            super().begin_tag(tag, props)
            # A nested tag invalidates the outer span. Never distribute a replacement
            # across multiple glyphs or reuse it for other occurrences of the glyph.
            self.candidate = None
            raw = props.get("ActualText") if isinstance(props, dict) else None
            if (
                not isinstance(raw, bytes)
                or len(raw) not in (4, 6)
                or not raw.startswith(b"\xfe\xff")
            ):
                return
            text = raw[2:].decode("utf-16-be", errors="replace")
            if len(text) == 1 and unicodedata.name(text, "").startswith("CJK UNIFIED IDEOGRAPH-"):
                self.candidate = self.cur_item, len(self.cur_item), text

        def end_tag(self):
            super().end_tag()
            if self.candidate is None:
                return
            parent, start, text = self.candidate
            self.candidate = None
            if parent is not self.cur_item or len(parent) != start + 1:
                return
            char = parent._objs[-1]
            if not isinstance(char, LTChar):
                return
            original = char.get_text()
            if len(original) == 1 and ord(original) in _CJK_RADICAL_TABLE:
                char._text = text

    # Populate the same page-local cache as Page.layout. Page.close() releases
    # it after each pass, and other PDF conversions keep their own interpreter.
    device = ActualTextAggregator(page.pdf.rsrcmgr, page.page_number, page.pdf.laparams)
    PDFPageInterpreter(page.pdf.rsrcmgr, device).process_page(page.page_obj)
    page._layout = device.get_result()


class PDFParser(BaseParser):
    """
    PDF parser with dual conversion strategy.

    Converts PDF → Markdown → ParseResult using MarkdownParser.
    When available, extracts PDF bookmarks/outlines and injects them as
    markdown headings so MarkdownParser can build a hierarchical directory
    structure instead of flat numbered files.

    Strategies:
    - "local": Use pdfplumber for text and table extraction
    - "mineru": Use MinerU API for advanced PDF processing
    - "auto": Try MinerU if configured, then fall back to local

    Examples:
        >>> # Local parsing
        >>> parser = PDFParser(PDFConfig(strategy="local"))
        >>> result = await parser.parse("document.pdf")

        >>> # Remote API parsing
        >>> config = PDFConfig(
        ...     strategy="mineru",
        ...     mineru_endpoint="http://127.0.0.1:8000"
        ... )
        >>> parser = PDFParser(config)
        >>> result = await parser.parse("document.pdf")
    """

    def __init__(self, config: Optional[PDFConfig] = None):
        """
        Initialize PDF parser.

        Args:
            config: PDFConfig instance (defaults to auto strategy)
        """
        self.config = config or PDFConfig()
        self.config.validate()

        # Lazy import MarkdownParser to avoid circular imports
        self._markdown_parser = None

    def _get_markdown_parser(self):
        """Lazy import and create MarkdownParser."""
        if self._markdown_parser is None:
            from openviking.parse.parsers.markdown import MarkdownParser

            self._markdown_parser = MarkdownParser(config=self.config)
        return self._markdown_parser

    @property
    def supported_extensions(self) -> List[str]:
        """List of supported file extensions."""
        return [".pdf"]

    async def parse(self, source: Union[str, Path], instruction: str = "", **kwargs) -> ParseResult:
        """
        Parse PDF file.

        Args:
            source: Path to PDF file
            **kwargs: Additional options (resource_name/source_name for original filename)

        Returns:
            ParseResult with document tree

        Raises:
            FileNotFoundError: If PDF file doesn't exist
            InvalidArgumentError: If the PDF structure is invalid
        """
        start_time = time.time()
        pdf_path = Path(source)

        # Get resource name from kwargs, prefer original filename from upload
        resource_name = kwargs.get("resource_name") or kwargs.get("source_name")

        if not pdf_path.exists():
            return create_parse_result(
                root=ResourceNode(type=NodeType.ROOT),
                source_path=str(pdf_path),
                source_format="pdf",
                parser_name="PDFParser",
                parse_time=time.time() - start_time,
                warnings=[f"File not found: {pdf_path}"],
            )

        try:
            # Step 1: Convert PDF to Markdown
            markdown_content, conversion_meta = await self._convert_to_markdown(
                pdf_path,
                resource_name=resource_name,
            )

            # Step 2: Parse Markdown using MarkdownParser, pass through resource name
            md_parser = self._get_markdown_parser()
            from openviking_cli.utils.storage import get_storage

            storage = get_storage()
            result = await md_parser.parse_content(
                markdown_content,
                source_path=str(pdf_path),
                resource_name=resource_name,
                source_name=resource_name,
                base_dir=pdf_path.parent,
                allowed_media_dirs=[storage.media_dir],
                split_content=kwargs.get("split_content", True),
                parse_output_store=kwargs.get("parse_output_store"),
            )

            # Step 3: Update metadata for PDF origin
            result.source_format = "pdf"  # Override markdown format
            result.parser_name = "PDFParser"
            result.parser_version = "2.0"
            result.parse_time = time.time() - start_time
            result.meta.update(conversion_meta)
            result.meta["pdf_strategy"] = self.config.strategy
            result.meta["pdf_strategy_effective"] = conversion_meta["strategy"]
            result.meta["intermediate_markdown_length"] = len(markdown_content)
            result.meta["intermediate_markdown_preview"] = markdown_content[:500]

            logger.debug(
                "PDF parsed path=%s markdown_chars=%d duration=%.2fs",
                safe_path_for_log(str(pdf_path)),
                len(markdown_content),
                result.parse_time,
            )

            return result

        except OpenVikingError:
            raise
        except Exception as e:
            logger.info(
                "PDF parsing failed; returning empty result path=%s error_type=%s degraded=true",
                safe_path_for_log(str(pdf_path)),
                type(e).__name__,
            )
            return create_parse_result(
                root=ResourceNode(type=NodeType.ROOT),
                source_path=str(pdf_path),
                source_format="pdf",
                parser_name="PDFParser",
                parse_time=time.time() - start_time,
                warnings=[f"Failed to parse PDF: {e}"],
            )

    async def _convert_to_markdown(
        self,
        pdf_path: Path,
        resource_name: Optional[str] = None,
    ) -> tuple[str, Dict[str, Any]]:
        """
        Convert PDF to Markdown using configured strategy.

        Args:
            pdf_path: Path to PDF file
            resource_name: Optional resource name for organizing saved images

        Returns:
            Tuple of (markdown_content, metadata_dict)

        Raises:
            ValueError: If the configured strategy is unknown
        """
        strategy = self.config.strategy
        if strategy == "mineru":
            return await self._convert_mineru(pdf_path, resource_name=resource_name)

        if strategy == "auto" and self.config.mineru_endpoint:
            try:
                return await self._convert_mineru(pdf_path, resource_name=resource_name)
            except Exception as exc:
                logger.info(
                    "MinerU conversion failed; using local error_type=%s degraded=true",
                    type(exc).__name__,
                )

        if strategy in ("local", "auto"):
            return await self._convert_local(pdf_path, resource_name=resource_name)
        raise ValueError(f"Unknown strategy: {strategy}")

    async def _convert_local(
        self, pdf_path: Path, storage=None, resource_name: Optional[str] = None
    ) -> tuple[str, Dict[str, Any]]:
        # pdfplumber / pdfminer 的解析与图片/表格提取通常是 CPU/IO 密集且为同步实现，
        # 放到线程池中执行，避免阻塞事件循环。
        return await asyncio.to_thread(self._convert_local_sync, pdf_path, storage, resource_name)

    def _convert_local_sync(
        self, pdf_path: Path, storage=None, resource_name: Optional[str] = None
    ) -> tuple[str, Dict[str, Any]]:
        """同步版：用 pdfplumber 将 PDF 转 Markdown。

        该方法会在 :meth:`_convert_local` 中通过 asyncio.to_thread 调用。
        """
        pdfplumber = lazy_import("pdfplumber")
        from pdfplumber.utils.exceptions import PdfminerException

        # Import storage utilities
        if storage is None:
            from openviking_cli.utils.storage import get_storage

            storage = get_storage()

        if resource_name is None:
            resource_name = pdf_path.stem

        parts = []
        failed_images = 0
        meta = {
            "strategy": "local",
            "library": "pdfplumber",
            "pages_processed": 0,
            "images_extracted": 0,
            "images_deduplicated": 0,
            "tables_extracted": 0,
            "bookmarks_found": 0,
            "bookmarks_resolved": 0,
            "bookmarks_unresolved": 0,
            "headings_found": 0,
            "heading_source": "none",
        }

        try:
            with pdfplumber.open(str(pdf_path)) as pdf:
                meta["total_pages"] = len(pdf.pages)

                # Extract structure (bookmarks → font fallback)
                detection_mode = self.config.heading_detection
                bookmarks = []
                raw_bookmarks = []
                heading_source = "none"

                if detection_mode in ("bookmarks", "auto"):
                    raw_bookmarks = self._extract_bookmarks(pdf)
                    meta["bookmarks_found"] = len(raw_bookmarks)
                    bookmarks = [bm for bm in raw_bookmarks if bm["page_num"] is not None]
                    meta["bookmarks_resolved"] = len(bookmarks)
                    meta["bookmarks_unresolved"] = len(raw_bookmarks) - len(bookmarks)

                    if bookmarks:
                        heading_source = "bookmarks"
                    elif raw_bookmarks:
                        logger.info(
                            "Bookmark detection found %d entries but none resolved to pages; "
                            "ignoring bookmark headings",
                            len(raw_bookmarks),
                        )

                if not bookmarks and detection_mode in ("font", "auto"):
                    bookmarks = self._detect_headings_by_font(pdf)
                    if bookmarks:
                        heading_source = "font_analysis"

                meta["headings_found"] = len(bookmarks)
                meta["heading_source"] = heading_source
                logger.debug(
                    "PDF headings detected source=%s headings=%d bookmarks=%d resolved=%d unresolved=%d",
                    heading_source,
                    len(bookmarks),
                    meta["bookmarks_found"],
                    meta["bookmarks_resolved"],
                    meta["bookmarks_unresolved"],
                )

                # Group bookmarks by page_num
                bookmarks_by_page = defaultdict(list)
                for bm in bookmarks:
                    page = bm["page_num"]
                    if page is None:
                        continue
                    bookmarks_by_page[page].append(bm)

                for page_num, page in enumerate(pdf.pages, 1):
                    try:
                        # Inject headings before page text
                        page_bookmarks = bookmarks_by_page.get(page_num, [])
                        for bm in page_bookmarks:
                            heading_prefix = "#" * bm["level"]
                            title = bm["title"].translate(_CJK_RADICAL_TABLE)
                            parts.append(f"\n{heading_prefix} {title}\n")

                        # Extract text
                        _prepare_actual_text_layout(page)
                        text = page.extract_text()
                        # Check glyphs so literal text such as "(cid:123)" remains valid.
                        if any(re.fullmatch(r"\(cid:\d+\)", char["text"]) for char in page.chars):
                            raise ValueError(
                                f"Page {page_num} contains unmapped PDF characters; "
                                "use an OCR-capable PDF parser"
                            )
                        if text and text.strip():
                            # Add page marker as HTML comment
                            parts.append(
                                f"<!-- Page {page_num} -->\n{text.translate(_CJK_RADICAL_TABLE).strip()}"
                            )
                            meta["pages_processed"] += 1

                        # Extract tables
                        tables = page.extract_tables()
                        for table_idx, table in enumerate(tables or []):
                            if table and len(table) > 0:
                                md_table = self._format_table_markdown(table)
                                if md_table:
                                    parts.append(
                                        f"<!-- Page {page_num} Table {table_idx + 1} -->\n{md_table}"
                                    )
                                    meta["tables_extracted"] += 1

                        # Extract images.
                        #
                        # A page can stack several image XObjects on the exact same
                        # spot — print-to-PDF producers routinely emit a background
                        # layer plus a content layer. Since extraction rasterises the
                        # page *region* rather than the XObject itself, every one of
                        # them renders to identical bytes. Skip the repeats: bbox
                        # first, which avoids the (expensive) render entirely, then a
                        # content hash as a backstop. Both sets are per-page, so a
                        # header logo repeated across pages is still kept once per
                        # page.
                        images = page.images
                        seen_boxes = set()
                        seen_digests = set()
                        for img_idx, img in enumerate(images or []):
                            try:
                                bbox_key = (
                                    round(img["x0"], 1),
                                    round(img["top"], 1),
                                    round(img["x1"], 1),
                                    round(img["bottom"], 1),
                                )
                                if bbox_key in seen_boxes:
                                    meta["images_deduplicated"] += 1
                                    continue
                                seen_boxes.add(bbox_key)

                                # Extract image using underlying PDF object
                                image_obj = self._extract_image_from_page(page, img)
                                if image_obj:
                                    # Dedup only — md5 keeps this cheap, and the
                                    # flag keeps it working on FIPS-locked hosts.
                                    digest = hashlib.md5(image_obj, usedforsecurity=False).digest()
                                    if digest in seen_digests:
                                        meta["images_deduplicated"] += 1
                                        continue
                                    seen_digests.add(digest)

                                    # Save image
                                    filename = f"page{page_num}_img{img_idx + 1}"
                                    image_path = storage.save_image(
                                        resource_name, image_obj, filename=filename
                                    )

                                    # Generate path relative to the media root.
                                    rel_path = image_path.relative_to(storage.media_dir)
                                    parts.append(
                                        f"<!-- Page {page_num} Image {img_idx + 1} -->\n"
                                        f"![Page {page_num} Image {img_idx + 1}]({rel_path})"
                                    )
                                    meta["images_extracted"] += 1
                            except Exception as img_err:
                                failed_images += 1
                                logger.debug(
                                    "PDF image extraction failed page=%d image=%d error_type=%s",
                                    page_num,
                                    img_idx + 1,
                                    type(img_err).__name__,
                                )
                    finally:
                        self._release_page_cache(page)

            if failed_images:
                logger.info(
                    "PDF image extraction incomplete failed=%d degraded=true", failed_images
                )
            if not parts:
                logger.info(
                    "PDF content empty; returning empty result path=%s degraded=true",
                    safe_path_for_log(str(pdf_path)),
                )
                return "", meta

            markdown_content = "\n\n".join(parts)
            logger.debug(
                "Local PDF conversion completed pages=%d total_pages=%d headings=%d images=%d deduplicated=%d tables=%d markdown_chars=%d",
                meta["pages_processed"],
                meta["total_pages"],
                meta["headings_found"],
                meta["images_extracted"],
                meta["images_deduplicated"],
                meta["tables_extracted"],
                len(markdown_content),
            )

            return markdown_content, meta

        except Exception as e:
            # pdfplumber wraps the original pdfminer error as its first argument.
            error = e.args[0] if isinstance(e, PdfminerException) else e
            if isinstance(error, (PDFSyntaxError, PSEOF)):
                raise InvalidArgumentError(
                    f"Invalid PDF file: {pdf_path.name}. Error: {error}"
                ) from e
            logger.debug("Local PDF conversion failed error_type=%s", type(e).__name__)
            raise

    @staticmethod
    def _release_page_cache(page: Any) -> None:
        """Release pdfplumber/pdfminer per-page caches when available."""
        close = getattr(page, "close", None)
        if callable(close):
            try:
                close()
                return
            except Exception:
                pass

        flush_cache = getattr(page, "flush_cache", None)
        if callable(flush_cache):
            try:
                flush_cache()
            except Exception:
                pass

    def _extract_bookmarks(self, pdf) -> List[Dict[str, Any]]:
        """Extract bookmark structure from PDF outlines.

        Returns: [{level: int, title: str, page_num: int(1-based)}]
        """
        try:
            if not hasattr(pdf, "doc") or not hasattr(pdf.doc, "get_outlines"):
                return []

            outlines = list(pdf.doc.get_outlines())
            if not outlines:
                return []

            page_ref_to_num = self._build_page_number_map(pdf)

            bookmarks = []
            for level, title, dest, action, _se in outlines:
                if not title or not title.strip():
                    continue

                page_num = None
                try:
                    if not dest and action:
                        resolved_action = resolve1(action)
                        if isinstance(resolved_action, dict) and resolved_action.get("S") == LIT(
                            "GoTo"
                        ):
                            dest = resolve1(resolved_action.get("D"))
                    if isinstance(dest, (list, tuple)) and dest:
                        page_num = self._resolve_bookmark_page(
                            dest[0], page_ref_to_num, len(pdf.pages)
                        )
                except Exception:
                    pass

                bookmarks.append(
                    {
                        "level": min(max(level, 1), 6),
                        "title": title.strip(),
                        "page_num": page_num,
                    }
                )

            return bookmarks

        except Exception as e:
            logger.info(
                "PDF bookmark extraction failed; using alternate headings error_type=%s degraded=true",
                type(e).__name__,
            )
            return []

    def _build_page_number_map(self, pdf) -> Dict[int, int]:
        """Build a lookup from PDF page object ids to 1-based page numbers.

        pdfminer outlines and link annotations reference page objects by object id.
        In pdfplumber these ids are exposed as ``page.page_obj.pageid``; some mocks
        or alternate inputs may still expose ``objid``, so we keep both.
        """
        page_ref_to_num: Dict[int, int] = {}
        for page_num, page in enumerate(pdf.pages, 1):
            page_obj = getattr(page, "page_obj", None)
            if page_obj is None:
                continue

            for attr_name in ("pageid", "objid"):
                ref_id = getattr(page_obj, attr_name, None)
                if isinstance(ref_id, int):
                    page_ref_to_num.setdefault(ref_id, page_num)

        return page_ref_to_num

    def _resolve_bookmark_page(
        self, page_ref: Any, page_ref_to_num: Dict[int, int], total_pages: int
    ) -> Optional[int]:
        """Resolve a bookmark destination to a 1-based page number."""
        ref_id = getattr(page_ref, "objid", None)
        if isinstance(ref_id, int):
            return page_ref_to_num.get(ref_id)

        if isinstance(page_ref, int):
            # 0-based integer page index (common in many PDF producers)
            candidate = page_ref + 1
            if 1 <= candidate <= total_pages:
                return candidate
            return None

        if hasattr(page_ref, "resolve"):
            resolved = page_ref.resolve()
            for attr_name in ("pageid", "objid"):
                resolved_id = getattr(resolved, attr_name, None)
                if isinstance(resolved_id, int):
                    return page_ref_to_num.get(resolved_id)

        return None

    def _detect_headings_by_font(self, pdf) -> List[Dict[str, Any]]:
        """Detect headings by font size analysis.

        Returns: [{level: int, title: str, page_num: int(1-based)}]
        """
        try:
            # Step 1: Sample font size distribution (every 5th page)
            size_counter: Counter = Counter()
            sample_pages = pdf.pages[::5]
            for page in sample_pages:
                try:
                    for char in page.chars:
                        if char["text"].strip():
                            rounded = round(char["size"] * 2) / 2
                            size_counter[rounded] += 1
                finally:
                    self._release_page_cache(page)

            if not size_counter:
                return []

            # Step 2: Determine body font size and heading font sizes
            body_size = size_counter.most_common(1)[0][0]
            min_delta = self.config.font_heading_min_delta

            heading_sizes = sorted(
                [
                    s
                    for s, count in size_counter.items()
                    if s >= body_size + min_delta and count < size_counter[body_size] * 0.5
                ],
                reverse=True,
            )

            max_levels = self.config.max_heading_levels
            heading_sizes = heading_sizes[:max_levels]

            if not heading_sizes:
                logger.debug("Font analysis completed body_size=%s heading_count=0", body_size)
                return []

            size_to_level = {s: i + 1 for i, s in enumerate(heading_sizes)}
            logger.debug(
                "Font analysis completed body_size=%s heading_count=%d",
                body_size,
                len(heading_sizes),
            )

            # Step 3: Extract heading text page by page
            headings: List[Dict[str, Any]] = []

            def flush_line(chars_to_flush: list, page_num: int) -> None:
                if not chars_to_flush:
                    return
                title = "".join(c["text"] for c in chars_to_flush).strip()
                size = round(chars_to_flush[0]["size"] * 2) / 2

                if len(title) < 2:
                    return
                if len(title) > 100:
                    return
                if title.isdigit():
                    return
                if re.match(r"^[\d\s.·…]+$", title):
                    return

                headings.append(
                    {
                        "level": size_to_level[size],
                        "title": title,
                        "page_num": page_num,
                    }
                )

            for page in pdf.pages:
                _prepare_actual_text_layout(page)
                try:
                    page_num = page.page_number
                    chars = sorted(page.chars, key=lambda c: (c["top"], c["x0"]))

                    current_line_chars: list = []
                    current_top = None

                    for char in chars:
                        # Performance: headings won't appear in bottom 70% of page
                        if char["top"] > page.height * 0.3:
                            flush_line(current_line_chars, page_num)
                            current_line_chars = []
                            break

                        rounded_size = round(char["size"] * 2) / 2
                        if rounded_size not in size_to_level:
                            flush_line(current_line_chars, page_num)
                            current_line_chars = []
                            current_top = None
                            continue

                        # Same line check (top offset < 2pt)
                        if current_top is not None and abs(char["top"] - current_top) > 2:
                            flush_line(current_line_chars, page_num)
                            current_line_chars = []

                        current_line_chars.append(char)
                        current_top = char["top"]

                    flush_line(current_line_chars, page_num)
                finally:
                    self._release_page_cache(page)

            # Step 4: Deduplicate - filter headers appearing on >30% of pages
            title_page_count: Counter = Counter(h["title"] for h in headings)
            total_pages = len(pdf.pages)
            header_titles = {t for t, c in title_page_count.items() if c > total_pages * 0.3}
            headings = [h for h in headings if h["title"] not in header_titles]

            logger.debug(
                "Font headings detected total=%d filtered=%d", len(headings), len(header_titles)
            )
            return headings

        except Exception as e:
            logger.info(
                "Font heading detection failed; omitting headings error_type=%s degraded=true",
                type(e).__name__,
            )
            return []

    def _extract_image_from_page(self, page, img_info: dict) -> Optional[bytes]:
        """
        Extract a PDF image as valid PNG bytes.

        Renders the image's bounding box on the page to a raster PNG via
        pdfplumber's ``crop().to_image()`` instead of returning the raw decoded
        XObject stream (which is not a valid image file and cannot be opened).

        Args:
            page: pdfplumber page object
            img_info: Image metadata from page.images

        Returns:
            PNG-encoded image bytes or None if extraction fails
        """
        try:
            # pdfplumber coordinates: ``top`` is measured from the top of the page.
            bbox = (
                max(0, img_info["x0"]),
                max(0, img_info["top"]),
                min(page.width, img_info["x1"]),
                min(page.height, img_info["bottom"]),
            )

            # Skip degenerate / zero-area boxes that cannot be cropped.
            if bbox[2] <= bbox[0] or bbox[3] <= bbox[1]:
                return None

            cropped = page.crop(bbox)
            with _PDFIUM_LOCK:
                page_image = cropped.to_image(resolution=self.config.image_resolution)

            buffer = io.BytesIO()
            page_image.save(buffer, format="PNG")
            return buffer.getvalue()

        except Exception as e:
            logger.debug("PDF image extraction failed error_type=%s", type(e).__name__)
            return None

    async def _convert_mineru(
        self,
        pdf_path: Path,
        storage=None,
        resource_name: Optional[str] = None,
    ) -> tuple[str, Dict[str, Any]]:
        """Convert a PDF with MinerU and persist images referenced by its Markdown."""
        httpx = lazy_import("httpx")
        if not self.config.mineru_endpoint:
            raise ValueError("MinerU endpoint not configured")

        base = self.config.mineru_endpoint.rstrip("/")
        meta = {
            "strategy": "mineru",
            "endpoint": self.config.mineru_endpoint,
            "api_version": None,
        }
        token = self.config.mineru_token
        async with httpx.AsyncClient(timeout=self.config.mineru_timeout) as client:
            if token:
                headers = {"Authorization": f"Bearer {token}"}
                batch_id = await self._mineru_upload_batch(client, base, headers, pdf_path)
                markdown, images = await self._mineru_batch_result(client, base, headers, batch_id)
                meta.update(api_version="v4", task_id=batch_id)
            else:
                url = base if base.endswith("/file_parse") else f"{base}/file_parse"
                data = dict(self.config.mineru_bodys or {}, return_images=True)
                logger.debug("Calling MinerU API endpoint=%s", safe_uri_for_log(url))
                with pdf_path.open("rb") as pdf:
                    response = await client.post(
                        url,
                        files={"files": (pdf_path.name, pdf, "application/pdf")},
                        data=data,
                    )
                response.raise_for_status()
                result = response.json()
                if result.get("status") != "completed":
                    raise ValueError(f"MinerU task not completed: {result.get('status')}")
                results = result.get("results") or {}
                file_result = results.get(pdf_path.name) or next(iter(results.values()), {})
                status = (file_result.get("status") or file_result.get("state") or "").lower()
                error = (
                    file_result.get("err_msg")
                    or file_result.get("err_no")
                    or file_result.get("error")
                )
                if error or status in (
                    "failed",
                    "failure",
                    "error",
                    "aborted",
                    "cancelled",
                    "canceled",
                    "timeout",
                    "rejected",
                ):
                    raise ValueError(f"MinerU failed to convert {pdf_path.name}: {error or status}")
                markdown = file_result.get("md_content") or ""
                images = file_result.get("images") or {}
                meta.update(
                    api_version=result.get("version"),
                    backend=result.get("backend"),
                    task_id=result.get("task_id"),
                )
                started_at, completed_at = result.get("started_at"), result.get("completed_at")
                if started_at and completed_at:
                    meta["processing_time"] = (
                        parse_iso_datetime(completed_at) - parse_iso_datetime(started_at)
                    ).total_seconds()

        if not markdown:
            logger.info(
                "MinerU returned empty content path=%s degraded=true",
                safe_path_for_log(str(pdf_path)),
            )
        elif images:
            markdown, images_saved = self._store_mineru_images(
                markdown, images, storage, resource_name or pdf_path.stem
            )
            if images_saved:
                meta["images_saved"] = images_saved
        logger.debug("MinerU conversion completed markdown_chars=%d", len(markdown))
        return markdown, meta

    async def _mineru_upload_batch(
        self, client, base: str, headers: dict[str, str], pdf_path: Path
    ) -> str:
        payload = {"model_version": "vlm", **(self.config.mineru_bodys or {})}
        payload["files"] = [{"name": pdf_path.name}]
        response = await client.post(f"{base}/file-urls/batch", json=payload, headers=headers)
        data = self._mineru_batch_data(response)
        batch_id = data.get("batch_id")
        file_urls = data.get("file_urls")
        if not batch_id or not file_urls:
            raise ValueError("MinerU did not return a batch ID and upload URL")
        # Signed storage URLs are independent of the MinerU bearer credential.
        upload = await client.put(
            file_urls[0], content=await asyncio.to_thread(pdf_path.read_bytes)
        )
        upload.raise_for_status()
        return batch_id

    async def _mineru_batch_result(
        self, client, base: str, headers: dict[str, str], batch_id: str
    ) -> tuple[str, dict[str, bytes]]:
        url = f"{base}/extract-results/batch/{batch_id}"
        deadline = time.monotonic() + self.config.mineru_timeout
        while (remaining := deadline - time.monotonic()) > 0:
            response = await client.get(url, headers=headers, timeout=remaining)
            result = self._mineru_batch_data(response)["extract_result"][0]
            state = result["state"]
            if state == "done":
                archive = await client.get(result["full_zip_url"], follow_redirects=True)
                archive.raise_for_status()
                return await asyncio.to_thread(self._read_mineru_archive, archive.content)
            if state not in ("waiting-file", "pending", "running", "converting"):
                raise ValueError(
                    f"MinerU batch {batch_id} failed: {result.get('err_msg') or state}"
                )
            await asyncio.sleep(min(5.0, max(0.0, deadline - time.monotonic())))
        raise TimeoutError(f"MinerU batch {batch_id} did not finish in time")

    @staticmethod
    def _mineru_batch_data(response) -> dict[str, Any]:
        response.raise_for_status()
        payload = response.json()
        if payload["code"] != 0:
            raise ValueError(f"MinerU returned code {payload['code']}: {payload.get('msg')}")
        return payload["data"]

    @staticmethod
    def _read_mineru_archive(content: bytes) -> tuple[str, dict[str, bytes]]:
        with zipfile.ZipFile(io.BytesIO(content)) as archive:
            members = {
                path: member
                for path, member in iter_safe_zip_members(archive)
                if not member.filename.endswith(("/", "\\"))
            }
            markdown = next((path for path in members if path.name == "full.md"), None)
            if markdown is None:
                raise ValueError("MinerU result archive has no Markdown file")
            images_dir = markdown.parent / "images"
            images = {
                path.name: archive.read(member)
                for path, member in members.items()
                if path.parent == images_dir
            }
            return archive.read(members[markdown]).decode("utf-8", errors="replace"), images

    @staticmethod
    def _store_mineru_images(
        markdown: str, images: dict[str, str | bytes], storage, resource_name: str
    ) -> tuple[str, int]:
        if storage is None:
            from openviking_cli.utils.storage import get_storage

            storage = get_storage()

        refs = {}
        failed = 0
        for name, image in images.items():
            try:
                # /file_parse embeds base64 data URLs, while v4 returns raw image files.
                data = (
                    base64.b64decode(image.split(",", 1)[-1]) if isinstance(image, str) else image
                )
                path = Path(name.replace("\\", "/"))
                if not path.name:
                    raise ValueError("MinerU image has no file name")
                target = storage.save_image(
                    resource_name, data, filename=path.stem, extension=path.suffix or ".png"
                )
                relative_target = target.relative_to(storage.media_dir).as_posix()
                refs[path.as_posix()] = relative_target
                if path.parent == Path("."):
                    # MinerU can key the image by basename while linking under images/.
                    refs.setdefault(f"images/{path.name}", relative_target)
            except Exception as exc:
                failed += 1
                logger.debug(
                    "MinerU image save failed path=%s error_type=%s",
                    safe_path_for_log(name),
                    type(exc).__name__,
                )
        if failed:
            logger.info("MinerU image extraction incomplete failed=%d degraded=true", failed)
        if refs:

            def resolve_target(reference: str) -> str | None:
                path = unwrap_link_destination(reference)
                target = refs.get(Path(path).as_posix())
                if target is not None and path != reference.strip():
                    return f"<{target}>"
                return target

            markdown, _ = rewrite_image_targets(markdown, resolve_target)
        return markdown, len(set(refs.values()))

    def _format_table_markdown(self, table: List[List[Optional[str]]]) -> str:
        """
        Convert table data to Markdown table format.

        Args:
            table: 2D array of table cells

        Returns:
            Markdown table string

        Examples:
            >>> table = [["Name", "Age"], ["Alice", "30"], ["Bob", "25"]]
            >>> print(parser._format_table_markdown(table))
            | Name | Age |
            | --- | --- |
            | Alice | 30 |
            | Bob | 25 |
        """
        if not table or not table[0]:
            return ""

        # Clean cells and handle None values
        def clean_cell(cell):
            if cell is None:
                return ""
            return "<br>".join(
                str(cell).translate(_CJK_RADICAL_TABLE).strip().replace("|", "\\|").splitlines()
            )

        lines = []

        # Header row
        header = table[0]
        header_cells = [clean_cell(cell) for cell in header]
        lines.append("| " + " | ".join(header_cells) + " |")

        # Separator row
        separator = ["---"] * len(header)
        lines.append("| " + " | ".join(separator) + " |")

        # Data rows
        for row in table[1:]:
            # Pad row to match header length
            padded_row = row + [None] * (len(header) - len(row))
            cells = [clean_cell(cell) for cell in padded_row[: len(header)]]
            lines.append("| " + " | ".join(cells) + " |")

        return "\n".join(lines)

    async def parse_content(
        self, content: str, source_path: Optional[str] = None, instruction: str = "", **kwargs
    ) -> ParseResult:
        """
        Parse PDF content string.

        Note: This method is not recommended for PDFParser as it requires
        file path for conversion tools. Use parse() with file path instead.

        Args:
            content: PDF content (not supported)
            source_path: Optional source path
            **kwargs: Additional options

        Raises:
            NotImplementedError: PDFParser requires file path
        """
        raise NotImplementedError(
            "PDFParser does not support parsing content strings. "
            "Use parse() with a file path instead."
        )
