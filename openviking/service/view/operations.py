# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Bind complete service operations before entering native storage and indexing."""

from __future__ import annotations

import re
from dataclasses import replace
from functools import partial, wraps
from inspect import signature

from openviking.service.view.model import ROOT, Mount, contains, path_key
from openviking.storage.vector_ids import is_vector_record_id
from openviking_cli.exceptions import InvalidArgumentError, PermissionDeniedError


def operation(plan):
    """Call the original method unchanged, or pass its named parameters to a view plan."""

    def decorate(method):
        sig = signature(method)
        position = list(sig.parameters).index("ctx")

        @wraps(method)
        async def dispatch(*args, **kwargs):
            ctx = args[position] if len(args) > position else kwargs.get("ctx")
            if getattr(ctx, "view", None) is None:
                return await method(*args, **kwargs)
            call = sig.bind(*args, **kwargs)
            call.apply_defaults()
            options = call.arguments
            service = options.pop("self")
            options.pop("ctx")
            try:
                return await plan(service, partial(method, service), ctx, **options)
            except Exception as exc:
                from openviking.server.error_mapping import project_error_paths

                paths = {}
                uri = options.get("uri") or options.get("target_uri")
                if isinstance(uri, (list, tuple)) and len(uri) == 1:
                    uri = uri[0]
                table = ctx.view.table
                mounts = table.mounts.values()
                if uri and isinstance(uri, str):
                    # A record ID has no requested view path to project.
                    if not uri.startswith(ROOT):
                        raise
                    try:
                        matched = table.lookup(uri)
                    except PermissionDeniedError:
                        mounts = ()
                    else:
                        mounts = (
                            (matched,)
                            if matched
                            else (m for m in mounts if contains(uri, m.target))
                        )
                for mount in mounts:
                    if mount.native:
                        continue
                    account = mount.grant.account if mount.grant else ctx.account_id
                    raw = f"/{account}/{mount.source.removeprefix(ROOT)}"
                    for source in (mount.source, raw, "/local" + raw):
                        paths.setdefault(source, mount.target)
                    if (
                        isinstance(uri, str)
                        and contains(mount.source, uri)
                        and contains(mount.target, uri)
                    ):
                        paths[uri] = uri
                project_error_paths(exc, paths)
                raise

        return dispatch

    return decorate


def check_options(
    ctx, *, tags=None, include_tags=False, extra_fields=None, scopes=None, filter=None
):
    if getattr(ctx, "view", None) is None:
        return
    if tags or include_tags or "tags" in (extra_fields or ()) or _tag_filter(filter):
        raise InvalidArgumentError(
            "Tags are unavailable in a view. Use a narrower URI before removing tag filters to avoid widening the search."
        )
    if isinstance(scopes, (list, tuple)) and len(scopes) != 1:
        raise InvalidArgumentError("Specify exactly one start directory in a view")


def _tag_filter(expr):
    if isinstance(expr, dict):
        return any(
            k == "search_tags" or (k in ("field", "key") and v == "search_tags") or _tag_filter(v)
            for k, v in expr.items()
        )
    return isinstance(expr, list) and any(map(_tag_filter, expr))


def directory(uri):
    return {"uri": uri, "name": uri.rsplit("/", 1)[-1], "isDir": True, "size": 0}


def project(entry, mount: Mount, prefix="", *, display_root=None):
    if isinstance(entry, str):
        return mount.project(entry, display_root=display_root)
    result = dict(entry)
    if not mount.native and result.get("access") in {"read", "write", "manage"}:
        if mount.grant or mount.access == "ro":
            result["access"] = "read"
        elif mount.access == "rw" and result["access"] == "manage":
            result["access"] = "write"
    if entry.get("uri"):
        result["uri"] = mount.project(entry["uri"], display_root=display_root)
        if path_key(entry["uri"]) == mount.source and "name" in entry:
            result["name"] = mount.target.rsplit("/", 1)[-1]
    if entry.get("root_uri"):
        result["root_uri"] = (
            mount.project(entry["root_uri"])
            if contains(mount.source, entry["root_uri"])
            else mount.target
        )
    if prefix and entry.get("rel_path"):
        result["rel_path"] = prefix + "/" + entry["rel_path"]
    return result


async def _resolve(service, ctx, uri):
    if is_vector_record_id(uri):
        uri = await service._resolve_uri(uri, ctx)
        ctx.view.require_native(uri)
    return uri


async def read(service, native, ctx, *, uri, **options):
    bound = await ctx.view.bind(await _resolve(service, ctx, uri), ctx)
    if bound.mount.grant and "bypass_acl" in options:
        options.update(user_settings=None, bypass_acl=False)
    if (
        bound.mount.native
        or "offset" not in options
        or not bound.uri.endswith(("/.overview.md", "/.abstract.md"))
    ):
        return await native(uri=bound.uri, ctx=bound.ctx, **options)

    # A page may start below the navigation heading. Project before slicing.
    offset, limit = options["offset"], options["limit"]
    result = await native(uri=bound.uri, ctx=bound.ctx, **dict(options, offset=0, limit=-1))
    text = summary_text(result.content if options["with_meta"] else result, bound.mount)
    if offset or limit != -1:
        lines = text.splitlines(keepends=True)
        text = "".join(lines[offset:] if limit == -1 else lines[offset : offset + limit])
    return replace(result, content=text) if options["with_meta"] else text


async def stat(service, native, ctx, *, uri, **options):
    uri = await _resolve(service, ctx, uri)
    if uri == ROOT and ctx.view.table.native_root:
        return await native(uri=uri, ctx=replace(ctx, view=None), **options)
    if path_key(uri) in ctx.view.table.children:
        return directory(uri)
    bound = await ctx.view.bind(uri, ctx)
    result = await native(uri=bound.uri, ctx=bound.ctx, **options)
    return result if bound.mount.native else project(result, bound.mount, display_root=uri)


async def write(service, native, ctx, *, uri, **options):
    bound = await ctx.view.bind(uri, ctx, write=True)
    commit = options.get("commit_content")
    if commit is None and options["use_snapshot"]:
        commit = partial(service._snapshot_write, ctx=bound.ctx)

    async def guarded(uris, *, lease_ref, write):
        await service.ensure_write_access(bound.uri, bound.ctx)
        if commit:
            return await commit(uris, lease_ref=lease_ref, write=write)
        return await write()

    result = await native(uri=bound.uri, ctx=bound.ctx, **{**options, "commit_content": guarded})
    if bound.mount.native:
        return result
    return project(result, bound.mount)


def summary_text(value, mount, limit=None):
    from openviking.storage.abstract_overview import rewrite_viking_uri_references

    if not value or (mount.native and limit is None):
        return value
    if re.fullmatch(
        r"# viking://[^\n]+(?: |\n\n)\[Directory (?:abstract|overview) is not ready\]", value
    ):
        value = rewrite_viking_uri_references(value, mount.source, mount.target)
    elif "## Directory navigation" in value or "## 目录导航" in value:
        from urllib.parse import unquote

        def project_link(match):
            if not contains(mount.source, unquote(match["uri"])):
                return ""
            return rewrite_viking_uri_references(match[0], mount.source, mount.target)

        def project_section(match):
            return re.sub(r"(?m)^- \[.*?\]\((?P<uri>viking://[^)]+)\)", project_link, match[0])

        value = re.sub(
            r"(?ms)^## (?:Directory navigation|目录导航)\s*?$.*?(?=^## |\Z)",
            project_section,
            value,
        )
    if limit is not None and len(value) > limit:
        return "." * limit if limit <= 3 else value[: limit - 3] + "..."
    return value


async def summary(service, native, ctx, *, uri):
    bound = await ctx.view.bind(uri, ctx)
    value = await native(uri=bound.uri, ctx=bound.ctx)
    return summary_text(value, bound.mount)


def check_task_record(ctx, task):
    """Authorize persisted targets using the task owner and the current view."""
    if getattr(ctx, "view", None) is None:
        return
    from openviking.core.namespace import canonical_session_uri
    from openviking.service.filesystem.directory_expire.scopes import (
        DIRECTORY_EXPIRE_TASK_TYPE,
        directory_task_roots,
    )

    if (task.account_id, task.user_id) != (ctx.account_id, ctx.user.user_id):
        raise PermissionDeniedError("Task belongs to another identity")
    # All native roots cover the owner's tasks, including older rows without a target.
    if ctx.view.table.has_native_roots:
        return
    target = task.resource_id
    if task.task_type == DIRECTORY_EXPIRE_TASK_TYPE:
        try:
            roots = directory_task_roots(ctx, task.meta.get("scope"))
        except InvalidArgumentError as exc:
            raise PermissionDeniedError("Unknown directory task scope") from exc
        ctx.require_native(*roots)
        return
    if task.task_type == "session_commit" and target:
        target = canonical_session_uri(ctx, target)
    elif task.task_type == "pack_import":
        # The resource ID tracks temporary upload leases, not the import destination.
        target = None
    elif task.task_type == "snapshot_restore_reindex" and target == "*":
        ctx.require_native_roots()
        return
    check_task(ctx, target, task.meta, task.meta.get("request"), task.result)


def check_task(ctx, resource_id, *records):
    """Check actual targets before submitting a job or exposing its persisted record."""
    if getattr(ctx, "view", None) is None:
        return
    paths = [resource_id]
    for record in records:
        if not isinstance(record, dict):
            continue
        for field in (
            "from",
            "to",
            "parent",
            "skill",
            "uri",
            "root_uri",
            "to_uri",
            "target_uri",
        ):
            value = record.get(field)
            paths.extend(value if isinstance(value, list) else [value])
    targets = [p for p in paths if isinstance(p, str) and p.startswith(ROOT)]
    if not targets:
        raise PermissionDeniedError("Task has no verifiable target")
    ctx.require_native(*targets)
