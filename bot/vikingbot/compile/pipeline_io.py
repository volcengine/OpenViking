"""Task-local source snapshots and bounded worker queues for Compile."""

from __future__ import annotations

import asyncio
import json
import posixpath
import shlex
import uuid
from collections.abc import Awaitable, Callable, Iterable
from pathlib import Path
from typing import Any, TypeVar

from openviking.core.namespace import relative_uri_path
from openviking.utils.path_safety import sanitize_relative_viking_path
from vikingbot.compile.hashing import content_hash, digest
from vikingbot.compile.models import COMPILE_DRAFT_ROOT, COMPILE_STAGING_ROOT
from vikingbot.compile.results import Document, Source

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


class PipelineResume:
    """Completed work for one plan in a principal-owned session, across execution attempts."""

    def __init__(self, root, plan, messages):
        self.root = root
        self.plan = plan
        self.groups = {}
        self.jobs = {}
        self.published = set()
        self.reused_paths = set()
        assignments = {}
        for row in messages:
            kind, stage = row.get("kind"), row.get("stage")
            task = row["task_id"]
            attempt = (task, row.get("attempt_id"))
            if kind == "assignment":
                assignments[attempt] = row
            elif kind == "draft_result" and attempt in assignments:
                assignment = assignments[attempt]
                key = self.job_key(stage, assignment["content"], assignment)
                self.jobs[key] = row
            elif kind == "groups":
                self.groups[row["worker"]] = row
            elif kind == "compile_result":
                receipt = json.loads(row["content"]).get("result") or {}
                for field in ("created", "updated", "unchanged"):
                    self.published.update(receipt.get(field, []))

    @classmethod
    def from_session(cls, loop, request, task_id, skill):
        """Find a compatible plan and its retries; the current instruction guides pending work."""
        if not request.conversation_id:
            return None
        messages = loop.sessions.get_or_create(loop.conversation_key, skip_heartbeat=True).messages
        expected = request.model_dump(
            by_alias=True, exclude={"conversation_id", "instruction"}, exclude_none=True
        )
        # Publishing into the target can advance head while the retained sources stay valid.
        expected.get("changes", {}).pop("head", None)
        tasks = []
        for row in messages:
            if row["role"] != "user":
                continue
            if row["task_id"] == task_id:
                break
            previous = json.loads(row["content"])
            if not isinstance(previous, dict):
                continue
            previous.pop("instruction", None)
            if isinstance(previous.get("changes"), dict):
                previous["changes"].pop("head", None)
            if previous == expected:
                tasks.append(row["task_id"])
        else:
            return None
        plans = {
            r["task_id"]: r
            for r in messages
            if r.get("stage") == "plan" and r.get("kind") == "decision"
        }
        for index in reversed(range(len(tasks))):
            plan = plans.get(tasks[index])
            if plan:
                if plan.get("skill_hash") not in (None, content_hash(skill)):
                    return None
                owners = set(tasks[index:])
                return cls(
                    loop.workspace.parent.resolve(),
                    plan,
                    (r for r in messages if r.get("task_id") in owners),
                )
        return None

    def path(self, task, relative):
        """Locate a retained artifact without following symlinks or leaving its task workspace."""
        if not task.startswith("cmp_") or Path(task).name != task:
            raise ValueError("Invalid compile workspace")
        path = self.root / task / sanitize_relative_viking_path(relative)
        if path.resolve() != path:
            raise ValueError("Invalid retained artifact path")
        return path

    async def sources(self, files, roots, source_inventory):
        """Copy validated source shards into the active sandbox, or request fresh seeding."""
        # A null count means an input read failed before planning; retry source collection.
        if "range_count" in self.plan and self.plan["range_count"] is None:
            return None
        task = self.plan["task_id"]
        sources = []
        try:
            directory = self.path(task, f"{ROOT}/sources")
            entries = list(directory.glob("*.json"))
            if not directory.is_dir() or len(entries) != self.plan.get("range_count", len(entries)):
                return None
            for entry in entries:
                path = self.path(task, f"{ROOT}/sources/{entry.name}")
                shard = json.loads(await asyncio.to_thread(path.read_bytes))
                if not isinstance(shard, dict):
                    return None
                metadata = {k: v for k, v in shard.items() if k not in ("text", "context", "image")}
                uri = metadata["uri"]
                if digest(metadata)[:24] != entry.stem or not any(
                    uri == root or relative_uri_path(root, uri) for root in roots
                ):
                    return None
                if "image" not in shard and content_hash(shard["text"]) != metadata["hash"]:
                    return None
                await files.put(f"sources/{entry.stem}", shard)
                sources.append(Source(entry.stem, metadata))
        except (ValueError, KeyError, TypeError, OSError):
            return None
        if "range_count" not in self.plan and source_inventory is not None:
            if {s.metadata["uri"] for s in sources} != set(await source_inventory()):
                return None
        return sorted(sources, key=lambda s: (s.metadata["uri"], s.metadata["start_char"]))

    @staticmethod
    def job_key(stage, instructions, fields):
        """Identify the work by its actual inputs, independently of worker scheduling."""
        return (
            stage,
            instructions,
            tuple(fields["source_refs"]),
            tuple(fields["inputs"]),
            fields.get("dependencies"),
        )

    async def drafts(self, runtime, stage, instructions, fields):
        """Restore a successful assignment's named outputs; any missing output retries the job."""
        # A collision worker can reject these names and request another attempt.
        row = self.jobs.pop(self.job_key(stage, instructions, fields), None)
        if row is None:
            return None
        root = f"{COMPILE_DRAFT_ROOT}/{row['attempt_id']}/output"
        documents = []
        hashes = {}
        try:
            for name in row["outputs"]:
                relative = f"{root}/{sanitize_relative_viking_path(name)}"
                path = self.path(row["task_id"], relative)
                body = (await asyncio.to_thread(path.read_bytes)).decode()
                if not name.lower().endswith(".md") or not body.strip():
                    return None
                hashes[name] = content_hash(body)
                await runtime.files.sandbox.write_file(relative, body)
                documents.append(
                    Document(
                        name,
                        relative,
                        fields["source_refs"],
                        row["content"],
                        row.get("target_revisions", {}).get(name),
                    )
                )
        except (ValueError, OSError):
            return None
        if row.get("output_hash") not in (None, digest(hashes)):
            return None
        if row.get("read_all_evidence"):
            runtime.recovery_evidence.update(fields["source_refs"])
        self.reused_paths.update(d.workspace_path for d in documents)
        return documents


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
