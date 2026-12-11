# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""The compile graph: one durable Compile task run as short-lived agent nodes.

OpenViking owns the graph and every deterministic step between its nodes. A model session
runs one node and exits, so a failure costs one node, and a restart resumes from the nodes
that already finished. The graph is stored with the task (``ov_compile_nodes`` or the
compile state file) and advanced by polling: each poll settles the nodes that finished,
expands the next stage, and dispatches the nodes that became ready.

    plan    one node stages the sources with the Skill's Stage 0 and buckets them
    leaf    one node per shard reads its sources and writes draft pages
    group   one node decides which drafts belong on one page
    module  one node merges a batch of drafts and compares claims across shards
    global  one node links the modules and records conflicts between them
    repair  one node fixes the pages the final render or gate rejected

After the last of these the kernel runs the Skill's render and gate scripts itself and
writes the pages they accept. Pages they reject go to a repair node, at most twice.

A node reads its inputs under ``viking://temp/<user>/compile/<task>/nodes/<node>/in`` and
writes only under ``.../out``. That scope is internal: a user can write it, a root
listing does not show it, and a raw write does not index it.

A stage expands only after the one before it finished, and the stage record advances only
after the expansion succeeded, so an interrupted expansion repeats on the next poll and
never dispatches a node twice.
"""

from __future__ import annotations

import asyncio
import hashlib
import importlib
import json
import re
import subprocess
import sys
import tempfile
import time
from collections import defaultdict
from pathlib import Path
from typing import Any, Awaitable, Callable

from openviking.server.identity import RequestContext
from openviking.service.compile_targets import CompileStateStore
from openviking_cli.exceptions import InvalidArgumentError, NotFoundError
from openviking_cli.utils import get_logger

logger = get_logger(__name__)

GRAPH_HANDLE = "graph:"
PACKAGED_SKILL = "viking://system/compile/example-skills/llm-wiki"
NODE_ATTEMPTS = 3
GROUPING_SKIP_PAGES = 3
MERGE_BATCH_BYTES = 18 * 1024
IO_CONCURRENCY = 8
WRITE_BATCH_PAGES = 40
WRITE_BATCH_BYTES = 2 * 1024 * 1024
TERMINAL = ("completed", "failed", "cancelled")


class GraphUnavailable(Exception):
    """The graph cannot run here; the compile falls back to one session."""


class GraphFailed(Exception):
    """A node used up its attempts, or a deterministic stage rejected its input."""


def graph_handle(task_id: str) -> str:
    return GRAPH_HANDLE + task_id


def is_graph_handle(value: str | None) -> bool:
    return bool(value) and value.startswith(GRAPH_HANDLE)


def uses_packaged_skill(skill: str) -> bool:
    """The graph runs the Skill that ships with this kernel, so both sides run the same code."""
    return skill.rstrip("/") in (PACKAGED_SKILL, PACKAGED_SKILL + "/SKILL.md")


def token_budget_of(args: dict | None, default: int) -> int:
    """The node token budget of one compile: the caller's ``args.token_budget`` or the default."""
    value = (args or {}).get("token_budget", default)
    if isinstance(value, bool) or not isinstance(value, int) or not 2_000 <= value <= 400_000:
        raise InvalidArgumentError("args.token_budget must be an integer between 2000 and 400000")
    return value


def promote(nodes: list[dict]) -> list[dict]:
    """Mark a waiting node ready once every node it depends on has finished."""
    done = {node["node_id"] for node in nodes if node["status"] == "done"}
    for node in nodes:
        if node.get("kind") != "graph" and node["status"] == "pending" and set(node["depends_on"]) <= done:
            node["status"] = "ready"
    return nodes


def kind_nodes(nodes: list[dict], kind: str) -> list[dict]:
    return [node for node in nodes if node["kind"] == kind]


def stage_of(nodes: list[dict]) -> str:
    return stage_record(nodes)["payload"].get("stage", "plan")


def stage_record(nodes: list[dict]) -> dict:
    for node in nodes:
        if node["kind"] == "graph":
            return node
    raise GraphFailed("The graph has no stage record")


def set_stage(nodes: list[dict], stage: str, **payload) -> None:
    record = stage_record(nodes)
    record["payload"] = {**record["payload"], "stage": stage, **payload}
    record["updated_at"] = time.time()


class NodeStore:
    """The nodes of one task, in whichever compile store the deployment uses."""

    def __init__(self, store: Any, account_id: str, task_id: str) -> None:
        self._store, self._account_id, self._task_id = store, account_id, task_id

    async def load(self) -> list[dict]:
        if isinstance(self._store, CompileStateStore):
            return await self._store.list_nodes(self._account_id, self._task_id)
        if getattr(self._store, "nodes_ready", True) is False:
            raise GraphUnavailable("The compile nodes table is not provisioned")
        return await self._store.list_nodes(self._task_id)

    async def save(self, nodes: list[dict]) -> None:
        if isinstance(self._store, CompileStateStore):
            await self._store.replace_nodes(self._account_id, self._task_id, nodes)
        else:
            await self._store.replace_nodes(self._task_id, nodes)

    async def clear(self) -> None:
        if isinstance(self._store, CompileStateStore):
            await self._store.delete_nodes(self._account_id, self._task_id)
        else:
            await self._store.delete_nodes(self._task_id)


def skill_module(scripts_dir: Path, name: str):
    """A module of the packaged Skill, loaded by path: its scripts import each other by name."""
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    return importlib.import_module(name)


def quoted(value: str) -> str:
    return "'" + str(value).replace("'", "'\\''") + "'"


def chunks_by_reference(ledger: dict) -> dict:
    """Every way a claim can name a source -> the physical chunks of that source."""
    sources = ledger.get("sources") or []
    index: dict = defaultdict(list)
    for entry in sources:
        chunks = [item for item in sources if item.get("doc_id") == entry.get("doc_id")] if entry.get("doc_id") else [entry]
        for reference in (entry["id"], entry["cite"], entry.get("doc_id"), Path(entry["id"]).stem):
            if reference and not index[reference]:
                index[reference] = chunks
    for number, unit in enumerate(ledger.get("logical_docs") or sources, 1):
        index[str(number)] = [item for item in sources if item.get("doc_id") == unit["id"]]
    return index


REPAIR_ROUNDS = 2           # how many repair nodes a compile gets before rejected pages fail it
REPAIR_PROBLEM_CHARS = 60000  # what one repair node is told; beyond this the list is cut and says so
# How long the work of a failed compile is kept for a later compile to resume from.
DEFAULT_RETENTION_SECONDS = 7 * 24 * 3600
TASK_ID_RE = re.compile(r"cmp_[0-9a-f]{32}(?:[0-9a-f]{32})?")


def repair_files(workspace: Path, problems: str, drafts: list) -> list:
    """The workspace files a repair node is given: those the problems name, every result
    file, and the sources that conflict claims quote.

    A check names a file by its path in the workspace (absolute, or ``extractions/...``), by
    the path a page has once staged (``concept/Refunds.md``), by ``<shard>/result.json``, or
    by a directory. A staged page is the copy under ``consolidated/pages`` when consolidation
    ran, and otherwise the draft a node wrote.
    """
    wanted: set = set()
    written = {page["rel"]: f"extractions/{page['shard']}/pages/{page['draft_rel']}" for page in drafts}
    prefix = workspace.as_posix() + "/"

    def under(directory: Path) -> list:
        return sorted(path.relative_to(workspace).as_posix() for path in directory.rglob("*") if path.is_file()) if directory.is_dir() else []

    for line in problems.splitlines():
        parts = [part for part in line.strip().split("  ") if part]
        if len(parts) < 2:
            continue
        where = parts[1].split(":", 1)[0].rstrip("/")
        if where.startswith(prefix):
            where = where[len(prefix):]
        if where.startswith(("extractions/", "consolidated/", "consolidation/")):
            path = workspace / where
            wanted.update(under(path) if path.is_dir() else [where])
        elif where.endswith("/result.json") and "/" in where:
            wanted.add(f"extractions/{where}")
        elif (workspace / "consolidated" / "pages" / where).is_file():
            wanted.add(f"consolidated/pages/{where}")
        elif where in written:
            wanted.add(written[where])
    wanted.update(path.relative_to(workspace).as_posix() for path in (workspace / "extractions").glob("*/result.json"))
    wanted.update(path.relative_to(workspace).as_posix() for path in (workspace / "consolidation").glob("merge_result_*.json"))
    wanted.update(under(workspace / "raw_from"))
    return sorted(wanted)


def content_signature(rows: list) -> str:
    """A digest of what a node reads: one ``[identity, content digest]`` row per input."""
    digest = hashlib.sha256()
    for row in sorted(rows):
        digest.update(json.dumps(row, ensure_ascii=False, sort_keys=True).encode("utf-8") + b"\n")
    return digest.hexdigest()


async def resume_source_problem(task_id: str, account_id: str, user_id: str) -> str:
    """Why a compile cannot be resumed from ``task_id``, or '' when it is worth a try."""
    from openviking.service.task_tracker import get_task_tracker

    task = await get_task_tracker().get(task_id, account_id=account_id, user_id=user_id)
    if task is None or task.task_type != "compile":
        return "args.resume_from must name a compile of the same user"
    if task.status.value != "failed":
        return "args.resume_from must name a compile that failed"
    return ""


class CompileGraph:
    """Build, advance and finish the node graph of one Compile task."""

    def __init__(
        self,
        *,
        fs: Any,
        store: Any,
        account_id: str,
        task_id: str,
        user_id: str,
        ctx: RequestContext,
        request: dict,
        scripts_dir: Path,
        concurrency: int,
        token_budget: int,
        retention_seconds: float = DEFAULT_RETENTION_SECONDS,
    ) -> None:
        self._fs, self._ctx, self._request = fs, ctx, request
        self._token_budget = token_budget
        self._store, self._account_id = store, account_id
        self._retention = retention_seconds
        self._nodes = NodeStore(store, account_id, task_id)
        self._task_id = task_id
        self._skill = request["skill"]
        self._scripts_dir = Path(scripts_dir)
        self._concurrency = max(1, concurrency)
        self.root = f"viking://temp/{user_id}/compile/{task_id}"
        self._to = request["to"].rstrip("/")
        self._gate = asyncio.Semaphore(IO_CONCURRENCY)
        # What a failed compile offers to the compile that resumes from it.
        self._resumable: dict = {}
        self._resumed_record: dict = {}
        self._resumed_from: str | None = None

    # ---- staging ---------------------------------------------------------------------------------

    def node_uri(self, node_id: str, part: str = "") -> str:
        return f"{self.root}/nodes/{node_id}" + (f"/{part.strip('/')}" if part else "")

    @staticmethod
    def _join(base: str, rel: str) -> str:
        return f"{base.rstrip('/')}/{rel.strip('/')}"

    async def _write(self, uri: str, text: str | bytes) -> None:
        async with self._gate:
            await self._fs.write_file_bytes(uri, text.encode("utf-8") if isinstance(text, str) else text, ctx=self._ctx)

    async def _read(self, uri: str, max_bytes: int | None = None) -> bytes:
        async with self._gate:
            return await self._fs.read_file_bytes(uri, ctx=self._ctx, max_bytes=max_bytes)

    async def _json(self, uri: str) -> Any:
        return json.loads((await self._read(uri)).decode("utf-8"))

    async def _optional_json(self, uri: str) -> Any:
        """Read JSON from a file a node may legitimately not have written."""
        try:
            return await self._json(uri)
        except (NotFoundError, FileNotFoundError, json.JSONDecodeError):
            return None

    async def _list(self, directory: str) -> list[str]:
        """URIs of the files under a staged directory; a directory nobody wrote is empty."""
        try:
            entries = await self._fs.tree(directory, node_limit=None, level_limit=None, ctx=self._ctx)
        except (NotFoundError, FileNotFoundError):
            return []
        found = []
        for entry in entries:
            if isinstance(entry, dict) and not entry.get("isDir"):
                found.append(entry.get("uri") or self._join(directory, str(entry.get("rel_path") or entry.get("name") or "")))
        return sorted(found)

    async def remove_staging(self) -> None:
        """Drop every staged file of the task. A failure is reported on the task itself."""
        await self._fs.rm(self.root, recursive=True, ctx=self._ctx)

    # ---- lifecycle -------------------------------------------------------------------------------

    async def load(self) -> list[dict]:
        return await self._nodes.load()

    async def save(self, nodes: list[dict]) -> None:
        await self._nodes.save(nodes)

    async def clear(self) -> None:
        await self._nodes.clear()

    def _new_node(self, nodes: list[dict], kind: str, group: str | None, depends_on: list[str]) -> dict:
        number = 1 + max((int(node["node_id"][1:]) for node in nodes if node["node_id"][1:].isdigit()), default=0)
        node_id = f"n{number:04d}"
        now = time.time()
        return {
            "node_id": node_id,
            "kind": kind,
            "status": "pending",
            "group_key": group,
            "depends_on": depends_on,
            "manifest_uri": self.node_uri(node_id, "manifest.json"),
            "output_uri": self.node_uri(node_id, "out"),
            "session_id": None,
            "attempt": 0,
            "payload": None,
            "created_at": now,
            "updated_at": now,
        }

    def _plan_signature(self) -> str:
        """What the plan depends on: the request apart from the resume parameter."""
        args = {key: value for key, value in (self._request.get("args") or {}).items() if key != "resume_from"}
        changes = self._request.get("changes") or {}
        return content_signature([
            ["from", sorted(self._request.get("from") or [])],
            ["to", self._to],
            ["skill", self._skill],
            ["instruction", self._request.get("instruction") or ""],
            ["args", args],
            ["token_budget", self._token_budget],
            ["change_base", changes.get("base")],
            ["change_mode", (changes.get("execution") or {}).get("mode")],
        ])

    def _source_snapshot(self) -> str | None:
        """The commit of the sources and the target at the start of this compile, when there is one."""
        return (self._request.get("changes") or {}).get("head") or None

    async def adopt(self, task_id: str) -> int:
        """Offer the finished nodes of a failed compile to this one.

        Raises GraphUnavailable when that compile kept nothing this one may use.
        """
        previous = NodeStore(self._store, self._account_id, task_id)
        nodes = await previous.load()
        record = next((node for node in nodes if node["kind"] == "graph"), None)
        kept = (record or {}).get("payload") or {}
        if record is None or not kept.get("terminal"):
            raise GraphUnavailable(f"compile {task_id} kept no work to resume from")
        if kept["terminal"] == "completed" or time.time() - float(kept.get("terminal_at") or 0) > self._retention:
            raise GraphUnavailable(f"the kept work of compile {task_id} is no longer available")
        self._resumed_from, self._resumed_record = task_id, kept
        for node in nodes:
            signature = (node.get("payload") or {}).get("signature")
            if node["status"] == "done" and signature and node["kind"] != "graph":
                self._resumable.setdefault(node["kind"], {})[signature] = node
        return sum(len(signatures) for signatures in self._resumable.values())

    async def _load_resumable(self, nodes: list[dict]) -> None:
        """Find what the compile this one resumes from finished.

        The kernel builds a new graph object for every poll, so the earlier compile's nodes
        are looked up again from the stage record rather than kept in memory.
        """
        if self._resumed_from is not None:
            return
        source = stage_record(nodes)["payload"].get("resumed_from")
        if not source:
            self._resumed_from = ""
            return
        try:
            await self.adopt(str(source))
        except GraphUnavailable as exc:
            # Kept work can expire between two polls of a long compile; the rest simply runs.
            logger.info("Compile resume source is unavailable error=%s", exc, extra={"degraded": True})
            self._resumed_from = ""

    async def sweep_expired(self) -> int:
        """Remove the kept work of this user's compiles that passed the retention period."""
        base = self.root.rsplit("/", 1)[0]
        removed = 0
        try:
            entries = await self._fs.tree(base, node_limit=None, level_limit=1, ctx=self._ctx)
        except (NotFoundError, FileNotFoundError):
            return 0
        for entry in entries:
            task_id = str((entry.get("name") or entry.get("uri") or "") if isinstance(entry, dict) else "").rstrip("/").rsplit("/", 1)[-1]
            if task_id == self._task_id or not TASK_ID_RE.fullmatch(task_id):
                continue
            store = NodeStore(self._store, self._account_id, task_id)
            try:
                record = next((node for node in await store.load() if node["kind"] == "graph"), None)
                kept = (record or {}).get("payload") or {}
                # A directory without a stage record is what a crash left behind before the
                # first save; one whose compile ended long ago has nothing left to resume from.
                if record is not None and (not kept.get("terminal") or time.time() - float(kept.get("terminal_at") or 0) <= self._retention):
                    continue
                await self._fs.rm(f"{base}/{task_id}", recursive=True, ctx=self._ctx)
                await store.clear()
                removed += 1
            except Exception as exc:
                logger.info("Compile kept work cleanup failed error_type=%s", type(exc).__name__, extra={"degraded": True})
        return removed

    async def start(self) -> None:
        """Create the stage record and the plan node of a new graph."""
        await self.sweep_expired()
        # The stage record is bookkeeping, never dispatched: it is born finished.
        record = self._new_node([], "graph", None, [])
        record.update(
            status="done",
            payload={
                "stage": "plan", "token_budget": self._token_budget, "plan_signature": self._plan_signature(),
                "source_snapshot": self._source_snapshot(), "resumed_from": self._resumed_from,
            },
        )
        plan = self._new_node([record], "plan", None, [])
        nodes = [record, plan]
        # The plan of the earlier compile stands only when it was made for the same request
        # from the same snapshot of the sources and the target.
        earlier = self._resumable.get("plan", {}).get(record["payload"]["plan_signature"])
        snapshot = record["payload"]["source_snapshot"]
        adopted = earlier is not None and snapshot and snapshot == self._resumed_record.get("source_snapshot")
        if not (adopted and await self._reuse(plan, earlier, record["payload"]["plan_signature"])):
            # Recorded so that a compile resumed from this one can tell the plan's input apart.
            plan["payload"] = {"signature": record["payload"]["plan_signature"]}
            input_dir = self.node_uri(plan["node_id"], "in")
            manifest = {
                "task_id": self._task_id, "node_id": plan["node_id"], "kind": "plan", "input_dir": input_dir,
                "output_dir": plan["output_uri"], "inputs": ["task.md"], "sources": [], "baseline_pages": [], "deleted_diffs": [],
            }
            await asyncio.gather(
                self._write(self._join(input_dir, "task.md"), self._plan_task(plan)),
                self._write(plan["manifest_uri"], json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"),
            )
        await self._nodes.save(promote(nodes))

    async def _copy_output(self, source: str, target: str) -> int:
        """Copy every file a node produced to where this graph expects a node's output."""
        uris = await self._list(source)
        await asyncio.gather(*[self._write(self._join(target, uri[len(source):]), await self._read(uri)) for uri in uris])
        return len(uris)

    async def _reuse(self, node: dict, earlier: dict, signature: str) -> bool:
        """Take what an earlier compile's node produced in place of running this node.

        False when nothing of that node's output is left, in which case the node runs.
        """
        if not await self._copy_output(earlier["output_uri"], node["output_uri"]):
            return False
        node.update(status="done", session_id=None, updated_at=time.time())
        node["payload"] = {
            **(node.get("payload") or {}), "signature": signature,
            "reused_from": f"{self._resumed_from}/{earlier['node_id']}",
        }
        return True

    # ---- advance ---------------------------------------------------------------------------------

    async def advance(
        self,
        *,
        get_session: Callable[[str], Awaitable[dict]],
        create_session: Callable[[dict, str], Awaitable[str]],
        archive_session: Callable[[str], Awaitable] | None = None,
    ) -> dict:
        """Settle finished nodes, expand the next stage, dispatch ready nodes.

        Returns the snapshot of the whole graph: running until every stage finished.
        ``archive_session`` is called for each session that ended, before its id is dropped.
        """
        nodes = await self.load()
        await self._load_resumable(nodes)
        before = json.dumps(nodes, sort_keys=True, default=str)
        for index, node in enumerate(nodes):
            if node["status"] == "running" and node.get("session_id"):
                settled = await self._settle(node, get_session)
                if archive_session is not None and settled["status"] != "running":
                    try:
                        await archive_session(node["session_id"])
                    except Exception as exc:
                        logger.info("Compile node session archive failed error_type=%s", type(exc).__name__, extra={"degraded": True})
                nodes[index] = settled
        # What the poll settled is kept before the stages run, so a failure there does not
        # make the next poll ask a finished session again.
        settled = json.dumps(nodes, sort_keys=True, default=str)
        if settled != before:
            await self._nodes.save(nodes)
        try:
            await self._expand(nodes)
            await self._dispatch(nodes, create_session)
        except GraphFailed:
            # The work of the finished nodes is kept: a later compile may resume from it.
            await self._end_as(nodes, "failed")
            raise
        if json.dumps(nodes, sort_keys=True, default=str) != settled:
            await self._nodes.save(nodes)

        failed = [node for node in nodes if node["status"] == "failed" and node["kind"] != "graph"]
        if failed:
            node = failed[0]
            await self._end_as(nodes, "failed")
            raise GraphFailed(f"Node {node['node_id']} ({node['kind']}) failed: {str((node.get('payload') or {}).get('error', ''))[:300]}")
        if stage_of(nodes) == "finished":
            return {"status": "completed", "stage": "completed", "result": stage_record(nodes)["payload"].get("result")}
        return {"status": "running", "stage": f"compile: {stage_of(nodes)}", "meta": self._progress(nodes)}

    async def running_sessions(self) -> list[str]:
        return [node["session_id"] for node in await self.load() if node.get("session_id")]

    async def cancel(self) -> None:
        """Give up every node that was dispatched; their sessions are cancelled by the caller."""
        await self._end_as(await self.load(), "cancelled")

    async def _end_as(self, nodes: list[dict], status: str) -> None:
        """End every unfinished node and record how the compile ended.

        The record is what a later compile reads before it resumes from this one, and what
        the cleanup reads to drop this compile's kept work once it is too old.
        """
        for node in nodes:
            if node["kind"] != "graph" and node["status"] in ("running", "ready", "pending"):
                node["status"], node["session_id"] = "failed", None
                node["payload"] = {**(node.get("payload") or {}), "error": status}
                node["updated_at"] = time.time()
        record = stage_record(nodes)
        record["payload"] = {**record["payload"], "terminal": status, "terminal_at": time.time()}
        await self._nodes.save(nodes)

    def _progress(self, nodes: list[dict]) -> dict:
        counts: dict = {}
        reused: dict = {}
        for node in nodes:
            if node["kind"] == "graph":
                continue
            bucket = counts.setdefault(node["kind"], {"done": 0, "total": 0})
            bucket["total"] += 1
            bucket["done"] += node["status"] == "done"
            if (node.get("payload") or {}).get("reused_from"):
                reused[node["kind"]] = reused.get(node["kind"], 0) + 1
        return {"nodes": counts, "reused": reused}

    async def _settle(self, node: dict, get_session: Callable[[str], Awaitable[dict]]) -> dict:
        snapshot = await get_session(node["session_id"])
        status = snapshot.get("status")
        if status not in TERMINAL:
            return node
        node = dict(node)
        node["session_id"], node["updated_at"] = None, time.time()
        if status == "completed":
            node["status"] = "done"
            node["payload"] = {**(node.get("payload") or {}), "session": snapshot.get("meta")}
            return node
        return self._failed(
            node, f"{status}: {str(snapshot.get('error_message') or snapshot.get('error_code') or '')[:300]}",
            retry=status != "cancelled",
        )

    @staticmethod
    def _failed(node: dict, error: str, retry: bool = True) -> dict:
        """Count the attempt and queue one more, or fail the node when its attempts are used up."""
        node["payload"] = {**(node.get("payload") or {}), "error": error}
        node["updated_at"] = time.time()
        node["attempt"] += 1
        node["status"] = "ready" if retry and node["attempt"] < NODE_ATTEMPTS else "failed"
        return node

    async def _dispatch(self, nodes: list[dict], create_session: Callable[[dict, str], Awaitable[str]]) -> None:
        promote(nodes)
        slots = self._concurrency - sum(node["status"] == "running" for node in nodes)
        for index, node in enumerate(nodes):
            if node["status"] != "ready":
                continue
            if slots <= 0:
                return
            try:
                if node["kind"] == "leaf":
                    prepared = await self._leaf_input(nodes, node)
                    if self._resumable.get("leaf") and await self._reuse_leaf(node, prepared):
                        continue
                    await self._stage_leaf(nodes, node, prepared)
                request = await self._session_request(node)
                session_id = await create_session(request, f"{self._task_id}:{node['node_id']}:{node['attempt'] + 1}")
            except GraphUnavailable:
                raise
            except Exception as exc:
                if getattr(exc, "transient", False) or isinstance(exc, (ConnectionError, asyncio.TimeoutError, OSError)):
                    raise  # the delivery retries; the node keeps its attempt
                logger.warning("Compile node could not be dispatched node=%s error_type=%s", node["node_id"], type(exc).__name__)
                nodes[index] = self._failed(node, f"dispatch: {str(exc)[:300]}")
                continue
            node.update(session_id=session_id, status="running", updated_at=time.time())
            slots -= 1

    # ---- node tasks ------------------------------------------------------------------------------

    def _node_task(self, node: dict, work: str) -> str:
        manifest = node["manifest_uri"]
        return (
            f"# Compile node {node['node_id']} — {node['kind']}\n\n"
            "You are one node of a compile graph. Do only this node's work: do not open another node's "
            "directory, do not do another stage's work, and do not write under the Wiki itself.\n\n"
            "## Set up\n\n"
            f"1. Save the Skill under `./skill`: read `{self._skill}/SKILL.md`, then every file under "
            f"`{self._skill}/scripts/` and `{self._skill}/references/`, keeping the relative paths.\n"
            f"2. `python3 ./skill/scripts/node_io.py pull --manifest {manifest} --dir ./node`\n\n"
            "## Your work\n\n"
            + work.rstrip()
            + "\n\n## Finish\n\n"
            f"Run `python3 ./skill/scripts/node_io.py push --manifest {manifest} --dir ./node`. It must report "
            "0 failed files. Your final reply lists the files you wrote and anything you could not do.\n"
        )

    def _plan_task(self, plan: dict) -> str:
        changes = self._request.get("changes")
        sources = " ".join(f"--from {quoted(uri)}" for uri in self._request.get("from") or [])
        incremental = f" --changes-json {quoted(json.dumps(changes, ensure_ascii=False))}" if changes else ""
        stage = (
            f"python3 ./skill/scripts/workspace_init.py {sources} --to {quoted(self._to)} --workspace ./node/ws "
            f"--skill-dir ./skill --token-budget {self._token_budget}"
        )
        return self._node_task(
            plan,
            "You prepare one compile. You do not write Wiki pages.\n\n"
            f"1. Stage the sources and write the plan listing:\n\n   `{stage} --plan-only --max-nodes 0{incremental}`\n\n"
            "2. Read `./node/ws/plan/plan_task.md`. Group the documents it lists into buckets, write "
            "`./node/ws/plan/bucket_plan.json`, and run its check command until it prints `plan: OK`.\n\n"
            f"3. Cut the nodes with the same command and the plan:\n\n   `{stage} "
            "--bucket-plan ./node/ws/plan/bucket_plan.json`\n\n"
            "4. `python3 ./skill/scripts/node_io.py collect --ws ./node/ws --dir ./node/out/plan`\n\n"
            "Read paths and titles only; do not read the source documents.\n",
        )

    async def _session_request(self, node: dict) -> dict:
        """The Runtime task of one node: the same `from` (its access boundary), the node's output as `to`."""
        args = dict(self._request.get("args") or {})
        for key in ("token_budget", "resume_from", "confirm_no_shell", "shell"):  # read by the kernel, not by a node
            args.pop(key, None)
        # A graph runs only where the Runtime executes commands; every node says so for the Skill.
        args.update(
            shell=True,
            manifest_uri=node["manifest_uri"],
            compile_node={"task_id": self._task_id, "node_id": node["node_id"], "kind": node["kind"]},
        )
        return {
            "task_type": "compile",
            "payload": {
                "from": list(self._request.get("from") or []),
                "to": node["output_uri"],
                "skill": self._skill,
                "instruction": (await self._read(self._join(self.node_uri(node["node_id"], "in"), "task.md"))).decode("utf-8"),
                "args": args,
            },
        }

    # ---- expansion -------------------------------------------------------------------------------

    async def _expand(self, nodes: list[dict]) -> None:
        stage = stage_of(nodes)
        if stage == "plan" and self._all_done(nodes, "plan"):
            await self._expand_leaves(nodes)
            set_stage(nodes, "leaf")
            stage = "leaf"
        if stage == "leaf" and self._all_done(nodes, "leaf"):
            await self._expand_group(nodes)
            set_stage(nodes, "group")
            stage = "group"
        if stage == "group" and self._all_done(nodes, "group"):
            await self._expand_modules(nodes)
            set_stage(nodes, "module")
            stage = "module"
        if stage == "module" and self._all_done(nodes, "module"):
            await self._expand_global(nodes)
            set_stage(nodes, "global")
            stage = "global"
        if stage == "global" and self._all_done(nodes, "global"):
            set_stage(nodes, "finalize")
            stage = "finalize"
        if stage == "finalize" and all(node["status"] in ("done", "failed") for node in kind_nodes(nodes, "repair")):
            # A repair node that is waiting or running keeps the stage paused: the pages it
            # hands back are laid over the workspace before the next attempt.
            await self._finalize(nodes)

    @staticmethod
    def _all_done(nodes: list[dict], kind: str) -> bool:
        """True when no node of this kind is unfinished; a stage with no such node is complete."""
        return all(node["status"] == "done" for node in kind_nodes(nodes, kind))

    async def _plan_ledger(self, nodes: list[dict]) -> tuple[dict, list[str]]:
        """The ledger the plan node produced and the URIs of the shard files it cut."""
        out = kind_nodes(nodes, "plan")[0]["output_uri"]
        return await self._json(self._join(out, "plan/ledger.json")), await self._list(self._join(out, "plan/shards"))

    async def _expand_leaves(self, nodes: list[dict]) -> None:
        ledger, shards = await self._plan_ledger(nodes)
        if ledger.get("mode") == "survival":
            raise GraphFailed("The plan node entered summary mode; the graph needs full shards")
        plan_id = kind_nodes(nodes, "plan")[0]["node_id"]
        for uri in shards:
            shard = await self._json(uri)
            node = self._new_node(nodes, "leaf", shard.get("bucket") or shard["id"], [plan_id])
            node["payload"] = {"shard": shard["id"], "shard_uri": uri}
            nodes.append(node)

    async def _leaf_input(self, nodes: list[dict], node: dict) -> dict:
        """Read what a leaf reads: its sources, the existing pages it rewrites, its deletions.

        The sources are hashed as they are read now, not as the plan found them, so a leaf
        is reused only when its content is the same at the moment of the reuse.
        """
        ledger, _ = await self._plan_ledger(nodes)
        shard = await self._json(node["payload"]["shard_uri"])
        sources = []
        texts: dict = {}
        for source in ledger.get("sources") or []:
            if source.get("shard") != shard["id"]:
                continue
            texts[source["id"]] = await self._read(source["cite"])
            sources.append([source["id"], source["cite"], hashlib.sha256(texts[source["id"]]).hexdigest()])
        pages, page_bytes = [], {}
        for rel in sorted(set(shard.get("affected_pages") or []) | set(shard.get("related_pages") or [])):
            page_bytes[rel] = await self._read(self._join(self._to, rel))
            pages.append([rel, hashlib.sha256(page_bytes[rel]).hexdigest()])
        deleted = shard.get("deleted_diffs")
        if deleted is None:  # a plan node that ran an older Stage 0
            cites = ledger.get("baseline_cites") or {}
            deleted = [
                item for item in ledger.get("deleted_diffs") or []
                if set((cites.get(item.get("uri")) or {}).get("pages") or []) & set(shard.get("affected_pages") or [])
            ]
        rows = [["source", *row] for row in sources] + [["page", *row] for row in pages]
        rows += [["deleted", item] for item in deleted]
        signature = content_signature(rows + [["instructions", ledger.get("instructions") or ""]])
        return {"signature": signature, "sources": texts, "pages": page_bytes, "deleted": deleted}

    async def _reuse_leaf(self, node: dict, prepared: dict) -> bool:
        """Stand in for a leaf with what an earlier compile's leaf produced from the same content."""
        earlier = self._resumable["leaf"].get(prepared["signature"])
        return earlier is not None and await self._reuse(node, earlier, prepared["signature"])

    async def _stage_leaf(self, nodes: list[dict], node: dict, prepared: dict) -> None:
        """Write a leaf's sources, affected pages and manifest just before it is dispatched."""
        ledger, _ = await self._plan_ledger(nodes)
        shard = await self._json(node["payload"]["shard_uri"])
        shard_id = shard["id"]
        input_dir = self.node_uri(node["node_id"], "in")
        writes = []
        manifest = {
            "task_id": self._task_id, "node_id": node["node_id"], "kind": "leaf", "shard": shard_id,
            "bucket": shard.get("bucket") or shard_id, "to": self._to, "from": self._request.get("from") or [],
            "instructions": ledger.get("instructions") or "", "input_dir": input_dir, "output_dir": node["output_uri"],
            "inputs": ["task.md"], "sources": [], "baseline_pages": [], "deleted_diffs": [],
        }
        for source in ledger.get("sources") or []:
            if source.get("shard") != shard_id:
                continue
            rel = f"sources/{source['id']}"
            writes.append(self._write(self._join(input_dir, rel), prepared["sources"][source["id"]]))
            manifest["sources"].append({"id": source["id"], "cite": source["cite"], "path": rel, "doc_id": source.get("doc_id")})
            manifest["inputs"].append(rel)
        manifest["related_pages"] = shard.get("related_pages") or []
        for rel, data in prepared["pages"].items():
            writes.append(self._write(self._join(input_dir, f"baseline_pages/{rel}"), data))
            manifest["baseline_pages"].append({"id": rel, "path": f"baseline_pages/{rel}"})
            manifest["inputs"].append(f"baseline_pages/{rel}")
        manifest["deleted_diffs"] = prepared["deleted"]
        # Recorded so that a compile resumed from this one can tell the node's input apart.
        node["payload"] = {**(node.get("payload") or {}), "signature": prepared["signature"]}
        work = (
            "Run `python3 ./skill/scripts/workspace_init.py --node ./node --skill-dir ./skill`.\n\n"
            "It bundles this node's sources and writes `./node/ws/shards/worker_task_01.md`. Read that task sheet "
            "and do exactly what it says. Its `<ws>/extractions` path already points at `./node/out`, so the pages, "
            "`result.json` and `fact_cards.json` you write are this node's output. Run the self-check the task sheet names.\n"
        )
        writes.append(self._write(self._join(input_dir, "task.md"), self._node_task(node, work)))
        writes.append(self._write(node["manifest_uri"], json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"))
        await asyncio.gather(*writes)

    async def _collect_drafts(self, nodes: list[dict]) -> tuple[list[dict], dict]:
        """Every draft page the leaf nodes wrote, and the fact cards each leaf registered.

        A draft's key is `<leaf node>/<path under pages>`; the same key names the draft in a
        merge node's input directory.
        """
        merge_plan = skill_module(self._scripts_dir, "merge_plan")
        ledger, _ = await self._plan_ledger(nodes)
        cite_set = {source["cite"] for source in ledger.get("sources") or []} | set(ledger.get("baseline_cites") or {})
        drafts, cards = [], defaultdict(list)
        for leaf in kind_nodes(nodes, "leaf"):
            out = leaf["output_uri"]
            for uri in await self._list(out):
                rel = uri[len(out) :].strip("/")
                if rel.endswith("/fact_cards.json"):
                    registered = await self._optional_json(uri)
                    for card in (registered.get("cards") or [] if isinstance(registered, dict) else registered) or []:
                        if isinstance(card, dict) and card.get("subject") and card.get("claim"):
                            cards[leaf["node_id"]].append(dict(card, shard=leaf["payload"]["shard"]))
                elif rel.endswith(".md") and "/pages/" in rel:
                    text = (await self._read(uri)).decode("utf-8")
                    front, body = merge_plan.parse_frontmatter(text)
                    page_type = str(front.get("type", "")).strip()
                    title = str(front.get("title", "")).strip()
                    path = Path(rel.split("/pages/", 1)[1])
                    key = f"{leaf['node_id']}/{path.as_posix()}"
                    drafts.append(
                        {
                            "key": key, "uri": uri, "shard": leaf["payload"]["shard"], "file": f"./node/in/drafts/{key}",
                            "draft_rel": path.as_posix(),
                            "rel": f"{page_type}/{merge_plan.safe_name(title)}.md" if page_type else path.as_posix(),
                            "type": page_type, "title": title, "description": str(front.get("description", "")).strip(),
                            "body": body, "bytes": len(text.encode("utf-8")), "sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
                            "cites": merge_plan.extract_cites(body, cite_set),
                            "anchors": [match.group(1) for match in merge_plan.ANCHOR_RE.finditer(body)],
                            "has_human": False,
                        }
                    )
        return sorted(drafts, key=lambda page: page["key"]), dict(cards)

    def _drafts_signature(self, members: list) -> str:
        """A digest of draft pages by where they come from and what they say."""
        return content_signature([[f"{page['shard']}/{page['draft_rel']}", page["sha256"]] for page in members])

    async def _expand_group(self, nodes: list[dict]) -> None:
        """A grouping worker is needed only when there are enough drafts to overlap."""
        drafts, _ = await self._collect_drafts(nodes)
        set_stage(nodes, stage_of(nodes), draft_count=len(drafts))
        if len(drafts) <= GROUPING_SKIP_PAGES:
            return
        planning = skill_module(self._scripts_dir, "planning")
        node = self._new_node(nodes, "group", None, [leaf["node_id"] for leaf in kind_nodes(nodes, "leaf")])
        nodes.append(node)
        signature = self._drafts_signature(drafts)
        earlier = self._resumable.get("group", {}).get(signature)
        if earlier is not None and await self._reuse(node, earlier, signature):
            return
        input_dir = self.node_uri(node["node_id"], "in")
        entries = [
            {"id": page["key"], "title": page["title"], "directory": "", "note": page["description"][:160], "tokens": max(1, page["bytes"] // 4)}
            for page in drafts
        ]
        with tempfile.TemporaryDirectory(prefix="ov-compile-group-") as directory:
            written = planning.write_plan_inputs(
                entries, directory, skill_dir="./skill", output_path="./node/out/semantic_groups.json",
                heading="group the draft pages",
                guidance=(
                    "Drafts that explain the same subject, or fragments of one subject, go in one group: they will be merged into one page.",
                    "Synonyms and mixed languages name one subject: `Permissions` and `ACL` belong together.",
                    "A draft that stands well on its own may be left in no group; it is then kept as it is.",
                ),
            )
            source = Path(written["input"]).parent
            listings = sorted(path.name for path in source.glob("plan_listing_*.md"))
            task = (source / "plan_task.md").read_text(encoding="utf-8").replace(written["input"], "./node/in/plan_input.json")
            writes = [
                self._write(self._join(input_dir, "group_task.md"), task),
                self._write(self._join(input_dir, Path(written["input"]).name), Path(written["input"]).read_text(encoding="utf-8")),
            ] + [self._write(self._join(input_dir, name), (source / name).read_text(encoding="utf-8")) for name in listings]
            work = (
                "Read `./node/in/group_task.md` and do exactly what it says: group the draft pages it lists into "
                "`./node/out/semantic_groups.json` and run its check command until it prints `plan: OK`. "
                "Do not open the drafts themselves; the listing has each one's title and description.\n"
            )
            manifest = {
                "task_id": self._task_id, "node_id": node["node_id"], "kind": "group", "input_dir": input_dir,
                "output_dir": node["output_uri"], "sources": [], "baseline_pages": [], "deleted_diffs": [],
                "inputs": ["task.md", "group_task.md", Path(written["input"]).name] + listings,
            }
            writes += [
                self._write(self._join(input_dir, "task.md"), self._node_task(node, work)),
                self._write(node["manifest_uri"], json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"),
            ]
            await asyncio.gather(*writes)
        node["payload"] = {"drafts": len(drafts), "signature": signature}

    async def _expand_modules(self, nodes: list[dict]) -> None:
        planning, merge_plan = skill_module(self._scripts_dir, "planning"), skill_module(self._scripts_dir, "merge_plan")
        drafts, cards = await self._collect_drafts(nodes)
        ledger, _ = await self._plan_ledger(nodes)
        answer = aliases = None
        for group in kind_nodes(nodes, "group"):
            out = group["output_uri"]
            answer = await self._optional_json(self._join(out, "semantic_groups.json"))
            aliases = merge_plan.normalize_aliases(await self._optional_json(self._join(out, "subject_aliases.json")))
        by_key = {page["key"]: page for page in drafts}
        for page in drafts:
            page["has_human"] = page["rel"] in await self._human_pages(ledger)
        groups, _ = merge_plan.grouping_plan(drafts, answer, merge_plan.same_path_keys(drafts), max_bytes=MERGE_BATCH_BYTES)
        batches = planning.pack_merge_batches(groups, {page["key"]: page["bytes"] for page in drafts}, MERGE_BATCH_BYTES)
        table = planning.index_fact_cards(
            [dict(card, _page=key) for key, items in cards.items() for card in items], aliases
        )
        merged = {key for batch in batches for group in batch["subgroups"] for key in group["members"]}
        passthrough = [{"key": page["key"], "uri": page["uri"], "rel": page["rel"]} for page in drafts if page["key"] not in merged]
        depends = [leaf["node_id"] for leaf in kind_nodes(nodes, "leaf")]
        for index, batch in enumerate(batches, 1):
            members = sorted(key for group in batch["subgroups"] for key in group["members"])
            node = self._new_node(nodes, "module", batch["subgroups"][0]["bucket"], depends)
            nodes.append(node)
            signature = self._drafts_signature([by_key[key] for key in members])
            earlier = self._resumable.get("module", {}).get(signature)
            if earlier is not None and await self._reuse(node, earlier, signature):
                continue
            entry = {
                "id": f"merge_{index:02d}",
                "domain": ", ".join(sorted({group["bucket"] for group in batch["subgroups"]})),
                "subgroups": batch["subgroups"], "members": members,
                "draft_rels": [by_key[key]["rel"] for key in members], "bytes": batch["bytes"],
            }
            task = merge_plan.render_merge_task(
                entry, by_key, "./skill", Path("./node/out"), self._request.get("instruction") or "",
                merge_plan.claims_elsewhere(table, set(members)),
            )
            input_dir = self.node_uri(node["node_id"], "in")
            manifest = {
                "task_id": self._task_id, "node_id": node["node_id"], "kind": "module", "input_dir": input_dir,
                "output_dir": node["output_uri"], "sources": [], "baseline_pages": [], "deleted_diffs": [],
                "inputs": [{"uri": by_key[key]["uri"], "path": f"drafts/{key}"} for key in members] + ["task.md"],
            }
            node["payload"] = {"batch": entry["id"], "drafts": len(members), "signature": signature}
            await asyncio.gather(
                self._write(self._join(input_dir, "task.md"), self._node_task(node, task)),
                self._write(node["manifest_uri"], json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"),
            )
        set_stage(nodes, stage_of(nodes), passthrough=passthrough, merge_batches=len(batches))

    async def _human_pages(self, ledger: dict) -> set:
        """Existing pages that carry a human resolution: a merge must keep their path and sentence."""
        render_staging = skill_module(self._scripts_dir, "render_staging")
        pages = set()
        for entry in ledger.get("baseline") or []:
            try:
                if render_staging.human_records((await self._read(self._join(self._to, entry["id"]))).decode("utf-8")):
                    pages.add(entry["id"])
            except (NotFoundError, UnicodeDecodeError):
                continue
        return pages

    async def _expand_global(self, nodes: list[dict]) -> None:
        """The final pages of every group, linked by one node when there is more than one group."""
        record = stage_record(nodes)
        pages = [
            {"key": f"passthrough/{index}", "uri": item["uri"], "rel": item["rel"]}
            for index, item in enumerate(record["payload"].get("passthrough") or [])
        ]
        for module in kind_nodes(nodes, "module"):
            base = self._join(module["output_uri"], "consolidated/pages")
            pages += [{"key": f"{module['node_id']}/{uri[len(base):].strip('/')}", "uri": uri, "rel": uri[len(base):].strip("/")} for uri in await self._list(base)]
        record["payload"]["final_pages"] = pages
        modules = kind_nodes(nodes, "module")
        if len(pages) < 2 or not modules:
            return
        node = self._new_node(nodes, "global", None, [module["node_id"] for module in modules])
        nodes.append(node)
        signature = ""
        if self._resumable.get("global"):
            # The pages are read for their content only when an earlier global node might stand.
            signature = content_signature([
                [page["rel"], hashlib.sha256(await self._read(page["uri"])).hexdigest()] for page in pages
            ])
            earlier = self._resumable["global"].get(signature)
            if earlier is not None and await self._reuse(node, earlier, signature):
                return
        node["payload"] = {"pages": len(pages), "signature": signature}
        input_dir = self.node_uri(node["node_id"], "in")
        rows = ["| Page (under `in/pages`) | Wiki path |", "| --- | --- |"]
        rows += [f"| `{page['key']}` | `{page['rel']}` |" for page in pages]
        work = (
            "Read `./node/in/catalog.md` and the pages it lists, then link the Wiki across the groups that produced them.\n\n"
            "- Add a short `## Related pages` section to a page when other listed pages explain a subject it relies on. "
            "Name each related page by its Wiki path from the catalog.\n"
            "- When pages from different groups state incompatible rules, numbers, dates, defaults or owners, open the cited "
            "sources of both sides, copy verbatim quotes, and record the conflict.\n"
            "- When two pages from different groups cover one subject, keep one: write the kept page, with the "
            "other's content merged in, to `./node/out/pages/<Wiki path>`, and write `./node/out/redirects.json` "
            "as `{\"<merged-away page path>\": \"<kept page path>\"}`.\n"
            "- Write `./node/out/patches.json`: `[{\"page\": \"<Wiki path>\", \"append\": \"<markdown>\"}]`.\n"
            "- Write `./node/out/conflicts.json`: the conflicts, each with `id` (starting `GLOBAL-C`), `conflict_type`, "
            "`severity`, `problem_description`, `reason`, and `claims` carrying `source`, `line` and a verbatim `quote`. "
            "Put each anchored sentence in the patch of the page it belongs to.\n"
            "- Do not rewrite a page, drop a citation or an anchor, or add a claim that no listed source supports.\n"
        )
        manifest = {
            "task_id": self._task_id, "node_id": node["node_id"], "kind": "global", "input_dir": input_dir,
            "output_dir": node["output_uri"], "sources": [], "baseline_pages": [], "deleted_diffs": [],
            "inputs": ["task.md", "catalog.md"] + [{"uri": page["uri"], "path": f"pages/{page['key']}"} for page in pages],
        }
        await asyncio.gather(
            self._write(self._join(input_dir, "catalog.md"), "# Final pages\n\n" + "\n".join(rows) + "\n"),
            self._write(self._join(input_dir, "task.md"), self._node_task(node, work)),
            self._write(node["manifest_uri"], json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"),
        )

    # ---- finalize --------------------------------------------------------------------------------

    async def _finalize(self, nodes: list[dict]) -> None:
        """Rebuild the standalone workspace from the nodes' output, run the Skill's stages, write the Wiki.

        A page the stages reject goes to a repair node instead of failing the compile, which by
        then has already run every other node. When the repair rounds are used up, the problems
        that remain are the failure.
        """
        ledger, _ = await self._plan_ledger(nodes)
        drafts, _ = await self._collect_drafts(nodes)
        with tempfile.TemporaryDirectory(prefix="ov-compile-final-") as directory:
            workspace = Path(directory)
            await self._assemble(nodes, ledger, drafts, workspace)
            await self._lay_repairs_over(nodes, workspace)
            problems = self._check(workspace)
            if problems:
                if len(kind_nodes(nodes, "repair")) >= REPAIR_ROUNDS:
                    raise GraphFailed(f"the compiled pages still fail the checks after {REPAIR_ROUNDS} repair rounds: {problems[:400]}")
                await self._open_repair(nodes, workspace, problems, drafts)
                return
            manifest = await self._apply_manifest(json.loads((workspace / "write_manifest.json").read_text(encoding="utf-8")))
        set_stage(nodes, "finished", result={**self._progress(nodes)["nodes"], "reused": self._progress(nodes)["reused"], **manifest})

    def _check(self, workspace: Path) -> str:
        """Run the Skill's render and gate stages; return what they reject, or '' when they accept."""
        for script in ("render_staging.py", "gate_check.py"):
            run = subprocess.run(
                [sys.executable, str(self._scripts_dir / script), "--workspace", str(workspace)],
                capture_output=True, text=True, check=False,
            )
            if run.returncode == 0:
                continue
            text = (run.stderr or run.stdout).strip()
            # The output ends with a traceback when a script itself breaks; that is not a
            # page problem and is reported whole.
            if "Traceback" in text:
                raise GraphFailed(f"{script} failed on the compiled pages: {text[-400:]}")
            if len(text) > REPAIR_PROBLEM_CHARS:
                dropped = text.count("\n", 0, REPAIR_PROBLEM_CHARS)
                text = text[:REPAIR_PROBLEM_CHARS] + f"\n(... {dropped} problems listed; more of the same kind may follow)"
            return f"{script} rejected the compiled pages:\n{text}"
        return ""

    async def _open_repair(self, nodes: list[dict], workspace: Path, problems: str, drafts: list) -> None:
        """Hand the rejected pages to a repair node with what it takes to fix them."""
        producers = [node["node_id"] for node in nodes if node["kind"] in ("leaf", "module", "global")]
        node = self._new_node(nodes, "repair", "finalize", producers)
        nodes.append(node)
        input_dir = self.node_uri(node["node_id"], "in")
        files = repair_files(workspace, problems, drafts)
        manifest = {
            "task_id": self._task_id, "node_id": node["node_id"], "kind": "repair", "input_dir": input_dir,
            "output_dir": node["output_uri"], "sources": [], "baseline_pages": [], "deleted_diffs": [],
            "inputs": ["task.md", "problems.md"] + files,
        }
        node["payload"] = {"problems": problems.count("\n") + 1, "files": len(files)}
        writes = [
            self._write(self._join(input_dir, "problems.md"), problems.rstrip() + "\n"),
            self._write(self._join(input_dir, "task.md"), self._repair_task(node)),
            self._write(node["manifest_uri"], json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"),
        ] + [self._write(self._join(input_dir, rel), (workspace / rel).read_bytes()) for rel in files]
        await asyncio.gather(*writes)

    def _repair_task(self, node: dict) -> str:
        return self._node_task(
            node,
            "`./node/in/problems.md` lists what the compile's checks rejected, one `CODE  where  detail` per line;\n"
            "the codes are explained in the Skill's `references/03_quality_gate_spec.md`. The files the problems\n"
            "name are under `./node/in/` at the paths they have in the compile, together with every `result.json`\n"
            "and the sources that conflict claims quote.\n\n"
            "1. Read `problems.md` and fix only the files its problems name. Keep every conflict anchor, every\n"
            "   citation and every human-protected sentence that is valid; copy quotes verbatim from the sources\n"
            "   under `./node/in/raw_from/`; do not rewrite a page that has no problem. When many pages share one\n"
            "   mistake, a script that fixes them all is fine.\n"
            "2. Copy each file you changed to `./node/out/` under the same relative path as in `./node/in/`\n"
            "   (for example `./node/out/consolidated/pages/concept/Refunds.md`). Upload only changed files; a\n"
            "   file you do not hand back stays as it was.\n",
        )

    async def _lay_repairs_over(self, nodes: list[dict], workspace: Path) -> None:
        """Replace the workspace files each finished repair node handed back."""
        for node in kind_nodes(nodes, "repair"):
            if node["status"] != "done":
                continue
            out = node["output_uri"]
            for uri in await self._list(out):
                rel = uri[len(out):].strip("/")
                parts = Path(rel).parts
                if not rel or ".." in parts or rel.startswith("/"):
                    raise GraphFailed(f"Node {node['node_id']} handed back a path outside the workspace: {rel}")
                target = workspace / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(await self._read(uri))

    async def _assemble(self, nodes: list[dict], ledger: dict, drafts: list[dict], workspace: Path) -> None:
        """Lay the nodes' output out as the standalone workspace the Skill's stages expect."""
        (workspace / "baseline_to").mkdir()
        for entry in ledger.get("baseline") or []:
            rel = entry["id"]
            target = workspace / "baseline_to" / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(await self._read(self._join(self._to, rel)))
            entry["cached_path"], entry["title"] = f"baseline_to/{rel}", entry.get("title") or Path(rel).stem
            entry.pop("local_path", None)
        (workspace / "shards").mkdir()
        for uri in await self._list(self._join(kind_nodes(nodes, "plan")[0]["output_uri"], "plan/shards")):
            (workspace / "shards" / uri.rsplit("/", 1)[-1]).write_bytes(await self._read(uri))

        references = set()
        for leaf in kind_nodes(nodes, "leaf"):
            for uri in await self._list(leaf["output_uri"]):
                target = workspace / uri[len(leaf["output_uri"]):].strip("/")
                target.parent.mkdir(parents=True, exist_ok=True)
                content = await self._read(uri)
                target.write_bytes(content)
                if target.name == "result.json":
                    for conflict in json.loads(content).get("conflicts") or []:
                        references.update(str(claim.get("source", "")) for claim in conflict.get("claims") or [])
        index = chunks_by_reference(ledger)
        needed = {}
        for reference in references:
            for chunk in index.get(str(reference).strip().lstrip("#"), []) + index.get(str(reference).strip().lstrip("#") + ".md", []):
                needed[chunk["id"]] = chunk
        (workspace / "raw_from").mkdir()
        for chunk in needed.values():
            target = workspace / "raw_from" / chunk["id"]
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(await self._read(chunk["cite"]))
        for entry in ledger.get("sources") or []:
            entry["cached_path"] = f"raw_from/{entry['id']}"
            entry.pop("local_path", None)
        (workspace / "ledger.json").write_text(json.dumps(ledger, ensure_ascii=False), encoding="utf-8")

        pages = {}
        for item in stage_record(nodes)["payload"].get("passthrough") or []:
            pages[item["rel"]] = await self._read(item["uri"])
        for module in kind_nodes(nodes, "module"):
            for uri in await self._list(self._join(module["output_uri"], "consolidated/pages")):
                pages[uri.split("/consolidated/pages/", 1)[1]] = await self._read(uri)
        results = []
        for number, module in enumerate(kind_nodes(nodes, "module"), 1):
            name = f"merge_result_{number:02d}.json"
            result = await self._optional_json(self._join(module["output_uri"], "consolidation/merge_result.json"))
            if result is None:
                raise GraphFailed(f"Node {module['node_id']} wrote no merge_result.json")
            (workspace / "consolidation").mkdir(exist_ok=True)
            (workspace / "consolidation" / name).write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
            results.append({"id": f"merge_{number:02d}", "result_file": str(workspace / "consolidation" / name)})
        for global_node in kind_nodes(nodes, "global"):
            out = global_node["output_uri"]
            for patch in await self._optional_json(self._join(out, "patches.json")) or []:
                target = next((rel for rel in pages if rel == patch.get("page")), None)
                if target is not None:
                    pages[target] = self._append(pages[target], str(patch.get("append") or ""))
            for uri in await self._list(self._join(out, "pages")):
                pages[uri.split("/out/pages/", 1)[1]] = await self._read(uri)
            conflicts = await self._optional_json(self._join(out, "conflicts.json")) or []
            redirects = await self._optional_json(self._join(out, "redirects.json")) or {}
            # Links to a merged-away page are pointed at the kept one by the render step, which
            # reads the map from a merge result and no longer carries the old page over.
            stale = [old for old, kept in redirects.items() if old not in pages or kept not in pages]
            if stale:
                raise GraphFailed(f"Node {global_node['node_id']} redirects pages it did not deliver: {stale[:3]}")
            if conflicts or redirects:
                name = "merge_result_99.json"
                (workspace / "consolidation").mkdir(exist_ok=True)
                (workspace / "consolidation" / name).write_text(
                    json.dumps({"new_conflicts": conflicts, "redirect_map": redirects}, ensure_ascii=False), encoding="utf-8"
                )
                results.append({"id": "merge_99", "result_file": str(workspace / "consolidation" / name)})
        for rel, content in pages.items():
            target = workspace / "consolidated" / "pages" / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
        plan = {
            "grouping": "graph",
            "passthrough": stage_record(nodes)["payload"].get("passthrough") or [],
            "merge_groups": results,
            "expected_sources": sorted({cite for page in drafts for cite in page["cites"]}),
            "expected_conflicts": sorted({anchor for page in drafts for anchor in page["anchors"]}),
        }
        (workspace / "merge_plan.json").write_text(json.dumps(plan, ensure_ascii=False), encoding="utf-8")

    @staticmethod
    def _append(page: bytes, addition: str) -> bytes:
        """Add a section to a draft, before its Sources section when it has one."""
        text = page.decode("utf-8")
        for marker in ("\n## Sources\n", "\n## 来源\n"):
            if marker in text:
                head, tail = text.split(marker, 1)
                return f"{head.rstrip()}\n\n{addition.strip()}\n{marker}{tail}".encode("utf-8")
        return f"{text.rstrip()}\n\n{addition.strip()}\n".encode("utf-8")

    async def _apply_manifest(self, manifest: dict) -> dict:
        """Write, replace and delete the pages the gate accepted, in bounded batches."""
        # The target comes from the request, not from the ledger a node produced.
        base = self._to
        written = deleted = 0
        batch: list[dict] = []
        size = 0

        async def flush() -> None:
            nonlocal batch, size, written
            if not batch:
                return
            result = await self._fs.batch_write(
                root_uri=base, operations=batch, ctx=self._ctx, wait=False, skip_conflicts=True,
                processing_mode="semantic_and_vectors",
            )
            # With skip_conflicts the call succeeds even when it leaves a target out, so the
            # answer is compared with what was asked for.
            done = set()
            for key in ("created", "updated", "unchanged"):
                done.update(uri for uri in (result or {}).get(key) or [] if isinstance(uri, str))
            left = [operation for operation in batch if operation["uri"] not in done]
            for operation in left:
                # A target left out once is written on its own, where the error is not hidden.
                await self._fs.batch_write(
                    root_uri=base, operations=[operation], ctx=self._ctx, wait=False, skip_conflicts=False,
                    processing_mode="semantic_and_vectors",
                )
            written += len(batch)
            batch, size = [], 0

        for page in manifest["pages"]:
            mode = page.get("mode")
            if mode == "skip":
                continue
            uri = self._join(base, page["path"])
            if mode == "delete":
                await self._fs.rm(uri, ctx=self._ctx)
                deleted += 1
                continue
            content = Path(page["file"]).read_bytes()
            records = page.get("records") or 0
            batch.append(
                {
                    "uri": uri, "content": content.decode("utf-8"), "mode": "create" if mode == "create" else "replace",
                    "tags": [f"has_conflict={'true' if records else 'false'}", f"conflict_num={records}"], "tag_mode": "append",
                }
            )
            size += len(content)
            if len(batch) >= WRITE_BATCH_PAGES or size >= WRITE_BATCH_BYTES:
                await flush()
        await flush()
        return {"pages": written, "deleted": deleted}
