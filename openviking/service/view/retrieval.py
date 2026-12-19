# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Resolve query scopes before native retrieval, then rank distinct visible URIs."""

from __future__ import annotations

from dataclasses import replace

from openviking.core.namespace import canonical_user_root
from openviking.core.namespace_policy import is_system_uri
from openviking.core.retrieval_targets import (
    ScopedTargets,
    default_target_directories,
    resolve_retrieval_targets,
)
from openviking.models.embedder.base import query_embed_cache_scope
from openviking.service.view.model import ROOT, contains, path_key
from openviking.service.view.operations import check_options, summary_text
from openviking.service.view.traversal import window
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.retrieve import FindResult


def intersect(table, paths):
    for path in paths:
        for mount in table.mounts.values():
            if not mount.native:
                continue
            if contains(mount.target, path):
                yield mount, path
            elif contains(path, mount.target):
                yield mount, mount.target


def distinct_paths(routes):
    """Keep the first request spelling of each visible directory."""
    seen = set()
    for mount, path in routes:
        key = path_key(path)
        if key not in seen:
            seen.add(key)
            yield mount, path


def scopes(ctx, targets):
    table = ctx.view.table
    if not targets:
        yield from intersect(table, default_target_directories(ctx))
        for mount in table.mounts.values():
            if not mount.native and not is_system_uri(mount.source):
                yield mount, mount.target
    for uri in targets:
        mount = table.lookup(uri)
        if mount:
            yield mount, uri
        else:
            for child in table.descendants(uri):
                if not is_system_uri(child.source):
                    yield child, child.target


async def retrieve(service, native, ctx, *, target_uri, **opts):
    check_options(ctx, filter=opts["filter"])
    targets = [target_uri] if isinstance(target_uri, str) else (target_uri or [])
    targets = [t for t in targets if t and t != ROOT]
    paths = list(distinct_paths(scopes(ctx, targets)))
    defaults = default_target_directories(ctx)
    full_default = not targets and bool(defaults) and [p for m, p in paths if m.native] == defaults
    if opts["image_url"]:
        opts["image_url"] = await service._resolve_image_url(opts["image_url"], ctx)
    if opts["search_as_item"] and (not paths or any(not m.native for m, _ in paths)):
        raise InvalidArgumentError("Item search requires a native view scope")
    if not paths:
        from openviking.service.search.service import _validate_query

        service._validate_options(
            **{
                k: opts[k]
                for k in (
                    "query",
                    "search_type",
                    "image_url",
                    "limit",
                    "args",
                    "search_as_item",
                    "events_time_decay_protection",
                )
            }
        )
        _validate_query(
            opts["query"], opts["image_url"], opts["filter"] if "session" not in opts else None
        )
        return FindResult(memories=[], resources=[], skills=[])
    if all(m.native for m, p in paths) and (
        full_default or (targets and all(ctx.view.table.lookup(t) for t in targets))
    ):
        return await native(ctx=replace(ctx, view=None), target_uri=target_uri, **opts)
    # Every range participates in ranking. Validate each reader independently
    # before any index call, including when the same reader has many aliases.
    readers = {}
    for mount, path in paths:
        readers.setdefault(mount.grant, []).append((mount, path))
    fs = service._ensure_initialized()
    session = opts.get("session")
    session_info = None
    if session is not None and service.is_intent_enabled() and not opts["image_url"]:
        session_info = await session.get_context_for_search(opts["query"])
        opts["session"] = None

    async def prepare(routes):
        source_ctx = (await ctx.view.bind(routes[0][1], ctx)).ctx
        sources = {}
        for mount, path in routes:
            source = mount.source_uri(path)
            if source == ROOT + "user":
                source = canonical_user_root(source_ctx)
            sources.setdefault(path_key(source), []).append(mount)
        target = list(sources)
        if full_default and all(m.native for m, _ in routes):
            target = ""
        resolved = resolve_retrieval_targets(target, source_ctx)
        await fs._ensure_retrieval_scope(resolved.target_directories, source_ctx)
        return source_ctx, target, resolved, sources

    accounts = {}
    plans = {}
    await ctx.view.preload_source_users(readers)
    jobs = list(readers.values())
    for start in range(0, len(jobs), 8):
        for branch in await window(jobs[start : start + 8], prepare):
            source_ctx, target, resolved, _ = branch
            queries = [None]
            if session_info:
                queries, _ = await fs._plan_search(
                    opts["query"],
                    source_ctx,
                    resolved,
                    session_info,
                    opts["image_url"],
                    opts["context_types"],
                    plans=plans.setdefault(source_ctx.account_id, {}),
                )
            for query in queries:
                plan = (
                    (
                        query.query,
                        query.context_type,
                        query.image_query,
                        repr(query.embedding_input),
                    )
                    if query
                    else None
                )
                key = source_ctx.account_id, bool(opts["image_url"] and not target), plan
                _, members = accounts.setdefault(key, (query, []))
                if not members or members[-1] is not branch:
                    members.append(branch)

    rerank = None
    limit = opts["limit"]
    if (
        "session" in opts
        and not opts["image_url"]
        and fs.rerank_config
        and fs.rerank_config.is_available()
    ):
        from openviking.models.rerank import RerankClient
        from openviking.retrieve.hierarchical_retriever import HierarchicalRetriever
        from openviking.retrieve.rerank_scoring import Reranker

        config = fs.rerank_config
        rerank = Reranker(
            RerankClient.from_config(config), config.threshold, config.max_input_tokens
        )
        opts["limit"] = limit * HierarchicalRetriever.RERANK_CANDIDATE_MULTIPLIER
        threshold = opts["score_threshold"]
        opts["score_threshold"] = float("-inf")

    best = {}
    provenance = []
    async with query_embed_cache_scope(share_profiles=True):
        for query, branches in accounts.values():
            source_ctx, target, _, _ = branches[0]
            if len(branches) > 1 or rerank or query:
                opts["scoped_targets"] = ScopedTargets(
                    tuple((c, resolved.target_directories) for c, _, resolved, _ in branches), query
                )
            else:
                opts["scoped_targets"] = None
            result = await native(ctx=source_ctx, target_uri=target, **opts)
            projections = {}
            visible_dirs = []
            for _, _, resolved, sources in branches:
                matched = {}
                if result.query_results:
                    for d in resolved.target_directories:
                        ancestor = path_key(d)
                        while ancestor.startswith(ROOT) and ancestor != ROOT:
                            if ancestor in sources:
                                matched.setdefault(ancestor, []).append(d)
                            ancestor = ancestor.rpartition("/")[0]
                for source, mounts in sources.items():
                    projections.setdefault(source, []).extend(mounts)
                    if result.query_results:
                        dirs = (
                            resolved.target_directories
                            if source == ROOT
                            else matched.get(source, ())
                        )
                        visible_dirs.extend(m.project(d) for d in dirs for m in mounts)
            projected = {}
            for category in ("memories", "resources", "skills"):
                for hit in getattr(result, category):
                    source = path_key(hit.uri)
                    while source.startswith(ROOT) and source != ROOT:
                        for mount in projections.get(source, ()):
                            visible = mount.project(hit.uri)
                            key = path_key(visible)
                            if result.query_results:
                                projected.setdefault(id(hit), []).append(key)
                            if key not in best or best[key][1].score < hit.score:
                                best[key] = (
                                    category,
                                    replace(
                                        hit,
                                        uri=visible,
                                        abstract=summary_text(hit.abstract, mount),
                                        overview=summary_text(hit.overview, mount),
                                    ),
                                )
                        source = source.rpartition("/")[0]
            for detail in result.query_results or ():
                keys = dict.fromkeys(
                    k for h in detail.matched_contexts for k in projected.get(id(h), ())
                )
                provenance.append((detail, list(dict.fromkeys(visible_dirs)), keys))

    ranked = sorted(best.values(), key=lambda pair: -pair[1].score)
    if rerank and ranked:
        candidates = ranked[: opts["limit"]]
        scores = await rerank.score(
            opts["query"],
            [h.abstract or "" for _, h in candidates],
            [h.score for _, h in candidates],
        )
        ranked = []
        for (category, hit), score, used in zip(
            candidates, scores.scores, scores.reranked, strict=True
        ):
            cutoff = threshold if threshold is not None else (rerank.threshold if used else 0)
            if score > cutoff:
                ranked.append((category, replace(hit, score=score)))
        ranked.sort(key=lambda pair: -pair[1].score)
    buckets = {"memories": [], "resources": [], "skills": []}
    for category, hit in ranked[:limit]:
        buckets[category].append(hit)
    details = [
        replace(
            detail,
            searched_directories=dirs,
            matched_contexts=[h for _, h in ranked[:limit] if path_key(h.uri) in keys],
        )
        for detail, dirs, keys in provenance
    ]
    return FindResult(**buckets, query_results=details or None)


def native_targets(ctx, target_uri):
    """Reduce an assembler bucket to the native part of its existing search scope."""
    targets = [target_uri] if isinstance(target_uri, str) else (target_uri or [])
    targets = [t for t in targets if t and t != ROOT]
    paths = targets or default_target_directories(ctx)
    visible = [p for _, p in distinct_paths(intersect(ctx.view.table, paths))]
    if not visible:
        return None
    return target_uri if visible == paths else visible
