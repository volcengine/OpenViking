# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Security regression tests for ovpack import target-policy enforcement."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import tempfile
import threading
import zipfile
from contextlib import asynccontextmanager
from dataclasses import asdict, replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.server.store_assembly import build_api_key_manager
from openviking.service.pack_service import PackService
from openviking.service.pack_tasks import build_store_part_resolver
from openviking.storage.acl import AclManager, AclMode
from openviking.storage.errors import ResourceBusyError
from openviking.storage.index_consistency import IndexConsistencyReport, IndexExpectation
from openviking.storage.live_context_mount_store import (
    LiveContextMountRecord,
    LiveContextMountStore,
)
from openviking.storage.ovpack import live_context, operations
from openviking.storage.ovpack.operations import (
    backup_ovpack,
    export_ovpack,
    export_ovpack_bundle,
    import_ovpack,
    import_ovpack_bundle,
    restore_ovpack,
)
from openviking.system_assets import SYSTEM_ASSETS_DIR
from openviking_cli.exceptions import (
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
)
from openviking_cli.session.user_id import UserIdentifier
from tests.server.account_store_fakes import InMemoryAGFS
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

    async def stat_raw(self, uri: str, ctx=None):
        del ctx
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
        if uri not in self.binary_files:
            raise FileNotFoundError(uri)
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
    async def stat_raw(self, uri, ctx=None):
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
    temp_ovpack_path: Path,
    request_ctx: RequestContext,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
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

    # Single-file export enforces max_single_file_bytes early and preserves existing archive on failure.
    original_bytes = temp_ovpack_path.read_bytes()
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
    assert temp_ovpack_path.read_bytes() == original_bytes

    # Multi-part v3 bundle splits files across parts and allows oversized single files to occupy one part.
    bundle_dir = tmp_path / "demo-bundle"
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

    # Pre-created empty bundle dir cleans up on failure and succeeds on immediate retry.
    retry_dir = tmp_path / "retry-bundle"
    retry_dir.mkdir()
    with pytest.raises(OSError, match="boom"):
        await export_ovpack_bundle(
            FakeExportVikingFS(),
            "viking://resources/demo",
            ctx=request_ctx,
            output_dir=str(retry_dir),
            on_part_ready=AsyncMock(side_effect=OSError("boom")),
        )
    assert retry_dir.is_dir() and list(retry_dir.iterdir()) == []
    retry_manifest = await export_ovpack_bundle(
        FakeExportVikingFS(), "viking://resources/demo", ctx=request_ctx, output_dir=str(retry_dir)
    )
    assert (retry_dir / "manifest.json").is_file() and retry_manifest["total_parts"] >= 1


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


@pytest.fixture
def live_mount_record():
    return LiveContextMountRecord(
        "viking://resources/README.md",
        "weather",
        "current",
        "viking://agent/tools/weather/current.json",
        "v1",
        "{}",
        '{"title":"Weather","description":null,"timeout_seconds":60}',
        "original",
        "alice",
    )


async def _backup_for_restore(tmp_path, ctx, bundle):
    source = PackService(FakeBackupVikingFS())
    path = tmp_path / ("bundle" if bundle else "backup.ovpack")
    if bundle:
        await source.backup_ovpack_bundle(ctx, output_dir=str(path))
    else:
        await source.backup_ovpack(str(path), ctx)
    return path


@pytest.mark.parametrize("cancel", [False, True])
async def test_mount_spooling_keeps_loop_responsive_and_waits_before_cleanup(
    tmp_path, monkeypatch, live_mount_record, cancel
):
    ctx = RequestContext(user=UserIdentifier("acct", "admin"), role=Role.ADMIN)
    store = LiveContextMountStore(tmp_path / "mounts.db")
    await store.upsert(live_mount_record, ctx)
    owner = threading.get_ident()
    loop = asyncio.get_running_loop()
    started, finish = asyncio.Event(), threading.Event()
    directories, cleaned = [], []
    mkdtemp, write, cleanup, stat = (
        tempfile.mkdtemp,
        Path.write_bytes,
        live_context.shutil.rmtree,
        Path.stat,
    )

    def create(*args, **kwargs):
        assert threading.get_ident() != owner
        directory = mkdtemp(*args, **kwargs)
        directories.append(directory)
        return directory

    def spool(path, data):
        assert threading.get_ident() != owner
        loop.call_soon_threadsafe(started.set)
        assert finish.wait(timeout=5)
        return write(path, data)

    def remove(directory):
        assert threading.get_ident() != owner
        cleanup(directory)
        cleaned.append(directory)

    def no_spool_stat(path, *args, **kwargs):
        assert not directories or not str(path).startswith(directories[0])
        return stat(path, *args, **kwargs)

    async def capture():
        async with live_context.capture_mount_backup(FakeBackupVikingFS(), store, ctx) as snapshot:

            async def empty():
                for entry in ():
                    yield entry

            return [entry async for entry in snapshot.entries(empty())]

    monkeypatch.setattr(tempfile, "mkdtemp", create)
    monkeypatch.setattr(Path, "write_bytes", spool)
    monkeypatch.setattr(live_context.shutil, "rmtree", remove)
    monkeypatch.setattr(Path, "stat", no_spool_stat)
    task = asyncio.create_task(capture())
    try:
        await asyncio.wait_for(started.wait(), timeout=1)
        if cancel:
            task.cancel()
        assert await asyncio.wait_for(store.snapshot(ctx), timeout=1) == [live_mount_record]
        assert not task.done()
        assert store._locks[ctx.account_id].locked()
        assert not cleaned
    finally:
        finish.set()
        if cancel:
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, timeout=2)
        else:
            entries = await asyncio.wait_for(task, timeout=2)
            assert entries[-1]["size"] == len(b"hello")
    assert cleaned == directories
    assert not store._locks[ctx.account_id].locked()


@pytest.mark.parametrize("bundle", [False, True])
async def test_backup_captures_mount_files_before_releasing_lock(
    tmp_path, monkeypatch, live_mount_record, bundle
):
    ctx = RequestContext(user=UserIdentifier("acct", "admin"), role=Role.ADMIN)
    fs = FakeBackupVikingFS()
    store = LiveContextMountStore(tmp_path / "mounts.db")
    await store.upsert(live_mount_record, ctx)
    tree = fs.tree
    mutated = False
    callbacks = []

    async def concurrent_unmount(uri, **kwargs):
        nonlocal mutated
        entries = await tree(uri, **kwargs)
        if not mutated:
            # Traversal must not hold the account lock. Simulate a complete unmount.
            async def unmount():
                async with store.lock(ctx, uris=(live_mount_record.node_uri,)):
                    await store.remove(live_mount_record.node_uri, ctx, recursive=False)
                    del fs.binary_files[live_mount_record.node_uri]

            await asyncio.wait_for(unmount(), timeout=1)
            mutated = True
        return [entry for entry in entries if entry.get("uri") != live_mount_record.node_uri]

    async def part_ready(part, path):
        async def record_part():
            async with store.lock(ctx):
                callbacks.append(part["part_index"])

        await asyncio.wait_for(record_part(), timeout=1)

    monkeypatch.setattr(fs, "tree", concurrent_unmount)
    pack = PackService(fs, mount_store=store)
    if bundle:
        directory = tmp_path / "bundle"
        manifest = await pack.backup_ovpack_bundle(
            ctx, output_dir=str(directory), on_part_ready=part_ready, include_live_context=True
        )
        paths = [directory / part["filename"] for part in manifest["parts"]]
        assert callbacks
    else:
        paths = [tmp_path / "backup.ovpack"]
        await pack.backup_ovpack(str(paths[0]), ctx, include_live_context=True)
    captured = []
    for path in paths:
        with zipfile.ZipFile(path) as archive:
            manifest = json.loads(archive.read("openviking-backup/_ovpack/manifest.json"))
            captured.extend(entry for entry in manifest["entries"] if "live_context_mount" in entry)
            if any(entry["path"] == "resources/README.md" for entry in manifest["entries"]):
                assert archive.read("openviking-backup/files/resources/README.md") == b"hello"
    assert mutated
    assert [entry["live_context_mount"] for entry in captured] == [asdict(live_mount_record)]
    assert await store.snapshot(ctx) == []


@pytest.mark.parametrize("bundle,vector_action", [(False, "restore"), (True, "recompute")])
async def test_restore_reserves_scopes_only_during_file_and_mount_commit(
    tmp_path, monkeypatch, live_mount_record, bundle, vector_action
):
    ctx = RequestContext(user=UserIdentifier("acct", "admin"), role=Role.ADMIN)
    path = await _backup_for_restore(tmp_path, ctx, bundle)
    store = LiveContextMountStore(tmp_path / "mounts.db")
    await store.upsert(live_mount_record, ctx)
    phases = []
    write_members = operations._write_restore_members

    async def prepare(*args, **kwargs):
        async with store.lock(ctx):
            phases.append("prepare")
        return vector_action

    async def write(*args, **kwargs):
        with pytest.raises(ResourceBusyError):
            async with store.lock(ctx, uris=(live_mount_record.node_uri,)):
                pass
        assert await store.get(live_mount_record.node_uri, ctx) == live_mount_record
        phases.append("write")
        return await write_members(*args, **kwargs)

    async def vectorize(*args, **kwargs):
        async with store.lock(ctx):
            assert await store.snapshot(ctx) == []
            phases.append("vectorize")

    monkeypatch.setattr(operations, "choose_vector_restore_action", prepare)
    monkeypatch.setattr(operations, "_root_exists", AsyncMock(return_value=False))
    monkeypatch.setattr(operations, "_write_restore_members", write)
    monkeypatch.setattr(operations, "restore_vector_snapshot_from_zip", vectorize)
    monkeypatch.setattr(operations, "_apply_restore_recompute", vectorize)
    pack = PackService(FakeVikingFS(), mount_store=store)
    method = pack.restore_ovpack_bundle if bundle else pack.restore_ovpack
    await method(str(path), ctx, restore_live_context=True)
    assert phases[0] == "prepare"
    assert "write" in phases
    assert phases[-1] == "vectorize"


@pytest.mark.parametrize("bundle,on_conflict", [(False, "skip"), (True, "fail")])
async def test_restore_rechecks_targets_after_reserving_mount_scopes(
    tmp_path, monkeypatch, live_mount_record, bundle, on_conflict
):
    ctx = RequestContext(user=UserIdentifier("acct", "admin"), role=Role.ADMIN)
    path = await _backup_for_restore(tmp_path, ctx, bundle)
    store = LiveContextMountStore(tmp_path / "mounts.db")
    await store.upsert(live_mount_record, ctx)
    calls = 0

    async def mounted_while_waiting(fs, uri, ctx):
        nonlocal calls
        calls += 1
        # The target appeared between preparation and acquiring the reservation.
        return calls > 3 and uri == "viking://resources"

    write_members = AsyncMock()
    monkeypatch.setattr(operations, "_root_exists", mounted_while_waiting)
    monkeypatch.setattr(operations, "_write_restore_members", write_members)
    monkeypatch.setattr(
        operations, "choose_vector_restore_action", AsyncMock(return_value="recompute")
    )
    pack = PackService(FakeVikingFS(), mount_store=store)
    method = pack.restore_ovpack_bundle if bundle else pack.restore_ovpack
    if on_conflict == "fail":
        from openviking_cli.exceptions import ConflictError

        with pytest.raises(ConflictError):
            await method(str(path), ctx, on_conflict=on_conflict, restore_live_context=True)
    else:
        await method(str(path), ctx, on_conflict=on_conflict, restore_live_context=True)
    write_members.assert_not_awaited()
    assert await store.snapshot(ctx) == [live_mount_record]
    async with store.lock(ctx):
        pass


@pytest.mark.asyncio
async def test_backup_restore_contract(
    temp_ovpack_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
):
    admin_ctx = RequestContext(user=UserIdentifier("acct", "admin"), role=Role.ADMIN)
    backup_fs = FakeBackupVikingFS()
    source_mounts = LiveContextMountStore(tmp_path / "source-mounts.db")
    mounts = [
        LiveContextMountRecord(
            "viking://resources/README.md",
            "weather",
            "current",
            "viking://agent/tools/weather/current.json",
            "v1",
            '{"city":"北京"}',
            '{"title":"天气","description":null,"timeout_seconds":60}',
            "2026-12-11T00:00:00+00:00",
            "alice",
        ),
        LiveContextMountRecord(
            "viking://agent/skills/shared/SKILL.md",
            "weather",
            "current",
            "viking://user/bob/tools/weather/current.json",
            "v2",
            "{}",
            '{"title":"Personal","description":"Forecast","timeout_seconds":30}',
            "2026-12-11T00:00:00+00:00",
            "bob",
        ),
    ]
    foreign_ctx = RequestContext(user=UserIdentifier("foreign", "admin"), role=Role.ADMIN)
    for mount in mounts:
        await source_mounts.upsert(mount, admin_ctx)
    await source_mounts.upsert(
        replace(mounts[0], node_uri="viking://resources/missing.md"), admin_ctx
    )
    await source_mounts.upsert(replace(mounts[0], input_revision="foreign"), foreign_ctx)
    await PackService(backup_fs, mount_store=source_mounts).backup_ovpack(
        str(temp_ovpack_path), ctx=admin_ctx, include_live_context=True
    )

    with zipfile.ZipFile(temp_ovpack_path, "r") as zf:
        names = set(zf.namelist())
        manifest = json.loads(zf.read("openviking-backup/_ovpack/manifest.json").decode("utf-8"))

    manifest_paths = {entry["path"] for entry in manifest["entries"]}
    assert [
        entry["live_context_mount"]
        for entry in manifest["entries"]
        if "live_context_mount" in entry
    ] == [asdict(mount) for mount in mounts]
    assert not any("live_context_nodes.db" in name for name in names)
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
    fake_fs.stat_raw = AsyncMock(side_effect=FileNotFoundError())
    fake_fs.rm = AsyncMock()
    target_mounts = LiveContextMountStore(tmp_path / "target-mounts.db")
    await target_mounts.upsert(replace(mounts[0], user_id="old-owner"), admin_ctx)
    stale_mount = replace(mounts[0], node_uri="viking://resources/stale.md")
    await target_mounts.upsert(stale_mount, admin_ctx)
    await target_mounts.upsert(stale_mount, foreign_ctx)
    assert (
        await PackService(fake_fs, mount_store=target_mounts).restore_ovpack(
            str(temp_ovpack_path),
            ctx=admin_ctx,
            on_conflict="overwrite",
            backup_type="data",
            restore_live_context=True,
        )
        == "viking://"
    )
    assert await target_mounts.snapshot(admin_ctx) == sorted(mounts, key=lambda r: r.node_uri)
    assert await target_mounts.snapshot(foreign_ctx) == [stale_mount]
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
    bundle_dir = tmp_path / "backup-bundle"
    bundle_manifest = await PackService(
        FakeBackupVikingFS(), mount_store=source_mounts
    ).backup_ovpack_bundle(
        ctx=admin_ctx,
        max_part_size=20,
        output_dir=str(bundle_dir),
        include_live_context=True,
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
    bundle_restore_fs.stat_raw = AsyncMock(side_effect=FileNotFoundError())
    bundle_restore_fs.rm = AsyncMock()
    assert (
        await PackService(bundle_restore_fs, mount_store=target_mounts).restore_ovpack_bundle(
            str(bundle_dir),
            ctx=admin_ctx,
            on_conflict="overwrite",
            backup_type="data",
            restore_live_context=True,
        )
        == "viking://"
    )
    assert set(bundle_restore_fs.written_files) == {
        "viking://resources/README.md",
        "viking://agent/skills/shared/SKILL.md",
        "viking://user/resources/sessions/sess_1/.meta.json",
    }
    assert await target_mounts.snapshot(admin_ctx) == sorted(mounts, key=lambda r: r.node_uri)
    assert await target_mounts.snapshot(foreign_ctx) == [stale_mount]

    # Skipping, conflicts, and malformed bindings leave both files and index untouched.
    for bundle, path in ((False, temp_ovpack_path), (True, bundle_dir)):
        conflict_fs = FakeVikingFS()
        conflict_fs.stat_raw = AsyncMock(return_value={"isDir": True})
        pack = PackService(conflict_fs, mount_store=target_mounts)
        method = pack.restore_ovpack_bundle if bundle else pack.restore_ovpack
        before = await target_mounts.snapshot(admin_ctx)
        await method(str(path), ctx=admin_ctx, on_conflict="skip", restore_live_context=True)
        with pytest.raises(operations.ConflictError):
            await method(str(path), ctx=admin_ctx, on_conflict="fail", restore_live_context=True)
        assert await target_mounts.snapshot(admin_ctx) == before
        assert not conflict_fs.written_files

    invalid_path = tmp_path / "invalid-mount.ovpack"
    for invalid in (
        {**asdict(mounts[0]), "node_uri": "viking://resources/other.md"},
        {**asdict(mounts[0]), "args_json": "[]"},
        {**asdict(mounts[0]), "input_revision": "changed-without-checksum"},
        {**asdict(mounts[0]), "data": '{"result":"remote response"}'},
        {**asdict(mounts[0]), "tool_uri": "viking://user/bob/tools/weather/current.json"},
        {**asdict(mounts[0]), "account_id": "foreign"},
    ):
        invalid_path.write_bytes(temp_ovpack_path.read_bytes())
        _rewrite_ovpack_manifest(
            invalid_path,
            "openviking-backup",
            lambda m, invalid=invalid: next(
                e for e in m["entries"] if "live_context_mount" in e
            ).update(live_context_mount=invalid),
        )
        on_write = AsyncMock()
        before = await target_mounts.snapshot(admin_ctx)
        with pytest.raises(InvalidArgumentError):
            await PackService(fake_fs, mount_store=target_mounts).restore_ovpack(
                str(invalid_path),
                admin_ctx,
                on_conflict="overwrite",
                on_write=on_write,
                restore_live_context=True,
            )
        on_write.assert_not_awaited()
        assert await target_mounts.snapshot(admin_ctx) == before

    # A node-file write failure must not replace the previously committed index.
    failed_fs = FakeVikingFS()
    failed_fs.stat_raw = AsyncMock(side_effect=FileNotFoundError())
    failed_fs.write_file_bytes = AsyncMock(side_effect=OSError("write failed"))
    before = await target_mounts.snapshot(admin_ctx)
    with pytest.raises(OSError, match="write failed"):
        await PackService(failed_fs, mount_store=target_mounts).restore_ovpack(
            str(temp_ovpack_path), admin_ctx, on_conflict="overwrite", restore_live_context=True
        )
    assert await target_mounts.snapshot(admin_ctx) == before

    # Even a late part with a valid ZIP checksum must pass binding validation first.
    part = bundle_manifest["parts"][-1]
    part_path = bundle_dir / part["filename"]
    original_part = part_path.read_bytes()
    _rewrite_ovpack_manifest(
        part_path,
        "openviking-backup",
        lambda m: next(e for e in m["entries"] if "live_context_mount" in e)[
            "live_context_mount"
        ].update(node_uri="viking://resources/wrong.md"),
    )
    invalid_bundle_manifest = {
        **bundle_manifest,
        "parts": [dict(p) for p in bundle_manifest["parts"]],
    }
    invalid_bundle_manifest["parts"][-1].update(
        size=part_path.stat().st_size, sha256=hashlib.sha256(part_path.read_bytes()).hexdigest()
    )
    (bundle_dir / "manifest.json").write_text(json.dumps(invalid_bundle_manifest))
    on_write = AsyncMock()
    with pytest.raises(InvalidArgumentError, match="does not match its node"):
        await PackService(fake_fs, mount_store=target_mounts).restore_ovpack_bundle(
            str(bundle_dir),
            admin_ctx,
            on_conflict="overwrite",
            on_write=on_write,
            restore_live_context=True,
        )
    on_write.assert_not_awaited()
    assert await target_mounts.snapshot(admin_ctx) == before
    part_path.write_bytes(original_part)
    (bundle_dir / "manifest.json").write_text(json.dumps(bundle_manifest))

    # Public data operations neither read mount snapshots nor replace the target index.
    default_path = tmp_path / "default-data.ovpack"
    default_bundle = tmp_path / "default-data-bundle"
    before = await target_mounts.snapshot(admin_ctx)
    with monkeypatch.context() as default_context:
        read_mounts = AsyncMock(side_effect=AssertionError("default backup read mount index"))
        write_mounts = AsyncMock(side_effect=AssertionError("default restore changed mount index"))
        default_context.setattr(source_mounts, "snapshot", read_mounts)
        default_context.setattr(target_mounts, "restore_snapshot", write_mounts)
        default_pack = PackService(FakeBackupVikingFS(), mount_store=source_mounts)
        await default_pack.backup_ovpack(str(default_path), admin_ctx)
        await default_pack.backup_ovpack_bundle(admin_ctx, output_dir=str(default_bundle))
        for bundle, path in ((False, temp_ovpack_path), (True, bundle_dir)):
            default_restore = PackService(fake_fs, mount_store=target_mounts)
            method = (
                default_restore.restore_ovpack_bundle if bundle else default_restore.restore_ovpack
            )
            await method(str(path), admin_ctx, on_conflict="overwrite")
        read_mounts.assert_not_awaited()
        write_mounts.assert_not_awaited()
    assert await target_mounts.snapshot(admin_ctx) == before
    for path in (default_path, default_bundle / "part-0001.ovpack"):
        with zipfile.ZipFile(path) as zf:
            default_manifest = json.loads(zf.read("openviking-backup/_ovpack/manifest.json"))
        assert all("live_context_mount" not in entry for entry in default_manifest["entries"])

    # Old data packages still restore, clearing obsolete bindings in replaced scopes.
    old_path = tmp_path / "old-data.ovpack"
    await PackService(FakeBackupVikingFS()).backup_ovpack(str(old_path), admin_ctx)
    await PackService(fake_fs, mount_store=target_mounts).restore_ovpack(
        str(old_path), admin_ctx, on_conflict="overwrite", restore_live_context=True
    )
    assert await target_mounts.snapshot(admin_ctx) == []
    assert await target_mounts.snapshot(foreign_ctx) == [stale_mount]

    # Account-domain backup exports credential-free JSONL across single-file and multi-part bundle.
    mgr = build_api_key_manager("root-secret", viking_fs=SimpleNamespace(agfs=InMemoryAGFS()))
    await mgr.load()
    try:
        await mgr.create_account("acct", "admin")
        await mgr.register_user("acct", "reader", Role.USER)
        await mgr.create_group("acct", "team")
        await mgr.add_group_members("acct", "team", ["admin", "reader"])
        await mgr.set_frozen_file("acct", "reader", "settings/locked.md", True)
        acct_pack = PackService(None, mount_store=source_mounts)
        acct_pack.set_account_manager(mgr)
        acct_file, acct_bundle = tmp_path / "acct.ovpack", tmp_path / "acct-bundle"
        for method, args in (
            (acct_pack.backup_ovpack, (str(acct_file),)),
            (acct_pack.backup_ovpack_bundle, ()),
        ):
            with pytest.raises(InvalidArgumentError, match="include_live_context"):
                await method(*args, ctx=admin_ctx, backup_type="account", include_live_context=True)
        with pytest.raises(InvalidArgumentError, match="include_vectors"):
            await acct_pack.backup_ovpack(str(acct_file), admin_ctx, True, backup_type="account")
        await acct_pack.backup_ovpack(str(acct_file), admin_ctx, backup_type="account")
        with zipfile.ZipFile(acct_file) as zf:
            acct_manifest = json.loads(zf.read("openviking-backup/_ovpack/manifest.json"))
            single_jsonl = zf.read("openviking-backup/_ovpack/account.jsonl")
        assert acct_manifest["type"] == "account" and len(acct_manifest["entries"]) == 1
        assert all("live_context_mount" not in entry for entry in acct_manifest["entries"])
        assert acct_manifest["account"]["size"] == len(single_jsonl) > 0
        assert b"root-secret" not in single_jsonl and b"key_hash" not in single_jsonl
        max_part = acct_file.stat().st_size - 1
        bman = await acct_pack.backup_ovpack_bundle(
            admin_ctx, max_part_size=max_part, backup_type="account", output_dir=str(acct_bundle)
        )
        assert bman["total_parts"] >= 2
        for method, path in (
            (acct_pack.restore_ovpack, acct_file),
            (acct_pack.restore_ovpack_bundle, acct_bundle),
        ):
            with pytest.raises(InvalidArgumentError, match="restore_live_context"):
                await method(str(path), admin_ctx, restore_live_context=True)
        parts_jsonl = b""
        for part in bman["parts"]:
            with zipfile.ZipFile(acct_bundle / part["filename"]) as zf:
                parts_jsonl += zf.read("openviking-backup/_ovpack/account.jsonl")
            assert (acct_bundle / part["filename"]).stat().st_size <= max_part
        assert parts_jsonl == single_jsonl
        for bundle, path in ((False, acct_file), (True, acct_bundle)):
            for api in (acct_pack, operations):
                method = getattr(api, "restore_ovpack_bundle" if bundle else "restore_ovpack")
                args = (str(path),) if api is acct_pack else (None, str(path))
                with pytest.raises(InvalidArgumentError, match="type account: on_conflict$"):
                    await method(*args, ctx=admin_ctx, on_conflict="fail")
                with pytest.raises(InvalidArgumentError, match="type account: vector_mode$"):
                    await method(*args, ctx=admin_ctx, vector_mode="auto")
                with pytest.raises(
                    InvalidArgumentError, match="type account: on_conflict, vector_mode$"
                ):
                    await method(*args, ctx=admin_ctx, vector_mode="auto", on_conflict="skip")
        assert await acct_pack.restore_ovpack(str(acct_file), ctx=admin_ctx) == "viking://"
        assert await acct_pack.restore_ovpack_bundle(str(acct_bundle), ctx=admin_ctx) == "viking://"
        # Keep HTTP/queued contracts alongside the account/data round trips.
        import httpx

        from openviking.server.app import create_app
        from openviking.server.auth.plugins import TrustedAuthPlugin
        from openviking.server.config import ServerConfig
        from openviking.server.routers import pack as router
        from openviking.service.pack_tasks import PackTasks
        from openviking.service.task_store import PersistentTaskStore
        from openviking.service.task_tracker import TaskTracker
        from openviking.service.task_work_index import bind_task_context, prepare_task_payload
        from tests.test_task_tracker import _FakeAgfs

        app = create_app()
        app.state.api_key_manager = mgr
        app.state.config = ServerConfig(auth_mode="trusted", root_api_key="root-secret")
        app.state.auth_plugin = TrustedAuthPlugin()
        app.state.auth_plugin._api_key_manager = mgr
        app.dependency_overrides[router.get_request_context] = lambda: admin_ctx
        submit, cleanup = AsyncMock(return_value={"task_id": "restore"}), AsyncMock()
        service = SimpleNamespace(pack=acct_pack, pack_tasks=SimpleNamespace(submit=submit))
        store = SimpleNamespace(resolve_for_consume=AsyncMock())
        monkeypatch.setattr(router.TempUploadStore, "build", lambda config: store)
        monkeypatch.setattr(router, "get_service", lambda: service)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app), base_url="http://test"
        ) as client:
            for wait in (True, False):
                for value in ("omitted", False, None, True):
                    body = {"type": "account", "wait": wait}
                    if value != "omitted":
                        body["include_vectors"] = value
                    response = await client.post("/api/v1/pack/backup", json=body)
                    assert response.status_code == (400 if value is True else 200), response.text
                for name in ("on_conflict", "vector_mode"):
                    body = {"type": "account", "temp_file_id": "upload", "wait": wait}
                    body[name] = None
                    assert (await client.post("/api/v1/pack/restore", json=body)).status_code == 400
            store.resolve_for_consume.assert_not_awaited()
            owner = {"account_id": "acct", "user_id": "admin"}
            for bundle in (False, True):
                sources = (
                    ("account", acct_bundle if bundle else acct_file, bman),
                    ("data", bundle_dir if bundle else temp_ovpack_path, bundle_manifest),
                )
                for source_type, path, manifest in sources:
                    before = await mgr.export_account_state("acct")
                    store.resolve_for_consume.side_effect = (
                        lambda upload, ctx, path=path, bundle=bundle: SimpleNamespace(
                            local_path=str(path / upload) if bundle else str(path), cleanup=cleanup
                        )
                    )
                    inputs = {"temp_file_id": "upload"}
                    if bundle:
                        inputs = {
                            "manifest_temp_file_id": "manifest.json",
                            "part_temp_file_ids": [p["filename"] for p in manifest["parts"]],
                        }
                    requested = "data" if source_type == "account" else "account"
                    for wait in (True, False):
                        body = dict(type=requested, wait=wait, **inputs)
                        response = await client.post("/api/v1/pack/restore", json=body)
                        assert response.status_code == (400 if wait else 200)
                        if wait:
                            result = response.json()["error"]
                        else:
                            tracker = TaskTracker(PersistentTaskStore(_FakeAgfs()))
                            await tracker.create("pack_restore", task_id="restore", **owner)
                            await tracker.start("restore", **owner)
                            monkeypatch.setattr(
                                "openviking.service.pack_tasks.get_task_tracker",
                                lambda tracker=tracker: tracker,
                            )
                            handler = PackTasks(acct_pack)
                            handler.upload_store = store
                            args = submit.await_args.args[1]
                            assert args["backup_type"] == requested
                            payload = {
                                "operation": "restore",
                                "args": args,
                                "role": "admin",
                                "group_ids": [],
                                "actor_peer_id": None,
                                "from_oauth": False,
                            }
                            with bind_task_context("restore", task_type="pack_restore", **owner):
                                payload, _ = prepare_task_payload(payload)
                            await handler.on_dequeue(payload)
                            task = await tracker.get("restore", **owner)
                            assert task.status == "failed"
                            assert task.stage not in {"writing", "files_written"}
                            result = task.result
                            assert "target_may_be_partial" not in result
                        assert result["code"] == "INVALID_ARGUMENT"
                        assert result["details"] == {
                            "requested_type": requested,
                            "manifest_type": source_type,
                        }
                        assert await mgr.export_account_state("acct") == before
            assert cleanup.await_count == store.resolve_for_consume.await_count == 8
            store.resolve_for_consume.side_effect = None
            store.resolve_for_consume.return_value = SimpleNamespace(
                local_path=str(acct_file), cleanup=cleanup
            )
            for name in ("type", "on_conflict", "vector_mode", "omitted"):
                body = {"temp_file_id": "upload"}
                if name != "omitted":
                    body[name] = "account" if name == "type" else None
                response = await client.post("/api/v1/pack/restore", json=body)
                assert response.status_code == (
                    400 if name in {"on_conflict", "vector_mode"} else 200
                )
            app.dependency_overrides.clear()
            before = await mgr.export_account_state("acct")
            headers = {
                "X-API-Key": "root-secret",
                "X-OpenViking-Account": "acct",
                "X-OpenViking-User": "reader",
                "X-OpenViking-Role": "admin",
            }
            body = {"temp_file_id": "upload", "type": "account"}
            response = await client.post("/api/v1/pack/restore", json=body, headers=headers)
            assert response.status_code == 200, response.text
            assert await mgr.export_account_state("acct") == before
        entered, release = threading.Event(), threading.Event()

        def hold(sources, read=operations.read_archive_account, **kwargs):
            entered.set()
            assert release.wait(5)
            return read(sources, **kwargs)

        paths = [acct_bundle / part["filename"] for part in bman["parts"]]
        uploads = [
            SimpleNamespace(local_path=str(path), cleanup=AsyncMock(side_effect=path.unlink))
            for path in paths
        ]
        store = SimpleNamespace(resolve_for_consume=AsyncMock(side_effect=uploads))
        resolver = build_store_part_resolver(store, [path.name for path in paths], admin_ctx)

        monkeypatch.setattr(operations, "read_archive_account", hold)
        restore = acct_pack.restore_ovpack_bundle
        task = asyncio.create_task(restore(str(acct_bundle), ctx=admin_ctx, resolve_part=resolver))
        try:
            assert await asyncio.to_thread(entered.wait, 5)
            task.cancel()
            await asyncio.sleep(0.01)
            assert not task.done()
        finally:
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await task
        assert not list(acct_bundle.glob("*.ovpack"))
    finally:
        await mgr.close()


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
async def test_export_include_vectors_rejects_missing_index_records(
    temp_ovpack_path: Path, request_ctx: RequestContext
):
    with pytest.raises(
        InvalidArgumentError,
        match=r"incomplete OpenViking vector index snapshot",
    ) as exc_info:
        await export_ovpack(
            FakeExportVikingFS(),
            "viking://resources/demo",
            str(temp_ovpack_path),
            ctx=request_ctx,
            vector_store=(vector_store := IncompleteVectorStore()),
            vector_config_resolver=vector_store,
            include_vectors=True,
        )

    assert exc_info.value.details["missing_record_count"] == 3
    assert exc_info.value.details["missing_records"] == [".#level=0"]
    assert exc_info.value.details["missing_records_truncated"] is True
    assert not temp_ovpack_path.read_bytes()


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

        fs.stat_raw = AsyncMock(side_effect=FileNotFoundError())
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
