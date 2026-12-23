import base64
import io
import struct

import pytest
from PIL import Image

from openviking.models.embedder.base import DenseEmbedderBase, EmbedResult
from openviking.utils.image_search import (
    build_multimodal_embedding_input,
    image_bytes_to_data_uri,
    image_bytes_to_model_data_uri,
    normalize_client_image_input,
)
from openviking_cli.utils.config.parser_config import ImageConfig


class TextOnlyEmbedder(DenseEmbedderBase):
    def embed(self, content, is_query=False):
        return EmbedResult(dense_vector=[1.0])

    def get_dimension(self) -> int:
        return 1


class MultimodalEmbedder(TextOnlyEmbedder):
    @property
    def supports_multimodal(self) -> bool:
        return True


def test_text_only_embedder_drops_image_parts():
    parts = build_multimodal_embedding_input(
        "cat photo",
        ["data:image/png;base64,YQ==", "viking://resources/photos/cat.png"],
    )

    assert parts == [
        {"type": "text", "text": "cat photo"},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,YQ=="}},
        {"type": "image_url", "image_url": {"url": "viking://resources/photos/cat.png"}},
    ]
    assert TextOnlyEmbedder("test").prepare_embedding_input(parts) == "cat photo"
    assert MultimodalEmbedder("test").prepare_embedding_input(parts) == parts


def test_image_helpers_accept_base64_bytes_and_image_uris(tmp_path):
    image_path = tmp_path / "sample.jpg"
    image_path.write_bytes(b"jpg")

    assert image_bytes_to_data_uri(b"png").startswith("data:image/png;base64,")
    assert normalize_client_image_input(image_path).startswith("data:image/jpeg;base64,")


def test_model_image_input_downsamples_jpeg_incompatible_modes():
    buf = io.BytesIO()
    Image.new("LA", (80, 220), color=(255, 255)).save(buf, format="PNG")

    data_uri = image_bytes_to_model_data_uri(
        buf.getvalue(),
        "large-la.png",
        config=ImageConfig(
            preview_max_dimension=64,
            max_file_size_mb=100.0,
            large_image_threshold_dimension=100,
        ),
    )

    assert data_uri.startswith("data:image/jpeg;base64,")
    _, encoded = data_uri.split(";base64,", 1)
    with Image.open(io.BytesIO(base64.b64decode(encoded))) as img:
        assert img.mode == "RGB"
        assert max(img.size) <= 64


def _decode_data_uri(data_uri: str) -> tuple[str, bytes]:
    header, encoded = data_uri.split(";base64,", 1)
    return header.removeprefix("data:"), base64.b64decode(encoded)


@pytest.mark.parametrize(
    ("fmt", "suffix", "mime"),
    [
        ("PNG", "png", "image/png"),
        ("JPEG", "jpg", "image/jpeg"),
        ("GIF", "gif", "image/gif"),
        ("WEBP", "webp", "image/webp"),
    ],
)
def test_model_image_input_keeps_universal_formats_unchanged(fmt, suffix, mime):
    buf = io.BytesIO()
    Image.new("RGB", (8, 8), color=(255, 0, 0)).save(buf, format=fmt)
    data = buf.getvalue()

    data_uri = image_bytes_to_model_data_uri(data, f"sample.{suffix}")

    got_mime, model_bytes = _decode_data_uri(data_uri)
    assert got_mime == mime
    assert model_bytes == data


@pytest.mark.parametrize(
    ("fmt", "suffix"),
    [
        ("BMP", "bmp"),
        ("TIFF", "tiff"),
        ("ICO", "ico"),
        ("SGI", "sgi"),
        ("JPEG2000", "jp2"),
        ("AVIF", "avif"),
    ],
)
def test_model_image_input_converts_non_universal_formats_to_png(fmt, suffix):
    buf = io.BytesIO()
    Image.new("RGBA", (32, 32), color=(10, 20, 30, 128)).save(buf, format=fmt)
    data = buf.getvalue()

    data_uri = image_bytes_to_model_data_uri(data, f"sample.{suffix}")

    mime, model_bytes = _decode_data_uri(data_uri)
    assert mime == "image/png"
    with Image.open(io.BytesIO(model_bytes)) as img:
        assert img.format == "PNG"
        assert img.size == (32, 32)


def test_model_image_input_detects_format_from_bytes_not_file_name():
    width = height = 2
    row_size = ((width * 3 + 3) // 4) * 4
    pixels = (b"\xff\x00\x00" * width).ljust(row_size, b"\x00") * height
    dib = struct.pack("<IiiHHIIiiII", 40, width, height, 1, 24, 0, len(pixels), 0, 0, 0, 0)
    dib += pixels

    data_uri = image_bytes_to_model_data_uri(dib, "mislabeled.png")

    mime, model_bytes = _decode_data_uri(data_uri)
    assert mime == "image/png"
    assert model_bytes.startswith(b"\x89PNG\r\n\x1a\n")


def test_model_image_input_downsamples_large_non_universal_format():
    buf = io.BytesIO()
    Image.new("RGB", (80, 220), color=(255, 0, 0)).save(buf, format="BMP")

    data_uri = image_bytes_to_model_data_uri(
        buf.getvalue(),
        "large.bmp",
        config=ImageConfig(
            preview_max_dimension=64,
            max_file_size_mb=100.0,
            large_image_threshold_dimension=100,
        ),
    )

    mime, model_bytes = _decode_data_uri(data_uri)
    assert mime == "image/jpeg"
    with Image.open(io.BytesIO(model_bytes)) as img:
        assert img.format == "JPEG"
        assert max(img.size) <= 64


def test_model_image_input_enforces_decode_pixel_budget(monkeypatch):
    import openviking.utils.image_input as image_input

    buf = io.BytesIO()
    Image.new("RGB", (8, 8), color=(255, 0, 0)).save(buf, format="PNG")
    monkeypatch.setattr(image_input, "MAX_IMAGE_INPUT_DECODE_PIXELS", 1)

    with pytest.raises(ValueError, match="pixel decode budget"):
        image_bytes_to_model_data_uri(buf.getvalue(), "sample.png")


def test_model_image_input_composites_transparent_large_image_on_white():
    buf = io.BytesIO()
    Image.new("RGBA", (80, 80), color=(0, 0, 0, 0)).save(buf, format="PNG")

    data_uri = image_bytes_to_model_data_uri(
        buf.getvalue(),
        "transparent.png",
        config=ImageConfig(
            preview_max_dimension=32,
            max_file_size_mb=100.0,
            large_image_threshold_dimension=10,
        ),
    )

    mime, model_bytes = _decode_data_uri(data_uri)
    assert mime == "image/jpeg"
    with Image.open(io.BytesIO(model_bytes)) as img:
        assert max(img.size) <= 32
        assert all(channel >= 250 for channel in img.getpixel((16, 16)))


def test_model_image_input_keeps_svg_unchanged():
    svg = b"<svg xmlns='http://www.w3.org/2000/svg'></svg>"

    data_uri = image_bytes_to_model_data_uri(svg, "sample.svg")

    mime, model_bytes = _decode_data_uri(data_uri)
    assert mime == "image/svg+xml"
    assert model_bytes == svg


def test_model_image_input_preserves_high_bit_depth_image_bytes():
    buf = io.BytesIO()
    Image.new("I;16", (8, 8), color=32768).save(buf, format="TIFF")
    data = buf.getvalue()

    data_uri = image_bytes_to_model_data_uri(data, "sample.tiff")

    mime, model_bytes = _decode_data_uri(data_uri)
    assert mime == "image/tiff"
    assert model_bytes == data


def test_model_image_input_rejects_large_high_bit_depth_image():
    buf = io.BytesIO()
    Image.new("I;16", (80, 80), color=32768).save(buf, format="TIFF")

    with pytest.raises(ValueError, match="Animated or high-bit-depth"):
        image_bytes_to_model_data_uri(
            buf.getvalue(),
            "large.tiff",
            config=ImageConfig(
                preview_max_dimension=32,
                max_file_size_mb=100.0,
                large_image_threshold_dimension=10,
            ),
        )


def test_model_image_input_keeps_undecodable_heic_bytes():
    data = b"\x00\x00\x00\x18ftypheic" + b"heic-data"

    data_uri = image_bytes_to_model_data_uri(data, "sample.heic")

    mime, model_bytes = _decode_data_uri(data_uri)
    assert mime == "image/heic"
    assert model_bytes == data
