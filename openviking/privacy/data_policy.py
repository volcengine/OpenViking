# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Owner-scoped GLOBAL and frozen data policies with shared TTL and FIFO caching."""

from __future__ import annotations

import logging
import threading
from collections import OrderedDict
from contextlib import asynccontextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from time import monotonic
from typing import TYPE_CHECKING, Any, AsyncIterator, Literal, Optional, Sequence, cast

from jinja2 import Environment, FileSystemLoader, StrictUndefined

from openviking.core.global_policy import (
    GlobalAccessPolicy,
    PolicyPathScope,
    global_policy_from_source,
)
from openviking.core.namespace import owner_fields_for_uri, relative_uri_path, uri_parts
from openviking.server.account_stores.models import validate_frozen_files
from openviking.server.error_mapping import is_not_found_error
from openviking.server.identity import RequestContext, Role
from openviking.storage.pathlock_transfer import PathLockGuard
from openviking.system_assets import SYSTEM_ASSETS_DIR
from openviking_cli.exceptions import FailedPreconditionError, NotFoundError, PermissionDeniedError
from openviking_cli.session.user_id import UserIdentifier

if TYPE_CHECKING:
    from openviking.server.account_stores.base import AccountStore
    from openviking.storage.viking_fs import VikingFS

LOGGER = logging.getLogger(__name__)

POLICY_CACHE_TTL_SECONDS = 600
POLICY_CACHE_MAX_ENTRIES = 10_000
_POLICY_FILENAME = "GLOBAL_POLICY.md"
_POLICY_URI = f"viking://user/{{owner_user_id}}/{_POLICY_FILENAME}"
_POLICY_TEMPLATES = Environment(
    loader=FileSystemLoader(SYSTEM_ASSETS_DIR / "user"),
    auto_reload=False,
    undefined=StrictUndefined,
    trim_blocks=True,
    keep_trailing_newline=True,
)


def is_user_global_policy_uri(uri: str) -> bool:
    """Identify the policy file that the GLOBAL access evaluator reads directly."""
    parts = uri_parts(uri)
    return len(parts) == 3 and parts[0] == "user" and parts[2] == _POLICY_FILENAME


async def ensure_global_policy_file(
    viking_fs: "VikingFS",
    ctx: RequestContext,
    *,
    language: Literal["zh-CN", "en"] = "en",
    lease_ref: Any = None,
) -> None:
    """Create a missing GLOBAL_POLICY.md with shared rules and a localized body."""
    uri = _POLICY_URI.format(owner_user_id=ctx.user.user_id)
    try:
        await viking_fs.read_file(uri, ctx=ctx)
    except (FileNotFoundError, NotFoundError):
        pass
    else:
        return

    if lease_ref is None:
        guard = PathLockGuard(viking_fs._async_agfs)
        try:
            path = viking_fs._uri_to_path(uri, ctx=ctx)
            lease = await guard.acquire(
                lambda: viking_fs._async_agfs.pathlock_acquire_exact(path, timeout_secs=10.0)
            )
            await ensure_global_policy_file(viking_fs, ctx, language=language, lease_ref=lease)
        finally:
            await guard.close()
        return

    content = _POLICY_TEMPLATES.get_template("GLOBAL_POLICY.md.j2").render(language=language)
    await viking_fs.write_file(uri, content, ctx=ctx, lease_ref=lease_ref)


@dataclass(frozen=True)
class _CacheEntry:
    policy: GlobalAccessPolicy | tuple[str, ...]
    loaded_at: float


class UserDataPolicyService:
    """Load each policy kind lazily for the data owner, using one cache budget.

    GLOBAL parsing and frozen metadata are independent. Failed frozen reads
    propagate; unreadable GLOBAL policies deny delegated reads and are retried.
    """

    def __init__(self, viking_fs: "VikingFS"):
        self._viking_fs = viking_fs
        self._policies: OrderedDict[tuple[str, str, str], _CacheEntry] = OrderedDict()
        self._lock = threading.Lock()
        self._revision = 0
        self._account_store: AccountStore | None = None
        self._deletion_scope: ContextVar[tuple[str, str] | None] = ContextVar(
            "user_data_policy_deletion_scope", default=None
        )

    def for_owner(
        self,
        ctx: RequestContext,
        owner_user_id: Optional[str] = None,
    ) -> GlobalAccessPolicy:
        """Return the snapshot for one owner, reloading it after the TTL."""
        owner = ctx.user.user_id if owner_user_id is None else owner_user_id
        key = (ctx.account_id, owner, "global")
        while True:
            with self._lock:
                now = monotonic()
                entry = self._policies.get(key)
                if entry is not None and now - entry.loaded_at < POLICY_CACHE_TTL_SECONDS:
                    return cast(GlobalAccessPolicy, entry.policy)
                self._policies.pop(key, None)
                revision = self._revision
            policy = self._build(key[0], key[1])
            with self._lock:
                if revision != self._revision:
                    continue
                # Retry transient read failures on the next call.
                if policy.status != "unreadable":
                    self._policies[key] = _CacheEntry(policy=policy, loaded_at=now)
                    self._evict_overflow()
                return policy

    def allows(
        self,
        ctx: RequestContext,
        path: str,
        *,
        owner_user_id: Optional[str] = None,
    ) -> bool:
        """Evaluate one owner-relative path; every non-valid policy denies."""
        return bool(self.for_owner(ctx, owner_user_id).allows_path(path))

    def allows_uri(self, ctx: RequestContext, uri: str) -> bool:
        """Evaluate a user-namespace URI by deriving its owner and relative path."""
        owner = owner_fields_for_uri(uri).get("owner_user_id")
        if not owner:
            return False
        relative = relative_uri_path(f"viking://user/{owner}", uri)
        if relative:
            return self.allows(ctx, relative, owner_user_id=owner)
        policy = self.for_owner(ctx, owner)
        if policy.status != "valid":
            return False
        return policy.default == "allow"

    def status(
        self,
        ctx: RequestContext,
        owner_user_id: Optional[str] = None,
    ) -> str:
        """Return the current cache status for one owner."""
        return str(self.for_owner(ctx, owner_user_id).status)

    def refresh(
        self,
        ctx: RequestContext,
        owner_user_id: Optional[str] = None,
    ) -> bool:
        """Reload one owner's policy now, ignoring the TTL."""
        self.invalidate(ctx, owner_user_id)
        return self.status(ctx, owner_user_id) == "valid"

    def invalidate(
        self,
        ctx: RequestContext,
        owner_user_id: Optional[str] = None,
    ) -> None:
        """Drop one cached entry after its policy file changes."""
        owner = ctx.user.user_id if owner_user_id is None else owner_user_id
        with self._lock:
            self._revision += 1
            self._policies.pop((ctx.account_id, owner, "global"), None)

    def invalidate_account(self, account_id: str) -> None:
        """Drop every cached policy belonging to an account."""
        with self._lock:
            self._revision += 1
            stale = [key for key in self._policies if key[0] == account_id]
            for key in stale:
                del self._policies[key]

    def clear(self) -> None:
        """Drop every cached policy."""
        with self._lock:
            self._revision += 1
            self._policies.clear()

    def bind_account_store(self, store: AccountStore | None) -> None:
        """Attach the persistence source without maintaining backend policy caches."""
        with self._lock:
            self._account_store = store
            self._revision += 1
            self._policies.clear()

    def invalidate_frozen(self, account_id: str, user_id: str) -> None:
        with self._lock:
            self._revision += 1
            self._policies.pop((account_id, user_id, "frozen"), None)

    def invalidate_user(self, account_id: str, user_id: str) -> None:
        with self._lock:
            self._revision += 1
            for kind in ("global", "frozen"):
                self._policies.pop((account_id, user_id, kind), None)

    async def frozen_for_owner(self, ctx: RequestContext, owner_user_id: str) -> tuple[str, ...]:
        """Cache both empty and populated owner snapshots for the same 600-second TTL."""
        key = (ctx.account_id, owner_user_id, "frozen")
        while True:
            with self._lock:
                store = self._account_store
                if store is None:
                    return ()
                now = monotonic()
                entry = self._policies.get(key)
                if entry is not None and now - entry.loaded_at < POLICY_CACHE_TTL_SECONDS:
                    return cast(tuple[str, ...], entry.policy)
                self._policies.pop(key, None)
                revision = self._revision
            # Never hold the process lock across asynchronous backend reads.
            paths = validate_frozen_files(
                await store.get_frozen_files(ctx.account_id, owner_user_id), owner_user_id
            )
            with self._lock:
                # A management write or source change must supersede an older read.
                if revision != self._revision:
                    continue
                self._policies[key] = _CacheEntry(paths, now)
                self._evict_overflow()
                return paths

    async def _all_frozen(self, ctx: RequestContext) -> dict[str, tuple[str, ...]]:
        """Read a complete owner enumeration for operations covering the user namespace."""
        while True:
            with self._lock:
                store = self._account_store
                if store is None:
                    return {}
                revision, now = self._revision, monotonic()
            records = await store.list_frozen_files(ctx.account_id)
            records = {
                owner: validate_frozen_files(paths, owner) for owner, paths in records.items()
            }
            with self._lock:
                if revision != self._revision:
                    continue
                for owner, paths in records.items():
                    key = (ctx.account_id, owner, "frozen")
                    # Keep FIFO insertion order when refreshing an existing entry.
                    self._policies[key] = _CacheEntry(paths, now)
                self._evict_overflow()
                return records

    async def has_frozen_files(
        self, ctx: RequestContext, uri: str, *, recursive: bool = False
    ) -> bool:
        """Return whether this scope contains rules that require a restore preflight."""
        return bool(await self._frozen_in_scope(ctx, uri, recursive=recursive))

    async def _frozen_in_scope(
        self, ctx: RequestContext, uri: str, *, recursive: bool
    ) -> tuple[str, ...]:
        parts = self._viking_fs._safe_uri_parts(uri)
        if len(parts) >= 2 and parts[0] == "user":
            if self._deletion_scope.get() == (ctx.account_id, parts[1]):
                return ()
            paths = await self.frozen_for_owner(ctx, parts[1])
        elif recursive and (not parts or parts == ["user"]):
            paths = tuple(
                path for rules in (await self._all_frozen(ctx)).values() for path in rules
            )
        else:
            return ()
        if not paths:
            return ()
        scope = PolicyPathScope(self._viking_fs._uri_to_path(uri, ctx=ctx), recursive)
        return tuple(
            path
            for path in paths
            if scope.intersection(
                PolicyPathScope(f"/local/{ctx.account_id}/{path[len('viking://') :]}", False)
            )
            is not None
        )

    async def ensure_file_changes_allowed(
        self, uris: Sequence[str], ctx: RequestContext, *, recursive: bool = False
    ) -> None:
        """Enforce freezes regardless of ROOT role, resource ACL or background leases."""
        for uri in dict.fromkeys(uris):
            if await self._frozen_in_scope(ctx, uri, recursive=recursive):
                error = PermissionDeniedError(
                    "File changes are blocked by an account administrator", resource=uri
                )
                error.details["reason"] = "admin_file_frozen"
                raise error

    @asynccontextmanager
    async def authorize_user_deletion(
        self, account_id: str, user_id: str, task_id: str
    ) -> AsyncIterator[None]:
        """Allow identity cleanup only under a current persisted deletion task fence."""
        store = self._account_store
        deletion = await store.get_deletion(account_id, user_id) if store is not None else None
        if deletion is None or deletion["task_id"] != task_id:
            raise FailedPreconditionError("User deletion task no longer owns its deletion fence")
        token = self._deletion_scope.set((account_id, user_id))
        try:
            yield
        finally:
            self._deletion_scope.reset(token)

    def _evict_overflow(self) -> None:
        """Evict the oldest entries while the registry exceeds its bound."""
        while len(self._policies) > POLICY_CACHE_MAX_ENTRIES:
            (account_id, owner_user_id, kind), _ = self._policies.popitem(last=False)
            LOGGER.info(
                "Data policy cache evicted the oldest entry: account=%s owner=%s kind=%s size=%d max=%d",
                account_id,
                owner_user_id,
                kind,
                len(self._policies),
                POLICY_CACHE_MAX_ENTRIES,
            )

    def _build(self, account_id: str, owner_user_id: str) -> GlobalAccessPolicy:
        owner_ctx = RequestContext(
            user=UserIdentifier(account_id, owner_user_id),
            role=Role.USER,
        )
        uri = _POLICY_URI.format(owner_user_id=owner_user_id)
        agfs_path = self._viking_fs._uri_to_path(uri, ctx=owner_ctx)
        try:
            # Encrypted backends need the account context to decrypt the policy
            # source. The account is already encoded in ``agfs_path``; pass it
            # explicitly so the read does not fail with a missing FsContext.
            raw = self._viking_fs.agfs.read(
                agfs_path,
                ctx={"account_id": account_id},
            )
        except Exception as exc:
            if is_not_found_error(exc):
                return global_policy_from_source(None)
            return global_policy_from_source(None, read_error=str(exc))
        return global_policy_from_source(raw)


__all__ = [
    "POLICY_CACHE_MAX_ENTRIES",
    "POLICY_CACHE_TTL_SECONDS",
    "UserDataPolicyService",
    "ensure_global_policy_file",
    "is_user_global_policy_uri",
]
