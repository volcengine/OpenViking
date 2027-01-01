# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Compose requested paths with tenant visibility before compiling a vector read."""

from openviking.core.namespace import visible_roots
from openviking.server.identity import RequestContext, Role
from openviking.storage.acl import AclAction, acl_filter, is_acl_uri
from openviking.storage.expr import And, Eq, FilterExpr, Or, PathScope
from openviking.storage.scope_filter import FilterInput, merge_filters


def _union(branches: list[FilterExpr]) -> FilterExpr:
    return branches[0] if len(branches) == 1 else Or(branches)


def _visible_paths(ctx: RequestContext, paths: list[PathScope], acl_enabled: bool) -> FilterExpr:
    """Only the shared resource namespace requires record-level READ permission."""
    if not acl_enabled or ctx.role == Role.ADMIN:
        return _union(list(paths))
    public: list[FilterExpr] = []
    protected: list[FilterExpr] = []
    for path in paths:
        (protected if is_acl_uri(path.path) else public).append(path)
    if protected:
        public.append(And([_union(protected), acl_filter(ctx, AclAction.READ)]))
    return _union(public)


def _within_roots(scope: PathScope, roots: list[str]) -> bool:
    if scope.field != "uri":
        return False
    if type(scope.depth) is not int or scope.depth < -1:
        return False
    path = scope.path
    if not isinstance(path, str) or not path.startswith("viking://"):
        return False
    if any(marker in path for marker in ("?", "#", "\\")):
        return False
    if any(part in ("", ".", "..") for part in path[len("viking://") :].rstrip("/").split("/")):
        return False
    return any(path == root or path.startswith(root + "/") for root in roots)


def tenant_read_filter(
    ctx: RequestContext, request: FilterInput = None, *, acl_enabled: bool
) -> FilterExpr | None:
    account = Eq("account_id", ctx.account_id)
    if ctx.bypass_acl:
        return merge_filters(account, request)
    if ctx.role == Role.ROOT:
        return merge_filters(request)

    roots = visible_roots(ctx)
    # A mandatory union of paths already inside visible namespaces can stand
    # in for the global roots. Keep each path (including its exact depth) and
    # attach READ to just the resource alternatives of that union.
    terms: list[FilterInput] = list(request.conds) if isinstance(request, And) else [request]
    if ctx.data_access is None:
        for i, term in enumerate(terms):
            branches = term.conds if isinstance(term, Or) else [term]
            paths = [p for p in branches if isinstance(p, PathScope) and _within_roots(p, roots)]
            if paths and len(paths) == len(branches):
                terms[i] = _visible_paths(ctx, paths, acl_enabled)
                return merge_filters(account, *terms)

    # No proven scope: intersect the original request with full visibility.
    # Delegated policy can contain exact-file grants and exclusions.
    policy = ctx.data_access.query_filter() if ctx.data_access is not None else None
    visibility = _visible_paths(ctx, [PathScope("uri", root) for root in roots], acl_enabled)
    return merge_filters(account, policy, visibility, request)
