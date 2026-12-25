# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Candidate gathering for context assembly.

Generalizes the memory-only type-quota fan-out to every context category and
keeps the peer-origin ranking rules that recall v1 established.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, replace
from typing import Any, Dict, List, Mapping, Optional, Sequence, Set, Tuple

from openviking.core.directories import preset_directory_uris
from openviking.core.namespace import AGENT_SKILLS_ROOT, canonical_user_root, classify_uri
from openviking.core.retrieval_targets import default_target_directories
from openviking.core.retrieval_types import SearchType
from openviking.retrieve.context_assembler.params import (
    CATEGORY_KEYS,
    MEMORY_CATEGORIES,
    ORIGIN_ORDER,
    OTHER_MEMORY_CATEGORY,
    OTHER_PEER_OVERFETCH,
    READ_CONCURRENCY,
    REPORTED_CATEGORY_KEYS,
    RERANK_CANDIDATE_MULTIPLIER,
)
from openviking.retrieve.context_assembler.quota_config import QuotaBucket
from openviking.retrieve.rerank_scoring import Reranker, RerankScores
from openviking.retrieve.skill_results import package_abstract, skill_root_uri
from openviking.server.identity import RequestContext
from openviking.utils.search_filters import merge_context_type_filter
from openviking_cli.exceptions import (
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
)
from openviking_cli.retrieve import ContextType
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)

LEVEL_SUFFIXES = (".abstract.md", ".overview.md")


@dataclass
class Candidate:
    """One retrieval hit, resolved enough to plan a detail tier for it."""

    uri: str
    base_uri: str
    category: str
    score: float
    ranked_score: float
    level: int
    abstract: str
    origin: str
    is_directory: bool
    read_ctx: RequestContext


def _get_attr(obj: Any, name: str, default: Any = None) -> Any:
    if isinstance(obj, Mapping):
        return obj.get(name, default)
    return getattr(obj, name, default)


def _uri(item: Any) -> str:
    return str(_get_attr(item, "uri", "") or "")


def _score(item: Any) -> float:
    try:
        return float(_get_attr(item, "score", 0.0) or 0.0)
    except (TypeError, ValueError):
        return 0.0


def _abstract(item: Any) -> str:
    return str(_get_attr(item, "abstract", "") or _get_attr(item, "overview", "") or "")


def _level(item: Any) -> int:
    raw = _get_attr(item, "level", None)
    if raw is None:
        return 2
    try:
        return int(raw)
    except (TypeError, ValueError):
        return 2


def _extract(result: Any, bucket: str) -> List[Any]:
    """Pull the list matching ``bucket`` out of a FindResult-shaped value."""
    key = {"resources": "resources", "skills": "skills"}.get(bucket, "memories")
    if result is None:
        return []
    if isinstance(result, Mapping):
        return list(result.get(key) or [])
    return list(getattr(result, key, None) or [])


def memory_target_roots(ctx: RequestContext) -> List[str]:
    user_root = canonical_user_root(ctx)
    targets = [f"{user_root}/memories"]
    if ctx.actor_peer_id:
        targets.append(f"{user_root}/peers/{ctx.actor_peer_id}/memories")
    return targets


def category_targets(category: str, ctx: RequestContext) -> List[str]:
    """Retrieval scopes owning ``category``."""
    user_root = canonical_user_root(ctx)
    if category == "resources":
        targets = default_target_directories(ctx, context_type=ContextType.RESOURCE)
        if targets:
            return targets
        fallback = [f"{user_root}/resources", "viking://resources"]
        if ctx.actor_peer_id:
            fallback.append(f"{user_root}/peers/{ctx.actor_peer_id}/resources")
        return fallback
    if category == "skills":
        return default_target_directories(ctx, context_type=ContextType.SKILL) or [
            f"{user_root}/skills",
            AGENT_SKILLS_ROOT,
        ]
    return [f"{root.rstrip('/')}/{category}" for root in memory_target_roots(ctx)]


def _is_under(uri: str, root: str) -> bool:
    uri = uri.rstrip("/")
    root = root.rstrip("/")
    return uri == root or uri.startswith(f"{root}/")


def origin_for_uri(uri: str, actor_peer_id: Optional[str], user_root: str) -> str:
    peers_root = f"{user_root.rstrip('/')}/peers"
    if _is_under(uri, peers_root):
        suffix = uri[len(peers_root) :].strip("/")
        peer_id = suffix.split("/", 1)[0] if suffix else ""
        if actor_peer_id and peer_id == actor_peer_id:
            return "actor_peer"
        return "other_peer"
    return "self"


def strip_level_suffix(uri: str) -> Tuple[str, bool]:
    """Return ``(node_uri, is_directory)`` for a possibly sidecar-suffixed URI."""
    trimmed = uri.rstrip("/")
    for suffix in LEVEL_SUFFIXES:
        if trimmed.endswith(f"/{suffix}"):
            return trimmed[: -(len(suffix) + 1)], True
    return trimmed, False


def category_for(item: Any, bucket: Optional[str]) -> str:
    """Reported category for one hit; always one of ``REPORTED_CATEGORY_KEYS``.

    Flat retrieval has no owning bucket, so it also reaches the built-in memory
    types that own no quota bucket. Those report as ``OTHER_MEMORY_CATEGORY``
    rather than as their directory name, which would be a value the response
    contract does not declare and no tier or penalty table covers.
    """
    if bucket:
        return bucket
    uri = _uri(item)
    marker = "/memories/"
    if marker in uri:
        segment = uri.split(marker, 1)[1].split("/", 1)[0]
        if segment in MEMORY_CATEGORIES:
            return segment
        return OTHER_MEMORY_CATEGORY
    declared = str(_get_attr(item, "category", "") or "")
    if declared in REPORTED_CATEGORY_KEYS:
        return declared
    if "/skills/" in uri:
        return "skills"
    if "/resources/" in uri or uri.startswith("viking://resources"):
        return "resources"
    return OTHER_MEMORY_CATEGORY


def dedupe_keep_best(items: Sequence[Any]) -> List[Any]:
    """Deduplicate by URI, keeping the highest-scoring occurrence."""
    positions: Dict[str, int] = {}
    out: List[Any] = []
    for item in items:
        uri = _uri(item)
        if not uri:
            continue
        if uri not in positions:
            positions[uri] = len(out)
            out.append(item)
        elif _score(item) > _score(out[positions[uri]]):
            out[positions[uri]] = item
    return out


def _name_source_categories(view: Any, result: Any) -> Any:
    """Categorize subscribed memories by their source: the mounted path does not show it."""
    for item in _extract(result, "memories"):
        mount = view.table.lookup(_uri(item))
        if mount.grant:
            source = {"uri": mount.source_uri(_uri(item)), "category": item.category}
            item.category = category_for(source, None)
    return result


async def _find_in_view(
    service: Any,
    errors: List[str],
    ctx: RequestContext,
    scopes: Sequence[Mapping[str, Any]],
    *,
    image_url: str | list[str] | None,
    **shared: Any,
) -> List[Any]:
    """Run recall scopes through the view, each as a find or find_skills of its own."""
    from openviking.service.view.retrieval import recall_targets

    view = ctx.view
    # Reranking still reads these summaries. gather_candidates clears them afterwards.
    view.recalling = True
    # Read and check the image once, like find_scopes. An invalid one fails the request.
    image_url = await service.search._resolve_image_url(image_url, ctx)

    async def run(scope: Mapping[str, Any]) -> Any:
        call = {"ctx": ctx, **shared, **scope}
        method = call.pop("kind", "find")
        if method == "find":
            call["image_url"] = image_url
        if call["target_uri"]:
            call["target_uri"] = recall_targets(call["ctx"], call["target_uri"])
            if not call["target_uri"]:
                # Nothing here is mounted. An empty target would search the defaults instead.
                return None
        while True:
            skipped = len(view.skipped)
            try:
                return _name_source_categories(view, await getattr(service.search, method)(**call))
            except (PermissionDeniedError, NotFoundError) as exc:
                # One unavailable subscription must not hide everything else.
                if len(view.skipped) == skipped:
                    raise
                errors.append(f"{type(exc).__name__}: {exc}"[:200])

    return list(await asyncio.gather(*map(run, scopes), return_exceptions=True))


async def gather_candidates(
    *,
    service: Any,
    ctx: RequestContext,
    queries: Sequence[str],
    quotas: Optional[Mapping[str, int]],
    limit: int,
    score_threshold: Optional[float],
    filter: Optional[Dict[str, Any]] = None,
    image_url: str | list[str] | None = None,
    events_time_decay_protection: Optional[str] = None,
    search_type: SearchType = "semantic",
    peer_scope: str = "all",
    penalties: Optional[Mapping[str, float]] = None,
    excluded: Optional[Set[str]] = None,
    cooled: Optional[Set[str]] = None,
    configured_buckets: Optional[Sequence[QuotaBucket]] = None,
    reranker: Optional[Reranker] = None,
    rerank_query: str = "",
) -> Tuple[List[Candidate], Dict[str, Any]]:
    """Retrieve and rank candidates, returning ``(candidates, stats)``.

    With a ``reranker``, the merged candidate pool is rescored against
    ``rerank_query`` in one call before quotas, backfill and the flat cut run.
    When ``configured_buckets`` is provided (loaded from ``context_quotas.json``),
    every bucket explicitly supplies its ``uris``, ``limit`` and optional ``min_score``.
    """
    peer_scope = "actor" if peer_scope == "actor" else "all"
    user_root = canonical_user_root(ctx)
    open_ctx = replace(ctx, actor_peer_id=None)
    penalties = penalties or {}
    excluded = excluded or set()
    cooled = cooled or set()
    planned = list(dict.fromkeys(q for q in queries if q)) or [""]
    preset_dirs = preset_directory_uris(ctx)
    configured_root_uris: Set[str] = (
        {uri.rstrip("/") for bucket in configured_buckets for uri in bucket.uris}
        if configured_buckets is not None
        else set()
    )
    # A request threshold is meant for final scores, so with a reranker it
    # filters after reranking instead of pre-filtering vector recall.
    recall_threshold = score_threshold if reranker is None else None

    searched: Dict[str, int] = {}
    retrieval_errors: List[str] = []
    rerank_stats: Dict[str, Any] = {}
    excluded_count = 0

    def _build(items: Sequence[Tuple[Any, Optional[str]]]) -> List[Candidate]:
        nonlocal excluded_count
        built: List[Candidate] = []
        for item, bucket in items:
            uri = _uri(item)
            if not uri:
                continue
            base_uri, is_directory = strip_level_suffix(uri)
            level = _level(item)
            is_leaf = _get_attr(item, "is_leaf", None)
            is_dir_entry = is_directory or is_leaf is False or level < 2
            if base_uri in preset_dirs or (base_uri in configured_root_uris and is_dir_entry):
                continue
            if base_uri.endswith("/profile.md"):
                classified = classify_uri(base_uri)
                if (
                    classified.is_memory
                    and classified.content_index is not None
                    and classified.parts[classified.content_index + 1 :] == ("profile.md",)
                ):
                    continue
            category = category_for(item, bucket)
            abstract = _abstract(item)
            if category == "skills":
                # Every file and directory level of a package carries its own
                # vector, so a hit anywhere inside one stands for the package:
                # it becomes the package's SKILL.md before exclusion is checked,
                # which is what lets the ledger cool a whole package for a turn.
                root = skill_root_uri(uri)
                if not root:
                    continue
                if uri != f"{root}/.abstract.md":
                    abstract = ""
                uri = base_uri = f"{root}/SKILL.md"
                is_directory = False
            # Caller exclusions cover a subtree; ledger-cooled URIs are served
            # entries, so a cooled directory must not hide files added under it.
            if (
                uri in cooled
                or base_uri in cooled
                or any(_is_under(u, x) for u in (uri, base_uri) for x in excluded)
            ):
                excluded_count += 1
                continue
            origin = origin_for_uri(base_uri, ctx.actor_peer_id, user_root)
            score = _score(item)
            penalty = penalties.get(category, 0.0) if origin == "other_peer" else 0.0
            built.append(
                Candidate(
                    uri=uri,
                    base_uri=base_uri,
                    category=category,
                    score=score,
                    ranked_score=score - penalty,
                    level=level,
                    abstract=abstract,
                    origin=origin,
                    is_directory=is_directory,
                    read_ctx=open_ctx if origin == "other_peer" else ctx,
                )
            )
        return built

    def _overfetch(want: int) -> int:
        """Rows to request on top of ``want`` to cover post-retrieval filtering.

        Cooled and caller-excluded URIs are dropped after the search returns, so
        without this a bucket whose whole top page is cooled comes back empty
        instead of falling through to the next-best hits.
        """
        return want + min(len(excluded) + len(cooled), want * 2)

    # Collect per-query retrieval scopes first so SearchService.find_scopes embeds
    # each distinct query once and returns per-scope results without merging.
    pending: List[List[Tuple[Dict[str, Any], bool]]] = [[] for _ in planned]

    def _enqueue(
        q_idx: int, scope: Dict[str, Any], ignore_not_found: bool = False
    ) -> Tuple[int, int]:
        slot = len(pending[q_idx])
        pending[q_idx].append((scope, ignore_not_found))
        return q_idx, slot

    async def _run_all() -> List[List[Any]]:
        async def _one(q: str, items: List[Tuple[Dict[str, Any], bool]]) -> List[Any]:
            if not items:
                return []
            try:
                scopes = [s for s, _ in items]
                shared = {"query": q, "image_url": image_url, "search_type": search_type}
                if getattr(ctx, "view", None) is None:
                    raw = await service.search.find_scopes(ctx=ctx, scopes=scopes, **shared)
                else:
                    raw = await _find_in_view(service, retrieval_errors, ctx, scopes, **shared)
            except InvalidArgumentError:
                raise
            except NotFoundError:
                if not all(nf for _, nf in items):
                    retrieval_errors.append("NotFoundError")
                return [None] * len(items)
            except Exception as exc:
                retrieval_errors.append(f"{type(exc).__name__}: {exc}"[:200])
                return [None] * len(items)
            out: List[Any] = []
            for res, (_, ignore_nf) in zip(raw, items, strict=True):
                if isinstance(res, InvalidArgumentError):
                    raise res
                if isinstance(res, NotFoundError):
                    if not ignore_nf:
                        retrieval_errors.append("NotFoundError")
                    out.append(None)
                elif isinstance(res, BaseException):
                    retrieval_errors.append(f"{type(res).__name__}: {res}"[:200])
                    out.append(None)
                else:
                    out.append(res)
            return out

        return list(
            await asyncio.gather(*(_one(q, it) for q, it in zip(planned, pending, strict=True)))
        )

    def _plan_bucket(
        bucket: str,
        width: int,
        *,
        targets_override: Optional[Sequence[str]] = None,
        threshold_override: Optional[float] = None,
        ignore_not_found: bool = False,
        use_peers: bool = False,
    ) -> Tuple[str, List[Tuple[int, int]], Optional[float], bool]:
        if targets_override is not None:
            targets = list(targets_override)
            if ctx.actor_peer_id and (bucket in MEMORY_CATEGORIES or bucket == "resources"):
                suffix = f"memories/{bucket}" if bucket in MEMORY_CATEGORIES else "resources"
                self_t = f"{user_root}/{suffix}"
                actor_t = f"{user_root}/peers/{ctx.actor_peer_id}/{suffix}"
                if any(t.rstrip("/") == self_t for t in targets) and not any(
                    t.rstrip("/") == actor_t for t in targets
                ):
                    targets.append(actor_t)
        else:
            targets = category_targets(bucket, ctx)
        bucket_threshold = (
            None
            if reranker is not None
            else (score_threshold if score_threshold is not None else threshold_override)
        )
        context_type = {"resources": ContextType.RESOURCE, "skills": ContextType.SKILL}.get(
            bucket, ContextType.MEMORY
        )
        bucket_filter = merge_context_type_filter(filter, context_type)
        bucket_decay = events_time_decay_protection if bucket == "events" else None
        slots: List[Tuple[int, int]] = []
        if bucket == "skills":
            for qi, q in enumerate(planned):
                if q.strip():
                    slots.append(
                        _enqueue(
                            qi,
                            {
                                "target_uri": targets,
                                "limit": _overfetch(width),
                                "score_threshold": bucket_threshold,
                                "filter": bucket_filter,
                                "kind": "find_skills",
                            },
                            ignore_not_found,
                        )
                    )
                elif filter:
                    slots.append(
                        _enqueue(
                            qi,
                            {
                                "target_uri": targets if len(targets) > 1 else targets[0],
                                "limit": _overfetch(width),
                                "score_threshold": bucket_threshold,
                                "filter": bucket_filter,
                            },
                            ignore_not_found,
                        )
                    )
        else:
            target = targets if len(targets) > 1 else targets[0]
            for qi in range(len(planned)):
                slots.append(
                    _enqueue(
                        qi,
                        {
                            "target_uri": target,
                            "limit": _overfetch(width),
                            "score_threshold": bucket_threshold,
                            "filter": bucket_filter,
                            "events_time_decay_protection": bucket_decay,
                        },
                        ignore_not_found,
                    )
                )
        return bucket, slots, bucket_threshold, use_peers

    def _finish_bucket(
        plan: Tuple[str, List[Tuple[int, int]], Optional[float], bool],
        batches: Sequence[Sequence[Any]],
        peer_slots: Sequence[Tuple[int, int]],
    ) -> List[Candidate]:
        bucket, slots, bucket_threshold, use_peers = plan
        found = [item for qi, s in slots for item in _extract(batches[qi][s], bucket)]
        if use_peers:
            found.extend(
                item
                for qi, s in peer_slots
                for item in _extract(batches[qi][s], bucket)
                if f"/memories/{bucket}/" in _uri(item)
                and origin_for_uri(_uri(item), ctx.actor_peer_id, user_root) == "other_peer"
                and (bucket_threshold is None or _score(item) >= bucket_threshold)
            )
        found = dedupe_keep_best(found)
        searched[bucket] = len(found)
        built = _build([(item, bucket) for item in found])
        if bucket == "skills":
            built = _dedupe_candidates(built)
        built.sort(key=_rank_key, reverse=True)
        return built

    def _finish_mixed(
        name: str,
        main_slots: Sequence[Tuple[int, int]],
        batches: Sequence[Sequence[Any]],
        peer_slots: Sequence[Tuple[int, int]] = (),
    ) -> List[Candidate]:
        buckets: Dict[str, Optional[str]] = {}
        found: List[Any] = []
        for qi, s in main_slots:
            for kind in ("memories", "resources", "skills"):
                for item in _extract(batches[qi][s], kind):
                    buckets.setdefault(_uri(item), None if kind == "memories" else kind)
                    found.append(item)
        for qi, s in peer_slots:
            for item in _extract(batches[qi][s], "memories"):
                if origin_for_uri(_uri(item), ctx.actor_peer_id, user_root) == "other_peer":
                    buckets.setdefault(_uri(item), None)
                    found.append(item)
        found = dedupe_keep_best(found)
        searched[name] = len(found)
        built = _build([(item, buckets.get(_uri(item))) for item in found])
        skills = [c for c in built if c.category == "skills"]
        if skills:
            built = [c for c in built if c.category != "skills"] + _dedupe_candidates(skills)
        built.sort(key=_rank_key, reverse=True)
        return built

    def apply_quotas(
        active: Sequence[Tuple[str, int]], total: int, buckets: Sequence[List[Candidate]]
    ) -> List[Candidate]:
        first, spare = [], []
        for (_, quota), found in zip(active, buckets, strict=True):
            first.extend(found[:quota])
            spare.extend(found[quota:])
        candidates = _dedupe_candidates(first)
        taken = {c.base_uri for c in candidates}
        for candidate in sorted(spare, key=_rank_key, reverse=True):
            if len(candidates) >= total:
                break
            if candidate.base_uri not in taken:
                taken.add(candidate.base_uri)
                candidates.append(candidate)
        candidates.sort(key=_rank_key, reverse=True)
        return candidates

    active: List[Tuple[str, int]] = []
    custom_buckets: List[QuotaBucket] = []
    custom_groups: List[List[Candidate]] = []
    custom_thresholds: List[Optional[float]] = []
    total = capped = 0
    rerank_groups: List[List[Candidate]] = []
    rerank_thresholds: List[Optional[float]] = []
    candidates: List[Candidate] = []
    used_flat = False

    def bucket_width(quota: int, total_quota: int) -> int:
        return total_quota if reranker is None else total_quota * RERANK_CANDIDATE_MULTIPLIER

    def _plan_peers(
        memory_entries: Sequence[Tuple[str, int]],
        total_quota: int,
        thresholds: Optional[Sequence[Optional[float]]] = None,
        ignore_not_found: bool = False,
    ) -> List[Tuple[int, int]]:
        if peer_scope != "all" or not memory_entries:
            return []
        peer_limit = max(
            _overfetch(max(q * OTHER_PEER_OVERFETCH, bucket_width(q, total_quota)))
            for _, q in memory_entries
        )
        peer_threshold = (
            recall_threshold
            if thresholds is None
            else (None if any(t is None for t in thresholds) else min(thresholds))
        )
        scope = {
            "ctx": open_ctx,
            "target_uri": f"{user_root}/peers",
            "limit": peer_limit,
            "score_threshold": peer_threshold,
            "filter": merge_context_type_filter(filter, ContextType.MEMORY),
            "events_time_decay_protection": (
                events_time_decay_protection
                if any(b == "events" for b, _ in memory_entries)
                else None
            ),
        }
        return [_enqueue(qi, scope, ignore_not_found) for qi in range(len(planned))]

    if configured_buckets is not None:
        cat_buckets = [b for b in configured_buckets if b.limit > 0 and b.name in CATEGORY_KEYS]
        custom_buckets = [
            b for b in configured_buckets if b.limit > 0 and b.name not in CATEGORY_KEYS
        ]
        active = [(b.name, b.limit) for b in cat_buckets]
        total = sum(b.limit for b in cat_buckets)
        custom_thresholds = [
            score_threshold if score_threshold is not None else b.min_score for b in custom_buckets
        ]
        mem_buckets = [b for b in cat_buckets if b.name in MEMORY_CATEGORIES]
        peer_slots = _plan_peers(
            [(b.name, b.limit) for b in mem_buckets],
            total,
            thresholds=[
                None
                if reranker is not None
                else (score_threshold if score_threshold is not None else b.min_score)
                for b in mem_buckets
            ],
            ignore_not_found=True,
        )
        cat_plans = [
            _plan_bucket(
                b.name,
                bucket_width(b.limit, total),
                targets_override=b.uris,
                threshold_override=b.min_score,
                ignore_not_found=True,
                use_peers=b.name in MEMORY_CATEGORIES and bool(peer_slots),
            )
            for b in cat_buckets
        ]
        custom_plans = [
            [
                _enqueue(
                    qi,
                    {
                        "target_uri": target_uri,
                        "limit": _overfetch(
                            b.limit * RERANK_CANDIDATE_MULTIPLIER if reranker else b.limit
                        ),
                        "score_threshold": None
                        if reranker is not None
                        else (score_threshold if score_threshold is not None else b.min_score),
                        "filter": filter,
                        "events_time_decay_protection": events_time_decay_protection,
                    },
                    True,
                )
                for qi in range(len(planned))
                for target_uri in b.uris
            ]
            for b in custom_buckets
        ]
        batches = await _run_all()
        cat_groups = [_finish_bucket(p, batches, peer_slots) for p in cat_plans]
        custom_groups = [
            _finish_mixed(b.name, slots, batches)
            for b, slots in zip(custom_buckets, custom_plans, strict=True)
        ]
        if reranker is not None:
            if cat_buckets:
                rerank_groups, capped = _cap_rerank_pool(active, cat_groups)
                rerank_thresholds = [
                    score_threshold if score_threshold is not None else b.min_score
                    for b in cat_buckets
                ]
            if custom_buckets:
                capped_custom: List[List[Candidate]] = []
                for b, group in zip(custom_buckets, custom_groups, strict=True):
                    cap = b.limit * RERANK_CANDIDATE_MULTIPLIER
                    capped += max(0, len(group) - cap)
                    capped_custom.append(group[:cap])
                custom_groups = capped_custom
        else:
            candidates = apply_quotas(active, total, cat_groups) if cat_buckets else []
    elif quotas is None:
        used_flat = True
        width = limit * RERANK_CANDIDATE_MULTIPLIER if reranker is not None else limit
        main_slots = [
            _enqueue(
                qi,
                {
                    "target_uri": "",
                    "limit": _overfetch(width),
                    "score_threshold": recall_threshold,
                    "filter": filter,
                    "events_time_decay_protection": events_time_decay_protection,
                },
            )
            for qi in range(len(planned))
        ]
        peer_slots = (
            [
                _enqueue(
                    qi,
                    {
                        "ctx": open_ctx,
                        "target_uri": f"{user_root}/peers",
                        "limit": _overfetch(max(limit * OTHER_PEER_OVERFETCH, limit)),
                        "score_threshold": recall_threshold,
                        "filter": filter,
                        "events_time_decay_protection": events_time_decay_protection,
                    },
                )
                for qi in range(len(planned))
            ]
            if peer_scope == "all"
            else []
        )
        batches = await _run_all()
        candidates = _finish_mixed("all", main_slots, batches, peer_slots)
        if reranker is None:
            candidates = candidates[: max(0, limit)]
        else:
            flat_width = limit * RERANK_CANDIDATE_MULTIPLIER
            capped = max(0, len(candidates) - flat_width)
            rerank_groups, rerank_thresholds = [candidates[:flat_width]], [score_threshold]
    else:
        active = [(bucket, quota) for bucket, quota in quotas.items() if quota > 0]
        total = sum(quota for _, quota in active)
        peer_slots = _plan_peers([(b, q) for b, q in active if b in MEMORY_CATEGORIES], total)
        plans = [
            _plan_bucket(
                b, bucket_width(q, total), use_peers=b in MEMORY_CATEGORIES and bool(peer_slots)
            )
            for b, q in active
        ]
        batches = await _run_all()
        buckets = [_finish_bucket(p, batches, peer_slots) for p in plans]
        if reranker is not None:
            rerank_groups, capped = _cap_rerank_pool(active, buckets)
            rerank_thresholds = [score_threshold] * len(rerank_groups)
        else:
            candidates = apply_quotas(active, total, buckets)

    if reranker is not None and (rerank_groups or custom_groups):
        groups, rerank_stats = await _rerank_groups(
            service,
            reranker,
            rerank_query,
            [*rerank_groups, *custom_groups],
            [*rerank_thresholds, *custom_thresholds],
        )
        rerank_stats["capped"] = capped
        custom_groups = groups[len(rerank_groups) :]
        if used_flat:
            candidates = groups[0][: max(0, limit)]
        elif rerank_groups:
            candidates = apply_quotas(active, total, groups[: len(rerank_groups)])
        else:
            candidates = []

    if custom_buckets:
        taken = {c.base_uri for c in candidates}
        picks: List[Candidate] = []
        for bucket, group in zip(custom_buckets, custom_groups, strict=True):
            picked = 0
            for candidate in group:
                if picked >= bucket.limit:
                    break
                if candidate.base_uri in taken:
                    continue
                taken.add(candidate.base_uri)
                picks.append(candidate)
                picked += 1
        candidates.extend(picks)
        candidates.sort(key=_rank_key, reverse=True)

    if reranker is None:
        candidates = await _fill_skill_abstracts(service, candidates)
    if view := getattr(ctx, "view", None):
        candidates = [
            replace(c, abstract="") if view.table.unnamed(c.uri) else c for c in candidates
        ]

    origins = dict.fromkeys(ORIGIN_ORDER, 0)
    for candidate in candidates:
        origins[candidate.origin] = origins.get(candidate.origin, 0) + 1

    reported_quotas: Optional[Dict[str, int]] = None
    if configured_buckets is not None:
        reported_quotas = {b.name: b.limit for b in configured_buckets}
    elif quotas is not None:
        reported_quotas = dict(quotas)

    stats: Dict[str, Any] = {
        "searched": searched,
        "candidates": len(candidates),
        "excluded": excluded_count,
        "origins": origins,
        "peer_scope": peer_scope,
        "quotas": reported_quotas,
    }
    if retrieval_errors:
        stats["retrieval_errors"] = retrieval_errors[:5]
    if reranker is not None:
        stats["rerank"] = rerank_stats
    return candidates, stats


async def _fill_skill_abstracts(service: Any, candidates: List[Candidate]) -> List[Candidate]:
    """Describe each skill entry with its package abstract rather than the file that matched."""
    wanted = [
        index
        for index, candidate in enumerate(candidates)
        if candidate.category == "skills" and not candidate.abstract.strip()
    ]
    if not wanted:
        return candidates
    semaphore = asyncio.Semaphore(READ_CONCURRENCY)

    async def read_one(index: int) -> Tuple[int, str]:
        candidate = candidates[index]
        async with semaphore:
            abstract = await package_abstract(
                service.fs, candidate.read_ctx, skill_root_uri(candidate.base_uri)
            )
        return index, abstract

    for index, abstract in await asyncio.gather(*(read_one(index) for index in wanted)):
        if abstract:
            candidates[index] = replace(candidates[index], abstract=abstract)
    return candidates


def _cap_rerank_pool(
    active: Sequence[Tuple[str, int]], buckets: Sequence[List[Candidate]]
) -> Tuple[List[List[Candidate]], int]:
    """Bound rerank input to ``RERANK_CANDIDATE_MULTIPLIER`` x quota per bucket.

    Room a short bucket leaves goes to the vector-best remaining hits of the
    others, so the pool keeps the total width backfill could reach. Returns the
    capped buckets and how many candidates the cap left out.
    """
    kept = [
        found[: quota * RERANK_CANDIDATE_MULTIPLIER]
        for (_, quota), found in zip(active, buckets, strict=True)
    ]
    rest = sorted(
        (
            (index, candidate)
            for index, found in enumerate(buckets)
            for candidate in found[len(kept[index]) :]
        ),
        key=lambda pair: _rank_key(pair[1]),
        reverse=True,
    )
    room = sum(quota for _, quota in active) * RERANK_CANDIDATE_MULTIPLIER
    room = max(0, room - sum(len(found) for found in kept))
    for index, candidate in rest[:room]:
        kept[index].append(candidate)
    return kept, max(0, len(rest) - room)


async def _rerank_groups(
    service: Any,
    reranker: Reranker,
    query: str,
    groups: Sequence[List[Candidate]],
    group_thresholds: Sequence[Optional[float]],
) -> Tuple[List[List[Candidate]], Dict[str, Any]]:
    """Rescore every group with one rerank call over their distinct candidates.

    A model score replaces the candidate's score, keeping its other-peer
    penalty, and meets its own group's threshold, else ``rerank.threshold``. A
    candidate the model did not score keeps its vector score and meets only its
    group's threshold, which recall left to this step. Each group comes back
    re-sorted, so quotas and the flat cut apply to the new order.
    """
    pool: Dict[str, Candidate] = {}
    for group in groups:
        for candidate in group:
            pool.setdefault(candidate.uri, candidate)
    # Skills are scored on their package abstract, so it is read here instead
    # of after the cut.
    unique = await _fill_skill_abstracts(service, list(pool.values()))
    fallback = [candidate.score for candidate in unique]
    try:
        result = await reranker.score(query, [c.abstract for c in unique], fallback)
    except Exception as exc:
        logger.info(
            "context rerank failed; keeping vector scores total=%d error_type=%s",
            len(unique),
            type(exc).__name__,
            extra={"degraded": True, "total": len(unique), "error_type": type(exc).__name__},
        )
        result = RerankScores(fallback, [False] * len(unique))

    scored: Dict[str, Tuple[Candidate, float, bool]] = {
        candidate.uri: (candidate, score, from_model)
        for candidate, score, from_model in zip(unique, result.scores, result.reranked, strict=True)
    }
    rescored: List[List[Candidate]] = []
    for group, group_threshold in zip(groups, group_thresholds, strict=True):
        kept: List[Candidate] = []
        for member in group:
            candidate, score, from_model = scored[member.uri]
            threshold = group_threshold
            if threshold is None:
                threshold = reranker.threshold if from_model else 0.0
            if score > threshold:
                penalty = member.score - member.ranked_score
                kept.append(
                    replace(
                        member,
                        abstract=candidate.abstract,
                        score=score,
                        ranked_score=score - penalty,
                    )
                )
        rescored.append(sorted(kept, key=_rank_key, reverse=True))
    return rescored, {"used": result.model_used, "candidates": len(unique)}


def _rank_key(candidate: Candidate) -> Tuple[float, int]:
    origin_rank = {origin: index for index, origin in enumerate(ORIGIN_ORDER)}
    return (candidate.ranked_score, -origin_rank.get(candidate.origin, len(origin_rank)))


def _dedupe_candidates(candidates: Sequence[Candidate]) -> List[Candidate]:
    best: Dict[str, Candidate] = {}
    order: List[str] = []
    for candidate in candidates:
        existing = best.get(candidate.base_uri)
        if existing is None:
            best[candidate.base_uri] = candidate
            order.append(candidate.base_uri)
        elif candidate.score > existing.score:
            best[candidate.base_uri] = candidate
    return [best[key] for key in order]
