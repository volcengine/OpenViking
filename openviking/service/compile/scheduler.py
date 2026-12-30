# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Due-slot scheduling for creator-owned Compile configurations.

The persisted next slot is authoritative; Redis wakes the shared execution path
and compensation scans recover missed notifications without changing manual run times.
"""

from __future__ import annotations

import asyncio
import base64
import json
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Optional
from zoneinfo import ZoneInfo

from openviking.core.identifiers import validate_user_id
from openviking.crypto.encryptor import build_credential_encryptor as build_credential_encryptor
from openviking.observability.log_safety import short_hash
from openviking.server.identity import RequestContext, Role
from openviking.service.compile.targets import DEFAULT_TIMEZONE, CompileStore, validate_compile_name
from openviking.service.external_task.service import submission_task_id
from openviking.service.task.domain import TERMINAL_TASK_STATUSES
from openviking.service.task.tracker import get_task_tracker
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    UnavailableError,
)
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils import get_logger

logger = get_logger(__name__)

TZ = ZoneInfo(DEFAULT_TIMEZONE)
COMPILE_TARGET_ITEM_TYPE = "compile_target"
COMPENSATION_SCAN_SECONDS = 6 * 3600.0
CREDENTIAL_PROVIDER = "encrypted_api_key"


def now_iso(now: Optional[datetime] = None) -> str:
    return (now or datetime.now(TZ)).astimezone(TZ).isoformat()


def _period(schedule: Dict[str, Any]) -> timedelta:
    if schedule["frequency"] == "hourly":
        return timedelta(hours=schedule["interval_hours"])
    return timedelta(days=7 if schedule["frequency"] == "weekly" else 1)


def _calendar_slot(schedule: Dict[str, Any], now: datetime, *, future: bool) -> datetime:
    """Find the next or latest daily/weekly local occurrence relative to an absolute instant."""
    zone = ZoneInfo(schedule.get("timezone", DEFAULT_TIMEZONE))
    local = now.astimezone(zone)
    slot = local.replace(
        hour=schedule["hour"], minute=schedule["minute"], second=0, microsecond=0, fold=0
    )
    if schedule["frequency"] == "weekly":
        slot -= timedelta(days=(local.isoweekday() - schedule["weekday"]) % 7)

    def resolve(candidate: datetime) -> datetime:
        """Use the first occurrence of a repeated minute and advance gaps to the first valid minute."""
        while candidate.astimezone(timezone.utc).astimezone(zone) != candidate:
            candidate += timedelta(minutes=1)
        return candidate

    resolved = resolve(slot)
    # Comparing datetimes with the same tzinfo ignores the repeated hour's fold.
    if (resolved.timestamp() > now.timestamp()) == future:
        return resolved
    period = _period(schedule)
    return resolve(slot + period if future else slot - period)


def current_slot(schedule: Dict[str, Any], now: datetime) -> datetime:
    """Return the latest daily or weekly occurrence at or before the supplied instant."""
    return _calendar_slot(schedule, now, future=False)


def next_slot(schedule: Dict[str, Any], now: datetime) -> datetime:
    """Return the first future slot. Hourly schedules start at the next matching local minute."""
    if schedule["frequency"] == "hourly":
        zone = ZoneInfo(schedule.get("timezone", DEFAULT_TIMEZONE))
        instant = now.astimezone(timezone.utc).replace(second=0, microsecond=0)
        while True:
            instant += timedelta(minutes=1)
            local = instant.astimezone(zone)
            if local.minute == schedule["minute"]:
                return local
    return _calendar_slot(schedule, now, future=True)


def _due_slot(record: Dict[str, Any], now: datetime) -> Optional[datetime]:
    """Return the latest unclaimed occurrence, never before the stored first due instant."""
    if not record.get("auto_update") or not record.get("next_triggered_slot"):
        return None
    due = datetime.fromisoformat(record["next_triggered_slot"])
    if due > now:
        return None
    schedule = record["update_schedule"]
    if schedule["frequency"] == "hourly":
        period = _period(schedule)
        slot = due + ((now - due) // period) * period
        slot = slot.astimezone(ZoneInfo(schedule.get("timezone", DEFAULT_TIMEZONE)))
    else:
        slot = current_slot(schedule, now)
        if slot.timestamp() < due.timestamp():
            slot = due
    previous = record.get("last_triggered_slot")
    return slot if previous is None or datetime.fromisoformat(previous) < slot else None


def is_due(record: Dict[str, Any], now: datetime) -> bool:
    """Return whether the saved schedule has an unclaimed slot at or before ``now``."""
    return _due_slot(record, now) is not None


def _schedule_key(owner_user_id: str, compile_name: str, slot_iso: str) -> str:
    """Use the exact persisted slot string for both task submission and lookup."""
    return f"compile-schedule:{owner_user_id}:{compile_name}:{slot_iso}"


async def encrypt_credential(encryptor: Any, ctx: RequestContext) -> Dict[str, str]:
    from openviking.crypto.exceptions import ConfigError

    if not ctx.api_key:
        raise FailedPreconditionError(
            "Scheduled Compile requires an OpenViking API key",
            details={"reason": "COMPILE_CREDENTIAL_INVALID"},
        )
    plaintext = json.dumps({"api_key": ctx.api_key}).encode("utf-8")
    try:
        ciphertext = await encryptor.encrypt(ctx.account_id, plaintext)
    except (OSError, ConfigError) as exc:
        # e.g. the default ~/.openviking/master.key cannot be created or read.
        raise FailedPreconditionError(
            "Cannot load the credential encryption key; configure a readable and writable "
            f"encryption.local.key_file, or another encryption.provider: {exc}",
            details={"reason": "COMPILE_CREDENTIAL_KEY_UNAVAILABLE"},
        ) from exc
    return {"provider": CREDENTIAL_PROVIDER, "ciphertext": base64.b64encode(ciphertext).decode()}


class CompileScheduler:
    """Schedule creator-owned configurations independently of their mutable execution identity."""

    def __init__(
        self,
        compile_service: Any,
        store: CompileStore,
    ) -> None:
        self._compile = compile_service
        self._store = store
        self._expiry: Any = None
        self._identity_resolver: Any = None
        self._group_resolver: Any = None
        self._task: Optional[asyncio.Task] = None
        self._stop = asyncio.Event()
        # Installed by OpenVikingService; see build_credential_encryptor.
        self.credential_encryptor: Any = None

    # ---------- wiring ----------

    def set_identity_resolver(self, resolver: Any, group_resolver: Any) -> None:
        """Install async API-key identity and account/user group resolvers."""
        self._identity_resolver = resolver
        self._group_resolver = group_resolver

    async def save_credential(self, ctx: RequestContext) -> Dict[str, str]:
        """Return the encrypted request key; reject missing keys."""
        return await encrypt_credential(self.credential_encryptor, ctx)

    def install_expiry(self, scheduler: Any) -> None:
        """Register the redis backend handler; call before ExpiryRuntime.start_roles()."""
        from openviking.scheduling.expiry import HandlerOptions

        self._expiry = scheduler
        scheduler.register_handler(
            COMPILE_TARGET_ITEM_TYPE,
            _ExpiryHandler(self),
            options=HandlerOptions(concurrency=4, max_attempts=3, metadata_enabled=False),
        )

    async def start(self) -> None:
        if self._task is None:
            self._stop.clear()
            self._task = asyncio.create_task(self._run())

    async def stop(self) -> None:
        self._stop.set()
        if self._task is not None:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)
            self._task = None

    async def _run(self) -> None:
        while not self._stop.is_set():
            try:
                await self.scan_once()
            except Exception:
                logger.info(
                    "compile scheduler scan failed; retrying next scan", extra={"degraded": True}
                )
            try:
                await asyncio.wait_for(self._stop.wait(), COMPENSATION_SCAN_SECONDS)
            except asyncio.TimeoutError:
                pass

    # ---------- discovery ----------

    async def scan_once(self, now: Optional[datetime] = None) -> None:
        now = now or datetime.now(timezone.utc)
        async for account_id, compile_name, record in self._store.list_configs(auto_update=True):
            try:
                owner_user_id = record["execution_context"]["owner_user_id"]
                if is_due(record, now):
                    await self.trigger_if_due(account_id, owner_user_id, compile_name, now)
                elif record["auto_update"]:
                    await self.reschedule(account_id, owner_user_id, compile_name, record)
            except Exception:
                logger.debug(
                    "compile schedule check failed name_hash=%s", short_hash(str(compile_name))
                )

    async def reschedule(
        self,
        account_id: str,
        owner_user_id: str,
        compile_name: str,
        record: Dict[str, Any],
        *,
        raise_on_error: bool = False,
    ) -> None:
        """Mirror the persisted slot in Redis without advancing it or changing execution state."""
        if self._expiry is None:
            if raise_on_error and record["auto_update"]:
                raise FailedPreconditionError(
                    "Scheduled Compile requires a configured Redis scheduler"
                )
            return
        from openviking.scheduling.expiry import ExpiryMode, ExpiryRegistration, ItemIdentity

        identity = ItemIdentity(COMPILE_TARGET_ITEM_TYPE, account_id, owner_user_id, compile_name)
        try:
            if record["auto_update"] and record["next_triggered_slot"]:
                due = datetime.fromisoformat(record["next_triggered_slot"])
                await self._expiry.report(
                    ExpiryRegistration(
                        identity=identity,
                        due_at_ms=int(due.timestamp() * 1000),
                        timeout_seconds=int(_period(record["update_schedule"]).total_seconds()),
                        mode=ExpiryMode.IDLE_ONESHOT,
                    )
                )
            else:
                await self._expiry.unregister(identity)
        except Exception as exc:
            (logger.debug if raise_on_error else logger.info)(
                "compile reschedule failed name_hash=%s error_type=%s",
                short_hash(str(compile_name)),
                type(exc).__name__,
                extra={"error_type": type(exc).__name__},
            )
            if raise_on_error:
                raise UnavailableError(
                    "compile scheduler", "Cannot register scheduled Compile"
                ) from exc

    async def _previous_task_active(
        self, account_id: str, owner_user_id: str, compile_name: str, previous: str
    ) -> bool:
        """Look up the owner's task for the previous slot. Missing or terminal tasks allow a run."""
        owner = RequestContext(user=UserIdentifier(account_id, owner_user_id), role=Role.USER)
        task_id = submission_task_id(
            owner,
            self._compile.task_type,
            self._compile.task_id_prefix,
            _schedule_key(owner_user_id, compile_name, previous),
        )
        key = (task_id, account_id, owner_user_id)
        status = (await get_task_tracker().get_task_statuses([key], bypass_cache=True)).get(key)
        return status is not None and status not in TERMINAL_TASK_STATUSES

    async def trigger_if_due(
        self,
        account_id: str,
        owner_user_id: str,
        compile_name: str,
        now: Optional[datetime] = None,
    ) -> str:
        """Submit or skip the latest due slot under the configuration lock.

        Skips advance only the next slot so consecutive checks track the same active task.
        A changed or re-enabled schedule does not wait for the previous task to finish.
        A failed lookup or submission leaves the slot due for retry.
        """
        from openviking.service.compile.service import CompileRequest

        now = now or datetime.now(timezone.utc)
        async with self._compile._require_lifecycle().edit_config(
            account_id, owner_user_id, compile_name
        ) as record:
            slot = _due_slot(record, now)
            if slot is None:
                await self.reschedule(
                    account_id, owner_user_id, compile_name, record, raise_on_error=True
                )
                return "not_due"
            previous = record.get("last_triggered_slot")
            if previous and await self._previous_task_active(
                account_id, owner_user_id, compile_name, previous
            ):
                logger.info(
                    "compile schedule skipped: previous task active name_hash=%s",
                    short_hash(compile_name),
                )
                result = "skipped"
            else:
                slot_iso = slot.isoformat()
                ctx, connection = await self._executor(record)
                await self._compile.create(
                    CompileRequest(compile_name=compile_name),
                    ctx=ctx,
                    connection=connection,
                    idempotency_key=_schedule_key(owner_user_id, compile_name, slot_iso),
                    trigger="scheduled",
                    locked_record=record,
                    scheduled_slot=slot_iso,
                )
                record["last_triggered_slot"] = slot_iso
                result = "submitted"
            schedule = record["update_schedule"]
            if schedule["frequency"] == "hourly":
                # Hourly intervals measure elapsed time across offset changes.
                following = (slot.astimezone(timezone.utc) + _period(schedule)).astimezone(
                    slot.tzinfo
                )
            else:
                following = next_slot(schedule, slot)
            record["next_triggered_slot"] = following.isoformat()
        await self.reschedule(account_id, owner_user_id, compile_name, record, raise_on_error=True)
        return result

    async def _executor(self, record: Dict[str, Any]) -> tuple[RequestContext, Dict[str, Any]]:
        """Verify the saved key and load the executor's current account groups.

        A user key must match the saved identity and supplies its current role.
        A root key acts with the saved executor role, defaulting to USER when absent.
        """
        context = record["execution_context"]
        executor, credential = context.get("executor"), context.get("credential")
        invalid = FailedPreconditionError(
            "Scheduled Compile API key is invalid; save the update settings with a valid key",
            details={"reason": "COMPILE_CREDENTIAL_INVALID"},
        )
        if not executor or not credential or self.credential_encryptor is None:
            raise invalid
        try:
            ciphertext = base64.b64decode(credential["ciphertext"], validate=True)
            plaintext = await self.credential_encryptor.decrypt(executor["account_id"], ciphertext)
            api_key = json.loads(plaintext.decode("utf-8"))["api_key"]
        except Exception as exc:
            raise invalid from exc
        role = Role.parse(executor.get("role", Role.USER))
        group_ids = tuple(executor.get("group_ids", ()))
        if self._identity_resolver is not None:
            try:
                identity = await self._identity_resolver(api_key)
            except Exception as exc:
                raise invalid from exc
            root_key = identity.role == Role.ROOT and identity.account_id is None
            if not root_key and (identity.account_id, identity.user_id) != (
                executor["account_id"],
                executor["user_id"],
            ):
                raise invalid
            if not root_key:
                role = identity.role
            group_ids = tuple(
                await self._group_resolver(executor["account_id"], executor["user_id"])
            )
        ctx = RequestContext(
            user=UserIdentifier(account_id=executor["account_id"], user_id=executor["user_id"]),
            role=role,
            group_ids=group_ids,
            api_key=api_key,
        )
        connection = {
            "api_key": api_key,
            "account_id": executor["account_id"],
            "user_id": executor["user_id"],
        }
        return ctx, connection


class _ExpiryHandler:
    def __init__(self, scheduler: CompileScheduler) -> None:
        self._scheduler = scheduler

    async def handle(self, request: Any) -> Any:
        """Trigger a saved name; missing configurations complete and submission failures retry."""
        from openviking.scheduling.expiry import CallbackResult, CallbackStatus

        identity = request.identity
        compile_name = identity.local_id
        try:
            compile_name = validate_compile_name(compile_name)
            if error := validate_user_id(identity.user_id):
                raise InvalidArgumentError(error)
        except InvalidArgumentError:
            return CallbackResult(CallbackStatus.COMPLETED, "not_found")
        try:
            if (
                await self._scheduler._compile._require_lifecycle().get_config(
                    identity.account_id, identity.user_id, compile_name
                )
                is None
            ):
                return CallbackResult(CallbackStatus.COMPLETED, "not_found")
            outcome = await self._scheduler.trigger_if_due(
                identity.account_id, identity.user_id, compile_name
            )
        except Exception:
            logger.info("compile schedule callback failed; retrying", extra={"degraded": True})
            return CallbackResult(CallbackStatus.RETRY, "trigger_failed")
        return CallbackResult(CallbackStatus.COMPLETED, outcome)
