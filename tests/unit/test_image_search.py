import base64
import io

import pytest
from PIL import Image

from openviking.models.embedder.base import DenseEmbedderBase, EmbedResult
from openviking.utils.image_search import (
    build_multimodal_embedding_input,
    image_bytes_to_data_uri,
    image_bytes_to_model_data_uri,
    normalize_client_image_input,
    prepare_image_bytes_for_model,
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


def test_model_image_input_normalizes_formats_and_downscales():
    png = io.BytesIO()
    Image.new("RGB", (8, 8), color=(255, 0, 0)).save(png, format="PNG")
    png_data = png.getvalue()
    mime, model_bytes = _decode_data_uri(image_bytes_to_model_data_uri(png_data, "sample.png"))
    assert mime == "image/png"
    assert model_bytes == png_data

    bmp = io.BytesIO()
    Image.new("RGBA", (32, 32), color=(10, 20, 30, 128)).save(bmp, format="BMP")
    mime, model_bytes = _decode_data_uri(image_bytes_to_model_data_uri(bmp.getvalue(), "a.bmp"))
    assert mime == "image/png"
    with Image.open(io.BytesIO(model_bytes)) as img:
        assert img.format == "PNG"
        assert img.size == (32, 32)

    large = io.BytesIO()
    Image.new("RGB", (80, 220), color=(255, 0, 0)).save(large, format="BMP")
    mime, model_bytes = _decode_data_uri(
        image_bytes_to_model_data_uri(
            large.getvalue(),
            "large.bmp",
            config=ImageConfig(
                preview_max_dimension=64,
                max_file_size_mb=100.0,
                large_image_threshold_dimension=100,
            ),
        )
    )
    assert mime == "image/jpeg"
    with Image.open(io.BytesIO(model_bytes)) as img:
        assert max(img.size) <= 64


def test_model_image_input_decode_budget_and_high_bit_depth(monkeypatch):
    import openviking.utils.image_input as image_input

    with monkeypatch.context() as m:
        m.setattr(image_input, "MAX_IMAGE_INPUT_DECODE_PIXELS", 1)
        small_png = io.BytesIO()
        Image.new("RGB", (8, 8), color=(255, 0, 0)).save(small_png, format="PNG")
        with pytest.raises(ValueError, match="pixel decode budget"):
            image_bytes_to_model_data_uri(small_png.getvalue(), "sample.png")

        large_png = io.BytesIO()
        Image.new("RGB", (80, 80), color=(255, 0, 0)).save(large_png, format="PNG")
        prepared = prepare_image_bytes_for_model(
            large_png.getvalue(),
            config=ImageConfig(
                preview_max_dimension=32,
                max_file_size_mb=100.0,
                large_image_threshold_dimension=100,
            ),
        )
        with Image.open(io.BytesIO(prepared)) as img:
            assert img.format == "JPEG"
            assert max(img.size) <= 32

    small = io.BytesIO()
    Image.new("I;16", (8, 8), color=32768).save(small, format="TIFF")
    small_data = small.getvalue()
    mime, model_bytes = _decode_data_uri(
        image_bytes_to_model_data_uri(small_data, "sample.tiff")
    )
    assert mime == "image/tiff"
    assert model_bytes == small_data

    large = io.BytesIO()
    Image.new("I;16", (80, 80), color=32768).save(large, format="TIFF")
    with pytest.raises(ValueError, match="Animated or high-bit-depth"):
        image_bytes_to_model_data_uri(
            large.getvalue(),
            "large.tiff",
            config=ImageConfig(
                preview_max_dimension=32,
                max_file_size_mb=100.0,
                large_image_threshold_dimension=10,
            ),
        )
