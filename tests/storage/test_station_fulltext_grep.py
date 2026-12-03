"""Station full-text candidates must preserve the filesystem grep contract."""

import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.storage.collection_schemas import TextEmbeddingHandler
from openviking.storage.queuefs.embedding_msg import EmbeddingMsg
from openviking.storage.viking_fs import VikingFS
from openviking.storage.viking_fs import _grep as grep_module
from openviking.storage.viking_vector_index_backend import (
    VIKINGDB_CONTENT_MAX_SIZE,
    VikingVectorIndexBackend,
    _SingleAccountBackend,
)
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.grep_config import GrepConfig
from openviking_cli.utils.config.vectordb_config import VectorDBBackendConfig

ROOT = "viking://resources/docs"
FILE = ROOT + "/a.md"
CTX = RequestContext(user=UserIdentifier("acc", "user"), role=Role.ROOT)
FS_RESULT = {
    "matches": [{"uri": ROOT + "/missed.md", "line": 1, "content": "needle"}],
    "count": 1,
    "match_count": 1,
    "files_scanned": 2,
}


class StationStore:
    def __init__(self, records=None, available=True):
        self.calls = []
        self.records = [{"uri": FILE}] if records is None else records
        self.available = available
        self.probes = 0
        self.backend = SimpleNamespace(
            _mode="bytedviking",
            collection_name="context",
            index_name="default",
            _adapter=SimpleNamespace(config={"enable_fulltext_read": True}),
            fulltext_available=self.fulltext_available,
        )

    async def get_account_backend(self, account_id):
        assert account_id == "acc"
        return self.backend

    async def fulltext_available(self, ctx=None):
        self.probes += 1
        return self.available

    async def get_collection_meta(self, **kwargs):
        # Expected schema alone must never admit a station collection.
        raise AssertionError("station readiness must use the data-plane probe")

    async def search_by_keywords(self, **kwargs):
        self.calls.append(kwargs)
        if isinstance(self.records, Exception):
            raise self.records
        return self.records


@pytest.fixture
def station_fs(monkeypatch):
    fs = VikingFS(agfs=SimpleNamespace())
    store = StationStore()
    fs.grep_config = GrepConfig(engine="auto", switch_to_remote_threshold=0)
    monkeypatch.setattr(fs, "_get_vector_store", lambda: store)
    monkeypatch.setattr(fs, "_ensure_traversable", AsyncMock())
    monkeypatch.setattr(fs, "stat", AsyncMock(return_value={"isDir": True}))
    monkeypatch.setattr(fs, "read", AsyncMock(return_value=b"before\nneedle\nafter"))
    monkeypatch.setattr(fs, "_grep_fs", AsyncMock(return_value=dict(FS_RESULT)))
    return fs, store


@pytest.mark.asyncio
async def test_station_auto_route_requires_real_fulltext_probe(station_fs):
    fs, store = station_fs
    assert await fs._resolve_grep_engine("auto", ROOT, CTX, 0) == "bytedviking_then_fs"
    assert store.probes == 1
    fs._fulltext_available.clear()
    store.available = False
    assert await fs._resolve_grep_engine("auto", ROOT, CTX, 0) == "fs"


@pytest.mark.asyncio
async def test_station_read_rollback_overrides_positive_probe_cache(station_fs):
    fs, store = station_fs
    assert await fs._collection_has_fulltext(store, CTX) is True
    store.backend._adapter.config["enable_fulltext_read"] = False
    assert await fs._collection_has_fulltext(store, CTX) is False
    assert await fs._resolve_grep_engine("auto", ROOT, CTX, 0) == "fs"


@pytest.mark.asyncio
async def test_station_backend_replacement_does_not_reuse_prior_capability(station_fs):
    fs, store = station_fs
    assert await fs._collection_has_fulltext(store, CTX) is True
    store.backend._adapter = SimpleNamespace(config={"enable_fulltext_read": True})
    store.available = False
    assert await fs._collection_has_fulltext(store, CTX) is False


@pytest.mark.asyncio
@pytest.mark.parametrize("initial", [False, True])
async def test_station_probe_cache_expires_for_positive_and_negative_results(
    station_fs, monkeypatch, initial
):
    fs, store = station_fs
    clock = [100.0]
    monkeypatch.setattr(grep_module.time, "monotonic", lambda: clock[0])
    store.available = initial
    assert await fs._collection_has_fulltext(store, CTX) is initial
    store.available = not initial
    clock[0] = 101.0
    assert await fs._collection_has_fulltext(store, CTX) is initial
    clock[0] = 161.0
    assert await fs._collection_has_fulltext(store, CTX) is not initial
    assert store.probes == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("pattern", ["needle", "needle|warning", "中文"])
async def test_station_literal_candidates_keep_regex_line_context(station_fs, pattern):
    fs, store = station_fs
    fs.read.return_value = (
        b"before\nneedle warning\nafter" if pattern != "中文" else "前行\n中文\n后行".encode()
    )
    result = await fs.grep(ROOT, pattern, ctx=CTX, node_limit=1, before_context=1, after_context=1)
    assert result["matches"][0]["uri"] == FILE
    assert result["matches"][0]["line"] == 2
    assert result["matches"][0]["before_context"] == [
        {"line": 1, "content": "前行" if pattern == "中文" else "before"}
    ]
    assert result["matches"][0]["after_context"] == [
        {"line": 3, "content": "后行" if pattern == "中文" else "after"}
    ]
    assert result["candidate_limit"] == 1000
    assert store.calls[0]["limit"] == 1000
    assert store.calls[0]["fields"] == ["content"]
    assert store.calls[0]["output_fields"] == ["uri"]


@pytest.mark.asyncio
@pytest.mark.parametrize("node_limit, match_count, matched_files", [(256, 3, 2), (1, 1, 1)])
async def test_station_grep_counts_only_files_in_returned_matches(
    station_fs, node_limit, match_count, matched_files
):
    from openviking_cli.exceptions import PermissionDeniedError

    fs, store = station_fs
    missed = ROOT + "/missed.md"
    unreadable = ROOT + "/unreadable.md"
    other = ROOT + "/b.md"
    store.records = [{"uri": uri} for uri in [missed, unreadable, FILE, FILE, other]]
    contents = {missed: b"haystack", FILE: b"needle\nneedle", other: b"needle"}

    async def read(uri, ctx=None):
        if uri == unreadable:
            raise PermissionDeniedError("file denied")
        return contents[uri]

    fs.read.side_effect = read
    result = await fs.grep(ROOT, "needle", ctx=CTX, node_limit=node_limit)

    assert result["count"] == match_count
    assert result["files_scanned"] == matched_files
    assert result["candidate_limit"] == (1280 if node_limit == 256 else 1000)
    assert result["limit_reached"] is (node_limit == 1)
    fs._grep_fs.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("records", [[], RuntimeError("recall failed"), [{"uri": FILE}]])
async def test_station_grep_counts_final_matching_files_after_fs_fallback(station_fs, records):
    fs, store = station_fs
    store.records = records
    fs.read.return_value = b"haystack"

    result = await fs.grep(ROOT, "needle", ctx=CTX, node_limit=256)

    assert result["matches"] == FS_RESULT["matches"]
    assert result["files_scanned"] == 1
    assert result["candidate_limit"] == 1280
    fs._grep_fs.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("content", "expected"),
    [
        (
            b"first\x0bHypervisor\n",
            {
                "uri": FILE,
                "line": 1,
                "content": "first\x0bHypervisor",
                "before_context": [],
                "after_context": [{"line": 2, "content": ""}],
            },
        ),
        (
            b"first\r\nHypervisor\r\nlast\r\n",
            {
                "uri": FILE,
                "line": 2,
                "content": "Hypervisor\r",
                "before_context": [{"line": 1, "content": "first\r"}],
                "after_context": [{"line": 3, "content": "last\r"}, {"line": 4, "content": ""}],
            },
        ),
        (
            b"Hypervisor\n",
            {
                "uri": FILE,
                "line": 1,
                "content": "Hypervisor",
                "before_context": [],
                "after_context": [{"line": 2, "content": ""}],
            },
        ),
    ],
    ids=["vertical-tab-stays-in-line", "crlf-retains-cr", "trailing-lf-empty-context"],
)
async def test_station_line_and_context_semantics_match_fs(station_fs, content, expected):
    fs, _ = station_fs
    fs.read.return_value = content
    result = await fs.grep(ROOT, "Hypervisor", ctx=CTX, before_context=1, after_context=2)
    assert result["matches"] == [expected]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("node_limit", "expected_count", "reached"),
    [(1, 1, True), (2, 2, True), (3, 2, False), (None, 2, False)],
)
async def test_station_reports_final_match_limit_independently_of_candidate_limit(
    station_fs, node_limit, expected_count, reached
):
    fs, _ = station_fs
    fs.read.return_value = b"Hypervisor\nHypervisor"
    result = await fs.grep(ROOT, "Hypervisor", ctx=CTX, node_limit=node_limit)
    assert result["count"] == expected_count
    assert result["limit_reached"] is reached
    assert result["candidate_limit"] == (10000 if node_limit is None else 1000)


@pytest.mark.asyncio
@pytest.mark.parametrize("engine", ["vikingdb_then_fs", "opengauss_then_fs"])
async def test_existing_remote_engines_preserve_their_prior_line_behavior(station_fs, engine):
    fs, _ = station_fs
    fs.read.return_value = b"first\x0bHypervisor\n"
    result = await fs._grep_vikingdb_then_fs(
        ROOT, "Hypervisor", None, False, 1, 3, CTX, before_context=1, after_context=1, engine=engine
    )
    assert result["matches"] == [
        {
            "uri": FILE,
            "line": 2,
            "content": "Hypervisor",
            "before_context": [{"line": 1, "content": "first"}],
            "after_context": [],
        }
    ]
    assert "limit_reached" not in result


@pytest.mark.asyncio
@pytest.mark.parametrize("override", ["force_fs", "projection", "session"])
async def test_station_fs_overrides_preserve_the_existing_view(station_fs, override):
    fs, store = station_fs
    kwargs = {"ctx": CTX}
    uri = ROOT
    if override == "force_fs":
        kwargs["force_fs"] = True
    elif override == "projection":
        kwargs["content_transform"] = lambda uri, content: content
    else:
        uri = "viking://user/user/sessions/session-1/history"
    assert await fs.grep(uri, "needle", **kwargs) == {**FS_RESULT, "files_scanned": 1}
    assert store.calls == []


@pytest.mark.asyncio
async def test_station_candidate_reads_enforce_access_and_preserve_tags(station_fs, monkeypatch):
    from openviking.storage.expr import And, PathScope, RawDSL
    from openviking_cli.exceptions import PermissionDeniedError

    fs, store = station_fs
    denied = ROOT + "/denied.md"
    store.records = [
        {"uri": denied, "search_tags": ["env=prod"]},
        {"uri": FILE, "search_tags": ["env=prod"]},
    ]
    checked = []

    async def ensure_access(uri, ctx):
        checked.append((uri, ctx.account_id))
        if uri == denied:
            raise PermissionDeniedError("file denied")

    monkeypatch.setattr(fs, "read", VikingFS.read.__get__(fs, VikingFS))
    monkeypatch.setattr(fs, "_ensure_access", ensure_access)
    monkeypatch.setattr(fs, "_uri_to_path", lambda uri, ctx: uri)
    monkeypatch.setattr(fs._async_agfs, "read", AsyncMock(return_value=b"Needle"))
    tags = {"op": "must", "field": "search_tags", "conds": ["env=prod"]}
    result = await fs.grep(ROOT, "needle", ctx=CTX, case_insensitive=True, tag_filter=tags)
    assert result["matches"] == [
        {"uri": FILE, "line": 1, "content": "Needle", "tags": ["env=prod"]}
    ]
    assert checked == [(denied, "acc"), (FILE, "acc")]
    assert store.calls[0]["filter"] == And([PathScope("uri", ROOT, depth=10), RawDSL(tags)])
    assert store.calls[0]["output_fields"] == ["uri", "search_tags"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "pattern",
    [
        "n",
        "C++",
        "error.*",
        "foo_bar",
        "foo-bar",
        "foo bar",
        "needle||warn",
        "|needle",
        "\\bneedle\\b",
        "|".join(["word"] * 21),
    ],
)
async def test_station_unsupported_patterns_use_fs(station_fs, pattern):
    fs, store = station_fs
    assert await fs.grep(ROOT, pattern, ctx=CTX) == {**FS_RESULT, "files_scanned": 1}
    assert store.calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "records", [[], RuntimeError("recall unavailable"), [{"uri": FILE, "content": "stale"}]]
)
async def test_station_empty_failure_and_zero_final_matches_fall_back(station_fs, records):
    fs, store = station_fs
    store.records = records
    fs.read.return_value = b"no matching text"
    result = await fs._grep_vikingdb_then_fs(
        ROOT, "needle", None, False, 1, 3, CTX, engine="bytedviking_then_fs"
    )
    assert result["matches"] == FS_RESULT["matches"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "record",
    [
        {"uri": "https://untrusted/file"},
        {"uri": "viking://resources/elsewhere/a.md"},
        {"uri": ROOT + "/../other.md"},
        {"uri": ROOT + "/%2e%2e/other.md"},
        {"uri": ROOT + "/deep/too/deep/a.md"},
        {"uri": ROOT + "/excluded/a.md"},
        {},
        {"uri": 123},
    ],
)
async def test_station_invalid_or_out_of_scope_candidates_fall_back_before_read(station_fs, record):
    fs, store = station_fs
    store.records = [record]
    result = await fs._grep_vikingdb_then_fs(
        ROOT, "needle", ROOT + "/excluded", False, 1, 2, CTX, engine="bytedviking_then_fs"
    )
    assert result["matches"] == FS_RESULT["matches"]
    fs.read.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("node_limit", "budget"), [(1, 1000), (300, 1500), (3000, 10000), (None, 10000)]
)
async def test_station_candidate_budget_is_bounded_independently_of_match_cap(
    station_fs, node_limit, budget
):
    fs, store = station_fs
    result = await fs._grep_vikingdb_then_fs(
        ROOT, "needle", None, False, node_limit, 3, CTX, engine="bytedviking_then_fs"
    )
    assert result["matches"][0]["uri"] == FILE
    assert store.calls[0]["limit"] == budget
    assert result["candidate_limit"] == budget


@pytest.mark.asyncio
async def test_station_candidate_cap_hit_uses_complete_fs_fallback(station_fs):
    fs, store = station_fs
    store.records = [{"uri": ROOT + f"/{i}.md"} for i in range(1000)]
    result = await fs._grep_vikingdb_then_fs(
        ROOT, "needle", None, False, 1, 3, CTX, engine="bytedviking_then_fs"
    )
    assert result["matches"] == FS_RESULT["matches"]
    assert result["candidate_limit"] == 1000
    assert result["candidate_limit_reached"] is True
    fs.read.assert_not_awaited()


@pytest.mark.asyncio
async def test_station_multiple_records_for_one_file_do_not_duplicate_matches(station_fs):
    fs, store = station_fs
    store.records = [{"uri": FILE}, {"uri": FILE}]
    result = await fs._grep_vikingdb_then_fs(
        ROOT, "needle", None, False, None, 3, CTX, engine="bytedviking_then_fs"
    )
    assert result["count"] == 1
    assert result["files_scanned"] == 1


@pytest.mark.asyncio
async def test_station_fs_fallback_propagates_authorization_denial_once(station_fs):
    from openviking_cli.exceptions import PermissionDeniedError

    fs, store = station_fs
    store.records = []
    fs._grep_fs.side_effect = PermissionDeniedError("scope denied")
    with pytest.raises(PermissionDeniedError):
        await fs._grep_vikingdb_then_fs(
            ROOT, "needle", None, False, 1, 3, CTX, engine="bytedviking_then_fs"
        )
    assert fs._grep_fs.await_count == 1


class ContentAdapter:
    mode = "bytedviking"
    USE_CONTENT_FIELD = True

    def __init__(self):
        self.validated = []
        self.prepared_content = None
        self.writes = []
        self.probe_threads = []

    def get_collection(self):
        return SimpleNamespace(
            get_meta_data=lambda: {
                "Fields": [{"FieldName": field} for field in ("id", "uri", "content", "account_id")]
            }
        )

    def prepare_content_for_write(self, value):
        self.validated.append(value)
        text = value.decode("utf-8") if isinstance(value, bytes) else value
        if not isinstance(text, str):
            raise ValueError("full-text content must be UTF-8 text")
        return text if self.prepared_content is None else self.prepared_content

    def upsert(self, data):
        self.writes.append(data)
        return [data["id"]]

    def update_data(self, data):
        self.writes.extend(data)
        return [item["id"] for item in data]

    def fulltext_available(self):
        self.probe_threads.append(threading.get_ident())
        return True


def content_backend(adapter):
    return _SingleAccountBackend(
        VectorDBBackendConfig(backend="local", dimension=2), "acc", adapter
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["upsert", "update"])
async def test_station_write_uses_backend_prepared_content(operation):
    adapter = ContentAdapter()
    adapter.prepared_content = "中" * 21845
    backend = content_backend(adapter)
    original = "中" * (VIKINGDB_CONTENT_MAX_SIZE + 17)
    data = {"id": "record", "uri": FILE, "content": original}
    if operation == "upsert":
        assert await backend.upsert(data) == "record"
    else:
        result = await backend.update(data)
        assert not result.error_message
    assert adapter.validated == [original]
    assert len(adapter.writes) == 1
    assert adapter.writes[0]["content"] == adapter.prepared_content
    assert data["content"] == original


@pytest.mark.asyncio
async def test_station_write_normalizes_utf8_bytes_at_write_boundary():
    adapter = ContentAdapter()
    backend = content_backend(adapter)
    assert await backend.upsert({"id": "record", "content": "中文".encode()}) == "record"
    assert adapter.writes[0]["content"] == "中文"


@pytest.mark.asyncio
async def test_station_write_rejects_non_text_content():
    adapter = ContentAdapter()
    with pytest.raises(ValueError, match="UTF-8"):
        await content_backend(adapter).upsert({"id": "record", "content": 123})
    assert adapter.writes == []


@pytest.mark.asyncio
async def test_station_availability_uses_bound_account_adapter_off_event_loop():
    adapter = ContentAdapter()
    single = content_backend(adapter)
    backend = VikingVectorIndexBackend.__new__(VikingVectorIndexBackend)
    backend.get_account_backend = AsyncMock(return_value=single)
    assert await backend.fulltext_available(ctx=CTX) is True
    backend.get_account_backend.assert_awaited_once_with("acc")
    assert adapter.probe_threads[0] != threading.get_ident()


@pytest.mark.asyncio
@pytest.mark.parametrize("preloaded", [False, True])
async def test_station_content_materialization_can_preserve_source_for_validation(preloaded):
    original = "x" * (VIKINGDB_CONTENT_MAX_SIZE + 17)
    data = {"abstract": "fallback", "is_leaf": False, "account_id": "acc"}
    if preloaded:
        data["_materialized_content"] = original
    msg = EmbeddingMsg(original, data)
    assert await TextEmbeddingHandler._materialize_content(msg, CTX, trim=False) == original
