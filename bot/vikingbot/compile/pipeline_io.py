"""Task-local source snapshots and bounded worker queues for Compile."""

from __future__ import annotations

import asyncio
import json
import os
import posixpath
import shlex
import uuid
from collections.abc import Awaitable, Callable, Iterable
from pathlib import Path
from typing import Any, TypeVar

from openviking.core.namespace import relative_uri_path
from openviking.utils.path_safety import sanitize_relative_viking_path
from openviking.utils.token_estimation import fit_prefix_length
from openviking_cli.exceptions import OpenVikingError
from vikingbot.compile.hashing import content_hash, digest
from vikingbot.compile.models import COMPILE_DRAFT_ROOT, COMPILE_STAGING_ROOT, RESULT_JSON
from vikingbot.compile.results import Document
from vikingbot.sandbox.winpath import extended_path

T = TypeVar("T")
ROOT = f"{COMPILE_STAGING_ROOT}/pipeline"
# Total attempts per operator job or routing record, including the initial execution.
MAX_JOB_ATTEMPTS = 4


async def read_existing(client, uri):
    """Fetch a target snapshot; only a missing file returns None."""
    try:
        return await client.download_bytes(uri)
    except OpenVikingError as exc:
        if exc.code != "NOT_FOUND":
            raise
        return None


async def target_markdown(client, target):
    """List existing Markdown at any depth, including pages nested by cloud and application."""
    offset = 0
    while True:
        # The tree API requires a depth. AGFS accepts a signed 32-bit integer.
        entries = await client.tree(target, node_limit=500, offset=offset, level_limit=2**31 - 1)
        for entry in entries:
            uri = str(entry.get("uri") or "")
            if entry.get("isDir", entry.get("is_dir", False)) or not uri.lower().endswith(".md"):
                continue
            path = relative_uri_path(target, uri)
            if path and not any(part.startswith(".") for part in path.split("/")):
                yield path, uri
        if len(entries) < 500:
            return
        offset += len(entries)


def token_chunks(text, limit):
    """Yield lossless chunks under the text budget, preferring whole lines."""
    while text:
        end = fit_prefix_length(text, limit)
        if not end:
            raise ValueError("Compile text budget cannot fit a single character")
        if end < len(text) and (newline := text.rfind("\n", end // 2, end)) >= 0:
            end = newline + 1
        yield text[:end]
        text = text[end:]


def _read_bytes(path: Path) -> bytes:
    """Read a retained host file through the extended-length path helper."""
    with open(extended_path(path), "rb") as stream:
        return stream.read()


class TaskFiles:
    """Read and atomically replace task-owned shards.

    Same-directory rename publishes a complete task-owned JSON file;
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
            published = local_path.with_name(posixpath.basename(reference))
            await asyncio.to_thread(os.replace, extended_path(local_path), extended_path(published))
            return reference
        paths = [
            shlex.quote(posixpath.join(self.sandbox.sandbox_cwd, p)) for p in (temporary, reference)
        ]
        output = await self.sandbox.execute(f"mv -f -- {paths[0]} {paths[1]}")
        self.sandbox._ensure_command_succeeded(output, "Compile state publication")
        return reference

    async def get(self, path: str) -> Any:
        """Read a shard by relative key, returning None for missing or malformed JSON."""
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
        self.decisions: dict[str, dict] = {}
        # Each pair ties a target file to the workspace path of its confirmed draft.
        self.published_drafts: set[tuple[str, str]] = set()
        assignments = {}
        for row in messages:
            if row.get("kind") == "decision" and row.get("stage"):
                self.decisions[row["stage"]] = row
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
                outcome = json.loads(row["content"])
                self.published_drafts.update(outcome.get("published_drafts", {}).items())

    @classmethod
    async def from_session(cls, loop, request, task_id, skill):
        """Return a compatible plan and its retries."""
        if not request.conversation_id:
            return None
        messages = loop.sessions.get_or_create(loop.conversation_key, skip_heartbeat=True).messages
        expected = request.model_dump(
            by_alias=True, exclude={"conversation_id", "instruction"}, exclude_none=True
        )
        # A new account head does not invalidate the plan; jobs match freshly read inputs.
        expected_changes = expected.get("changes", {})
        expected_changes.pop("head", None)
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
            changes = previous.get("changes")
            if isinstance(changes, dict):
                changes.pop("head", None)
            if previous != expected:
                continue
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

    def decision(self, stage):
        """Return the latest decision a resumed task recorded for a stage, or None."""
        return self.decisions.get(stage)

    def path(self, task, relative):
        """Locate a retained artifact without following symlinks or leaving its task workspace."""
        if not task.startswith("cmp_") or Path(task).name != task:
            raise ValueError("Invalid compile workspace")
        path = self.root / task / sanitize_relative_viking_path(relative)
        if path.resolve() != path:
            raise ValueError("Invalid retained artifact path")
        return path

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
            relative_manifest = f"{root}/{RESULT_JSON}"
            manifest_path = self.path(row["task_id"], relative_manifest)
            manifest = None
            if manifest_path.is_file() or row.get("manifest_hash"):
                payload = await asyncio.to_thread(_read_bytes, manifest_path)
                manifest = json.loads(payload)
                if row.get("manifest_hash") not in (None, digest(manifest)):
                    return None
                await runtime.files.sandbox.write_file_bytes(relative_manifest, payload)
            for name in row["outputs"]:
                relative = f"{root}/{sanitize_relative_viking_path(name)}"
                path = self.path(row["task_id"], relative)
                body = (await asyncio.to_thread(_read_bytes, path)).decode()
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
                        manifest,
                    )
                )
        except (ValueError, OSError):
            return None
        if row.get("output_hash") not in (None, digest(hashes)):
            return None
        if row.get("read_all_evidence"):
            runtime.recovery_evidence.update(fields["source_refs"])
        skipped = row.get("skipped_ranges")
        if isinstance(skipped, dict):
            allowed = set(fields["source_refs"])
            runtime.skipped_ranges.update(
                {ref: str(reason) for ref, reason in skipped.items() if ref in allowed}
            )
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
