# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Traverse visible paths in order. Never authorize the next grant speculatively."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from fnmatch import fnmatchcase
from itertools import groupby, islice

from openviking.core.namespace_policy import NamespaceProcessingMode, namespace_policy_for_uri
from openviking.service.view.model import ROOT, contains, path_key
from openviking.service.view.operations import check_options, directory, project, summary_text
from openviking_cli.exceptions import InvalidArgumentError, NotFoundError, PermissionDeniedError
from openviking_cli.utils.uri import VikingURI


async def window(jobs, run):
    tasks = [asyncio.create_task(run(job)) for job in jobs]
    try:
        return [await task for task in tasks]
    except BaseException:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        raise


WINDOW_SIZE = 8


async def batches(view, jobs, run, remaining, *, width=WINDOW_SIZE):
    """Drain each ordered window before opening another authorization range."""
    pending = iter(jobs)
    job = next(pending, None)
    while job is not None:
        room = remaining()
        if room is not None and room <= 0:
            break
        capacity = width if room is None else min(width, room)
        grant = job[0]
        batch = []
        while job is not None and len(batch) < capacity:
            if job[0] != grant and not (view.approved(grant) and view.approved(job[0])):
                break
            batch.append(job)
            job = next(pending, None)
        yield await window(batch, run)


def relative(root, path):
    return path_key(path)[len(path_key(root)) :].lstrip("/")


class MissingAbstract(str):
    pass


class SavedAbstract(str):
    """A stored summary that looks like the placeholder only after projection."""


def listing_nodes(table, root, options):
    depth = options["level_limit"] if options["recursive"] else 1
    descending = options["sort_by"] == "name" and options["sort_order"] == "desc"
    if depth == 1:
        children = table.children[path_key(root)]
        paths = ((p, 1) for p in (reversed(children) if descending else children))
    else:
        paths = table.walk(root, depth=depth, descending=descending)
    for path, level in paths:
        mount = table.mounts.get(path)
        yield (mount.grant if mount else None, path, level)


async def mapped_page(native, bound, opts, prefix="", *, display_root=None):
    from openviking.service.filesystem.service import ListingPage

    if bound.mount.native and not prefix:
        return await native(uri=bound.uri, ctx=bound.ctx, **opts)
    options = (
        opts if bound.mount.native else dict(opts, abs_limit=2**31 - 1, overview_limit=2**31 - 1)
    )
    page = await native(uri=bound.uri, ctx=bound.ctx, **options)
    rows = []
    for entry in page.entries:
        row = project(entry, bound.mount, prefix, display_root=display_root)
        if isinstance(row, dict):
            for key, limit in (("abstract", "abs_limit"), ("overview", "overview_limit")):
                if key not in row or (
                    not row.get("isDir") and (key == "overview" or bound.mount.native)
                ):
                    continue
                text = summary_text(row[key], bound.mount, opts[limit])
                if key == "abstract" and row.get("isDir"):
                    # Preserve the source distinction through projection and clipping for MCP.
                    if row[key] == f"# {entry['uri']} [Directory abstract is not ready]":
                        text = MissingAbstract(text)
                    elif row[key] == f"# {row['uri']} [Directory abstract is not ready]":
                        text = SavedAbstract(text)
                row[key] = text
        rows.append(row)
    return ListingPage(rows, page.has_more)


async def _covers_native_directory(native, ctx, uri, show_hidden):
    """Only an exhaustive set of local, same-name mounts can use the native window."""
    table = ctx.view.table
    if uri == ROOT:
        return table.original_roots and len(table.mounts) == len(VikingURI.PUBLIC_SCOPES)
    children = table.children[path_key(uri)]
    if not children or not all(
        (mount := table.mounts.get(path)) and mount.source == path and mount.grant is None
        for path in children
    ):
        return False
    # A sibling outside the view changes what an offset counts. Compare only
    # immediate names under the caller's own permissions, without summaries.
    try:
        names = await native(
            uri=uri,
            ctx=replace(ctx, view=None),
            simple=True,
            show_all_hidden=show_hidden,
            node_limit=len(children),
        )
    except (NotFoundError, PermissionDeniedError):
        return False
    return not names.has_more and {path_key(p) for p in names.entries} == set(children)


async def pages(fetch, options, limit):
    """Consume native continuations up to the visible page budget."""
    taken = 0
    while limit is None or taken < limit:
        page = await fetch(
            dict(options, offset=taken, node_limit=1000 if limit is None else limit - taken)
        )
        yield page
        if not page.has_more:
            break
        if not page.entries:
            raise InvalidArgumentError("Listing returned no progress")
        taken += len(page.entries)


async def listing(service, native, ctx, *, uri, **opts):
    from openviking.service.filesystem.service import ListingPage

    check_options(
        ctx, tags=opts["tags"], include_tags=opts["include_tags"], extra_fields=opts["extra_fields"]
    )
    table = ctx.view.table
    auto = opts.pop("auto_abstract", False)
    if uri == ROOT and table.native_root:
        return await native(uri=uri, ctx=replace(ctx, view=None), **opts)
    if table.lookup(uri):
        bound = await ctx.view.bind(uri, ctx)
        return await mapped_page(native, bound, opts, display_root=uri)

    offset, limit = opts["offset"], opts["node_limit"]
    if limit == 0:
        return ListingPage([], False)
    if limit < 0 and await _covers_native_directory(native, ctx, uri, opts["show_all_hidden"]):
        page = await native(uri=uri, ctx=replace(ctx, view=None), **opts)
        for row in page.entries:
            # Recheck even simple paths in case the directory changed since the probe.
            mount = table.lookup(row if isinstance(row, str) else row["uri"])
            if isinstance(row, dict):
                row.update(project(row, mount))
        return page

    # Merged pages use visible offsets. A negative limit consumes every
    # contributing page, including any continuations of the native roots.
    end = offset + limit if limit > 0 else None
    entries = []

    def remaining():
        return None if end is None else end - len(entries)

    simple = opts["simple"] and not opts["extra_fields"]
    want_abstract = opts["include_abstract"]
    if want_abstract is None:
        want_abstract = opts["output"] == "agent"
    want_details = want_abstract or opts["include_overview"] or opts["extra_fields"]

    async def expand(job):
        _, path, depth = job
        if path in roots:
            return roots[path], page_more
        prefix = relative(uri, path)
        row = directory(path)
        if opts["recursive"]:
            row["rel_path"] = prefix
        rows = [path if simple else row]
        bound = None
        mount = table.mounts.get(path)
        file_only = (
            auto
            and mount
            and namespace_policy_for_uri(mount.source).processing_mode
            is NamespaceProcessingMode.FILE_ONLY
        )
        if not simple and want_details and mount and not file_only:
            bound = await ctx.view.bind(path, ctx)
            storage = service._ensure_initialized()
            # Native summary loading assumes a previously authorized directory.
            await storage._ensure_access(bound.uri, bound.ctx)
            source_row = directory(bound.uri)
            if opts["recursive"]:
                source_row["rel_path"] = prefix
            details = await storage._finalize_listing_entries(
                [source_row],
                "original",
                2**31 - 1,
                opts["extra_fields"],
                opts["recursive"],
                ctx=bound.ctx,
                include_abstract=want_abstract,
                include_overview=bool(opts["include_overview"]),
                overview_limit=2**31 - 1,
            )
            rows[0] = project(details[0], bound.mount)
            for field, limit_key in (("abstract", "abs_limit"), ("overview", "overview_limit")):
                if field in rows[0]:
                    rows[0][field] = summary_text(rows[0][field], bound.mount, opts[limit_key])
        levels = opts["level_limit"]
        if (
            not opts["recursive"]
            or path not in table.mounts
            or (levels is not None and depth >= levels)
        ):
            return rows, False
        # A later sibling establishes has_more without entering this mount.
        if remaining() == 1 and path != last_path:
            return rows, True
        bound = bound or await ctx.view.bind(path, ctx)
        child_opts = dict(opts, level_limit=None if levels is None else levels - depth)
        if file_only:
            child_opts["include_abstract"] = False
        budget = None if end is None else max(1, remaining() - len(rows))
        try:
            async for page in pages(
                lambda options: mapped_page(native, bound, options, prefix), child_opts, budget
            ):
                rows.extend(page.entries)
        except NotFoundError:
            return rows, False
        return rows, page.has_more

    nodes = listing_nodes(table, uri, opts)
    roots = {}
    if uri == ROOT and table.has_native_roots:
        # Native roots may not exist yet. Keep their actual rows and subtrees.
        caller = replace(ctx, view=None)
        async for page in pages(lambda options: native(uri=uri, ctx=caller, **options), opts, end):
            for entry in page.entries:
                path = entry if isinstance(entry, str) else entry["uri"]
                roots.setdefault(table.lookup(path).target, []).append(entry)
            page_more = page.has_more
        scopes = {ROOT + s for s in VikingURI.PUBLIC_SCOPES}
        nodes = [n for n in nodes if n[1] not in scopes or n[1] in roots]
        if opts["sort_by"] == "mtime":
            # Virtual directories have no timestamp. Preserve storage's full
            # precision ordering of real roots, including ties.
            real = [(None, path, 1) for path in roots]
            virtual = [n for n in nodes if n[1] not in roots]
            nodes = real + virtual if opts["sort_order"] == "desc" else virtual + real
    if opts["recursive"]:
        nodes = list(nodes)
    else:
        # A single lookahead establishes has_more without expanding the next mount.
        size = len(table.children[path_key(uri)])
        stop = min(size, end + 1) if end is not None else size
        nodes = islice(nodes, min(size, offset), stop)
        if simple:
            # Virtual names need no I/O. Native roots already have their actual rows.
            for _, path, _ in nodes:
                if path in roots:
                    entries.extend(roots[path])
                else:
                    entries.append(path)
                if limit > 0 and len(entries) >= limit:
                    more = (
                        len(entries) > limit
                        or (path in roots and page_more)
                        or next(nodes, None) is not None
                    )
                    return ListingPage(entries[:limit], more)
            return ListingPage(entries, False)
        nodes = list(nodes)
        offset = 0
        end = limit if limit > 0 else None
    last_path = nodes[-1][1] if nodes else None
    more = False
    processed = 0
    width = WINDOW_SIZE
    if opts["recursive"] and end is not None and end <= 32:
        width = 1 if end <= 2 else 2
    async for group in batches(ctx.view, nodes, expand, remaining, width=width):
        for rows, has_more in group:
            processed += 1
            entries.extend(rows)
            if end and len(entries) >= end:
                more = has_more or len(entries) > end or processed < len(nodes)
                break
    return ListingPage(entries[offset:end], more)


def _segment_matches(segment, pattern):
    # RAGFS accepts alternatives within a path component (e.g. {work,shop}).
    left, brace, rest = pattern.partition("{")
    if brace and "}" in rest:
        choices, _, right = rest.partition("}")
        return any(fnmatchcase(segment, left + part + right) for part in choices.split(","))
    return fnmatchcase(segment, pattern)


def _patterns(pattern, prefix):
    """Advance all possible glob positions through the virtual path without recursion."""
    from openviking.storage.viking_fs._ops import _normalize_glob_path

    parts = _normalize_glob_path(pattern).split("/")
    positions = {0}
    for segment in prefix.split("/"):
        following = set()
        for i in positions:
            while i < len(parts) and parts[i] == "**":
                following.add(i)
                i += 1
                # A trailing ** matches this segment and deeper descendants, not its prefix.
                if i == len(parts):
                    following.add(i)
            if i < len(parts) and _segment_matches(segment, parts[i]):
                following.add(i + 1)
        positions = following
        if not positions:
            return
    if len(parts) in positions:
        yield ""
    for i in sorted(positions):
        if i < len(parts) and (not i or parts[i - 1] != "**" or i - 1 not in positions):
            yield "/".join(parts[i:])


async def pattern_search(service, native, ctx, *, uri, **opts):
    check_options(
        ctx,
        tags=opts["tags"],
        include_tags=opts["include_tags"],
        extra_fields=opts.get("extra_fields"),
        scopes=uri,
    )
    start = uri if isinstance(uri, str) else uri[0]
    grep = "strict" in opts
    key = "files" if opts.get("files_with_matches") else "matches"
    limit = opts["node_limit"]
    hits = {}
    stats = {}
    table = ctx.view.table
    if start == ROOT and table.original_roots and len(table.mounts) == len(VikingURI.PUBLIC_SCOPES):
        return await native(uri=uri, ctx=replace(ctx, view=None), **opts)
    one = table.lookup(start)

    def remaining():
        return limit - len(hits) if limit and limit > 0 else None

    native_dirs = None
    if not grep and start == ROOT and table.has_native_roots and not one:
        # Root scopes that do not exist in storage must not appear in a glob.
        page = await service.ls(ROOT, ctx=replace(ctx, view=None), simple=True)
        native_dirs = {path_key(p) for p in page.entries}

    def jobs():
        if one:
            paths = [start]
        elif grep:
            paths = (mount.target for mount in table.descendants(start))
        else:
            paths = (path for path, _ in table.walk(start))
        for path in paths:
            mount = one or table.mounts.get(path)
            if (
                native_dirs is not None
                and path[len(ROOT) :] in VikingURI.PUBLIC_SCOPES
                and path not in native_dirs
            ):
                continue
            prefix = relative(start, path)
            exclude = opts.get("exclude_uri")
            if exclude and contains(exclude, path):
                continue
            if grep:
                levels = opts["level_limit"]
                if prefix and levels is not None and levels >= 0:
                    levels -= len(prefix.split("/"))
                    if levels < 0:
                        continue
                translated = (
                    mount.source_uri(exclude) if exclude and contains(path, exclude) else None
                )
                yield mount.grant, path, dict(opts, level_limit=levels, exclude_uri=translated), ()
            else:
                patterns = list(_patterns(opts["pattern"], prefix)) if prefix else [opts["pattern"]]
                if patterns and not patterns[0]:
                    yield None, path, None, ()
                    patterns.pop(0)
                if mount and patterns:
                    yield mount.grant, path, dict(opts, pattern=patterns[0]), patterns[1:]

    async def run(job):
        _, path, options, suffixes = job
        if options is None:
            entry = path + "/" if opts.get("extra_fields") is None else directory(path)
            return {key: [entry]}
        bound = await ctx.view.bind(path, ctx)
        if remaining():
            # Storage applies its limit before dropping ACL-hidden rows.
            if grep and not one and await service._ensure_initialized()._acl_enabled(bound.ctx):
                options["node_limit"] = None
            else:
                options["node_limit"] = remaining()
        try:
            result = await native(uri=bound.uri, ctx=bound.ctx, **options)
            if suffixes:
                from openviking.storage.viking_fs._ops import _rel_path_sort_key

                # Each suffix needs the same top k: overlapping hits only consume
                # a slot once, after merging this mount in native traversal order.
                matches = list(result[key])
                for pattern in suffixes:
                    options["pattern"] = pattern
                    page = await native(uri=bound.uri, ctx=bound.ctx, **options)
                    matches.extend(page[key])
                matches.sort(
                    key=lambda m: _rel_path_sort_key(
                        m if isinstance(m, str) else m["uri"], bound.uri
                    )
                )
                result = {key: matches}
        except InvalidArgumentError as exc:
            if not one and exc.details.get("resource") == bound.uri:
                # Invalid patterns belong to the requested start directory.
                exc.details["resource"] = start
            raise
        except NotFoundError:
            if one:
                raise
            return {key: []}
        if bound.mount.native:
            return result
        display_root = None if grep else path
        return {
            **result,
            key: [project(e, bound.mount, display_root=display_root) for e in result[key]],
        }

    async for group in batches(ctx.view, jobs(), run, remaining):
        if one and len(group) == 1:
            return group[0]
        for result in group:
            if grep:
                stats["files_scanned"] = stats.get("files_scanned", 0) + result.get(
                    "files_scanned", 0
                )
                for flag in ("limit_reached", "candidate_limit_reached", "notice"):
                    if flag in result:
                        stats[flag] = stats.get(flag) or result[flag]
            for entry in result[key]:
                identity = (
                    path_key(entry)
                    if isinstance(entry, str)
                    else (path_key(entry["uri"]), entry.get("line"))
                )
                hits.setdefault(identity, entry)
    page = list(hits.values())[: limit if limit and limit > 0 else None]
    if grep:
        if not stats and (limit is None or limit > 0):
            from openviking.pyagfs import compile_grep_pattern
            from openviking.server.error_mapping import map_exception

            # No source was visited. Validate the expression like the local
            # line matcher, which groups each pattern before compilation.
            try:
                await asyncio.to_thread(
                    compile_grep_pattern, f"(?:{opts['pattern']})", opts["case_insensitive"]
                )
            except ValueError as exc:
                raise map_exception(exc, resource=start, resource_type="file") from exc
        stats.setdefault("files_scanned", 0)
        if key == "matches":
            stats["match_count"] = len(page)
        if limit and limit > 0 and len(page) >= limit:
            stats["limit_reached"] = True
    return {key: page, "count": len(page), **stats}


def read_groups(ctx, uris):
    """Group consecutive reads without authorizing a later source user during planning."""
    from openviking_cli.exceptions import PermissionDeniedError

    if getattr(ctx, "view", None) is None:
        yield range(len(uris))
        return

    def jobs():
        for index, uri in enumerate(uris):
            try:
                mount = ctx.view.table.lookup(uri) if uri is not None else None
            except PermissionDeniedError:
                # The per-item read renders individual errors alongside successful reads.
                mount = None
            yield mount.grant if mount else None, index

    for _, group in groupby(jobs(), key=lambda job: job[0]):
        while indices := [index for _, index in islice(group, WINDOW_SIZE)]:
            yield indices


async def read_window(ctx, indices, run):
    if getattr(ctx, "view", None) is None:
        return await asyncio.gather(*(run(i) for i in indices))
    return await window(indices, run)


async def read_batch(ctx, uris, run):
    results = []
    for indices in read_groups(ctx, uris):
        results.extend(await read_window(ctx, indices, run))
    return results
