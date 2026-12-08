# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Security regression tests for ovpack import target-policy enforcement."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import tempfile
import zipfile
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.service.pack_service import PackService
from openviking.storage.acl import AclManager, AclMode
from openviking.storage.index_consistency import IndexConsistencyReport, IndexExpectation
from openviking.storage.ovpack.operations import (
    backup_ovpack,
    backup_ovpack_bundle,
    export_ovpack,
    export_ovpack_bundle,
    import_ovpack,
    import_ovpack_bundle,
    restore_ovpack,
    restore_ovpack_bundle,
)
from openviking.storage.ovpack.validation import _expected_content_keys
from openviking.system_assets import SYSTEM_ASSETS_DIR
from openviking_cli.exceptions import (
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
)
from openviking_cli.session.user_id import UserIdentifier
from tests.storage.test_transfer_merge_binding import binding_fs as binding_fs
from tests.storage.test_transfer_merge_binding import indexed_fs as indexed_fs


class FakeVikingFS:
    def __init__(self, existing_roots: set[str] | None = None) -> None:
        self.written_files: list[str] = []
        self.created_dirs: list[str] = []
        self.tree_calls: list[str] = []
        self.write_contexts: list[RequestContext] = []
        self.existing_roots = existing_roots or set()
        self._ensure_destination_access = AsyncMock(
            side_effect=lambda uri, ctx: uri in self.existing_roots
        )
        self.removed_roots: list[str] = []

    async def stat(self, uri: str, ctx=None, skip_count=False):
        assert skip_count is True
        return {"uri": uri, "isDir": True}

    async def mkdir(self, uri: str, exist_ok: bool = False, ctx=None):
        self.created_dirs.append(uri)

    async def ls(self, uri: str, ctx=None):
        if uri in self.existing_roots:
            return []
        raise NotFoundError(uri, "file")

    async def rm(self, uri: str, recursive: bool = False, ctx=None):
        assert recursive is True
        self.removed_roots.append(uri)

    async def write_file_bytes(self, uri: str, data: bytes, ctx=None):
        self.written_files.append(uri)
        self.write_contexts.append(ctx)

    async def tree(self, uri: str, node_limit=None, level_limit=None, ctx=None):
        self.tree_calls.append(uri)
        return []

    async def exists(self, uri: str, ctx=None):
        return False

    async def read_file(self, uri: str, ctx=None):
        raise FileNotFoundError(uri)


class FakeExportVikingFS:
    def __init__(self) -> None:
        self.binary_files = {
            "viking://resources/demo/notes.txt": b"hello",
        }
        self.text_files = {
            "viking://resources/demo/.abstract.md": "root abstract",
            "viking://resources/demo/.overview.md": "root overview",
        }

    async def tree(
        self,
        uri: str,
        show_all_hidden: bool = False,
        node_limit=None,
        level_limit=None,
        sort_by=None,
        ctx=None,
    ):
        assert uri == "viking://resources/demo"
        assert show_all_hidden is True
        assert node_limit is None
        assert level_limit == 3
        assert sort_by == "name"
        return [
            {
                "rel_path": ".overview.md",
                "uri": "viking://resources/demo/.overview.md",
                "isDir": False,
                "size": 13,
            },
            {
                "rel_path": "notes.txt",
                "uri": "viking://resources/demo/notes.txt",
                "isDir": False,
                "size": 5,
            },
        ]

    async def exists(self, uri: str, ctx=None):
        return uri in self.text_files

    async def read_file(self, uri: str, ctx=None):
        return self.text_files[uri]

    async def read_file_bytes(self, uri: str, ctx=None):
        if uri in self.text_files:
            return self.text_files[uri].encode("utf-8")
        return self.binary_files[uri]


class OverviewOnlyExportVikingFS(FakeExportVikingFS):
    def __init__(self) -> None:
        super().__init__()
        self.text_files = {
            "viking://resources/demo/.overview.md": "root overview",
        }


class MissingSidecarExportVikingFS(FakeExportVikingFS):
    def __init__(self) -> None:
        super().__init__()
        self.text_files = {}


class ReservedPathExportVikingFS(FakeExportVikingFS):
    def __init__(self) -> None:
        super().__init__()
        self.binary_files.update(
            {
                "viking://resources/demo/.ovpack/foo.txt": b"hello",
                "viking://resources/demo/.notes.txt": b"dot",
                "viking://resources/demo/_._notes.txt": b"escaped-looking",
            }
        )

    async def tree(
        self,
        uri: str,
        show_all_hidden: bool = False,
        node_limit=None,
        level_limit=None,
        sort_by=None,
        ctx=None,
    ):
        assert uri == "viking://resources/demo"
        assert level_limit == 3
        assert sort_by == "name"
        return [
            {
                "rel_path": ".ovpack",
                "uri": "viking://resources/demo/.ovpack",
                "isDir": True,
                "size": 0,
            },
            {
                "rel_path": ".ovpack/foo.txt",
                "uri": "viking://resources/demo/.ovpack/foo.txt",
                "isDir": False,
                "size": 5,
            },
            {
                "rel_path": ".notes.txt",
                "uri": "viking://resources/demo/.notes.txt",
                "isDir": False,
                "size": 3,
            },
            {
                "rel_path": "_._notes.txt",
                "uri": "viking://resources/demo/_._notes.txt",
                "isDir": False,
                "size": 15,
            },
        ]


class FakeBackupVikingFS:
    def __init__(self) -> None:
        self.binary_files = {
            "viking://resources/README.md": b"hello",
            "viking://agent/skills/shared/SKILL.md": b"# Shared skill",
            "viking://resources/.watch_tasks.json": b"{}",
            "viking://resources/.watch_tasks.json.bak": b"{}",
            "viking://resources/.watch_tasks.json.tmp": b"{}",
            "viking://user/resources/sessions/sess_1/.meta.json": b'{"session_id":"sess_1"}',
        }
        self.tree_contexts: list[tuple[str, RequestContext]] = []

    async def tree(
        self,
        uri: str,
        show_all_hidden: bool = False,
        node_limit=None,
        level_limit=None,
        sort_by=None,
        ctx=None,
    ):
        assert show_all_hidden is True
        assert node_limit is None
        assert level_limit == 3
        assert sort_by == "name"
        self.tree_contexts.append((uri, ctx))
        if uri == "viking://resources":
            return [
                {
                    "rel_path": "README.md",
                    "uri": "viking://resources/README.md",
                    "isDir": False,
                    "size": 5,
                },
                {
                    "rel_path": ".watch_tasks.json",
                    "uri": "viking://resources/.watch_tasks.json",
                    "isDir": False,
                    "size": 2,
                },
                {
                    "rel_path": ".watch_tasks.json.bak",
                    "uri": "viking://resources/.watch_tasks.json.bak",
                    "isDir": False,
                    "size": 2,
                },
                {
                    "rel_path": ".watch_tasks.json.tmp",
                    "uri": "viking://resources/.watch_tasks.json.tmp",
                    "isDir": False,
                    "size": 2,
                },
            ]
        if uri == "viking://user":
            return [
                {
                    "rel_path": "resources",
                    "uri": "viking://user/resources",
                    "isDir": True,
                    "size": 0,
                },
                {
                    "rel_path": "resources/sessions",
                    "uri": "viking://user/resources/sessions",
                    "isDir": True,
                    "size": 0,
                },
                {
                    "rel_path": "resources/sessions/sess_1",
                    "uri": "viking://user/resources/sessions/sess_1",
                    "isDir": True,
                    "size": 0,
                },
            ]
        if uri == "viking://user/resources/sessions/sess_1":
            return [
                {
                    "rel_path": ".meta.json",
                    "uri": "viking://user/resources/sessions/sess_1/.meta.json",
                    "isDir": False,
                    "size": 23,
                },
            ]
        if uri == "viking://agent":
            return [
                {"rel_path": "skills", "isDir": True, "size": 0},
                {"rel_path": "skills/shared", "isDir": True, "size": 0},
                {"rel_path": "skills/shared/SKILL.md", "isDir": False, "size": 14},
            ]
        return []

    async def exists(self, uri: str, ctx=None):
        return False

    async def read_file(self, uri: str, ctx=None):
        raise FileNotFoundError(uri)

    async def read_file_bytes(self, uri: str, ctx=None):
        return self.binary_files[uri]


class MissingSidecarBackupVikingFS(FakeBackupVikingFS):
    async def tree(
        self,
        uri: str,
        show_all_hidden: bool = False,
        node_limit=None,
        level_limit=None,
        sort_by=None,
        ctx=None,
    ):
        if uri == "viking://user":
            return [
                {
                    "rel_path": ".overview.md",
                    "uri": "viking://user/.overview.md",
                    "isDir": False,
                    "size": 0,
                }
            ]
        return await super().tree(
            uri,
            show_all_hidden=show_all_hidden,
            node_limit=node_limit,
            level_limit=level_limit,
            sort_by=sort_by,
            ctx=ctx,
        )


class FakeRestoreVectorVikingFS(FakeVikingFS):
    async def stat(self, uri, ctx=None, skip_count=False):
        raise FileNotFoundError(uri)

    async def tree(self, uri: str, node_limit=None, level_limit=None, ctx=None):
        self.tree_calls.append(uri)
        if uri == "viking://resources":
            return [
                {
                    "rel_path": "README.md",
                    "uri": "viking://resources/README.md",
                    "isDir": False,
                    "name": "README.md",
                }
            ]
        return []


class FakeVectorStore:
    def __init__(self, *, use_content_field: bool = False) -> None:
        self.upserts: list[dict[str, object]] = []
        self._use_content_field = use_content_field

    async def account_uses_content_field(self, account_id: str) -> bool:
        return self._use_content_field

    async def resolve(self, account_id):
        from openviking_cli.utils.config.embedding_config import EmbeddingConfig

        return SimpleNamespace(
            embedding=EmbeddingConfig(
                dense={"provider": "openai", "model": "test", "dimension": 3, "api_key": "test"}
            ),
            vectordb=SimpleNamespace(sparse_weight=0),
        )

    async def get_account_backend(self, account_id):
        return self

    async def get_collection_meta(self):
        return {}

    async def filter(self, **kwargs):
        uri = kwargs["filter"].value
        if uri == "viking://resources/demo":
            return [
                {
                    "uri": uri,
                    "context_type": "resource",
                    "level": 0,
                    "abstract": "root abstract",
                    "vector": [0.4, 0.5, 0.6],
                },
                {
                    "uri": uri,
                    "context_type": "resource",
                    "level": 1,
                    "abstract": "root overview",
                    "vector": [0.7, 0.8, 0.9],
                },
            ]
        if uri == "viking://resources/demo/notes.txt":
            return [
                {
                    "uri": uri,
                    "context_type": "resource",
                    "level": 2,
                    "abstract": "note summary",
                    "md5": "note-md5",
                    "tags": ["snapshot"],
                    "vector": [0.1, 0.2, 0.3],
                }
            ]
        return []

    async def upsert(self, data, ctx=None):
        self.upserts.append(dict(data))
        return data.get("id", "")


class IncompleteVectorStore(FakeVectorStore):
    async def filter(self, **kwargs):
        return []


class BackupVectorStore(FakeVectorStore):
    async def filter(self, **kwargs):
        uri = kwargs["filter"].value
        if uri in {
            "viking://resources/README.md",
            "viking://agent/skills/shared/SKILL.md",
        }:
            return [
                {
                    "uri": uri,
                    "level": 2,
                    "tags": ["snapshot"],
                    "vector": [0.1, 0.2, 0.3],
                }
            ]
        return await super().filter(**kwargs)


class OverviewOnlyVectorStore(FakeVectorStore):
    async def filter(self, **kwargs):
        uri = kwargs["filter"].value
        if uri == "viking://resources/demo":
            return [
                {
                    "uri": uri,
                    "context_type": "resource",
                    "level": 1,
                    "abstract": "root overview",
                    "vector": [0.7, 0.8, 0.9],
                }
            ]
        if uri == "viking://resources/demo/notes.txt":
            return await super().filter(**kwargs)
        return []


class HybridIndexVectorStore(FakeVectorStore):
    _index_name = "context_idx"

    def _get_default_backend(self):
        return self

    def _get_collection(self):
        return self

    def get_index_meta_data(self, index_name):
        assert index_name == self._index_name
        return {"VectorIndex": {"IndexType": "flat_hybrid"}}

    async def get_collection_meta(self):
        return self.get_index_meta_data(self._index_name)


@pytest.fixture
def request_ctx() -> RequestContext:
    return RequestContext(user=UserIdentifier("acct", "alice"), role=Role.USER)


@pytest.fixture
def temp_ovpack_path() -> Path:
    fd, path = tempfile.mkstemp(suffix=".ovpack")
    os.close(fd)
    ovpack_path = Path(path)
    try:
        yield ovpack_path
    finally:
        ovpack_path.unlink(missing_ok=True)


def _write_ovpack(path: Path, entries: dict[str, str]) -> None:
    with zipfile.ZipFile(path, "w") as zf:
        for name, content in entries.items():
            zf.writestr(name, content)


def _content_sha256(entries: list[dict[str, object]]) -> str:
    payload = json.dumps(
        entries,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def _index_records_bytes(records: list[dict[str, object]]) -> bytes:
    if not records:
        return b""
    lines = [
        json.dumps(record, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        for record in records
    ]
    return ("\n".join(lines) + "\n").encode("utf-8")


def _set_manifest_index(
    manifest: dict[str, object], records: list[dict[str, object]] | None = None
) -> bytes:
    records = records or []
    data = _index_records_bytes(records)
    manifest["index"] = {
        "records": {
            "path": "_ovpack/index_records.jsonl",
            "count": len(records),
            "sha256": hashlib.sha256(data).hexdigest(),
        }
    }
    return data


def _manifest_for_files(root_name: str, files: dict[str, str]) -> dict[str, object]:
    entries: list[dict[str, object]] = [{"path": "", "kind": "directory"}]
    content_entries: list[dict[str, object]] = []
    for rel_path, content in sorted(files.items()):
        data = content.encode("utf-8")
        file_entry = {
            "path": rel_path,
            "kind": "file",
            "size": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
        }
        entries.append(file_entry)
        content_entries.append(
            {
                "path": rel_path,
                "size": file_entry["size"],
                "sha256": file_entry["sha256"],
            }
        )

    manifest: dict[str, object] = {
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
    _set_manifest_index(manifest)
    return manifest


def _write_ovpack_with_manifest(
    path: Path,
    root_name: str,
    files: dict[str, str],
    *,
    manifest: dict[str, object] | None = None,
    index_records: list[dict[str, object]] | None = None,
) -> None:
    manifest = manifest or _manifest_for_files(root_name, files)
    index_data = _set_manifest_index(manifest, index_records)
    entries = {
        f"{root_name}/": "",
        f"{root_name}/files/": "",
        f"{root_name}/_ovpack/": "",
        f"{root_name}/_ovpack/index_records.jsonl": index_data.decode("utf-8"),
        f"{root_name}/_ovpack/manifest.json": json.dumps(manifest),
    }
    entries.update(
        {f"{root_name}/files/{rel_path}": content for rel_path, content in files.items()}
    )
    _write_ovpack(path, entries)


def _rewrite_ovpack_index(
    path: Path,
    root_name: str,
    index_records: list[dict[str, object]],
) -> None:
    with zipfile.ZipFile(path, "r") as zf:
        members = {info.filename: zf.read(info.filename) for info in zf.infolist()}

    manifest_path = f"{root_name}/_ovpack/manifest.json"
    index_path = f"{root_name}/_ovpack/index_records.jsonl"
    manifest = json.loads(members[manifest_path].decode("utf-8"))
    index_data = _set_manifest_index(manifest, index_records)
    members[manifest_path] = json.dumps(manifest).encode("utf-8")
    members[index_path] = index_data

    with zipfile.ZipFile(path, "w") as zf:
        for name, data in members.items():
            zf.writestr(name, data)


def _rewrite_ovpack_manifest(path: Path, root_name: str, mutate) -> None:
    with zipfile.ZipFile(path, "r") as zf:
        members = {info.filename: zf.read(info.filename) for info in zf.infolist()}

    manifest_path = f"{root_name}/_ovpack/manifest.json"
    manifest = json.loads(members[manifest_path].decode("utf-8"))
    mutate(manifest)
    members[manifest_path] = json.dumps(manifest).encode("utf-8")

    with zipfile.ZipFile(path, "w") as zf:
        for name, data in members.items():
            zf.writestr(name, data)


def test_index_consistency_report_limits_public_and_error_records():
    missing = tuple(
        IndexExpectation(
            uri=f"viking://resources/demo/file_{index}.md",
            rel_path=f"file_{index}.md",
            level=2,
        )
        for index in range(25)
    )
    report = IndexConsistencyReport(expected=missing, missing_records=missing)

    public = report.to_dict()
    assert "expected" not in public
    assert public["expected_count"] == 25
    assert public["missing_record_count"] == 25
    assert len(public["missing_records"]) == 20
    assert public["missing_records_truncated"] is True

    details = report.details()
    assert details["missing_record_count"] == 25
    assert details["missing_records"] == ["file_0.md#level=2"]
    assert details["missing_records_truncated"] is True


@pytest.mark.asyncio
async def test_export_ovpack_writes_v3_manifest_with_abstract_overviews(
    temp_ovpack_path: Path, request_ctx: RequestContext, monkeypatch: pytest.MonkeyPatch
):
    vector_store = FakeVectorStore()
    await export_ovpack(
        FakeExportVikingFS(),
        "viking://resources/demo",
        str(temp_ovpack_path),
        ctx=request_ctx,
        vector_store=vector_store,
    )

    with zipfile.ZipFile(temp_ovpack_path, "r") as zf:
        names = set(zf.namelist())
        manifest = json.loads(zf.read("demo/_ovpack/manifest.json").decode("utf-8"))
        index_records = [
            json.loads(line)
            for line in zf.read("demo/_ovpack/index_records.jsonl").decode("utf-8").splitlines()
        ]

    assert "demo/files/notes.txt" in names
    assert "demo/files/.overview.md" in names
    assert manifest["format_version"] == 3
    assert manifest["kind"] == "openviking.ovpack"
    note_entry = next(entry for entry in manifest["entries"] if entry["path"] == "notes.txt")
    note_sha256 = hashlib.sha256(b"hello").hexdigest()
    assert note_entry["size"] == 5
    assert note_entry["sha256"] == note_sha256
    overview_entry = next(entry for entry in manifest["entries"] if entry["path"] == ".overview.md")
    overview_sha256 = hashlib.sha256(b"root overview").hexdigest()
    assert overview_entry["sha256"] == overview_sha256
    assert manifest["content_sha256"] == _content_sha256(
        [
            {"path": ".overview.md", "size": 13, "sha256": overview_sha256},
            {"path": "notes.txt", "size": 5, "sha256": note_sha256},
        ]
    )
    assert manifest["index"]["records"]["count"] == len(index_records)
    assert index_records[0]["path"] == ""
    assert index_records[0]["text"] == "root abstract"
    note_record = next(record for record in index_records if record["path"] == "notes.txt")
    assert note_record["scalars"]["md5"] == "note-md5"

    # Single-file export enforces max_single_file_bytes early and guides callers to max_part_size.
    with pytest.raises(InvalidArgumentError, match=r"max_part_size") as limit_exc:
        await export_ovpack(
            FakeExportVikingFS(),
            "viking://resources/demo",
            str(temp_ovpack_path),
            ctx=request_ctx,
            vector_store=vector_store,
            max_single_file_bytes=10,
        )
    assert limit_exc.value.details["reason"] == "single_file_size_limit_exceeded"

    # Multi-part v3 bundle splits files across parts and allows oversized single files to occupy one part.
    bundle_dir = temp_ovpack_path.parent / "demo-bundle"
    bundle_manifest = await export_ovpack_bundle(
        FakeExportVikingFS(),
        "viking://resources/demo",
        ctx=request_ctx,
        max_part_size=10,
        vector_store=vector_store,
        output_dir=str(bundle_dir),
    )
    assert bundle_manifest["format_version"] == 3
    assert bundle_manifest["kind"] == "openviking.ovpack.bundle"
    assert bundle_manifest["total_parts"] == 2
    # Standalone part archive must be rejected by single-file import (kind mismatch protects v3 servers).
    with pytest.raises(InvalidArgumentError, match=r"Invalid ovpack manifest kind"):
        await import_ovpack(
            FakeVikingFS(),
            str(bundle_dir / "part-0001.ovpack"),
            "viking://resources/imported",
            ctx=request_ctx,
        )
    # Multi-part bundle imports all files across parts cleanly.
    monkeypatch.setattr(
        "openviking.storage.ovpack.operations._enqueue_direct_vectorization",
        AsyncMock(),
    )
    bundle_target_fs = FakeVikingFS()
    assert (
        await import_ovpack_bundle(
            bundle_target_fs,
            str(bundle_dir),
            "viking://resources/imported",
            ctx=request_ctx,
        )
        == "viking://resources/imported/demo"
    )
    assert set(bundle_target_fs.written_files) == {
        "viking://resources/imported/demo/.overview.md",
        "viking://resources/imported/demo/notes.txt",
    }


@pytest.mark.asyncio
async def test_export_ovpack_skips_missing_abstract_overviews(
    temp_ovpack_path: Path,
    request_ctx: RequestContext,
):
    await export_ovpack(
        MissingSidecarExportVikingFS(),
        "viking://resources/demo",
        str(temp_ovpack_path),
        ctx=request_ctx,
    )

    with zipfile.ZipFile(temp_ovpack_path, "r") as zf:
        names = set(zf.namelist())
        manifest = json.loads(zf.read("demo/_ovpack/manifest.json").decode("utf-8"))

    manifest_paths = {entry["path"] for entry in manifest["entries"]}
    assert "demo/files/notes.txt" in names
    assert "demo/files/.overview.md" not in names
    assert ".overview.md" not in manifest_paths


@pytest.mark.asyncio
async def test_backup_restore_contract(
    temp_ovpack_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    admin_ctx = RequestContext(user=UserIdentifier("acct", "admin"), role=Role.ADMIN)
    backup_fs = FakeBackupVikingFS()
    await PackService(backup_fs).backup_ovpack(str(temp_ovpack_path), ctx=admin_ctx)

    with zipfile.ZipFile(temp_ovpack_path, "r") as zf:
        names = set(zf.namelist())
        manifest = json.loads(zf.read("openviking-backup/_ovpack/manifest.json").decode("utf-8"))

    manifest_paths = {entry["path"] for entry in manifest["entries"]}
    assert "openviking-backup/files/resources/README.md" in names
    assert "openviking-backup/files/agent/skills/shared/SKILL.md" in names
    assert "openviking-backup/files/user/resources/sessions/sess_1/.meta.json" in names
    assert "openviking-backup/files/resources/.watch_tasks.json" not in names
    assert "openviking-backup/files/resources/.watch_tasks.json.bak" not in names
    assert "openviking-backup/files/resources/.watch_tasks.json.tmp" not in names
    assert "resources/.watch_tasks.json" not in manifest_paths
    assert "resources/.watch_tasks.json.bak" not in manifest_paths
    assert "resources/.watch_tasks.json.tmp" not in manifest_paths
    assert all(ctx.role == Role.ROOT for _, ctx in backup_fs.tree_contexts)
    assert manifest["root"] == {
        "name": "openviking-backup",
        "uri": "viking://",
        "scope": "root",
        "package_type": "backup",
    }
    assert manifest["scopes"] == ["resources", "user", "agent"]
    user_entries = {
        entry["path"]: entry
        for entry in manifest["entries"]
        if entry["path"].startswith("user/resources")
    }
    assert user_entries
    assert {entry["user_id"] for entry in user_entries.values()} == {"resources"}

    with pytest.raises(InvalidArgumentError, match=r"must be restored"):
        await import_ovpack(FakeVikingFS(), str(temp_ovpack_path), "viking://", admin_ctx)

    vectorization_calls: list[tuple[str, RequestContext]] = []

    async def capture_vectorization(viking_fs, uri, ctx, **kwargs):
        vectorization_calls.append((uri, ctx))

    monkeypatch.setattr(
        "openviking.storage.ovpack.operations._enqueue_direct_vectorization",
        capture_vectorization,
    )

    fake_fs = FakeVikingFS()
    fake_fs.ls = AsyncMock(return_value=[])
    fake_fs.stat = AsyncMock(side_effect=FileNotFoundError())
    fake_fs.rm = AsyncMock()
    assert (
        await PackService(fake_fs).restore_ovpack(
            str(temp_ovpack_path), ctx=admin_ctx, on_conflict="overwrite"
        )
        == "viking://"
    )
    assert fake_fs.written_files == [
        "viking://resources/README.md",
        "viking://agent/skills/shared/SKILL.md",
        "viking://user/resources/sessions/sess_1/.meta.json",
    ]
    fake_fs.rm.assert_not_awaited()
    assert all(ctx.role == Role.ROOT for ctx in fake_fs.write_contexts)
    assert [uri for uri, _ in vectorization_calls] == [
        "viking://resources",
        "viking://agent",
        "viking://user/resources",
    ]
    user_vector_ctx = vectorization_calls[2][1]
    assert user_vector_ctx.user.user_id == "resources"
    assert user_vector_ctx.role == Role.ROOT
    assert "viking://user" not in fake_fs.created_dirs

    # Multi-part backup bundle traverses depth > 3 recursively and restores across parts.
    bundle_dir = temp_ovpack_path.parent / "backup-bundle"
    bundle_manifest = await PackService(FakeBackupVikingFS()).backup_ovpack_bundle(
        ctx=admin_ctx,
        max_part_size=20,
        output_dir=str(bundle_dir),
    )
    assert bundle_manifest["format_version"] == 3
    assert bundle_manifest["kind"] == "openviking.ovpack.bundle"
    assert bundle_manifest["total_parts"] >= 2

    # Standalone backup part must be rejected by single-file restore.
    with pytest.raises(InvalidArgumentError, match=r"Invalid ovpack manifest kind"):
        await PackService(fake_fs).restore_ovpack(
            str(bundle_dir / "part-0001.ovpack"),
            ctx=admin_ctx,
            on_conflict="overwrite",
        )

    bundle_restore_fs = FakeVikingFS()
    bundle_restore_fs.ls = AsyncMock(return_value=[])
    bundle_restore_fs.stat = AsyncMock(side_effect=FileNotFoundError())
    bundle_restore_fs.rm = AsyncMock()
    assert (
        await PackService(bundle_restore_fs).restore_ovpack_bundle(
            str(bundle_dir), ctx=admin_ctx, on_conflict="overwrite"
        )
        == "viking://"
    )
    assert set(bundle_restore_fs.written_files) == {
        "viking://resources/README.md",
        "viking://agent/skills/shared/SKILL.md",
        "viking://user/resources/sessions/sess_1/.meta.json",
    }


@pytest.mark.asyncio
async def test_backup_skips_missing_abstract_overviews(
    temp_ovpack_path: Path,
    request_ctx: RequestContext,
):
    await backup_ovpack(
        MissingSidecarBackupVikingFS(),
        str(temp_ovpack_path),
        ctx=request_ctx,
    )

    with zipfile.ZipFile(temp_ovpack_path, "r") as zf:
        names = set(zf.namelist())
        manifest = json.loads(zf.read("openviking-backup/_ovpack/manifest.json").decode("utf-8"))

    manifest_paths = {entry["path"] for entry in manifest["entries"]}
    assert "openviking-backup/files/user/.overview.md" not in names
    assert "user/.overview.md" not in manifest_paths
    assert "user" in manifest_paths


@pytest.mark.asyncio
async def test_restore_ovpack_applies_backup_manifest_scalar_metadata(
    temp_ovpack_path: Path, request_ctx: RequestContext, monkeypatch: pytest.MonkeyPatch
):
    await backup_ovpack(
        FakeBackupVikingFS(),
        str(temp_ovpack_path),
        ctx=request_ctx,
    )

    _rewrite_ovpack_index(
        temp_ovpack_path,
        "openviking-backup",
        [
            {
                "record_id": "r000001",
                "path": "resources/README.md",
                "kind": "file",
                "level": 2,
                "text": "portable summary",
                "scalars": {
                    "abstract": "portable summary",
                    "description": "portable description",
                    "tags": ["portable"],
                    "md5": "portable-md5",
                },
            }
        ],
    )

    vectorized_files: list[dict[str, object]] = []

    async def capture_vectorize_file(**kwargs):
        vectorized_files.append(kwargs)

    monkeypatch.setattr(
        "openviking.storage.ovpack.operations.vectorize_file", capture_vectorize_file
    )

    await restore_ovpack(FakeRestoreVectorVikingFS(), str(temp_ovpack_path), request_ctx)

    (readme,) = (
        call for call in vectorized_files if call["file_path"] == "viking://resources/README.md"
    )
    assert readme["summary_dict"] == {
        "name": "README.md",
        "summary": "portable summary",
    }
    assert readme["scalar_override"]["tags"] == ["portable"]
    assert readme["scalar_override"]["md5"] == "portable-md5"


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["export", "backup"])
@pytest.mark.parametrize("multipart", [False, True])
async def test_dense_export_reads_each_uri_once(tmp_path, request_ctx, operation, multipart):
    if operation == "backup":
        request_ctx = RequestContext(user=request_ctx.user, role=Role.ROOT)
    store = BackupVectorStore()
    store.filter = AsyncMock(wraps=store.filter)
    fs = FakeExportVikingFS() if operation == "export" else FakeBackupVikingFS()
    pack = PackService(fs, vector_store=store, vector_config_resolver=store)
    args = ["viking://resources/demo"] if operation == "export" else []
    options = {"ctx": request_ctx, "include_vectors": True}
    if multipart:
        options.update(output_dir=str(tmp_path / "bundle"), max_part_size=10)
        action = getattr(pack, operation + "_ovpack_bundle")
    else:
        args.append(str(tmp_path / "snapshot.ovpack"))
        action = getattr(pack, operation + "_ovpack")
    await action(*args, **options)
    uris = [call.kwargs["filter"].value for call in store.filter.await_args_list]
    assert uris
    assert len(uris) == len(set(uris))
    assert all("vector" in call.kwargs["output_fields"] for call in store.filter.await_args_list)


@pytest.mark.asyncio
@pytest.mark.parametrize("multipart", [False, True])
@pytest.mark.parametrize("accepts_ctx", [False, True])
@pytest.mark.parametrize("error_type", [OSError, TimeoutError])
async def test_dense_export_fails_closed_on_query_error(
    tmp_path, request_ctx, multipart, accepts_ctx, error_type
):
    store = FakeVectorStore()
    original_filter = store.filter
    backend_error = error_type("temporary vector backend failure")

    async def failing_filter(*, filter, limit, output_fields, **kwargs):
        if not accepts_ctx and kwargs:
            raise TypeError("ctx is unsupported")
        if filter.value.endswith("/notes.txt"):
            raise backend_error
        return await original_filter(filter=filter, limit=limit, output_fields=output_fields)

    store.filter = failing_filter
    pack = PackService(FakeExportVikingFS(), vector_store=store, vector_config_resolver=store)
    options = {"ctx": request_ctx, "include_vectors": True}
    args = ["viking://resources/demo"]
    if multipart:
        options.update(output_dir=str(tmp_path / "bundle"), max_part_size=100_000)
        action = pack.export_ovpack_bundle
    else:
        args.append(str(tmp_path / "snapshot.ovpack"))
        action = pack.export_ovpack
    with pytest.raises(error_type, match="temporary vector backend failure") as error:
        await action(*args, **options)
    assert error.value is backend_error
    assert not (tmp_path / "snapshot.ovpack").exists()
    assert not (tmp_path / "bundle" / "manifest.json").exists()
    assert store.upserts == []


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["export", "backup"])
@pytest.mark.parametrize("multipart", [False, True])
async def test_export_include_vectors_rejects_missing_index_records(
    tmp_path, request_ctx, operation, multipart
):
    fs = FakeExportVikingFS() if operation == "export" else FakeBackupVikingFS()
    mutations = [
        AsyncMock(side_effect=AssertionError("pack must not modify source data")) for _ in range(4)
    ]
    for name, mutation in zip(
        ("write_file", "write_file_bytes", "mkdir", "rm"), mutations, strict=True
    ):
        setattr(fs, name, mutation)
    vector_store = IncompleteVectorStore()
    vector_store.filter = AsyncMock(wraps=vector_store.filter)
    vector_store.upsert = AsyncMock(side_effect=AssertionError("pack must not write indexes"))
    options = {
        "ctx": request_ctx,
        "vector_store": vector_store,
        "vector_config_resolver": vector_store,
        "include_vectors": True,
    }
    if multipart:
        options["output_dir"] = str(tmp_path / "bundle")
        action = export_ovpack_bundle if operation == "export" else backup_ovpack_bundle
        args = [fs, "viking://resources/demo"] if operation == "export" else [fs]
    else:
        action = export_ovpack if operation == "export" else backup_ovpack
        args = [fs, "viking://resources/demo"] if operation == "export" else [fs]
        args.append(str(tmp_path / "snapshot.ovpack"))
    with pytest.raises(InvalidArgumentError, match="incomplete OpenViking") as exc_info:
        await action(*args, **options)
    details = exc_info.value.details
    if not multipart:
        assert not (tmp_path / "snapshot.ovpack").exists()
    expected_count = 3 if operation == "export" else 2
    assert details["expected_count"] == details["missing_record_count"] == expected_count
    assert (
        len(details["missing_records"]) == len(details["missing_index_records"]) == expected_count
    )
    assert details["missing_records_truncated"] is False
    assert details["checked_scope"] == ("part" if multipart else "subtree")
    if multipart:
        assert details["part_index"] == 1
    uris = [call.kwargs["filter"].value for call in vector_store.filter.await_args_list]
    assert len(uris) == len(set(uris))
    options["include_vectors"] = False
    assert await action(*args, **options)
    for mutation in [*mutations, vector_store.upsert]:
        mutation.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("multipart", [False, True])
async def test_dense_export_counts_entire_scope_and_bounds_missing_sample(
    tmp_path, request_ctx, multipart
):
    class ManyFilesFS(FakeExportVikingFS):
        def __init__(self):
            super().__init__()
            self.binary_files = {
                f"viking://resources/demo/file_{i:02d}.txt": b"hello" for i in range(25)
            }

        async def tree(self, *args, **kwargs):
            return [
                {
                    "uri": uri,
                    "rel_path": uri.rsplit("/", 1)[-1],
                    "isDir": False,
                    "size": len(data),
                }
                for uri, data in self.binary_files.items()
            ]

    class PartiallyIndexedStore(FakeVectorStore):
        async def filter(self, **kwargs):
            uri = kwargs["filter"].value
            if uri == "viking://resources/demo":
                records = await super().filter(**kwargs)
                records[1]["vector"] = []  # Preserve the healthy level in this same query.
                return records
            if uri.endswith(("file_00.txt", "file_01.txt", "file_02.txt")):
                return [
                    {"uri": uri, "level": 2, "vector": [] if uri.endswith("02.txt") else [1, 2, 3]}
                ]
            return []

    store = PartiallyIndexedStore()
    store.filter = AsyncMock(wraps=store.filter)
    fs = ManyFilesFS()
    options = {
        "ctx": request_ctx,
        "vector_store": store,
        "vector_config_resolver": store,
        "include_vectors": True,
    }
    ready = AsyncMock()
    if multipart:
        action = export_ovpack_bundle
        args = [fs, "viking://resources/demo"]
        options.update(
            output_dir=str(tmp_path / "bundle"), max_part_size=100_000, on_part_ready=ready
        )
    else:
        action = export_ovpack
        args = [fs, "viking://resources/demo", str(tmp_path / "snapshot.ovpack")]
    with pytest.raises(InvalidArgumentError, match="run reindex") as error:
        await action(*args, **options)
    details = error.value.details
    assert details["expected_count"] == 27  # Both root levels and all 25 text files.
    assert details["missing_record_count"] == 24  # One root level and 23 file records.
    assert len(details["missing_records"]) == len(details["missing_index_records"]) == 20
    assert details["missing_records_truncated"] is True
    assert details["missing_records"][0] == ".#level=1"
    assert details["missing_records"][1] == "file_02.txt#level=2"
    uris = [call.kwargs["filter"].value for call in store.filter.await_args_list]
    assert len(uris) == len(set(uris)) == 26
    assert "viking://resources/demo/file_24.txt" in uris
    ready.assert_not_awaited()
    assert not (tmp_path / "snapshot.ovpack").exists()
    assert not (tmp_path / "bundle" / "manifest.json").exists()
    assert not list((tmp_path / "bundle").glob("*.ovpack"))
    assert store.upserts == []


@pytest.mark.asyncio
async def test_dense_export_counts_only_the_failed_part(tmp_path, request_ctx):
    class SplitFilesFS(FakeExportVikingFS):
        def __init__(self):
            super().__init__()
            self.binary_files = {
                f"viking://resources/demo/file_{i}.txt": b"hello" for i in range(3)
            }

        async def tree(self, *args, **kwargs):
            return [
                {"uri": uri, "rel_path": uri.rsplit("/", 1)[-1], "isDir": False, "size": 5}
                for uri in self.binary_files
            ]

    class FirstFileIndexedStore(FakeVectorStore):
        async def filter(self, **kwargs):
            uri = kwargs["filter"].value
            if uri.endswith("file_0.txt"):
                return [{"uri": uri, "level": 2, "vector": [1, 2, 3]}]
            return await super().filter(**kwargs)

    store = FirstFileIndexedStore()
    store.filter = AsyncMock(wraps=store.filter)
    ready = AsyncMock()
    with pytest.raises(InvalidArgumentError, match="run reindex") as error:
        await export_ovpack_bundle(
            SplitFilesFS(),
            "viking://resources/demo",
            ctx=request_ctx,
            vector_store=store,
            vector_config_resolver=store,
            include_vectors=True,
            max_part_size=100,
            output_dir=str(tmp_path / "bundle"),
            on_part_ready=ready,
        )
    details = error.value.details
    assert details["checked_scope"] == "part"
    assert details["part_index"] == 2
    assert details["expected_count"] == details["missing_record_count"] == 2
    assert details["missing_records"] == ["file_1.txt#level=2", "file_2.txt#level=2"]
    ready.assert_awaited_once()
    assert ready.await_args.args[0]["part_index"] == 1
    uris = [call.kwargs["filter"].value for call in store.filter.await_args_list]
    assert len(uris) == len(set(uris)) == 4
    assert not (tmp_path / "bundle" / "manifest.json").exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["export", "backup"])
@pytest.mark.parametrize("multipart", [False, True])
@pytest.mark.parametrize("dense", [None, [], [True], ["bad"], [float("nan")]])
async def test_export_rejects_records_without_actual_dense_vectors(
    tmp_path, request_ctx, operation, multipart, dense
):
    class BrokenDenseStore(BackupVectorStore):
        async def filter(self, **kwargs):
            records = await super().filter(**kwargs)
            for record in records:
                if record["uri"] in {
                    "viking://resources/demo/notes.txt",
                    "viking://resources/README.md",
                }:
                    record["vector"] = dense
            return records

    fs = FakeExportVikingFS() if operation == "export" else FakeBackupVikingFS()
    store = BrokenDenseStore()
    options = {"ctx": request_ctx, "vector_store": store, "vector_config_resolver": store}
    args = [fs, "viking://resources/demo"] if operation == "export" else [fs]
    if multipart:
        options["output_dir"] = str(tmp_path / "bundle")
        action = export_ovpack_bundle if operation == "export" else backup_ovpack_bundle
    else:
        args.append(str(tmp_path / "snapshot.ovpack"))
        action = export_ovpack if operation == "export" else backup_ovpack
    with pytest.raises(InvalidArgumentError, match="run reindex") as error:
        await action(*args, include_vectors=True, **options)
    assert error.value.details["missing_record_count"] == 1
    assert "#level=2" in error.value.details["missing_records"][0]
    assert store.upserts == []
    # Content-only packaging still works with missing/invalid vectors.
    assert await action(*args, include_vectors=False, **options)


@pytest.mark.parametrize(
    "root_uri,filename,content,expected_level",
    [
        ("viking://resources/demo", "notes.txt", b"hello", 2),
        ("viking://resources/demo", "notes.txt", b"", None),
        ("viking://resources/demo", ".notes.txt", b"hidden", None),
        ("viking://resources/demo", "photo.png", b"image", None),
        ("viking://resources/demo", ".overview.md", b"summary", 1),
        ("viking://resources/demo", ".abstract.md", b"summary", 0),
        ("viking://resources/demo", ".overview.md", b"", None),
        ("viking://resources/demo", ".overview.md", b"\xff", None),
        ("viking://user/alice/memories", ".overview.md", b"summary", None),
        ("viking://user/alice/memories", "profile.md", b"memory", 2),
        ("viking://user/alice/memories", "soul.md", b"policy", None),
        ("viking://user/alice", "GLOBAL_POLICY.md", b"policy", None),
        ("viking://user/alice/settings", "settings.md", b"setting", None),
        ("viking://user/alice/privacy", "policy.md", b"policy", None),
        ("viking://user/alice/sessions/sess_1", "messages.jsonl", b"session", None),
        ("viking://system/memory", "template.md", b"template", None),
    ],
)
def test_restore_expected_records_follow_source_namespace(
    tmp_path, root_uri, filename, content, expected_level
):
    archive = tmp_path / "content.zip"
    zip_path = f"demo/files/{filename}"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr(zip_path, content)
    with zipfile.ZipFile(archive) as zf:
        expected = _expected_content_keys(
            zf,
            {"root": {"uri": root_uri}},
            {"": {"kind": "directory"}, filename: {"kind": "file"}},
            {filename: (zf.getinfo(zip_path), zip_path)},
            {filename: len(content)},
        )
    expected_uri = root_uri if filename.startswith(".") else root_uri + "/" + filename
    assert expected == (
        frozenset() if expected_level is None else frozenset({(expected_uri, expected_level)})
    )


def _remove_snapshot_vector(archive: Path, *, omit_record=False, omit_directory=False) -> dict:
    """Create a checksum-valid snapshot missing a vector or its entire index record."""
    with zipfile.ZipFile(archive) as zf:
        payloads = {info.filename: zf.read(info) for info in zf.infolist()}
    manifest_path = next(p for p in payloads if p.endswith("/_ovpack/manifest.json"))
    base = manifest_path.split("/")[0]
    manifest = json.loads(payloads[manifest_path])
    records_path = f"{base}/_ovpack/index_records.jsonl"
    records = [json.loads(line) for line in payloads[records_path].splitlines()]
    record = next(
        r
        for r in reversed(records)
        if "vector" in r and (not omit_directory or r["kind"] == "directory")
    )
    dense_ref = record.pop("vector")["dense"]
    if omit_record:
        records.remove(record)
        manifest["index"]["records"]["count"] -= 1
    dense_path = f"{base}/_ovpack/dense.f32"
    start = dense_ref["offset"] * 4
    end = start + dense_ref["dimensions"] * 4
    payloads[dense_path] = payloads[dense_path][:start] + payloads[dense_path][end:]
    for remaining in records:
        ref = remaining.get("vector", {}).get("dense")
        if ref and ref["offset"] > dense_ref["offset"]:
            ref["offset"] -= dense_ref["dimensions"]
    dense = manifest["index"]["dense"]
    dense["count"] -= 1
    if dense["count"]:
        dense["sha256"] = hashlib.sha256(payloads[dense_path]).hexdigest()
    else:
        del manifest["index"]["dense"]
        del payloads[dense_path]
    payloads[records_path] = b"".join((json.dumps(r) + "\n").encode() for r in records)
    manifest["index"]["records"]["sha256"] = hashlib.sha256(payloads[records_path]).hexdigest()
    payloads[manifest_path] = json.dumps(manifest).encode()
    with zipfile.ZipFile(archive, "w") as zf:
        for path, data in payloads.items():
            zf.writestr(path, data)
    return manifest


@pytest.mark.asyncio
@pytest.mark.parametrize("multipart", [False, True])
@pytest.mark.parametrize("omit_directory", [False, True])
async def test_directory_index_coverage_across_parts(
    tmp_path, request_ctx, monkeypatch, multipart, omit_directory
):
    store = FakeVectorStore()
    source = FakeExportVikingFS()
    original_tree = source.tree

    async def summary_after_content(*args, **kwargs):
        return list(reversed(await original_tree(*args, **kwargs)))

    source.tree = summary_after_content
    pack = PackService(source, vector_store=store, vector_config_resolver=store)
    package = tmp_path / ("bundle" if multipart else "snapshot.ovpack")
    if multipart:
        bundle = await pack.export_ovpack_bundle(
            "viking://resources/demo",
            ctx=request_ctx,
            include_vectors=True,
            max_part_size=10,
            output_dir=str(package),
        )
        # Root indexes reside in the first part, while summary sidecars can be in later parts.
        archive = package / bundle["parts"][0]["filename"]
    else:
        await pack.export_ovpack(
            "viking://resources/demo", str(package), ctx=request_ctx, include_vectors=True
        )
        archive = package
    if omit_directory:
        _remove_snapshot_vector(archive, omit_record=True, omit_directory=True)
        if multipart:
            part = bundle["parts"][0]
            part["dense_count"] -= 1
            part["sha256"] = hashlib.sha256(archive.read_bytes()).hexdigest()
            part["size"] = archive.stat().st_size
            bundle["total_dense_count"] -= 1
            (package / "manifest.json").write_text(json.dumps(bundle))
    target = FakeVikingFS()
    action = import_ovpack_bundle if multipart else import_ovpack
    options = {"ctx": request_ctx, "vector_store": store, "vector_config_resolver": store}
    recompute = AsyncMock()
    monkeypatch.setattr(
        "openviking.storage.ovpack.operations._enqueue_direct_vectorization", recompute
    )
    args = [target, str(package), "viking://resources/imported"]
    if omit_directory:
        with pytest.raises(InvalidArgumentError, match="snapshot is incomplete") as error:
            await action(*args, vector_mode="require", **options)
        assert error.value.details["missing_dense_count"] == 1
        assert target.written_files == target.created_dirs == []
        assert store.upserts == []
        await action(*args, vector_mode="auto", **options)
        assert recompute.await_count == (len(bundle["parts"]) if multipart else 1)
    else:
        await action(*args, vector_mode="require", **options)
        assert len(store.upserts) == 3
        recompute.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["import", "restore"])
@pytest.mark.parametrize("multipart,max_part_size", [(False, 10), (True, 10), (True, 100_000)])
@pytest.mark.parametrize("omit_record", [False, True])
async def test_partial_dense_snapshot_requires_completeness_before_writes(
    tmp_path, request_ctx, monkeypatch, operation, multipart, max_part_size, omit_record
):
    if operation == "restore":
        request_ctx = RequestContext(user=request_ctx.user, role=Role.ROOT)
    source = FakeExportVikingFS() if operation == "import" else FakeBackupVikingFS()
    store = BackupVectorStore()
    pack = PackService(source, vector_store=store, vector_config_resolver=store)
    package = tmp_path / ("bundle" if multipart else "snapshot.ovpack")
    export_name = "export" if operation == "import" else "backup"
    export_args = ["viking://resources/demo"] if operation == "import" else []
    if multipart:
        bundle = await getattr(pack, export_name + "_ovpack_bundle")(
            *export_args,
            ctx=request_ctx,
            include_vectors=True,
            max_part_size=max_part_size,
            output_dir=str(package),
        )
        # Break a later part, leaving earlier parts with healthy dense vectors.
        part = next(p for p in reversed(bundle["parts"]) if p["has_dense"])
        archive = package / part["filename"]
        manifest = _remove_snapshot_vector(archive, omit_record=omit_record)
        part["dense_count"] -= 1
        part["has_dense"] = "dense" in manifest["index"]
        part["sha256"] = hashlib.sha256(archive.read_bytes()).hexdigest()
        part["size"] = archive.stat().st_size
        bundle["total_dense_count"] -= 1
        (package / "manifest.json").write_text(json.dumps(bundle))
    else:
        await getattr(pack, export_name + "_ovpack")(
            *export_args, str(package), ctx=request_ctx, include_vectors=True
        )
        _remove_snapshot_vector(package, omit_record=omit_record)
    target = FakeRestoreVectorVikingFS() if operation == "restore" else FakeVikingFS()

    async def restored_tree(uri, **kwargs):
        return [
            {
                "uri": path,
                "rel_path": path[len(uri.rstrip("/")) + 1 :],
                "name": path.rsplit("/", 1)[-1],
                "isDir": False,
            }
            for path in target.written_files
            if path.startswith(uri.rstrip("/") + "/")
        ]

    target.tree = restored_tree
    actions = {
        ("import", False): import_ovpack,
        ("import", True): import_ovpack_bundle,
        ("restore", False): restore_ovpack,
        ("restore", True): restore_ovpack_bundle,
    }
    args = [target, str(package)]
    if operation == "import":
        args.append("viking://resources/imported")
    options = {"ctx": request_ctx, "vector_store": store, "vector_config_resolver": store}
    with pytest.raises(InvalidArgumentError, match="snapshot is incomplete") as error:
        await actions[operation, multipart](*args, vector_mode="require", **options)
    assert error.value.details["missing_dense_count"] == 1
    assert target.written_files == target.created_dirs == target.removed_roots == []
    assert store.upserts == []

    vectorize = AsyncMock()
    monkeypatch.setattr("openviking.storage.ovpack.operations.vectorize_file", vectorize)
    monkeypatch.setattr(
        "openviking.storage.ovpack.operations.vectorize_directory_meta", AsyncMock()
    )
    await actions[operation, multipart](*args, vector_mode="auto", **options)
    expected_files = (
        {"viking://resources/imported/demo/notes.txt"}
        if operation == "import"
        else {"viking://resources/README.md", "viking://agent/skills/shared/SKILL.md"}
    )
    assert {c.kwargs["file_path"] for c in vectorize.await_args_list} == expected_files
    if not omit_record:
        assert all(
            c.kwargs["scalar_override"]["tags"] == ["snapshot"] for c in vectorize.await_args_list
        )
    assert store.upserts == []
    if operation == "restore":
        assert "viking://user/resources/sessions/sess_1/.meta.json" in target.written_files


@pytest.mark.asyncio
@pytest.mark.parametrize("multipart", [False, True])
async def test_complete_backup_restores_dense_vectors_with_unindexed_session_files(
    tmp_path, request_ctx, monkeypatch, multipart
):
    ctx = RequestContext(user=request_ctx.user, role=Role.ROOT)
    store = BackupVectorStore()
    source = PackService(FakeBackupVikingFS(), vector_store=store, vector_config_resolver=store)
    package = tmp_path / ("bundle" if multipart else "snapshot.ovpack")
    if multipart:
        await source.backup_ovpack_bundle(
            ctx=ctx, include_vectors=True, max_part_size=10, output_dir=str(package)
        )
    else:
        await source.backup_ovpack(str(package), ctx=ctx, include_vectors=True)
    target_fs = FakeRestoreVectorVikingFS()
    target = PackService(target_fs, vector_store=store, vector_config_resolver=store)
    recompute = AsyncMock()
    monkeypatch.setattr(
        "openviking.storage.ovpack.operations._enqueue_direct_vectorization", recompute
    )
    action = target.restore_ovpack_bundle if multipart else target.restore_ovpack
    await action(str(package), ctx=ctx, vector_mode="require")
    assert {record["uri"] for record in store.upserts} == {
        "viking://resources/README.md",
        "viking://agent/skills/shared/SKILL.md",
    }
    assert "viking://user/resources/sessions/sess_1/.meta.json" in target_fs.written_files
    recompute.assert_not_awaited()


@pytest.mark.asyncio
async def test_export_include_vectors_allows_overview_without_abstract(
    temp_ovpack_path: Path, request_ctx: RequestContext
):
    await export_ovpack(
        OverviewOnlyExportVikingFS(),
        "viking://resources/demo",
        str(temp_ovpack_path),
        ctx=request_ctx,
        vector_store=(vector_store := OverviewOnlyVectorStore()),
        vector_config_resolver=vector_store,
        include_vectors=True,
    )

    with zipfile.ZipFile(temp_ovpack_path, "r") as zf:
        index_records = [
            json.loads(line)
            for line in zf.read("demo/_ovpack/index_records.jsonl").decode("utf-8").splitlines()
        ]

    root_levels = {record["level"] for record in index_records if record["path"] == ""}
    assert root_levels == {1}


@pytest.mark.asyncio
async def test_ovpack_roundtrips_dot_and_escaped_looking_user_paths(
    temp_ovpack_path: Path,
    request_ctx: RequestContext,
    monkeypatch: pytest.MonkeyPatch,
):
    vectorize_file = AsyncMock()
    monkeypatch.setattr("openviking.storage.ovpack.operations.vectorize_file", vectorize_file)
    monkeypatch.setattr(
        "openviking.storage.ovpack.operations.vectorize_directory_meta", AsyncMock()
    )

    await export_ovpack(
        ReservedPathExportVikingFS(),
        "viking://resources/demo",
        str(temp_ovpack_path),
        ctx=request_ctx,
    )

    with zipfile.ZipFile(temp_ovpack_path, "r") as zf:
        names = set(zf.namelist())
        manifest = json.loads(zf.read("demo/_ovpack/manifest.json").decode("utf-8"))

    assert "demo/files/.ovpack/foo.txt" in names
    assert "demo/files/.notes.txt" in names
    assert "demo/files/_._notes.txt" in names
    manifest_paths = {entry["path"] for entry in manifest["entries"]}
    assert {".ovpack", ".ovpack/foo.txt", ".notes.txt", "_._notes.txt"} <= manifest_paths

    fake_fs = FakeVikingFS()
    fake_fs.tree = AsyncMock(
        side_effect=lambda *_args, **_kwargs: [
            {"uri": uri, "isDir": False} for uri in fake_fs.written_files
        ]
    )
    await import_ovpack(fake_fs, str(temp_ovpack_path), "viking://resources/imported", request_ctx)

    assert fake_fs.written_files == [
        "viking://resources/imported/demo/.ovpack/foo.txt",
        "viking://resources/imported/demo/.notes.txt",
        "viking://resources/imported/demo/_._notes.txt",
    ]
    assert {call.kwargs["file_path"] for call in vectorize_file.await_args_list} == {
        "viking://resources/imported/demo/.ovpack/foo.txt",
        "viking://resources/imported/demo/_._notes.txt",
    }


@pytest.mark.asyncio
async def test_export_include_vectors_rejects_hybrid_index_snapshot(
    temp_ovpack_path: Path, request_ctx: RequestContext
):
    with pytest.raises(
        InvalidArgumentError,
        match=r"only support pure dense",
    ) as exc_info:
        await export_ovpack(
            FakeExportVikingFS(),
            "viking://resources/demo",
            str(temp_ovpack_path),
            ctx=request_ctx,
            vector_store=(vector_store := HybridIndexVectorStore()),
            vector_config_resolver=vector_store,
            include_vectors=True,
        )

    assert exc_info.value.details["reason"] == "current vector index type is hybrid"
    assert not temp_ovpack_path.read_bytes()


@pytest.mark.asyncio
async def test_import_ovpack_restores_required_dense_vector_snapshot(
    temp_ovpack_path: Path, request_ctx: RequestContext, monkeypatch: pytest.MonkeyPatch
):
    embedding_metadata = {
        "provider": "test",
        "model": "demo",
        "input": "text",
        "dimensions": 3,
    }
    monkeypatch.setattr(
        "openviking.storage.ovpack.vectors.embedding_snapshot_metadata",
        lambda dimensions, embedding_cfg: {**embedding_metadata, "dimensions": dimensions},
    )
    monkeypatch.setattr(
        "openviking.storage.ovpack.vectors.current_embedding_metadata",
        lambda embedding_cfg: embedding_metadata,
    )

    vector_store = FakeVectorStore()
    await export_ovpack(
        FakeExportVikingFS(),
        "viking://resources/demo",
        str(temp_ovpack_path),
        ctx=request_ctx,
        vector_store=vector_store,
        vector_config_resolver=vector_store,
        include_vectors=True,
    )

    with zipfile.ZipFile(temp_ovpack_path, "r") as zf:
        assert "demo/_ovpack/dense.f32" in set(zf.namelist())

    fake_fs = FakeVikingFS()
    vector_store = FakeVectorStore(use_content_field=True)
    root_uri = "viking://resources/imported/demo"
    fake_fs._ensure_destination_access.side_effect = PermissionDeniedError(
        "write permission required"
    )
    with pytest.raises(PermissionDeniedError, match="write permission required"):
        await import_ovpack(
            fake_fs, str(temp_ovpack_path), "viking://resources/imported", request_ctx
        )
    assert fake_fs.written_files == fake_fs.removed_roots == fake_fs.created_dirs == []
    fake_fs._ensure_destination_access.assert_awaited_once_with(root_uri, request_ctx)
    fake_fs._ensure_destination_access.side_effect = None
    fake_fs._ensure_destination_access.return_value = False
    result = await import_ovpack(
        fake_fs,
        str(temp_ovpack_path),
        "viking://resources/imported",
        request_ctx,
        vector_mode="require",
        vector_store=vector_store,
        vector_config_resolver=vector_store,
    )

    assert result == "viking://resources/imported/demo"
    assert fake_fs.tree_calls == []
    assert len(vector_store.upserts) == 3
    note_record = next(
        record
        for record in vector_store.upserts
        if record["uri"] == "viking://resources/imported/demo/notes.txt"
    )
    assert note_record["vector"] == pytest.approx([0.1, 0.2, 0.3])
    assert note_record["tags"] == ["snapshot"]
    assert note_record["content"] == "hello"
    assert note_record["created_at"]
    assert note_record["updated_at"]
    assert note_record["active_count"] == 0
    dir_records = {
        record["level"]: record
        for record in vector_store.upserts
        if record["uri"] == "viking://resources/imported/demo"
    }
    assert dir_records[0]["content"] == "root abstract"
    assert dir_records[1]["content"] == "root overview"

    # Backends without a content field must skip materializing full text.
    local_store = FakeVectorStore(use_content_field=False)
    await import_ovpack(
        FakeVikingFS(),
        str(temp_ovpack_path),
        "viking://resources/imported-local",
        request_ctx,
        vector_mode="require",
        vector_store=local_store,
        vector_config_resolver=local_store,
    )
    local_note = next(
        record
        for record in local_store.upserts
        if record["uri"] == "viking://resources/imported-local/demo/notes.txt"
    )
    assert "content" not in local_note

    # Non-text L2 files fall back to their abstract rather than raw binary bytes.
    from openviking.storage.ovpack.vectors import _upsert_vector_snapshot_record

    binary_store = FakeVectorStore(use_content_field=True)
    await _upsert_vector_snapshot_record(
        binary_store,
        "viking://resources/imported/demo/photo.png",
        {"level": 2, "scalars": {"abstract": "photo summary"}},
        [0.1, 0.2, 0.3],
        request_ctx,
        is_leaf=True,
        use_content_field=True,
        read_raw=lambda: b"\x89PNG\r\n\x1a\nraw",
    )
    assert binary_store.upserts[0]["content"] == "photo summary"


@pytest.mark.asyncio
async def test_import_legacy_ovpack_without_manifest_is_rejected(
    temp_ovpack_path: Path, request_ctx: RequestContext
):
    _write_ovpack(
        temp_ovpack_path,
        {
            "demo/files/.overview.md": "ATTACKER_OVERVIEW",
            "demo/files/notes.txt": "hello",
        },
    )
    fake_fs = FakeVikingFS()

    with pytest.raises(InvalidArgumentError, match=r"Missing ovpack manifest"):
        await import_ovpack(fake_fs, str(temp_ovpack_path), "viking://resources", request_ctx)

    assert fake_fs.written_files == []


@pytest.mark.asyncio
async def test_import_ovpack_rejects_manifest_file_hash_mismatch(
    temp_ovpack_path: Path, request_ctx: RequestContext
):
    manifest = _manifest_for_files("demo", {"notes.txt": "hello"})
    _write_ovpack_with_manifest(
        temp_ovpack_path,
        "demo",
        {"notes.txt": "jello"},
        manifest=manifest,
    )
    fake_fs = FakeVikingFS()
    fake_fs.ls = AsyncMock(return_value=[])

    with pytest.raises(InvalidArgumentError, match=r"sha256 does not match manifest"):
        await import_ovpack(
            fake_fs,
            str(temp_ovpack_path),
            "viking://resources",
            request_ctx,
            on_conflict="skip",
        )

    assert fake_fs.written_files == []


@pytest.mark.asyncio
async def test_import_ovpack_rejects_previous_manifest_version(
    temp_ovpack_path: Path, request_ctx: RequestContext
):
    manifest = _manifest_for_files("demo", {"notes.txt": "hello"})
    manifest["format_version"] = 2
    _write_ovpack_with_manifest(temp_ovpack_path, "demo", {"notes.txt": "hello"}, manifest=manifest)
    fake_fs = FakeVikingFS()

    with pytest.raises(InvalidArgumentError, match=r"Unsupported ovpack format_version 2"):
        await import_ovpack(fake_fs, str(temp_ovpack_path), "viking://resources", request_ctx)

    assert fake_fs.written_files == []


@pytest.mark.asyncio
async def test_import_ovpack_rejects_manifest_unexpected_directory(
    temp_ovpack_path: Path, request_ctx: RequestContext
):
    manifest = _manifest_for_files("demo", {"notes.txt": "hello"})
    _write_ovpack(
        temp_ovpack_path,
        {
            "demo/": "",
            "demo/files/": "",
            "demo/_ovpack/": "",
            "demo/_ovpack/index_records.jsonl": "",
            "demo/_ovpack/manifest.json": json.dumps(manifest),
            "demo/files/notes.txt": "hello",
            "demo/files/empty/": "",
        },
    )
    fake_fs = FakeVikingFS()

    with pytest.raises(InvalidArgumentError, match=r"entries do not match manifest") as exc_info:
        await import_ovpack(fake_fs, str(temp_ovpack_path), "viking://resources", request_ctx)

    assert exc_info.value.details["unexpected_directories"] == ["empty"]
    assert fake_fs.written_files == []


@pytest.mark.asyncio
async def test_import_ovpack_restores_user_session_without_vectorization(
    temp_ovpack_path: Path, request_ctx: RequestContext, binding_fs
):
    files = {
        ".meta.json": json.dumps({"session_id": "victim"}),
        "messages.jsonl": '{"id":"msg_1","role":"user","parts":[{"type":"text","text":"hi"}]}\n',
    }
    manifest = _manifest_for_files("victim", files)
    manifest["root"] = {
        "name": "victim",
        "uri": "viking://user/alice/sessions/victim",
        "scope": "user",
    }
    _write_ovpack_with_manifest(
        temp_ovpack_path,
        "victim",
        files,
        manifest=manifest,
    )
    fake_fs = FakeVikingFS()

    result = await import_ovpack(
        fake_fs,
        str(temp_ovpack_path),
        "viking://user/alice/sessions",
        request_ctx,
    )

    assert result == "viking://user/alice/sessions/victim"
    assert fake_fs.written_files == [
        "viking://user/alice/sessions/victim/.meta.json",
        "viking://user/alice/sessions/victim/messages.jsonl",
    ]
    assert fake_fs.tree_calls == []

    invalid_fs = FakeVikingFS()
    with pytest.raises(InvalidArgumentError, match=r"source scope does not match target scope"):
        await import_ovpack(invalid_fs, str(temp_ovpack_path), "viking://resources", request_ctx)
    with pytest.raises(InvalidArgumentError, match=r"source path is incompatible"):
        await import_ovpack(
            invalid_fs,
            str(temp_ovpack_path),
            "viking://user/alice/sessions/victim",
            request_ctx,
        )
    assert invalid_fs.written_files == []

    store = SimpleNamespace(
        _iter_uri_transfer_scope=Mock(side_effect=AssertionError("session scan"))
    )
    binding_fs.vector_store = store
    await binding_fs.write_file_bytes(result + "/messages.jsonl", b"old", ctx=request_ctx)
    await import_ovpack(
        binding_fs,
        str(temp_ovpack_path),
        "viking://user/alice/sessions",
        request_ctx,
        on_conflict="overwrite",
        vector_store=store,
    )
    store._iter_uri_transfer_scope.assert_not_called()


@pytest.mark.asyncio
async def test_import_ovpack_rejects_legacy_session_scope(
    temp_ovpack_path: Path, request_ctx: RequestContext
):
    manifest = _manifest_for_files("demo", {"notes.txt": "hello"})
    _write_ovpack_with_manifest(temp_ovpack_path, "demo", {"notes.txt": "hello"}, manifest=manifest)
    fake_fs = FakeVikingFS()

    with pytest.raises(InvalidArgumentError, match=r"scope: session"):
        await import_ovpack(fake_fs, str(temp_ovpack_path), "viking://session", request_ctx)

    assert fake_fs.written_files == []


@pytest.mark.asyncio
async def test_import_top_level_scope_package_requires_root_target(
    temp_ovpack_path: Path, request_ctx: RequestContext
):
    files = {"README.md": "hello"}
    for scope in ("resources", "agent"):
        uri = f"viking://{scope}"
        manifest = _manifest_for_files(scope, files)
        manifest["root"] = {"name": scope, "uri": uri, "scope": scope}
        _write_ovpack_with_manifest(temp_ovpack_path, scope, files, manifest=manifest)
        fake_fs = FakeVikingFS()

        with pytest.raises(InvalidArgumentError, match=r"must be imported to viking://"):
            await import_ovpack(fake_fs, str(temp_ovpack_path), uri, request_ctx)

        assert await import_ovpack(fake_fs, str(temp_ovpack_path), "viking://", request_ctx) == uri
        assert fake_fs.written_files == [f"{uri}/README.md"]

        _write_ovpack_with_manifest(temp_ovpack_path, "renamed", files, manifest=manifest)
        with pytest.raises(InvalidArgumentError, match=r"root name does not match zip root"):
            await import_ovpack(FakeVikingFS(), str(temp_ovpack_path), uri, request_ctx)


async def _restricted_pack_source(indexed_fs):
    fs, backend = indexed_fs
    admin = RequestContext(user=UserIdentifier("acct", "admin"), role=Role.ADMIN)
    reader = RequestContext(user=UserIdentifier("acct", "reader"), role=Role.USER)
    outsider = RequestContext(user=UserIdentifier("acct", "outsider"), role=Role.USER)
    root = "viking://resources/repo"
    original = root + "/nested/guide.md"
    await fs.write_file_bytes(original, b"# Current operating guide\n", ctx=admin)
    for uri, level in [(root, 1), (root + "/nested", 1), (original, 2)]:
        await backend.upsert(
            {
                "id": uri,
                "uri": uri,
                "account_id": admin.account_id,
                "level": level,
                "vector": [0.1, 0.2, 0.3, 0.4],
            },
            ctx=admin,
        )
    acl = AclManager(
        backend,
        SimpleNamespace(get_account=AsyncMock(return_value=SimpleNamespace(enabled=True))),
    )
    fs.acl_manager = backend.acl_manager = acl
    await fs.set_acl(
        root,
        entries=[{"principal": "user:reader", "level": "read"}],
        acl_mode=AclMode.RESTRICTED,
        ctx=admin,
    )
    assert await fs.read_file_bytes(original, ctx=reader) == b"# Current operating guide\n"
    with pytest.raises(PermissionDeniedError):
        await fs.read_file_bytes(original, ctx=outsider)
    return fs, admin, reader, outsider, original


@pytest.mark.asyncio
async def test_account_backup_includes_restricted_originals_without_crossing_accounts(
    indexed_fs, tmp_path, monkeypatch
):
    fs, admin, reader, outsider, original = await _restricted_pack_source(indexed_fs)
    _, backend = indexed_fs
    user_root = "viking://user/reader"
    file_only = {
        "settings/user_config.json": b"{}",
        "privacy/example/current.json": b"{}",
        "privacy/example/.abstract.md": b"Privacy description",
        "GLOBAL_POLICY.md": (SYSTEM_ASSETS_DIR / "user" / "GLOBAL_POLICY.md").read_bytes(),
        "skills/.skill-history/runbook.json": b'{"events": []}',
        "memories/soul.md": b"Agent instructions",
        "memories/preferences/example/.abstract.md": b"Memory summary",
        "memories/preferences/example/.overview.md": b"Memory overview",
    }
    for path, content in file_only.items():
        await fs.write_file_bytes(f"{user_root}/{path}", content, ctx=reader)
    memory_uri = f"{user_root}/memories/preferences/example/notes.md"
    await fs.write_file_bytes(memory_uri, b"same-account private notes", ctx=reader)
    other_admin = RequestContext(user=UserIdentifier("other", "admin"), role=Role.ADMIN)
    other_uri = "viking://resources/other-account-only.md"
    await fs.write_file_bytes(other_uri, b"other-account content", ctx=other_admin)
    pack = PackService(fs, vector_store=backend, vector_config_resolver=FakeVectorStore())
    archive = tmp_path / "account.ovpack"

    with pytest.raises(PermissionDeniedError):
        await pack.backup_ovpack(str(archive), ctx=reader, include_vectors=True)
    assert not archive.exists()
    with pytest.raises(
        InvalidArgumentError, match="incomplete OpenViking vector index snapshot"
    ) as exc:
        await pack.backup_ovpack(str(archive), ctx=admin, include_vectors=True)
    assert exc.value.details["missing_record_count"] == 1
    assert exc.value.details["missing_records"] == [
        "user/reader/memories/preferences/example/notes.md#level=2"
    ]
    await backend.upsert(
        {"id": memory_uri, "uri": memory_uri, "level": 2, "vector": [0.1, 0.2, 0.3, 0.4]},
        ctx=reader,
    )
    await pack.backup_ovpack(str(archive), ctx=admin, include_vectors=True)

    with zipfile.ZipFile(archive) as zf:
        prefix = "openviking-backup/files/"
        assert zf.read(prefix + "resources/repo/nested/guide.md") == await fs.read_file_bytes(
            original, ctx=admin
        )
        for path, content in file_only.items():
            assert zf.read(f"{prefix}user/reader/{path}") == content
        memory = "user/reader/memories/preferences/example/notes.md"
        assert zf.read(prefix + memory) == b"same-account private notes"
        records = [
            json.loads(line)
            for line in zf.read("openviking-backup/_ovpack/index_records.jsonl").splitlines()
        ]
        assert any(record["path"] == memory and record["vector"]["dense"] for record in records)
        assert prefix + "resources/other-account-only.md" not in zf.namelist()
        assert all(zf.read(name) != b"other-account content" for name in zf.namelist())
    assert await fs.read_file_bytes(other_uri, ctx=other_admin) == b"other-account content"
    with pytest.raises(PermissionDeniedError):
        await fs.read_file_bytes(original, ctx=outsider)

    vectorize_file = AsyncMock()
    vectorize_directory = AsyncMock()
    monkeypatch.setattr("openviking.storage.ovpack.operations.vectorize_file", vectorize_file)
    monkeypatch.setattr(
        "openviking.storage.ovpack.operations.vectorize_directory_meta", vectorize_directory
    )
    await pack.restore_ovpack(
        str(archive), ctx=other_admin, on_conflict="overwrite", vector_mode="recompute"
    )

    target_reader = RequestContext(user=UserIdentifier("other", "reader"), role=Role.USER)
    for path in ("settings/user_config.json", "GLOBAL_POLICY.md"):
        assert await fs.read_file_bytes(f"{user_root}/{path}", ctx=target_reader) == file_only[path]
    assert {call.kwargs["file_path"] for call in vectorize_file.await_args_list} == {
        original,
        memory_uri,
    }
    recomputed_directories = {call.args[0] for call in vectorize_directory.await_args_list}
    assert f"{user_root}/memories/preferences/example" in recomputed_directories
    assert f"{user_root}/privacy/example" not in recomputed_directories


@pytest.mark.asyncio
async def test_account_restore_overwrites_original_beneath_existing_restricted_root(
    indexed_fs, tmp_path, monkeypatch
):
    fs, admin, reader, outsider, original = await _restricted_pack_source(indexed_fs)
    archive = tmp_path / "account.ovpack"
    # Prepare a native package before restriction to isolate restore from backup's
    # own regression; the destination is restricted at the actual restore call.
    await fs.set_acl("viking://resources/repo", entries=[], acl_mode=AclMode.NONE, ctx=admin)
    await PackService(fs).backup_ovpack(str(archive), ctx=admin)
    await fs.set_acl(
        "viking://resources/repo",
        entries=[{"principal": "user:reader", "level": "read"}],
        acl_mode=AclMode.RESTRICTED,
        ctx=admin,
    )
    await fs.write_file_bytes(original, b"superseded content", ctx=admin)
    enqueue = AsyncMock()
    monkeypatch.setattr(
        "openviking.storage.ovpack.operations._enqueue_direct_vectorization", enqueue
    )

    with pytest.raises(PermissionDeniedError):
        await PackService(fs).restore_ovpack(str(archive), ctx=reader, on_conflict="overwrite")
    assert await fs.read_file_bytes(original, ctx=reader) == b"superseded content"
    assert (
        await PackService(fs).restore_ovpack(str(archive), ctx=admin, on_conflict="overwrite")
        == "viking://"
    )
    assert await fs.read_file_bytes(original, ctx=reader) == b"# Current operating guide\n"
    with pytest.raises(PermissionDeniedError):
        await fs.read_file_bytes(original, ctx=outsider)
    assert {call.args[1] for call in enqueue.await_args_list} == {
        "viking://resources",
        "viking://agent",
    }
    _, backend = indexed_fs
    root = "viking://resources/repo"
    await backend.upsert(
        {"id": original, "uri": original, "account_id": "acct", "level": 2, "vector": [0.1] * 4},
        ctx=admin,
    )
    scan_kw = {"recursive": True, "include_full_records": True}
    pkg = tmp_path / "repo.ovpack"
    _write_ovpack_with_manifest(pkg, "repo", {"nested/guide.md": "new", "z_extra.md": "extra"})
    enqueue.reset_mock()
    write = fs.write_file_bytes

    async def fail_write(uri, data, **kwargs):
        if uri == root + "/z_extra.md":
            raise OSError("disk full")
        return await write(uri, data, **kwargs)

    monkeypatch.setattr(fs, "write_file_bytes", fail_write)
    on_write = AsyncMock()
    kw = {"on_conflict": "overwrite", "vector_store": backend, "vector_mode": "recompute"}
    with pytest.raises(OSError, match="disk full"):
        await import_ovpack(fs, str(pkg), "viking://resources", admin, on_write=on_write, **kw)
    assert await fs.read_file_bytes(original, ctx=admin) == b"new"
    assert not await fs.exists(root + "/z_extra.md", ctx=admin)
    restored, _ = await backend._scan_uri_transfer_scope(admin, root, **scan_kw)
    assert original not in {record["id"] for record in restored}
    with pytest.raises(PermissionDeniedError):
        await fs.read_file_bytes(original, ctx=outsider)
    assert not enqueue.called
    assert [c.args for c in on_write.await_args_list] == [(root, False)]
    monkeypatch.setattr(fs, "write_file_bytes", write)
    await import_ovpack(fs, str(pkg), "viking://resources", admin, on_write=on_write, **kw)
    assert await fs.read_file_bytes(original, ctx=admin) == b"new"
    assert await fs.read_file_bytes(root + "/z_extra.md", ctx=admin) == b"extra"
    assert on_write.await_args.args == (root, True)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "operation,multipart,fault",
    [
        ("import", False, "partial_file"),
        ("restore", False, "stale_delete"),
        ("restore", True, "vector_delete"),
        ("import", True, "cancel"),
    ],
)
async def test_overwrite_retry_converges_with_native_files_and_vectors(
    indexed_fs, tmp_path, monkeypatch, operation, multipart, fault
):
    fs, backend = indexed_fs
    root = "viking://resources/demo"
    source, clean, target = [
        RequestContext(user=UserIdentifier(acct, "admin"), role=Role.ROOT)
        for acct in ("source", "clean", "target")
    ]
    meta = {"provider": "test", "model": "demo", "input": "text", "dimensions": 4}
    monkeypatch.setattr(
        "openviking.storage.ovpack.vectors.embedding_snapshot_metadata", lambda d, c: meta
    )
    monkeypatch.setattr(
        "openviking.storage.ovpack.vectors.current_embedding_metadata", lambda c: meta
    )
    pack = PackService(fs, vector_store=backend, vector_config_resolver=FakeVectorStore())
    files = {
        ".abstract.md": b"root abstract",
        ".overview.md": b"root overview",
        "notes.txt": b"complete restored notes",
    }
    for rel, content in files.items():
        await fs.write_file_bytes(f"{root}/{rel}", content, ctx=source)
    for uri, level in [(root, 0), (root, 1), (f"{root}/notes.txt", 2)]:
        await backend.upsert(
            {
                "id": f"src-{level}",
                "uri": uri,
                "level": level,
                "account_id": source.account_id,
                "vector": [0.1, 0.2, 0.3, 0.4],
                "abstract": f"restored-{level}",
            },
            ctx=source,
        )
    package = tmp_path / ("bundle" if multipart else "demo.ovpack")
    if operation == "restore":
        if multipart:
            await pack.backup_ovpack_bundle(
                ctx=source, include_vectors=True, max_part_size=20, output_dir=str(package)
            )
        else:
            await pack.backup_ovpack(str(package), ctx=source, include_vectors=True)
    elif multipart:
        await pack.export_ovpack_bundle(
            root, ctx=source, include_vectors=True, max_part_size=20, output_dir=str(package)
        )
    else:
        await pack.export_ovpack(root, str(package), ctx=source, include_vectors=True)

    async def apply(ctx, on_write=None):
        fn = getattr(pack, operation + "_ovpack" + ("_bundle" if multipart else ""))
        kw = {"parent": "viking://resources"} if operation == "import" else {}
        return await fn(
            str(package),
            ctx=ctx,
            on_conflict="overwrite",
            vector_mode="require",
            on_write=on_write,
            **kw,
        )

    await apply(clean)
    await fs.write_file_bytes(f"{root}/notes.txt", b"old", ctx=target)
    await fs.write_file_bytes(f"{root}/stale.txt", b"stale", ctx=target)
    await backend.upsert(
        {
            "id": "old-stale",
            "uri": f"{root}/stale.txt",
            "level": 2,
            "account_id": target.account_id,
            "vector": [0.9] * 4,
            "abstract": "old",
        },
        ctx=target,
    )
    await fs.write_file_bytes("viking://temp/retained.txt", b"runtime", ctx=target)

    orig_write, orig_rm, orig_read = fs.write_file_bytes, fs.rm, fs.read_file_bytes
    orig_del = backend._delete_vector_transfer_ids
    reads, triggered = [], False

    async def obs_read(uri, **kw):
        if kw.get("ctx").account_id == target.account_id:
            reads.append(uri)
        return await orig_read(uri, **kw)

    async def fail_write(uri, data, **kw):
        nonlocal triggered
        if not triggered and uri == f"{root}/notes.txt":
            triggered = True
            await orig_write(uri, data[:5], **kw)
            raise asyncio.CancelledError() if fault == "cancel" else OSError("partial")
        return await orig_write(uri, data, **kw)

    async def fail_rm(uri, **kw):
        nonlocal triggered
        if not triggered and uri == f"{root}/stale.txt":
            triggered = True
            raise OSError("stale")
        return await orig_rm(uri, **kw)

    async def fail_del(ctx, ids):
        nonlocal triggered
        if not triggered and ids:
            triggered = True
            await orig_del(ctx, ids[:1])
            raise OSError("vec-del")
        return await orig_del(ctx, ids)

    with monkeypatch.context() as mp:
        mp.setattr(fs, "read_file_bytes", obs_read)
        mp.setattr(fs._async_agfs, "cp", AsyncMock(side_effect=AssertionError("old copy")))
        target_obj, attr, hook = {
            "partial_file": (fs, "write_file_bytes", fail_write),
            "cancel": (fs, "write_file_bytes", fail_write),
            "stale_delete": (fs, "rm", fail_rm),
            "vector_delete": (backend, "_delete_vector_transfer_ids", fail_del),
        }[fault]
        mp.setattr(target_obj, attr, hook)
        on_write = AsyncMock()
        with pytest.raises(asyncio.CancelledError if fault == "cancel" else OSError):
            await apply(target, on_write)
        assert triggered and on_write.await_args.args[1] is False
        assert f"{root}/notes.txt" not in reads

    await apply(target)
    with monkeypatch.context() as mp:
        writes = AsyncMock(wraps=orig_write)
        mp.setattr(fs, "write_file_bytes", writes)
        await apply(target)
        assert not any(c.args[0].startswith(f"{root}/") for c in writes.await_args_list)
    for rel, content in files.items():
        assert await fs.read_file_bytes(f"{root}/{rel}", ctx=target) == content
    assert not await fs.exists(f"{root}/stale.txt", ctx=target)
    assert await fs.read_file_bytes("viking://temp/retained.txt", ctx=target) == b"runtime"
    snaps = []
    for ctx in (clean, target):
        records, _ = await backend._scan_uri_transfer_scope(
            ctx, root, recursive=True, include_full_records=True
        )
        snaps.append(sorted((r["uri"], r["level"], r["abstract"], r["vector"]) for r in records))
    assert snaps[0] == snaps[1]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "operation,case",
    [
        ("import", "late_checksum"),
        ("restore", "duplicate_file"),
        ("import", "totals"),
        ("restore", "vectors"),
        ("restore", "single_resolve"),
    ],
)
async def test_bundle_prevalidates_all_parts_before_first_mutation(
    tmp_path, request_ctx, monkeypatch, operation, case
):
    ctx = (
        RequestContext(user=request_ctx.user, role=Role.ADMIN)
        if operation == "restore"
        else request_ctx
    )
    bundle = tmp_path / "bundle"
    if operation == "import":
        manifest = await PackService(FakeExportVikingFS()).export_ovpack_bundle(
            "viking://resources/demo", ctx=ctx, max_part_size=5, output_dir=str(bundle)
        )
    else:
        manifest = await PackService(FakeBackupVikingFS()).backup_ovpack_bundle(
            ctx=ctx, max_part_size=5, output_dir=str(bundle)
        )
    assert manifest["total_parts"] > 1
    fs = FakeVikingFS()
    on_write = AsyncMock()
    monkeypatch.setattr(
        "openviking.storage.ovpack.operations._enqueue_direct_vectorization", AsyncMock()
    )
    kw = {"parent": "viking://resources"} if operation == "import" else {}
    method = getattr(PackService(fs), operation + "_ovpack_bundle")
    if case == "single_resolve":
        resolved = set()

        @asynccontextmanager
        async def resolver(index):
            assert index not in resolved
            resolved.add(index)
            yield str(bundle / manifest["parts"][index - 1]["filename"])

        fs.stat = AsyncMock(side_effect=FileNotFoundError())
        await method(
            str(bundle),
            ctx=ctx,
            on_conflict="overwrite",
            vector_mode="recompute",
            resolve_part=resolver,
            **kw,
        )
        assert resolved == set(range(1, manifest["total_parts"] + 1)) and fs.written_files
        return

    base, last = manifest["root"]["name"], manifest["parts"][-1]
    last_path = bundle / last["filename"]
    if case == "late_checksum":
        last_path.write_bytes(last_path.read_bytes() + b"corrupt")
    elif case == "duplicate_file":
        first = manifest["parts"][0]
        last_path.write_bytes((bundle / first["filename"]).read_bytes())
        _rewrite_ovpack_manifest(
            last_path, base, lambda m: m["part"].update(index=last["part_index"])
        )
        for key in ("content_sha256", "content_bytes", "file_count", "has_dense", "dense_count"):
            last[key] = first[key]
        last["size"] = last_path.stat().st_size
        last["sha256"] = hashlib.sha256(last_path.read_bytes()).hexdigest()
    elif case == "totals":
        manifest["total_files"] += 1
    (bundle / "manifest.json").write_text(json.dumps(manifest))
    with pytest.raises(InvalidArgumentError):
        await method(
            str(bundle),
            ctx=ctx,
            on_conflict="overwrite",
            on_write=on_write,
            vector_mode="require" if case == "vectors" else "recompute",
            **kw,
        )
    on_write.assert_not_awaited()
    assert fs.written_files == fs.created_dirs == fs.removed_roots == []


@pytest.mark.asyncio
async def test_encrypted_overwrite_skips_identical_plaintext(tmp_path, request_ctx, monkeypatch):
    from openviking.crypto.encryptor import FileEncryptor
    from openviking.crypto.providers import LocalFileProvider
    from openviking.pyagfs import get_binding_client
    from openviking.storage.viking_fs import VikingFS
    from openviking.utils.agfs_utils import RagfsBindingConfig, mount_agfs_backend
    from openviking_cli.utils.config.agfs_config import AGFSConfig

    encryptor = FileEncryptor(LocalFileProvider(root_key="ab" * 32))
    config = RagfsBindingConfig(
        agfs=AGFSConfig(path=str(tmp_path), backend="local"),
        root_key=await encryptor.provider.get_root_key(),
        provider_type=encryptor.provider_type,
    )
    client_type, _ = get_binding_client()
    client = client_type(None, config=config.to_binding_dict())
    try:
        mount_agfs_backend(client, config)
        fs = VikingFS(agfs=client, encryptor=encryptor)
        root = "viking://resources/demo"
        await fs.write_file_bytes(f"{root}/same.md", b"same", ctx=request_ctx)
        await fs.write_file_bytes(f"{root}/changed.md", b"old longer content", ctx=request_ctx)
        assert (await fs._async_agfs.stat(fs._uri_to_path(f"{root}/same.md", ctx=request_ctx)))[
            "size"
        ] > len(b"same")
        pkg = tmp_path / "demo.ovpack"
        _write_ovpack_with_manifest(pkg, "demo", {"same.md": "same", "changed.md": "new"})
        write = AsyncMock(wraps=fs.write_file_bytes)
        monkeypatch.setattr(fs, "write_file_bytes", write)
        monkeypatch.setattr(
            "openviking.storage.ovpack.operations._enqueue_direct_vectorization", AsyncMock()
        )
        await import_ovpack(
            fs,
            str(pkg),
            "viking://resources",
            request_ctx,
            on_conflict="overwrite",
            vector_mode="recompute",
        )
        assert [c.args[0] for c in write.await_args_list] == [f"{root}/changed.md"]
        assert await fs.read_file_bytes(f"{root}/changed.md", ctx=request_ctx) == b"new"
    finally:
        client.close()
