"""Portable file contracts shared by extraction and history association."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path, PurePosixPath


def digest(value):
    data = value if isinstance(value, bytes) else json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(data).hexdigest()


def digest_file(path):
    hasher = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def relative_path(value):
    if not isinstance(value, str) or not value or "\\" in value:
        raise ValueError(f"Expected a repository-relative POSIX path: {value!r}")
    path = PurePosixPath(value)
    if path.is_absolute() or ".." in path.parts or (path.parts and ":" in path.parts[0]):
        raise ValueError(f"Unsafe repository-relative path: {value!r}")
    return "." if not path.parts else str(path)


def load_rows(path):
    path = Path(path)
    if path.suffix == ".jsonl":
        with path.open(encoding="utf-8") as handle:
            return [json.loads(line) for line in handle if line.strip()]
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, list):
        raise ValueError(f"Expected a JSON array or JSONL: {path}")
    return value


def write_json(path, value):
    Path(path).write_text(json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2) + "\n",
                          encoding="utf-8")


def write_rows(path, values):
    lines = [json.dumps(v, ensure_ascii=False, sort_keys=True) for v in values]
    Path(path).write_text("".join(line + "\n" for line in sorted(set(lines))), encoding="utf-8")


def empty_output(path, source=None):
    path = Path(path).resolve()
    if source is not None:
        source = Path(source).resolve()
        if path == source or source in path.parents:
            raise ValueError("Output must be outside the analyzed repository")
    if path.exists() and (not path.is_dir() or any(path.iterdir())):
        raise ValueError(f"Output must be absent or empty: {path}")
    path.parent.mkdir(parents=True, exist_ok=True)
    return path
