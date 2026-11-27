# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Generic HTTP service host for remote benchmark datasets."""

from __future__ import annotations

import asyncio
import atexit
import json
import logging
import math
import os
import re
import shutil
import stat
import tempfile
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from contextvars import copy_context
from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path
from typing import Any
from uuid import uuid4

from fastapi import FastAPI, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from openviking.session.train.components.session_logging import (
    install_session_log_routing,
    rollout_log_session,
    rollout_session_log_path,
)
from openviking.session.train.context import ExecutionContext
from openviking.session.train.domain import (
    Case,
    CriterionResult,
    Experience,
    ExperienceSet,
    Rollout,
    Rubric,
    RubricCriterion,
    RubricEvaluation,
)

CaseLoaderFactory = Callable[[str, str, str, dict[str, Any]], Any]
RolloutExecutorFactory = Callable[[dict[str, Any]], Any]
logger = logging.getLogger(__name__)
_rollout_worker_state = threading.local()

SENSITIVE_FIELD_NAMES = frozenset(
    {
        "api_key",
        "openviking_api_key",
        "root_api_key",
        "authorization",
        "x-api-key",
        "token",
        "secret",
        "access_token",
        "refresh_token",
        "password",
        "cookie",
        "set-cookie",
    }
)
_SENSITIVE_TEXT_RE = re.compile(
    r"(?i)(openviking_api_key|root_api_key|api[_-]?key|x-api-key|authorization|"
    r"access_token|refresh_token|password|token|secret|(?:set-)?cookie)"
    r"((?:\\?[\"'])?\s*[:=]\s*)"
    r"(\\\"[^\"\r\n]*\\\"|\\'[^'\r\n]*\\'|"
    r"\"[^\"\r\n]*\"|'[^'\r\n]*'|(?:(?:Bearer|Basic)\s+)?[^'\"\s,;}]+)"
)
_CREDENTIAL_TOKEN_RE = re.compile(
    r"(?i)\b(Bearer\s+)[a-zA-Z0-9._~+/=-]+|"
    r"\b(?:sk-|cr_|ghp_|ntn_|xox[baprs]-)[a-zA-Z0-9._-]+"
)


def _redact_sensitive_text(text: str) -> str:
    def _replace(match: re.Match[str]) -> str:
        value = match.group(3)
        if value.startswith(('\\"', "\\'")):
            quote = value[:2]
        else:
            quote = value[0] if value.startswith(('"', "'")) else ""
        return f"{match.group(1)}{match.group(2)}{quote}<redacted>{quote}"

    text = _SENSITIVE_TEXT_RE.sub(_replace, text)
    return _CREDENTIAL_TOKEN_RE.sub(lambda match: f"{match.group(1) or ''}<redacted>", text)


def redact_sensitive(value: Any) -> Any:
    """Return a copy with known credential fields redacted for logs/errors."""
    if isinstance(value, str):
        return _redact_sensitive_text(value)
    if isinstance(value, dict):
        redacted: dict[Any, Any] = {}
        for key, item in value.items():
            key_text = str(key).lower()
            if key_text in SENSITIVE_FIELD_NAMES or key_text.endswith("_api_key"):
                redacted[key] = "<redacted>"
            else:
                redacted[key] = redact_sensitive(item)
        return redacted
    if isinstance(value, list):
        return [redact_sensitive(item) for item in value]
    if isinstance(value, tuple):
        return tuple(redact_sensitive(item) for item in value)
    return value


class CasesQueryRequest(BaseModel):
    dataset: str
    domain: str
    split: str
    cursor: str | None = None
    limit: int = Field(default=100, gt=0)
    filters: dict[str, Any] = Field(default_factory=dict)


class RolloutExecuteRequest(BaseModel):
    execution_timeout_seconds: float = Field(default=3600.0, gt=0, allow_inf_nan=False)
    case: dict[str, Any]
    policy_set: dict[str, Any]
    execution_context: dict[str, Any]
    options: dict[str, Any] = Field(default_factory=dict)


@dataclass(slots=True)
class _RolloutControl:
    """Thread-safe cancellation targeting the actual execution loop and task."""

    timeout: float
    # Infinite until a worker starts executing: queueing does not consume the budget.
    deadline: float = math.inf
    reason: str | None = None
    on_start: Callable[[], None] | None = None
    _loop: asyncio.AbstractEventLoop | None = None
    _task: asyncio.Task | None = None
    _lock: Any = field(default_factory=threading.Lock)

    def start(self) -> None:
        """Start the execution budget once, from whichever loop/thread runs the rollout."""
        with self._lock:
            if self.deadline != math.inf:
                return
            self.deadline = time.monotonic() + self.timeout
            on_start = self.on_start
        if on_start is not None:
            on_start()

    def bind(self, loop: asyncio.AbstractEventLoop, task: asyncio.Task) -> None:
        with self._lock:
            if self.reason is not None:
                raise asyncio.CancelledError
            self._loop, self._task = loop, task

    def unbind(self) -> None:
        with self._lock:
            self._loop = self._task = None

    def cancel(self, reason: str) -> tuple[bool, bool]:
        with self._lock:
            first = self.reason is None
            if first:
                self.reason = reason
                if self._task is not None:
                    self._loop.call_soon_threadsafe(self._task.cancel)
            return self._task is not None, first


@dataclass(slots=True)
class RolloutExecution:
    execution_id: str
    status: str
    created_at: float
    updated_at: float
    case_name: str
    finished_at: float | None = None
    # Wall time when the execution obtained a service rollout slot; None while queued.
    started_at: float | None = None
    # ``rollout`` is only populated on copies returned by ``get()`` for
    # completed executions. Filesystem-backed records never keep Rollout
    # objects alive across requests, so large payloads (messages, tool outputs,
    # prompts, reasoning) are reloaded from disk on each poll and released as
    # soon as the caller returns.
    rollout: Rollout | None = None
    error: str | None = None
    rollout_log_path: str | None = None


class RolloutExecutionStore:
    """Filesystem-backed execution store without retaining rollout payloads.

    Execution state is represented by files under a root spool directory.
    If a terminal failure cannot be persisted, retain its small metadata record
    so clients observe the failure rather than polling a stale running file.
    The root directory is created under ``tempfile.gettempdir()`` by default.
    There is no TTL or eviction: full rollout payloads are only loaded for a
    request, and unpersisted failure metadata lasts until persisted or shutdown.

    Directory layout::

        <root>/
          running/<execution_id>.json   # {status, created_at, updated_at, case_name}
          completed/<execution_id>.json # {status, created_at, updated_at, finished_at, case_name, rollout: {...}}
          failed/<execution_id>.json    # {status, created_at, updated_at, finished_at, case_name, error}
    """

    _RUNNING = "running"
    _COMPLETED = "completed"
    _FAILED = "failed"

    def __init__(self, *, spool_dir: Path | None = None) -> None:
        if spool_dir is None:
            # Per-process temporary directory. Each service process gets its own
            # spool root; the directory is removed on process exit via atexit so
            # disk usage does not grow across runs. Concurrent service instances
            # use separate directories (different mkdtemp suffixes) and do not
            # collide.
            spool_dir = Path(tempfile.mkdtemp(prefix="ov_rollout_spool_"))
            self._owns_spool_dir = True
        else:
            spool_dir = spool_dir.expanduser().resolve()
            self._owns_spool_dir = False
        spool_dir = spool_dir.expanduser().resolve()
        self._spool_dir = spool_dir
        self._unpersisted_failures: dict[str, dict[str, Any]] = {}
        for sub in (self._RUNNING, self._COMPLETED, self._FAILED):
            (spool_dir / sub).mkdir(parents=True, exist_ok=True)
        if self._owns_spool_dir:
            atexit.register(_cleanup_spool_dir, self._spool_dir)

    def _path(self, status: str, execution_id: str) -> Path:
        return self._spool_dir / status / f"{execution_id}.json"

    @staticmethod
    def _read_meta(path: Path) -> dict[str, Any] | None:
        if not path.exists():
            return None
        try:
            with path.open("r", encoding="utf-8") as fh:
                return json.load(fh)
        except (OSError, json.JSONDecodeError):
            return None

    async def create(
        self, *, case_name: str, log_dir: Path | None = None, metadata: dict | None = None
    ) -> RolloutExecution:
        # File creation is the single source of truth. Use a lock-free
        # atomic-write pattern; POSIX rename is atomic for same-directory files.
        now = time.time()
        execution_id = f"rollout_exec_{uuid4().hex}"
        log_path = (
            rollout_session_log_path(
                log_dir,
                execution_id=execution_id,
                case_name=redact_sensitive(case_name),
                metadata=redact_sensitive(metadata or {}),
            )
            if log_dir is not None
            else None
        )
        meta = {
            "execution_id": execution_id,
            "status": self._RUNNING,
            "created_at": now,
            "updated_at": now,
            "case_name": case_name,
            "rollout_log_path": log_path,
        }
        target = self._path(self._RUNNING, execution_id)
        _atomic_write_json(target, meta)
        return RolloutExecution(
            execution_id=execution_id,
            status=self._RUNNING,
            created_at=now,
            updated_at=now,
            case_name=case_name,
            rollout_log_path=log_path,
        )

    async def get(self, execution_id: str) -> RolloutExecution | None:
        for status in (self._COMPLETED, self._FAILED, self._RUNNING):
            data = self._unpersisted_failures.get(execution_id) if status == self._FAILED else None
            if data is None:
                data = self._read_meta(self._path(status, execution_id))
            if data is None:
                continue
            rollout: Rollout | None = None
            if status == self._COMPLETED:
                rollout_data = data.get("rollout")
                if isinstance(rollout_data, dict):
                    rollout = rollout_from_dict(rollout_data)
            return RolloutExecution(
                execution_id=data["execution_id"],
                status=status,
                created_at=float(data.get("created_at", 0.0)),
                updated_at=float(data.get("updated_at", 0.0)),
                case_name=data.get("case_name", ""),
                finished_at=(
                    float(data["finished_at"]) if data.get("finished_at") is not None else None
                ),
                started_at=(
                    float(data["started_at"]) if data.get("started_at") is not None else None
                ),
                rollout=rollout,
                error=data.get("error"),
                rollout_log_path=data.get("rollout_log_path"),
            )
        return None

    async def count_by_status(self) -> dict[str, int]:
        counts: dict[str, int] = {}
        for status in (self._RUNNING, self._COMPLETED, self._FAILED):
            execution_ids = {
                p.stem for p in (self._spool_dir / status).iterdir() if p.suffix == ".json"
            }
            if status == self._RUNNING:
                execution_ids.difference_update(self._unpersisted_failures)
            elif status == self._FAILED:
                execution_ids.update(self._unpersisted_failures)
            counts[status] = len(execution_ids)
        return counts

    async def mark_started(self, execution_id: str) -> None:
        """Record slot acquisition; the execution budget is counted from here."""
        running_path = self._path(self._RUNNING, execution_id)
        meta = self._read_meta(running_path)
        if meta is None:
            return  # Already terminal; nothing to annotate.
        now = time.time()
        _atomic_write_json(running_path, {**meta, "started_at": now, "updated_at": now})

    async def mark_completed(self, execution_id: str, rollout: Rollout) -> None:
        now = time.time()
        running_path = self._path(self._RUNNING, execution_id)
        meta = self._read_meta(running_path)
        # If the running record is gone (e.g. the service restarted while a task
        # was in flight, or a prior failure already wrote a terminal record),
        # fall back to a synthetic metadata skeleton so the completed payload
        # is still persisted instead of raising a 500.
        if meta is None:
            completed_existing = self._read_meta(self._path(self._COMPLETED, execution_id))
            failed_existing = self._read_meta(self._path(self._FAILED, execution_id))
            existing = completed_existing or failed_existing or {}
            meta = {
                "execution_id": execution_id,
                "status": self._RUNNING,
                "created_at": existing.get("created_at", now),
                "updated_at": existing.get("updated_at", now),
                "case_name": existing.get("case_name", ""),
                "rollout_log_path": existing.get("rollout_log_path"),
            }
        payload = {
            **meta,
            "status": self._COMPLETED,
            "updated_at": now,
            "finished_at": now,
            "rollout": rollout_to_dict(rollout),
        }
        completed_path = self._path(self._COMPLETED, execution_id)
        _atomic_write_json(completed_path, payload)
        self._unpersisted_failures.pop(execution_id, None)
        try:
            running_path.unlink()
        except FileNotFoundError:
            pass

    async def mark_failed(self, execution_id: str, error: str) -> None:
        now = time.time()
        running_path = self._path(self._RUNNING, execution_id)
        meta = self._read_meta(running_path)
        if meta is None:
            completed_existing = self._read_meta(self._path(self._COMPLETED, execution_id))
            failed_existing = self._read_meta(self._path(self._FAILED, execution_id))
            existing = completed_existing or failed_existing or {}
            # Already in a terminal state: nothing to do.
            if completed_existing is not None or failed_existing is not None:
                return
            meta = {
                "execution_id": execution_id,
                "status": self._RUNNING,
                "created_at": existing.get("created_at", now),
                "updated_at": existing.get("updated_at", now),
                "case_name": existing.get("case_name", ""),
            }
        payload = {
            **meta,
            "status": self._FAILED,
            "updated_at": now,
            "finished_at": now,
            "error": str(redact_sensitive({"error": error})["error"]),
        }
        failed_path = self._path(self._FAILED, execution_id)
        try:
            _atomic_write_json(failed_path, payload)
        except OSError:
            self._unpersisted_failures[execution_id] = payload
            raise
        self._unpersisted_failures.pop(execution_id, None)
        try:
            running_path.unlink()
        except FileNotFoundError:
            pass

    @property
    def spool_dir(self) -> Path:
        return self._spool_dir


def _cleanup_spool_dir(path: Path) -> None:
    """Best-effort recursive removal of the per-process spool directory on exit."""
    try:
        shutil.rmtree(path, ignore_errors=True)
    except Exception:
        pass


def _atomic_write_json(path: Path, data: dict[str, Any]) -> None:
    """Write JSON atomically via temp-file + rename so readers never see partial writes."""
    tmp_path = path.with_suffix(path.suffix + ".tmp")
    try:
        with tmp_path.open("w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, default=str)
        tmp_path.replace(path)
    except BaseException:
        # Preserve the original failure even when a full filesystem also prevents cleanup.
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def create_dataset_service_app(
    *,
    service_name: str,
    make_case_loader: CaseLoaderFactory,
    make_rollout_executor: RolloutExecutorFactory,
    max_rollout_concurrency: int | None = None,
    rollout_thread_workers: int | None = None,
    rollout_log_dir: str | Path | None = None,
    enable_rollout_logging: bool = False,
) -> FastAPI:
    """Create a generic remote dataset service from train framework components."""

    if max_rollout_concurrency is not None and max_rollout_concurrency <= 0:
        raise ValueError("max_rollout_concurrency must be > 0")
    if rollout_thread_workers is not None and rollout_thread_workers <= 0:
        raise ValueError("rollout_thread_workers must be > 0")

    app = FastAPI(title=f"OpenViking {service_name} Dataset Service")
    app.state.service_name = service_name
    app.state.make_case_loader = make_case_loader
    app.state.make_rollout_executor = make_rollout_executor
    app.state.rollout_executions = RolloutExecutionStore()
    app.state.rollout_log_dir = (
        Path(rollout_log_dir).expanduser().absolute()
        if rollout_log_dir is not None
        else app.state.rollout_executions.spool_dir / "logs"
        if enable_rollout_logging
        else None
    )
    if app.state.rollout_log_dir is not None:
        install_session_log_routing()
    app.state.rollout_tasks = {}
    app.state.rollout_controls = {}
    app.state.max_rollout_concurrency = max_rollout_concurrency
    app.state.rollout_semaphore = (
        asyncio.Semaphore(max_rollout_concurrency) if max_rollout_concurrency is not None else None
    )
    app.state.rollout_thread_workers = rollout_thread_workers
    app.state.rollout_thread_pool = (
        ThreadPoolExecutor(
            max_workers=rollout_thread_workers,
            thread_name_prefix=f"{service_name}-rollout",
        )
        if rollout_thread_workers is not None
        else None
    )

    # Share one inner executor across hosted worker loops. Reusing the outer pool
    # would deadlock when all its workers are waiting for asyncio.to_thread().
    app.state.rollout_inner_thread_pool = (
        ThreadPoolExecutor(
            max_workers=rollout_thread_workers,
            thread_name_prefix=f"{service_name}-rollout-inner",
        )
        if rollout_thread_workers is not None
        else None
    )

    @app.on_event("shutdown")
    async def shutdown_rollout_thread_pool() -> None:
        for execution_id in list(app.state.rollout_controls):
            _cancel_rollout_execution(app, execution_id, "shutdown")
        if app.state.rollout_tasks:
            await asyncio.gather(*list(app.state.rollout_tasks.values()), return_exceptions=True)
        for pool in (app.state.rollout_thread_pool, app.state.rollout_inner_thread_pool):
            if pool is not None:
                pool.shutdown(wait=False, cancel_futures=True)

    @app.get("/health")
    async def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "service": app.state.service_name,
            "max_rollout_concurrency": app.state.max_rollout_concurrency,
            "rollout_thread_workers": app.state.rollout_thread_workers,
            "rollout_executions": await app.state.rollout_executions.count_by_status(),
        }

    @app.post("/v1/cases/query")
    async def query_cases(request: CasesQueryRequest) -> dict[str, Any]:
        loader = app.state.make_case_loader(
            request.dataset,
            request.domain,
            request.split,
            dict(request.filters or {}),
        )
        cases = await _load_case_page(
            loader,
            cursor=request.cursor,
            limit=request.limit,
        )
        next_offset = int(request.cursor or "0") + len(cases)
        next_cursor = str(next_offset) if len(cases) >= request.limit else None
        return {
            "cases": [case_to_dict(case) for case in cases],
            "next_cursor": next_cursor,
        }

    @app.post("/v1/rollouts/execute")
    async def execute_rollout(request: RolloutExecuteRequest) -> dict[str, Any]:
        case = case_from_dict(request.case)
        execution = await app.state.rollout_executions.create(
            case_name=case.name,
            log_dir=app.state.rollout_log_dir,
            metadata=request.execution_context.get("metadata"),
        )
        control = _RolloutControl(request.execution_timeout_seconds)
        app.state.rollout_controls[execution.execution_id] = control
        task = asyncio.create_task(
            _run_rollout_execution(
                app, execution.execution_id, request, control, execution.rollout_log_path
            )
        )
        app.state.rollout_tasks[execution.execution_id] = task
        return execution_to_dict(execution)

    @app.get("/v1/rollouts/executions/{execution_id}")
    async def get_rollout_execution(execution_id: str) -> dict[str, Any]:
        execution = await app.state.rollout_executions.get(execution_id)
        if execution is None:
            raise HTTPException(
                status_code=404,
                detail=f"Rollout execution not found: {execution_id}",
            )
        return execution_to_dict(execution)

    @app.post("/v1/rollouts/executions/{execution_id}/cancel")
    async def cancel_rollout_execution(execution_id: str) -> dict[str, Any]:
        execution = await app.state.rollout_executions.get(execution_id)
        if execution is None:
            raise HTTPException(status_code=404, detail="Rollout execution not found")
        if execution.status == "running":
            _cancel_rollout_execution(app, execution_id, "client_cancelled")
        return execution_to_dict(execution)

    async def completed_log_path(execution_id: str) -> Path:
        # Only a server-generated execution ID can select a log, never a request path.
        if not re.fullmatch(r"rollout_exec_[0-9a-f]{32}", execution_id):
            raise HTTPException(status_code=404, detail="Rollout execution not found")
        execution = await app.state.rollout_executions.get(execution_id)
        if execution is None or not execution.rollout_log_path:
            raise HTTPException(status_code=404, detail="Rollout log not found")
        if execution.status == "running" or execution_id in app.state.rollout_tasks:
            raise HTTPException(status_code=409, detail="Rollout log is still being written")
        path = Path(execution.rollout_log_path)
        root = app.state.rollout_log_dir
        if root is None or path.parent.resolve() != root.resolve() or path.is_symlink():
            raise HTTPException(status_code=404, detail="Rollout log not found")
        return path

    @app.get("/v1/rollouts/executions/{execution_id}/log")
    async def read_rollout_log(execution_id: str) -> StreamingResponse:
        path = await completed_log_path(execution_id)
        try:
            directory_fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                fd = os.open(
                    path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory_fd
                )
            finally:
                os.close(directory_fd)
        except OSError as exc:
            raise HTTPException(status_code=404, detail="Rollout log not found") from exc
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            os.close(fd)
            raise HTTPException(status_code=404, detail="Rollout log not found")

        async def chunks():
            with os.fdopen(fd, "rb") as stream:
                while chunk := stream.read(64 * 1024):
                    yield chunk

        return StreamingResponse(chunks(), media_type="text/plain")

    @app.delete("/v1/rollouts/executions/{execution_id}/log")
    async def release_rollout_log(execution_id: str) -> dict[str, str]:
        # The client acknowledges only after its run-owned copy is on disk.
        path = await completed_log_path(execution_id)
        path.unlink(missing_ok=True)
        return {"status": "released"}

    return app


def _cancel_rollout_execution(app: FastAPI, execution_id: str, reason: str) -> None:
    control = app.state.rollout_controls.get(execution_id)
    if control is not None:
        bound, first = control.cancel(reason)
        if first and not bound:
            task = app.state.rollout_tasks[execution_id]
            # Let a newly scheduled task enter its try/finally before cancelling it.
            asyncio.get_running_loop().call_soon(task.cancel)


async def _run_rollout_execution(
    app: FastAPI,
    execution_id: str,
    request: RolloutExecuteRequest,
    control: _RolloutControl,
    log_path: str | None = None,
) -> None:
    with rollout_log_session(log_path, redact=redact_sensitive) as session_log:
        case = case_from_dict(request.case)
        service_loop = asyncio.get_running_loop()
        timer: asyncio.TimerHandle | None = None
        finished = False

        def arm_deadline() -> None:
            # Runs on the service loop once a worker starts the rollout.
            nonlocal timer
            if finished:
                return
            timer = service_loop.call_later(
                max(0.0, control.deadline - time.monotonic()),
                _cancel_rollout_execution,
                app,
                execution_id,
                "deadline",
            )
            service_loop.create_task(app.state.rollout_executions.mark_started(execution_id))
            if session_log is not None:
                session_log.write(f"rollout execution began execution_id={execution_id}")

        control.on_start = lambda: service_loop.call_soon_threadsafe(arm_deadline)
        try:
            if session_log is not None:
                session_log.write(f"rollout started execution_id={execution_id} case={case.name}")
            semaphore = app.state.rollout_semaphore
            if semaphore is None:
                rollout = await _execute_rollout_request_hosted(app, request, case, control)
            else:
                async with semaphore:
                    rollout = await _execute_rollout_request_hosted(app, request, case, control)
            if log_path is not None:
                rollout.metadata["rollout_log_path"] = log_path
            if session_log is not None:
                session_log.write(f"rollout completed execution_id={execution_id} case={case.name}")
            await app.state.rollout_executions.mark_completed(execution_id, rollout)
        except (Exception, asyncio.CancelledError) as exc:
            error = exc
            if control.reason == "deadline":
                error = TimeoutError(f"rollout exceeded {request.execution_timeout_seconds}s")
            elif isinstance(exc, asyncio.CancelledError):
                error = asyncio.CancelledError(control.reason or "cancelled")
            error_text = str(
                redact_sensitive({"error": f"{type(error).__name__}: {error}"})["error"]
            )
            try:
                await app.state.rollout_executions.mark_failed(execution_id, error_text)
            except Exception:
                # Last-ditch: do not let failures in the failure-recording path
                # raise into the event loop (the task was already fire-and-forget).
                logger.exception(
                    "rollout execution mark_failed itself failed execution_id=%s",
                    execution_id,
                )
            logger.error(
                "rollout execution failed execution_id=%s case=%s error=%s",
                execution_id,
                case.name,
                error_text,
            )
        finally:
            finished = True
            if timer is not None:
                timer.cancel()
            app.state.rollout_tasks.pop(execution_id, None)
            app.state.rollout_controls.pop(execution_id, None)


async def _execute_rollout_request_hosted(
    app: FastAPI,
    request: RolloutExecuteRequest,
    case: Case,
    control: _RolloutControl,
) -> Rollout:
    pool = app.state.rollout_thread_pool
    if pool is None:
        return await _execute_rollout_request_scoped(app, request, case, control)
    loop = asyncio.get_running_loop()
    future = loop.run_in_executor(
        pool, copy_context().run, _execute_rollout_request_in_thread, app, request, case, control
    )
    try:
        # Cancelling the asyncio wrapper alone cannot stop its worker thread.
        return await asyncio.shield(future)
    except asyncio.CancelledError:
        bound, _ = control.cancel(control.reason or "cancelled")
        if bound:
            # Wait for the worker coroutine's finally blocks (including simulator
            # cleanup), rather than reporting a stopped execution prematurely.
            await asyncio.gather(future, return_exceptions=True)
        else:
            future.cancel()  # Remove a job which has not started in the pool.
        raise


async def _execute_rollout_request_scoped(
    app: FastAPI,
    request: RolloutExecuteRequest,
    case: Case,
    control: _RolloutControl,
) -> Rollout:
    loop = asyncio.get_running_loop()
    control.start()
    remaining = control.deadline - time.monotonic()
    if remaining <= 0:
        control.cancel("deadline")
        raise TimeoutError("Rollout deadline expired before execution")
    control.bind(loop, asyncio.current_task())
    timer = loop.call_later(remaining, control.cancel, "deadline")
    try:
        result = await _execute_rollout_request(app, request, case)
        if time.monotonic() >= control.deadline:
            raise TimeoutError("Rollout deadline expired")
        return result
    finally:
        timer.cancel()
        control.unbind()


def _execute_rollout_request_in_thread(
    app: FastAPI,
    request: RolloutExecuteRequest,
    case: Case,
    control: _RolloutControl,
) -> Rollout:
    loop = getattr(_rollout_worker_state, "loop", None)
    if loop is None or loop.is_closed():
        loop = asyncio.new_event_loop()
        loop.set_default_executor(app.state.rollout_inner_thread_pool)
        _rollout_worker_state.loop = loop
        asyncio.set_event_loop(loop)
    try:
        result = loop.run_until_complete(
            _execute_rollout_request_scoped(app, request, case, control)
        )
        loop.run_until_complete(asyncio.sleep(0))
        return result
    finally:
        asyncio.set_event_loop(loop)


async def _execute_rollout_request(
    app: FastAPI,
    request: RolloutExecuteRequest,
    case: Case,
) -> Rollout:
    options = dict(request.options or {})
    executor = app.state.make_rollout_executor(options)
    if app.state.rollout_log_dir is not None:
        # Factories can lazily import/configure non-propagating benchmark loggers.
        install_session_log_routing()
    rollouts = await executor.execute(
        [case],
        policy_set_from_dict(request.policy_set),
        ExecutionContext(
            policy_snapshot_id=str(request.execution_context["policy_snapshot_id"]),
            metadata=dict(request.execution_context.get("metadata") or {}),
        ),
    )
    return rollouts[0]


async def _load_case_page(loader: Any, *, cursor: str | None, limit: int) -> list[Case]:
    offset = int(cursor or "0")
    selected: list[Case] = []
    seen = 0
    async for batch in loader.batches(None):
        for case in batch:
            if seen < offset:
                seen += 1
                continue
            if len(selected) >= limit:
                return selected
            selected.append(case)
            seen += 1
    return selected


def execution_to_dict(execution: RolloutExecution) -> dict[str, Any]:
    data: dict[str, Any] = {
        "execution_id": execution.execution_id,
        "rollout_log_path": execution.rollout_log_path,
        "status": execution.status,
        "case_name": execution.case_name,
        "created_at": execution.created_at,
        "updated_at": execution.updated_at,
        # Always present so clients can tell a queued execution (None) from an old server.
        "started_at": execution.started_at,
        "error": execution.error,
    }
    if execution.finished_at is not None:
        data["duration_ms"] = round((execution.finished_at - execution.created_at) * 1000.0, 2)
    if execution.rollout is not None:
        data["rollout"] = rollout_to_dict(execution.rollout)
    return data


def case_to_dict(case: Case) -> dict[str, Any]:
    return {
        "name": case.name,
        "task_signature": case.task_signature,
        "input": jsonable(case.input),
        "rubric": {
            "name": case.rubric.name,
            "description": case.rubric.description,
            "criteria": [
                {
                    "name": criterion.name,
                    "description": criterion.description,
                    "required": criterion.required,
                    "weight": criterion.weight,
                    "metadata": jsonable(criterion.metadata),
                }
                for criterion in case.rubric.criteria
            ],
            "metadata": jsonable(case.rubric.metadata),
        },
        "metadata": jsonable(case.metadata),
    }


def case_from_dict(data: dict[str, Any]) -> Case:
    rubric = data["rubric"]
    return Case(
        name=data["name"],
        task_signature=data["task_signature"],
        input=dict(data.get("input") or {}),
        rubric=Rubric(
            name=rubric["name"],
            description=rubric.get("description", ""),
            criteria=[
                RubricCriterion(
                    name=item["name"],
                    description=item.get("description", ""),
                    required=bool(item.get("required", True)),
                    weight=float(item.get("weight", 1.0)),
                    metadata=dict(item.get("metadata") or {}),
                )
                for item in rubric.get("criteria", [])
            ],
            metadata=dict(rubric.get("metadata") or {}),
        ),
        metadata=dict(data.get("metadata") or {}),
    )


def policy_set_from_dict(data: dict[str, Any]) -> ExperienceSet:
    return ExperienceSet(
        root_uri=data["root_uri"],
        policies=[
            Experience(
                name=item["name"],
                uri=item["uri"],
                version=int(item["version"]),
                status=item["status"],
                content=item["content"],
                metadata=dict(item.get("metadata") or {}),
            )
            for item in data.get("policies", [])
        ],
        metadata=dict(data.get("metadata") or {}),
    )


def policy_set_to_dict(policy_set: ExperienceSet) -> dict[str, Any]:
    return {
        "root_uri": policy_set.root_uri,
        "policies": [
            {
                "name": item.name,
                "uri": item.uri,
                "version": item.version,
                "status": item.status,
                "content": item.content,
                "metadata": jsonable(item.metadata),
            }
            for item in policy_set.policies
        ],
        "metadata": jsonable(policy_set.metadata),
    }


def rollout_to_dict(rollout: Rollout) -> dict[str, Any]:
    return {
        "case": case_to_dict(rollout.case),
        "messages": [message.to_dict() for message in rollout.messages],
        "policy_snapshot_id": rollout.policy_snapshot_id,
        "evaluation": jsonable(evaluation_to_dict(rollout.evaluation)),
        "metadata": jsonable(rollout.metadata),
    }


def rollout_from_dict(data: dict[str, Any]) -> Rollout:
    """Inverse of ``rollout_to_dict``. Used when reloading spooled Rollout payloads."""
    from openviking.message import Message

    return Rollout(
        case=case_from_dict(data["case"]),
        messages=[
            Message.from_dict(_message_dict_with_defaults(item, index))
            for index, item in enumerate(data.get("messages", []))
        ],
        policy_snapshot_id=data["policy_snapshot_id"],
        evaluation=evaluation_from_dict(data.get("evaluation")),
        metadata=dict(data.get("metadata") or {}),
    )


def _message_dict_with_defaults(data: dict[str, Any], index: int) -> dict[str, Any]:
    """Accept lightweight remote message payloads that omit OpenViking-only ids."""
    item = dict(data)
    item.setdefault("id", f"remote_message_{index}")
    return item


def evaluation_from_dict(data: dict[str, Any] | None) -> RubricEvaluation | None:
    if data is None:
        return None
    return RubricEvaluation(
        passed=bool(data.get("passed")),
        score=float(data.get("score") or 0.0),
        criterion_results=[
            CriterionResult(
                criterion_name=item.get("criterion_name", "unknown"),
                passed=bool(item.get("passed")),
                score=float(item.get("score") or 0.0),
                feedback=[str(value) for value in item.get("feedback", [])],
                evidence=[str(value) for value in item.get("evidence", [])],
                metadata=dict(item.get("metadata") or {}),
            )
            for item in data.get("criterion_results", [])
        ],
        feedback=[str(value) for value in data.get("feedback", [])],
        metadata=dict(data.get("metadata") or {}),
    )


def jsonable(value: Any) -> Any:
    if hasattr(value, "model_dump"):
        return jsonable(value.model_dump(mode="json"))
    if isinstance(value, Enum):
        return value.value
    if isinstance(value, dict):
        return {str(jsonable(key)): jsonable(item) for key, item in value.items()}
    if isinstance(value, list | tuple):
        return [jsonable(item) for item in value]
    return value


def evaluation_to_dict(evaluation: RubricEvaluation | None) -> dict[str, Any] | None:
    if evaluation is None:
        return None
    return {
        "passed": evaluation.passed,
        "score": evaluation.score,
        "criterion_results": [
            {
                "criterion_name": result.criterion_name,
                "passed": result.passed,
                "score": result.score,
                "feedback": result.feedback,
                "evidence": result.evidence,
                "metadata": jsonable(result.metadata),
            }
            for result in evaluation.criterion_results
        ],
        "feedback": evaluation.feedback,
        "metadata": jsonable(evaluation.metadata),
    }
