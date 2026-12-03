"""Full-text grep routing, matching, and content write boundaries."""

import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.storage.collection_schemas import TextEmbeddingHandler
from openviking.storage.expr import And, PathScope, RawDSL
from openviking.storage.queuefs.embedding_msg import EmbeddingMsg
from openviking.storage.viking_fs import VikingFS
from openviking.storage.viking_fs import _grep as grep_module
from openviking.storage.viking_vector_index_backend import (
    VIKINGDB_CONTENT_MAX_SIZE,
    VikingVectorIndexBackend,
    _SingleAccountBackend,
)
from openviking_cli.exceptions import PermissionDeniedError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.grep_config import GrepConfig
from openviking_cli.utils.config.vectordb_config import VectorDBBackendConfig

pytestmark = pytest.mark.asyncio
ROOT = "viking://resources/docs"
FILE = ROOT + "/a.md"
CTX = RequestContext(user=UserIdentifier("acc", "user"), role=Role.ROOT)
FS_RESULT = {
    "matches": [{"uri": ROOT + "/missed.md", "line": 1, "content": "needle"}],
    "count": 1, "match_count": 1, "files_scanned": 2,
}


@pytest.fixture
def station_fs(monkeypatch):
    backend = SimpleNamespace(
        _mode="bytedviking", collection_name="context", index_name="default",
        _adapter=SimpleNamespace(config={"enable_fulltext_read": True}),
    )
    store = SimpleNamespace(
        backend=backend, get_account_backend=AsyncMock(return_value=backend),
        fulltext_available=AsyncMock(return_value=True),
        search_by_keywords=AsyncMock(return_value=[{"uri": FILE}]),
        get_collection_meta=AsyncMock(side_effect=AssertionError("must probe data plane")),
    )
    backend.fulltext_available = store.fulltext_available
    fs = VikingFS(agfs=SimpleNamespace())
    fs.grep_config = GrepConfig(engine="auto", switch_to_remote_threshold=0)
    monkeypatch.setattr(fs, "_get_vector_store", lambda: store)
    monkeypatch.setattr(fs, "_ensure_traversable", AsyncMock())
    monkeypatch.setattr(fs, "stat", AsyncMock(return_value={"isDir": True}))
    monkeypatch.setattr(fs, "read", AsyncMock(return_value=b"before\nneedle\nafter"))
    monkeypatch.setattr(fs, "_grep_fs", AsyncMock(return_value=dict(FS_RESULT)))
    return fs, store


@pytest.mark.parametrize("change", ["read_disabled", "replacement", "unavailable"])
async def test_capability_and_rollback(station_fs, change):
    fs, store = station_fs
    assert await fs._resolve_grep_engine("auto", ROOT, CTX, 0) == "bytedviking_then_fs"
    assert store.fulltext_available.await_count == 1
    store.fulltext_available.return_value = False
    if change == "read_disabled":
        store.backend._adapter.config["enable_fulltext_read"] = False
    elif change == "replacement":
        store.backend._adapter = SimpleNamespace(config={"enable_fulltext_read": True})
    else:
        fs._fulltext_available.clear()
    assert await fs._resolve_grep_engine("auto", ROOT, CTX, 0) == "fs"


@pytest.mark.parametrize("initial", [False, True])
async def test_capability_cache_expires(station_fs, monkeypatch, initial):
    fs, store = station_fs
    clock = [100.0]
    monkeypatch.setattr(grep_module.time, "monotonic", lambda: clock[0])
    store.fulltext_available.return_value = initial
    assert await fs._collection_has_fulltext(store, CTX) is initial
    store.fulltext_available.return_value = not initial
    clock[0] = 101.0
    assert await fs._collection_has_fulltext(store, CTX) is initial
    clock[0] = 161.0
    assert await fs._collection_has_fulltext(store, CTX) is not initial
    assert store.fulltext_available.await_count == 2


@pytest.mark.parametrize("pattern,content,line,text,before,after", [
    ("needle", "before\nneedle\nafter", 2, "needle", [(1, "before")], [(3, "after")]),
    ("needle|warning", "before\nneedle warning\nafter", 2, "needle warning", [(1, "before")], [(3, "after")]),
    ("中文", "前行\n中文\n后行", 2, "中文", [(1, "前行")], [(3, "后行")]),
    ("Hypervisor", "first\x0bHypervisor\n", 1, "first\x0bHypervisor", [], [(2, "")]),
    ("Hypervisor", "first\r\nHypervisor\r\nlast\r\n", 2, "Hypervisor\r", [(1, "first\r")], [(3, "last\r"), (4, "")]),
    ("Hypervisor", "Hypervisor\n", 1, "Hypervisor", [], [(2, "")]),
])
async def test_regex_lines_and_context(station_fs, pattern, content, line, text, before, after):
    fs, store = station_fs
    fs.read.return_value = content.encode()
    result = await fs.grep(ROOT, pattern, ctx=CTX, before_context=1, after_context=2)
    assert result["matches"] == [{
        "uri": FILE, "line": line, "content": text,
        "before_context": [{"line": n, "content": value} for n, value in before],
        "after_context": [{"line": n, "content": value} for n, value in after],
    }]
    sent = store.search_by_keywords.call_args.kwargs
    assert sent["query"] == pattern.replace("|", " ")
    assert sent["mode"] == "bm25" and sent["fields"] == ["content"]
    assert sent["output_fields"] == ["uri"]


@pytest.mark.parametrize("node_limit,count,budget,reached", [
    (1, 1, 1000, True), (2, 2, 1000, True), (3, 2, 1000, False),
    (300, 2, 1500, False), (3000, 2, 10000, False), (None, 2, 10000, False),
])
async def test_match_limit_and_candidate_budget(station_fs, node_limit, count, budget, reached):
    fs, store = station_fs
    fs.read.return_value = b"needle\nneedle"
    result = await fs.grep(ROOT, "needle", ctx=CTX, node_limit=node_limit)
    assert result["count"] == count and result["files_scanned"] == 1
    assert result["limit_reached"] is reached
    assert result["candidate_limit"] == store.search_by_keywords.call_args.kwargs["limit"] == budget


@pytest.mark.parametrize("limit,count,files", [(256, 3, 2), (1, 1, 1)])
async def test_only_final_matching_files_are_counted(station_fs, limit, count, files):
    fs, store = station_fs
    missed, denied, other = [ROOT + "/" + name for name in ("missed.md", "denied.md", "b.md")]
    store.search_by_keywords.return_value = [
        {"uri": uri} for uri in (missed, denied, FILE, FILE, other)
    ]

    async def read(uri, ctx=None):
        if uri == denied:
            raise PermissionDeniedError("denied")
        return {missed: b"haystack", FILE: b"needle\nneedle", other: b"needle"}[uri]

    fs.read.side_effect = read
    result = await fs.grep(ROOT, "needle", ctx=CTX, node_limit=limit)
    assert result["count"] == count and result["files_scanned"] == files
    assert result["candidate_limit"] == (1280 if limit == 256 else 1000)
    assert result["limit_reached"] is (limit == 1)
    assert fs.read.await_count == (4 if limit == 256 else 3)
    fs._grep_fs.assert_not_awaited()


@pytest.mark.parametrize("records,reads,capped", [
    ([], 0, False), (RuntimeError("recall unavailable"), 0, False),
    ([{"uri": FILE, "content": "stale"}], 1, False),
    ([{"uri": ROOT + f"/{i}.md"} for i in range(1280)], 0, True),
    *[([record], 0, False) for record in [
        {"uri": "https://untrusted/file"}, {"uri": "viking://resources/elsewhere/a.md"},
        {"uri": ROOT + "/../other.md"}, {"uri": ROOT + "/%2e%2e/other.md"},
        {"uri": ROOT + "/deep/too/deep/a.md"}, {"uri": ROOT + "/excluded/a.md"},
        {}, {"uri": 123},
    ]],
])
async def test_fallback_on_empty_error_incomplete_or_invalid_candidates(station_fs, records, reads, capped):
    fs, store = station_fs
    if isinstance(records, Exception):
        store.search_by_keywords.side_effect = records
    else:
        store.search_by_keywords.return_value = records
    fs.read.return_value = b"haystack"
    result = await fs.grep(ROOT, "needle", ctx=CTX, exclude_uri=ROOT + "/excluded", level_limit=2, node_limit=256)
    assert result["matches"] == FS_RESULT["matches"] and result["files_scanned"] == 1
    assert result["candidate_limit"] == 1280
    assert result.get("candidate_limit_reached", False) is capped
    assert fs.read.await_count == reads
    fs._grep_fs.assert_awaited_once()


@pytest.mark.parametrize("case", [
    "n", "C++", "error.*", "foo_bar", "foo-bar", "foo bar", "needle||warn",
    "|needle", r"\bneedle\b", "|".join(["word"] * 21),
    "force_fs", "projection", "session",
])
async def test_fs_overrides_and_unsupported_patterns(station_fs, case):
    fs, store = station_fs
    kwargs, uri, pattern = {"ctx": CTX}, ROOT, case
    if case in {"force_fs", "projection", "session"}:
        pattern = "needle"
        if case == "session":
            uri = "viking://user/user/sessions/session-1/history"
        else:
            kwargs["force_fs" if case == "force_fs" else "content_transform"] = (
                True if case == "force_fs" else lambda text, uri: text
            )
    assert await fs.grep(uri, pattern, **kwargs) == {**FS_RESULT, "files_scanned": 1}
    store.search_by_keywords.assert_not_awaited()


async def test_fallback_propagates_scope_denial_once(station_fs):
    fs, store = station_fs
    store.search_by_keywords.return_value = []
    fs._grep_fs.side_effect = PermissionDeniedError("scope denied")
    with pytest.raises(PermissionDeniedError):
        await fs.grep(ROOT, "needle", ctx=CTX)
    fs._grep_fs.assert_awaited_once()


async def test_candidate_reads_enforce_access_and_preserve_tags(station_fs, monkeypatch):
    fs, store = station_fs
    denied = ROOT + "/denied.md"
    store.search_by_keywords.return_value = [
        {"uri": uri, "search_tags": ["env=prod"]} for uri in (denied, FILE)
    ]
    checked = []

    async def ensure_access(uri, ctx):
        checked.append((uri, ctx.account_id))
        if uri == denied:
            raise PermissionDeniedError("denied")

    monkeypatch.setattr(fs, "read", VikingFS.read.__get__(fs, VikingFS))
    monkeypatch.setattr(fs, "_ensure_access", ensure_access)
    monkeypatch.setattr(fs, "_uri_to_path", lambda uri, ctx: uri)
    monkeypatch.setattr(fs._async_agfs, "read", AsyncMock(return_value=b"Needle"))
    tags = {"op": "must", "field": "search_tags", "conds": ["env=prod"]}
    result = await fs.grep(ROOT, "needle", ctx=CTX, case_insensitive=True, tag_filter=tags)
    assert result["matches"] == [{"uri": FILE, "line": 1, "content": "Needle", "tags": ["env=prod"]}]
    assert result["files_scanned"] == 1 and checked == [(denied, "acc"), (FILE, "acc")]
    sent = store.search_by_keywords.call_args.kwargs
    assert sent["filter"] == And([PathScope("uri", ROOT, depth=10), RawDSL(tags)])
    assert sent["output_fields"] == ["uri", "search_tags"]


@pytest.mark.parametrize("engine", ["vikingdb_then_fs", "opengauss_then_fs"])
async def test_legacy_engines_keep_splitlines_behavior(station_fs, engine):
    fs, _ = station_fs
    fs.read.return_value = b"first\x0bHypervisor\n"
    result = await fs._grep_vikingdb_then_fs(
        ROOT, "Hypervisor", None, False, 1, 3, CTX, before_context=1, after_context=1, engine=engine,
    )
    assert result["matches"] == [{
        "uri": FILE, "line": 2, "content": "Hypervisor",
        "before_context": [{"line": 1, "content": "first"}], "after_context": [],
    }]
    assert "limit_reached" not in result


class ContentAdapter:
    USE_CONTENT_FIELD = True

    def __init__(self, mode="bytedviking", prepared=None):
        self.mode, self.prepared = mode, prepared
        self.inputs, self.writes = [], []

    def get_collection(self):
        return SimpleNamespace(get_meta_data=lambda: {
            "Fields": [{"FieldName": name} for name in ("id", "uri", "content", "account_id")],
        })

    def prepare_content_for_write(self, value):
        self.inputs.append(value)
        text = value.decode("utf-8") if isinstance(value, bytes) else value
        if not isinstance(text, str):
            raise ValueError("content must be UTF-8 text")
        return text if self.prepared is None else self.prepared

    def upsert(self, data):
        self.writes.append(data)
        return [data["id"]]

    def update_data(self, data):
        self.writes.extend(data)
        return [item["id"] for item in data]


def content_backend(adapter):
    return _SingleAccountBackend(VectorDBBackendConfig(backend="local", dimension=2), "acc", adapter)


@pytest.mark.parametrize("operation", ["upsert", "update"])
@pytest.mark.parametrize("value,prepared", [
    ("中" * (VIKINGDB_CONTENT_MAX_SIZE + 17), "prepared"), ("中文".encode(), None),
])
async def test_content_write_uses_adapter_preparation(operation, value, prepared):
    adapter = ContentAdapter(prepared=prepared)
    data = {"id": "record", "uri": FILE, "content": value}
    result = await getattr(content_backend(adapter), operation)(data)
    if operation == "upsert":
        assert result == "record"
    else:
        assert not result.error_message
    assert adapter.inputs == [value] and len(adapter.writes) == 1
    assert adapter.writes[0]["content"] == (prepared or "中文")
    assert data["content"] == value


async def test_content_write_rejects_non_text():
    adapter = ContentAdapter()
    with pytest.raises(ValueError, match="UTF-8"):
        await content_backend(adapter).upsert({"id": "record", "content": 123})
    assert adapter.writes == []


async def test_availability_uses_account_adapter_off_event_loop():
    adapter, threads = ContentAdapter(), []

    def probe():
        threads.append(threading.get_ident())
        return True

    adapter.fulltext_available = probe
    backend = VikingVectorIndexBackend.__new__(VikingVectorIndexBackend)
    backend.get_account_backend = AsyncMock(return_value=content_backend(adapter))
    assert await backend.fulltext_available(ctx=CTX) is True
    backend.get_account_backend.assert_awaited_once_with("acc")
    assert threads[0] != threading.get_ident()


@pytest.mark.parametrize("preloaded", [False, True])
@pytest.mark.parametrize("trim", [True, False])
async def test_materialization_preserves_default_and_full_source(preloaded, trim):
    original = "x" * (VIKINGDB_CONTENT_MAX_SIZE + 17)
    data = {"abstract": "fallback", "is_leaf": False, "account_id": "acc"}
    if preloaded:
        data["_materialized_content"] = original
    result = await TextEmbeddingHandler._materialize_content(EmbeddingMsg(original, data), CTX, trim=trim)
    assert result == (original[:VIKINGDB_CONTENT_MAX_SIZE] if trim else original)
