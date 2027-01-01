# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Bind complete service operations before entering native storage and indexing."""

from __future__ import annotations

import posixpath
import re
from dataclasses import replace
from functools import partial, wraps
from inspect import signature
from urllib.parse import unquote

from openviking.core.namespace import canonical_user_root, is_content_root_uri
from openviking.core.path_variables import resolve_path_variables
from openviking.core.uri_validation import validate_request_viking_uri
from openviking.service.view.model import ROOT, Mount, contains, parent, path_key
from openviking.storage.abstract_overview import (
    is_abstract_overview_uri,
    rewrite_viking_uri_references,
)
from openviking.storage.vector_ids import is_vector_record_id
from openviking.utils.path_safety import (
    normalize_storage_path_segments,
    normalize_storage_target_uri,
)
from openviking_cli.exceptions import InvalidArgumentError, NotFoundError, PermissionDeniedError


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
                        mounts = [m for m in mounts if m is matched or contains(uri, m.target)]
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
    ctx,
    *,
    tags=None,
    include_tags=False,
    extra_fields=None,
    filter=None,
    session_id=None,
):
    if getattr(ctx, "view", None) is None:
        return
    if session_id:
        ctx.view.require(canonical_user_root(ctx), write=True)
    if tags or include_tags or "tags" in (extra_fields or ()) or _tag_filter(filter):
        raise InvalidArgumentError(
            "Tags are unavailable in a view. Choose a narrower URI, then retry without tags, "
            "tag filters or include_tags. Without them the same URI returns more results."
        )


def _tag_filter(expr):
    if isinstance(expr, dict):
        # The local index also takes a list of fields.
        return any(
            k == "search_tags"
            or (k in ("field", "key") and "search_tags" in (v if isinstance(v, list) else [v]))
            or _tag_filter(v)
            for k, v in expr.items()
        )
    return isinstance(expr, list) and any(map(_tag_filter, expr))


def directory(uri):
    return {"uri": uri, "name": uri.rsplit("/", 1)[-1], "isDir": True, "size": 0}


def project(entry, mount: Mount, *, display_root=None):
    if isinstance(entry, str):
        return mount.project(entry, display_root=display_root)
    result = dict(entry)
    if not mount.native and result.get("access") in {"read", "write", "manage"}:
        if mount.grant or mount.access == "ro":
            result["access"] = "read"
        elif result["access"] == "manage":
            result["access"] = "write"
    if entry.get("uri"):
        result["uri"] = mount.project(entry["uri"], display_root=display_root)
        if path_key(entry["uri"]) == mount.source and "name" in entry:
            result["name"] = mount.target.rsplit("/", 1)[-1]
    if (
        not mount.in_place
        and is_abstract_overview_uri(entry.get("uri") or "")
        and "content" in entry
    ):
        # A grep match. Each line is projected alone, so line numbers stay as they are.
        for line in (result, *result.get("before_context", ()), *result.get("after_context", ())):
            line["content"] = rewrite_viking_uri_references(
                line["content"], mount.source, mount.target
            )
    if entry.get("root_uri"):
        result["root_uri"] = (
            mount.project(entry["root_uri"])
            if contains(mount.source, entry["root_uri"])
            else mount.target
        )
    return result


async def _resolve(service, ctx, uri):
    if is_vector_record_id(uri):
        record, uri = uri, await service._resolve_uri(uri, ctx)
        if not ctx.view.covers(uri):
            # The caller named only the record, so do not reveal its path.
            raise PermissionDeniedError("Path is outside the selected view", resource=record)
    return uri


async def read(service, native, ctx, *, uri, **options):
    uri = await _resolve(service, ctx, uri)
    bound = await ctx.view.bind(uri, ctx)
    table = ctx.view.table
    if bound.mount.grant and "bypass_acl" in options:
        options.update(user_settings=None, bypass_acl=False)
    if bound.mount.grant and "restore" in options:
        # Do not restore references to the source user's private values.
        options["restore"] = False
    if table.unnamed(uri):
        # The read still reports a missing file or a rejected source.
        result = await native(uri=bound.uri, ctx=bound.ctx, **options)
        return replace(result, content="") if options.get("with_meta") else result[:0]
    if not is_abstract_overview_uri(bound.uri) or (
        bound.mount.in_place and bound.mount.target not in table.children
    ):
        return await native(uri=bound.uri, ctx=bound.ctx, **options)

    from openviking.storage.viking_fs._ops import _slice_read_text

    # A page may start below the navigation heading. Project before slicing.
    offset, limit = options.get("offset", 0), options.get("limit", -1)
    base = parent(path_key(uri))
    options.update({"offset": 0, "limit": -1} if "offset" in options else {})
    result = await native(uri=bound.uri, ctx=bound.ctx, **options)
    if isinstance(result, bytes):
        text = result.decode(errors="surrogateescape")
        return summary_text(text, bound.mount, table, base).encode(errors="surrogateescape")
    text = result.content if options["with_meta"] else result
    text = summary_text(text, bound.mount, table, base)
    text = _slice_read_text(text, offset, limit)
    return replace(result, content=text) if options["with_meta"] else text


async def stat(service, native, ctx, *, uri, **options):
    uri = await _resolve(service, ctx, uri)
    if path_key(uri) == ROOT and ctx.view.covers(ROOT):
        return await native(uri=uri, ctx=replace(ctx, view=None), **options)
    if ctx.view.table.lookup(uri) is None:
        return directory(uri)
    bound = await ctx.view.bind(uri, ctx)
    try:
        result = await native(uri=bound.uri, ctx=bound.ctx, **options)
    except NotFoundError:
        # The directory exists only as a parent of another mount.
        if path_key(uri) not in ctx.view.table.children:
            raise
        return directory(uri)
    return result if bound.mount.native else project(result, bound.mount, display_root=uri)


async def attrs(service, native, ctx, *, uri):
    bound = await ctx.view.bind(uri, ctx)
    return project(await native(uri=bound.uri, ctx=bound.ctx), bound.mount)


async def write(service, native, ctx, *, uri, **options):
    bound = await ctx.view.bind(uri, ctx, write=True)
    if bound.mount.in_place:
        # The native write replaces spaces, so the final path can be in another mount or in none.
        uri = normalize_storage_path_segments(uri.strip())
        bound = await ctx.view.bind(uri, ctx, write=True)
    path = normalize_storage_path_segments(bound.uri.strip())
    # A summary stores source paths and protected metadata. Edit it at its original path, like
    # a source whose name has spaces, because the native write would leave it.
    protected = options["acl"] is not None or is_abstract_overview_uri(path)
    if protected or not contains(bound.mount.source, path):
        ctx.native_for(uri)
    result = await native(uri=bound.uri, ctx=bound.ctx, **options)
    return result if bound.mount.native else project(result, bound.mount)


def clip(text, limit):
    if text is None or limit is None or len(text) <= limit:
        return text
    return "." * limit if limit <= 3 else text[: limit - 3] + "..."


def summary_text(value, mount, table, base, limit=None):
    """Make text name visible paths only. A generated summary has links that start at base."""
    if value and not mount.in_place:
        value = rewrite_viking_uri_references(value, mount.source, mount.target)
    elif value and base and mount.target in table.children:
        # Summaries of an outer directory can still link to entries an inner mount hides.
        def visible_link(match):
            uri = unquote(re.split("[?#]", match["uri"])[0])
            if not uri.startswith(ROOT):
                uri = ROOT + posixpath.normpath(f"{base[len(ROOT) :]}/{uri}")
            return "" if table.hides(mount, uri) else match[0]

        link = r"\[(?:\\.|[^\]\\\n])*\]\((?P<uri>[^)\s]+)\)"
        for pattern in (rf"(?m)^[ \t]*[-*] {link}.*\n?", link):
            value = re.sub(pattern, visible_link, value)
    return clip(value, limit)


async def summary(service, native, ctx, *, uri, file_base=None):
    """Read a summary. The one of a file names paths from file_base, or is the file's own text."""
    bound = await ctx.view.bind(uri, ctx)
    value = await native(uri=bound.uri, ctx=bound.ctx)
    table = ctx.view.table

    def shown(base):
        hidden = base and table.unnamed(base)
        return "" if hidden else summary_text(value, bound.mount, table, base)

    text, file_text = shown(uri), shown(file_base)
    if text == file_text or table.unnamed(uri):
        return text
    row = await service._ensure_initialized().stat(bound.uri, ctx=bound.ctx)
    return text if row.get("isDir") else file_text


async def overview(service, native, ctx, *, uri):
    """A file has the overview of its parent directory."""
    return await summary(service, native, ctx, uri=uri, file_base=parent(path_key(uri)))


def task_visible(ctx, task):
    """Whether a task list includes this task."""
    try:
        check_task_record(ctx, task)
    except PermissionDeniedError:
        return False
    return True


def check_task_record(ctx, task, *, write=False):
    """Authorize persisted targets using the task owner and the current view."""
    if getattr(ctx, "view", None) is None:
        return
    from openviking.core.namespace import canonical_session_uri
    from openviking.service.task.handlers.directory_expire.targets import (
        DIRECTORY_EXPIRE_TASK_TYPE,
        directory_task_roots,
    )

    if (task.account_id, task.user_id) != (ctx.account_id, ctx.user.user_id):
        raise PermissionDeniedError("Task belongs to another identity")
    if ctx.view.whole if write else ctx.view.complete:
        return
    if task.task_type == DIRECTORY_EXPIRE_TASK_TYPE:
        try:
            scope = task.meta.get("scope", "user")
            roots = directory_task_roots(ctx, task.meta.get("target"), scope)
        except InvalidArgumentError as exc:
            raise PermissionDeniedError("Unknown directory task target") from exc
        ctx.view.require(*roots, write=write, record=task.task_id)
        return
    # An import without a resolved target records its parent directory.
    uri = task.resource_id or task.meta.get("parent")
    if task.task_type == "session_commit" and uri:
        uri = canonical_session_uri(ctx, uri)
    elif task.task_type == "compile":
        # resource_id names the sources.
        uri = (task.meta.get("request") or {}).get("to")
    elif task.task_type == "add_skill":
        uri = task.meta.get("target_uri")
    elif task.task_type in ("pack_import", "pack_restore", "pack_restore_full"):
        # resource_id names the temporary upload. A restore writes the whole account.
        uri = task.meta.get("parent")
    # Older records may name no target. Only the whole workspace covers those.
    known = isinstance(uri, str) and uri.startswith(ROOT)
    ctx.view.require(uri if known else ROOT, write=write, record=task.task_id)


async def check_ingest(ctx, *, to="", parent="", skill=False, list_only=False, connector=False):
    """Resolve an implicit destination before opening uploads, signing or scheduling."""
    if ctx.view is None or list_only:
        return
    from openviking.server.dependencies import get_server_config, get_service
    from openviking.server.user_config import (
        effective_resource_add_target,
        effective_skill_add_target,
    )

    to, parent = (
        validate_request_viking_uri(resolve_path_variables(uri).strip(), ctx) if uri else ""
        for uri in (to, parent)
    )
    # Load the caller's add-target preference under their original identity.
    target = to or parent
    if not target:
        resolve = effective_skill_add_target if skill else effective_resource_add_target
        target = await resolve(
            viking_fs=get_service().viking_fs,
            ctx=replace(ctx, view=None),
            server_config=get_server_config(),
        )
    if skill:
        from openviking.utils.skill_processor import SkillProcessor

        target = SkillProcessor._resolve_skill_root_uri(ctx, target)
    paths = [target or "viking://resources", *([parent] if to and parent else [])]
    # An import renames the directories that have spaces in their names. Check the final path.
    paths = [normalize_storage_target_uri(uri) for uri in paths]
    # It syncs the directory that "to" names. Only a Connector also syncs a content root.
    adds = is_content_root_uri(to, kind="resource") and not connector
    ctx.native_for(*paths, whole=bool(to) and not adds)
    return target
