# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from __future__ import annotations

import asyncio
import re
from contextlib import contextmanager
from dataclasses import dataclass, replace
from types import MappingProxyType
from typing import Any, Literal, Mapping

from pydantic import BaseModel, ConfigDict, Field

from openviking.core.namespace import (
    canonical_user_root,
    resolve_request_uri,
    uri_parts,
)
from openviking.server.identity import RequestContext, Role
from openviking.storage.internal_names import is_storage_internal_name
from openviking.utils.path_safety import validate_safe_viking_uri_path
from openviking_cli.exceptions import (
    ConflictError,
    InvalidArgumentError,
    InvalidURIError,
    OpenVikingError,
    PermissionDeniedError,
)
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.uri import VikingURI

ROOT = "viking://"
_PERSONAL_DIRECTORIES = frozenset(
    ("memories", "peers", "privacy", "resources", "sessions", "settings", "skills", "tools")
)


def view_name(name: str) -> str:
    if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}", name):
        raise InvalidArgumentError("Invalid view name")
    return name


class MountSpec(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    source: str = Field(alias="From", min_length=1)
    target: str = Field(alias="To", min_length=1)
    account: str | None = Field(None, alias="Account", min_length=1)
    access: Literal["inherit", "ro", "rw"] = Field("inherit", alias="Access")


class ViewDefinition(BaseModel):
    """The one format for input, storage and output. Stored definitions have every field set."""

    model_config = ConfigDict(extra="forbid", strict=True)
    name: str = Field(alias="Name")
    description: str | None = Field(None, alias="Description")
    mounts: list[MountSpec] = Field(alias="Mounts")


def at_mount(index: int, field: str, exc: OpenVikingError) -> OpenVikingError:
    """Point an error at the mount and field that caused it."""
    exc.message = f"Mounts[{index}].{field}: {exc.message}"
    exc.args = (exc.message,)
    exc.details = {**exc.details, "mount": index, "field": field}
    return exc


def mount_error(index: int, field: str, message: str) -> OpenVikingError:
    return at_mount(index, field, InvalidArgumentError(message))


@contextmanager
def mount_errors(index: int, field: str):
    try:
        yield
    except OpenVikingError as exc:
        raise at_mount(index, field, exc)


def _mount_uri(uri: str, ctx: RequestContext) -> str:
    if path_key(uri) == ROOT:
        return ROOT
    scope = uri.removeprefix(ROOT).partition("/")[0]
    if uri.startswith(ROOT) and scope and scope not in VikingURI.PUBLIC_SCOPES | {"~"}:
        roots = ", ".join(sorted(VikingURI.PUBLIC_SCOPES))
        raise InvalidURIError(uri, f"The top-level directory must be one of: {roots}")
    try:
        if not uri.startswith(ROOT) or "\x00" in uri:
            raise ValueError("Use a viking:// directory")
        resolved = path_key(resolve_request_uri(validate_safe_viking_uri_path(uri), ctx))
    except ValueError as exc:
        raise InvalidURIError(uri, str(exc)) from None
    parts = uri_parts(resolved)
    if any(is_storage_internal_name(part) for part in parts):
        raise InvalidURIError(uri, "Reserved name")
    return resolved


def source_user(spec: MountSpec, account: str, user: str) -> tuple[str, str | None] | None:
    """Whose directory this is: None for the view owner's. An account has no single user.

    Two accounts can use the same path, so never compare From with To here.
    """
    if spec.account not in (None, account):
        return spec.account, None
    parts = uri_parts(spec.source)
    if parts[:1] == ["user"] and len(parts) > 1 and parts[1] != user:
        return account, parts[1]
    return None


def expand(source: str) -> list[str]:
    """The directories a mount stands for: viking:// means every top-level directory."""
    return [ROOT + s for s in sorted(VikingURI.PUBLIC_SCOPES)] if source == ROOT else [source]


def normalize_mount(spec: MountSpec, ctx: RequestContext, index: int) -> MountSpec:
    """Fill defaults and check where one directory may be mounted."""
    with mount_errors(index, "From"):
        source = _mount_uri(spec.source, ctx)
    with mount_errors(index, "To"):
        target = _mount_uri(spec.target, ctx)
    account = spec.account or ctx.account_id
    explicit = "access" in spec.model_fields_set
    spec = MountSpec(From=source, To=target, Account=account, Access=spec.access)
    if ROOT in (source, target):
        if source != target:
            raise mount_error(index, "To", f"Mount {ROOT} only at {ROOT}")
        if account != ctx.account_id:
            raise mount_error(index, "Account", f"Only your own {ROOT} can be mounted")
        return spec
    subscribed = source_user(spec, ctx.account_id, ctx.user.user_id)
    personal = f"{canonical_user_root(ctx)}/resources/"
    in_resources = target.startswith((f"{ROOT}resources/", personal))
    if subscribed:
        if explicit and spec.access != "ro":
            message = "Another user's directory is read-only. Use ro"
            raise mount_error(index, "Access", message)
        spec = spec.model_copy(update={"access": "ro"})
        if subscribed[1] is None and uri_parts(source)[0] != "resources":
            error = PermissionDeniedError(
                "Only viking://resources of another account can be mounted"
            )
            raise at_mount(index, "From", error)
        if not in_resources:
            raise mount_error(
                index,
                "To",
                f"Mount another user's directory under viking://resources/ or {personal}, "
                f"not at {target}",
            )
    elif source != target and not (
        in_resources and (contains(f"{ROOT}resources", source) or contains(personal, source))
    ):
        raise mount_error(
            index,
            "To",
            f"Set To to {source} to keep the directory at its original path. Only resource "
            f"directories can move, and only to viking://resources/ or {personal}",
        )
    return spec


def may_be_missing(source: str) -> bool:
    """Directories the server creates on first use, such as a user's first skill."""
    parts = uri_parts(source)
    if parts[0] == "user":
        return len(parts) < 3 or (len(parts) == 3 and parts[2] in _PERSONAL_DIRECTORIES)
    return len(parts) == 1 or (parts[0] == "agent" and parts[1:] in (["skills"], ["tools"]))


@dataclass(frozen=True)
class Grant:
    """The source user a subscription reads as. user_pk rejects a recreated namesake."""

    account: str
    user: str
    user_pk: int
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


def parent(path: str) -> str:
    above = path.rpartition("/")[0]
    return ROOT if above == "viking:/" else above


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
    def in_place(self):
        """The owner's own directory at its original path. A source in another account is not."""
        return self.grant is None and self.source == self.target

    @property
    def native(self):
        """In place and writable."""
        return self.in_place and self.access != "ro"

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


@dataclass(frozen=True)
class MountTable:
    """Mounts by target, and the names each directory gains from mounts below it."""

    name: str
    mounts: Mapping[str, Mount]
    children: Mapping[str, tuple[str, ...]]
    # What load() was given, so that a queued task can build the same table.
    stored: tuple[dict, list[dict]]

    @classmethod
    def load(cls, definition: dict, grantors: list[dict], account: str, user: str):
        """Build the table from a definition whose mounts were already normalized."""
        grants = {}
        for item in grantors:
            admin = item["account"] != account
            grants[item["account"], None if admin else item["user"]] = Grant(**item, admin=admin)
        table: dict[str, Mount] = {}
        # Each mount carries its place in the definition for errors.
        indexes: dict[str, int] = {}
        for index, mount in enumerate(definition["Mounts"]):
            spec = MountSpec.model_construct(source=mount["From"], account=mount["Account"])
            owner = source_user(spec, account, user)
            grant = grants[owner] if owner else None
            for source, target in zip(expand(mount["From"]), expand(mount["To"]), strict=True):
                if target in table:
                    raise mount_error(
                        index,
                        "To",
                        f"{target} is already used by Mounts[{indexes[target]}]",
                    )
                table[target] = Mount(source, target, mount["Access"], grant)
                indexes[target] = index
        children: dict[str, dict[str, None]] = {ROOT: {}}
        for target, mount in table.items():
            path = target
            while path != ROOT:
                child, path = path, parent(path)
                children.setdefault(path, {})[child] = None
                outer = table.get(path)
                if outer and (mount.in_place or not outer.in_place):
                    raise mount_error(
                        indexes[target],
                        "To",
                        f"{target} is inside {path} of Mounts[{indexes[path]}]. Only a moved "
                        "directory or another user's directory can be placed inside a directory "
                        "mounted at its original path",
                    )
        return cls(
            definition["Name"],
            MappingProxyType(table),
            MappingProxyType({p: tuple(sorted(v)) for p, v in children.items()}),
            (definition, grantors),
        )

    def lookup(self, uri: str) -> Mount | None:
        """Return the innermost mount, or None for a directory that only holds mounts."""
        path = key = path_key(uri)
        while path.startswith(ROOT) and path != ROOT:
            mount = self.mounts.get(path)
            if mount is not None:
                return mount
            path = parent(path)
        if key in self.children:
            return None
        raise PermissionDeniedError("Path is outside the selected view", resource=uri)

    def mounted(self, uris) -> list[str]:
        """Keep the fixed search locations that are mounted or have mounts below them."""
        kept = []
        for uri in uris:
            try:
                self.lookup(uri)
            except PermissionDeniedError:
                continue
            kept.append(uri)
        return kept

    def walk(self, uri: str, *, depth=None):
        stack = [(uri, 0)]
        while stack:
            path, level = stack.pop()
            if level:
                yield path, level
            if depth is None or level < depth:
                children = self.children.get(path_key(path), ())
                stack.extend((p, level + 1) for p in reversed(children))

    def descendants(self, uri: str):
        """Mounts strictly below a path. They hide the same paths of an outer mount."""
        for child, _ in self.walk(uri):
            if child in self.mounts:
                yield self.mounts[child]

    def unnamed(self, uri: str) -> bool:
        """Whether this directory, or its summary file, is a mount away from its original path.

        Its own summary can tell the source directory's name, so a view leaves it empty.
        """
        mount = self.mounts.get(re.sub(r"/\.(abstract|overview)\.md$", "", path_key(uri)))
        return mount is not None and not mount.in_place

    def hides(self, mount: Mount, uri: str) -> bool:
        """Whether an inner mount replaces this path of an outer one."""
        return contains(mount.target, uri) and self.lookup(uri) is not mount


@dataclass(frozen=True)
class ResolvedTarget:
    uri: str
    ctx: RequestContext
    mount: Mount


class RequestView:
    def __init__(self, table: MountTable, manager: Any):
        self.table = table
        self.manager = manager
        self._source_users: dict[tuple[str, str], tuple | None] = {}
        # Subscriptions that recall leaves out after their source rejected this request.
        self.skipped: set[Grant | None] = set()
        # Recall clears the summaries of unnamed directories itself, after reranking.
        self.recalling = False
        self._settings: dict[tuple, Any] = {}
        self._vectors: dict[tuple, Any] = {}
        self._vector_errors: dict[tuple, Exception] = {}
        self._vector_locks: dict[tuple, asyncio.Lock] = {}

    async def once(self, account: str, read, *args):
        """Read a setting of one account only once in this request."""
        key = account, read.__name__
        if key not in self._settings:
            self._settings[key] = await read(*args)
        return self._settings[key]

    async def embed(self, embedder, content, *, is_query=True):
        """Embed a query once per request, for every account that shares the vector space."""
        from openviking.config.embedding import AccountBoundEmbedder
        from openviking.models.embedder.base import embed_compat

        if isinstance(embedder, AccountBoundEmbedder):
            owner = embedder.account_id
            key = await embedder.provider.query_key(owner, content)
        else:
            owner = id(embedder)
            key = owner, repr(content)
        async with self._vector_locks.setdefault(key, asyncio.Lock()):
            if key in self._vectors:
                return self._vectors[key]
            # A failure belongs to one account's key or quota, so other accounts still try.
            if (owner, key) in self._vector_errors:
                raise self._vector_errors[owner, key]
            try:
                self._vectors[key] = await embed_compat(embedder, content, is_query=is_query)
            except Exception as exc:
                self._vector_errors[owner, key] = exc
                raise
            return self._vectors[key]

    def approved(self, grant: Grant | None) -> bool:
        """Whether this request read the source user, who still holds what the view was given."""
        if grant is None:
            return True
        snapshot = self._source_users.get(grant.source_user)
        return bool(
            snapshot
            and snapshot[2] == grant.user_pk
            and (not grant.admin or snapshot[0] == Role.ADMIN)
        )

    @property
    def complete(self) -> bool:
        """Exactly the owner's workspace, so no subscription or moved directory hides anything."""
        return len(self.table.mounts) == len(VikingURI.PUBLIC_SCOPES) and self.covers(ROOT)

    @property
    def whole(self) -> bool:
        """The complete workspace without Access: ro, so any path can use the native service."""
        return self.complete and self.covers(ROOT, write=True)

    def _gap(self, uri: str, *, write: bool) -> str:
        """Why a directory of the owner is not usable at its original path, or nothing."""
        try:
            mount = self.table.lookup(uri)
        except PermissionDeniedError:
            mount = None
        if mount is None:
            return f"The selected view does not include {uri} at its original path"
        if mount.grant:
            return f"{uri} is another user's directory and is read-only"
        if not mount.in_place:
            return f"{mount.target} was moved. Mount it at its original path"
        if write and not mount.native:
            return f"{mount.target} is mounted with Access: ro"
        return ""

    def _gaps(self, uris, *, write: bool) -> dict[str, str]:
        # The whole workspace needs every top-level directory.
        paths = [path for uri in uris for path in expand(ROOT if path_key(uri) == ROOT else uri)]
        return {path: gap for path in paths if (gap := self._gap(path, write=write))}

    def require(self, *uris: str, write: bool = False, record: str = ""):
        """Require the owner's directories at their original paths. Name every missing one."""
        missing = self._gaps(uris, write=write)
        if not missing:
            return
        if record:
            # The request named only this record, so do not reveal its paths.
            raise PermissionDeniedError("Not available in the selected view", resource=record)
        first, reason = next(iter(missing.items()))
        if len(missing) > 1:
            reason = "The selected view needs these directories at their original paths"
            reason += (" without Access: ro: " if write else ": ") + ", ".join(missing)
        error = PermissionDeniedError(reason, resource=first)
        error.details["missing"] = list(missing)
        raise error

    def require_no_mounts(self, *uris: str, record: str = ""):
        """A native operation on a directory would use the files that mounts inside it hide."""
        for uri in uris:
            inner = next((m for m in self.table.descendants(uri) if not m.in_place), None)
            if inner and record:
                raise ConflictError("Not available in the selected view", resource=record)
            if inner:
                raise ConflictError(
                    f"{inner.target} is mounted inside {uri}. Remove that mount from the view, "
                    "or retry without a view",
                    resource=uri,
                )

    def covers(self, *uris: str, write: bool = False) -> bool:
        return not self._gaps(uris, write=write)

    def occupied(self, uri: str) -> bool:
        """Whether a mount is at this path or below it."""
        return uri in self.table.mounts or uri in self.table.children

    def plain(self, uri: str) -> bool:
        """Whether a directory is the owner's at its original path, with no mount inside."""
        return self.covers(uri) and path_key(uri) not in self.table.children

    def subscribed(self, uri: str) -> bool:
        """Whether a readable file is another user's. A record ID only names the owner's files."""
        mount = self.table.lookup(uri) if uri.startswith(ROOT) else None
        return bool(mount and mount.grant)

    async def preload_source_users(self, grants) -> None:
        users = dict.fromkeys(grant.source_user for grant in grants if grant)
        missing = [user for user in users if user not in self._source_users]
        if len(missing) <= 1:
            return
        try:
            snapshots = await self.manager.view_sources(missing)
        except Exception:
            # Each grant is then read on its own when it is first used.
            return
        self._source_users.update(snapshots)

    async def _source_user(self, grant: Grant, ctx: RequestContext) -> RequestContext:
        key = grant.source_user
        if key not in self._source_users:
            # Concurrent first reads of one grant may repeat the query. They read the same rows.
            self._source_users[key] = (await self.manager.view_sources([key]))[key]
        if not self.approved(grant):
            raise PermissionDeniedError("View source authorization expired. Recreate the view.")
        snapshot = self._source_users[key]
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
        if write and mount.access == "ro":
            raise PermissionDeniedError(f"{mount.target} is read-only in this view", resource=uri)
        source_ctx = (
            await self._source_user(mount.grant, ctx) if mount.grant else replace(ctx, view=None)
        )
        return ResolvedTarget(mount.source_uri(uri), source_ctx, mount)
