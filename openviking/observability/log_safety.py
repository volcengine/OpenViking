# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Field allowlist shared by log and trace adapters.

Content safety policy:
https://github.com/volcengine/OpenViking/blob/main/docs/repository/LOGGING.md
"""

import hashlib
import math
import re
from pathlib import Path
from typing import Any, Mapping

DEFAULT_LOG_FORMAT = (
    "%(asctime)s %(levelname)s %(name)s pid=%(process)d "
    "request_id=%(request_id)s trace_id=%(trace_id)s message=%(message)s"
)
LEGACY_LOG_FORMAT = "%(asctime)s - %(name)s - %(levelname)s - %(message)s"

LOG_FIELDS = frozenset(
    "ts account_id user_id request_id trace_id span_id operation http_method http_route "
    "http_status_code duration_ms role task_id task_type task_status task_stage "
    "attempt retry_limit delay queue_depth error_code error_type error_cause error_stack file_type "
    "target_id source_extraction_id memory_reads memory_plan memory_applied "
    "user_text_count assistant_text_count memory_read_count first_message_hash last_message_hash "
    "degraded sensitive truncated payload total failed skipped original_length".split()
)
_TEXT_ID = re.compile(r"^[A-Za-z0-9_.:/{}@-]{1,256}$")
_ERROR_STACK = re.compile(r"^[A-Za-z0-9_./:<>,-]{1,512}$")
_SAFE_FRAME_RELPATH = re.compile(r"^[A-Za-z0-9_./-]{1,180}$")
_SITE_PACKAGES_RE = re.compile(r"(?:^|/)(?:site-packages|dist-packages)/(.+)$")
_STDLIB_PATH_RE = re.compile(r"(?:^|/)(?:lib/python\d+\.\d+|Lib)/(.+)$")
_OWNED_PACKAGE_ROOTS = (
    "openviking",
    "openviking_cli",
    "openviking_gateway",
    "openviking_sdk",
    "vikingbot",
)
_COUNTS = frozenset(
    "http_status_code duration_ms attempt retry_limit delay queue_depth total failed skipped "
    "original_length user_text_count assistant_text_count memory_read_count".split()
)
_MEMORY_REF = re.compile(r"[0-9a-f]{8}:(?:v[0-9]{1,10}|(?:write|edit|delete)(?::[0-9a-f]{8})?)")
_FLAGS = frozenset("degraded sensitive truncated payload".split())


def short_hash(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:8]


def safe_uri_for_log(uri: str) -> str:
    """Keep only the URI owner prefix, with an opaque locator for everything below it."""
    if re.fullmatch(r"viking://user/[A-Za-z0-9_.:-]+/hash/[0-9a-f]{8}", uri):
        return uri
    if uri.startswith("viking://user/"):
        owner = uri[len("viking://user/") :].split("/", 1)[0]
        if _TEXT_ID.fullmatch(owner):
            return f"viking://user/{owner}/hash/{short_hash(uri)}"
    return f"uri:{short_hash(uri)}"


def safe_path_for_log(path: str, workspace: str | Path | None = None) -> str:
    """Return an opaque locator; arbitrary file names and tenant layouts stay private."""
    if workspace is not None:
        try:
            relative = Path(path).resolve().relative_to(Path(workspace).resolve())
            return f"workspace:{short_hash(str(relative))}"
        except (ValueError, OSError):
            pass
    return f"path:{short_hash(path)}"


def safe_frame_path_for_log(path: str) -> str:
    """Normalize a traceback frame path to a package/stdlib relative path or opaque hash."""
    normalized = path.replace("\\", "/")
    rel: str | None = None
    site_match = _SITE_PACKAGES_RE.search(normalized)
    if site_match:
        rel = site_match.group(1)
    else:
        for pkg in _OWNED_PACKAGE_ROOTS:
            marker = f"/{pkg}/"
            if marker in normalized:
                rel = f"{pkg}/{normalized.rsplit(marker, 1)[1]}"
                break
            if normalized.startswith(f"{pkg}/"):
                rel = normalized
                break
        if rel is None:
            stdlib_match = _STDLIB_PATH_RE.search(normalized)
            if stdlib_match:
                rel = stdlib_match.group(1)
    if (
        rel is not None
        and ".." not in rel
        and "peers/" not in rel
        and "://" not in rel
        and not rel.startswith("/")
        and _SAFE_FRAME_RELPATH.fullmatch(rel)
    ):
        return rel
    return safe_path_for_log(path)


def safe_log_fields(fields: Mapping[str, Any]) -> dict[str, Any]:
    """Keep bounded primitive fields; never stringify arbitrary objects or exceptions."""
    safe: dict[str, Any] = {}
    for key, value in fields.items():
        if key not in LOG_FIELDS:
            continue
        if value is None:
            safe[key] = None
        elif key in _FLAGS:
            if isinstance(value, bool):
                safe[key] = value
        elif key in _COUNTS:
            if (
                isinstance(value, (int, float))
                and not isinstance(value, bool)
                and value >= 0
                and (
                    (isinstance(value, int) and value.bit_length() <= 63)
                    or (isinstance(value, float) and math.isfinite(value))
                )
            ):
                safe[key] = value
        elif isinstance(value, str):
            if key in {"first_message_hash", "last_message_hash"}:
                if re.fullmatch(r"[0-9a-f]{8}", value):
                    safe[key] = value
                continue
            if key == "source_extraction_id":
                if re.fullmatch(r"[0-9a-f]{32}", value):
                    safe[key] = value
                continue
            if key in {"memory_reads", "memory_plan", "memory_applied"}:
                if len(value) <= 512 and all(
                    _MEMORY_REF.fullmatch(ref) for ref in value.split(",")
                ):
                    safe[key] = value
                continue
            if key == "target_id":
                if value.startswith("viking://"):
                    safe[key] = safe_uri_for_log(value)
                    continue
                if "/" in value:
                    safe[key] = safe_path_for_log(value)
                    continue
            if key == "error_stack":
                if (
                    "peers/" not in value
                    and "://" not in value
                    and not value.startswith("/")
                    and _ERROR_STACK.fullmatch(value)
                ):
                    safe[key] = value
                continue
            if "peers/" not in value and "://" not in value and _TEXT_ID.fullmatch(value):
                safe[key] = value
    return safe
