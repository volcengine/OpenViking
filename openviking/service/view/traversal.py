# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Traverse visible paths in order. A source is read only after its grant was checked."""

from __future__ import annotations

import asyncio
import re
from contextlib import aclosing
from dataclasses import replace
from fnmatch import fnmatchcase
from functools import cached_property
from itertools import islice, takewhile

from openviking.core.namespace_policy import NamespaceProcessingMode, namespace_policy_for_uri
from openviking.service.view.model import ROOT, contains, parent, path_key
from openviking.service.view.operations import (
    check_options,
    directory,
    project,
    summary_text,
)
from openviking.storage.abstract_overview import is_abstract_overview_uri
from openviking_cli.exceptions import InvalidArgumentError, NotFoundError, PermissionDeniedError
from openviking_cli.utils.uri import VikingURI

WINDOW_SIZE = 8
# Source users read with one query, ahead of the windows that need them.
PRELOAD_SIZE = 64


async def batches(view, jobs, run, remaining, *, stop=None):
    """Run ordered windows of jobs and yield each result in order.

    A limited search starts with one job and doubles: the first may already fill the page.
    A job whose source is not approved runs alone, so it fails only if its turn comes.
    """
    width = 1 if stop or remaining() is not None else WINDOW_SIZE
    pending, queue = iter(jobs), []

    def done():
        room = remaining()
        return not queue or room is not None and room <= 0 or stop and stop(queue[0])

    while True:
        room = remaining()
        capacity = width if room is None else min(width, room)
        if len(queue) < capacity:
            queue += islice(pending, PRELOAD_SIZE if width > 1 else 1)
        if done():
            return
        if width > 1:
            await view.preload_source_users(job[0] for job in queue)
        size = 1
        for job in queue[1:capacity]:
            known = job[0] == queue[0][0] or view.approved(queue[0][0]) and view.approved(job[0])
            if not known or stop and stop(job):
                break
            size += 1
        tasks = [asyncio.create_task(run(job)) for job in queue[:size]]
        try:
            for task in tasks:
                # The results so far may be enough. Then a later job must not fail the request.
                if done():
                    return
                result = await task
                queue.pop(0)
                yield result
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
        width = min(width * 2, WINDOW_SIZE)


def relative(root, path):
    return path_key(path)[len(path_key(root)) :].lstrip("/")


def view_directory(uri, fields):
    """A directory that only the view defines, so it has no index record."""
    return {**directory(uri), **({"metadata": {}} if "metadata" in fields else {})}


def project_row(entry, mount, table, opts, *, display_root=None):
    """Project one finished listing row, clipping its summaries after projection."""
    row = project(entry, mount, display_root=display_root)
    if not isinstance(row, dict):
        return row
    for key, limit in (("abstract", "abs_limit"), ("overview", "overview_limit")):
        if key not in row or (not row.get("isDir") and key == "overview"):
            continue
        if table.unnamed(row["uri"]):
            row[key] = ""
        else:
            base = row["uri"] if row.get("isDir") else None
            row[key] = summary_text(row[key], mount, table, base, opts[limit])
    return row


class _MergedListing:
    """Walk one directory in native order, replacing the paths that inner mounts provide.

    Rows are (mount, source row, visible path). A row without a source is a directory
    that only the view defines, or the root of a mount.
    """

    def __init__(self, native, stat, ctx, root, options, need):
        self.native, self.stat, self.ctx, self.table = native, stat, ctx, ctx.view.table
        self.root, self.need = root, need
        self.found = 0
        self.levels = options["level_limit"] if options["recursive"] else 1
        self.recursive = options["recursive"]
        self.by_time = options["sort_by"] == "mtime"
        self.descending = options["sort_order"] == "desc" and options["sort_by"] is not None
        # Summaries are loaded later, for the selected rows only.
        self.options = dict(
            options,
            simple=False,
            output="original",
            extra_fields=None,
            include_abstract=False,
            include_overview=False,
        )
        self.tasks = {}
        # Directories that are certain to produce a row, so has_more needs no further read.
        whole = self.root == ROOT and self.ctx.view.covers(ROOT)
        self.waiting = {
            path
            for path, _ in self.table.walk(self.root, depth=self.levels)
            if not (whole and path in self.table.mounts and self.table.mounts[path].in_place)
        }

    async def rows(self):
        out = []
        try:
            async with aclosing(self._walk(self.root)) as walk:
                async for row in walk:
                    out.append(row)
                    self.found = len(out)
                    self.waiting.discard(row[2])
                    if self.need is not None and self.found >= self.need:
                        break
        finally:
            for task in self.tasks.values():
                task.cancel()
            await asyncio.gather(*self.tasks.values(), return_exceptions=True)
        return out

    def _depth(self, path):
        return relative(self.root, path).count("/") + 1

    def _in_range(self, path):
        return self.levels is None or self._depth(path) <= self.levels

    def _key(self, path):
        name = path.rsplit("/", 1)[-1]
        return name.lower(), name

    def _replaces(self, path, row):
        """Whether a mount hides the entry stored at its path."""
        inner = self.table.mounts.get(path)
        if inner and not inner.in_place:
            return True
        return path in self.table.children and not row.get("isDir")

    def _precedes(self, path, row):
        """Whether a view directory sorts before a native sibling. It has no timestamp."""
        if not row.get("isDir"):
            return True
        if self.by_time:
            return not self.descending
        ours, theirs = self._key(path), self._key(row["name"])
        return ours > theirs if self.descending else ours < theirs

    async def _exists(self, path):
        try:
            row = await self.stat(path, ctx=replace(self.ctx, view=None))
        except (NotFoundError, PermissionDeniedError):
            return False
        return row["isDir"]

    async def _added(self, parent, native):
        """Directories that mounts add below one directory, in listing order."""
        paths = [p for p in self.table.children.get(parent, ()) if self._in_range(p)]
        if native:
            # Storage already lists the owner's directories, unless they only exist as parents.
            paths = [
                p
                for p in paths
                if p not in self.table.mounts
                or not self.table.mounts[p].in_place
                or p in self.table.children
            ]
            if self.by_time:
                # Position by name finds a stored directory in passing. A timestamp does not.
                paths = [
                    p
                    for p in paths
                    if self._replaces(p, {"isDir": True}) or not await self._exists(p)
                ]
        return sorted(paths, key=self._key, reverse=self.descending and not self.by_time)

    @cached_property
    def _leaves(self):
        """The mounts without others inside, in the order in which a walk by name reaches them."""
        leaves = [
            m
            for m in self.table.descendants(self.root)
            if m.target not in self.table.children and self._in_range(m.target)
        ]
        leaves.sort(
            key=lambda m: [self._key(name) for name in m.target.split("/")],
            reverse=self.descending and not self.by_time,
        )
        return leaves, {m.target: place for place, m in enumerate(leaves)}

    async def _first(self, path):
        """Open several inner mounts at once, without speculating on an unchecked grant."""
        if path not in self.tasks:
            view = self.ctx.view
            grant = self.table.mounts[path].grant
            leaves, places = self._leaves
            ahead = leaves[places[path] :][:PRELOAD_SIZE]
            waiting = [m for m in ahead if m.target not in self.tasks]
            size = WINDOW_SIZE if self.need is None or self.need > 32 else 1
            if size > 1 or self.tasks:
                await view.preload_source_users(m.grant for m in waiting)
            known = takewhile(
                lambda m: m.grant == grant or view.approved(grant) and view.approved(m.grant),
                waiting,
            )
            for mount in islice(known, size):
                self.tasks[mount.target] = asyncio.create_task(self._page(mount.target, 0))
        return await self.tasks[path]

    async def _page(self, path, offset):
        levels = self.levels
        if self.recursive and levels is not None and path != self.root:
            levels -= self._depth(path)
        limit = 1000 if self.need is None else max(1, self.need - self.found)
        if offset:
            # Every page skips from the start again and scans at least 256 entries.
            limit = max(limit, 256, min(offset, 4096))
        try:
            if path == ROOT:
                source, ctx = ROOT, replace(self.ctx, view=None)
            else:
                bound = await self.ctx.view.bind(path, self.ctx)
                source, ctx = bound.uri, bound.ctx
            return await self.native(
                uri=source,
                ctx=ctx,
                **dict(self.options, level_limit=levels, offset=offset, node_limit=limit),
            )
        except NotFoundError:
            return None

    async def _native(self, path):
        inner = path in self.table.mounts and path not in self.table.children
        page = await (self._first(path) if inner else self._page(path, 0))
        offset = 0
        while page:
            for row in page.entries:
                yield row
            if not page.has_more:
                return
            if not page.entries:
                raise InvalidArgumentError("Listing returned no progress")
            offset += len(page.entries)
            page = await self._page(path, offset)

    async def _add(self, path):
        yield self.table.mounts.get(path), None, path
        if self.need and self.found == self.need - 1 and self.waiting:
            yield None, None, path
            return
        if self.recursive and self._in_range(path + "/x"):
            async with aclosing(self._walk(path)) as walk:
                async for row in walk:
                    yield row

    async def _walk(self, path):
        mount = None if path == ROOT else self.table.lookup(path)
        native = bool(mount) or (path == ROOT and self.ctx.view.covers(ROOT))
        added = {path: await self._added(path, native)}
        opened, hidden = [path], None
        if native:
            async with aclosing(self._native(path)) as rows:
                async for row in rows:
                    owner = mount or self.table.lookup(row["uri"])
                    visible = path_key(owner.project(row["uri"]))
                    # Listing a file returns the file itself. Here it hides behind a view directory.
                    if visible == path or (hidden and contains(hidden, visible)):
                        continue
                    above = parent(visible)
                    while opened[-1] != above and not contains(opened[-1], above):
                        for child in added.pop(opened.pop()):
                            async for item in self._add(child):
                                yield item
                    if self._replaces(visible, row):
                        hidden = visible
                        continue
                    siblings = added.get(above, [])
                    while siblings and siblings[0] != visible and self._precedes(siblings[0], row):
                        async for item in self._add(siblings.pop(0)):
                            yield item
                    if visible in siblings:
                        siblings.remove(visible)
                    yield owner, row, visible
                    if self.recursive and row.get("isDir") and visible in self.table.children:
                        opened.append(visible)
                        added[visible] = await self._added(visible, native)
        while opened:
            for child in added.pop(opened.pop()):
                async for item in self._add(child):
                    yield item


async def listing(service, native, ctx, *, uri, **opts):
    from openviking.service.filesystem.service import ListingPage

    check_options(
        ctx, tags=opts["tags"], include_tags=opts["include_tags"], extra_fields=opts["extra_fields"]
    )
    table = ctx.view.table
    auto = opts.pop("auto_abstract", False)
    root = path_key(uri)
    if root == ROOT and ctx.view.whole:
        return await native(uri=uri, ctx=replace(ctx, view=None), **opts)
    if root not in table.children:
        bound = await ctx.view.bind(uri, ctx)
        if bound.mount.native:
            return await native(uri=bound.uri, ctx=bound.ctx, **opts)
        options = dict(opts, abs_limit=2**31 - 1, overview_limit=2**31 - 1)
        page = await native(uri=bound.uri, ctx=bound.ctx, **options)
        rows = [project_row(e, bound.mount, table, opts, display_root=uri) for e in page.entries]
        return ListingPage(rows, page.has_more)
    offset, limit = opts["offset"], opts["node_limit"]
    if limit == 0:
        return ListingPage([], False)

    # One extra row establishes has_more. Order, offset and limit apply to the merged rows.
    end = offset + limit if limit > 0 else None
    rows = await _MergedListing(native, service.stat, ctx, root, opts, end and end + 1).rows()
    more = end is not None and len(rows) > end
    rows = rows[offset:end]
    if opts["simple"] and not opts["extra_fields"]:
        return ListingPage([visible for _, _, visible in rows], more)

    fields = opts["extra_fields"] or ()
    want_abstract, want_overview = opts["include_abstract"], opts["include_overview"]
    if want_abstract is None:
        want_abstract = opts["output"] == "agent" or "abstract" in fields
    if want_overview is None:
        want_overview = "overview" in fields
    details = want_abstract or want_overview or fields
    storage = service._ensure_initialized()
    result = [None] * len(rows)

    def jobs():
        groups = {}
        for index, (mount, row, visible) in enumerate(rows):
            if row is None:
                result[index] = view_directory(visible, fields)
                if opts["recursive"]:
                    result[index]["rel_path"] = relative(root, visible)
                if not (mount and details):
                    continue
            groups.setdefault((mount, row is None), []).append(index)
        for (mount, is_root), indexes in groups.items():
            yield mount.grant, mount, is_root, indexes

    async def finish(job):
        _, mount, is_root, indexes = job
        file_only = (
            namespace_policy_for_uri(mount.source).processing_mode
            is NamespaceProcessingMode.FILE_ONLY
        )
        if is_root and file_only:
            return
        bound = await ctx.view.bind(mount.target, ctx)
        entries = [directory(mount.source) if is_root else dict(rows[i][1]) for i in indexes]
        if is_root:
            # Loading summaries assumes a previously authorized directory.
            await storage._ensure_access(bound.uri, bound.ctx)
        entries = await service._attach_tags(
            entries, bound.ctx, include_tags=False, include_metadata="metadata" in fields
        )
        entries = await storage._finalize_listing_entries(
            entries,
            "original" if is_root else opts["output"],
            2**31 - 1,
            opts["extra_fields"],
            opts["recursive"] and not is_root,
            ctx=bound.ctx,
            include_abstract=want_abstract and not (auto and file_only),
            include_overview=want_overview and not file_only,
            overview_limit=2**31 - 1,
        )
        for index, entry in zip(indexes, entries, strict=True):
            row = project_row(entry, mount, table, opts)
            if opts["recursive"]:
                row["rel_path"] = relative(root, rows[index][2])
            result[index] = row

    async for _ in batches(ctx.view, jobs(), finish, lambda: None):
        pass
    return ListingPage(result, more)


_GLOB_TOKEN = re.compile(r"\\(.)|\[([!^]|(?![!^]))(\][^\]]*|[^\]]+)\]|(.)", re.DOTALL)


def _check_glob(pattern):
    """Reject what RAGFS cannot parse, also in a part that no mount is asked about."""
    depth = bad = 0
    for _, _, chars, token in _GLOB_TOKEN.findall(pattern):
        depth += (token == "{") - (token == "}")
        ranges = re.findall(r"(.)((?:-.)+)", chars, re.DOTALL)
        bad |= depth < 0 or token in ("[", "\\") or any(min(e[1::2]) < s for s, e in ranges)
    if bad or depth:
        raise InvalidArgumentError(f"invalid glob pattern: error parsing glob '{pattern}'")


def _segment_matches(segment, pattern):
    """Match one path component like RAGFS, whose braces can repeat and nest."""
    # RAGFS compares bytes. Follow all reachable offsets at once, so nothing backtracks.
    segment, pattern = (text.encode().decode("latin-1") for text in (segment, pattern))
    here, groups, last = {0}, [], ""
    for escaped, negated, chars, token in _GLOB_TOKEN.findall(pattern):
        if token == "{":
            groups.append((here, [], last))
        elif token and token in ",}" and groups:
            start, ends, before = groups[-1]
            if last not in ("{", ","):  # RAGFS ignores an empty alternative.
                ends.append(here)
            here = start if token == "," or not ends else set().union(*ends)
            if token == "}":
                groups.pop()
                token = token if ends else before
        elif token == "*":
            here = {end for start in here for end in range(start, len(segment) + 1)}
        else:
            one = f"[{negated and '!'}{chars}]" if chars else token
            here = {i for i in here if i < len(segment)}
            here = {i + 1 for i in here if escaped == segment[i] or fnmatchcase(segment[i], one)}
        last = token
    if groups:
        raise InvalidArgumentError("Braces must close within one part of a glob path in a view")
    return len(segment) in here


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


def entry_uri(entry):
    return entry if isinstance(entry, str) else entry["uri"]


async def pattern_search(service, native, ctx, *, uri, **opts):
    from openviking.storage.viking_fs._ops import _rel_path_sort_key

    check_options(
        ctx,
        tags=opts["tags"],
        include_tags=opts["include_tags"],
        extra_fields=opts.get("extra_fields"),
    )
    scopes = [uri] if isinstance(uri, str) else list(dict.fromkeys(uri))
    many = len(scopes) != 1
    start = scopes[0] if scopes else ROOT
    grep = "strict" in opts
    key = "files" if opts.get("files_with_matches") else "matches"
    limit = opts["node_limit"]
    hits = {}
    stats = {}
    table = ctx.view.table
    mounts = [table.lookup(scope) for scope in scopes]

    def lists_covered(path):
        """Whether a file is a generated summary of a directory that has mounts inside."""
        above = parent(path_key(path))
        return grep and is_abstract_overview_uri(path) and above in table.children

    own = ctx.view.covers(*scopes, write=True) and all(map(ctx.view.plain, scopes))
    own = own and not any(map(lists_covered, scopes))
    if (many and own) or (ctx.view.whole and (many or path_key(start) == ROOT)):
        return await native(uri=uri, ctx=replace(ctx, view=None), **opts)
    top = mounts[0]
    one = top if not many and path_key(start) not in table.children else None
    if not (grep or one):
        _check_glob(opts["pattern"])

    def remaining():
        return limit - len(hits) if limit and limit > 0 else None

    native_dirs = None
    if not (grep or many) and path_key(start) == ROOT and ctx.view.covers(ROOT):
        # Root scopes that do not exist in storage must not appear in a glob.
        page = await service.ls(ROOT, ctx=replace(ctx, view=None), simple=True)
        native_dirs = {path_key(p) for p in page.entries}

    def jobs(path):
        """Searches of one mount and of the directory name the view gives it."""
        mount = one or table.mounts.get(path) or (top if path == start else None)
        if native_dirs is not None and path[len(ROOT) :] in VikingURI.PUBLIC_SCOPES:
            if path not in native_dirs and path not in table.children:
                return
        prefix = relative(start, path)
        exclude = opts.get("exclude_uri")
        if exclude and contains(exclude, path):
            return
        if grep:
            levels = opts["level_limit"]
            if prefix and levels is not None and levels >= 0:
                levels -= len(prefix.split("/"))
                if levels < 0:
                    return
            if mount:
                hides = exclude and contains(path, exclude) and table.lookup(exclude) is mount
                translated = mount.source_uri(exclude) if hides else None
                yield mount, path, dict(opts, level_limit=levels, exclude_uri=translated), ()
            return
        patterns = list(_patterns(opts["pattern"], prefix)) if prefix else [opts["pattern"]]
        if patterns and not patterns[0]:
            yield None, path, None, ()
            patterns.pop(0)
        if mount and patterns:
            yield mount, path, dict(opts, pattern=patterns[0]), patterns[1:]

    def clusters():
        """Group a directory's glob with the mounts inside it: their results interleave."""
        paths = [start] if top else []
        if not one:
            paths += [path for path, _ in table.walk(start)]
        while paths:
            group = [paths.pop(0)]
            if not grep and (top or group[0] in table.mounts):
                while paths and contains(group[0], paths[0]):
                    group.append(paths.pop(0))
            parts = [job for path in group for job in jobs(path)]
            if len(group) == 1:
                yield from ((job[0].grant if job[0] else None, [job]) for job in parts)
            elif parts:
                yield None, parts

    async def search(job):
        mount, path, options, suffixes = job
        if options is None:
            fields = opts.get("extra_fields")
            if fields is None:
                return {key: [path + "/"]}
            if "metadata" not in fields or path not in table.mounts:
                return {key: [view_directory(path, fields)]}
            bound = await ctx.view.bind(path, ctx)
            await service._ensure_initialized()._ensure_access(bound.uri, bound.ctx)
            rows = await service._attach_tags(
                [directory(bound.uri)], bound.ctx, include_tags=False, include_metadata=True
            )
            return {key: [project(row, bound.mount) for row in rows]}
        bound = await ctx.view.bind(path, ctx)
        if remaining():
            # Storage applies its limit before dropping ACL-hidden rows.
            if grep and not one and await service._ensure_initialized()._acl_enabled(bound.ctx):
                options["node_limit"] = None
            else:
                options["node_limit"] = remaining()
        inner = path_key(path) in table.children
        # The summary files of a mount away from its original path read as empty.
        unnamed = grep and not mount.in_place

        async def fetch():
            result = await native(uri=bound.uri, ctx=bound.ctx, **options)
            if not (inner or unnamed or lists_covered(path)):
                return result

            # Drop what inner mounts replace, then refill a page that lost matches.
            def shown(entry):
                uri = entry_uri(entry)
                return not (
                    inner
                    and table.hides(mount, uri)
                    or unnamed
                    and table.unnamed(mount.project(uri))
                    or lists_covered(mount.project(uri))
                )

            matches = [entry for entry in result[key] if shown(entry)]
            # Only grep always tells whether a limit cut its results.
            cut = not grep or result.get("limit_reached") or result.get("candidate_limit_reached")
            if (
                cut
                and options["node_limit"]
                and len(matches) < min(len(result[key]), options["node_limit"])
            ):
                result = await native(
                    uri=bound.uri, ctx=bound.ctx, **dict(options, node_limit=None)
                )
                matches = [entry for entry in result[key] if shown(entry)]
            counts = dict.fromkeys(result.keys() & {"count", "match_count"}, len(matches))
            return {**result, key: matches, **counts}

        try:
            result = await fetch()
            if suffixes:
                # Each suffix needs the same top k: overlapping hits only consume
                # a slot once, after merging this mount in native traversal order.
                matches = list(result[key])
                for pattern in suffixes:
                    options["pattern"] = pattern
                    matches.extend((await fetch())[key])
                matches.sort(key=lambda m: _rel_path_sort_key(entry_uri(m), bound.uri))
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

    async def run(cluster):
        _, parts = cluster
        if len(parts) == 1:
            return await search(parts[0])

        def order(entry):
            return _rel_path_sort_key(entry_uri(entry), start)

        matches = {}

        def full(item):
            """A mount cannot contribute once enough matches sort before all of its paths."""
            before = _rel_path_sort_key(item[1][1], start)
            return limit and limit > 0 and sum(order(m) < before for m in matches.values()) >= limit

        ordered = (
            (job[0].grant if job[0] else None, job)
            for job in sorted(parts, key=lambda job: _rel_path_sort_key(job[1], start))
        )
        async with aclosing(
            batches(ctx.view, ordered, lambda item: search(item[1]), lambda: None, stop=full)
        ) as results:
            async for result in results:
                for entry in result[key]:
                    matches.setdefault(path_key(entry_uri(entry)), entry)
        return {key: sorted(matches.values(), key=order)}

    async def each():
        """Like the native service, search every start directory and keep their order."""
        for scope in scopes:
            yield await pattern_search(service, native, ctx, uri=scope, **opts)

    stream = each() if many else batches(ctx.view, clusters(), run, remaining)
    async with aclosing(stream) as results:
        async for result in results:
            if one:
                return result
            if grep:
                stats["files_scanned"] = stats.get("files_scanned", 0) + result.get(
                    "files_scanned", 0
                )
                for flag in ("limit_reached", "candidate_limit_reached", "notice"):
                    if flag in result:
                        stats[flag] = stats.get(flag) or result[flag]
            for entry in result[key]:
                line = None if isinstance(entry, str) else entry.get("line")
                hits.setdefault((path_key(entry_uri(entry)), line), entry)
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
