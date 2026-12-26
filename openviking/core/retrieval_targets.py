# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Target resolution for search/find."""

from dataclasses import dataclass
from typing import List, Optional, Union

from openviking.core.namespace import (
    AGENT_SKILLS_ROOT,
    canonical_user_root,
    is_hidden_by_actor_peer_view,
    uri_parts,
)
from openviking.core.peer_id import normalize_peer_id
from openviking.server.identity import RequestContext, Role
from openviking_cli.exceptions import InvalidArgumentError, PermissionDeniedError
from openviking_cli.retrieve import ContextType, TypedQuery


@dataclass(frozen=True)
class ResolvedRetrievalTargets:
    """Resolved retrieval target directories for find/search."""

    target_directories: List[str]
    first_explicit_directory: str = ""


@dataclass(frozen=True)
class ReaderDirectories:
    """Alternative path sets, each bound to its own authorized reader.

    The last item of a branch lists directories inside its paths that it must not match.
    """

    branches: tuple[tuple[RequestContext, list[str], list[str]], ...]
    # The ACL switch of every account, read once for the whole request.
    acl_enabled: dict[str, bool]
    planned_query: TypedQuery | None = None

    @property
    def accounts(self) -> dict[str, RequestContext]:
        """One reader for each account in this query."""
        return {ctx.account_id: ctx for ctx, _, _ in self.branches}


def resolve_retrieval_targets(
    target_uri: Union[str, List[str]],
    ctx: RequestContext,
) -> ResolvedRetrievalTargets:
    """Resolve search/find target directories."""
    target_uris = _dedupe_target_uris(target_uri)

    if not target_uris:
        return ResolvedRetrievalTargets(
            target_directories=default_target_directories(ctx),
        )

    target_directories: List[str] = []
    for target in target_uris:
        for target_dir in _target_directories_for_uri(target, ctx=ctx):
            if target_dir not in target_directories:
                target_directories.append(target_dir)
    return ResolvedRetrievalTargets(
        target_directories=target_directories,
        first_explicit_directory=target_directories[0] if target_directories else "",
    )


def default_target_directories(
    ctx: Optional[RequestContext],
    *,
    context_type: Optional[ContextType] = None,
) -> List[str]:
    """Return default retrieval directories for a user context."""
    if not ctx or ctx.role == Role.ROOT:
        return []

    user_root = canonical_user_root(ctx)
    if context_type == ContextType.MEMORY:
        if ctx.actor_peer_id:
            return _dedupe(
                [
                    f"{user_root}/memories",
                    f"{user_root}/peers/{ctx.actor_peer_id}/memories",
                ]
            )
        return [user_root]
    if context_type == ContextType.RESOURCE:
        if ctx.actor_peer_id:
            return _dedupe(
                [
                    "viking://resources",
                    f"{user_root}/resources",
                    f"{user_root}/peers/{ctx.actor_peer_id}/resources",
                ]
            )
        return ["viking://resources", user_root]
    if context_type == ContextType.SKILL:
        return _dedupe([*_default_skill_targets(ctx), AGENT_SKILLS_ROOT])
    if ctx.actor_peer_id:
        return _dedupe(["viking://resources", *_default_user_root_targets(ctx)])
    return [user_root, "viking://resources"]


def _dedupe_target_uris(target_uri: Union[str, List[str]]) -> List[str]:
    target_uri_list = [target_uri] if isinstance(target_uri, str) else (target_uri or [])
    target_uris: List[str] = []
    for item in target_uri_list:
        if not item or item in {"/", "viking://"}:
            continue
        if item not in target_uris:
            target_uris.append(item)
    return target_uris


def _target_directories_for_uri(
    target_uri: str,
    *,
    ctx: RequestContext,
) -> List[str]:
    if _is_current_user_root(target_uri, ctx):
        return _default_user_root_targets(ctx)

    peer_target = _resolve_peer_target(target_uri, ctx=ctx)
    if peer_target is not None:
        return peer_target

    for segment in ("memories", "resources", "skills"):
        if _is_default_user_content_root(target_uri, ctx, segment):
            return [target_uri]

    return [target_uri]


def _default_user_root_targets(ctx: RequestContext) -> List[str]:
    user_root = canonical_user_root(ctx)
    if not ctx.actor_peer_id:
        return [user_root]
    return _dedupe(
        [
            f"{user_root}/memories",
            f"{user_root}/resources",
            *_default_skill_targets(ctx),
            *_actor_peer_targets(ctx),
        ]
    )


def _default_skill_targets(ctx: RequestContext) -> List[str]:
    return [f"{canonical_user_root(ctx)}/skills"]


def _actor_peer_targets(ctx: RequestContext) -> List[str]:
    if not ctx.actor_peer_id:
        return []
    peer_root = f"{canonical_user_root(ctx)}/peers/{ctx.actor_peer_id}"
    return [
        f"{peer_root}/memories",
        f"{peer_root}/resources",
    ]


def _resolve_peer_target(
    target_uri: str,
    *,
    ctx: RequestContext,
) -> Optional[List[str]]:
    parts = uri_parts(target_uri)
    user_root_parts = uri_parts(canonical_user_root(ctx))
    if parts[: len(user_root_parts)] != user_root_parts:
        return None

    suffix = parts[len(user_root_parts) :]
    if not suffix or suffix[0] != "peers":
        return None

    if len(suffix) == 1:
        if ctx.actor_peer_id:
            return _actor_peer_targets(ctx)
        return [target_uri]

    target_peer_id = _normalize_peer_id(suffix[1])
    if is_hidden_by_actor_peer_view(target_uri, ctx):
        raise PermissionDeniedError("Actor peer cannot access another peer's context.")

    peer_root = f"{canonical_user_root(ctx)}/peers/{target_peer_id}"
    if len(suffix) == 2:
        return [
            f"{peer_root}/memories",
            f"{peer_root}/resources",
        ]
    if suffix[2] not in {"memories", "resources"}:
        raise InvalidArgumentError("Only peer memories and resources are searchable.")
    return [target_uri]


def _normalize_peer_id(peer_id: Optional[str]) -> Optional[str]:
    try:
        return normalize_peer_id(peer_id)
    except ValueError as exc:
        raise InvalidArgumentError(str(exc)) from exc


def _dedupe(items: List[str]) -> List[str]:
    deduped: List[str] = []
    for item in items:
        if item not in deduped:
            deduped.append(item)
    return deduped


def _is_current_user_root(target_uri: str, ctx: RequestContext) -> bool:
    return target_uri.rstrip("/") == canonical_user_root(ctx).rstrip("/")


def _is_default_user_content_root(target_uri: str, ctx: RequestContext, segment: str) -> bool:
    return target_uri.rstrip("/") == f"{canonical_user_root(ctx).rstrip('/')}/{segment}"
