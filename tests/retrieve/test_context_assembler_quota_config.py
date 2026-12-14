# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for purpose-keyed hidden retrieval quota config files."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Any, Dict, List, Optional

import pytest

from openviking.core.namespace_constants import SYSTEM_RETRIEVAL_QUOTAS_URI
from openviking.core.namespace_policy import is_system_retrieval_quotas_uri, is_system_uri
from openviking.retrieve.context_assembler import (
    AssembleParams,
    assemble_context,
    clear_quota_config_cache,
    user_retrieval_quotas_uri,
)
from openviking.retrieve.rerank_scoring import RerankScores
from openviking.server.identity import RequestContext, Role
from openviking_cli.exceptions import NotFoundError
from openviking_cli.session.user_id import UserIdentifier


@dataclass
class _FakeHit:
    uri: str
    score: float
    abstract: str
    is_leaf: bool = True
    context_type: str = "resource"
    search_tags: List[str] = field(default_factory=list)


class _FakeVikingFS:
    def __init__(self, files: Optional[Dict[str, str]] = None, *, error: Optional[Exception] = None):
        self._files = dict(files or {})
        self._error = error
        self.read_calls: List[str] = []

    async def read_file(self, uri: str, ctx: RequestContext) -> str:
        self.read_calls.append(uri)
        if self._error is not None:
            raise self._error
        if uri not in self._files:
            raise NotFoundError(uri, "file")
        return self._files[uri]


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
        hits = [
            h
            for h in self._hits_by_target.get(target, [])
            if threshold is None or h.score >= threshold
        ]
        memories = [h for h in hits if "/memories/" in h.uri]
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

    async def score(
        self, query: str, documents: List[str], fallback: List[float]
    ) -> RerankScores:
        self.calls.append(list(documents))
        scores = [self._scores.get(doc, fb) for doc, fb in zip(documents, fallback, strict=True)]
        return RerankScores(scores=scores, reranked=[True] * len(scores))


def _ctx(user_id: str = "alice") -> RequestContext:
    return RequestContext(user=UserIdentifier.the_default_user(user_id), role=Role.USER)


@pytest.fixture(autouse=True)
def _reset_cache():
    clear_quota_config_cache()
    yield
    clear_quota_config_cache()


def test_system_retrieval_quotas_uri_policy() -> None:
    assert SYSTEM_RETRIEVAL_QUOTAS_URI == "viking://system/.retrieval_quotas.json"
    assert is_system_uri(SYSTEM_RETRIEVAL_QUOTAS_URI)
    assert is_system_retrieval_quotas_uri(SYSTEM_RETRIEVAL_QUOTAS_URI)
    assert not is_system_retrieval_quotas_uri("viking://system/other.json")


@pytest.mark.asyncio
async def test_missing_both_files_falls_back_to_builtin_and_caches_miss() -> None:
    vfs = _FakeVikingFS()
    search = _FakeSearchService({"": [_FakeHit("viking://resources/a.md", 0.8, "doc a")]})
    service = SimpleNamespace(viking_fs=vfs, search=search, fs=_FakeFSService())
    ctx = _ctx()

    first = await assemble_context(service=service, ctx=ctx, params=AssembleParams(query="hello"))
    second = await assemble_context(service=service, ctx=ctx, params=AssembleParams(query="hello"))

    assert [e.uri for e in first.entries] == ["viking://resources/a.md"]
    assert [e.uri for e in second.entries] == ["viking://resources/a.md"]
    assert vfs.read_calls == [user_retrieval_quotas_uri(ctx), SYSTEM_RETRIEVAL_QUOTAS_URI]


@pytest.mark.asyncio
async def test_user_hidden_file_overrides_system_hidden_file() -> None:
    ctx = _ctx("alice")
    sys_cfg = {
        "default": {
            "team_experiences": {
                "uri": ["viking://resources/team-experiences/"],
                "limit": 2,
                "min_score": 0.2,
            }
        }
    }
    user_cfg = {
        "default": {
            "my_docs": {
                "uri": ["viking://~/resources"],
                "limit": 1,
                "min_score": 0.2,
            }
        }
    }
    vfs = _FakeVikingFS(
        {
            SYSTEM_RETRIEVAL_QUOTAS_URI: json.dumps(sys_cfg),
            user_retrieval_quotas_uri(ctx): json.dumps(user_cfg),
        }
    )
    search = _FakeSearchService(
        {
            "viking://user/alice/resources": [
                _FakeHit("viking://user/alice/resources/mine.md", 0.7, "my doc"),
            ],
            "viking://resources/team-experiences": [
                _FakeHit("viking://resources/team-experiences/std.md", 0.9, "team std"),
            ],
        }
    )
    service = SimpleNamespace(viking_fs=vfs, search=search, fs=_FakeFSService())

    result = await assemble_context(service=service, ctx=ctx, params=AssembleParams(query="hello"))
    assert [e.uri for e in result.entries] == ["viking://user/alice/resources/mine.md"]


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
    vfs = _FakeVikingFS({SYSTEM_RETRIEVAL_QUOTAS_URI: json.dumps(cfg)})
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

    # No purpose -> uses default
    res_none = await assemble_context(
        service=service, ctx=ctx, params=AssembleParams(query="q", score_threshold=0.5)
    )
    assert [e.uri for e in res_none.entries] == [
        "viking://user/alice/memories/events/e1.md",
        "viking://resources/team-experiences/std.md",
    ]

    # purpose="chat" not in config -> falls back to config["default"]
    res_chat = await assemble_context(
        service=service,
        ctx=ctx,
        params=AssembleParams(query="q", purpose="chat", score_threshold=0.5),
    )
    assert [e.uri for e in res_chat.entries] == [
        "viking://user/alice/memories/events/e1.md",
        "viking://resources/team-experiences/std.md",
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
    vfs = _FakeVikingFS({SYSTEM_RETRIEVAL_QUOTAS_URI: json.dumps(cfg)})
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
    vfs = _FakeVikingFS({SYSTEM_RETRIEVAL_QUOTAS_URI: json.dumps(cfg)})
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

    result = await assemble_context(
        service=service, ctx=_ctx(), params=AssembleParams(query="deploy", score_threshold=0.5)
    )
    assert len(reranker.calls) == 1
    assert [e.uri for e in result.entries] == [
        "viking://resources/main.md",
        "viking://resources/team-experiences/std.md",
    ]
    assert "retrieval_errors" not in result.stats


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
    vfs = _FakeVikingFS({SYSTEM_RETRIEVAL_QUOTAS_URI: json.dumps(bad_cfg)})
    search = _FakeSearchService({"": [_FakeHit("viking://resources/a.md", 0.8, "doc a")]})
    service = SimpleNamespace(viking_fs=vfs, search=search, fs=_FakeFSService())

    result = await assemble_context(service=service, ctx=_ctx(), params=AssembleParams(query="hello"))
    assert [e.uri for e in result.entries] == ["viking://resources/a.md"]
