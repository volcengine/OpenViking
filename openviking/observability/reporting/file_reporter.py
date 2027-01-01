"""Write complete business events to rotating JSON lines for a local log collector."""

from __future__ import annotations

import json
import logging
import os
import queue
import threading
import time
from itertools import count
from pathlib import Path
from uuid import uuid4

from openviking.usage_reporter.file_log_sink import ProcessSafeTimedRotatingFileHandler

from .reporter import _warn_count


def _permission_mode(value, allowed: tuple[int, int], name: str) -> int:
    if isinstance(value, str):
        try:
            value = int(value, 8)
        except ValueError:
            value = None
    if not isinstance(value, int) or isinstance(value, bool) or value not in allowed:
        choices = " or ".join(f"{mode:04o}" for mode in allowed)
        raise ValueError(f"{name} must be {choices}")
    return value


def _create_log_directory(path: Path, mode: int) -> None:
    """Restrict every new directory without chmod-ing existing shared parents."""
    try:
        path.mkdir(mode=mode)
    except FileNotFoundError:
        _create_log_directory(path.parent, mode)
        path.mkdir(mode=mode, exist_ok=True)
    except FileExistsError:
        if not path.is_dir():
            raise


class _MetricFileHandler(ProcessSafeTimedRotatingFileHandler):
    def __init__(self, filename: Path, *, file_mode: int, writer: threading.Thread, **kwargs):
        self._file_mode = file_mode
        self._writer = writer
        super().__init__(filename, **kwargs)

    def acquire(self):
        # logging.shutdown calls acquire from outside the writer. Keep the
        # standard lock for FileHandler internals without waiting at shutdown.
        if threading.current_thread() is self._writer:
            super().acquire()

    def release(self):
        if threading.current_thread() is self._writer:
            super().release()

    def flush(self):
        if threading.current_thread() is self._writer:
            super().flush()

    def close(self):
        if threading.current_thread() is self._writer:
            super().close()

    def _open(self):
        # Apply the restrictive mode at creation, including after rollover or
        # another worker's rotation. Do not change the process-wide umask.
        flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
        descriptor = os.open(self.baseFilename, flags, self._file_mode)
        try:
            if os.name == "posix":
                # Also restrict a pre-existing active log before appending.
                os.fchmod(descriptor, self._file_mode)
            return os.fdopen(descriptor, self.mode, encoding=self.encoding, errors=self.errors)
        except BaseException:
            os.close(descriptor)
            raise

    def handleError(self, record):
        raise


class FileEventReporter:
    def __init__(self, config: dict):
        settings = config["file_log"]
        path = str(settings.get("path") or "").strip()
        capacity = int(config.get("telemetry", {}).get("queue_capacity", 1024))
        interval = int(settings.get("rotation_interval_hours", 1))
        backups = int(settings.get("backup_count", 168))
        if not path or capacity <= 0 or interval <= 0 or backups < 0:
            raise ValueError("invalid file reporting path, queue capacity or rotation settings")
        file_mode = _permission_mode(settings.get("file_mode", "0600"), (0o600, 0o640), "file_mode")
        directory_mode = _permission_mode(
            settings.get("directory_mode", "0700"), (0o700, 0o750), "directory_mode"
        )
        self.path = Path(os.path.expandvars(os.path.expanduser(path)))
        _create_log_directory(self.path.parent, directory_mode)
        self._thread = threading.Thread(target=self._run, name="ov-event-file-writer", daemon=True)
        self._handler = _MetricFileHandler(
            filename=self.path,
            file_mode=file_mode,
            writer=self._thread,
            when="H",
            interval=interval,
            backupCount=backups,
            encoding="utf-8",
            utc=True,
        )
        self._handler.setFormatter(logging.Formatter("%(message)s"))
        self.queue: queue.Queue[str] = queue.Queue(maxsize=capacity)
        self.sent = self.failed = self.dropped = 0
        self._shard = uuid4().hex
        self._sequence = count(1)
        self._closed = False
        self._lock = threading.Lock()
        self._thread.start()

    def report(self, event: dict) -> bool:
        try:
            if (
                event.get("execution_namespace") == "ov"
                or event.get("event_name") == "context_gateway_observation"
            ):
                # Count attempts before serialization and enqueue. Gaps can flag
                # loss after reordering; a clean prefix is not proof of coverage.
                event = dict(
                    event,
                    producer_shard=self._shard,
                    producer_seq=next(self._sequence),
                    producer_dropped=self.dropped,
                    producer_failed=self.failed,
                )
            payload = json.dumps(event, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
            with self._lock:
                if self._closed:
                    raise ValueError("file reporter is closed")
                self.queue.put_nowait(payload)
            return True
        except (ValueError, TypeError, queue.Full):
            with self._lock:
                self.dropped += 1
                dropped = self.dropped
            _warn_count("File event exporter dropped events", dropped)
            return False

    def _run(self):
        try:
            while True:
                try:
                    payload = self.queue.get(timeout=0.1)
                except queue.Empty:
                    with self._lock:
                        if self._closed:
                            return
                    continue
                try:
                    record = logging.LogRecord(__name__, logging.INFO, "", 0, payload, (), None)
                    self._handler.handle(record)
                    with self._lock:
                        self.sent += 1
                except Exception:
                    with self._lock:
                        self.failed += 1
                        failed = self.failed
                    _warn_count("File event exporter write failed", failed)
                finally:
                    self.queue.task_done()
        finally:
            self._handler.close()

    def flush(self, timeout=5.0):
        deadline = time.monotonic() + timeout
        while self.queue.unfinished_tasks:
            if time.monotonic() >= deadline:
                raise TimeoutError("file event exporter flush timed out")
            time.sleep(0.01)
        with self._lock:
            incomplete = self.failed or self.dropped
        if incomplete:
            raise RuntimeError("file event exporter delivery incomplete; inspect exporter counters")

    def close(self, timeout=5.0):
        with self._lock:
            self._closed = True
        self._thread.join(timeout)
        if self._thread.is_alive():
            raise TimeoutError("file event exporter shutdown still draining")
        with self._lock:
            incomplete = self.failed or self.dropped
        if incomplete:
            raise RuntimeError("file event exporter closed with lost events")
