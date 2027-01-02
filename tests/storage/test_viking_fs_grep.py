# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import threading
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

import openviking.storage.viking_fs as viking_fs_module
from openviking.pyagfs import compile_grep_pattern
from openviking.server.identity import RequestContext, Role
from openviking.service.filesystem.service import FSService
from openviking.storage.acl import AclEntry, AclLevel, AclMode, DirectAcl, EffectiveAcl
from openviking.storage.expr import And, PathScope, RawDSL
from openviking.storage.vectordb_adapters.opengauss_adapter import OpenGaussCollectionAdapter
from openviking.storage.vectordb_adapters.vikingdb_adapter import VikingDBCollectionAdapter
from openviking.storage.viking_fs import _DEFAULT_GREP_FILE_CONCURRENCY, VikingFS
from openviking.storage.viking_fs import _grep as grep_module
from openviking.storage.viking_vector_index_backend import _SingleAccountBackend
from openviking_cli.exceptions import InvalidArgumentError, PermissionDeniedError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.grep_config import GrepConfig
from openviking_cli.utils.config.vectordb_config import VectorDBBackendConfig
from tests.utils.mock_agfs import MockLocalAGFS


class _DummyAgfs:
    async def read_async(self, path, offset=0, size=-1, stream=False, *, ctx=None):
        return await asyncio.to_thread(self.read, path, offset, size)

    async def cat_async(self, path, offset=0, size=-1, stream=False, *, ctx=None):
        return await self.read_async(path, offset=offset, size=size, stream=stream, ctx=ctx)

    async def write_async(self, path, data, max_retries=3, *, ctx=None):
        return await asyncio.to_thread(self.write, path, data)

    async def stat_async(self, path, *, ctx=None):
        return await asyncio.to_thread(self.stat, path)

    async def mkdir_async(self, path, mode="755", *, ctx=None):
        return await asyncio.to_thread(self.mkdir, path, mode)

    async def ensure_parent_dirs_async(self, path, mode="755", *, ctx=None):
        return await asyncio.to_thread(self.ensure_parent_dirs, path, mode)


@pytest.mark.asyncio
async def test_indexed_grep_zero_limit_is_unlimited_for_native_binding(monkeypatch, fs):
    uri = "viking://resources/a.txt"
    ctx = RequestContext(user=UserIdentifier("acc", "user"), role=Role.ROOT)
    path = fs._uri_to_path(uri, ctx=ctx)
    native = AsyncMock(
        side_effect=lambda *args, node_limit, **kwargs: {
            "matches": [{"file": path, "line": 1, "content": "hit"}] if node_limit is None else [],
            "files_scanned": int(node_limit is None),
        }
    )
    monkeypatch.setattr(fs._async_agfs, "grep_files", native)
    result = await fs._grep_in_files([uri], "hit", False, 0, ctx)
    assert result["count"] == result["files_scanned"] == 1
    assert result["matches"][0]["uri"] == uri


@pytest.mark.asyncio
async def test_grep_matching_files_uses_native_file_budget(monkeypatch, fs):
    native = AsyncMock(
        return_value={
            "matches": [{"file": "a.txt", "line": 2, "content": "HIT", "size": 8}],
            "files_scanned": 1,
        }
    )
    monkeypatch.setattr(fs._async_agfs, "grep", native)
    ctx = RequestContext(user=UserIdentifier("acc", "user"), role=Role.ROOT)
    result = await FSService(viking_fs=fs).grep(
        "viking://resources",
        "hit",
        ctx,
        strict=True,
        files_with_matches=True,
        node_limit=3,
        before_context=2,
        after_context=2,
    )
    assert result["files"] == ["viking://resources/a.txt"]
    assert result["count"] == 1
    assert "matches" not in result and "match_count" not in result
    assert native.await_args.kwargs["files_with_matches"] is True
    assert native.await_args.kwargs["node_limit"] == 3
    assert (
        native.await_args.kwargs["before_context"] == native.await_args.kwargs["after_context"] == 0
    )


@pytest.mark.asyncio
async def test_grep_matching_files_falls_back_with_older_binding(tmp_path, monkeypatch):
    agfs = MockLocalAGFS(root_path=tmp_path)
    for path, content in {
        "a.txt": "HIT one\nHIT two\n",
        "sub/b.txt": "hit three\n",
        "quiet.txt": "nothing\n",
    }.items():
        agfs.write(f"/local/account/resources/{path}", content)
    fs = VikingFS(agfs=agfs)
    monkeypatch.setattr(
        fs._async_agfs,
        "grep",
        AsyncMock(
            side_effect=TypeError("grep() got an unexpected keyword argument 'files_with_matches'")
        ),
    )
    ctx = RequestContext(user=UserIdentifier("account", "user"), role=Role.ROOT)
    service = FSService(viking_fs=fs)
    result = await service.grep(
        ["viking://resources", "viking://resources/sub"],
        "hit",
        ctx,
        files_with_matches=True,
        case_insensitive=True,
        node_limit=2,
        before_context=3,
        after_context=3,
    )
    assert set(result["files"]) == {"viking://resources/a.txt", "viking://resources/sub/b.txt"}
    assert result["count"] == 2
    limited = await service.grep(
        "viking://resources",
        "hit",
        ctx,
        files_with_matches=True,
        case_insensitive=True,
        node_limit=1,
    )
    assert limited["count"] == len(limited["files"]) == 1
    assert limited["limit_reached"] is True
    empty = await service.grep(
        "viking://resources", "hit", ctx, files_with_matches=True, node_limit=0
    )
    assert empty["files"] == [] and empty["files_scanned"] == 0
    assert empty["limit_reached"] is True


@pytest.mark.asyncio
async def test_grep_matching_files_preserves_indexed_engine(monkeypatch, fs):
    records = [{"uri": f"viking://resources/{name}.md"} for name in ("a", "a", "b")]
    store = _CustomFulltextStore(records)
    monkeypatch.setattr(fs, "_get_vector_store", lambda: store)
    monkeypatch.setattr(fs, "_ensure_traversable", AsyncMock())
    monkeypatch.setattr(fs, "_read_bytes", AsyncMock(return_value=b"needle one\nneedle two\n"))
    filesystem = AsyncMock(
        side_effect=AssertionError("file output must preserve indexed retrieval")
    )
    monkeypatch.setattr(fs, "_grep_fs", filesystem)
    fs.grep_config = GrepConfig(engine="fulltext")
    ctx = RequestContext(user=UserIdentifier("acc", "user"), role=Role.ROOT)
    result = await FSService(viking_fs=fs).grep(
        "viking://resources",
        "needle",
        ctx=ctx,
        node_limit=2,
        files_with_matches=True,
    )
    assert result["files"] == [record["uri"] for record in (records[0], records[2])]
    assert result["count"] == 2
    assert "index-based candidate retrieval" in result["notice"]
    assert result["limit_reached"] is True
    filesystem.assert_not_awaited()


@pytest.mark.asyncio
async def test_grep_matching_files_native_filters_denied_content(monkeypatch, fs):
    monkeypatch.setattr(
        fs._async_agfs,
        "grep",
        AsyncMock(
            return_value={
                "matches": [
                    {"file": "denied.txt", "line": 1, "content": "secret"},
                    {"file": "visible.txt", "line": 1, "content": "needle"},
                ],
                "files_scanned": 2,
            }
        ),
    )
    monkeypatch.setattr(
        fs,
        "_can_access_many",
        AsyncMock(
            return_value={
                "viking://resources/denied.txt": False,
                "viking://resources/visible.txt": True,
            }
        ),
    )
    ctx = RequestContext(user=UserIdentifier("acc", "user"), role=Role.ROOT)
    result = await FSService(viking_fs=fs).grep(
        "viking://resources",
        "needle",
        ctx=ctx,
        strict=True,
        files_with_matches=True,
    )
    assert result["files"] == ["viking://resources/visible.txt"]
    assert "secret" not in str(result) and "denied.txt" not in str(result)


class _DummyVectorStore:
    def __init__(self, results=None):
        self.calls = []
        self.results = results or []

    async def search_by_keywords(self, **kwargs):
        self.calls.append(kwargs)
        return self.results


class _FailingVectorStore:
    async def search_by_keywords(self, **kwargs):
        raise RuntimeError("remote keyword search failed")


def _account_backend(adapter, account_id="acc"):
    return _SingleAccountBackend(
        VectorDBBackendConfig(backend="local", dimension=2), account_id, adapter
    )


class _CustomFulltextStore(_DummyVectorStore):
    def __init__(self, results=None):
        super().__init__(results)
        self.adapter = SimpleNamespace(
            mode="custom",
            supports_fulltext_grep=True,
            fulltext_candidate_limit=7,
            fulltext_available=lambda: True,
        )
        self.backend = _account_backend(self.adapter)

    async def get_account_backend(self, account_id):
        return self.backend


@pytest.mark.asyncio
@pytest.mark.parametrize("engine", ["auto", "fulltext"])
async def test_grep_custom_fulltext_uses_existing_keyword_route(monkeypatch, fs, engine):
    store = _CustomFulltextStore()
    probe_threads, readiness = [], {"available": True}

    def probe():
        probe_threads.append(threading.get_ident())
        return readiness["available"]

    store.adapter.fulltext_available = probe
    store.count = AsyncMock(side_effect=AssertionError("count must be skipped"))
    monkeypatch.setattr(fs, "_get_vector_store", lambda: store)
    ctx = RequestContext(user=UserIdentifier("acc", "user"), role=Role.ROOT)
    threshold = 23 if engine == "fulltext" else 0
    assert (
        await fs._resolve_grep_engine(engine, "viking://resources", ctx, threshold)
        == "vikingdb_then_fs"
    )
    readiness["available"] = False
    assert await fs._resolve_grep_engine(engine, "viking://resources", ctx, threshold) == "fs"
    assert len(probe_threads) == 2
    assert all(thread != threading.get_ident() for thread in probe_threads)
    store.count.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("mode,capability", [("vikingdb", False), ("vikingdb", None)])
async def test_grep_requires_adapter_opt_in_even_for_named_backend(
    monkeypatch, fs, mode, capability
):
    store = _CustomFulltextStore()
    store.adapter.mode = mode
    if capability is None:
        del store.adapter.supports_fulltext_grep
    else:
        store.adapter.supports_fulltext_grep = capability
    store.adapter.fulltext_available = lambda: pytest.fail("disabled adapter must not be probed")
    store.backend = _account_backend(store.adapter)
    monkeypatch.setattr(fs, "_get_vector_store", lambda: store)
    ctx = RequestContext(user=UserIdentifier("acc", "user"), role=Role.ROOT)
    assert await fs._resolve_grep_engine("fulltext", "viking://resources", ctx, 0) == "fs"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "account_id,node_limit,candidate_count,matched,budget,saturated",
    [
        ("acc", None, 0, False, 7, False),
        ("acc", None, 1, False, 7, False),
        ("acc", None, 7, False, 7, True),
        ("acc", 1, 5, False, 5, True),
        ("other", None, 23, True, 23, True),
    ],
)
async def test_grep_custom_fulltext_does_not_rescan_empty_or_capped_results(
    monkeypatch, fs, account_id, node_limit, candidate_count, matched, budget, saturated
):
    records = [{"uri": f"viking://resources/{i}.md"} for i in range(candidate_count)]
    store = _CustomFulltextStore(records)
    other_adapter = SimpleNamespace(**vars(store.adapter))
    other_adapter.fulltext_candidate_limit = 23
    backends = {"acc": store.backend, "other": _account_backend(other_adapter, "other")}
    store.get_account_backend = AsyncMock(side_effect=lambda account: backends[account])
    monkeypatch.setattr(fs, "_get_vector_store", lambda: store)
    monkeypatch.setattr(fs, "_ensure_traversable", AsyncMock())
    fs.grep_config = GrepConfig(engine="fulltext")
    matches = [{"uri": records[0]["uri"], "line": 1, "content": "needle"}] if matched else []
    monkeypatch.setattr(
        fs,
        "_grep_in_files",
        AsyncMock(
            return_value={
                "matches": matches,
                "count": len(matches),
                "match_count": len(matches),
                "files_scanned": candidate_count,
            }
        ),
    )
    filesystem = AsyncMock(return_value={"matches": [], "count": 0, "files_scanned": 99})
    monkeypatch.setattr(fs, "_grep_fs", filesystem)
    ctx = RequestContext(user=UserIdentifier(account_id, "user"), role=Role.ROOT)
    result = await fs.grep("viking://resources", "needle", ctx=ctx, node_limit=node_limit)
    assert not filesystem.called
    assert store.calls[0]["limit"] == budget
    assert store.calls[0]["ctx"].account_id == account_id
    assert result["matches"] == matches
    assert result.get("candidate_limit_reached", False) is saturated


@pytest.mark.asyncio
async def test_indexed_grep_notice_omits_internal_search_mode(monkeypatch, fs):
    store = _CustomFulltextStore()
    monkeypatch.setattr(fs, "_get_vector_store", lambda: store)
    monkeypatch.setattr(fs, "_ensure_traversable", AsyncMock())
    fs.grep_config = GrepConfig(engine="fulltext")
    ctx = RequestContext(user=UserIdentifier("acc", "user"), role=Role.ROOT)

    result = await FSService(viking_fs=fs).grep("viking://resources", "needle", ctx=ctx)

    assert result["matches"] == []
    assert "strict=true" in result["notice"]
    assert "search_mode" not in result


@pytest.mark.asyncio
async def test_strict_grep_finds_file_without_index_candidates(tmp_path, monkeypatch):
    agfs = MockLocalAGFS(root_path=tmp_path)
    agfs.write("/local/acc/resources/a.md", "needle")
    store = _CustomFulltextStore()
    fs = VikingFS(agfs=agfs, vector_store=store, grep_config=GrepConfig(engine="fulltext"))
    monkeypatch.setattr(fs._async_agfs, "grep", AsyncMock(side_effect=NotImplementedError))
    ctx = RequestContext(user=UserIdentifier("acc", "user"), role=Role.ROOT)

    for uri in ("viking://resources", ["viking://resources", "viking://resources/a.md"]):
        result = await FSService(viking_fs=fs).grep(uri, "needle", ctx=ctx, strict=True)

        assert result["matches"] == [
            {"uri": "viking://resources/a.md", "line": 1, "content": "needle", "size": 6}
        ]
        assert "notice" not in result and "search_mode" not in result
        assert not store.calls


class _FulltextMetaFailureStore:
    def __init__(self):
        self.calls = 0
        self.backend = type(
            "Backend",
            (),
            {
                "_mode": "vikingdb",
                "collection_name": "context",
                "index_name": "default",
            },
        )()

    async def get_account_backend(self, _account_id):
        return self.backend

    async def get_collection_meta(self, **_kwargs):
        self.calls += 1
        raise RuntimeError("metadata unavailable")


class _SequencedFulltextMetaStore:
    def __init__(self, metadata):
        self.backend = type(
            "Backend",
            (),
            {
                "_mode": "vikingdb",
                "collection_name": "context",
                "index_name": "default",
            },
        )()
        self.metadata = iter(metadata)
        self.calls = 0

    async def get_account_backend(self, _account_id):
        return self.backend

    async def get_collection_meta(self, **_kwargs):
        self.calls += 1
        return next(self.metadata)


def _fulltext_meta(enabled):
    return {
        "Fields": [{"FieldName": "content", "FieldType": "text"}],
        "FullText": [{"Field": "content"}] if enabled else [],
    }


@pytest.fixture
def fs(monkeypatch):
    viking_fs = VikingFS(agfs=_DummyAgfs())
    monkeypatch.setattr(viking_fs, "stat_raw", _fake_stat)
    monkeypatch.setattr(
        viking_fs,
        "_uri_to_path",
        lambda uri, ctx=None: uri.replace("viking://", "/"),
    )
    monkeypatch.setattr(
        viking_fs,
        "_path_to_uri",
        lambda path, ctx=None: path.replace("/", "viking://", 1),
    )
    return viking_fs


async def _fake_stat(uri, ctx=None):
    return {"name": uri.rsplit("/", 1)[-1], "isDir": True}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("entry_count", "expected_offsets"),
    [
        pytest.param(999, [0], id="short-page"),
        pytest.param(1000, [0, 1000], id="full-final-page"),
        pytest.param(1001, [0, 1000], id="match-on-second-page"),
    ],
)
async def test_grep_fallback_finds_last_file_at_directory_page_boundaries(
    monkeypatch, entry_count, expected_offsets
):
    viking_fs = VikingFS(agfs=_DummyAgfs())
    root = "viking://user/test/sessions/session-1/history"
    entries = [
        {"name": f"archive_{index:04d}.jsonl", "isDir": False} for index in range(entry_count)
    ]
    target = f"{root}/{entries[-1]['name']}"
    offsets = []

    async def fake_ls(uri, node_limit, offset, ctx=None):
        assert uri == root
        offsets.append(offset)
        return entries[offset : offset + node_limit]

    async def fake_read(uri, ctx=None):
        return b"needle" if uri == target else b"haystack"

    stat = AsyncMock(return_value={"isDir": True})
    monkeypatch.setattr(viking_fs, "stat", stat)
    monkeypatch.setattr(viking_fs, "ls", fake_ls)
    monkeypatch.setattr(viking_fs, "_read_bytes", fake_read)

    result = await viking_fs._grep_encrypted(root, pattern="needle", level_limit=1)

    assert result["matches"] == [{"line": 1, "uri": target, "content": "needle", "size": 6}]
    assert result["files_scanned"] == entry_count
    assert offsets == expected_offsets
    stat.assert_awaited_once_with(root, ctx=None)


@pytest.mark.asyncio
async def test_collect_grep_files_preserves_dfs_order_across_pages(monkeypatch):
    viking_fs = VikingFS(agfs=_DummyAgfs())
    entries = {
        "viking://resources": [
            {"name": "a.md", "isDir": False},
            {"name": "dir", "isDir": True},
            {"name": "z.md", "isDir": False},
        ],
        "viking://resources/dir": [
            {"name": "nested.md", "isDir": False},
        ],
    }

    async def fake_ls(uri, node_limit, offset, ctx=None):
        return entries.get(uri, [])[offset : offset + node_limit]

    monkeypatch.setattr(grep_module, "_GREP_LS_PAGE_SIZE", 2)
    monkeypatch.setattr(viking_fs, "stat", AsyncMock(return_value={"isDir": True}))
    monkeypatch.setattr(viking_fs, "ls", fake_ls)

    assert await viking_fs._collect_grep_files(
        "viking://resources",
        excluded_prefix=None,
        level_limit=1,
    ) == [
        "viking://resources/a.md",
        "viking://resources/dir/nested.md",
        "viking://resources/z.md",
    ]


@pytest.mark.asyncio
async def test_collect_grep_files_skips_acl_denied_subtrees(monkeypatch):
    viking_fs = VikingFS(agfs=_DummyAgfs())
    listed = []

    async def fake_ls(uri, node_limit, offset, ctx=None):
        listed.append(uri)
        if uri == "viking://resources":
            return [
                {"name": "public.md", "isDir": False},
                {"name": "private", "isDir": True, "access": "denied"},
                {"name": "revoked", "isDir": True},
            ]
        if uri == "viking://resources/revoked":
            raise PermissionDeniedError("access revoked", resource=uri)
        raise AssertionError(f"grep must not enter {uri}")

    monkeypatch.setattr(viking_fs, "stat", AsyncMock(return_value={"isDir": True}))
    monkeypatch.setattr(viking_fs, "ls", fake_ls)

    assert await viking_fs._collect_grep_files(
        "viking://resources",
        excluded_prefix=None,
        level_limit=1,
    ) == ["viking://resources/public.md"]
    assert listed == ["viking://resources", "viking://resources/revoked"]


@pytest.mark.asyncio
@pytest.mark.parametrize("uri", ["viking://", "viking://resources"])
async def test_collect_grep_files_propagates_root_acl_denial(monkeypatch, uri):
    viking_fs = VikingFS(agfs=_DummyAgfs())
    monkeypatch.setattr(viking_fs, "stat", AsyncMock(return_value={"isDir": True}))
    monkeypatch.setattr(
        viking_fs,
        "ls",
        AsyncMock(side_effect=PermissionDeniedError("access denied")),
    )

    with pytest.raises(PermissionDeniedError, match="access denied"):
        await viking_fs._collect_grep_files(
            uri,
            excluded_prefix=None,
            level_limit=1,
        )


@pytest.mark.asyncio
async def test_collect_grep_files_propagates_later_page_failure(monkeypatch):
    viking_fs = VikingFS(agfs=_DummyAgfs())

    async def fake_ls(uri, node_limit, offset, ctx=None):
        if offset:
            raise RuntimeError("page 2 failed")
        return [{"name": f"file_{index:04d}.md", "isDir": False} for index in range(node_limit)]

    monkeypatch.setattr(viking_fs, "stat", AsyncMock(return_value={"isDir": True}))
    monkeypatch.setattr(viking_fs, "ls", fake_ls)

    with pytest.raises(RuntimeError, match="page 2 failed"):
        await viking_fs._collect_grep_files(
            "viking://resources",
            excluded_prefix=None,
            level_limit=1,
        )


@pytest.mark.asyncio
async def test_collect_grep_files_propagates_later_page_acl_denial(monkeypatch):
    viking_fs = VikingFS(agfs=_DummyAgfs())

    async def fake_ls(uri, node_limit, offset, ctx=None):
        if uri == "viking://resources":
            return [{"name": "child", "isDir": True}]
        if offset:
            raise PermissionDeniedError("access revoked", resource=uri)
        return [{"name": f"file_{index:04d}.md", "isDir": False} for index in range(node_limit)]

    monkeypatch.setattr(viking_fs, "stat", AsyncMock(return_value={"isDir": True}))
    monkeypatch.setattr(viking_fs, "ls", fake_ls)

    with pytest.raises(PermissionDeniedError, match="access revoked"):
        await viking_fs._collect_grep_files(
            "viking://resources",
            excluded_prefix=None,
            level_limit=1,
        )


@pytest.mark.asyncio
async def test_collect_grep_files_propagates_root_stat_failure(monkeypatch):
    viking_fs = VikingFS(agfs=_DummyAgfs())
    monkeypatch.setattr(
        viking_fs,
        "stat",
        AsyncMock(side_effect=RuntimeError("root stat failed")),
    )

    with pytest.raises(RuntimeError, match="root stat failed"):
        await viking_fs._collect_grep_files(
            "viking://resources",
            excluded_prefix=None,
            level_limit=1,
        )


@pytest.mark.asyncio
async def test_opengauss_auto_grep_only_matches_bm25_candidates(monkeypatch):
    store = _SequencedFulltextMetaStore([_fulltext_meta(True)])
    store.backend._mode = "opengauss"
    store._backend_type = "local"
    store.search_by_keywords = AsyncMock(return_value=[{"uri": "viking://resources/a.md"}])
    fs = VikingFS(
        agfs=_DummyAgfs(),
        vector_store=store,
        grep_config=GrepConfig(switch_to_remote_threshold=0),
    )
    monkeypatch.setattr(fs, "stat_raw", _fake_stat)
    monkeypatch.setattr(fs, "_read_bytes", AsyncMock(return_value=b"needle\nother"))
    monkeypatch.setattr(
        fs, "_grep_fs", AsyncMock(side_effect=AssertionError("successful recall must not scan FS"))
    )
    ctx = RequestContext(user=UserIdentifier("account", "user"), role=Role.USER)

    result = await fs.grep("viking://resources", "needle", ctx=ctx, node_limit=2)
    assert result == {
        "matches": [{"uri": "viking://resources/a.md", "line": 1, "content": "needle", "size": 12}],
        "count": 1,
        "match_count": 1,
        "files_scanned": 1,
        "search_mode": "indexed",
    }

    store.search_by_keywords.return_value = []
    fs._read_bytes.reset_mock()
    assert await fs.grep("viking://resources", "needle", ctx=ctx, node_limit=2) == {
        "matches": [],
        "count": 0,
        "match_count": 0,
        "files_scanned": 0,
        "search_mode": "indexed",
    }
    fs._read_bytes.assert_not_awaited()


@pytest.mark.asyncio
async def test_fulltext_probe_keeps_grep_fallback_on_metadata_failure():
    fs = VikingFS(agfs=_DummyAgfs())
    ctx = RequestContext(user=UserIdentifier("account", "user"), role=Role.USER)
    store = _FulltextMetaFailureStore()

    assert await fs._collection_has_fulltext(store, ctx) is False
    assert await fs._collection_has_fulltext(store, ctx) is False
    assert store.calls == 2


@pytest.mark.asyncio
async def test_fulltext_probe_propagates_metadata_failure_for_strict_callers():
    fs = VikingFS(agfs=_DummyAgfs())
    ctx = RequestContext(user=UserIdentifier("account", "user"), role=Role.USER)

    with pytest.raises(RuntimeError, match="metadata unavailable"):
        await fs._collection_has_fulltext(
            _FulltextMetaFailureStore(),
            ctx,
            supported_modes=("vikingdb",),
            raise_on_error=True,
        )


@pytest.mark.asyncio
async def test_fulltext_probe_caches_supported_collection_without_expiry(monkeypatch):
    fs = VikingFS(agfs=_DummyAgfs())
    ctx = RequestContext(user=UserIdentifier("account", "user"), role=Role.USER)
    store = _SequencedFulltextMetaStore([_fulltext_meta(True), _fulltext_meta(False)])
    monkeypatch.setattr(grep_module.time, "monotonic", lambda: 10_000_000)

    assert await fs._collection_has_fulltext(store, ctx) is True
    assert await fs._collection_has_fulltext(store, ctx) is True
    assert store.calls == 1


@pytest.mark.asyncio
async def test_fulltext_probe_rechecks_unsupported_collection_after_one_minute(monkeypatch):
    fs = VikingFS(agfs=_DummyAgfs())
    ctx = RequestContext(user=UserIdentifier("account", "user"), role=Role.USER)
    store = _SequencedFulltextMetaStore([_fulltext_meta(False), _fulltext_meta(True)])
    now = 1000.0
    monkeypatch.setattr(grep_module.time, "monotonic", lambda: now)

    assert await fs._collection_has_fulltext(store, ctx) is False
    now = 1059.0
    assert await fs._collection_has_fulltext(store, ctx) is False
    now = 1060.0
    assert await fs._collection_has_fulltext(store, ctx) is True
    assert store.calls == 2


@pytest.mark.asyncio
async def test_fulltext_probe_does_not_cache_inconclusive_metadata():
    fs = VikingFS(agfs=_DummyAgfs())
    ctx = RequestContext(user=UserIdentifier("account", "user"), role=Role.USER)
    store = _SequencedFulltextMetaStore([{}, _fulltext_meta(True)])

    assert await fs._collection_has_fulltext(store, ctx) is False
    assert await fs._collection_has_fulltext(store, ctx) is True
    assert store.calls == 2


@pytest.mark.asyncio
async def test_grep_without_config_uses_documented_remote_threshold(monkeypatch):
    fs = VikingFS(agfs=_DummyAgfs())
    vector_store = _DummyVectorStore()
    vector_store._backend_type = "vikingdb"
    monkeypatch.setattr(fs, "_get_vector_store", lambda: vector_store)

    async def fake_collection_has_fulltext(vector_store, ctx):
        return True

    monkeypatch.setattr(fs, "_collection_has_fulltext", fake_collection_has_fulltext)

    async def fake_count(uri, ctx):
        return 5000

    monkeypatch.setattr(fs, "_get_cached_count", fake_count)

    assert await fs._resolve_grep_engine("auto", "viking://resources", None) == "fs"


@pytest.mark.asyncio
async def test_session_grep_forces_fs_engine_in_auto_mode(monkeypatch):
    viking_fs = VikingFS(agfs=_DummyAgfs())
    monkeypatch.setattr(viking_fs, "stat_raw", AsyncMock(return_value={"isDir": True}))
    resolve_engine = AsyncMock(return_value="vikingdb_then_fs")
    grep_fs = AsyncMock(
        return_value={"matches": [], "count": 0, "match_count": 0, "files_scanned": 0}
    )
    grep_vikingdb = AsyncMock()
    monkeypatch.setattr(viking_fs, "_resolve_grep_engine", resolve_engine)
    monkeypatch.setattr(viking_fs, "_grep_fs", grep_fs)
    monkeypatch.setattr(viking_fs, "_grep_vikingdb_then_fs", grep_vikingdb)

    await viking_fs.grep(
        "viking://user/alice/sessions/session-1",
        pattern="needle",
    )

    resolve_engine.assert_not_awaited()
    grep_fs.assert_awaited_once()
    grep_vikingdb.assert_not_awaited()


@pytest.mark.asyncio
async def test_session_grep_uses_native_agfs(monkeypatch):
    viking_fs = VikingFS(agfs=_DummyAgfs())
    native_result = {"matches": [], "count": 0, "match_count": 0, "files_scanned": 4}
    native_grep = AsyncMock(return_value=native_result)
    fallback_grep = AsyncMock()
    monkeypatch.setattr(viking_fs, "_grep_with_agfs", native_grep)
    monkeypatch.setattr(viking_fs, "_grep_encrypted", fallback_grep)

    result = await viking_fs._grep_fs(
        uri="viking://user/alice/sessions/session-1",
        pattern="needle",
        exclude_uri="viking://user/alice/sessions/session-1/tools",
        case_insensitive=True,
        node_limit=7,
        level_limit=3,
        ctx=None,
    )

    assert result == {**native_result, "search_mode": "filesystem"}
    native_grep.assert_awaited_once_with(
        uri="viking://user/alice/sessions/session-1",
        pattern="needle",
        exclude_uri="viking://user/alice/sessions/session-1/tools",
        case_insensitive=True,
        node_limit=7,
        level_limit=4,
        ctx=None,
        before_context=0,
        after_context=0,
    )
    fallback_grep.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("node_limit", "expected_remote_limit"),
    [
        (7, 35),
        (None, 100000),
        (50000, 100000),
    ],
)
async def test_grep_vikingdb_auto_remote_limit_uses_five_times_node_limit(
    monkeypatch, node_limit, expected_remote_limit
):
    fs = VikingFS(agfs=_DummyAgfs())
    vector_store = _DummyVectorStore()
    monkeypatch.setattr(fs, "_get_vector_store", lambda: vector_store)

    result = await fs._grep_vikingdb_then_fs(
        uri="viking://resources",
        pattern="needle",
        exclude_uri=None,
        case_insensitive=False,
        node_limit=node_limit,
        level_limit=10,
        ctx=None,
    )

    assert result == {
        "matches": [],
        "count": 0,
        "match_count": 0,
        "files_scanned": 0,
        "search_mode": "indexed",
    }
    assert vector_store.calls[0]["limit"] == expected_remote_limit
    assert vector_store.calls[0]["output_fields"] == ["uri"]
    assert vector_store.calls[0]["mode"] == "bm25"
    assert vector_store.calls[0]["fields"] == ["content"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("remote_count", "filter_out_all", "candidate_limit_reached"),
    [(49, False, False), (50, False, True), (50, True, True)],
)
async def test_grep_vikingdb_preserves_candidate_limit_without_matches(
    monkeypatch, remote_count, filter_out_all, candidate_limit_reached
):
    fs = VikingFS(agfs=_DummyAgfs())
    vector_store = _DummyVectorStore(
        results=[{"uri": f"viking://resources/{index}.md"} for index in range(remote_count)]
    )
    monkeypatch.setattr(fs, "_get_vector_store", lambda: vector_store)
    monkeypatch.setattr(fs, "_read_bytes", AsyncMock(return_value=b"no regex match"))

    result = await fs._grep_vikingdb_then_fs(
        uri="viking://resources",
        pattern="needle",
        exclude_uri=None,
        case_insensitive=False,
        node_limit=10,
        level_limit=10,
        ctx=None,
        allowed_uris={"viking://resources/other.md"} if filter_out_all else None,
    )

    assert vector_store.calls[0]["limit"] == 50
    assert result["matches"] == []
    assert result["files_scanned"] == (0 if filter_out_all else remote_count)
    assert result.get("candidate_limit_reached", False) is candidate_limit_reached
    assert not result.get("limit_reached")


@pytest.mark.asyncio
async def test_grep_vikingdb_does_not_project_tags_without_filter_or_request(monkeypatch):
    fs = VikingFS(agfs=_DummyAgfs())
    vector_store = _DummyVectorStore(
        results=[{"uri": "viking://resources/a.md", "search_tags": ["env=prod"]}]
    )
    monkeypatch.setattr(fs, "_get_vector_store", lambda: vector_store)

    async def fake_grep_in_files(
        file_uris,
        pattern,
        case_insensitive,
        node_limit,
        ctx,
        before_context,
        after_context,
    ):
        return {
            "matches": [{"uri": "viking://resources/a.md", "line": 1, "content": "needle"}],
            "count": 1,
            "match_count": 1,
            "files_scanned": 1,
        }

    monkeypatch.setattr(fs, "_grep_in_files", fake_grep_in_files)

    result = await fs._grep_vikingdb_then_fs(
        uri="viking://resources",
        pattern="needle",
        exclude_uri=None,
        case_insensitive=False,
        node_limit=1,
        level_limit=3,
        ctx=None,
    )

    assert vector_store.calls[0]["output_fields"] == ["uri"]
    assert result["matches"] == [{"uri": "viking://resources/a.md", "line": 1, "content": "needle"}]


@pytest.mark.asyncio
async def test_grep_vikingdb_remote_error_falls_back_to_fs(monkeypatch):
    fs = VikingFS(agfs=_DummyAgfs())
    monkeypatch.setattr(fs, "_get_vector_store", lambda: _FailingVectorStore())

    calls = []

    async def fake_grep_fs(**kwargs):
        calls.append(kwargs)
        return {
            "matches": [{"uri": "viking://resources/a.md"}],
            "count": 1,
            "match_count": 1,
            "files_scanned": 1,
        }

    monkeypatch.setattr(fs, "_grep_fs", fake_grep_fs)

    result = await fs._grep_vikingdb_then_fs(
        uri="viking://resources",
        pattern="needle",
        exclude_uri="viking://resources/archive",
        case_insensitive=True,
        node_limit=10,
        level_limit=3,
        ctx=None,
    )

    assert result["count"] == 1
    assert calls == [
        {
            "uri": "viking://resources",
            "pattern": "needle",
            "exclude_uri": "viking://resources/archive",
            "case_insensitive": True,
            "node_limit": 10,
            "level_limit": 3,
            "ctx": None,
            "before_context": 0,
            "after_context": 0,
        }
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("force_fs", [False, True])
async def test_opengauss_tagged_grep_fallback_enumerates_all_matching_pages(monkeypatch, force_fs):
    store = _SequencedFulltextMetaStore([_fulltext_meta(True)])
    store.backend._mode = "opengauss"
    store._backend_type = "local"
    store.search_by_keywords = AsyncMock(side_effect=RuntimeError("remote keyword search failed"))
    store.filter = AsyncMock(
        side_effect=[
            [
                {"uri": f"viking://resources/other/{index}.md", "search_tags": ["env=prod"]}
                for index in range(100000)
            ],
            [{"uri": "viking://resources/tagged.md", "search_tags": ["env=prod"]}],
        ]
    )
    fs = VikingFS(
        agfs=_DummyAgfs(),
        vector_store=store,
        grep_config=GrepConfig(switch_to_remote_threshold=0),
    )
    monkeypatch.setattr(fs, "stat_raw", _fake_stat)

    async def fake_grep_fs(**kwargs):
        assert len(kwargs["allowed_uris"]) == 100001
        assert "viking://resources/tagged.md" in kwargs["allowed_uris"]
        return {
            "matches": [{"uri": "viking://resources/tagged.md", "line": 1, "content": "needle"}],
            "count": 1,
            "match_count": 1,
            "files_scanned": 1,
        }

    monkeypatch.setattr(fs, "_grep_fs", fake_grep_fs)
    ctx = RequestContext(user=UserIdentifier("account", "user"), role=Role.USER)
    result = await fs.grep(
        "viking://resources",
        "needle",
        node_limit=1,
        level_limit=3,
        ctx=ctx,
        tag_filter={"op": "must", "field": "search_tags", "conds": ["env=prod"]},
        force_fs=force_fs,
    )

    assert result["matches"] == [
        {
            "uri": "viking://resources/tagged.md",
            "line": 1,
            "content": "needle",
            "tags": ["env=prod"],
        }
    ]
    if force_fs:
        store.search_by_keywords.assert_not_awaited()
    else:
        store.search_by_keywords.assert_awaited_once()
    pages = [call.kwargs for call in store.filter.await_args_list]
    assert [page["offset"] for page in pages] == [0, 100000]
    assert all(page["order_by"] == "id" and page["order_desc"] is False for page in pages)
    assert pages[0]["filter"] == And(
        [
            PathScope("uri", "viking://resources", depth=3),
            RawDSL({"op": "must", "field": "search_tags", "conds": ["env=prod"]}),
        ]
    )


@pytest.mark.asyncio
async def test_remote_grep_requests_scoped_candidates_and_checks_actual_file_content(monkeypatch):
    root = "viking://resources"
    excluded = f"{root}/archive"
    archived = f"{excluded}/old.md"
    false_match = f"{root}/summary.md"
    match = f"{root}/archive-guide.md"
    tag_filter = {"op": "must", "field": "search_tags", "conds": ["env=prod"]}

    store = _SequencedFulltextMetaStore([_fulltext_meta(True)])
    store.search_by_keywords = AsyncMock(
        return_value=[
            {"uri": archived, "search_tags": ["env=prod"]},
            {"uri": false_match, "search_tags": ["env=prod"]},
            {"uri": match, "search_tags": ["env=prod"]},
        ]
    )
    fs = VikingFS(
        agfs=_DummyAgfs(),
        vector_store=store,
        grep_config=GrepConfig(switch_to_remote_threshold=0),
    )
    monkeypatch.setattr(fs, "stat_raw", _fake_stat)

    async def read_bytes(uri, ctx=None):
        assert uri != archived
        return {false_match: b"no match", match: b"heading\nneedle"}[uri]

    ensure_access_calls: list[str] = []

    async def record_ensure_access(uri, ctx=None, **_kwargs):
        ensure_access_calls.append(uri)

    monkeypatch.setattr(fs, "_read_bytes", read_bytes)
    monkeypatch.setattr(fs, "_ensure_access", record_ensure_access)
    ctx = RequestContext(user=UserIdentifier("account", "user"), role=Role.USER)
    result = await fs.grep(
        root,
        "needle",
        exclude_uri=excluded,
        node_limit=1,
        level_limit=3,
        ctx=ctx,
        tag_filter=tag_filter,
    )

    request = store.search_by_keywords.await_args.kwargs
    assert request["limit"] == 5
    assert request["filter"] == And(
        [
            And(
                [
                    PathScope("uri", root, depth=3),
                    RawDSL(
                        {"op": "must_not", "field": "uri", "conds": [excluded], "para": "-d=-1"}
                    ),
                ]
            ),
            RawDSL(tag_filter),
        ]
    )
    assert result["matches"] == [
        {"uri": match, "line": 2, "content": "needle", "size": 14, "tags": ["env=prod"]}
    ]
    assert result["files_scanned"] == 2
    assert ensure_access_calls == [excluded]


@pytest.mark.asyncio
@pytest.mark.parametrize("pattern", ["match", "match(?= a1)"])
async def test_grep_preserves_dfs_order_and_node_limit(monkeypatch, pattern):
    fs = VikingFS(agfs=_DummyAgfs())

    async def fake_stat(uri, ctx=None):
        return {"isDir": True}

    async def fake_ls(uri, ctx=None, **kwargs):
        entries = {
            "viking://resources": [
                {"name": "dir_a", "isDir": True},
                {"name": "dir_b", "isDir": True},
            ],
            "viking://resources/dir_a": [
                {"name": "a1.md", "isDir": False},
                {"name": "a2.md", "isDir": False},
            ],
            "viking://resources/dir_b": [
                {"name": "b1.md", "isDir": False},
            ],
        }
        return entries.get(uri, [])

    def fake_agfs_read(path, offset=0, size=-1):
        contents = {
            "/resources/dir_a/a1.md": "match a1 line1\nskip\nmatch a1 line3",
            "/resources/dir_a/a2.md": "match a2 line1",
            "/resources/dir_b/b1.md": "match b1 line1",
        }
        return contents[path].encode()

    monkeypatch.setattr(fs, "stat_raw", fake_stat)
    monkeypatch.setattr(fs, "ls", fake_ls)
    monkeypatch.setattr(
        fs,
        "_uri_to_path",
        lambda uri, ctx=None: uri.replace("viking://", "/"),
    )
    monkeypatch.setattr(fs.agfs, "read", fake_agfs_read, raising=False)

    if pattern != "match":
        with pytest.raises(InvalidArgumentError, match="Invalid grep pattern"):
            await fs.grep("viking://resources", pattern=pattern, node_limit=3)
        return

    result = await fs.grep("viking://resources", pattern=pattern, node_limit=3)

    assert result["count"] == 3
    assert result["files_scanned"] == 2
    assert result["matches"] == [
        {
            "line": 1,
            "uri": "viking://resources/dir_a/a1.md",
            "content": "match a1 line1",
            "size": 34,
        },
        {
            "line": 3,
            "uri": "viking://resources/dir_a/a1.md",
            "content": "match a1 line3",
            "size": 34,
        },
        {
            "line": 1,
            "uri": "viking://resources/dir_a/a2.md",
            "content": "match a2 line1",
            "size": 14,
        },
    ]


@pytest.mark.asyncio
async def test_grep_allowed_uris_filters_before_node_limit(monkeypatch):
    fs = VikingFS(agfs=_DummyAgfs())

    async def fake_stat(uri, ctx=None):
        return {"isDir": True}

    async def fake_ls(uri, ctx=None, **kwargs):
        raise AssertionError("allowed_uris should skip directory traversal")

    def fake_agfs_read(path, offset=0, size=-1):
        return b"match"

    monkeypatch.setattr(fs, "stat_raw", fake_stat)
    monkeypatch.setattr(fs, "ls", fake_ls)
    monkeypatch.setattr(
        fs,
        "_uri_to_path",
        lambda uri, ctx=None: uri.replace("viking://", "/"),
    )
    monkeypatch.setattr(fs.agfs, "read", fake_agfs_read, raising=False)

    result = await fs.grep(
        "viking://resources",
        pattern="match",
        node_limit=1,
        allowed_uris={"viking://resources/tagged.md"},
    )

    assert result["matches"] == [
        {"line": 1, "uri": "viking://resources/tagged.md", "content": "match", "size": 5}
    ]
    assert result["files_scanned"] == 1


@pytest.mark.asyncio
async def test_grep_applies_content_transform_before_matching(monkeypatch):
    fs = VikingFS(agfs=_DummyAgfs())

    async def fake_stat(uri, ctx=None):
        return {"isDir": True}

    async def fake_ls(uri, ctx=None, **kwargs):
        if uri == "viking://resources":
            return [{"name": "memory.md", "isDir": False}]
        return []

    read_paths = []
    content_bytes = 'before\nvisible\nafter\n<!-- MEMORY_FIELDS {"secret":"中文"} -->'.encode()

    def fake_agfs_read(path, offset=0, size=-1):
        read_paths.append(path)
        return content_bytes

    monkeypatch.setattr(fs, "stat_raw", fake_stat)
    monkeypatch.setattr(fs, "ls", fake_ls)
    monkeypatch.setattr(
        fs,
        "_uri_to_path",
        lambda uri, ctx=None: uri.replace("viking://", "/"),
    )
    monkeypatch.setattr(fs.agfs, "read", fake_agfs_read, raising=False)

    result = await fs.grep(
        "viking://resources",
        pattern="visible|secret",
        content_transform=lambda content, _uri: content.split("<!--", 1)[0].rstrip(),
        before_context=2,
        after_context=2,
    )

    assert result["matches"] == [
        {
            "line": 2,
            "uri": "viking://resources/memory.md",
            "content": "visible",
            "size": len(content_bytes),
            "before_context": [{"line": 1, "content": "before"}],
            "after_context": [{"line": 3, "content": "after"}],
        }
    ]
    assert read_paths == ["/resources/memory.md"]


@pytest.mark.asyncio
async def test_grep_in_files_generates_context_from_single_read(monkeypatch):
    fs = VikingFS(agfs=_DummyAgfs())
    content_bytes = "first\nbefore\nmatch\nafter\n中文".encode()
    read_bytes = AsyncMock(return_value=content_bytes)
    monkeypatch.setattr(fs, "_read_bytes", read_bytes)

    result = await fs._grep_in_files(
        ["viking://resources/a.md"],
        pattern="match",
        case_insensitive=False,
        node_limit=1,
        ctx=None,
        before_context=2,
        after_context=1,
    )

    assert result["matches"] == [
        {
            "line": 3,
            "uri": "viking://resources/a.md",
            "content": "match",
            "size": len(content_bytes),
            "before_context": [
                {"line": 1, "content": "first"},
                {"line": 2, "content": "before"},
            ],
            "after_context": [{"line": 4, "content": "after"}],
        }
    ]
    read_bytes.assert_awaited_once()
    assert read_bytes.await_args.args[0] == "viking://resources/a.md"


@pytest.mark.asyncio
async def test_grep_engines_split_crlf_lines_identically(monkeypatch):
    """The fs engine must split lines exactly like the vikingdb_then_fs engine.

    ``_grep_single_file`` historically used ``split("\\n")``, which keeps the
    trailing ``\\r`` of CRLF files: anchored patterns miss lines the remote
    engine matches, and reported content carries the stray carriage return.
    """
    fs = VikingFS(agfs=_DummyAgfs())

    async def fake_stat(uri, ctx=None, skip_count=False):
        return {"isDir": True}

    async def fake_ls(uri, ctx=None, **kwargs):
        if uri == "viking://resources":
            return [{"name": "note.md", "isDir": False}]
        return []

    class AnchoredPattern:
        def matching_lines(self, lines, limit):
            return [index for index, line in enumerate(lines) if line.endswith("Situation")][:limit]

    # Isolate line splitting from the native regex compiler.
    monkeypatch.setattr(
        "openviking.storage.viking_fs._grep._compile_grep_pattern",
        AsyncMock(return_value=AnchoredPattern()),
    )
    monkeypatch.setattr(fs, "stat", fake_stat)
    monkeypatch.setattr(fs, "stat_raw", fake_stat)
    monkeypatch.setattr(fs, "ls", fake_ls)
    content = b"intro\r\n## Situation\r\noutro\r\n"
    monkeypatch.setattr(fs, "read", AsyncMock(return_value=content))
    monkeypatch.setattr(fs, "_read_bytes", AsyncMock(return_value=content))

    fs_result = await fs._grep_encrypted("viking://resources", pattern="Situation$", level_limit=1)
    remote_result = await fs._grep_in_files(
        ["viking://resources/note.md"],
        "Situation$",
        case_insensitive=False,
        node_limit=None,
        ctx=None,
        before_context=0,
        after_context=0,
    )

    assert fs_result["matches"] == [
        {"line": 2, "uri": "viking://resources/note.md", "content": "## Situation"}
    ]
    assert remote_result["matches"] == fs_result["matches"]


@pytest.mark.asyncio
async def test_grep_parallel_limits_context_construction_per_file(monkeypatch):
    fs = VikingFS(agfs=_DummyAgfs())
    lines = ["hit"] * 400
    monkeypatch.setattr(fs, "read", AsyncMock(return_value="\n".join(lines)))

    build_calls = 0
    original_build_match = fs._build_grep_match

    def count_build_calls(*args, **kwargs):
        nonlocal build_calls
        build_calls += 1
        return original_build_match(*args, **kwargs)

    monkeypatch.setattr(fs, "_build_grep_match", count_build_calls)

    matches, files_scanned = await fs._grep_files_parallel(
        ["viking://resources/a.md"],
        compiled_pattern=compile_grep_pattern("hit", False),
        node_limit=1,
        before_context=400,
        after_context=400,
    )

    assert files_scanned == 1
    assert len(matches) == 1
    assert build_calls == 1
    assert matches[0]["before_context"] == []
    assert len(matches[0]["after_context"]) == 399


@pytest.mark.asyncio
async def test_grep_parallel_reads_respect_concurrency_limit(monkeypatch):
    fs = VikingFS(agfs=_DummyAgfs())

    async def fake_stat(uri, ctx=None):
        return {"isDir": True}

    async def fake_ls(uri, ctx=None, **kwargs):
        entries = {
            "viking://resources": [{"name": f"file{i}.md", "isDir": False} for i in range(12)]
        }
        return entries.get(uri, [])

    active_reads = 0
    max_active_reads = 0

    def fake_agfs_read(path, offset=0, size=-1):
        nonlocal active_reads, max_active_reads
        active_reads += 1
        max_active_reads = max(max_active_reads, active_reads)
        time.sleep(0.01)
        active_reads -= 1
        return f"match from {path}".encode()

    monkeypatch.setattr(fs, "stat_raw", fake_stat)
    monkeypatch.setattr(fs, "ls", fake_ls)
    monkeypatch.setattr(
        fs,
        "_uri_to_path",
        lambda uri, ctx=None: uri.replace("viking://", "/"),
    )
    monkeypatch.setattr(fs.agfs, "read", fake_agfs_read, raising=False)

    result = await fs.grep("viking://resources", pattern="match")

    assert result["count"] == 12
    assert result["files_scanned"] == 12
    assert max_active_reads > 1
    assert max_active_reads <= min(12, _DEFAULT_GREP_FILE_CONCURRENCY)


@pytest.mark.asyncio
async def test_grep_parallel_reads_work_with_blocking_agfs_read(monkeypatch):
    fs = VikingFS(agfs=_DummyAgfs())

    async def fake_stat(uri, ctx=None):
        return {"isDir": True}

    async def fake_ls(uri, ctx=None, **kwargs):
        if uri == "viking://resources":
            return [{"name": f"file{i}.md", "isDir": False} for i in range(8)]
        return []

    def fake_agfs_read(path, offset=0, size=-1):
        time.sleep(0.05)
        return f"match from {path}".encode()

    monkeypatch.setattr(fs, "stat_raw", fake_stat)
    monkeypatch.setattr(fs, "ls", fake_ls)
    monkeypatch.setattr(
        fs,
        "_uri_to_path",
        lambda uri, ctx=None: uri.replace("viking://", "/"),
    )
    monkeypatch.setattr(fs.agfs, "read", fake_agfs_read, raising=False)

    started = time.perf_counter()
    result = await fs.grep("viking://resources", pattern="match")
    elapsed = time.perf_counter() - started

    assert result["count"] == 8
    assert result["files_scanned"] == 8
    assert elapsed < 0.30


@pytest.mark.asyncio
async def test_grep_stops_scheduling_later_batches_after_node_limit(monkeypatch):
    fs = VikingFS(agfs=_DummyAgfs())

    async def fake_stat(uri, ctx=None):
        return {"isDir": True}

    async def fake_ls(uri, ctx=None, **kwargs):
        if uri == "viking://resources":
            return [{"name": f"file{i}.md", "isDir": False} for i in range(6)]
        return []

    read_paths = []

    def fake_agfs_read(path, offset=0, size=-1):
        read_paths.append(path)
        contents = {
            "/resources/file0.md": "match file0 line1\nmatch file0 line2",
            "/resources/file1.md": "match file1 line1",
            "/resources/file2.md": "match file2 line1",
            "/resources/file3.md": "match file3 line1",
            "/resources/file4.md": "match file4 line1",
            "/resources/file5.md": "match file5 line1",
        }
        return contents[path].encode()

    monkeypatch.setattr(fs, "stat_raw", fake_stat)
    monkeypatch.setattr(fs, "ls", fake_ls)
    monkeypatch.setattr(
        fs,
        "_uri_to_path",
        lambda uri, ctx=None: uri.replace("viking://", "/"),
    )
    monkeypatch.setattr(fs.agfs, "read", fake_agfs_read, raising=False)
    # Patch the wrapped module so pytest restores the existing constant instead
    # of deleting it through the compatibility proxy after this test.
    monkeypatch.setattr(viking_fs_module._wrapped, "_DEFAULT_GREP_FILE_CONCURRENCY", 2)

    result = await fs.grep("viking://resources", pattern="match", node_limit=2)

    assert result["count"] == 2
    assert result["files_scanned"] == 1
    assert sorted(read_paths) == ["/resources/file0.md", "/resources/file1.md"]


@pytest.mark.asyncio
async def test_grep_delegates_to_agfs_with_expected_filters(monkeypatch, fs):
    calls = []

    async def fake_grep(**kwargs):
        calls.append(kwargs)
        return {"matches": [], "files_scanned": 0}

    monkeypatch.setattr(fs._async_agfs, "grep", fake_grep)

    result = await fs.grep(
        "viking://resources",
        pattern="needle",
        exclude_uri="viking://resources/archive",
        case_insensitive=True,
        node_limit=10,
        level_limit=3,
    )

    assert result == {
        "matches": [],
        "count": 0,
        "match_count": 0,
        "files_scanned": 0,
        "limit_reached": False,
        "search_mode": "filesystem",
    }
    assert calls == [
        {
            "path": "/resources",
            "pattern": "needle",
            "recursive": True,
            "case_insensitive": True,
            "stream": False,
            "node_limit": 10,
            "exclude_path": "/resources/archive",
            "level_limit": 3,
            "before_context": 0,
            "after_context": 0,
            "max_threads": None,
        }
    ]


@pytest.mark.asyncio
async def test_grep_with_context_uses_agfs_and_maps_context(monkeypatch, fs):
    agfs_grep = AsyncMock(
        return_value={
            "matches": [
                {
                    "file": "a.md",
                    "size": 4096,
                    "line": 2,
                    "content": "needle",
                    "before_context": [{"line": 1, "content": "before"}],
                    "after_context": [{"line": 3, "content": "after"}],
                }
            ],
            "files_scanned": 1,
        }
    )
    fallback = AsyncMock()
    monkeypatch.setattr(fs._async_agfs, "grep", agfs_grep)
    monkeypatch.setattr(fs, "_grep_encrypted", fallback)

    result = await fs.grep(
        "viking://resources",
        pattern="needle",
        before_context=1,
        after_context=2,
    )

    agfs_grep.assert_awaited_once_with(
        path="/resources",
        pattern="needle",
        recursive=True,
        case_insensitive=False,
        stream=False,
        node_limit=None,
        exclude_path=None,
        level_limit=10,
        before_context=1,
        after_context=2,
        max_threads=None,
    )
    fallback.assert_not_awaited()
    assert result["matches"] == [
        {
            "line": 2,
            "uri": "viking://resources/a.md",
            "content": "needle",
            "size": 4096,
            "before_context": [{"line": 1, "content": "before"}],
            "after_context": [{"line": 3, "content": "after"}],
        }
    ]


@pytest.mark.asyncio
async def test_grep_maps_agfs_matches_to_viking_uris(monkeypatch, fs):
    async def fake_grep(**kwargs):
        return {
            "matches": [
                {"file": "dir/a.md", "size": 123, "line": 2, "content": "first match"},
                {"file": "/dir/b.md", "line_number": 5, "content": "second match"},
            ],
            "files_scanned": 7,
        }

    monkeypatch.setattr(fs._async_agfs, "grep", fake_grep)

    result = await fs.grep("viking://resources", pattern="match")

    assert result == {
        "matches": [
            {
                "line": 2,
                "uri": "viking://resources/dir/a.md",
                "content": "first match",
                "size": 123,
            },
            {
                "line": 5,
                "uri": "viking://resources/dir/b.md",
                "content": "second match",
                "size": None,
            },
        ],
        "count": 2,
        "match_count": 2,
        "files_scanned": 7,
        "limit_reached": False,
        "search_mode": "filesystem",
    }


@pytest.mark.asyncio
async def test_grep_applies_node_limit_to_backend_results(monkeypatch, fs):
    async def fake_grep(**kwargs):
        return {
            "matches": [
                {"file": "a.md", "line": 1, "content": "a"},
                {"file": "b.md", "line": 1, "content": "b"},
                {"file": "c.md", "line": 1, "content": "c"},
            ]
        }

    monkeypatch.setattr(fs._async_agfs, "grep", fake_grep)

    result = await fs.grep("viking://resources", pattern="match", node_limit=2)

    assert result["count"] == 2
    assert result["match_count"] == 2
    assert result["files_scanned"] == 2
    assert [match["uri"] for match in result["matches"]] == [
        "viking://resources/a.md",
        "viking://resources/b.md",
    ]


def _thread_sort_key(value):
    return (value is None, value if value is not None else 0)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("uris", "counts", "expected"),
    [
        pytest.param("viking://resources", [7], [7], id="single-scope"),
        pytest.param(["viking://a", "viking://b"], [3, 5], [3, 5], id="per-scope"),
        pytest.param("viking://resources", None, [None], id="count-failure"),
    ],
)
async def test_grep_passes_record_count_as_max_threads(monkeypatch, fs, uris, counts, expected):
    store = SimpleNamespace()
    if counts is None:
        store.count = AsyncMock(side_effect=RuntimeError("count failed"))
    else:
        store.count = AsyncMock(side_effect=counts)
    monkeypatch.setattr(fs, "_get_vector_store", lambda: store)
    calls = []

    async def fake_grep(**kwargs):
        calls.append(kwargs)
        return {"matches": [], "files_scanned": 0}

    monkeypatch.setattr(fs._async_agfs, "grep", fake_grep)

    result = await fs.grep(uris, pattern="needle")

    assert result["count"] == 0
    # Each scope gets its own record count as the thread bound, so a small
    # scope next to a large one is not over-allocated.
    actual = [call["max_threads"] for call in calls]
    assert sorted(actual, key=_thread_sort_key) == sorted(expected, key=_thread_sort_key)


class _RestrictedAclManager:
    """ACL manager stub: enabled, with per-URI effective ACLs from `resolve_many`."""

    def __init__(self, effective_by_uri):
        self.effective_by_uri = effective_by_uri

    async def is_enabled(self, account_id):
        return True

    async def resolve_many(self, uris, ctx):
        return {uri: self.effective_by_uri[uri] for uri in uris}


def _acl_grep_fs(monkeypatch, effective_by_uri):
    """VikingFS with a native-grep stub returning one restricted resource match."""
    viking_fs = VikingFS(agfs=_DummyAgfs())

    async def fake_grep(**kwargs):
        return {
            "matches": [
                {"file": "secret.md", "line": 1, "content": "SECRET_MARKER_4977"},
            ],
            "count": 1,
        }

    monkeypatch.setattr(viking_fs._async_agfs, "grep", fake_grep)
    viking_fs.acl_manager = _RestrictedAclManager(effective_by_uri)
    return viking_fs


def _restricted_acl() -> EffectiveAcl:
    """RESTRICTED inheritance with no grants — denies every non-bypassing principal."""
    return EffectiveAcl(AclMode.RESTRICTED, DirectAcl(), DirectAcl())


@pytest.mark.asyncio
@pytest.mark.parametrize("node_limit", [10, 29, 30, None, 0])
@pytest.mark.parametrize("deny_all", [False, True])
async def test_grep_with_agfs_denies_acl_restricted_content_without_grant(
    monkeypatch, node_limit, deny_all
):
    """Preserve the backend cap signal without exposing ACL-denied matches."""
    granted = EffectiveAcl(
        AclMode.RESTRICTED,
        DirectAcl.from_entries([AclEntry("user:mallory", AclLevel.READ)]),
        DirectAcl(),
    )
    raw_matches = [
        {"file": f"secret{i}.md", "line": 1, "content": "SECRET_MARKER_4977"} for i in range(9)
    ] + [{"file": f"visible{i}.md", "line": 1, "content": "visible needle"} for i in range(20)]
    viking_fs = _acl_grep_fs(
        monkeypatch,
        {
            f"viking://resources/{match['file']}": (
                _restricted_acl() if deny_all or i < 9 else granted
            )
            for i, match in enumerate(raw_matches)
        },
    )

    async def fake_grep(**kwargs):
        return {"matches": raw_matches[: kwargs["node_limit"] or None]}

    monkeypatch.setattr(viking_fs._async_agfs, "grep", fake_grep)
    ctx = RequestContext(user=UserIdentifier("acct1", "mallory"), role=Role.USER)
    result = await viking_fs._grep_with_agfs(
        "viking://resources", pattern="needle", node_limit=node_limit, ctx=ctx
    )

    expected_count = 0 if deny_all else (1 if node_limit == 10 else 20)
    assert result["count"] == result["match_count"] == expected_count
    assert len(result["matches"]) == expected_count
    assert "SECRET_MARKER_4977" not in str(result)
    assert "secret" not in str(result)
    assert result["limit_reached"] is bool(node_limit and node_limit <= len(raw_matches))


@pytest.mark.asyncio
async def test_grep_with_agfs_allows_acl_granted_content(monkeypatch):
    """Authorized principals keep receiving restricted-inheritance content through grep."""
    granted = EffectiveAcl(
        AclMode.RESTRICTED,
        DirectAcl.from_entries([AclEntry("user:mallory", AclLevel.READ)]),
        DirectAcl(),
    )
    viking_fs = _acl_grep_fs(
        monkeypatch,
        {"viking://resources/secret.md": granted},
    )
    ctx = RequestContext(user=UserIdentifier("acct1", "mallory"), role=Role.USER)

    result = await viking_fs._grep_with_agfs(
        "viking://resources", pattern="SECRET_MARKER_4977", ctx=ctx
    )

    assert [m["uri"] for m in result["matches"]] == ["viking://resources/secret.md"]
    assert result["count"] == 1


@pytest.mark.asyncio
async def test_grep_account_root_includes_readable_nested_resources(tmp_path, monkeypatch):
    agfs = MockLocalAGFS(root_path=tmp_path)
    files = {
        "resources/a.md": "test shared file",
        "resources/docs/nested.md": "test nested file",
        "user/current/resources/private.md": "test own private file",
        "user/other/resources/private.md": "test other private file",
    }
    for path, content in files.items():
        agfs.write(f"/local/account/{path}", content)
    fs = VikingFS(agfs=agfs)
    monkeypatch.setattr(fs._async_agfs, "grep", AsyncMock(side_effect=NotImplementedError))
    service = FSService(viking_fs=fs)
    ctx = RequestContext(user=UserIdentifier("account", "current"), role=Role.USER)

    resources = await service.grep("viking://resources", "test", ctx=ctx)
    root = await service.grep("viking://", "test", ctx=ctx)

    resources_uris = {match["uri"] for match in resources["matches"]}
    assert resources_uris == {"viking://resources/a.md", "viking://resources/docs/nested.md"}
    assert {match["uri"] for match in root["matches"]} == resources_uris | {
        "viking://user/current/resources/private.md"
    }
    assert root["files_scanned"] == 3


@pytest.mark.asyncio
@pytest.mark.parametrize("readiness", [True, False])
async def test_custom_readiness_hook_overrides_collection_metadata(fs, readiness):
    store = _SequencedFulltextMetaStore([_fulltext_meta(not readiness)])
    store.backend._mode = "custom"
    store.backend.supports_fulltext_grep = True
    store.backend.fulltext_available = lambda: readiness
    store.backend.mode = "custom"
    store.backend = _account_backend(store.backend)
    ctx = RequestContext(user=UserIdentifier("acc", "user"), role=Role.ROOT)
    assert await fs._collection_has_fulltext(store, ctx) is readiness
    assert store.calls == 0


@pytest.mark.asyncio
async def test_custom_readiness_none_uses_metadata_cache_and_rechecks_hook(fs):
    store = _SequencedFulltextMetaStore([_fulltext_meta(True)])
    store.backend._mode = "custom"
    adapter = store.backend
    adapter.mode = "custom"
    adapter.fulltext_available = lambda: None
    store.backend = _account_backend(adapter)
    ctx = RequestContext(user=UserIdentifier("acc", "user"), role=Role.ROOT)
    assert await fs._collection_has_fulltext(store, ctx) is True
    assert await fs._collection_has_fulltext(store, ctx) is True
    assert store.calls == 1
    adapter.fulltext_available = lambda: False
    assert await fs._collection_has_fulltext(store, ctx) is False
    assert store.calls == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("strict", [False, True])
async def test_custom_readiness_failure_respects_error_policy(fs, strict):
    store = _SequencedFulltextMetaStore([_fulltext_meta(True)])
    store.backend._mode = "custom"

    def probe():
        raise RuntimeError("probe unavailable")

    store.backend.mode = "custom"
    store.backend.fulltext_available = probe
    store.backend = _account_backend(store.backend)
    ctx = RequestContext(user=UserIdentifier("acc", "user"), role=Role.ROOT)
    if strict:
        with pytest.raises(RuntimeError, match="probe unavailable"):
            await fs._collection_has_fulltext(store, ctx, raise_on_error=True)
    else:
        assert await fs._collection_has_fulltext(store, ctx) is False
    assert store.calls == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "adapter_type,mode,engine",
    [
        (None, "custom", "vikingdb_then_fs"),
        (VikingDBCollectionAdapter, "volcengine", "vikingdb_then_fs"),
        (VikingDBCollectionAdapter, "vikingdb", "vikingdb_then_fs"),
        (OpenGaussCollectionAdapter, "opengauss", "opengauss_then_fs"),
    ],
)
async def test_grep_default_readiness_uses_metadata_cache(
    monkeypatch, fs, adapter_type, mode, engine
):
    adapter = (
        adapter_type.__new__(adapter_type)
        if adapter_type
        else SimpleNamespace(supports_fulltext_grep=True)
    )
    adapter.mode = mode
    store = _SequencedFulltextMetaStore([_fulltext_meta(True)])
    store.backend = _account_backend(adapter)
    store.count = AsyncMock(side_effect=AssertionError("fulltext must skip count"))
    monkeypatch.setattr(fs, "_get_vector_store", lambda: store)
    ctx = RequestContext(user=UserIdentifier("acc", "user"), role=Role.ROOT)
    assert await fs._resolve_grep_engine("fulltext", "viking://resources", ctx, 23) == engine
    assert await fs._resolve_grep_engine("fulltext", "viking://resources", ctx, 23) == engine
    assert store.calls == 1
    store.count.assert_not_awaited()
