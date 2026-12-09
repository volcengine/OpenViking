"""Extended-length path conversion for host filesystem operations on Windows."""

from __future__ import annotations

import os
from typing import Any

# Win32 limits ordinary paths to MAX_PATH (260) characters. Leave headroom for
# filenames appended after a directory path when deciding to extend.
_EXTENDED_PATH_THRESHOLD = 240
_WINDOWS_EXTENDED_PREFIX = "\\\\?\\"
_WINDOWS_UNC_PREFIX = "\\\\?\\UNC\\"


def extended_path(path: Any) -> str:
    """Return a Win32 extended-length path when an absolute path may exceed MAX_PATH.

    Relative paths are returned unchanged so callers keep their working-directory
    semantics. Non-Windows hosts are unaffected.
    """
    raw = os.fspath(path)
    if os.name != "nt" or not raw or not os.path.isabs(raw):
        return raw
    if raw.startswith(_WINDOWS_EXTENDED_PREFIX):
        return raw
    normalized = os.path.normpath(raw)
    if len(normalized) < _EXTENDED_PATH_THRESHOLD:
        return normalized
    if normalized.startswith("\\\\"):
        return _WINDOWS_UNC_PREFIX + normalized[2:]
    return _WINDOWS_EXTENDED_PREFIX + normalized
