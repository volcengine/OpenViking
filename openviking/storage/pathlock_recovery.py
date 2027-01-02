# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Recover durable handoffs by acquiring fresh, complete logical coverage."""

from __future__ import annotations

from asyncio import sleep
from typing import Any, Awaitable, Callable

from openviking.metrics.datasources.base import EventMetricDataSource
from openviking.storage.errors import (
    HandoffRecoveryBlocked,
    HandoffRecoveryRequired,
    InvalidPathLockRequestError,
    LockAcquisitionError,
    ResourceBusyError,
)
from openviking.storage.internal_names import MULTIWRITE_PATH_LOCK_FILE
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)
Requests = list[dict[str, str]]
HANDOFF_RECOVERY_MAX_RETRIES = 8
HANDOFF_RECOVERY_MAX_DELAY_SECS = 30.0


_LEASE_EXPIRED_MESSAGE = "invalid lock request: pathlock lease expired during acquisition"
_OWNED_LEASE_MISMATCH_PREFIX = "invalid lock request: owned lease capability does not match ref '"
_UNKNOWN_LEASE_REF_PREFIX = "invalid lock request: unknown pathlock lease ref '"


def is_pathlock_lease_lost_error(error: BaseException | None) -> bool:
    """Identify one error thrown after a PathLock lease expired or lost ownership."""
    if error is None:
        return False
    message = str(error)
    return (
        _LEASE_EXPIRED_MESSAGE in message
        or _OWNED_LEASE_MISMATCH_PREFIX in message
        or _UNKNOWN_LEASE_REF_PREFIX in message
    )


def is_stale_compile_lease(error: Exception) -> bool:
    """Identify leases that require fresh ownership."""
    if not isinstance(error, ValueError):
        return isinstance(error, HandoffRecoveryRequired)
    reason = str(error)
    return reason == _LEASE_EXPIRED_MESSAGE or reason.startswith(_OWNED_LEASE_MISMATCH_PREFIX)


def is_compile_lock_conflict(error: Exception) -> bool:
    """Identify contention and lease loss eligible for a Compile retry."""
    return (
        isinstance(error, LockAcquisitionError)
        or (isinstance(error, ResourceBusyError) and error.retryable)
        or is_stale_compile_lease(error)
    )


def lock_retry_delay(retries: int, limit: int) -> float | None:
    """Return backoff in seconds, or None when the retry limit is reached."""
    if retries >= limit:
        return None
    return min(2 ** (retries - 1), HANDOFF_RECOVERY_MAX_DELAY_SECS)


async def prepare_handoff_retry(msg: Any, error: Exception, *, queue: str) -> dict | None:
    """Bound recovery retries; keep the original delivery durable during backoff.

    The incremented counter is persisted in the replacement message. If waiting
    is cancelled or enqueue fails, callers must leave the original unacknowledged.
    """
    retry = msg.lock_handoff_retry
    blocked = isinstance(error, HandoffRecoveryBlocked)
    limit = HANDOFF_RECOVERY_MAX_RETRIES if blocked else 2
    delay = lock_retry_delay(retry, limit)
    exhausted = delay is None
    if blocked:
        EventMetricDataSource._emit(
            "pathlock.recovery_blocked",
            {"queue": queue, "outcome": "exhausted" if exhausted else "retry"},
        )
        log = logger.error if exhausted else logger.warning
        log(
            "Pathlock recovery blocked queue=%s task_id=%s retry=%d limit=%d exhausted=%s: %s",
            queue,
            msg.task_id,
            retry,
            limit,
            exhausted,
            error,
        )
    if exhausted:
        return None
    if blocked:
        await sleep(delay)
    payload = msg.to_dict()
    payload["lock_handoff_retry"] = retry + 1
    return payload


def _validate_requests(requests: Any, account_id: str | None) -> Requests:
    if not isinstance(requests, list) or not requests:
        raise InvalidPathLockRequestError("handoff recovery requires complete logical coverage")
    validated = []
    for request in requests:
        if not isinstance(request, dict):
            raise InvalidPathLockRequestError("invalid handoff coverage")
        path, kind = request.get("path"), request.get("kind")
        if (
            not isinstance(path, str)
            or not path.startswith("/")
            or (path != "/" and any(part in {".", "..", ""} for part in path[1:].split("/")))
            or "\x00" in path
            or kind not in {"exact", "tree"}
            or any(
                part == MULTIWRITE_PATH_LOCK_FILE or part.startswith(".exact.ovlock.")
                for part in path.split("/")
            )
        ):
            raise InvalidPathLockRequestError("invalid logical handoff coverage")
        if account_id is not None and not (
            path == f"/local/{account_id}" or path.startswith(f"/local/{account_id}/")
        ):
            raise InvalidPathLockRequestError("handoff coverage belongs to another account")
        validated.append({"path": path, "kind": kind})
    return validated


def _covers(held: dict[str, str], requested: dict[str, str]) -> bool:
    return (
        held["path"] == requested["path"]
        and (held["kind"] == "tree" or requested["kind"] == "exact")
    ) or (
        held["kind"] == "tree"
        and (held["path"] == "/" or requested["path"].startswith(held["path"] + "/"))
    )


async def adopt_or_reacquire(
    agfs: Any,
    handoff: dict[str, Any],
    *,
    ctx: Any,
    fallback_requests: Callable[[], Awaitable[Requests]] | None = None,
) -> Any:
    """Recover complete coverage, retaining the durable handoff's logical owner.

    Callers must supply the complete operation scope for historic handles that
    cannot be inverted, and retain the result using a cancellation-safe guard.
    """
    account_id = getattr(ctx, "account_id", None)
    if (
        not isinstance(account_id, str)
        or not account_id.strip()
        or "/" in account_id
        or account_id in {".", ".."}
        or "\x00" in account_id
    ):
        raise InvalidPathLockRequestError("handoff recovery requires an account context")
    kwargs = {"fs_ctx": {"account_id": account_id}}
    owner = handoff.get("owner_id") or handoff.get("handle_id")
    if owner is not None and (
        not isinstance(owner, str) or not owner or any(char in owner for char in "|:,\x00")
    ):
        raise InvalidPathLockRequestError("invalid handoff recovery owner")
    if handoff.get("covered_paths"):
        _validate_requests(handoff["covered_paths"], account_id)
    try:
        return await agfs.pathlock_adopt(handoff, **kwargs)
    except HandoffRecoveryRequired as _log_error:
        operation = (
            _validate_requests(await fallback_requests(), account_id)
            if fallback_requests is not None
            else None
        )
        requests = handoff.get("covered_paths")
        if not requests:
            suffix = f"/{MULTIWRITE_PATH_LOCK_FILE}"
            handles = handoff.get("lock_paths") or []
            # Never recover just the invertible subset of a mixed batch.
            if handles and all(isinstance(p, str) and p.endswith(suffix) for p in handles):
                requests = [{"path": p[: -len(suffix)] or "/", "kind": "tree"} for p in handles]
            else:
                requests = operation
        requests = _validate_requests(requests, account_id)
        if operation is not None and any(
            not any(_covers(held, required) for held in requests) for required in operation
        ):
            raise InvalidPathLockRequestError(
                "handoff coverage does not cover the queued operation"
            )
        try:
            if owner:
                lease = await agfs.pathlock_reacquire_batch(requests, owner, **kwargs)
            else:
                lease = await agfs.pathlock_acquire_batch(requests, **kwargs)
        except ValueError:
            raise
        except Exception as blocked:
            raise HandoffRecoveryBlocked(str(blocked)) from blocked
        logger.info(
            "Pathlock handoff recovered total=%d error_type=%s",
            len(requests),
            type(_log_error).__name__,
        )
        return lease
    except LockAcquisitionError as blocked:
        if not handoff.get("holder_id"):
            raise
        # A live-source transfer can also contend with concurrent storage work.
        # Keep it bounded without switching to recovery or a different owner.
        raise HandoffRecoveryBlocked(str(blocked)) from blocked
