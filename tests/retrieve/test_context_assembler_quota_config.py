# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for system-level context search quota config file."""

from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Any, Dict, List, Optional

import pytest

from openviking.core.namespace_constants import (
    SYSTEM_CONTEXT_QUOTAS_URI,
    SYSTEM_FIXED_DIRECTORIES,
    SYSTEM_STRATEGY_ROOT,
    SYSTEM_STRATEGY_SEARCH_ROOT,
)
from openviking.core.namespace_policy import (
    NamespaceProcessingMode,
    is_system_context_quotas_uri,
    is_system_strategy_asset_uri,
    namespace_policy_for_uri,
)
from openviking.retrieve.context_assembler import (
    AssembleParams,
    assemble_context,
    invalidate_retrieval_quota_config,
)
from openviking.retrieve.rerank_scoring import RerankScores
from openviking.server.identity import RequestContext, Role
from openviking.storage.acl import AclAction
from openviking.storage.viking_fs._access import _AccessMixin
from openviking_cli.exceptions import InvalidArgumentError, NotFoundError, ResourceExhaustedError
from openviking_cli.session.user_id import UserIdentifier


@dataclass
class _FakeHit:
    uri: str
    score: float
    abstract: str
    level: int = 2
    is_leaf: bool = True
    context_type: str = "resource"
    search_tags: List[str] = field(default_factory=list)


class _FakeVikingFS:
    def __init__(
        self, files: Optional[Dict[str, str]] = None, *, error: Optional[Exception] = None
    ):
        self._files = dict(files or {})
        self._error = error
        self.read_calls: List[str] = []

    async def read_file(
        self, uri: str, ctx: RequestContext, *, max_bytes: Optional[int] = None
    ) -> str:
        self.read_calls.append(uri)
        if self._error is not None:
            raise self._error
        if uri not in self._files:
            raise NotFoundError(uri, "file")
        content = self._files[uri]
        if max_bytes is not None and len(content.encode("utf-8")) > max_bytes:
            raise ResourceExhaustedError(f"file exceeds max_bytes={max_bytes}")
        return content


class _FakeSearchService:
    def __init__(
        self,
        hits_by_target: Dict[str, List[_FakeHit]],
        *,
        missing_targets: Optional[set[str]] = None,
        reranker: Any = None,
    ):
        self._hits_by_target = {k.rstrip("/"): v for k, v in hits_by_target.items()}
        self._missing_targets = {t.rstrip("/") for t in (missing_targets or set())}
        self._reranker = reranker
        self.calls: List[Dict[str, Any]] = []

    def is_intent_enabled(self) -> bool:
        return False

    def context_reranker(self) -> Any:
        return self._reranker

    async def find(self, **kwargs: Any) -> Any:
        target = (kwargs.get("target_uri", "") or "").rstrip("/")
        self.calls.append(kwargs)
        if target in self._missing_targets:
            raise NotFoundError(target, "directory")
        threshold = kwargs.get("score_threshold")
        limit = kwargs.get("limit")
        hits = [
            h
            for h in self._hits_by_target.get(target, [])
            if threshold is None or h.score >= threshold
        ]
        if isinstance(limit, int):
            hits = hits[:limit]
        memories = [
            h
            for h in hits
            if h.context_type == "memory"
            or (
                h.context_type == "resource"
                and h.uri.startswith("viking://user/")
                and "/memories/" in h.uri
            )
        ]
        resources = [h for h in hits if h not in memories]
        return SimpleNamespace(memories=memories, resources=resources, skills=[])


class _FakeFSService:
    async def read_visible_many(self, uris: List[str], **_kwargs: Any) -> Dict[str, str]:
        return {}


class _FakeReranker:
    def __init__(self, scores_by_abstract: Dict[str, float], threshold: float = 0.5):
        self._scores = scores_by_abstract
        self.threshold = threshold
        self.calls: List[List[str]] = []

    async def score(self, query: str, documents: List[str], fallback: List[float]) -> RerankScores:
        self.calls.append(list(documents))
        scores = [self._scores.get(doc, fb) for doc, fb in zip(documents, fallback, strict=True)]
        return RerankScores(scores=scores, reranked=[True] * len(scores))


def _ctx(user_id: str = "alice") -> RequestContext:
    return RequestContext(user=UserIdentifier.the_default_user(user_id), role=Role.USER)


@pytest.mark.asyncio
async def test_missing_system_file_negative_cached_and_reloaded_on_invalidation() -> None:
    vfs = _FakeVikingFS()
    search = _FakeSearchService({"": [_FakeHit("viking://resources/a.md", 0.8, "doc a")]})
    service = SimpleNamespace(viking_fs=vfs, search=search, fs=_FakeFSService())
    ctx = _ctx()

    first = await assemble_context(service=service, ctx=ctx, params=AssembleParams(query="hello"))
    second = await assemble_context(service=service, ctx=ctx, params=AssembleParams(query="hello"))

    assert [e.uri for e in first.entries] == ["viking://resources/a.md"]
    assert [e.uri for e in second.entries] == ["viking://resources/a.md"]
    # Second call hits the 404 negative cache instead of re-reading storage.
    assert vfs.read_calls == [SYSTEM_CONTEXT_QUOTAS_URI]

    # Explicit invalidation triggers a fresh read on the next call.
    invalidate_retrieval_quota_config(vfs, ctx.account_id)
    await assemble_context(service=service, ctx=ctx, params=AssembleParams(query="hello"))
    assert vfs.read_calls == [SYSTEM_CONTEXT_QUOTAS_URI, SYSTEM_CONTEXT_QUOTAS_URI]


@pytest.mark.asyncio
async def test_quota_config_cache_isolates_accounts_and_skips_transient_errors() -> None:
    class _AccountAwareFakeVikingFS:
        def __init__(self) -> None:
            self.files_by_account: Dict[str, str] = {}
            self.fail_next = False
            self.read_calls: List[str] = []

        async def read_file(self, uri: str, ctx: RequestContext, **_kwargs: Any) -> str:
            self.read_calls.append(ctx.account_id)
            if self.fail_next:
                self.fail_next = False
                raise RuntimeError("transient storage timeout")
            if ctx.account_id not in self.files_by_account:
                raise NotFoundError(uri, "file")
            return self.files_by_account[ctx.account_id]

    vfs = _AccountAwareFakeVikingFS()
    vfs.files_by_account["acct_a"] = json.dumps(
        {"default": {"team_a": {"uri": ["viking://resources/a"], "limit": 1}}}
    )
    vfs.files_by_account["acct_b"] = json.dumps(
        {"default": {"team_b": {"uri": ["viking://resources/b"], "limit": 1}}}
    )
    search = _FakeSearchService(
        {
            "viking://resources/a": [_FakeHit("viking://resources/a/1.md", 0.9, "a1")],
            "viking://resources/b": [_FakeHit("viking://resources/b/1.md", 0.9, "b1")],
            "": [_FakeHit("viking://resources/flat.md", 0.8, "flat")],
        }
    )
    service = SimpleNamespace(viking_fs=vfs, search=search, fs=_FakeFSService())
    ctx_a = RequestContext(user=UserIdentifier("acct_a", "alice"), role=Role.USER)
    ctx_b = RequestContext(user=UserIdentifier("acct_b", "bob"), role=Role.USER)

    res_a = await assemble_context(service=service, ctx=ctx_a, params=AssembleParams(query="q"))
    res_b = await assemble_context(service=service, ctx=ctx_b, params=AssembleParams(query="q"))
    assert [e.uri for e in res_a.entries] == ["viking://resources/a/1.md"]
    assert [e.uri for e in res_b.entries] == ["viking://resources/b/1.md"]
    assert vfs.read_calls == ["acct_a", "acct_b"]

    # Transient I/O error fails open without polluting the cache.
    invalidate_retrieval_quota_config(vfs, "acct_a")
    vfs.fail_next = True
    res_degraded = await assemble_context(
        service=service, ctx=ctx_a, params=AssembleParams(query="q")
    )
    assert [e.uri for e in res_degraded.entries] == ["viking://resources/flat.md"]
    res_recovered = await assemble_context(
        service=service, ctx=ctx_a, params=AssembleParams(query="q")
    )
    assert [e.uri for e in res_recovered.entries] == ["viking://resources/a/1.md"]


@pytest.mark.asyncio
async def test_default_fallback_and_coding_override_semantics() -> None:
    cfg = {
        "default": {
            "events": {"uri": ["viking://~/memories/events"], "limit": 1},
            "team_experiences": {
                "uri": ["viking://resources/team-experiences/"],
                "limit": 2,
                "min_score": 0.2,
            },
        },
        "coding": {
            "resources": {"uri": ["viking://resources"], "limit": 1},
        },
    }
    ctx = _ctx("alice")
    vfs = _FakeVikingFS({SYSTEM_CONTEXT_QUOTAS_URI: json.dumps(cfg)})
    search = _FakeSearchService(
        {
            "viking://user/alice/memories/events": [
                _FakeHit("viking://user/alice/memories/events/e1.md", 0.8, "event 1"),
            ],
            "viking://resources/team-experiences": [
                _FakeHit("viking://resources/team-experiences/std.md", 0.35, "team std"),
            ],
            "viking://resources": [
                _FakeHit("viking://resources/r1.md", 0.9, "resource 1"),
            ],
        }
    )
    service = SimpleNamespace(viking_fs=vfs, search=search, fs=_FakeFSService())

    # No purpose and no request score_threshold -> uses default profile and bucket min_score
    res_none = await assemble_context(service=service, ctx=ctx, params=AssembleParams(query="q"))
    assert [e.uri for e in res_none.entries] == [
        "viking://user/alice/memories/events/e1.md",
        "viking://resources/team-experiences/std.md",
    ]

    # purpose="chat" not in config -> falls back to config["default"]
    res_chat = await assemble_context(
        service=service,
        ctx=ctx,
        params=AssembleParams(query="q", purpose="chat"),
    )
    assert [e.uri for e in res_chat.entries] == [
        "viking://user/alice/memories/events/e1.md",
        "viking://resources/team-experiences/std.md",
    ]

    # Request score_threshold takes precedence over bucket min_score
    res_strict = await assemble_context(
        service=service,
        ctx=ctx,
        params=AssembleParams(query="q", score_threshold=0.5),
    )
    assert [e.uri for e in res_strict.entries] == [
        "viking://user/alice/memories/events/e1.md",
    ]

    # purpose="coding" exists in config -> full override (only resources, no team_experiences)
    res_coding = await assemble_context(
        service=service,
        ctx=ctx,
        params=AssembleParams(query="q", purpose="coding", score_threshold=0.5),
    )
    assert [e.uri for e in res_coding.entries] == ["viking://resources/r1.md"]


@pytest.mark.asyncio
async def test_no_default_in_config_falls_back_to_builtin_when_purpose_unmatched() -> None:
    cfg = {
        "coding": {
            "resources": {"uri": ["viking://resources"], "limit": 1},
        }
    }
    ctx = _ctx("alice")
    vfs = _FakeVikingFS({SYSTEM_CONTEXT_QUOTAS_URI: json.dumps(cfg)})
    search = _FakeSearchService({"": [_FakeHit("viking://resources/flat.md", 0.8, "flat doc")]})
    service = SimpleNamespace(viking_fs=vfs, search=search, fs=_FakeFSService())

    # No purpose and no "default" in config -> falls back to built-in flat mode
    res = await assemble_context(service=service, ctx=ctx, params=AssembleParams(query="q"))
    assert [e.uri for e in res.entries] == ["viking://resources/flat.md"]


@pytest.mark.asyncio
async def test_missing_uri_directory_ignored_and_single_rerank_shared() -> None:
    cfg = {
        "default": {
            "resources": {"uri": ["viking://resources"], "limit": 2},
            "team_experiences": {
                "uri": ["viking://resources/team-experiences/"],
                "limit": 2,
                "min_score": 0.2,
            },
            "missing_dir": {
                "uri": ["viking://resources/nonexistent/"],
                "limit": 2,
                "min_score": 0.2,
            },
        }
    }
    reranker = _FakeReranker(
        {
            "main doc": 0.85,
            "team std": 0.35,
            "too low": 0.15,
        },
        threshold=0.5,
    )
    vfs = _FakeVikingFS({SYSTEM_CONTEXT_QUOTAS_URI: json.dumps(cfg)})
    search = _FakeSearchService(
        {
            "viking://resources": [_FakeHit("viking://resources/main.md", 0.6, "main doc")],
            "viking://resources/team-experiences": [
                _FakeHit("viking://resources/team-experiences/std.md", 0.6, "team std"),
                _FakeHit("viking://resources/team-experiences/low.md", 0.6, "too low"),
            ],
        },
        missing_targets={"viking://resources/nonexistent"},
        reranker=reranker,
    )
    service = SimpleNamespace(viking_fs=vfs, search=search, fs=_FakeFSService())

    # Without request score_threshold: resources uses reranker.threshold (0.5),
    # team_experiences uses config min_score (0.2).
    result = await assemble_context(
        service=service, ctx=_ctx(), params=AssembleParams(query="deploy")
    )
    assert len(reranker.calls) == 1
    assert [e.uri for e in result.entries] == [
        "viking://resources/main.md",
        "viking://resources/team-experiences/std.md",
    ]
    assert "retrieval_errors" not in result.stats

    # Explicit request score_threshold overrides config min_score (0.5 filters out 0.35).
    result_strict = await assemble_context(
        service=service, ctx=_ctx(), params=AssembleParams(query="deploy", score_threshold=0.5)
    )
    assert [e.uri for e in result_strict.entries] == ["viking://resources/main.md"]


@pytest.mark.asyncio
async def test_non_array_uri_is_rejected_and_fails_open() -> None:
    bad_cfg = {
        "default": {
            "team_experiences": {
                "uri": "viking://resources/team-experiences/",
                "limit": 3,
            }
        }
    }
    vfs = _FakeVikingFS({SYSTEM_CONTEXT_QUOTAS_URI: json.dumps(bad_cfg)})
    search = _FakeSearchService({"": [_FakeHit("viking://resources/a.md", 0.8, "doc a")]})
    service = SimpleNamespace(viking_fs=vfs, search=search, fs=_FakeFSService())

    result = await assemble_context(
        service=service, ctx=_ctx(), params=AssembleParams(query="hello")
    )
    assert [e.uri for e in result.entries] == ["viking://resources/a.md"]


@pytest.mark.asyncio
async def test_custom_bucket_overfetches_and_caps_for_rerank() -> None:
    cfg = {
        "default": {
            "team_docs": {
                "uri": ["viking://resources/team-a", "viking://resources/team-b"],
                "limit": 1,
                "min_score": 0.2,
            }
        }
    }
    # limit=1 with RERANK_CANDIDATE_MULTIPLIER=2 -> each target fetches 2 hits,
    # total 4 hits merged & sorted by vector score, then capped to 2 before rerank.
    reranker = _FakeReranker(
        {
            "vec-1": 0.4,
            "vec-2": 0.95,
            "vec-3": 0.99,
            "vec-4": 0.99,
        },
        threshold=0.5,
    )
    vfs = _FakeVikingFS({SYSTEM_CONTEXT_QUOTAS_URI: json.dumps(cfg)})
    search = _FakeSearchService(
        {
            "viking://resources/team-a": [
                _FakeHit("viking://resources/team-a/1.md", 0.9, "vec-1"),
                _FakeHit("viking://resources/team-a/2.md", 0.8, "vec-2"),
                _FakeHit("viking://resources/team-a/3.md", 0.5, "vec-5"),
            ],
            "viking://resources/team-b": [
                _FakeHit("viking://resources/team-b/1.md", 0.7, "vec-3"),
                _FakeHit("viking://resources/team-b/2.md", 0.6, "vec-4"),
            ],
        },
        reranker=reranker,
    )
    service = SimpleNamespace(viking_fs=vfs, search=search, fs=_FakeFSService())

    result = await assemble_context(
        service=service, ctx=_ctx(), params=AssembleParams(query="deploy", score_threshold=0.5)
    )
    # Overfetched limit=2 per target (not 1), and capped merged pool from 4 to 2 before rerank.
    assert [c["limit"] for c in search.calls] == [2, 2]
    assert len(reranker.calls) == 1
    assert set(reranker.calls[0]) == {"vec-1", "vec-2"}
    assert result.stats["rerank"]["capped"] == 2
    # Reranker promoted vec-2 (rank #2 by vector) above vec-1.
    assert [e.uri for e in result.entries] == ["viking://resources/team-a/2.md"]


@pytest.mark.asyncio
async def test_custom_bucket_preserves_resource_category_for_memories_like_path() -> None:
    cfg = {
        "default": {
            "team_docs": {
                "uri": ["viking://resources/team"],
                "limit": 2,
            }
        }
    }
    vfs = _FakeVikingFS({SYSTEM_CONTEXT_QUOTAS_URI: json.dumps(cfg)})
    search = _FakeSearchService(
        {
            "viking://resources/team": [
                _FakeHit(
                    "viking://resources/team/backup/memories/events/log.md",
                    0.9,
                    "resource log",
                    context_type="resource",
                ),
            ]
        }
    )
    service = SimpleNamespace(viking_fs=vfs, search=search, fs=_FakeFSService())

    result = await assemble_context(service=service, ctx=_ctx(), params=AssembleParams(query="log"))
    assert len(result.entries) == 1
    assert result.entries[0].category == "resources"


def test_context_quotas_namespace_policy_and_system_permissions() -> None:
    assert SYSTEM_STRATEGY_ROOT in SYSTEM_FIXED_DIRECTORIES
    assert SYSTEM_STRATEGY_SEARCH_ROOT in SYSTEM_FIXED_DIRECTORIES
    assert SYSTEM_CONTEXT_QUOTAS_URI == "viking://system/strategy/search/context_quotas.json"
    assert is_system_context_quotas_uri(SYSTEM_CONTEXT_QUOTAS_URI)
    assert not is_system_strategy_asset_uri(SYSTEM_STRATEGY_ROOT)
    assert not is_system_strategy_asset_uri(SYSTEM_STRATEGY_SEARCH_ROOT)
    assert is_system_strategy_asset_uri(SYSTEM_CONTEXT_QUOTAS_URI)
    assert (
        namespace_policy_for_uri(SYSTEM_CONTEXT_QUOTAS_URI).processing_mode
        is NamespaceProcessingMode.FILE_ONLY
    )

    admin_ctx = RequestContext(user=UserIdentifier.the_default_user("admin"), role=Role.ADMIN)
    user_ctx = _ctx("alice")
    for fixed_dir in (SYSTEM_STRATEGY_ROOT, SYSTEM_STRATEGY_SEARCH_ROOT):
        assert _AccessMixin._system_permission_allows(fixed_dir, admin_ctx, AclAction.READ)
        assert not _AccessMixin._system_permission_allows(fixed_dir, admin_ctx, AclAction.WRITE)
        assert not _AccessMixin._system_permission_allows(fixed_dir, admin_ctx, AclAction.MANAGE)
        assert _AccessMixin._system_permission_allows(fixed_dir, user_ctx, AclAction.READ)
        assert not _AccessMixin._system_permission_allows(fixed_dir, user_ctx, AclAction.WRITE)
        assert not _AccessMixin._system_permission_allows(fixed_dir, user_ctx, AclAction.MANAGE)

    assert _AccessMixin._system_permission_allows(
        SYSTEM_CONTEXT_QUOTAS_URI, admin_ctx, AclAction.WRITE
    )
    assert _AccessMixin._system_permission_allows(
        SYSTEM_CONTEXT_QUOTAS_URI, admin_ctx, AclAction.MANAGE
    )
    assert _AccessMixin._system_permission_allows(
        SYSTEM_CONTEXT_QUOTAS_URI, user_ctx, AclAction.READ
    )
    assert not _AccessMixin._system_permission_allows(
        SYSTEM_CONTEXT_QUOTAS_URI, user_ctx, AclAction.WRITE
    )
    assert not _AccessMixin._system_permission_allows(
        SYSTEM_CONTEXT_QUOTAS_URI, user_ctx, AclAction.MANAGE
    )


@pytest.mark.asyncio
async def test_configured_bucket_root_directory_is_skipped_when_empty() -> None:
    cfg = {
        "default": {
            "team_experiences": {
                "uri": ["viking://resources/team-experiences/"],
                "limit": 3,
                "min_score": 0.2,
            },
            "single_file_bucket": {
                "uri": ["viking://resources/pinned.md"],
                "limit": 1,
                "min_score": 0.2,
            },
        }
    }
    vfs = _FakeVikingFS({SYSTEM_CONTEXT_QUOTAS_URI: json.dumps(cfg)})
    search = _FakeSearchService(
        {
            "viking://resources/team-experiences": [
                _FakeHit(
                    "viking://resources/team-experiences",
                    0.25,
                    "Team experiences directory overview",
                    level=0,
                    is_leaf=False,
                ),
                _FakeHit(
                    "viking://resources/team-experiences/.abstract.md",
                    0.24,
                    "Team experiences directory abstract",
                    level=0,
                    is_leaf=False,
                ),
            ],
            "viking://resources/pinned.md": [
                _FakeHit(
                    "viking://resources/pinned.md",
                    0.8,
                    "Pinned doc content",
                    level=2,
                    is_leaf=True,
                ),
            ],
        }
    )
    service = SimpleNamespace(viking_fs=vfs, search=search, fs=_FakeFSService())

    result = await assemble_context(service=service, ctx=_ctx(), params=AssembleParams(query="xyz"))
    # Empty directory root hits are skipped, while a file-targeted bucket hit is kept.
    assert [e.uri for e in result.entries] == ["viking://resources/pinned.md"]


@pytest.mark.asyncio
async def test_request_quotas_override_config_buckets_including_custom_buckets() -> None:
    cfg = {
        "default": {
            "events": {"uri": ["viking://~/memories/events"], "limit": 1},
            "team_experiences": {
                "uri": ["viking://resources/team-experiences/"],
                "limit": 2,
                "min_score": 0.2,
            },
        }
    }
    ctx = _ctx("alice")
    vfs = _FakeVikingFS({SYSTEM_CONTEXT_QUOTAS_URI: json.dumps(cfg)})
    search = _FakeSearchService(
        {
            "viking://user/alice/memories/events": [
                _FakeHit("viking://user/alice/memories/events/e1.md", 0.9, "e1"),
                _FakeHit("viking://user/alice/memories/events/e2.md", 0.8, "e2"),
            ],
            "viking://resources/team-experiences": [
                _FakeHit("viking://resources/team-experiences/t1.md", 0.7, "t1"),
                _FakeHit("viking://resources/team-experiences/t2.md", 0.6, "t2"),
                _FakeHit("viking://resources/team-experiences/t3.md", 0.5, "t3"),
            ],
        }
    )
    service = SimpleNamespace(viking_fs=vfs, search=search, fs=_FakeFSService())

    # Override both standard and custom bucket limits via request quotas.
    res_override = await assemble_context(
        service=service,
        ctx=ctx,
        params=AssembleParams(query="q", quotas={"events": 2, "team_experiences": 1}),
    )
    assert [e.uri for e in res_override.entries] == [
        "viking://user/alice/memories/events/e1.md",
        "viking://user/alice/memories/events/e2.md",
        "viking://resources/team-experiences/t1.md",
    ]
    assert res_override.stats["quotas"] == {"events": 2, "team_experiences": 1}

    # Setting custom bucket quota to 0 disables it while keeping other configured buckets.
    res_disable = await assemble_context(
        service=service,
        ctx=ctx,
        params=AssembleParams(query="q", quotas={"team_experiences": 0}),
    )
    assert [e.uri for e in res_disable.entries] == [
        "viking://user/alice/memories/events/e1.md",
    ]
    assert res_disable.stats["quotas"] == {"events": 1, "team_experiences": 0}


def test_search_request_accepts_custom_bucket_quota_keys() -> None:
    from openviking.server.routers.search import SearchRequest

    req = SearchRequest(
        query="hello",
        mode="context",
        quotas={"events": 2, "team_experiences": 0},
    )
    assert req.quotas == {"events": 2, "team_experiences": 0}


@pytest.mark.asyncio
async def test_unknown_request_quota_keys_are_rejected_with_and_without_config() -> None:
    ctx = _ctx("alice")
    search = _FakeSearchService({"": [_FakeHit("viking://resources/a.md", 0.8, "doc a")]})

    # Without context_quotas.json, unknown keys raise InvalidArgumentError instead of returning empty.
    service_no_cfg = SimpleNamespace(viking_fs=_FakeVikingFS(), search=search, fs=_FakeFSService())
    with pytest.raises(InvalidArgumentError, match="unknown quota keys: typo"):
        await assemble_context(
            service=service_no_cfg,
            ctx=ctx,
            params=AssembleParams(query="q", quotas={"typo": 3}),
        )

    # With context_quotas.json, unknown keys not in CATEGORY_KEYS or configured buckets are rejected.
    cfg = {
        "default": {
            "team_experiences": {
                "uri": ["viking://resources/team-experiences/"],
                "limit": 2,
            }
        }
    }
    service_with_cfg = SimpleNamespace(
        viking_fs=_FakeVikingFS({SYSTEM_CONTEXT_QUOTAS_URI: json.dumps(cfg)}),
        search=search,
        fs=_FakeFSService(),
    )
    with pytest.raises(InvalidArgumentError, match="unknown quota keys: team_exp"):
        await assemble_context(
            service=service_with_cfg,
            ctx=ctx,
            params=AssembleParams(query="q", quotas={"team_exp": 0}),
        )


@pytest.mark.asyncio
async def test_request_quota_overrides_are_clamped_to_max_bucket_limit() -> None:
    from openviking.retrieve.context_assembler.quota_config import MAX_BUCKET_LIMIT

    cfg = {
        "default": {
            "events": {"uri": ["viking://~/memories/events"], "limit": 1},
            "team_experiences": {
                "uri": ["viking://resources/team-experiences/"],
                "limit": 2,
            },
        }
    }
    ctx = _ctx("alice")
    vfs = _FakeVikingFS({SYSTEM_CONTEXT_QUOTAS_URI: json.dumps(cfg)})
    search = _FakeSearchService({})
    service = SimpleNamespace(viking_fs=vfs, search=search, fs=_FakeFSService())

    res = await assemble_context(
        service=service,
        ctx=ctx,
        params=AssembleParams(
            query="q",
            quotas={"team_experiences": 9999, "events": True},  # type: ignore[dict-item]
        ),
    )
    assert res.stats["quotas"] == {"events": 0, "team_experiences": MAX_BUCKET_LIMIT}


@pytest.mark.asyncio
async def test_configured_memory_bucket_preserves_actor_peer_memories() -> None:
    cfg = {
        "default": {
            "events": {"uri": ["viking://~/memories/events"], "limit": 5},
        }
    }
    ctx = RequestContext(
        user=UserIdentifier.the_default_user("alice"),
        role=Role.USER,
        actor_peer_id="peer_1",
    )
    vfs = _FakeVikingFS({SYSTEM_CONTEXT_QUOTAS_URI: json.dumps(cfg)})
    search = _FakeSearchService(
        {
            "viking://user/alice/memories/events": [
                _FakeHit(
                    "viking://user/alice/memories/events/self_e1.md",
                    0.8,
                    "self event",
                    context_type="memory",
                ),
            ],
            "viking://user/alice/peers/peer_1/memories/events": [
                _FakeHit(
                    "viking://user/alice/peers/peer_1/memories/events/peer_e1.md",
                    0.9,
                    "actor peer event",
                    context_type="memory",
                ),
            ],
            "viking://user/alice/peers": [
                _FakeHit(
                    "viking://user/alice/peers/peer_1/memories/events/peer_e1.md",
                    0.9,
                    "actor peer event",
                    context_type="memory",
                ),
                _FakeHit(
                    "viking://user/alice/peers/peer_2/memories/events/other_e1.md",
                    0.75,
                    "other peer event",
                    context_type="memory",
                ),
            ],
        }
    )
    service = SimpleNamespace(viking_fs=vfs, search=search, fs=_FakeFSService())

    # peer_scope="actor": still retrieves actor_peer's own memories alongside self memories.
    res_actor = await assemble_context(
        service=service, ctx=ctx, params=AssembleParams(query="q", peer_scope="actor")
    )
    assert [e.uri for e in res_actor.entries] == [
        "viking://user/alice/peers/peer_1/memories/events/peer_e1.md",
        "viking://user/alice/memories/events/self_e1.md",
    ]

    # peer_scope="all": retrieves actor_peer, self, and other_peer memories.
    res_all = await assemble_context(
        service=service, ctx=ctx, params=AssembleParams(query="q", peer_scope="all")
    )
    assert {e.uri for e in res_all.entries} == {
        "viking://user/alice/peers/peer_1/memories/events/peer_e1.md",
        "viking://user/alice/memories/events/self_e1.md",
        "viking://user/alice/peers/peer_2/memories/events/other_e1.md",
    }


@pytest.mark.asyncio
async def test_system_uris_in_quota_config_are_skipped_and_fail_open() -> None:
    cfg = {
        "default": {
            "bad_sys": {"uri": ["viking://system/strategy/search"], "limit": 3},
        }
    }
    vfs = _FakeVikingFS({SYSTEM_CONTEXT_QUOTAS_URI: json.dumps(cfg)})
    search = _FakeSearchService({"": [_FakeHit("viking://resources/a.md", 0.8, "doc a")]})
    service = SimpleNamespace(viking_fs=vfs, search=search, fs=_FakeFSService())

    # All buckets in the profile point to system URIs -> skipped, fails open to built-in flat mode.
    res = await assemble_context(service=service, ctx=_ctx(), params=AssembleParams(query="q"))
    assert [e.uri for e in res.entries] == ["viking://resources/a.md"]


@pytest.mark.asyncio
async def test_oversized_quota_config_fails_open() -> None:
    from openviking.retrieve.context_assembler.quota_config import MAX_QUOTA_CONFIG_BYTES

    big_payload = json.dumps(
        {
            "default": {
                "team_docs": {
                    "uri": ["viking://resources/" + "a" * (MAX_QUOTA_CONFIG_BYTES + 100)],
                    "limit": 2,
                }
            }
        }
    )
    vfs = _FakeVikingFS({SYSTEM_CONTEXT_QUOTAS_URI: big_payload})
    search = _FakeSearchService({"": [_FakeHit("viking://resources/a.md", 0.8, "doc a")]})
    service = SimpleNamespace(viking_fs=vfs, search=search, fs=_FakeFSService())

    res = await assemble_context(service=service, ctx=_ctx(), params=AssembleParams(query="q"))
    assert [e.uri for e in res.entries] == ["viking://resources/a.md"]
    # Second call hits negative cache instead of repeatedly triggering ResourceExhaustedError.
    res2 = await assemble_context(service=service, ctx=_ctx(), params=AssembleParams(query="q"))
    assert [e.uri for e in res2.entries] == ["viking://resources/a.md"]
    assert vfs.read_calls == [SYSTEM_CONTEXT_QUOTAS_URI]


@pytest.mark.asyncio
async def test_malformed_json_quota_config_is_negative_cached() -> None:
    vfs = _FakeVikingFS({SYSTEM_CONTEXT_QUOTAS_URI: "{not valid json"})
    search = _FakeSearchService({"": [_FakeHit("viking://resources/a.md", 0.8, "doc a")]})
    service = SimpleNamespace(viking_fs=vfs, search=search, fs=_FakeFSService())

    first = await assemble_context(service=service, ctx=_ctx(), params=AssembleParams(query="q"))
    second = await assemble_context(service=service, ctx=_ctx(), params=AssembleParams(query="q"))
    assert [e.uri for e in first.entries] == ["viking://resources/a.md"]
    assert [e.uri for e in second.entries] == ["viking://resources/a.md"]
    assert vfs.read_calls == [SYSTEM_CONTEXT_QUOTAS_URI]


@pytest.mark.asyncio
async def test_singleflight_leader_cancellation_does_not_hang_follower() -> None:
    from openviking.retrieve.context_assembler.quota_config import load_retrieval_quota_config

    started = asyncio.Event()
    release = asyncio.Event()
    cfg = {"default": {"team_docs": {"uri": ["viking://resources/team"], "limit": 2}}}

    class _SlowVikingFS:
        def __init__(self) -> None:
            self.read_calls = 0

        async def read_file(
            self, uri: str, ctx: RequestContext, *, max_bytes: Optional[int] = None
        ) -> str:
            self.read_calls += 1
            started.set()
            await release.wait()
            return json.dumps(cfg)

    vfs = _SlowVikingFS()
    service = SimpleNamespace(viking_fs=vfs)
    ctx = _ctx("alice")

    leader = asyncio.create_task(load_retrieval_quota_config(service=service, ctx=ctx))
    await started.wait()
    follower = asyncio.create_task(load_retrieval_quota_config(service=service, ctx=ctx))
    await asyncio.sleep(0)

    leader.cancel()
    with pytest.raises(asyncio.CancelledError):
        await leader

    release.set()
    result = await asyncio.wait_for(follower, timeout=2.0)
    assert result is not None
    assert "default" in result.profiles
    assert vfs.read_calls == 1


@pytest.mark.asyncio
async def test_invalidation_during_inflight_load_prevents_stale_cache_write() -> None:
    from openviking.retrieve.context_assembler.quota_config import load_retrieval_quota_config

    started = asyncio.Event()
    release = asyncio.Event()

    class _UpdatingVikingFS:
        def __init__(self) -> None:
            self.version = 1
            self.read_calls = 0

        async def read_file(
            self, uri: str, ctx: RequestContext, *, max_bytes: Optional[int] = None
        ) -> str:
            self.read_calls += 1
            v = self.version
            if self.read_calls == 1:
                started.set()
                await release.wait()
            return json.dumps(
                {"default": {f"v{v}": {"uri": [f"viking://resources/v{v}"], "limit": 1}}}
            )

    vfs = _UpdatingVikingFS()
    service = SimpleNamespace(viking_fs=vfs)
    ctx = _ctx("alice")

    first_task = asyncio.create_task(load_retrieval_quota_config(service=service, ctx=ctx))
    await started.wait()
    vfs.version = 2
    invalidate_retrieval_quota_config(vfs, ctx.account_id)
    release.set()

    first_result = await first_task
    assert first_result is not None
    assert first_result.profiles["default"][0].name == "v1"

    # Next read must NOT see stale cached v1 because invalidation bumped generation.
    second_result = await load_retrieval_quota_config(service=service, ctx=ctx)
    assert second_result is not None
    assert second_result.profiles["default"][0].name == "v2"
    assert vfs.read_calls == 2


@pytest.mark.asyncio
async def test_whitespace_padded_request_quota_keys_work_without_config() -> None:
    ctx = _ctx("alice")
    vfs = _FakeVikingFS()
    search = _FakeSearchService(
        {
            "viking://user/alice/memories/events": [
                _FakeHit("viking://user/alice/memories/events/e1.md", 0.9, "e1"),
            ]
        }
    )
    service = SimpleNamespace(viking_fs=vfs, search=search, fs=_FakeFSService())

    res = await assemble_context(
        service=service,
        ctx=ctx,
        params=AssembleParams(query="q", quotas={" events ": 1}),
    )
    assert [e.uri for e in res.entries] == ["viking://user/alice/memories/events/e1.md"]
    assert res.stats["quotas"] == {"events": 1}
