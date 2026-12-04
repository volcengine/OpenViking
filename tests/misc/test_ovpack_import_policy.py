# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Security regression tests for ovpack import target-policy enforcement."""

from __future__ import annotations

import hashlib
import json
import os
import tempfile
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.service.pack_service import PackService
from openviking.storage.acl import AclManager, AclMode
from openviking.storage.index_consistency import IndexConsistencyReport, IndexExpectation
from openviking.storage.ovpack.operations import (
    backup_ovpack,
    export_ovpack,
    import_ovpack,
    restore_ovpack,
)
from openviking_cli.exceptions import InvalidArgumentError, NotFoundError, PermissionDeniedError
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
        ctx=None,
    ):
        assert uri == "viking://resources/demo"
        assert show_all_hidden is True
        assert node_limit is None
        assert level_limit is None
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
        ctx=None,
    ):
        assert uri == "viking://resources/demo"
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
        ctx=None,
    ):
        assert show_all_hidden is True
        assert node_limit is None
        assert level_limit is None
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
                {
                    "rel_path": "resources/sessions/sess_1/.meta.json",
                    "uri": "viking://user/resources/sessions/sess_1/.meta.json",
                    "isDir": False,
                    "size": 23,
                },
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
            ctx=ctx,
        )


class FakeRestoreVectorVikingFS(FakeVikingFS):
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
    def __init__(self) -> None:
        self.upserts: list[dict[str, object]] = []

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
    temp_ovpack_path: Path, request_ctx: RequestContext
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
    assert manifest["scopes"] == ["resources", "user"]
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
        "viking://user/resources/sessions/sess_1/.meta.json",
    ]
    fake_fs.rm.assert_not_awaited()
    assert all(ctx.role == Role.ROOT for ctx in fake_fs.write_contexts)
    assert [uri for uri, _ in vectorization_calls] == [
        "viking://resources",
        "viking://user/resources",
    ]
    user_vector_ctx = vectorization_calls[1][1]
    assert user_vector_ctx.user.user_id == "resources"
    assert user_vector_ctx.role == Role.ROOT
    assert "viking://user" not in fake_fs.created_dirs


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

    assert len(vectorized_files) == 1
    assert vectorized_files[0]["file_path"] == "viking://resources/README.md"
    assert vectorized_files[0]["summary_dict"] == {
        "name": "README.md",
        "summary": "portable summary",
    }
    assert vectorized_files[0]["scalar_override"]["tags"] == ["portable"]
    assert vectorized_files[0]["scalar_override"]["md5"] == "portable-md5"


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
async def test_export_fix_waits_rechecks_and_refreshes_sidecars(temp_ovpack_path, request_ctx):
    fs = FakeExportVikingFS()
    store = FakeVectorStore()
    original_filter = store.filter
    store.filter = AsyncMock(return_value=[])
    original_tree = fs.tree
    generated = False

    async def tree(*args, **kwargs):
        entries = await original_tree(*args, **kwargs)
        if generated:
            entries.append(
                {
                    "rel_path": ".abstract.md",
                    "uri": "viking://resources/demo/.abstract.md",
                    "isDir": False,
                    "size": 13,
                }
            )
        return entries

    fs.tree = tree

    async def repair(report, ctx):
        nonlocal generated
        assert ctx is request_ctx
        assert {(record.rel_path, record.level) for record in report.missing_records} == {
            ("", 0),
            ("", 1),
            ("notes.txt", 2),
        }
        assert not temp_ovpack_path.read_bytes()
        generated = True
        store.filter = original_filter

    repair_mock = AsyncMock(side_effect=repair)
    await export_ovpack(
        fs,
        "viking://resources/demo",
        str(temp_ovpack_path),
        ctx=request_ctx,
        vector_store=store,
        vector_config_resolver=store,
        include_vectors=True,
        fix=True,
        index_repair=repair_mock,
    )
    repair_mock.assert_awaited_once()
    with zipfile.ZipFile(temp_ovpack_path) as archive:
        assert "demo/files/.abstract.md" in archive.namelist()
        assert "demo/_ovpack/dense.f32" in archive.namelist()


@pytest.mark.asyncio
@pytest.mark.parametrize("backup", [False, True])
async def test_pack_fix_requires_vectors(temp_ovpack_path, request_ctx, backup):
    repair = AsyncMock()
    kwargs = {"ctx": request_ctx, "fix": True, "index_repair": repair}
    with pytest.raises(InvalidArgumentError, match="fix requires"):
        if backup:
            await backup_ovpack(FakeBackupVikingFS(), str(temp_ovpack_path), **kwargs)
        else:
            await export_ovpack(
                FakeExportVikingFS(), "viking://resources/demo", str(temp_ovpack_path), **kwargs
            )
    repair.assert_not_awaited()
    assert not temp_ovpack_path.read_bytes()


@pytest.mark.asyncio
@pytest.mark.parametrize("include_vectors", [False, True])
async def test_pack_export_does_not_repair_complete_or_files_only(
    temp_ovpack_path, request_ctx, include_vectors
):
    repair = AsyncMock()
    store = FakeVectorStore()
    await export_ovpack(
        FakeExportVikingFS(),
        "viking://resources/demo",
        str(temp_ovpack_path),
        ctx=request_ctx,
        vector_store=store,
        vector_config_resolver=store,
        include_vectors=include_vectors,
        fix=include_vectors,
        index_repair=repair,
    )
    repair.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("repair_raises", [False, True])
async def test_export_fix_does_not_package_failed_repair(
    temp_ovpack_path, request_ctx, repair_raises
):
    repair = AsyncMock(side_effect=RuntimeError("model failed") if repair_raises else None)
    store = IncompleteVectorStore()
    with pytest.raises(RuntimeError if repair_raises else InvalidArgumentError):
        await export_ovpack(
            FakeExportVikingFS(),
            "viking://resources/demo",
            str(temp_ovpack_path),
            ctx=request_ctx,
            vector_store=store,
            vector_config_resolver=store,
            include_vectors=True,
            fix=True,
            index_repair=repair,
        )
    repair.assert_awaited_once()
    assert not temp_ovpack_path.read_bytes()


@pytest.mark.asyncio
async def test_pack_repair_uses_reindex_modes_and_actor(request_ctx, monkeypatch):
    execute = AsyncMock(return_value={"failed_records": 0})
    monkeypatch.setattr("openviking.service.reindex_executor.ReindexExecutor.execute", execute)
    missing = (
        IndexExpectation("viking://resources/demo", "", 0),
        IndexExpectation("viking://resources/demo", "", 1),
        IndexExpectation("viking://resources/demo/notes.txt", "notes.txt", 2),
        IndexExpectation("viking://user/alice/memories/soul.md", "soul.md", 2),
    )
    fs = SimpleNamespace(_ensure_access=AsyncMock())
    await PackService(fs)._repair_indexes(IndexConsistencyReport(missing, missing), request_ctx)
    assert fs._ensure_access.await_count == 3
    assert execute.await_count == 3
    assert [call.kwargs["mode"] for call in execute.await_args_list] == [
        "semantic_and_vectors",
        "semantic_and_vectors",
        "vectors_only",
    ]
    for call in execute.await_args_list:
        assert call.kwargs["wait"] is True
        assert call.kwargs["recursive"] is False
        assert call.kwargs["ctx"] is request_ctx


@pytest.mark.asyncio
async def test_pack_repair_rejects_partial_reindex_failure(request_ctx, monkeypatch):
    from openviking_cli.exceptions import OpenVikingError

    execute = AsyncMock(return_value={"failed_records": 1, "warnings": ["embedding failed"]})
    monkeypatch.setattr("openviking.service.reindex_executor.ReindexExecutor.execute", execute)
    missing = (IndexExpectation("viking://resources/demo/notes.txt", "notes.txt", 2),)
    with pytest.raises(OpenVikingError, match="index repair failed"):
        await PackService(SimpleNamespace(_ensure_access=AsyncMock()))._repair_indexes(
            IndexConsistencyReport(missing, missing), request_ctx
        )


@pytest.mark.asyncio
async def test_pack_repair_requires_write_access_before_models(request_ctx, monkeypatch):
    execute = AsyncMock()
    monkeypatch.setattr("openviking.service.reindex_executor.ReindexExecutor.execute", execute)
    fs = SimpleNamespace(
        _ensure_access=AsyncMock(side_effect=PermissionDeniedError("write permission required"))
    )
    missing = (IndexExpectation("viking://resources/demo/notes.txt", "notes.txt", 2),)
    with pytest.raises(PermissionDeniedError):
        await PackService(fs)._repair_indexes(IndexConsistencyReport(missing, missing), request_ctx)
    execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_backup_fix_rechecks_with_account_maintenance_context(temp_ovpack_path, request_ctx):
    class BackupStore(FakeVectorStore):
        repaired = False

        async def filter(self, **kwargs):
            uri = kwargs["filter"].value
            if self.repaired and uri == "viking://resources/README.md":
                return [
                    {
                        "uri": uri,
                        "level": 2,
                        "context_type": "resource",
                        "abstract": "summary",
                        "vector": [0.1, 0.2, 0.3],
                    }
                ]
            return []

    fs = FakeBackupVikingFS()
    store = BackupStore()
    pack = PackService(fs, store, store)
    admin = RequestContext(user=request_ctx.user, role=Role.ADMIN)

    async def repair(report, ctx):
        assert ctx.role == Role.ROOT
        assert ctx.bypass_acl
        assert ctx.account_id == admin.account_id
        assert [record.uri for record in report.missing_records] == ["viking://resources/README.md"]
        store.repaired = True

    pack._repair_indexes = AsyncMock(side_effect=repair)
    await pack.backup_ovpack(str(temp_ovpack_path), ctx=admin, include_vectors=True, fix=True)
    pack._repair_indexes.assert_awaited_once()
    assert len(fs.tree_contexts) == 4
    with zipfile.ZipFile(temp_ovpack_path) as archive:
        assert "openviking-backup/_ovpack/dense.f32" in archive.namelist()


@pytest.mark.asyncio
@pytest.mark.parametrize("backup,fix", [(False, True), (True, True), (True, False)])
async def test_pack_http_forwards_fix(backup, fix, request_ctx, monkeypatch):
    import httpx
    from fastapi import FastAPI

    from openviking.server.auth import get_request_context
    from openviking.server.routers import pack as pack_router

    async def export(*args, **kwargs):
        output = args[0] if backup else args[1]
        Path(output).write_bytes(b"pack")
        return output

    method = AsyncMock(side_effect=export)
    pack = SimpleNamespace(export_ovpack=method, backup_ovpack=method)
    monkeypatch.setattr(pack_router, "get_service", lambda: SimpleNamespace(pack=pack))
    app = FastAPI()
    app.state.api_key_manager = object()
    ctx = RequestContext(user=request_ctx.user, role=Role.ROOT)
    app.dependency_overrides[get_request_context] = lambda: ctx
    app.include_router(pack_router.router)
    body = {"include_vectors": True, "fix": True}
    if not backup:
        body["uri"] = "viking://resources/demo"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.post(
            "/api/v1/pack/backup" if backup else "/api/v1/pack/export",
            json=body if fix else None,
        )
    assert response.status_code == 200
    assert response.content == b"pack"
    assert method.await_args.kwargs["fix"] is fix
    assert method.await_args.kwargs["ctx"] is ctx
    assert not Path(method.await_args.args[0] if backup else method.await_args.args[1]).exists()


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
    async def noop_vectorization(*args, **kwargs):
        return None

    monkeypatch.setattr(
        "openviking.storage.ovpack.operations._enqueue_direct_vectorization",
        noop_vectorization,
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
    await import_ovpack(fake_fs, str(temp_ovpack_path), "viking://resources/imported", request_ctx)

    assert fake_fs.written_files == [
        "viking://resources/imported/demo/.ovpack/foo.txt",
        "viking://resources/imported/demo/.notes.txt",
        "viking://resources/imported/demo/_._notes.txt",
    ]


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
    vector_store = FakeVectorStore()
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
    assert note_record["created_at"]
    assert note_record["updated_at"]
    assert note_record["active_count"] == 0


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
    temp_ovpack_path: Path, request_ctx: RequestContext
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
    manifest = _manifest_for_files("resources", {"README.md": "hello"})
    manifest["root"] = {
        "name": "resources",
        "uri": "viking://resources",
        "scope": "resources",
    }
    _write_ovpack_with_manifest(
        temp_ovpack_path,
        "resources",
        {"README.md": "hello"},
        manifest=manifest,
    )
    fake_fs = FakeVikingFS()

    with pytest.raises(InvalidArgumentError, match=r"must be imported to viking://"):
        await import_ovpack(fake_fs, str(temp_ovpack_path), "viking://resources", request_ctx)

    assert await import_ovpack(fake_fs, str(temp_ovpack_path), "viking://", request_ctx) == (
        "viking://resources"
    )

    _write_ovpack_with_manifest(
        temp_ovpack_path,
        "renamed",
        {"README.md": "hello"},
        manifest=manifest,
    )
    with pytest.raises(InvalidArgumentError, match=r"root name does not match zip root"):
        await import_ovpack(
            FakeVikingFS(), str(temp_ovpack_path), "viking://resources", request_ctx
        )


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
    indexed_fs, tmp_path
):
    fs, admin, reader, outsider, original = await _restricted_pack_source(indexed_fs)
    peer_uri = "viking://user/reader/memories/notes.md"
    await fs.write_file_bytes(peer_uri, b"same-account private notes", ctx=reader)
    other_admin = RequestContext(user=UserIdentifier("other", "admin"), role=Role.ADMIN)
    other_uri = "viking://resources/other-account-only.md"
    await fs.write_file_bytes(other_uri, b"other-account content", ctx=other_admin)
    pack = PackService(fs)
    archive = tmp_path / "account.ovpack"

    with pytest.raises(PermissionDeniedError):
        await pack.backup_ovpack(str(archive), ctx=reader)
    assert not archive.exists()
    await pack.backup_ovpack(str(archive), ctx=admin)

    with zipfile.ZipFile(archive) as zf:
        prefix = "openviking-backup/files/"
        assert zf.read(prefix + "resources/repo/nested/guide.md") == await fs.read_file_bytes(
            original, ctx=admin
        )
        assert zf.read(prefix + "user/reader/memories/notes.md") == b"same-account private notes"
        assert prefix + "resources/other-account-only.md" not in zf.namelist()
        assert all(zf.read(name) != b"other-account content" for name in zf.namelist())
    assert await fs.read_file_bytes(other_uri, ctx=other_admin) == b"other-account content"
    with pytest.raises(PermissionDeniedError):
        await fs.read_file_bytes(original, ctx=outsider)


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
    enqueue.assert_awaited_once()
    assert enqueue.call_args.args[1] == "viking://resources"
