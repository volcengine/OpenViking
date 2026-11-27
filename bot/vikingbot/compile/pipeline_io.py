"""Task-local source snapshots and bounded worker queues for Compile."""

from __future__ import annotations

import asyncio
import json
import posixpath
import shlex
import uuid
from collections.abc import Awaitable, Callable, Iterable
from typing import Any, TypeVar

from vikingbot.compile.models import COMPILE_STAGING_ROOT

T = TypeVar("T")
ROOT = f"{COMPILE_STAGING_ROOT}/pipeline"
# Total attempts per operator job or routing record, including the initial execution.
MAX_JOB_ATTEMPTS = 4


class TaskFiles:
    """Small independently replaced shards, accessed through the sandbox's file API.

    The task owns these paths. Same-directory rename publishes a complete JSON file;
    host-accessible sandboxes use native replacement, remote ones use exec/mv.
    A missing or interrupted shard is absent state, never successful work.
    """

    def __init__(self, sandbox: Any):
        self.sandbox = sandbox

    async def put(self, path: str, value: Any) -> str:
        """Atomically replace one runtime-owned shard and return its relative reference."""
        reference = f"{ROOT}/{path}.json"
        temporary = reference + "." + uuid.uuid4().hex + ".tmp"
        await self.sandbox.write_file(temporary, json.dumps(value, ensure_ascii=False))
        local_path = self.sandbox.local_file_path(temporary)
        if local_path is not None:
            # Both names share the sandbox-validated parent; only the suffix differs.
            await asyncio.to_thread(
                local_path.replace, local_path.with_name(posixpath.basename(reference))
            )
            return reference
        paths = [
            shlex.quote(posixpath.join(self.sandbox.sandbox_cwd, p)) for p in (temporary, reference)
        ]
        output = await self.sandbox.execute(f"mv -f -- {paths[0]} {paths[1]}")
        self.sandbox._ensure_command_succeeded(output, "Compile state publication")
        return reference

    async def get(self, path: str) -> Any:
        """Read an optional shard; transport/permission errors remain failures."""
        try:
            return json.loads(await self.sandbox.read_file_bytes(f"{ROOT}/{path}.json"))
        except (FileNotFoundError, json.JSONDecodeError):
            return None


async def bounded_jobs(
    items: Iterable[T],
    run: Callable[[T], Awaitable[Any]],
    *,
    concurrency: int,
    failures: list[str] | None = None,
) -> list[Any]:
    """Run a finite collection with at most C workers and 2C queued assignments.

    Every queued input is visited after an ordinary failure. Cancellation cancels
    producer and workers together; caller-owned manifests retain pending inputs.
    Results preserve input order. An explicit failure sink retains successful jobs
    for partial delivery; otherwise failures raise with a bounded error preview.
    """
    queue: asyncio.Queue = asyncio.Queue(maxsize=2 * concurrency)
    results: dict[int, Any] = {}
    errors: list[str] = []
    failed = 0

    async def produce() -> None:
        for index, item in enumerate(items):
            await queue.put((index, item))
        for _ in range(concurrency):
            await queue.put(None)

    async def worker() -> None:
        nonlocal failed
        while True:
            assignment = await queue.get()
            try:
                if assignment is None:
                    return
                index, item = assignment
                try:
                    results[index] = await run(item)
                except Exception as exc:
                    # Diagnostic I/O can mask CancelledError; cancelled workers must still exit.
                    if asyncio.current_task().cancelling():
                        raise asyncio.CancelledError() from exc
                    failed += 1
                    if len(errors) < 4:
                        errors.append(str(exc)[:500])
            finally:
                queue.task_done()

    tasks = [asyncio.create_task(produce())]
    tasks.extend(asyncio.create_task(worker()) for _ in range(concurrency))
    try:
        await asyncio.gather(*tasks)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
    if failed:
        message = f"{failed} pipeline jobs failed: {errors}"
        if failures is None:
            raise ValueError(message)
        failures.append(message)
    return [results[i] for i in sorted(results)]
