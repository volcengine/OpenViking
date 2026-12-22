# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from __future__ import annotations

import asyncio
import re
from dataclasses import dataclass, field, replace
from types import MappingProxyType
from typing import Any, Literal, Mapping

from pydantic import BaseModel, ConfigDict, Field

from openviking.core.namespace import resolve_request_uri, uri_parts
from openviking.server.identity import RequestContext, Role
from openviking.utils.path_safety import sanitize_relative_viking_path
from openviking_cli.exceptions import InvalidArgumentError, InvalidURIError, PermissionDeniedError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.uri import VikingURI

ROOT = "viking://"
_RETRY = object()


def view_name(name: str) -> str:
    if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}", name):
        raise InvalidArgumentError("Invalid view name")
    return name


def visible_uri(uri: str, ctx: RequestContext, *, source: bool = False) -> str:
    if uri == ROOT:
        return ROOT
    try:
        if not uri.startswith(ROOT) or "?" in uri or "\x00" in uri:
            raise ValueError
        path = uri[len(ROOT) :].rstrip("/")
        if sanitize_relative_viking_path(path) != path or any(
            x in ("", ".", "..") for x in path.split("/")
        ):
            raise ValueError
        scope = path.split("/", 1)[0]
        if scope in VikingURI.INTERNAL_SCOPES or scope in VikingURI.LEGACY_SCOPES:
            raise ValueError
        if source or scope in VikingURI.VISITABLE_SCOPES:
            return resolve_request_uri(ROOT + path, ctx)
        return ROOT + path
    except ValueError:
        raise InvalidURIError(uri, "Invalid view path") from None


class MountSpec(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    source: str = Field(alias="From", min_length=1)
    target: str | None = Field(None, alias="To", min_length=1)
    account: str | None = Field(None, alias="Account", min_length=1)
    access: Literal["inherit", "ro", "rw"] = Field("inherit", alias="Access")


class ViewDefinition(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    name: str = Field(alias="Name")
    description: str | None = Field(None, alias="Description")
    mounts: list[MountSpec] = Field(alias="Mounts")


@dataclass(frozen=True)
class Grant:
    account: str
    user: str
    fingerprint: str = field(repr=False)
    admin: bool = False

    @property
    def source_user(self):
        return self.account, self.user


def path_key(uri: str) -> str:
    """Compare validated addresses by storage segments, without changing request spelling."""
    if uri.find("//", len(ROOT)) < 0 and not uri.endswith("/"):
        return uri
    if not uri.startswith(ROOT) or uri == ROOT:
        return uri
    return ROOT + "/".join(part for part in uri[len(ROOT) :].split("/") if part)


def contains(root: str, uri: str) -> bool:
    root, uri = path_key(root), path_key(uri)
    return root == ROOT or uri == root or uri.startswith(root + "/")


@dataclass(frozen=True)
class Mount:
    source: str
    target: str
    access: str
    grant: Grant | None = None

    @property
    def native(self):
        return self.source == self.target and self.grant is None and self.access != "ro"

    def source_uri(self, uri: str) -> str:
        # Same-name mounts can delegate the exact request to the native service.
        if self.source == self.target:
            return uri
        return self.source + path_key(uri)[len(self.target) :]

    def project(self, uri: str, *, display_root: str | None = None) -> str:
        if not contains(self.source, uri):
            raise PermissionDeniedError("Result outside the mounted directory")
        if self.source == self.target:
            return uri
        visible = self.target + path_key(uri)[len(self.source) :]
        # Listings, stat and glob echo the requested prefix, even across a rename.
        if display_root:
            key = path_key(display_root)
            if key != display_root and contains(key, visible):
                return display_root + visible[len(key) :]
        return visible + ("/" if uri.endswith("/") and not visible.endswith("/") else "")


class OutsideViewError(PermissionDeniedError):
    """No mount or virtual directory covers the requested path."""


@dataclass(frozen=True)
class MountTable:
    name: str
    mounts: Mapping[str, Mount]
    children: Mapping[str, tuple[str, ...]]

    @classmethod
    def compile(cls, name: str, mounts: list[Mount]):
        leaves = {}
        children = {ROOT: {}}
        for m in mounts:
            parent = ROOT
            for part in uri_parts(m.target):
                if parent in leaves:
                    raise InvalidArgumentError("Nested mount targets are not supported")
                path = parent + ("" if parent == ROOT else "/") + part
                children.setdefault(parent, {})[path] = None
                parent = path
            if parent in children or parent in leaves:
                raise InvalidArgumentError("Duplicate or nested mount target")
            leaves[parent] = m
        return cls(
            name,
            MappingProxyType(leaves),
            MappingProxyType({p: tuple(sorted(v)) for p, v in children.items()}),
        )

    @property
    def original_roots(self):
        return all(
            (m := self.mounts.get(ROOT + scope)) is not None
            and m.grant is None
            and m.source == m.target
            for scope in VikingURI.PUBLIC_SCOPES
        )

    @property
    def native_root(self):
        return len(self.mounts) == len(VikingURI.PUBLIC_SCOPES) and self.has_native_roots

    @property
    def has_native_roots(self):
        return all(
            (mount := self.mounts.get(ROOT + scope)) is not None and mount.native
            for scope in VikingURI.PUBLIC_SCOPES
        )

    def lookup(self, uri: str) -> Mount | None:
        path = path_key(uri)
        if path in self.children:
            return None
        while path.startswith(ROOT) and path != ROOT:
            mount = self.mounts.get(path)
            if mount is not None:
                return mount
            path = path.rpartition("/")[0]
        raise OutsideViewError("Path is outside the selected view", resource=uri)

    def walk(self, uri: str, *, depth=None, descending=False):
        stack = [(uri, 0)]
        while stack:
            path, level = stack.pop()
            if level:
                yield path, level
            if depth is None or level < depth:
                children = self.children.get(path_key(path), ())
                stack.extend(
                    (p, level + 1) for p in (children if descending else reversed(children))
                )

    def descendants(self, uri: str):
        for child, _ in self.walk(uri):
            if child in self.mounts:
                yield self.mounts[child]


@dataclass(frozen=True)
class ResolvedTarget:
    uri: str
    ctx: RequestContext
    mount: Mount


class RequestView:
    def __init__(self, table: MountTable, manager: Any):
        self.table = table
        self.manager = manager
        self._source_users: dict[tuple[str, str], asyncio.Future] = {}
        self._approved: set[Grant] = set()

    def approved(self, grant: Grant | None) -> bool:
        """Only a successful grant check may open a traversal window."""
        return grant is None or grant in self._approved

    def require_native(self, *uris: str):
        for uri in uris:
            if uri == ROOT and self.table.native_root:
                continue
            m = self.table.lookup(uri)
            if m is None or not m.native:
                raise PermissionDeniedError(
                    "Operation requires a mount at the original path", resource=uri
                )

    def can_read_native(self, *uris: str) -> bool:
        try:
            self.require_native(*uris)
        except PermissionDeniedError:
            return False
        return True

    def _invalidate(self, pending: dict[tuple[str, str], asyncio.Future]) -> None:
        for key, fut in pending.items():
            if self._source_users.get(key) is fut:
                del self._source_users[key]
            if not fut.done():
                fut.set_result(_RETRY)

    async def preload_source_users(self, grants) -> None:
        missing = list(
            dict.fromkeys(
                grant.source_user
                for grant in grants
                if grant is not None and grant.source_user not in self._source_users
            )
        )
        if len(missing) <= 1:
            return
        batch = getattr(self.manager, "view_sources", None)
        if batch is None:
            return
        loop = asyncio.get_running_loop()
        pending = {key: loop.create_future() for key in missing}
        self._source_users.update(pending)
        try:
            snapshots = await batch(missing)
        except Exception:
            self._invalidate(pending)
            return
        except BaseException:
            self._invalidate(pending)
            raise
        for key, fut in pending.items():
            if not fut.done():
                fut.set_result(snapshots.get(key))

    async def _source_user(self, grant: Grant, ctx: RequestContext) -> RequestContext:
        key = grant.source_user
        while True:
            fut = self._source_users.get(key)
            if fut is None:
                fut = asyncio.get_running_loop().create_future()
                self._source_users[key] = fut
                try:
                    snapshot = await self.manager.view_source(*key)
                except BaseException:
                    self._invalidate({key: fut})
                    raise
                if not fut.done():
                    fut.set_result(snapshot)
                break
            snapshot = fut.result() if fut.done() else await asyncio.shield(fut)
            if snapshot is not _RETRY:
                break
        if (
            not snapshot
            or snapshot[2] != grant.fingerprint
            or (grant.admin and snapshot[0] != Role.ADMIN)
        ):
            raise PermissionDeniedError("View source authorization expired. Recreate the view.")
        self._approved.add(grant)
        return RequestContext(
            user=UserIdentifier(*key),
            role=Role.parse(snapshot[0]),
            group_ids=snapshot[1],
            actor_peer_id=ctx.actor_peer_id,
        )

    async def bind(self, uri: str, ctx: RequestContext, *, write: bool = False) -> ResolvedTarget:
        mount = self.table.lookup(uri)
        if mount is None:
            raise InvalidArgumentError("Select a mounted directory or file")
        if write and (mount.access == "ro" or mount.grant):
            raise PermissionDeniedError("Read-only view mount", resource=uri)
        source_ctx = (
            await self._source_user(mount.grant, ctx) if mount.grant else replace(ctx, view=None)
        )
        return ResolvedTarget(mount.source_uri(uri), source_ctx, mount)
