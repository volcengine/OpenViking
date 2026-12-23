# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Magic-byte image format detection edge cases."""

from openviking.utils.multimodal import detect_image_format_or_none

_SVG = b"<svg xmlns='http://www.w3.org/2000/svg'></svg>"


def test_detect_svg_without_bom():
    assert detect_image_format_or_none(_SVG) == "image/svg+xml"


def test_detect_svg_prefixed_by_utf8_bom():
    assert detect_image_format_or_none(b"\xef\xbb\xbf" + _SVG) == "image/svg+xml"


def test_detect_xml_prolog_svg_prefixed_by_utf8_bom():
    payload = b'<?xml version="1.0" encoding="UTF-8"?>\n<svg></svg>'
    assert detect_image_format_or_none(b"\xef\xbb\xbf" + payload) == "image/svg+xml"


def test_detect_svg_prefixed_by_utf16_le_bom():
    encoded = ("\ufeff" + _SVG.decode("ascii")).encode("utf-16-le")
    assert detect_image_format_or_none(encoded) == "image/svg+xml"


def test_detect_svg_prefixed_by_utf16_be_bom():
    encoded = ("\ufeff" + _SVG.decode("ascii")).encode("utf-16-be")
    assert detect_image_format_or_none(encoded) == "image/svg+xml"


def test_detect_unknown_bytes_returns_none():
    assert detect_image_format_or_none(b"not an image at all") is None
