# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Media-related utilities for OpenViking."""

import asyncio
import inspect
import re
import tempfile
from pathlib import Path
from typing import TYPE_CHECKING, Any, Dict, Optional

from openviking.core.path_variables import CalendarVariableProvider
from openviking.observability.log_safety import safe_log_fields, safe_path_for_log, safe_uri_for_log
from openviking.parse.parsers.constants import TYPESCRIPT_MPEG_TS_EXTENSION
from openviking.parse.temp import get_parser_download_temp_dir
from openviking.prompts import render_prompt
from openviking.storage.viking_fs import get_viking_fs
from openviking.utils.image_search import prepare_image_bytes_for_model
from openviking.utils.media_limits import MAX_MEDIA_FILE_BYTES
from openviking.utils.model_aimd import (
    explicit_model_error_kind,
    raise_semantic_model_errors,
    record_summary_degradation,
)
from openviking_cli.utils.config import get_openviking_config
from openviking_cli.utils.logger import get_logger

if TYPE_CHECKING:
    from openviking.config.vlm import VLMHandle
    from openviking.server.identity import RequestContext

from .constants import (
    AUDIO_EXTENSIONS,
    IMAGE_EXTENSIONS,
    VIDEO_EXTENSIONS,
)

logger = get_logger(__name__)

MPEG_TS_PACKET_SIZE = 188
MPEG_TS_PROBE_PACKETS = 10
MPEG_TS_PROBE_BYTES = MPEG_TS_PACKET_SIZE * MPEG_TS_PROBE_PACKETS
MPEG_TS_SYNC_BYTE = 0x47
_MEDIA_READ_CHUNK_BYTES = 4 * 1024 * 1024


class _InvalidMediaContentError(ValueError):
    pass


class _MediaTooLargeError(ValueError):
    pass


def _exception_metadata(error: BaseException) -> tuple[str, str, str, str]:
    status = code = request_id = "-"
    pending = [error]
    seen = set()
    while pending:
        current = pending.pop()
        if id(current) in seen:
            continue
        seen.add(id(current))
        for name, current_value in (
            ("status", status),
            ("code", code),
            ("request_id", request_id),
        ):
            if current_value != "-":
                continue
            attribute = "status_code" if name == "status" else name
            try:
                value = getattr(current, attribute, None)
            except BaseException:
                value = None
            if value is not None and not isinstance(value, (dict, list, tuple, set)):
                try:
                    rendered = str(value)[:128]
                except BaseException:
                    rendered = "-"
                if name == "status":
                    status = rendered
                elif name == "code":
                    code = rendered
                else:
                    request_id = rendered
        cause = getattr(current, "__cause__", None)
        context = getattr(current, "__context__", None)
        if cause is not None:
            pending.append(cause)
        if context is not None:
            pending.append(context)
    return type(error).__name__, status, code, request_id


_ENGLISH_MEDIA_REFUSAL_RE = re.compile(
    r"^(?:(?:i(?:'m| am)\s+)?sorry[,!.]?(?:\s+but)?\s+)?"
    r"(?:(?:i\s+)?(?:am\s+unable\s+to|unable\s+to|cannot|can't|could\s+not|couldn't|"
    r"failed\s+to)|i'm\s+unable\s+to)\s+"
    r"(?:analy[sz]e|understand|process|transcribe)\s+"
    r"(?:(?:the|this)\s+)?(?:(?:provided|supplied)\s+)?"
    r"(?:audio|video|media|file|content)(?:\s+(?:file|content))?[.!]?$",
    flags=re.IGNORECASE,
)
_ENGLISH_MEDIA_PASSIVE_REFUSAL_RE = re.compile(
    r"^(?:(?:the|this)\s+)?(?:(?:provided|supplied)\s+)?"
    r"(?:audio|video|media|file|content)(?:\s+(?:file|content))?\s+"
    r"(?:cannot|can't|could\s+not|couldn't)\s+be\s+"
    r"(?:analy[sz]ed|understood|processed|transcribed)[.!]?$",
    flags=re.IGNORECASE,
)
_ENGLISH_MEDIA_NOT_UNDERSTOOD_RE = re.compile(
    r"^(?:no|not\s+enough)\s+"
    r"(?:(?:recognizable|understandable|identifiable|usable)\s+)?"
    r"(?:audio|video|media|speech|content|information)"
    r"(?:\s+(?:content|information))?\s+"
    r"(?:(?:could\s+be|was|were)\s+)?"
    r"(?:found|detected|recognized|understood|identified)[.!]?$",
    flags=re.IGNORECASE,
)
_ENGLISH_MEDIA_NO_ACCESS_RE = re.compile(
    r"^(?:(?:i(?:'m| am)\s+)?sorry[,!.]?(?:\s+but)?\s+)?(?:"
    r"i\s+(?:(?:cannot|can't|could\s+not|couldn't)\s+access|"
    r"(?:do\s+not|don't|did\s+not|didn't)\s+have\s+access\s+to)\s+"
    r"(?:(?:the|this)\s+)?(?:(?:provided|supplied)\s+)?"
    r"(?:audio|video|media|file|content)(?:\s+(?:file|content))?"
    r"|(?:(?:the|this)\s+)?(?:(?:provided|supplied)\s+)?"
    r"(?:audio|video|media|file|content)(?:\s+(?:file|content))?\s+"
    r"is\s+not\s+accessible\s+to\s+me)[.!]?$",
    flags=re.IGNORECASE,
)
_CHINESE_MEDIA_REFUSAL_RE = re.compile(
    r"^(?:抱歉[，,。.!！]?\s*)?(?:我\s*)?(?:无法|不能|未能)\s*"
    r"(?:分析|理解|识别|处理|转录)\s*(?:此|该|这个|所提供的|提供的)?\s*"
    r"(?:音频|视频|媒体|文件|内容)(?:文件|内容)?[。.!！]?$"
)
_CHINESE_MEDIA_PASSIVE_REFUSAL_RE = re.compile(
    r"^(?:抱歉[，,。.!！]?\s*)?(?:此|该|这个|所提供的|提供的)?\s*"
    r"(?:音频|视频|媒体|文件|内容)(?:文件|内容)?\s*(?:无法|不能|未能)\s*"
    r"(?:被)?(?:分析|理解|识别|处理|转录)[。.!！]?$"
)
_CHINESE_MEDIA_NOT_UNDERSTOOD_RE = re.compile(
    r"^(?:未|没有)(?:检测|识别|发现)到?"
    r"(?:可识别的|有效的|可理解的)?(?:音频|视频|语音|媒体|内容|信息)"
    r"(?:内容|信息)?[。.!！]?$"
)


def _is_svg(data: bytes) -> bool:
    """Check if the data is an SVG file."""
    head = data[:1024].lstrip()
    if head.startswith(b"\xef\xbb\xbf"):
        head = head[3:].lstrip()
    while True:
        if head.startswith(b"<?"):
            end = head.find(b"?>")
            if end == -1:
                return False
            head = head[end + 2 :].lstrip()
        elif head.startswith(b"<!--"):
            end = head.find(b"-->")
            if end == -1:
                return False
            head = head[end + 3 :].lstrip()
        elif head[:9].upper() == b"<!DOCTYPE":
            bracket = head.find(b"[")
            closing = head.find(b">")
            if bracket != -1 and (closing == -1 or bracket < closing):
                end = head.find(b"]>", bracket)
                if end == -1:
                    return False
                head = head[end + 2 :].lstrip()
            elif closing != -1:
                head = head[closing + 1 :].lstrip()
            else:
                return False
        else:
            break
    return head.startswith(b"<svg") and len(head) > 4 and head[4:5] in b" \t\r\n/>"


def _convert_svg_to_png(svg_data: bytes) -> Optional[bytes]:
    """Convert SVG to PNG using cairosvg or wand.

    Dependencies:
      Ubuntu/Debian: sudo apt-get install libcairo2 && pip install cairosvg
      macOS: brew install cairo && pip install cairosvg
    """
    try:
        import cairosvg

        return cairosvg.svg2png(bytestring=svg_data)
    except ImportError:
        pass
    except OSError:
        pass  # libcairo not installed

    try:
        from wand.image import Image as WandImage

        with WandImage(blob=svg_data, format="svg") as img:
            img.format = "png"
            return img.make_blob()
    except ImportError:
        pass

    return None


def read_mpeg_ts_probe(path: Path) -> bytes:
    """Read only the bytes needed to detect MPEG-TS packet sync."""
    with path.open("rb") as file:
        return file.read(MPEG_TS_PROBE_BYTES)


def is_mpeg_ts(content: bytes) -> bool:
    """Detect MPEG-TS by checking sync bytes at packet boundaries."""
    if len(content) < MPEG_TS_PROBE_BYTES:
        return False
    return all(
        content[index * MPEG_TS_PACKET_SIZE] == MPEG_TS_SYNC_BYTE
        for index in range(MPEG_TS_PROBE_PACKETS)
    )


def get_media_type(
    source_path: Optional[str],
    source_format: Optional[str],
    *,
    content: object = None,
) -> Optional[str]:
    """
    Determine media type from source path or format.

    Args:
        source_path: Source file path
        source_format: Source format string (e.g., "image", "audio", "video")

    Returns:
        Media type ("image", "audio", "video") or None if not a media file
    """
    ext = Path(source_path).suffix.lower() if source_path else ""
    if ext == TYPESCRIPT_MPEG_TS_EXTENSION:
        if content is not None:
            return "video" if isinstance(content, bytes) and is_mpeg_ts(content) else None
        if source_format == "video":
            return "video"
        path = Path(source_path)
        if not path.is_file():
            return None
        return "video" if is_mpeg_ts(read_mpeg_ts_probe(path)) else None

    if source_format:
        if source_format in ["image", "audio", "video"]:
            return source_format

    if source_path:
        if ext in IMAGE_EXTENSIONS:
            return "image"
        elif ext in AUDIO_EXTENSIONS:
            return "audio"
        elif ext in VIDEO_EXTENSIONS:
            return "video"

    return None


def get_media_base_uri(media_type: str) -> str:
    """
    Get base URI for media files.

    Args:
        media_type: Media type ("image", "audio", "video")

    Returns:
        Base URI like "viking://resources/images/2025/02/19"
    """
    # Map singular media types to plural directory names
    media_dir_map = {"image": "images", "audio": "audio", "video": "video"}
    media_dir = media_dir_map.get(media_type, media_type)
    # Use CalendarVariableProvider to get today's date in YYYY/MM/DD format
    date_str = CalendarVariableProvider().get_variables()["today"]
    return f"viking://resources/{media_dir}/{date_str}"


IMAGE_SUMMARY_FAILED_PLACEHOLDER = "Image summary generation failed"
SVG_IMAGE_UNSUPPORTED_PLACEHOLDER = "SVG image (format not supported by VLM)"
UNSUPPORTED_IMAGE_FORMAT_PREFIX = "Unsupported image format:"
IMAGE_ABSTRACT_PLACEHOLDERS = frozenset(
    {IMAGE_SUMMARY_FAILED_PLACEHOLDER, SVG_IMAGE_UNSUPPORTED_PLACEHOLDER}
)


def is_degraded_image_summary(text: str) -> bool:
    """Return whether an image summary is empty or a known VLM degradation placeholder."""
    summary = text.strip()
    return (
        not summary
        or summary in IMAGE_ABSTRACT_PLACEHOLDERS
        or summary.startswith(UNSUPPORTED_IMAGE_FORMAT_PREFIX)
    )


async def generate_image_summary(
    image_uri: str,
    original_filename: str,
    llm_sem: Optional[asyncio.Semaphore] = None,
    ctx: Optional["RequestContext"] = None,
    *,
    vlm: "VLMHandle",
) -> Dict[str, Any]:
    """
    Generate summary for an image file using VLM.

    Args:
        image_uri: URI to the image file in VikingFS
        original_filename: Original filename of the image
        llm_sem: Semaphore to limit concurrent LLM calls
        ctx: Optional request context for tenant-aware file access

    Returns:
        Dictionary with "name" and "summary" keys
    """
    if vlm is None:
        raise ValueError("Image summary requires an explicitly resolved VLM")
    viking_fs = get_viking_fs()
    config = get_openviking_config()
    file_name = original_filename

    try:
        # Read image bytes
        image_bytes = await viking_fs.read_file_bytes(image_uri, ctx=ctx)
        if not isinstance(image_bytes, bytes):
            raise ValueError(f"Expected bytes for image file, got {type(image_bytes)}")

        # Check for unsupported formats (SVG, etc.) by detecting magic bytes
        # SVG format is not supported by VolcEngine VLM API, skip VLM analysis
        if _is_svg(image_bytes):
            logger.info(
                "SVG unsupported; skipping VLM analysis target=%s degraded=true",
                safe_uri_for_log(image_uri),
            )
            return {"name": file_name, "summary": SVG_IMAGE_UNSUPPORTED_PLACEHOLDER}

        logger.debug("Generating image summary target=%s", safe_uri_for_log(image_uri))

        # Render prompt
        prompt = render_prompt(
            "parsing.image_summary",
            {"context": "No additional context"},
        )

        # Call VLM
        async with llm_sem or asyncio.Semaphore(1):
            try:
                model_image = await asyncio.to_thread(
                    prepare_image_bytes_for_model,
                    image_bytes,
                    config=getattr(config, "image", None),
                )
            except ValueError as e:
                record_summary_degradation(
                    e,
                    summary_type="image",
                    account_id=ctx.account_id if ctx is not None else None,
                )
                logger.info(
                    "Image model input preparation failed; using default summary error_type=%s degraded=true",
                    type(e).__name__,
                )
                return {"name": file_name, "summary": IMAGE_SUMMARY_FAILED_PLACEHOLDER}
            response = await vlm.get_vision_completion_async(
                prompt=prompt,
                images=[model_image],
            )

        logger.debug("Image summary received length=%d", len(response))
        return {"name": file_name, "summary": response.strip()}

    except ValueError as e:
        if "SVG format" in str(e) or "not supported" in str(e):
            logger.info(
                "Image format unsupported; using default summary target=%s error_type=%s degraded=true",
                safe_uri_for_log(image_uri),
                type(e).__name__,
            )
            return {"name": file_name, "summary": f"{UNSUPPORTED_IMAGE_FORMAT_PREFIX} {str(e)}"}
        raise
    except Exception as e:
        if raise_semantic_model_errors.get() and explicit_model_error_kind(e) is None:
            raise
        record_summary_degradation(
            e, summary_type="image", account_id=ctx.account_id if ctx is not None else None
        )
        logger.info(
            "Image summary generation failed; using default summary error_type=%s degraded=true",
            type(e).__name__,
        )
        return {"name": file_name, "summary": IMAGE_SUMMARY_FAILED_PLACEHOLDER}


async def generate_audio_summary(
    audio_uri: str,
    original_filename: str,
    llm_sem: Optional[asyncio.Semaphore] = None,
    ctx: Optional["RequestContext"] = None,
    *,
    vlm: "VLMHandle",
    output_language_override: str | None = None,
) -> Dict[str, Any]:
    """Generate a normalized semantic summary for an audio file.

    Args:
        audio_uri: URI to the audio file in VikingFS
        original_filename: Original filename of the audio
        llm_sem: Semaphore to limit concurrent LLM calls
        ctx: Optional request context for tenant-aware file access

    Returns:
        Dictionary with "name" and "summary" keys
    """
    return await _generate_media_summary(
        audio_uri,
        original_filename,
        "audio",
        llm_sem=llm_sem,
        ctx=ctx,
        vlm=vlm,
        output_language_override=output_language_override,
    )


async def generate_video_summary(
    video_uri: str,
    original_filename: str,
    llm_sem: Optional[asyncio.Semaphore] = None,
    ctx: Optional["RequestContext"] = None,
    *,
    vlm: "VLMHandle",
    output_language_override: str | None = None,
) -> Dict[str, Any]:
    """Generate a normalized semantic summary for a video file.

    Args:
        video_uri: URI to the video file in VikingFS
        original_filename: Original filename of the video
        llm_sem: Semaphore to limit concurrent LLM calls
        ctx: Optional request context for tenant-aware file access

    Returns:
        Dictionary with "name" and "summary" keys
    """
    return await _generate_media_summary(
        video_uri,
        original_filename,
        "video",
        llm_sem=llm_sem,
        ctx=ctx,
        vlm=vlm,
        output_language_override=output_language_override,
    )


async def _write_media_to_path(
    path: Path,
    media_uri: str,
    viking_fs: Any,
    ctx: Optional["RequestContext"],
    expected_size: int,
) -> None:
    offset = 0
    with path.open("wb") as output:
        while True:
            chunk = await viking_fs.read(
                media_uri,
                offset=offset,
                size=_MEDIA_READ_CHUNK_BYTES,
                ctx=ctx,
            )
            if not isinstance(chunk, bytes):
                raise _InvalidMediaContentError("Media content is non-binary")
            if not chunk:
                break
            offset += len(chunk)
            if offset > MAX_MEDIA_FILE_BYTES:
                raise _MediaTooLargeError("Media content exceeds the hard size limit")
            if expected_size > 0 and offset > expected_size:
                raise _MediaTooLargeError("Media content exceeds the size reported by storage")
            output.write(chunk)
    if offset == 0:
        raise _InvalidMediaContentError("Media content is empty")


async def _generate_media_summary(
    media_uri: str,
    original_filename: str,
    media_type: str,
    llm_sem: Optional[asyncio.Semaphore] = None,
    ctx: Optional["RequestContext"] = None,
    *,
    vlm: "VLMHandle",
    output_language_override: str | None = None,
) -> Dict[str, Any]:
    if vlm is None:
        raise ValueError(f"{media_type.title()} summary requires an explicitly resolved VLM")
    config = get_openviking_config()
    result = {"name": original_filename, "summary": ""}

    viking_fs = get_viking_fs()
    stat = await viking_fs.stat_raw(media_uri, ctx=ctx)
    size_bytes = int((stat or {}).get("size", 0))
    supports_media = vlm.supports_media(
        media_type=media_type,
        filename=original_filename,
        size_bytes=size_bytes,
    )
    if inspect.isawaitable(supports_media):
        supports_media = await supports_media
    if not supports_media:
        logger.info(
            "Media unsupported or disabled; using empty summary media_type=%s path=%s degraded=true",
            media_type,
            safe_path_for_log(str(original_filename)),
        )
        return result

    from openviking.session.memory.utils.language import resolve_output_language

    fallback_language = resolve_output_language(
        "", config=config, output_language_override=output_language_override
    )
    prompt = render_prompt(
        f"parsing.{media_type}_summary",
        {
            "filename": original_filename,
            "fallback_language": fallback_language,
        },
    )

    temporary_path: Optional[Path] = None
    try:
        with tempfile.NamedTemporaryFile(
            suffix=Path(original_filename).suffix,
            delete=False,
            dir=get_parser_download_temp_dir(),
        ) as temporary:
            temporary_path = Path(temporary.name)

        async def prepare_media() -> None:
            await _write_media_to_path(
                temporary_path,
                media_uri,
                viking_fs,
                ctx,
                expected_size=size_bytes,
            )

        async with llm_sem or asyncio.Semaphore(1):
            raw = await vlm.get_media_completion_async(
                prompt=prompt,
                media_path=temporary_path,
                filename=original_filename,
                media_type=media_type,
                prepare_media=prepare_media,
            )
    except (_InvalidMediaContentError, _MediaTooLargeError):
        return result
    except Exception as error:
        if raise_semantic_model_errors.get() and explicit_model_error_kind(error) is None:
            raise
        record_summary_degradation(
            error, summary_type=media_type, account_id=ctx.account_id if ctx is not None else None
        )
        error_type, status, code, _ = _exception_metadata(error)
        logger.info(
            "Media understanding failed; using empty summary media_type=%s degraded=true",
            media_type,
            extra=safe_log_fields(
                {
                    "error_type": error_type,
                    "http_status_code": int(status) if status.isdecimal() else None,
                    "error_code": code,
                }
            ),
        )
        return result
    finally:
        if temporary_path is not None:
            try:
                temporary_path.unlink(missing_ok=True)
            except OSError as cleanup_error:
                error_type, _, code, _ = _exception_metadata(cleanup_error)
                logger.info(
                    "Media temporary file cleanup failed media_type=%s",
                    media_type,
                    extra=safe_log_fields({"error_type": error_type, "error_code": code}),
                )

    result["summary"] = _normalize_media_markdown(
        raw,
        filename=original_filename,
        overview_max_chars=config.semantic.overview_max_chars,
        abstract_max_chars=config.semantic.abstract_max_chars,
    )
    return result


def _normalize_media_markdown(
    raw: str,
    *,
    filename: str,
    overview_max_chars: int,
    abstract_max_chars: int,
) -> str:
    text = re.sub(r"<think>[\s\S]*?</think>", "", str(raw or ""), flags=re.IGNORECASE).strip()
    fenced = re.fullmatch(
        r"```(?:markdown)?\s*\n?([\s\S]*?)\n?```",
        text,
        flags=re.IGNORECASE,
    )
    if fenced:
        text = fenced.group(1).strip()
    if re.search(r"```|~~~", text):
        return ""
    if not text or overview_max_chars <= 0 or abstract_max_chars <= 0:
        return ""
    if _is_short_media_refusal(text):
        return ""

    title_match = re.search(r"^#\s+(.+?)\s*$", text, flags=re.MULTILINE)
    raw_title = title_match.group(1) if title_match else (Path(filename).stem or filename)
    raw_title = re.sub(r"\s+", " ", raw_title).strip()
    if not raw_title:
        return ""

    without_title = text
    if title_match:
        without_title = text[: title_match.start()] + text[title_match.end() :]
    without_heading = re.sub(
        rf"^###\s+{re.escape(filename)}\s*$",
        "",
        without_title,
        flags=re.MULTILINE,
    )
    blocks = [block.strip() for block in re.split(r"\n\s*\n", without_heading) if block.strip()]
    brief_index = next(
        (index for index, block in enumerate(blocks) if _is_prose_block(block)),
        None,
    )
    if brief_index is None:
        return ""

    raw_brief = re.sub(r"\s+", " ", blocks[brief_index]).strip()
    if not raw_brief:
        return ""
    if _is_short_media_refusal(raw_brief):
        return ""
    body = "\n\n".join(block for index, block in enumerate(blocks) if index != brief_index).strip()

    fixed_without_title = f"# \n\nx\n\n### {filename}"
    title_budget = overview_max_chars - len(fixed_without_title)
    if title_budget <= 0:
        return ""
    title = raw_title[: min(200, title_budget)].rstrip()
    fixed_without_briefs = f"# {title}\n\n\n\n### {filename}\n\n"
    brief_budget = (overview_max_chars - len(fixed_without_briefs)) // 2
    if brief_budget <= 0:
        return ""
    brief = raw_brief[: min(abstract_max_chars, brief_budget)].rstrip()
    if not brief:
        return ""

    prefix = f"# {title}\n\n{brief}\n\n### {filename}"
    recoverable_body = brief
    if _has_non_heading_content(body):
        recoverable_body = f"{brief}\n\n{body}"
    body_budget = overview_max_chars - len(prefix) - 2
    if body_budget <= 0:
        return ""
    recoverable_body = recoverable_body[:body_budget].rstrip()
    if not recoverable_body:
        return ""
    return f"{prefix}\n\n{recoverable_body}"


def _is_short_media_refusal(text: str) -> bool:
    candidate = text.strip().replace("’", "'")
    candidate = re.sub(r"^#{1,6}\s+[^\n]+\n+", "", candidate, count=1).strip()
    candidate = re.sub(r"\s+", " ", candidate)
    if not candidate or len(candidate) > 240:
        return False
    return any(
        pattern.fullmatch(candidate)
        for pattern in (
            _ENGLISH_MEDIA_REFUSAL_RE,
            _ENGLISH_MEDIA_PASSIVE_REFUSAL_RE,
            _ENGLISH_MEDIA_NOT_UNDERSTOOD_RE,
            _ENGLISH_MEDIA_NO_ACCESS_RE,
            _CHINESE_MEDIA_REFUSAL_RE,
            _CHINESE_MEDIA_PASSIVE_REFUSAL_RE,
            _CHINESE_MEDIA_NOT_UNDERSTOOD_RE,
        )
    )


def _has_non_heading_content(text: str) -> bool:
    return any(line.strip() and not line.lstrip().startswith("#") for line in text.splitlines())


def _is_prose_block(block: str) -> bool:
    candidate = block.lstrip()
    if not candidate or not any(character.isalpha() for character in candidate):
        return False
    if re.match(r"^(?:#{1,6}\s|[-*+]\s|>\s?|\d+[.)]\s|`{3,}|~{3,}|\|)", candidate):
        return False

    lines = candidate.splitlines()
    if re.fullmatch(r"\s*(?:-{3,}|\*{3,}|_{3,})\s*", lines[0]):
        return False
    if len(lines) > 1 and "|" in lines[0] and re.match(r"^\s*\|?\s*:?-{3,}:?\s*\|", lines[1]):
        return False
    return True
