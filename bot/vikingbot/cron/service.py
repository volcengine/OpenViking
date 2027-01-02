"""Cron service for scheduling agent tasks."""

import asyncio
import json
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Coroutine
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from loguru import logger

from vikingbot.config.schema import SessionKey
from vikingbot.cron.types import CronJob, CronJobState, CronPayload, CronSchedule, CronStore


def _now_ms() -> int:
    return int(time.time() * 1000)


def _dict_or_empty(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _validate_schedule_timezone(schedule: CronSchedule) -> None:
    if schedule.kind != "cron" or not schedule.tz:
        return
    try:
        ZoneInfo(schedule.tz)
    except ZoneInfoNotFoundError as exc:
        raise ValueError(f"Invalid cron timezone: {schedule.tz}") from exc


def _compute_next_run(schedule: CronSchedule, now_ms: int) -> int | None:
    """Compute next run time in ms."""
    if schedule.kind == "at":
        return schedule.at_ms if schedule.at_ms and schedule.at_ms > now_ms else None

    if schedule.kind == "every":
        if not schedule.every_ms or schedule.every_ms <= 0:
            return None
        # Next interval from now
        return now_ms + schedule.every_ms

    if schedule.kind == "cron" and schedule.expr:
        try:
            from croniter import croniter

            if schedule.tz:
                cron_timezone = ZoneInfo(schedule.tz)
                base_time = datetime.fromtimestamp(now_ms / 1000, tz=cron_timezone)
            else:
                base_time = datetime.fromtimestamp(now_ms / 1000).astimezone()
            cron = croniter(schedule.expr, base_time)
            next_time = cron.get_next(datetime)
            return int(next_time.timestamp() * 1000)
        except ZoneInfoNotFoundError:
            return None
        except Exception:
            return None

    return None


class CronService:
    """Service for managing and executing scheduled jobs."""

    def __init__(
        self,
        store_path: Path,
        on_job: Callable[[CronJob], Coroutine[Any, Any, str | None]] | None = None,
    ):
        self.store_path = store_path
        self.on_job = on_job  # Callback to execute job, returns response text
        self._store: CronStore | None = None
        self._timer_task: asyncio.Task | None = None
        self._running = False
        self._executing = False

    def _load_store(self) -> CronStore:
        """Load jobs from disk."""
        if self._store:
            return self._store

        if self.store_path.exists():
            try:
                data = json.loads(self.store_path.read_text(encoding="utf-8"))
                jobs = []
                for j in data.get("jobs", []):
                    jobs.append(
                        CronJob(
                            id=j["id"],
                            name=j["name"],
                            enabled=j.get("enabled", True),
                            schedule=CronSchedule(
                                kind=j["schedule"]["kind"],
                                at_ms=j["schedule"].get("atMs"),
                                every_ms=j["schedule"].get("everyMs"),
                                expr=j["schedule"].get("expr"),
                                tz=j["schedule"].get("tz"),
                            ),
                            payload=CronPayload(
                                kind=j["payload"].get("kind", "agent_turn"),
                                message=j["payload"].get("message", ""),
                                deliver=j["payload"].get("deliver", False),
                                session_key_str=j["payload"].get("session_key_str"),
                                channel_metadata=_dict_or_empty(
                                    j["payload"].get("channel_metadata")
                                ),
                            ),
                            state=CronJobState(
                                next_run_at_ms=j.get("state", {}).get("nextRunAtMs"),
                                last_run_at_ms=j.get("state", {}).get("lastRunAtMs"),
                                last_status=j.get("state", {}).get("lastStatus"),
                                last_error=j.get("state", {}).get("lastError"),
                            ),
                            created_at_ms=j.get("createdAtMs", 0),
                            updated_at_ms=j.get("updatedAtMs", 0),
                            delete_after_run=j.get("deleteAfterRun", False),
                        )
                    )
                self._store = CronStore(jobs=jobs)
            except Exception as e:
                raise RuntimeError(f"Failed to load cron store from {self.store_path}: {e}") from e
        else:
            self._store = CronStore()

        return self._store

    def _save_store(self) -> None:
        """Save jobs to disk."""
        if not self._store:
            return

        self.store_path.parent.mkdir(parents=True, exist_ok=True)

        data = {
            "version": self._store.version,
            "jobs": [
                {
                    "id": j.id,
                    "name": j.name,
                    "enabled": j.enabled,
                    "schedule": {
                        "kind": j.schedule.kind,
                        "atMs": j.schedule.at_ms,
                        "everyMs": j.schedule.every_ms,
                        "expr": j.schedule.expr,
                        "tz": j.schedule.tz,
                    },
                    "payload": {
                        "kind": j.payload.kind,
                        "message": j.payload.message,
                        "deliver": j.payload.deliver,
                        "session_key_str": j.payload.session_key_str,
                        "channel_metadata": j.payload.channel_metadata,
                    },
                    "state": {
                        "nextRunAtMs": j.state.next_run_at_ms,
                        "lastRunAtMs": j.state.last_run_at_ms,
                        "lastStatus": j.state.last_status,
                        "lastError": j.state.last_error,
                    },
                    "createdAtMs": j.created_at_ms,
                    "updatedAtMs": j.updated_at_ms,
                    "deleteAfterRun": j.delete_after_run,
                }
                for j in self._store.jobs
            ],
        }

        temporary = self.store_path.with_name(f".{self.store_path.name}.{uuid.uuid4().hex}.tmp")
        try:
            temporary.write_text(json.dumps(data, indent=2), encoding="utf-8")
            temporary.replace(self.store_path)
        finally:
            temporary.unlink(missing_ok=True)

    async def start(self) -> None:
        """Start the cron service."""
        self._load_store()
        self._recompute_next_runs()
        self._save_store()
        self._running = True
        self._arm_timer()
        logger.info(
            f"Cron service started with {len(self._store.jobs if self._store else [])} jobs"
        )

    def stop(self) -> None:
        """Stop the cron service.

        Safe to call while a tick is executing: cancelling the timer
        task delivers CancelledError to the in-flight _on_timer, which
        resets _executing and skips re-arming (``_running`` is already
        False by then, so no new timer task can be created).
        """
        self._running = False
        self._executing = False
        if self._timer_task:
            self._timer_task.cancel()
            self._timer_task = None

    def _recompute_next_runs(self) -> None:
        """Recompute next run times for all enabled jobs."""
        if not self._store:
            return
        now = _now_ms()
        for job in self._store.jobs:
            if job.enabled:
                job.state.next_run_at_ms = _compute_next_run(job.schedule, now)

    def _get_next_wake_ms(self) -> int | None:
        """Get the earliest next run time across all jobs."""
        if not self._store:
            return None
        times = [
            j.state.next_run_at_ms for j in self._store.jobs if j.enabled and j.state.next_run_at_ms
        ]
        return min(times) if times else None

    def _arm_timer(self) -> None:
        """Schedule the next timer tick.

        Does nothing when a tick is currently executing jobs
        (_executing is True), because cancelling the timer task would
        interrupt the in-flight job execution.  The executing tick
        re-arms the timer itself once all jobs have completed (unless
        the tick was cancelled, e.g. by stop()).
        """
        if self._executing:
            return
        if self._timer_task:
            self._timer_task.cancel()

        next_wake = self._get_next_wake_ms()
        if not next_wake or not self._running:
            return

        delay_ms = max(0, next_wake - _now_ms())
        delay_s = delay_ms / 1000

        async def tick():
            await asyncio.sleep(delay_s)
            if self._running:
                await self._on_timer()

        self._timer_task = asyncio.create_task(tick())

    async def _on_timer(self) -> None:
        """Handle timer tick -- run every job that is now due.

        Sets _executing = True so that external callers (add_job,
        remove_job, enable_job, etc.) do not cancel the timer task
        while we are still executing.  Re-arms the timer once all due
        jobs have been processed -- also on job errors, but not when
        the tick itself is cancelled (service stop or event-loop
        shutdown), where scheduling a new timer task would leak a
        pending task.
        """
        if not self._store:
            return

        if self._executing:
            return  # re-entrancy guard: a tick is already in progress

        now = _now_ms()
        due_jobs = [
            j
            for j in self._store.jobs
            if j.enabled and j.state.next_run_at_ms and now >= j.state.next_run_at_ms
        ]

        self._executing = True
        rearm = True
        try:
            for job in due_jobs:
                await self._execute_job(job)
            self._save_store()
        except asyncio.CancelledError:
            # The tick task itself was cancelled (stop() or event-loop
            # shutdown): propagate without scheduling a new timer task.
            rearm = False
            raise
        finally:
            self._executing = False
            if rearm:
                self._arm_timer()

    async def _execute_job(self, job: CronJob) -> None:
        """Execute a single job."""
        start_ms = _now_ms()
        logger.info(f"Cron: executing job '{job.name}' ({job.id})")

        try:
            if self.on_job is None:
                raise RuntimeError("Cron service has no job execution callback")
            await self.on_job(job)

            job.state.last_status = "ok"
            job.state.last_error = None
            logger.info(f"Cron: job '{job.name}' completed")

        except Exception as e:
            job.state.last_status = "error"
            job.state.last_error = str(e)
            logger.exception(f"Cron: job '{job.name}' failed: {e}")

        job.state.last_run_at_ms = start_ms
        job.updated_at_ms = _now_ms()

        # Handle one-shot jobs
        if job.schedule.kind == "at":
            if job.delete_after_run:
                self._store.jobs = [j for j in self._store.jobs if j.id != job.id]
            else:
                job.enabled = False
                job.state.next_run_at_ms = None
        else:
            # Compute next run
            job.state.next_run_at_ms = _compute_next_run(job.schedule, _now_ms())

    # ========== Public API ==========

    def list_jobs(self, include_disabled: bool = False) -> list[CronJob]:
        """List all jobs."""
        store = self._load_store()
        jobs = store.jobs if include_disabled else [j for j in store.jobs if j.enabled]
        return sorted(jobs, key=lambda j: j.state.next_run_at_ms or float("inf"))

    def add_job(
        self,
        name: str,
        schedule: CronSchedule,
        message: str,
        session_key: SessionKey,
        deliver: bool = False,
        channel_metadata: dict[str, Any] | None = None,
        delete_after_run: bool = False,
    ) -> CronJob:
        """Add a new job."""
        _validate_schedule_timezone(schedule)
        now = _now_ms()
        next_run_at_ms = _compute_next_run(schedule, now)
        if next_run_at_ms is None:
            raise ValueError("Schedule does not have a future run time")
        store = self._load_store()

        job = CronJob(
            id=str(uuid.uuid4())[:8],
            name=name,
            enabled=True,
            schedule=schedule,
            payload=CronPayload(
                kind="agent_turn",
                message=message,
                deliver=deliver,
                session_key_str=session_key.model_dump_json(),
                channel_metadata=dict(_dict_or_empty(channel_metadata)),
            ),
            state=CronJobState(next_run_at_ms=next_run_at_ms),
            created_at_ms=now,
            updated_at_ms=now,
            delete_after_run=delete_after_run,
        )

        store.jobs.append(job)
        self._save_store()
        self._arm_timer()

        logger.info(f"Cron: added job '{name}' ({job.id})")
        return job

    def remove_job(self, job_id: str) -> bool:
        """Remove a job by ID."""
        store = self._load_store()
        before = len(store.jobs)
        store.jobs = [j for j in store.jobs if j.id != job_id]
        removed = len(store.jobs) < before

        if removed:
            self._save_store()
            self._arm_timer()
            logger.info(f"Cron: removed job {job_id}")

        return removed

    def enable_job(self, job_id: str, enabled: bool = True) -> CronJob | None:
        """Enable or disable a job."""
        store = self._load_store()
        for job in store.jobs:
            if job.id == job_id:
                next_run_at_ms = None
                if enabled:
                    _validate_schedule_timezone(job.schedule)
                    next_run_at_ms = _compute_next_run(job.schedule, _now_ms())
                    if next_run_at_ms is None:
                        raise ValueError("Schedule does not have a future run time")
                job.enabled = enabled
                job.updated_at_ms = _now_ms()
                job.state.next_run_at_ms = next_run_at_ms
                self._save_store()
                self._arm_timer()
                return job
        return None

    async def run_job(self, job_id: str, force: bool = False) -> bool:
        """Manually run a job."""
        store = self._load_store()
        for job in store.jobs:
            if job.id == job_id:
                if not force and not job.enabled:
                    return False
                if self.on_job is None:
                    raise RuntimeError("Cron service has no job execution callback")
                await self._execute_job(job)
                self._save_store()
                self._arm_timer()
                return True
        return False

    def status(self) -> dict:
        """Get service status."""
        store = self._load_store()
        return {
            "enabled": self._running,
            "jobs": len(store.jobs),
            "next_wake_at_ms": self._get_next_wake_ms(),
        }
