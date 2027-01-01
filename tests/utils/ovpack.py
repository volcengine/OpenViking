# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""OVPack archive builders for tests, independent of production serialization."""

import hashlib
import io
import json
import zipfile


def _content_sha256(entries: list[dict[str, object]]) -> str:
    payload = json.dumps(entries, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode(
        "utf-8"
    )
    return hashlib.sha256(payload).hexdigest()


def set_manifest_index(
    manifest: dict[str, object], records: list[dict[str, object]] | None = None
) -> bytes:
    records = records or []
    data = "".join(
        json.dumps(record, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n"
        for record in records
    ).encode("utf-8")
    manifest["index"] = {
        "records": {
            "path": "_ovpack/index_records.jsonl",
            "count": len(records),
            "sha256": hashlib.sha256(data).hexdigest(),
        }
    }
    return data


def manifest_for_files(root_name: str, files: dict[str, str | bytes]) -> dict[str, object]:
    entries: list[dict[str, object]] = [{"path": "", "kind": "directory"}]
    content_entries: list[dict[str, object]] = []
    for rel_path, content in sorted(files.items()):
        data = content.encode("utf-8") if isinstance(content, str) else content
        entry = {"path": rel_path, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}
        entries.append({**entry, "kind": "file"})
        content_entries.append(entry)
    manifest = {
        "kind": "openviking.ovpack",
        "format_version": 3,
        "root": {
            "name": root_name,
            "uri": f"viking://resources/{root_name}",
            "scope": "resources",
        },
        "entries": entries,
        "content_sha256": _content_sha256(content_entries),
    }
    set_manifest_index(manifest)
    return manifest


def build_ovpack_bytes(
    root_name: str = "pkg",
    files: dict[str, str | bytes] | None = None,
    *,
    manifest: dict[str, object] | None = None,
    index_records: list[dict[str, object]] | None = None,
) -> bytes:
    if files is None:
        files = {"content.md": b"# Demo\n"}
    if manifest is None:
        manifest = manifest_for_files(root_name, files)
    index_data = set_manifest_index(manifest, index_records)
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as zf:
        for directory in ("", "files/", "_ovpack/"):
            zf.writestr(f"{root_name}/{directory}", "")
        zf.writestr(f"{root_name}/_ovpack/index_records.jsonl", index_data)
        zf.writestr(f"{root_name}/_ovpack/manifest.json", json.dumps(manifest))
        for rel_path, content in files.items():
            zf.writestr(f"{root_name}/files/{rel_path}", content)
    return buffer.getvalue()
