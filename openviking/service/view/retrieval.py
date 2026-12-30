# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Resolve query scopes before native retrieval, then rank distinct visible URIs."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from functools import partial

from openviking.core.namespace import canonical_user_root
from openviking.core.namespace_policy import is_file_only_namespace
from openviking.core.retrieval_targets import (
    ReaderDirectories,
    default_target_directories,
    resolve_retrieval_targets,
)
from openviking.models.embedder.base import embedder_supports_multimodal
from openviking.server.identity import Role
from openviking.service.view.model import ROOT, contains, parent, path_key
from openviking.service.view.operations import check_options, summary, summary_text
from openviking.service.view.traversal import WINDOW_SIZE
from openviking.storage.abstract_overview import is_abstract_overview_uri
from openviking.storage.viking_fs._base import is_filter_only_query
from openviking.utils.image_search import is_viking_uri
from openviking.utils.search_filters import merge_context_type_filter
from openviking_cli.exceptions import (
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
)
from openviking_cli.retrieve import ContextType, FindResult


async def window(jobs, run):
    """Run a few jobs at a time. The first that fails, in order, cancels the rest."""
    results, jobs = [], list(jobs)
    for start in range(0, len(jobs), WINDOW_SIZE):
        tasks = [asyncio.create_task(run(job)) for job in jobs[start : start + WINDOW_SIZE]]
        try:
            results += [await task for task in tasks]
        except BaseException:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            raise
    return results


def distinct_paths(routes):
    """Keep the first request spelling of each visible directory."""
    seen = {}
    for mount, path in routes:
        seen.setdefault(path_key(path), (mount, path))
    return seen.values()


def scopes(ctx, targets):
    """Yield every (mount, path) to search. A path never covers the mounts inside it."""
    table = ctx.view.table
    for path in targets:
        if path != ROOT and (mount := table.lookup(path)):
            yield mount, path
    for path in targets:
        for mount in table.descendants(path):
            # Files without a search index are skipped unless the request names them.
            if not is_file_only_namespace(mount.source):
                yield mount, mount.target


def search_targets(ctx, target_uri):
    """Return the directories to search and whether they are the native defaults.

    Naming viking:// searches whatever the view mounts. Naming nothing searches the
    mounted part of the native defaults, which can be empty.
    """
    given = [target_uri] if isinstance(target_uri, str) else (target_uri or [])
    given = [uri for uri in given if uri]
    named = [uri for uri in given if uri != "/" and path_key(uri) != ROOT]
    if len(named) < len(given):
        # viking:// includes every mounted directory, but not a named one that is not mounted.
        for uri in named:
            ctx.view.table.lookup(uri)
        return [ROOT], False
    if given:
        return given, False
    defaults = default_target_directories(ctx)
    if not defaults:
        return [ROOT], False
    return ctx.view.table.mounted(defaults), ctx.view.covers(*defaults)


async def source_images(service, native, ctx, *, image_url):
    """Read every viking:// image at its source and as its source user."""
    images = []
    for uri in image_url if isinstance(image_url, list) else [image_url]:
        reader = replace(ctx, view=None)
        if uri and is_viking_uri(uri):
            bound = await ctx.view.bind(uri, ctx)
            uri, reader = bound.uri, bound.ctx
        images.append(await native(uri, reader))
    return images if isinstance(image_url, list) else images[0]


async def retrieve(service, native, ctx, *, target_uri, **opts):
    check_options(ctx, filter=opts["filter"])
    opts["embed"] = ctx.view.embed
    targets, full_default = search_targets(ctx, target_uri)
    table = ctx.view.table
    paths = distinct_paths(scopes(ctx, targets))
    paths = [(m, p) for m, p in paths if m.grant is None or m.grant not in ctx.view.skipped]
    fs = service._ensure_initialized()
    if opts["image_url"]:
        opts["image_url"] = await service._resolve_image_url(opts["image_url"], ctx)
    if not paths:
        from openviking.service.search.service import _validate_query

        # An empty result must not hide a request that the native search rejects.
        search = "session" in opts
        _validate_query(opts["query"], opts["image_url"], None if search else opts["filter"])
        if opts["search_as_item"]:
            await fs._get_vector_store().require_item_support(ctx)
        elif search and opts["search_type"] == "keywords":
            await service.ensure_keywords_search_supported(ctx)
        if opts["image_url"] and not await embedder_supports_multimodal(fs._get_embedder(ctx)):
            raise InvalidArgumentError("Image search requires a multimodal embedding model.")
        return FindResult(memories=[], resources=[], skills=[])
    hidden = {
        path: [m.target for m in table.descendants(path) if not m.in_place]
        for mount, path in paths
        if mount.in_place
    }
    # The directory the request names first describes it to the planner. A default does not.
    named = resolve_retrieval_targets(target_uri, replace(ctx, view=None))
    if opts["image_url"] and not (named.first_explicit_directory or opts["search_as_item"]):
        from openviking.retrieve.hierarchical_retriever import _has_context_type_filter

        # An image searches resources unless the request names a directory or a type.
        if not _has_context_type_filter(opts["filter"]):
            opts["filter"] = merge_context_type_filter(opts["filter"], ContextType.RESOURCE)
    if (
        all(m.in_place for m, _ in paths)
        and not any(hidden.values())
        and all(path != ROOT and table.lookup(path) for path in targets)
        and (full_default or named.first_explicit_directory or not opts.get("session"))
    ):
        # An empty target means every default, so name the mounted ones unless all of them are.
        target_uri = "" if full_default else targets
        return await native(ctx=replace(ctx, view=None), target_uri=target_uri, **opts)
    # Every range participates in ranking. Validate each reader independently
    # before any index call, including when the same reader has many aliases.
    readers = {}
    for mount, path in paths:
        # A moved directory may show what an inner mount hides at the original path.
        readers.setdefault((mount.grant, mount.in_place), []).append((mount, path))

    async def acl_enabled(reader):
        return await ctx.view.once(reader.account_id, fs._acl_enabled, reader)

    def source_of(mount, path):
        source = mount.source_uri(path)
        return canonical_user_root(ctx) if source == ROOT + "user" else source

    own = replace(ctx, view=None)
    if own.role == Role.GLOBAL and (mine := [source_of(m, p) for m, p in paths if not m.grant]):
        # Authorize the owner's directories together, so a denied one is left out as without a view.
        own = fs.authorize_read(own, resolve_retrieval_targets(mine, own).target_directories)

    async def guard(accounts, call, *args, **kwargs):
        """Let recall retry without other accounts that fail. An explicit search reports it."""
        try:
            return await call(*args, **kwargs)
        except Exception as exc:
            failed = {g for g, _ in readers if g and g.admin and g.account in accounts}
            # The first account embeds for all of them. If only that failed, keep the others.
            alone = accounts[0] == ctx.account_id and exc in ctx.view._vector_errors.values()
            if not (alone or failed & ctx.view.skipped or isinstance(exc, InvalidArgumentError)):
                ctx.view.skipped.update(failed)
            raise

    async def prepare(routes):
        mount, path = routes[0]
        sources = {}
        try:
            source_ctx = (await ctx.view.bind(path, ctx)).ctx if mount.grant else own
            for mount, path in routes:
                sources.setdefault(path_key(source_of(mount, path)), []).append(mount)
            target = list(sources)
            if full_default and all(m.in_place for m, _ in routes):
                target = ""
            directories = resolve_retrieval_targets(target, source_ctx).target_directories
            if source_ctx.data_access:
                allowed = source_ctx.data_access.effective_targets
                directories = [d for d in allowed if any(contains(s, d) for s in sources)]
            acl = await acl_enabled(source_ctx)
            await fs._ensure_retrieval_scope(directories, source_ctx, acl_enabled=acl)
        except Exception as exc:
            refused = isinstance(exc, (PermissionDeniedError, NotFoundError))
            failed = mount.grant and mount.grant.admin and not isinstance(exc, InvalidArgumentError)
            if failed or (refused and mount.grant):
                ctx.view.skipped.add(mount.grant)
            raise
        inside = [uri for _, path in routes for uri in hidden.get(path, ())]
        return source_ctx, target, directories, sources, inside

    await ctx.view.preload_source_users(grant for grant, _ in readers)
    prepared = await window(readers.values(), prepare)
    accounts = {}
    for branch in prepared:
        source_ctx, target, directories = branch[:3]
        # A search checks its hits against one policy, so a reader with a policy searches alone.
        key = source_ctx.account_id, bool(opts["image_url"] and not target), source_ctx.data_access
        if directories:
            accounts.setdefault(key, []).append(branch)

    # Accounts can share a query only if vector scores rank all their rows alike.
    mergeable = (
        len({account for account, *_ in accounts}) > 1
        and opts["search_type"] == "semantic"
        and not opts["search_as_item"]
        and not opts["events_time_decay_protection"]
        and not is_filter_only_query(opts["query"], opts["image_url"])
    )
    # Reranking asks for more candidates below, so check the limit of the request here.
    names = "query search_type image_url limit args search_as_item events_time_decay_protection"
    opts["args"] = service._validate_options(**{name: opts[name] for name in names.split()})
    rerank = None
    limit = opts["limit"]
    if "session" in opts and not opts["image_url"] and not opts["search_as_item"]:
        rerank = service.reranker()
    if rerank:
        from openviking.retrieve.hierarchical_retriever import HierarchicalRetriever

        opts["limit"] = limit * HierarchicalRetriever.RERANK_CANDIDATE_MULTIPLIER
        threshold = opts["score_threshold"]
        opts["score_threshold"] = float("-inf")

    async def execute(queries, query_plan):
        # Each rewritten query keeps its own candidates, rerank and limit, as without a view.
        best = [{} for _ in queries]
        details = [None for _ in queries]
        searched = []
        store, groups = fs._get_vector_store(), {}
        for key, branches in accounts.items():
            shared = None
            if mergeable and all(reader.role != Role.GLOBAL for reader, *_ in branches):
                read = store.shared_query_key
                shared = await guard(key[:1], ctx.view.once, key[0], read, key[0])
            groups.setdefault((shared, None if shared else key[0], *key[1:]), []).append(key)
        calls, answers = [], {}
        for keys in groups.values():
            branches = [branch for key in keys for branch in accounts[key]]
            source_ctx, target, _, _, inside = branches[0]
            directories = tuple(
                # Without an explicit target the reader's own defaults still apply.
                (c, paths, inside)
                for c, _, paths, _, inside in branches
            )
            combined = len(branches) > 1 or rerank or any(queries) or inside
            acl = {reader.account_id: await acl_enabled(reader) for reader, *_ in branches}
            names = [key[0] for key in keys]
            options = dict(opts, ctx=source_ctx, target_uri=target)
            options["embed"] = partial(guard, names[:1], opts["embed"])
            for query in queries:
                scope = ReaderDirectories(directories, acl, query) if combined else None
                options["reader_directories"] = scope
                calls.append(partial(guard, names, native, **options))
        # Queries run side by side. The first account that fails decides the error.
        results = await window(calls, lambda call: call())
        for place, keys in enumerate(groups.values()):
            found = results[place * len(queries) : (place + 1) * len(queries)]
            answers.update(dict.fromkeys(keys, found))
        # Accounts can use equal URIs, so each one's hits go through its own mounts.
        for key, branches in accounts.items():
            traced = any(result.query_results for result in answers[key])
            projections = {}
            for _, _, directories, sources, _ in branches:
                matched = {}
                if traced:
                    for d in directories:
                        ancestor = path_key(d)
                        while ancestor.startswith(ROOT) and ancestor != ROOT:
                            if ancestor in sources:
                                matched.setdefault(ancestor, []).append(d)
                            ancestor = ancestor.rpartition("/")[0]
                for source, mounts in sources.items():
                    projections.setdefault(source, []).extend(mounts)
                    if traced:
                        dirs = matched.get(source, ())
                        searched.extend(m.project(d) for d in dirs for m in mounts)
            for index, result in enumerate(answers[key]):
                for detail in result.query_results or ():
                    details[index] = details[index] or detail
                for category in ("memories", "resources", "skills"):
                    for hit in getattr(result, category):
                        if hit.account_id not in (None, key[0]):
                            continue
                        source = path_key(hit.uri)
                        while source.startswith(ROOT) and source != ROOT:
                            for mount in projections.get(source, ()):
                                if mount.in_place and table.hides(mount, hit.uri):
                                    continue
                                visible = mount.project(hit.uri)
                                base = visible if hit.level < 2 else None
                                if base and is_abstract_overview_uri(visible):
                                    base = parent(visible)
                                known = best[index].get(path_key(visible))
                                if known is None or known[1].score < hit.score:
                                    best[index][path_key(visible)] = (
                                        category,
                                        replace(
                                            hit,
                                            uri=visible,
                                            abstract=summary_text(hit.abstract, mount, table, base),
                                            overview=summary_text(hit.overview, mount, table, base),
                                            account_id=None,
                                        ),
                                    )
                            source = source.rpartition("/")[0]

        async def rank(index):
            ranked = sorted(best[index].values(), key=lambda pair: -pair[1].score)
            if not rerank or not ranked:
                return ranked[:limit]
            candidates = ranked[: opts["limit"]]
            scores = await rerank.score(
                queries[index].query if queries[index] else opts["query"],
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
            return sorted(ranked, key=lambda pair: -pair[1].score)[:limit]

        buckets = {"memories": [], "resources": [], "skills": []}
        order = {path_key(path): place for place, (_, path) in enumerate(paths)}
        searched = sorted(
            dict.fromkeys(searched), key=lambda uri: order.get(path_key(uri), len(order))
        )
        for index, ranked in enumerate(await window(range(len(queries)), rank)):
            if not ctx.view.recalling:
                ranked = [
                    (kind, replace(h, abstract="", overview="") if table.unnamed(h.uri) else h)
                    for kind, h in ranked
                ]
            for category, hit in ranked:
                buckets[category].append(hit)
            if details[index]:
                details[index] = replace(
                    details[index],
                    searched_directories=searched,
                    matched_contexts=[hit for _, hit in ranked],
                )
        return FindResult(
            **buckets, query_plan=query_plan, query_results=list(filter(None, details)) or None
        )

    if (
        opts.get("session") is None
        or not service.is_intent_enabled()
        or opts["image_url"]
        or opts["search_as_item"]
    ):
        return await execute([None], None)

    async def describe(uri, **_):
        return await summary(service, fs.abstract, ctx, uri=uri)

    # As without a view, the owner's planner rewrites the owner's query once.
    planning = dict(opts, execute=execute, read_abstract=describe)
    opts["session"] = None
    owner = replace(ctx, view=None)
    return await native(ctx=owner, target_uri=target_uri, **planning)


def recall_targets(ctx, target_uri):
    """Keep the mounted part of a recall scope and add the same memories of subscribed users."""
    targets = [target_uri] if isinstance(target_uri, str) else target_uri
    root = canonical_user_root(ctx)
    visible = ctx.view.table.mounted(targets)
    for target in targets:
        if not contains(f"{root}/memories", target):
            continue
        for mount in ctx.view.table.mounts.values():
            if mount.grant is None or mount.grant.admin:
                continue
            source = f"viking://user/{mount.grant.user}{path_key(target)[len(root) :]}"
            if contains(mount.source, source):
                visible.append(mount.target + source[len(mount.source) :])
            elif contains(source, mount.source):
                visible.append(mount.target)
    return list(dict.fromkeys(visible))
