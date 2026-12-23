# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Magic-byte image format detection edge cases."""

from openviking.utils.multimodal import detect_image_format_or_none

_SVG = b"<svg xmlns='http://www.w3.org/2000/svg'></svg>"


def test_detect_svg_with_optional_bom_and_unknown_bytes():
    for payload in (
        _SVG,
        b"\xef\xbb\xbf" + _SVG,
        b'\xef\xbb\xbf<?xml version="1.0" encoding="UTF-8"?>\n<svg></svg>',
        ("\ufeff" + _SVG.decode("ascii")).encode("utf-16-le"),
        ("\ufeff" + _SVG.decode("ascii")).encode("utf-16-be"),
    ):
        assert detect_image_format_or_none(payload) == "image/svg+xml"
    assert detect_image_format_or_none(b"not an image at all") is None
