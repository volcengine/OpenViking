# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Redis directory indexes and expiry-driven maintenance for the OV writer."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from bisect import bisect_right
from collections import OrderedDict
from contextlib import nullcontext
from datetime import datetime, timedelta, timezone
from itertools import islice
from random import uniform
from typing import TYPE_CHECKING, Any, Sequence
from urllib.parse import quote
from uuid import uuid4
from zoneinfo import ZoneInfo

from openviking.config.ttl import (
    TTL_ROOT_DEPTH,
    TTLIndexType,
    classify_ttl_uri,
    resolve_effective_ttl,
    validate_ttl_root,
)
from openviking.core.namespace import uri_parts
from openviking.observability.log_safety import safe_uri_for_log, short_hash
from openviking.pyagfs.protocols import CacheRuntimeHandleProtocol
from openviking.scheduling.expiry.api import (
    TTL_ITEM_TYPE,
    CallbackRequest,
    CallbackResult,
    CallbackStatus,
    ExpiryRegistration,
    ExpiryScheduler,
    HandlerOptions,
    ItemIdentity,
)
from openviking.server.error_mapping import is_not_found_error
from openviking.server.identity import RequestContext, Role
from openviking.service.task_tracker_concurrency import OwnerLoopDispatcher
from openviking.storage.abstract_overview import ABSTRACT_OVERVIEW_FILENAMES
from openviking.ttl.adapter import TTLBackfillRequest, TTLRecycleRequest, TTLRecycleResult
from openviking_cli.exceptions import (
    ConflictError,
    FailedPreconditionError,
    InvalidArgumentError,
    NotFoundError,
    UnavailableError,
)
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.ttl_config import TTLConfig

if TYPE_CHECKING:
    from openviking.server.api_keys import APIKeyManager
    from openviking.service.core import OpenVikingService

TTLDirectory = tuple[TTLIndexType, str, str, list[str]]

logger = logging.getLogger(__name__)
DAY_MS = 86_400_000
# Observer index walks are read-only diagnostics. Bound one walk so an operator
# status request cannot turn into an unbounded CacheRuntime scan on a large account.
# The bound is strict: at most this many members are read per index.
OBSERVE_SCAN_LIMIT = 1000
# The schema uses Go url.PathEscape, not QueryEscape or Python's default quote.
PATH_SAFE = "-._~$&+:=@"
RESET = """
local intents = cjson.decode(ARGV[3])
local matched = {}
for scope, token in pairs(intents) do
  if redis.call('HGET', KEYS[4], scope) == token then
    table.insert(matched, scope)
  end
end
-- An acknowledged or superseded automatic reset must not erase new progress.
if next(intents) and #matched == 0 then return 2 end
redis.call('DEL', KEYS[2])
redis.call('HSET', KEYS[1], 'roots', ARGV[1], 'checkpoint', ARGV[2], 'discover', ARGV[4])
redis.call('SADD', KEYS[3], 'initial')
if ARGV[4] == '0' then
  for _, scope in ipairs(matched) do redis.call('HDEL', KEYS[4], scope) end
end
return 1
"""
INITIAL = """
local roots = redis.call('HGET', KEYS[1], 'roots')
local discover = redis.call('HGET', KEYS[1], 'discover') == '1'
if roots and roots ~= ARGV[1] and not discover then return 0 end
if not roots or discover then redis.call('HSET', KEYS[1], 'roots', ARGV[1]) end
redis.call('HSETNX', KEYS[1], 'checkpoint', ARGV[2])
redis.call('HSET', KEYS[1], 'discover', ARGV[4])
if not redis.call('GET', KEYS[2]) then redis.call('SADD', KEYS[3], 'initial') end
return 1
"""
REMOVE = """
local score = redis.call('ZSCORE', KEYS[1], ARGV[1])
if score and tonumber(score) == tonumber(ARGV[2]) then
  return redis.call('ZREM', KEYS[1], ARGV[1])
end
return 0
"""
READ_INITIAL = """
local intents = {}
local fields = redis.call('HGETALL', KEYS[4])
for i = 1, #fields, 2 do intents[fields[i]] = fields[i + 1] end
local encoded = '{}'
if #fields > 0 then encoded = cjson.encode(intents) end
return {redis.call('HGET', KEYS[1], 'roots') or '',
        redis.call('HGET', KEYS[1], 'checkpoint') or '',
        redis.call('GET', KEYS[2]) or '',
        tostring(redis.call('SISMEMBER', KEYS[3], 'initial')), encoded,
        redis.call('HGET', KEYS[1], 'discover') or '0'}
"""
COMPLETE_INITIAL = """
redis.call('SET', KEYS[1], ARGV[1])
redis.call('SREM', KEYS[2], ARGV[2])
return 1
"""
TTL_SCRIPTS = {
    "ttl.v1.complete_initial": COMPLETE_INITIAL,
    "ttl.v1.initial": INITIAL,
    "ttl.v1.read_initial": READ_INITIAL,
    "ttl.v1.remove": REMOVE,
    "ttl.v1.reset": RESET,
}


def directory(uri: str) -> TTLDirectory | None:
    """Return (index type, policy root, recycle unit, date components)."""
    try:
        parts = uri_parts(uri)
    except (TypeError, ValueError):
        return None
    kind = classify_ttl_uri(uri)
    if kind is None:
        return None
    root_depth = TTL_ROOT_DEPTH[kind]
    root = "viking://" + "/".join(parts[:root_depth])
    unit_depth = 1 if kind == "sessions" else 3
    if len(parts) < root_depth + unit_depth:
        return None
    date_parts = parts[root_depth : root_depth + unit_depth]
    if kind == "sessions" and date_parts[0] in ABSTRACT_OVERVIEW_FILENAMES:
        return None
    if kind != "sessions":
        if not re.fullmatch(r"\d{4}/\d{2}/\d{2}", "/".join(date_parts)):
            return None
        try:
            datetime(*map(int, date_parts))
        except ValueError:
            return None
    return kind, root, root + "/" + "/".join(date_parts), date_parts


def next_check_ms(resource_id: str, now_ms: int) -> int:
    """Preserve the Server's FNV-1a32 hourly offset; skip missed windows."""
    value = 2166136261
    for byte in resource_id.encode():
        value = ((value ^ byte) * 16777619) & 0xFFFFFFFF
    hour = 3_600_000
    due = now_ms // hour * hour + value % 3600 * 1000
    return due if due > now_ms else due + hour


def _script_text(value: bytes | str | int) -> str:
    """Convert CacheRuntime script scalar output to text."""
    return value.decode() if isinstance(value, bytes) else str(value)


class DirectoryTTL:
    def __init__(
        self,
        *,
        resource_id: str,
        cache_runtime: CacheRuntimeHandleProtocol,
        writer: bool = True,
        timezone_name: str | None = None,
        batch_size: int = 256,
        batch_interval: float = 0.05,
        stat_rate: int = 200,
        delete_interval: float = 0.05,
        read_timeout: float = 0.2,
        retry_limit: int = 10000,
    ) -> None:
        if not resource_id or not 1 <= batch_size <= 512 or stat_rate <= 0 or batch_interval < 0:
            raise ValueError("invalid TTL resource or rate limits")
        self.resource_id = resource_id
        self.cache_runtime = cache_runtime
        for script_id, redis_lua in TTL_SCRIPTS.items():
            cache_runtime.register_script(script_id, redis_lua)
        self.writer = writer
        # With no override, naive date timestamps use the writer's existing
        # local timezone, just like its date-directory generation fallback.
        self.zone = ZoneInfo(timezone_name) if timezone_name else None
        self.batch_size, self.stat_rate = batch_size, stat_rate
        self.batch_interval = batch_interval
        self.delete_interval, self.read_timeout = delete_interval, read_timeout
        self.retry_limit = retry_limit
        self._task = None
        self._registration_task = None
        self._started = False
        self._maintenance_started = False
        self._closed = False
        self._wake = asyncio.Event()
        self._registration_wake = asyncio.Event()
        self._pending = set()
        self._locks = {}
        self._stop_scan = set()
        self._retry = {}
        self.registration_dropped_total = 0
        self._recycle_lock = asyncio.Lock()
        self._registration_lock = asyncio.Lock()
        self._scheduler: ExpiryScheduler | None = None
        self._scheduled: set[str] = set()
        self._recycle: set[str] = set()
        self._recycle_after_ms = 0
        self._dispatcher = OwnerLoopDispatcher()
        self._user_policies = OrderedDict()
        self._user_loads = {}

    def bind_runtime(self, service: OpenVikingService, account_manager: APIKeyManager) -> None:
        # Bind before queue workers can invoke the write hooks.
        self._dispatcher.bind_current_loop()
        self.fs = service.viking_fs
        self.manager = service.runtime_config_manager
        self.account_manager = account_manager

    def supports_config(self) -> bool:
        return self.writer

    def install_expiry(self, scheduler: ExpiryScheduler) -> None:
        self._scheduler = scheduler
        scheduler.register_handler(
            TTL_ITEM_TYPE,
            self,
            options=HandlerOptions(
                concurrency=1, max_attempts=None, metadata_enabled=False, lazy_start=True
            ),
        )

    @staticmethod
    def _identity(account: str) -> ItemIdentity:
        return ItemIdentity(TTL_ITEM_TYPE, account, "_system", "maintenance")

    async def _schedule(self, account: str, *, force: bool = False) -> bool:
        if self._scheduler is None or (account in self._scheduled and not force):
            return True
        async with self._registration_lock:
            manager = getattr(self, "account_manager", None)
            info = await manager.get_account(account) if manager is not None else {}
            if info is not None and info.get("status") != "deleting":
                await self._scheduler.report(
                    ExpiryRegistration(
                        self._identity(account),
                        due_at_ms=next_check_ms(self.resource_id, time.time_ns() // 1_000_000),
                        timeout_seconds=3600,
                    )
                )
                self._scheduled.add(account)
                return True
        await self.delete_account(account)
        return False

    async def delete_account(self, account: str) -> None:
        """Retire TTL state through the existing durable Account deletion task."""
        self._stop_scan.add(account)
        try:
            async with (
                self._locks.setdefault(account, asyncio.Lock()),
                self._recycle_lock,
                self._registration_lock,
            ):
                self._scheduled.discard(account)
                self._pending.discard(account)
                self._recycle.discard(account)
                for key in list(self._retry):
                    if key[0] == account:
                        self._retry.pop(key, None)
                for key in list(self._user_policies):
                    if key[0] == account:
                        self._user_policies.pop(key, None)
                if self._scheduler is not None:
                    await self._scheduler.unregister(self._identity(account))
                prefix = self.prefix(account)
                await self.cache_runtime.unlink(
                    [
                        *(prefix + kind for kind in TTLIndexType),
                        *(
                            prefix + "backfill:" + name
                            for name in ("initial", "initial:done", "pending", "reset_required")
                        ),
                    ]
                )
        finally:
            self._stop_scan.discard(account)
        logger.info(
            "ttl account state removed resource_hash=%s account_id=%s",
            short_hash(self.resource_id),
            account,
        )

    async def handle(self, request: CallbackRequest) -> CallbackResult:
        if self._closed:
            return CallbackResult(CallbackStatus.RETRY, "stopping")
        account = request.identity.account_id
        # Confirm the next durable wake-up before acknowledging this one.
        # Long-running filesystem work stays outside the short expiry callback.
        if not await self._schedule(account, force=True):
            return CallbackResult(CallbackStatus.COMPLETED, "account_deleted")
        if time.time_ns() // 1_000_000 >= self._recycle_after_ms:
            self._recycle.add(account)
            self._wake_worker()
        return CallbackResult(CallbackStatus.COMPLETED, "maintenance_scheduled")

    def _wake_worker(self) -> None:
        self._wake.set()
        if self.writer and self._maintenance_started and not self._closed and self._recycle:
            if self._task is None or self._task.done():
                self._task = asyncio.create_task(self._run(), name="ttl-maintenance")

    def _wake_registrations(self) -> None:
        self._registration_wake.set()
        if self.writer and self._started and not self._closed:
            if self._registration_task is None or self._registration_task.done():
                self._registration_task = asyncio.create_task(
                    self._flush_registrations(), name="ttl-registration"
                )

    async def _flush_registrations(self) -> None:
        # Coalesce a commit's writes without delaying the business request.
        await asyncio.sleep(min(self.batch_interval, 0.05))
        delay = 1
        while self._retry and not self._closed:
            self._registration_wake.clear()
            try:
                await self._retry_writes()
            except Exception as exc:
                logger.info(
                    "ttl registration retry pending=%d delay_max_seconds=%d error_type=%s",
                    len(self._retry),
                    delay,
                    type(exc).__name__,
                    extra={
                        "degraded": True,
                        "queue_depth": len(self._retry),
                        "error_type": type(exc).__name__,
                    },
                )
                try:
                    await asyncio.wait_for(
                        self._registration_wake.wait(), uniform(delay / 2, delay)
                    )
                except TimeoutError:
                    pass
                delay = min(delay * 2, 60)
            else:
                delay = 1
                if self._retry:
                    await asyncio.sleep(self.batch_interval)

    async def patch_configuration(self, settings: dict, account_id: str | None = None) -> None:
        patch = settings["ttl"]

        def may_enable(value):
            if value is None:
                return True
            if isinstance(value, dict):
                return any(may_enable(node) for node in value.values())
            return value != "disabled"

        accounts = []
        if may_enable(patch):
            accounts = (
                [{"account_id": account_id}]
                if account_id is not None
                else await self.account_manager.list_accounts()
            )
            for account in accounts:
                account = account["account_id"]
                pair = await self.policies(account)
                roots = set(self.policy_roots())
                scopes = [root for root in roots if not resolve_effective_ttl(*pair, root).enabled]
                await self._register_reset_intent(account, scopes)
        if account_id is None:
            await self.manager.patch_cluster(settings)
        else:
            await self.manager.patch_account(account_id, settings)

    async def _register_reset_intent(self, account: str, scopes: Sequence[str]) -> None:
        try:
            if scopes:
                token = uuid4().hex
                await self.cache_runtime.hsetnx(
                    self.prefix(account) + "backfill:reset_required",
                    {scope: token.encode() for scope in scopes},
                )
            if not await self._schedule(account):
                raise NotFoundError(account, "account")
        except Exception as exc:
            raise UnavailableError("TTL reset intent registration unavailable") from exc

    async def read_initial(self, account_id: str) -> dict:
        prefix = self.prefix(account_id) + "backfill:"
        try:
            values = await self.cache_runtime.execute_script(
                "ttl.v1.read_initial",
                [
                    prefix + "initial",
                    prefix + "initial:done",
                    prefix + "pending",
                    prefix + "reset_required",
                ],
                [],
            )
            if not isinstance(values, list) or len(values) != 6:
                raise ValueError("invalid TTL initial state script result")
            roots, checkpoint, done, pending, intents, discover = map(_script_text, values)
            return {
                "roots": roots,
                "checkpoint": checkpoint,
                "done": done == "1",
                "pending": pending == "1",
                "reset_required": json.loads(intents),
                "discover": discover == "1",
            }
        except Exception as exc:
            raise UnavailableError("TTL initial state query unavailable") from exc

    async def _initial_roots(self, account: str, pair) -> list[str]:
        ctx = self.context(account)
        roots = set()
        for i, user in enumerate(await self._children("viking://user", ctx)):
            if i % self.batch_size == 0:
                await asyncio.sleep(self.batch_interval)
            config = await self.user_policy(account, uri_parts(user)[1])
            for root in (user + "/memories/events", user + "/sessions"):
                if resolve_effective_ttl(*pair, root, config).enabled:
                    roots.add(root)
            probe = user + "/peers"
            if resolve_effective_ttl(*pair, probe, config).enabled:
                for peer in await self._children(user + "/peers", ctx):
                    roots.add(peer + "/memories/events")
        return sorted(roots)

    def prefix(self, account_id: str) -> str:
        scope = quote(self.resource_id, safe=PATH_SAFE) + "|" + quote(account_id, safe=PATH_SAFE)
        return "ttl:{" + scope + "}:"

    def context(self, account_id: str) -> RequestContext:
        return RequestContext(user=UserIdentifier(account_id, "ttl-internal"), role=Role.ROOT)

    @staticmethod
    def user_roots(user: str) -> list[str]:
        base = f"viking://user/{user}"
        return [
            base + "/sessions",
            base + "/memories/events",
            base + "/peers",
        ]

    def _cache_user_policy(self, key, config) -> None:
        self._user_policies[key] = (time.monotonic(), config)
        self._user_policies.move_to_end(key)
        while len(self._user_policies) > 1024:
            self._user_policies.popitem(last=False)

    async def user_policy(self, account: str, user: str) -> TTLConfig | None:
        """Share one snapshot per user; refresh on demand, not once per directory."""
        key = (account, user)
        cached = self._user_policies.get(key)
        if cached is not None and time.monotonic() - cached[0] < 30:
            return cached[1]

        async def load():
            cached = self._user_policies.get(key)
            if cached is not None and time.monotonic() - cached[0] < 30:
                return cached[1]
            task = self._user_loads.get(key)
            if task is None:
                from openviking.server.user_config import read_user_config

                async def read():
                    try:
                        ctx = RequestContext(user=UserIdentifier(account, user), role=Role.ROOT)
                        value = (await read_user_config(self.fs, ctx)).ttl
                        if self._user_loads.get(key) is not asyncio.current_task():
                            return await self.user_policy(account, user)
                        # A PATCH published while this read was in flight wins.
                        if self._user_policies.get(key) is cached:
                            self._cache_user_policy(key, value)
                        return self._user_policies.get(key, (0, value))[1]
                    finally:
                        if self._user_loads.get(key) is asyncio.current_task():
                            self._user_loads.pop(key, None)

                task = asyncio.create_task(read())
                self._user_loads[key] = task
            return await asyncio.shield(task)

        return await self._dispatcher.run(load)

    async def policy(self, account: str, uri: str, pair=None):
        pair = pair if pair is not None else await self.policies(account)
        parts = uri_parts(uri)
        user = (
            await self.user_policy(account, parts[1]) if classify_ttl_uri(uri) is not None else None
        )
        return resolve_effective_ttl(*pair, uri, user)

    async def _initial_enabled(self, account: str, pair, state) -> bool:
        if self.enabled(pair):
            return True
        roots = set(json.loads(state["roots"]) if state["roots"] else [])
        roots.update(state["reset_required"])
        for (scope, user), (_, config) in list(self._user_policies.items()):
            if scope == account and config is not None:
                roots.update(self.user_roots(user))
        for root in sorted(roots):
            if (await self.policy(account, root, pair)).enabled:
                return True
        return False

    async def prepare_user_configuration(self, ctx, before, after) -> None:
        pair = await self.policies(ctx.account_id)
        opening = [
            root
            for root in self.user_roots(ctx.user.user_id)
            if resolve_effective_ttl(*pair, root, after).enabled
            and not resolve_effective_ttl(*pair, root, before).enabled
        ]
        if not opening:
            return
        await self._register_reset_intent(ctx.account_id, opening)

    async def publish_user_configuration(self, ctx, config) -> None:
        async def publish():
            key = (ctx.account_id, ctx.user.user_id)
            self._user_loads.pop(key, None)
            self._cache_user_policy(key, config)

        await self._dispatcher.run(publish)

    async def policies(self, account_id: str) -> tuple[TTLConfig | None, TTLConfig | None]:
        return await self.manager.resolve_account(
            account_id, lambda v: (v.cluster.ttl, v.account.ttl)
        )

    @classmethod
    def policy_roots(cls) -> list[str]:
        return cls.user_roots("_ttl_")

    @classmethod
    def enabled(cls, pair: tuple[TTLConfig | None, TTLConfig | None]) -> bool:
        return any(resolve_effective_ttl(*pair, uri).enabled for uri in cls.policy_roots())

    def expiry(self, item: TTLDirectory, base: float, days: int) -> float:
        if item[0] == "sessions":
            return base + days * DAY_MS
        dt = datetime(*map(int, item[3]), tzinfo=self.zone) + timedelta(days=days)
        return int(dt.timestamp() * 1000)

    def base(self, item: TTLDirectory) -> int:
        return int(datetime(*map(int, item[3]), tzinfo=self.zone).timestamp() * 1000)

    async def start_reporting(self) -> None:
        self._dispatcher.bind_current_loop()
        self._closed = False
        self._started = True
        if self._retry:
            self._wake_registrations()

    async def start(self) -> None:
        await self.start_reporting()
        self._maintenance_started = True
        self._recycle_after_ms = next_check_ms(self.resource_id, time.time_ns() // 1_000_000)
        if self._recycle:
            self._wake_worker()

    async def aclose(self) -> None:
        self._closed = True
        self._started = False
        self._maintenance_started = False
        self._wake.set()
        self._registration_wake.set()
        if self._registration_task:
            await self._registration_task
            self._registration_task = None
        if self._task:
            await self._task  # Finish in-flight I/O; never cancel a Redis checkpoint write.
            self._task = None
        if self._retry:
            try:
                async with asyncio.timeout(2):
                    while self._retry:
                        await self._retry_writes(closing=True)
            except Exception as exc:
                logger.error(
                    "ttl shutdown left volatile registrations pending=%d error_type=%s",
                    len(self._retry),
                    type(exc).__name__,
                    extra={"queue_depth": len(self._retry), "error_type": type(exc).__name__},
                )

    async def on_post_write(self, uri: str, ctx: RequestContext | None, written_at_ms: int) -> None:
        if not self.writer or ctx is None:
            return
        item = directory(uri)
        if item is None or (item[0] == "sessions" and uri != item[2] + "/messages.jsonl"):
            return
        if item[0] != "sessions" and uri.rsplit("/", 1)[-1] in ABSTRACT_OVERVIEW_FILENAMES:
            return
        base = written_at_ms if item[0] == "sessions" else self.base(item)
        await self._dispatcher.run(
            lambda: self._enqueue_registration((ctx.account_id, item[0], item[2]), base)
        )

    async def _enqueue_registration(self, key: tuple[str, TTLIndexType, str], base: int) -> None:
        # Only an in-memory merge on the write path. The worker owns Redis I/O.
        old = self._retry.get(key)
        if old is None and len(self._retry) >= self.retry_limit:
            self.registration_dropped_total += 1
            logger.error(
                "ttl registration dropped account_id=%s target_id=%s pending=%d dropped_total=%d",
                key[0],
                safe_uri_for_log(key[2]),
                len(self._retry),
                self.registration_dropped_total,
                extra={"queue_depth": len(self._retry), "failed": self.registration_dropped_total},
            )
            return
        was_empty = not self._retry
        self._retry[key] = max(base, old) if old is not None else base
        # Updates to a failed batch must not defeat the worker's retry backoff.
        if was_empty:
            self._wake_registrations()

    async def _register(self, key, base):
        account, kind, uri = key
        await self.cache_runtime.zadd(
            self.prefix(account) + kind,
            [(float(base), uri)],
            **({"only_if_greater": True} if kind == "sessions" else {"only_if_not_exists": True}),
        )

    async def _retry_writes(self, *, closing=False):
        groups = {}
        for (account, kind, uri), base in islice(self._retry.items(), min(self.batch_size, 256)):
            groups.setdefault((account, kind), {})[uri] = base
        error = None
        for (account, kind), entries in groups.items():
            if self._closed and not closing:
                return
            try:
                async with self._registration_lock:
                    pair = await self.policies(account)
                    active = {
                        uri: base
                        for uri, base in entries.items()
                        if self._retry.get((account, kind, uri)) == base
                        and (await self.policy(account, uri, pair)).enabled
                    }
                    if active:
                        await self.cache_runtime.zadd(
                            self.prefix(account) + kind,
                            [(float(base), uri) for uri, base in active.items()],
                            **(
                                {"only_if_greater": True}
                                if kind == "sessions"
                                else {"only_if_not_exists": True}
                            ),
                        )
                if active:
                    await self._schedule(account)
                # Also discard disabled entries; do not remove a concurrent update.
                for uri, base in entries.items():
                    key = (account, kind, uri)
                    if self._retry.get(key) == base:
                        self._retry.pop(key, None)
            except Exception as exc:
                error = exc
                # Do not let one failed account monopolize the bounded head batch.
                for uri in entries:
                    key = (account, kind, uri)
                    if key in self._retry:
                        current = self._retry.pop(key)
                        self._retry[key] = current
                logger.debug(
                    "ttl batch registration failed account_id=%s index_type=%s error_type=%s",
                    account,
                    kind,
                    type(exc).__name__,
                )
        if error is not None:
            raise error

    async def register_initial_backfill(self, request: TTLBackfillRequest) -> None:
        if not self.writer or request.resource_id != self.resource_id:
            raise FailedPreconditionError("TTL request must target this writer")
        account = request.account_id
        pair = await self.policies(account)
        state = await self.read_initial(account)
        if not await self._initial_enabled(account, pair, state):
            raise FailedPreconditionError("TTL is disabled")
        await self._register_initial(request, pair, state, discover=False)

    async def _register_initial(
        self, request: TTLBackfillRequest, pair, state, *, discover=True
    ) -> None:
        account = request.account_id
        if not await self._schedule(account):
            raise FailedPreconditionError("TTL Account is unavailable")
        intents = request.reset_intents or {
            root: token
            for root, token in state["reset_required"].items()
            if (await self.policy(account, root, pair)).enabled
        }
        reset = request.reset or bool(intents)
        roots = request.roots
        if not reset and not state["roots"] and (state["pending"] or state["done"]):
            raise FailedPreconditionError("initial state is missing roots")
        needs_discovery = roots is None and (reset or state["discover"] or not state["roots"])
        if roots is None:
            if needs_discovery and discover:
                roots = await self._initial_roots(account, pair)
                needs_discovery = False
            elif state["roots"]:
                try:
                    roots = json.loads(state["roots"])
                except ValueError as exc:
                    raise FailedPreconditionError("invalid saved initial roots") from exc
                if not isinstance(roots, list):
                    raise FailedPreconditionError("invalid saved initial roots")
            else:
                roots = []
        roots = sorted(set(roots))
        try:
            for root in roots:
                validate_ttl_root(root)
        except ValueError as exc:
            raise InvalidArgumentError(
                "initial roots must be canonical Events or Sessions roots"
            ) from exc
        if request.reset_intents and not request.reset:
            raise InvalidArgumentError("reset intents require reset")
        # Configuration can change while discovery yields. Leave
        # these intents pending rather than acknowledge a scan of closed roots.
        active_intents = {
            root: token
            for root, token in intents.items()
            if (await self.policy(account, root, pair)).enabled
        }
        if intents and not active_intents:
            return
        if not reset and state["done"]:
            return
        if reset:
            self._stop_scan.add(account)
        try:
            async with self._locks.setdefault(account, asyncio.Lock()):
                async with self._recycle_lock if reset else nullcontext():
                    prefix = self.prefix(account) + "backfill:"
                    checkpoint = json.dumps({"root": 0, "stack": []}, separators=(",", ":"))
                    try:
                        result = await self.cache_runtime.execute_script(
                            "ttl.v1.reset" if reset else "ttl.v1.initial",
                            [
                                prefix + "initial",
                                prefix + "initial:done",
                                prefix + "pending",
                                prefix + "reset_required",
                            ],
                            [
                                json.dumps(roots, separators=(",", ":")).encode(),
                                checkpoint.encode(),
                                json.dumps(active_intents, separators=(",", ":")).encode(),
                                b"1" if needs_discovery else b"0",
                            ],
                        )
                    except Exception as exc:
                        raise UnavailableError(
                            "TTL initial registration failed; query state before retry"
                        ) from exc
                    if result == 0:
                        raise ConflictError("initial roots changed; reset is required")
                    if result == 2:
                        return
                    self._pending.add(account)
        finally:
            self._stop_scan.discard(account)
        logger.info(
            "ttl initial registered resource_hash=%s account_id=%s mode=%s",
            short_hash(self.resource_id),
            account,
            "reset" if reset else "resume",
        )

    async def _resume_initial(self, account: str, *, discover=True) -> None:
        state = await self.read_initial(account)
        if state["done"] and not state["reset_required"]:
            return
        pair = await self.policies(account)
        if not await self._initial_enabled(account, pair, state):
            self._pending.discard(account)
            return
        await self._register_initial(
            TTLBackfillRequest(self.resource_id, account), pair, state, discover=discover
        )

    async def _run(self):
        delay = 1
        while not self._closed:
            self._wake.clear()
            failed = False
            failed_accounts = 0
            # Only expiry callbacks admit Accounts to a maintenance round.
            for account in self._recycle.copy():
                if self._closed:
                    break
                try:
                    await self._resume_initial(account)
                    if account in self._pending and not self._closed:
                        async with self._locks.setdefault(account, asyncio.Lock()):
                            await self._scan(account)
                    elif not self._closed:
                        result = await self._recycle_registered(
                            TTLRecycleRequest(self.resource_id, account)
                        )
                        logger.info(
                            "ttl recycle completed resource_hash=%s account_id=%s scanned=%d deleted=%d skipped=%d failed=%d",
                            short_hash(self.resource_id),
                            account,
                            result.scanned,
                            result.deleted,
                            result.skipped,
                            result.failed,
                            extra={
                                "total": result.scanned,
                                "skipped": result.skipped,
                                "failed": result.failed,
                                "degraded": result.failed > 0,
                            },
                        )
                    self._recycle.discard(account)
                except Exception as exc:
                    failed = True
                    failed_accounts += 1
                    logger.debug(
                        "ttl maintenance failed account_id=%s error_type=%s",
                        account,
                        type(exc).__name__,
                    )
            delay = min(delay * 2, 60) if failed else 1
            if failed_accounts:
                logger.info(
                    "ttl maintenance retry failed_accounts=%d delay_max_seconds=%d",
                    failed_accounts,
                    delay,
                    extra={"degraded": True, "failed": failed_accounts},
                )
            if not self._recycle:
                return
            try:
                await asyncio.wait_for(self._wake.wait(), uniform(delay / 2, delay))
            except TimeoutError:
                pass

    async def _children(self, uri, ctx):
        await asyncio.sleep(self.batch_interval)
        try:
            entries = await self.fs.ls(
                uri,
                ctx=ctx,
                node_limit=None,
                include_abstract=False,
                show_all_hidden=True,
            )
        except Exception as exc:
            if is_not_found_error(exc):
                return []
            raise
        return sorted(e["uri"].rstrip("/") for e in entries if e.get("isDir"))

    async def _scan(self, account):
        cache = self.cache_runtime
        prefix = self.prefix(account) + "backfill:"
        if not await cache.sismember(prefix + "pending", b"initial"):
            self._pending.discard(account)
            return
        if await cache.get(prefix + "initial:done") == b"1":
            await cache.execute_script(
                "ttl.v1.complete_initial",
                [prefix + "initial:done", prefix + "pending"],
                [b"1", b"initial"],
            )
            self._pending.discard(account)
            return
        state = await cache.hgetall(prefix + "initial")
        if state.get("discover") == b"1":
            return  # Scope discovery belongs to the scheduled maintenance round.
        if not state.get("roots") or not state.get("checkpoint"):
            raise FailedPreconditionError("pending initial has incomplete state")
        roots = json.loads(state["roots"])
        checkpoint = json.loads(state["checkpoint"])
        ctx = self.context(account)
        listings = {}
        while checkpoint["root"] < len(roots):
            if self._closed or account in self._stop_scan:
                return
            root = roots[checkpoint["root"]]
            pair = await self.policies(account)
            if not (await self.policy(account, root, pair)).enabled:
                # A disabled root does not block other enabled roots in the account.
                # Reopening this root requires the persisted initial reset.
                checkpoint["root"] += 1
                checkpoint["stack"] = []
                listings.clear()
                await cache.hset(
                    prefix + "initial",
                    {"checkpoint": json.dumps(checkpoint, separators=(",", ":")).encode()},
                )
                continue
            stack = checkpoint["stack"]
            if not stack:
                stack.append({"uri": root, "last": ""})
            frame = stack[-1]
            if frame["uri"] not in listings:
                listings[frame["uri"]] = await self._children(frame["uri"], ctx)
            cached = listings[frame["uri"]]
            start = bisect_right(cached, frame["last"])
            if start == len(cached):
                listings.pop(frame["uri"])
                stack.pop()
                if not stack:
                    checkpoint["root"] += 1
                await cache.hset(
                    prefix + "initial",
                    {"checkpoint": json.dumps(checkpoint, separators=(",", ":")).encode()},
                )
                continue
            # Stop at Session or valid date directories. Never list their contents.
            leaf = root.endswith("/sessions") or len(stack) == 3
            if not leaf:
                child = cached[start]
                frame["last"] = child
                stack.append({"uri": child, "last": ""})
                continue
            batch = cached[start : start + self.batch_size]
            items = [(u, directory(u)) for u in batch]
            items = [(u, item) for u, item in items if item is not None]
            if items:
                await asyncio.sleep(self.batch_interval)
                index = self.prefix(account) + items[0][1][0]
                scores = await cache.zmscore(index, [u for u, _ in items])
                additions = {}
                for (uri, item), score in zip(items, scores, strict=True):
                    if score is not None:
                        continue
                    if item[0] == "sessions":
                        await asyncio.sleep(1 / self.stat_rate)
                        try:
                            stat = await self.fs.stat_raw(uri + "/messages.jsonl", ctx=ctx)
                        except Exception as exc:
                            if is_not_found_error(exc):
                                continue
                            raise
                        additions[uri] = self.modtime(stat)
                    else:
                        additions[uri] = self.base(item)
                if additions:
                    await cache.zadd(
                        index,
                        [(float(base), uri) for uri, base in additions.items()],
                        only_if_not_exists=True,
                    )
            # A failed/unknown ZADD must never advance the persisted checkpoint.
            frame["last"] = batch[-1]
            await cache.hset(
                prefix + "initial",
                {"checkpoint": json.dumps(checkpoint, separators=(",", ":")).encode()},
            )
        if self._closed or account in self._stop_scan:
            return
        await cache.execute_script(
            "ttl.v1.complete_initial",
            [prefix + "initial:done", prefix + "pending"],
            [b"1", b"initial"],
        )
        self._pending.discard(account)
        logger.info("ttl initial completed account_id=%s", account)

    @staticmethod
    def modtime(stat):
        value = stat.get("modTime") or stat.get("ModTime")
        if not isinstance(value, str):
            raise ValueError("messages.jsonl has no valid ModTime")
        return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)

    async def resolve_expires_at(
        self, uris: Sequence[str], ctx: RequestContext | None
    ) -> dict[str, str | None]:
        result = dict.fromkeys(uris)
        if ctx is None:
            return result
        pair = await self.policies(ctx.account_id)
        sessions = {}
        now = {}
        for uri in uris:
            item = directory(uri)
            if item is None:
                continue
            policy = await self.policy(ctx.account_id, item[1], pair)
            if not policy.enabled:
                continue
            if item[0] == "sessions":
                sessions.setdefault(item[2], []).append((uri, item, policy.days))
            else:
                now[uri] = self.expiry(item, self.base(item), policy.days)
        if sessions:
            try:
                async with asyncio.timeout(self.read_timeout):
                    scores = await self.cache_runtime.zmscore(
                        self.prefix(ctx.account_id) + "sessions", list(sessions)
                    )
                for entries, score in zip(sessions.values(), scores, strict=True):
                    if score is not None:
                        for uri, item, days in entries:
                            now[uri] = self.expiry(item, score, days)
            except Exception as exc:
                logger.info(
                    "ttl expiry read unavailable; omitting session expiry account_id=%s error_type=%s",
                    ctx.account_id,
                    type(exc).__name__,
                    extra={"degraded": True, "error_type": type(exc).__name__},
                )
        for uri, ms in now.items():
            result[uri] = (
                datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat().replace("+00:00", "Z")
            )
        return result

    async def observe(self, account_id: str | None) -> dict[str, Any]:
        """Return a read-only status snapshot for observer endpoints.

        This never mutates indexes, backfill state, reset intents or maintenance
        scheduling. It only reads CacheRuntime keys, the published policy pair and
        this process's in-memory queues. Directory URIs and reset-intent tokens are
        reduced to counts, so the snapshot stays safe for operator views.
        """
        now_ms = time.time_ns() // 1_000_000
        accounts = await self._observe_accounts(account_id)
        return {
            # Deployment-level state. Account identifiers are reported as counts
            # here; per-account detail is limited to the accounts this call covers.
            "enabled": True,
            "writer": self.writer,
            "resource_id_hash": short_hash(self.resource_id),
            "scheduler_registered": self._scheduler is not None,
            "reporting_started": self._started,
            "maintenance_started": self._maintenance_started,
            "closed": self._closed,
            "scheduled_account_count": len(self._scheduled),
            "pending_initial_account_count": len(self._pending),
            "recycle_queued_account_count": len(self._recycle),
            "registration_retry_depth": len(self._retry),
            "registration_dropped_total": self.registration_dropped_total,
            "next_recycle_after_ms": self._recycle_after_ms,
            "scan_limit": OBSERVE_SCAN_LIMIT,
            "accounts": [await self._observe_account(account, now_ms) for account in accounts],
        }

    async def _observe_accounts(self, account_id: str | None) -> list[str]:
        """Resolve which accounts one observation covers without mutating state."""
        if account_id is not None:
            return [account_id]
        manager = getattr(self, "account_manager", None)
        if manager is not None:
            try:
                listed = await manager.list_accounts()
            except Exception as exc:
                logger.info(
                    "ttl observer account listing unavailable; reporting tracked accounts "
                    "error_type=%s",
                    type(exc).__name__,
                    extra={"degraded": True, "error_type": type(exc).__name__},
                )
            else:
                return sorted(
                    {str(entry["account_id"]) for entry in listed if entry.get("account_id")}
                )
        # Local dev mode has no user registry; report the accounts this process tracks.
        return sorted(self._scheduled | self._pending | self._recycle)

    async def _observe_account(self, account: str, now_ms: int) -> dict[str, Any]:
        """Summarize one account's policies, backfill progress and index statistics."""
        entry: dict[str, Any] = {"account_id": account, "error": None}
        # Resolve the published policy pair once; index classification reuses it.
        pair: tuple[TTLConfig | None, TTLConfig | None] | None = None
        try:
            pair = await self.policies(account)
            entry["policies"] = {
                name: config.model_dump(by_alias=True, exclude_none=True) if config else {}
                for name, config in (("cluster", pair[0]), ("account", pair[1]))
            }
        except Exception as exc:
            entry["policies"] = None
            entry["error"] = type(exc).__name__
        try:
            entry["initial"] = await self._observe_initial(account)
        except Exception as exc:
            entry["initial"] = None
            entry["error"] = entry["error"] or type(exc).__name__
        # Index statistics never raise out of one account: an unavailable index is
        # reported as None so the remaining indexes and accounts stay observable.
        indexes: dict[str, Any] = {}
        for kind in (TTLIndexType.USER_EVENTS, TTLIndexType.PEER_EVENTS, TTLIndexType.SESSIONS):
            try:
                indexes[kind.value] = await self._observe_index(account, kind, pair, now_ms)
            except Exception as exc:
                indexes[kind.value] = None
                entry["error"] = entry["error"] or type(exc).__name__
        entry["indexes"] = indexes
        return entry

    async def _observe_initial(self, account: str) -> dict[str, Any]:
        """Summarize backfill state without exposing roots or reset-intent tokens."""
        state = await self.read_initial(account)
        roots = json.loads(state["roots"]) if state["roots"] else []
        return {
            "done": bool(state["done"]),
            "pending": bool(state["pending"]),
            "discover": bool(state["discover"]),
            "checkpoint": bool(state["checkpoint"]),
            "roots_count": len(roots),
            "reset_required_count": len(state["reset_required"]),
        }

    async def _observe_index(
        self,
        account: str,
        kind: TTLIndexType,
        pair: tuple[TTLConfig | None, TTLConfig | None] | None,
        now_ms: int,
    ) -> dict[str, Any]:
        """Summarize one directory index: size, base-time range and expiry horizons."""
        cache = self.cache_runtime
        key = self.prefix(account) + kind
        count = await cache.zcard(key)
        summary: dict[str, Any] = {
            "count": count,
            "scanned": 0,
            "truncated": False,
            "oldest_base_ms": None,
            "newest_base_ms": None,
            "expired": 0,
            "due_7d": 0,
            "due_30d": 0,
            "due_90d": 0,
            "later": 0,
            "policy_disabled": 0,
            "unclassified": 0,
        }
        if count == 0:
            return summary
        resolved = pair if pair is not None else await self.policies(account)
        # Members are score-ordered, so the first walked member is the oldest base.
        offset = 0
        while offset < min(count, OBSERVE_SCAN_LIMIT):
            # Trim the last page so one walk never reads past the bound.
            page = await cache.zrangebyscore(
                key,
                float("-inf"),
                float("inf"),
                min(self.batch_size, OBSERVE_SCAN_LIMIT - offset),
                offset=offset,
            )
            if not page:
                break
            for uri, score in page:
                summary["scanned"] += 1
                if summary["oldest_base_ms"] is None:
                    summary["oldest_base_ms"] = int(score)
                await self._observe_member(account, uri, int(score), resolved, now_ms, summary)
            offset += len(page)
        summary["truncated"] = offset < count
        # The newest base is one bounded read at the end of the score-ordered index.
        newest = await cache.zrangebyscore(key, float("-inf"), float("inf"), 1, offset=count - 1)
        if newest:
            summary["newest_base_ms"] = int(newest[0][1])
        if summary["unclassified"]:
            logger.info(
                "ttl observer could not classify index members account_id=%s index_type=%s "
                "unclassified=%d",
                account,
                kind.value,
                summary["unclassified"],
                extra={"degraded": True, "skipped": summary["unclassified"]},
            )
        return summary

    async def _observe_member(
        self,
        account: str,
        uri: str,
        base_ms: int,
        pair: tuple[TTLConfig | None, TTLConfig | None],
        now_ms: int,
        summary: dict[str, Any],
    ) -> None:
        """Classify one indexed directory into an expiry horizon bucket."""
        item = directory(uri)
        if item is None:
            summary["unclassified"] += 1
            return
        try:
            policy = await self.policy(account, item[1], pair)
        except Exception:
            # A member whose policy cannot be read is reported, never guessed.
            summary["unclassified"] += 1
            return
        if not policy.enabled:
            summary["policy_disabled"] += 1
            return
        remaining = self.expiry(item, base_ms, policy.days) - now_ms
        if remaining <= 0:
            summary["expired"] += 1
        elif remaining <= 7 * DAY_MS:
            summary["due_7d"] += 1
        elif remaining <= 30 * DAY_MS:
            summary["due_30d"] += 1
        elif remaining <= 90 * DAY_MS:
            summary["due_90d"] += 1
        else:
            summary["later"] += 1

    async def recycle_due(self, request: TTLRecycleRequest) -> TTLRecycleResult:
        if not self.writer or request.resource_id != self.resource_id:
            raise FailedPreconditionError("TTL request must target this writer")
        if request.max_base_time_ms is None:
            await self._resume_initial(request.account_id, discover=False)
        result = await self._recycle_registered(request)
        if result.failed:
            logger.info(
                "ttl recycle degraded account_id=%s scanned=%d deleted=%d skipped=%d failed=%d",
                request.account_id,
                result.scanned,
                result.deleted,
                result.skipped,
                result.failed,
                extra={
                    "degraded": True,
                    "total": result.scanned,
                    "skipped": result.skipped,
                    "failed": result.failed,
                },
            )
        return result

    async def _recycle_registered(self, request: TTLRecycleRequest) -> TTLRecycleResult:
        if self._recycle_lock.locked():
            raise ConflictError("TTL recycle round is already running")
        counts = {"scanned": 0, "deleted": 0, "skipped": 0, "failed": 0}
        account = request.account_id
        async with self._recycle_lock:
            cache = self.cache_runtime
            prefix = self.prefix(account)
            if await cache.get(prefix + "backfill:initial:done") != b"1":
                return TTLRecycleResult()
            cutoff = request.max_base_time_ms
            if cutoff is None:
                if not any([await cache.zcard(prefix + kind) for kind in TTLIndexType]):
                    return TTLRecycleResult()
                cutoff = await self._recycle_cutoff(account)
                if cutoff is None:
                    return TTLRecycleResult()
            ctx = self.context(account)
            for kind in ("user_events", "peer_events", "sessions"):
                offset = 0
                while not self._closed:
                    await asyncio.sleep(self.batch_interval)
                    candidates = await cache.zrangebyscore(
                        prefix + kind,
                        float("-inf"),
                        cutoff,
                        min(request.limit, self.batch_size),
                        offset=offset,
                    )
                    if not candidates:
                        break
                    if await cache.get(prefix + "backfill:initial:done") != b"1":
                        return TTLRecycleResult(**counts)
                    removed = 0
                    for uri, score in candidates:
                        if self._closed or account in self._stop_scan:
                            return TTLRecycleResult(**counts)
                        counts["scanned"] += 1
                        try:
                            did_delete, did_remove = await self._delete(account, uri, score, ctx)
                            counts["deleted" if did_delete else "skipped"] += 1
                            removed += did_remove
                        except Exception as exc:
                            counts["failed"] += 1
                            logger.debug(
                                "ttl recycle candidate failed account_id=%s target_id=%s error_type=%s",
                                account,
                                safe_uri_for_log(uri),
                                type(exc).__name__,
                            )
                    offset += len(candidates) - removed
        return TTLRecycleResult(**counts)

    async def _recycle_cutoff(self, account: str) -> int | None:
        # Use the current user registry, not initial roots or an incomplete cache.
        # Changes after this snapshot enter the next hourly round.
        pair = await self.policies(account)
        roots = self.policy_roots()

        def minimum(config, days=None):
            for root in roots:
                value = resolve_effective_ttl(*pair, root, config).days
                if value is not None and (days is None or value < days):
                    days = value
            return days

        days = minimum(None)
        if days != 1:
            manager = getattr(self, "account_manager", None)
            if manager is None:
                # Local dev mode has no user registry; use the safe lower bound.
                return time.time_ns() // 1_000_000
            users = await manager.list_users_page(account, limit=None, expose_key=False)
            for i, user in enumerate(users["users"]):
                if i % self.batch_size == 0:
                    await asyncio.sleep(self.batch_interval)
                days = minimum(await self.user_policy(account, user["user_id"]), days)
                if days == 1:
                    break
        if days is None:
            return None
        return time.time_ns() // 1_000_000 - (days - 1) * DAY_MS

    async def _delete(self, account, uri, score, ctx):
        item = directory(uri)
        if item is None or item[2] != uri:
            return False, 0
        # Every valid TTL is at least one day. Skip young entries without loading
        # user configuration; Events retain their existing calendar-day semantics.
        if self.expiry(item, score, 1) > time.time_ns() // 1_000_000:
            return False, 0
        policy = await self.policy(account, item[1])
        if (
            not policy.enabled
            or self.expiry(item, score, policy.days) > time.time_ns() // 1_000_000
        ):
            return False, 0
        await asyncio.sleep(self.delete_interval)
        path = self.fs._uri_to_path(uri, ctx=ctx)
        agfs = self.fs._async_agfs
        lease = await agfs.pathlock_acquire_tree(path)
        try:
            if await self.cache_runtime.get(self.prefix(account) + "backfill:initial:done") != b"1":
                return False, 0
            policy = await self.policy(account, item[1])
            if not policy.enabled:
                return False, 0
            base = score
            if item[0] == "sessions":
                try:
                    base = self.modtime(await self.fs.stat_raw(uri + "/messages.jsonl", ctx=ctx))
                except Exception as exc:
                    if not is_not_found_error(exc):
                        raise
            if self.expiry(item, base, policy.days) > time.time_ns() // 1_000_000:
                await self._register((account, item[0], uri), base)
                return False, int(base > score)
            try:
                await self.fs.rm(uri, recursive=True, ctx=ctx, lease_ref=lease)
            except Exception as exc:
                if not is_not_found_error(exc):
                    raise
            removed = await self.cache_runtime.execute_script(
                "ttl.v1.remove",
                [self.prefix(account) + item[0]],
                [uri.encode(), str(score).encode()],
            )
            return True, int(removed)
        finally:
            await agfs.pathlock_release(lease)
