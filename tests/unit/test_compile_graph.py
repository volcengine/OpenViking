"""The compile graph, driven end to end against an in-memory filesystem and a fake runtime.

Each fake node session plays the agent for one node: it reads the node's manifest and
writes what that node is expected to write. The deterministic stages are the real ones —
the packaged Skill's render and gate scripts run on the workspace the graph assembles.
"""

import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.service import compile_graph
from openviking.service.external_task_service import ExternalTaskError
from openviking_cli.session.user_id import UserIdentifier

TASK = "cmp_" + "b" * 32
ROOT = f"viking://temp/u1/compile/{TASK}"
TO = "viking://resources/wiki"
SCRIPTS = Path(__file__).resolve().parents[2] / "openviking" / "system_assets" / "compile" / "example-skills" / "llm-wiki" / "scripts"


def filler(seed: str, sentences: int = 24) -> str:
    return " ".join(f"{seed} note {number} explains one more detail of the feature for the reader." for number in range(sentences))


SOURCES = {
    "billing/refunds.md": f"# Refunds\n\nA customer can request a refund within 30 days of purchase.\n\n{filler('Refunds')}\n",
    "billing/returns.md": f"# Returns\n\nA customer can return an item within 14 days of delivery.\n\n{filler('Returns')}\n",
    "shop/cart.md": f"# Cart\n\nThe cart keeps up to 99 different products.\n\n{filler('Cart')}\n",
    "shop/checkout.md": f"# Checkout\n\nGuest checkout is available for every store.\n\n{filler('Checkout')}\n",
}


class FakeFS:
    def __init__(self, files=None):
        self.files = dict(files or {})
        self.batches: list[dict] = []
        self.removed: list[str] = []
        self.leave_out = ""         # a path suffix the server leaves out of a batch
        self.written_before: set = set()

    async def write_file_bytes(self, uri, content, ctx=None, **_):
        self.files[uri] = content.encode("utf-8") if isinstance(content, str) else content

    async def read_file_bytes(self, uri, ctx=None, max_bytes=None, **_):
        if uri not in self.files:
            raise FileNotFoundError(uri)
        return self.files[uri][:max_bytes] if max_bytes else self.files[uri]

    async def tree(self, uri, node_limit=None, level_limit=None, ctx=None, **_):
        prefix = uri.rstrip("/") + "/"
        if not any(name.startswith(prefix) for name in self.files):
            raise FileNotFoundError(uri)
        # Entries of the first `level_limit` levels: a file at that depth, or the directory
        # that stands for what lies deeper. Without a limit every file is listed.
        depth = None if level_limit is None else max(1, int(level_limit))
        entries, directories = [], set()
        for name in sorted(self.files):
            if not name.startswith(prefix):
                continue
            parts = name[len(prefix):].split("/")
            if depth is None or len(parts) <= depth:
                entries.append({"uri": name, "name": parts[-1], "isDir": False})
            else:
                directories.add("/".join(parts[:depth]))
        return [{"uri": prefix + name + "/", "name": name.rsplit("/", 1)[-1], "isDir": True} for name in sorted(directories)] + entries

    async def batch_write(self, *, root_uri, operations, ctx, **_):
        self.batches.append({"root_uri": root_uri, "operations": operations})
        done = {"created": [], "updated": [], "unchanged": []}
        for operation in operations:
            # `skip_conflicts` lets the server leave a target out while still answering success.
            if self.leave_out and operation["uri"].endswith(self.leave_out) and len(operations) > 1:
                continue
            self.files[operation["uri"]] = operation["content"].encode("utf-8")
            done["replace" if operation["uri"] in self.written_before else "created"].append(operation["uri"])
            self.written_before.add(operation["uri"])
        return {"root_uri": root_uri, "queue_status": None, "conflicts": [], **done}

    async def rm(self, uri, recursive=False, ctx=None, **_):
        self.removed.append(uri)
        prefix = uri.rstrip("/") + "/"
        for name in [name for name in self.files if name.startswith(prefix)]:
            del self.files[name]


class MemoryStore:
    def __init__(self):
        self.rows: dict = {}  # task id -> that compile's nodes
        self.nodes_ready = True

    @property
    def nodes(self):
        return [dict(node) for nodes in self.rows.values() for node in nodes]

    async def list_nodes(self, task_id):
        return [dict(node) for node in self.rows.get(task_id, [])]

    async def replace_nodes(self, task_id, nodes):
        self.rows[task_id] = [dict(node) for node in nodes]

    async def delete_nodes(self, task_id):
        self.rows.pop(task_id, None)


class FakeRuntime:
    """Every session completes at once; ``act`` plays the agent of the node it was asked to run."""

    def __init__(self, fs: FakeFS, act):
        self.fs, self.act, self.sessions, self.requests = fs, act, {}, []

    async def create_session(self, request, key):
        session = f"s{len(self.sessions) + 1}"
        self.sessions[session] = request
        self.requests.append(request)
        await self.act(request["payload"])
        return session

    async def get_session(self, session_id):
        return {"status": "completed", "meta": {"session": session_id}}


def context():
    return RequestContext(user=UserIdentifier("acct", "u1"), role=Role.USER)


def plan_files(fs: FakeFS) -> dict:
    """What the plan node uploads, made by the real Stage 0 from the sources in the fake filesystem."""
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        source_dir, target_dir, workspace = root / "src", root / "to", root / "ws"
        for rel in SOURCES:
            path = source_dir / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(fs.files[f"viking://resources/src/{rel}"])
        target_dir.mkdir()
        (target_dir / "concept").mkdir()
        (target_dir / "concept" / "Old.md").write_bytes(fs.files[f"{TO}/concept/Old.md"])
        subprocess.run(
            [sys.executable, str(SCRIPTS / "workspace_init.py"), "--from", str(source_dir), "--to", str(target_dir),
             "--workspace", str(workspace), "--token-budget", "1500"],
            capture_output=True, text=True, check=True,
        )
        ledger = json.loads((workspace / "ledger.json").read_text(encoding="utf-8"))
        for source in ledger["sources"]:
            # The kernel addresses a source by its URI, not by the plan node's sandbox path.
            source["cite"] = f"viking://resources/src/{source['id']}"
        files = {"plan/ledger.json": json.dumps(ledger).encode("utf-8")}
        files.update({f"plan/shards/{path.name}": path.read_bytes() for path in (workspace / "shards").glob("shard_*.json")})
        return files


def plan_output(fs: FakeFS, tmp_path: Path) -> None:
    """Pre-stage what the plan node of the fixture's compile uploaded."""
    for rel, data in plan_files(fs).items():
        fs.files[f"{ROOT}/nodes/n0002/out/{rel}"] = data


def node_of(fs: FakeFS, payload) -> dict:
    uri = payload["args"]["manifest_uri"]
    return json.loads(fs.files[uri])


async def act(fs: FakeFS, payload) -> None:
    node = node_of(fs, payload)
    out = node["output_dir"]
    kind = node["kind"]
    if kind == "plan":
        for rel, data in plan_files(fs).items():
            fs.files[f"{out}/{rel}"] = data
    elif kind == "leaf":
        shard = node["shard"]
        pages = f"{out}/extractions/{shard}/pages"
        coverage, conflicts = {}, []
        for index, source in enumerate(node["sources"], 1):
            text = fs.files[f"viking://resources/src/{source['id']}"].decode("utf-8")
            title, claim = text.splitlines()[0].lstrip("# "), text.splitlines()[2]
            cite = f"{source['cite']}#L3"
            name = Path(source["id"]).stem
            conflict_present = name == "returns"
            anchored = ""
            if conflict_present:  # refunds and returns share a bucket, so they share a leaf node
                refunds = next(item for item in node["sources"] if item["id"].endswith("refunds.md"))
                anchored = (
                    f"[[S{index}-C1]]A refund can be requested within 30 days ([Refunds](<{refunds['cite']}#L3>)) "
                    f"while a return is accepted within 14 days ([{title}](<{cite}>)).[[/S{index}-C1]]"
                )
            body = anchored if conflict_present else f"{claim} ([{title}](<{cite}>))."
            fs.files[f"{pages}/concept/{name}.md"] = (
                f"---\ntype: concept\ntitle: {title}\ndescription: How {title.lower()} works.\n---\n# {title}\n\n{body}\n"
            ).encode("utf-8")
            coverage[source["id"]] = f"concept/{name}.md"
            if conflict_present:
                conflicts.append(
                    {
                        "id": f"S{index}-C1", "conflict_type": "fact", "severity": "high", "state": "unfixed",
                        "capability": title,
                        "problem_description": "The two windows differ.", "reason": "Both sources state a window for the same kind of request.",
                        "claims": [
                            {"source": refunds["id"], "line": 3, "quote": fs.files[refunds["cite"]].decode("utf-8").splitlines()[2]},
                            {"source": source["id"], "line": 3, "quote": claim},
                        ],
                    }
                )
        fs.files[f"{out}/extractions/{shard}/result.json"] = json.dumps({"coverage": coverage, "skipped": [], "conflicts": conflicts}).encode("utf-8")
        fs.files[f"{out}/extractions/{shard}/fact_cards.json"] = json.dumps([{"subject": "Refunds", "attribute": "deadline", "claim": "30 days", "cite": "x", "page": "concept/refunds.md"}]).encode("utf-8")
    elif kind == "group":
        fs.files[f"{out}/semantic_groups.json"] = json.dumps({"buckets": [{"name": "Money back", "documents": ["#1", "#2"]}]}).encode("utf-8")
    elif kind == "module":
        drafts = [item for item in node["inputs"] if isinstance(item, dict)]
        fs.files[f"{out}/consolidated/pages/concept/Money back.md"] = (
            "---\ntype: concept\ntitle: Money back\ndescription: Refunds and returns.\n---\n# Money back\n\n"
            "[[S2-C1]]A refund can be requested within 30 days ([Refunds](<viking://resources/src/billing/refunds.md#L3>)) "
            "while a return is accepted within 14 days ([Returns](<viking://resources/src/billing/returns.md#L3>)).[[/S2-C1]]\n"
        ).encode("utf-8")
        assert drafts, "the merge node must receive its drafts"
        fs.files[f"{out}/consolidation/merge_result.json"] = json.dumps({"output_pages": ["concept/Money back.md"], "redirect_map": {}, "dedup_conflicts": {}, "new_conflicts": []}).encode("utf-8")


def make_graph(fs: FakeFS, store: MemoryStore, task_id: str = TASK, **request_extra):
    return compile_graph.CompileGraph(
        fs=fs, store=store, account_id="acct", task_id=task_id, user_id="u1", ctx=context(),
        request={"skill": compile_graph.PACKAGED_SKILL, "from": ["viking://resources/src"], "to": TO, "instruction": "", "args": None, **request_extra},
        scripts_dir=SCRIPTS, concurrency=3, token_budget=compile_graph.token_budget_of(request_extra.get("args"), 60_000),
    )


async def drive(graph: compile_graph.CompileGraph, runtime: FakeRuntime) -> dict:
    for _ in range(20):
        snapshot = await graph.advance(get_session=runtime.get_session, create_session=runtime.create_session)
        if snapshot["status"] != "running":
            return snapshot
    raise AssertionError("the graph did not finish")


@pytest.fixture
def staged(tmp_path):
    fs = FakeFS({f"viking://resources/src/{rel}": text.encode("utf-8") for rel, text in SOURCES.items()})
    fs.files[f"{TO}/concept/Old.md"] = b"---\ntype: concept\ntitle: Old\ndescription: Kept.\n---\n# Old\n\nUntouched.\n\n## Sources\n\n- [Refunds](<viking://resources/src/billing/refunds.md>)\n\n<!-- CONFLICTS_CONTENT\n-->\n"
    plan_output(fs, tmp_path)
    return fs


@pytest.mark.asyncio
async def test_graph_runs_every_stage_and_writes_the_wiki(staged):
    fs, store = staged, MemoryStore()
    runtime = FakeRuntime(fs, lambda payload: act(fs, payload))
    graph = make_graph(fs, store)
    await graph.start()

    snapshot = await drive(graph, runtime)
    assert snapshot["status"] == "completed", snapshot
    kinds = [request["payload"]["args"]["compile_node"]["kind"] for request in runtime.requests]
    # plan, two leaf nodes, a grouping node, one merge node and one global node.
    assert kinds == ["plan", "leaf", "leaf", "group", "module", "global"]
    assert [node["status"] for node in store.nodes if node["kind"] != "graph"] == ["done"] * 6

    written = sorted(operation["uri"] for batch in fs.batches for operation in batch["operations"])
    assert f"{TO}/concept/Money back.md" in written
    assert f"{TO}/index.md" in written
    # A page no node touched is carried over unchanged, so it is never rewritten.
    assert f"{TO}/concept/Old.md" not in written
    assert "Money back" in fs.files[f"{TO}/index.md"].decode("utf-8")
    assert snapshot["result"]["pages"] == len(written)


@pytest.mark.asyncio
async def test_every_node_session_receives_its_own_manifest_and_output(staged):
    fs, store = staged, MemoryStore()
    runtime = FakeRuntime(fs, lambda payload: act(fs, payload))
    graph = make_graph(fs, store)
    await graph.start()
    await drive(graph, runtime)

    leaf = next(request for request in runtime.requests if request["payload"]["args"]["compile_node"]["kind"] == "leaf")
    payload = leaf["payload"]
    node = payload["args"]["compile_node"]
    assert payload["to"] == f"{ROOT}/nodes/{node['node_id']}/out"
    assert payload["from"] == ["viking://resources/src"]
    assert payload["skill"] == compile_graph.PACKAGED_SKILL
    manifest = json.loads(fs.files[payload["args"]["manifest_uri"]])
    assert manifest["output_dir"] == payload["to"]
    # The sources were staged under the node's input directory before it was dispatched.
    assert all(f"{manifest['input_dir']}/{source['path']}" in fs.files for source in manifest["sources"])
    assert "node_io.py pull" in payload["instruction"]
    merge = next(request for request in runtime.requests if request["payload"]["args"]["compile_node"]["kind"] == "module")
    inputs = json.loads(fs.files[merge["payload"]["args"]["manifest_uri"]])["inputs"]
    # A merge node reads the drafts where their leaf nodes left them; nothing is copied.
    assert all(item["uri"].startswith(f"{ROOT}/nodes/") for item in inputs if isinstance(item, dict))


@pytest.mark.asyncio
async def test_a_failed_node_is_retried_twice_and_then_fails_the_graph(staged):
    fs, store = staged, MemoryStore()

    class CrashingRuntime(FakeRuntime):
        """Every leaf session reports a crash the first time it is polled."""

        async def get_session(self, session_id):
            kind = self.sessions[session_id]["payload"]["args"]["compile_node"]["kind"]
            if kind == "leaf":
                return {"status": "failed", "error_message": "sandbox crashed"}
            return {"status": "completed"}

    runtime = CrashingRuntime(fs, lambda payload: act(fs, payload))
    graph = make_graph(fs, store)
    await graph.start()
    with pytest.raises(compile_graph.GraphFailed, match="leaf"):
        await drive(graph, runtime)
    leaf = next(node for node in store.nodes if node["kind"] == "leaf")
    assert leaf["attempt"] == 3 and leaf["status"] == "failed"
    assert "sandbox crashed" in leaf["payload"]["error"]
    # The finished nodes are kept: a resume starts after them, not from the plan again.
    assert [node["status"] for node in store.nodes if node["kind"] == "plan"] == ["done"]


@pytest.mark.asyncio
async def test_nodes_are_numbered_and_resumed_from_the_store(staged):
    fs, store = staged, MemoryStore()
    runtime = FakeRuntime(fs, lambda payload: act(fs, payload))
    graph = make_graph(fs, store)
    await graph.start()
    await graph.advance(get_session=runtime.get_session, create_session=runtime.create_session)
    assert [node["kind"] for node in store.nodes[:2]] == ["graph", "plan"]
    # A new graph object over the same store continues the same nodes instead of starting over.
    again = make_graph(fs, store)
    await drive(again, runtime)
    assert [node["node_id"] for node in store.nodes][:2] == ["n0001", "n0002"]
    assert len({node["node_id"] for node in store.nodes}) == len(store.nodes)


def test_a_wide_token_budget_must_be_an_integer_in_range():
    assert compile_graph.token_budget_of({"token_budget": 90_000}, 60_000) == 90_000
    assert compile_graph.token_budget_of(None, 60_000) == 60_000
    for value in (True, "90000", 500, 10**7):
        with pytest.raises(Exception):
            compile_graph.token_budget_of({"token_budget": value}, 60_000)


def test_only_the_packaged_skill_runs_as_a_graph():
    assert compile_graph.PACKAGED_SKILL == "viking://system/compile/example-skills/llm-wiki"
    assert compile_graph.uses_packaged_skill(compile_graph.PACKAGED_SKILL)
    assert compile_graph.uses_packaged_skill(compile_graph.PACKAGED_SKILL + "/SKILL.md")
    assert not compile_graph.uses_packaged_skill("viking://user/u1/skills/custom")
    assert not compile_graph.uses_packaged_skill(compile_graph.PACKAGED_SKILL + "-v2")


def test_a_waiting_node_becomes_ready_when_its_dependencies_finish():
    nodes = [
        {"node_id": "n0001", "kind": "plan", "status": "done", "depends_on": []},
        {"node_id": "n0002", "kind": "leaf", "status": "pending", "depends_on": ["n0001"]},
        {"node_id": "n0003", "kind": "module", "status": "pending", "depends_on": ["n0001", "n0002"]},
    ]
    compile_graph.promote(nodes)
    assert [node["status"] for node in nodes] == ["done", "ready", "pending"]


def test_every_way_of_naming_a_source_resolves_to_its_chunks():
    ledger = {
        "sources": [
            {"id": "a.md", "cite": "viking://s/a.md", "doc_id": "a.md"},
            {"id": "docs/b.md/c1.md", "cite": "viking://s/docs/b.md/c1.md", "doc_id": "docs/b.md"},
            {"id": "docs/b.md/c2.md", "cite": "viking://s/docs/b.md/c2.md", "doc_id": "docs/b.md"},
        ],
        "logical_docs": [{"id": "docs/b.md"}, {"id": "a.md"}],
    }
    index = compile_graph.chunks_by_reference(ledger)
    assert [chunk["id"] for chunk in index["viking://s/docs/b.md/c1.md"]] == ["docs/b.md/c1.md", "docs/b.md/c2.md"]
    assert [chunk["id"] for chunk in index["1"]] == ["docs/b.md/c1.md", "docs/b.md/c2.md"]
    assert [chunk["id"] for chunk in index["a"]] == ["a.md"]


def test_a_patch_goes_before_the_sources_section():
    page = b"---\ntype: concept\n---\n# T\n\nBody.\n\n## Sources\n\n- [A](<u>)\n"
    patched = compile_graph.CompileGraph._append(page, "## Related pages\n\n- [B](<b>)").decode("utf-8")
    assert patched.index("## Related pages") < patched.index("## Sources")
    assert patched.endswith("- [A](<u>)\n")


class _RuntimeWithoutShell:
    def __init__(self, capabilities):
        self.capabilities = capabilities
        self.asked = 0

    async def get_capabilities(self, connection=None):
        self.asked += 1
        if isinstance(self.capabilities, Exception):
            raise self.capabilities
        return self.capabilities

    async def create(self, request, *, connection, idempotency_key):
        self.created = request
        return SimpleNamespace(session_id="session-1")


def compile_service(runtime):
    from openviking.service.compile_service import CompileService
    from openviking_cli.utils.config.open_viking_config import CompileApiConfig

    service = CompileService(CompileApiConfig(), None, None)
    service._client = lambda: runtime
    graph = SimpleNamespace(start=AsyncMock(), remove_staging=AsyncMock(), clear=AsyncMock())
    service._graph = lambda *args, **kwargs: graph
    return service, graph


REQUEST = {"skill": compile_graph.PACKAGED_SKILL, "from": ["viking://resources/src"], "to": TO, "instruction": "", "args": None}
CONNECTION = {"account_id": "acct", "user_id": "u1"}
CTX = RequestContext(user=UserIdentifier(account_id="acct", user_id="u1"), role=Role.USER)


@pytest.mark.asyncio
@pytest.mark.parametrize("runs_scripts", [False, True])
async def test_the_graph_runs_only_where_the_runtime_runs_scripts(runs_scripts):
    service, graph = compile_service(_RuntimeWithoutShell(None))
    handle = await service._start_graph(REQUEST, CONNECTION, TASK, None, runs_scripts)
    if runs_scripts:
        assert handle == compile_graph.graph_handle(TASK) and graph.start.await_count == 1
    else:
        # Every node runs the Skill's scripts: without a shell the compile is one session.
        assert handle is None and graph.start.await_count == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "answer,runs_scripts",
    [({"exec_enabled": True}, True), ({"exec_enabled": False}, False), (None, True), (ExternalTaskError("NOT_FOUND", "no such route", transient=False), True)],
)
async def test_a_runtime_that_does_not_answer_is_assumed_to_run_scripts(answer, runs_scripts):
    service, _ = compile_service(_RuntimeWithoutShell(answer))
    assert await service._runtime_runs_scripts(CONNECTION) is runs_scripts


@pytest.mark.asyncio
@pytest.mark.parametrize("runs_scripts", [False, True])
async def test_a_single_session_is_told_whether_it_can_run_commands(runs_scripts):
    # The Skill picks its procedure by this argument; a compile-graph node always has a shell.
    runtime = _RuntimeWithoutShell({"exec_enabled": runs_scripts})
    service, graph = compile_service(runtime)
    service._config = service._config.model_copy(update={"graph_enabled": False})
    assert await service.submit(TASK, REQUEST, {}, CONNECTION) == "session-1"
    assert runtime.created["payload"]["args"] == {"shell": runs_scripts}
    assert graph.start.await_count == 0


def no_shell_request(args=None, skill=compile_graph.PACKAGED_SKILL):
    return SimpleNamespace(skill=skill, from_=["viking://resources/src"], args=args)


@pytest.mark.asyncio
async def test_a_large_compile_without_scripts_is_refused_until_the_caller_confirms():
    from openviking_cli.exceptions import FailedPreconditionError

    service, _ = compile_service(_RuntimeWithoutShell({"exec_enabled": False}))
    service._count_source_files = AsyncMock(return_value=100)
    with pytest.raises(FailedPreconditionError) as refused:
        await service._check_runtime_scripts(no_shell_request(), CONNECTION, CTX, "manual")
    assert refused.value.details == {
        "reason": "confirm_no_shell",
        "file_count": 100,
        "threshold": 100,
        "skill": compile_graph.PACKAGED_SKILL,
    }
    assert service._count_source_files.await_args.args == (["viking://resources/src"], CTX, 100)
    assert "confirm_no_shell" in str(refused.value) and "allow_compile_exec" in str(refused.value)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args,trigger,files,skill",
    [
        ({"confirm_no_shell": True}, "manual", 100, compile_graph.PACKAGED_SKILL),  # confirmed
        (None, "scheduled", 100, compile_graph.PACKAGED_SKILL),  # nobody to ask
        (None, "manual", 99, compile_graph.PACKAGED_SKILL),  # a small corpus
        (None, "manual", 100, "viking://user/u1/skills/custom"),  # another Skill
    ],
    ids=["confirmed", "scheduled", "small", "other-skill"],
)
async def test_the_refusal_applies_only_to_an_unconfirmed_large_manual_compile(args, trigger, files, skill):
    service, _ = compile_service(_RuntimeWithoutShell({"exec_enabled": False}))
    service._count_source_files = AsyncMock(return_value=files)
    await service._check_runtime_scripts(no_shell_request(args, skill), CONNECTION, CTX, trigger)


@pytest.mark.asyncio
async def test_a_runtime_with_scripts_is_never_asked_to_confirm():
    service, _ = compile_service(_RuntimeWithoutShell({"exec_enabled": True}))
    service._count_source_files = AsyncMock()
    await service._check_runtime_scripts(no_shell_request(), CONNECTION, CTX, "manual")
    service._count_source_files.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "capabilities,enabled,problem",
    [
        ({"exec_enabled": False}, True, "needs a Compile Runtime that can run the Skill's scripts"),
        ({"exec_enabled": True}, False, "needs compile_api.graph_enabled"),
    ],
    ids=["no-shell", "graph-disabled"],
)
async def test_a_resume_needs_the_compile_graph_and_a_runtime_that_runs_scripts(capabilities, enabled, problem):
    from openviking_cli.exceptions import InvalidArgumentError

    service, _ = compile_service(_RuntimeWithoutShell(capabilities))
    service._config = service._config.model_copy(update={"graph_enabled": enabled})
    with pytest.raises(InvalidArgumentError, match=problem):
        await service._check_runtime_scripts(no_shell_request({"resume_from": TASK}), CONNECTION, CTX, "manual")
    # A scheduled resume is checked too: it could not continue anything without the graph.
    with pytest.raises(InvalidArgumentError):
        await service._check_runtime_scripts(no_shell_request({"resume_from": TASK}), CONNECTION, CTX, "scheduled")


@pytest.mark.asyncio
async def test_the_token_budget_of_the_request_reaches_the_plan_command(staged):
    fs, store = staged, MemoryStore()
    runtime = FakeRuntime(fs, lambda payload: act(fs, payload))
    graph = make_graph(fs, store, args={"token_budget": 90_000})
    await graph.start()
    await drive(graph, runtime)
    plan = runtime.requests[0]["payload"]
    assert plan["args"]["compile_node"]["kind"] == "plan"
    # A node always has a shell, and the kernel's own arguments do not reach it.
    assert plan["args"]["shell"] is True
    assert not {"token_budget", "resume_from", "confirm_no_shell"} & set(plan["args"])
    # Both Stage 0 calls of the plan node cut nodes with the requested budget.
    assert plan["instruction"].count("--token-budget 90000") == 2


@pytest.mark.asyncio
async def test_a_page_the_batch_left_out_is_still_written(staged):
    fs, store = staged, MemoryStore()
    fs.leave_out = "Money back.md"
    runtime = FakeRuntime(fs, lambda payload: act(fs, payload))
    graph = make_graph(fs, store)
    await graph.start()
    snapshot = await drive(graph, runtime)
    assert snapshot["status"] == "completed", snapshot
    assert fs.files[f"{TO}/concept/Money back.md"]
    # The page was asked for again on its own, where a failure would not be hidden.
    alone = [batch for batch in fs.batches if len(batch["operations"]) == 1 and batch["operations"][0]["uri"].endswith("Money back.md")]
    assert len(alone) == 1


@pytest.mark.asyncio
async def test_the_global_node_may_fold_one_page_into_another(staged):
    fs, store = staged, MemoryStore()

    async def merging(payload):
        await act(fs, payload)
        node = node_of(fs, payload)
        if node["kind"] == "global":
            out = node["output_dir"]
            fs.files[f"{out}/pages/concept/Money back.md"] = (
                "---\ntype: concept\ntitle: Money back\ndescription: Refunds, returns and the cart.\n---\n# Money back\n\n"
                "[[S2-C1]]A refund can be requested within 30 days ([Refunds](<viking://resources/src/billing/refunds.md#L3>)) "
                "while a return is accepted within 14 days ([Returns](<viking://resources/src/billing/returns.md#L3>)).[[/S2-C1]] "
                "The cart keeps up to 99 products ([Cart](<viking://resources/src/shop/cart.md#L3>)).\n"
            ).encode("utf-8")
            fs.files[f"{out}/redirects.json"] = json.dumps({"concept/Cart.md": "concept/Money back.md"}).encode("utf-8")

    runtime = FakeRuntime(fs, merging)
    graph = make_graph(fs, store)
    await graph.start()
    snapshot = await drive(graph, runtime)
    assert snapshot["status"] == "completed", snapshot
    assert f"{TO}/concept/Cart.md" in fs.removed  # merged away: its page is deleted
    assert "Cart" in fs.files[f"{TO}/concept/Money back.md"].decode("utf-8")
    assert "concept/Cart.md" not in fs.files[f"{TO}/index.md"].decode("utf-8")


RESUMABLE = {"changes": {"base": "snap-0", "head": "snap-1", "execution": {"mode": "incremental"}}}


async def fail_late(fs, store):
    """Run a compile whose global node keeps failing; its earlier nodes all finish."""
    class LateCrash(FakeRuntime):
        async def get_session(self, session_id):
            kind = self.sessions[session_id]["payload"]["args"]["compile_node"]["kind"]
            return {"status": "failed", "error_message": "sandbox crashed"} if kind == "global" else {"status": "completed"}

    graph = make_graph(fs, store, **RESUMABLE)
    await graph.start()
    with pytest.raises(compile_graph.GraphFailed, match="global"):
        await drive(graph, LateCrash(fs, lambda payload: act(fs, payload)))
    record = next(node for node in store.nodes if node["kind"] == "graph")
    assert record["payload"]["terminal"] == "failed"
    return graph


@pytest.mark.asyncio
async def test_resuming_from_a_failed_compile_reuses_every_finished_node(staged):
    fs, store = staged, MemoryStore()  # both compiles keep their nodes in the same store
    await fail_late(fs, store)

    # The compile that resumes from it is a new task; nothing of the finished nodes is run again.
    new_task = "cmp_" + "7" * 32

    class OnlyGlobal(FakeRuntime):
        async def create_session(self, request, key):
            assert request["payload"]["args"]["compile_node"]["kind"] == "global", request["payload"]["args"]["compile_node"]
            return await super().create_session(request, key)

    runtime = OnlyGlobal(fs, lambda payload: act(fs, payload))
    graph = make_graph(fs, store, task_id=new_task, args={"resume_from": TASK}, **RESUMABLE)
    await graph.adopt(TASK)
    await graph.start()
    snapshot = await drive(graph, runtime)
    assert snapshot["status"] == "completed", snapshot
    assert [request["payload"]["args"]["compile_node"]["kind"] for request in runtime.requests] == ["global"]
    reused = {node["kind"]: node["payload"].get("reused_from") for node in store.nodes if node["payload"] and node["payload"].get("reused_from")}
    assert set(reused) == {"plan", "leaf", "group", "module"}
    assert all(value.startswith(TASK + "/") for value in reused.values())
    assert snapshot["result"]["reused"] == {"plan": 1, "leaf": 2, "group": 1, "module": 1}
    assert fs.files[f"{TO}/concept/Money back.md"]


@pytest.mark.asyncio
async def test_only_the_part_whose_sources_changed_runs_again(staged):
    fs, store = staged, MemoryStore()
    await fail_late(fs, store)
    fs.files["viking://resources/src/shop/cart.md"] = SOURCES["shop/cart.md"].replace("99 different", "50 different").encode("utf-8")

    runtime = FakeRuntime(fs, lambda payload: act(fs, payload))
    newer = {**RESUMABLE, "changes": {**RESUMABLE["changes"], "head": "snap-2"}}
    graph = make_graph(fs, store, task_id="cmp_" + "8" * 32, args={"resume_from": TASK}, **newer)
    await graph.adopt(TASK)
    await graph.start()
    snapshot = await drive(graph, runtime)
    assert snapshot["status"] == "completed", snapshot
    kinds = [request["payload"]["args"]["compile_node"]["kind"] for request in runtime.requests]
    assert kinds[0] == "plan"  # the sources changed, so the plan is made again
    leaves = {node["node_id"]: node["payload"] for node in store.nodes if node["kind"] == "leaf"}
    reused = [node_id for node_id, payload in leaves.items() if payload.get("reused_from")]
    assert len(reused) == 1 and len(leaves) == 2 and "leaf" in kinds
    assert "50 different" in fs.files[f"{TO}/concept/Cart.md"].decode("utf-8")


@pytest.mark.asyncio
async def test_kept_work_is_removed_once_it_is_too_old(staged):
    fs, store = staged, MemoryStore()
    await fail_late(fs, store)
    aged = await compile_graph.NodeStore(store, "acct", TASK).load()
    next(node for node in aged if node["kind"] == "graph")["payload"]["terminal_at"] = time.time() - 8 * 24 * 3600
    await compile_graph.NodeStore(store, "acct", TASK).save(aged)

    expired = make_graph(fs, store, task_id="cmp_" + "6" * 32, **RESUMABLE)
    with pytest.raises(compile_graph.GraphUnavailable, match="no longer available"):
        await expired.adopt(TASK)

    # Starting any compile of the user sweeps what outlived the retention period.
    fresh = make_graph(fs, store, task_id="cmp_" + "5" * 32, **RESUMABLE)
    await fresh.start()
    assert not any(name.startswith(ROOT + "/") for name in fs.files)
    assert await compile_graph.NodeStore(store, "acct", TASK).load() == []

BROKEN_LINK = "[Missing](<concept/Nope.md>)"


@pytest.mark.asyncio
async def test_rejected_pages_go_to_a_repair_node_before_the_compile_fails(staged):
    fs, store = staged, MemoryStore()
    broken = {"done": False}

    async def write_then_fix(payload):
        await act(fs, payload)
        node = node_of(fs, payload)
        if node["kind"] == "leaf" and not broken["done"]:
            page = f"{node['output_dir']}/extractions/{node['shard']}/pages/concept/cart.md"
            if page in fs.files:
                broken["done"] = True
                fs.files[page] = fs.files[page].replace(b"products.", b"products. See " + BROKEN_LINK.encode() + b".")

    async def repair(payload):
        node = node_of(fs, payload)
        assert node["kind"] == "repair"
        problems = fs.files[f"{node['input_dir']}/problems.md"].decode("utf-8")
        assert "LINK_BROKEN" in problems and "concept/Nope.md" in problems
        fixed = 0
        for uri, content in list(fs.files.items()):
            if uri.startswith(node["input_dir"] + "/") and uri.endswith(".md") and BROKEN_LINK.encode() in content:
                rel = uri[len(node["input_dir"]):].strip("/")
                fs.files[f"{node['output_dir']}/{rel}"] = content.replace(b" See " + BROKEN_LINK.encode() + b".", b".")
                fixed += 1
        assert fixed == 1  # only the page the problem names is handed over among the pages

    runtime = FakeRuntime(fs, lambda payload: repair(payload) if node_of(fs, payload)["kind"] == "repair" else write_then_fix(payload))
    graph = make_graph(fs, store)
    await graph.start()
    snapshot = await drive(graph, runtime)
    assert broken["done"], "the fixture did not produce a rejected page"
    assert snapshot["status"] == "completed", snapshot
    kinds = [request["payload"]["args"]["compile_node"]["kind"] for request in runtime.requests]
    assert kinds.count("repair") == 1 and kinds.index("repair") > kinds.index("global")
    assert b"Nope.md" not in fs.files[f"{TO}/concept/Cart.md"]


@pytest.mark.asyncio
async def test_a_compile_fails_only_after_its_repair_rounds_are_used(staged):
    fs, store = staged, MemoryStore()

    async def stubborn(payload):
        node = node_of(fs, payload)
        if node["kind"] == "repair":
            return  # hands nothing back: the pages stay as they were
        await act(fs, payload)
        if node["kind"] == "leaf":
            page = f"{node['output_dir']}/extractions/{node['shard']}/pages/concept/cart.md"
            if page in fs.files:
                fs.files[page] = fs.files[page].replace(b"products.", b"products. See " + BROKEN_LINK.encode() + b".")

    runtime = FakeRuntime(fs, stubborn)
    graph = make_graph(fs, store)
    await graph.start()
    with pytest.raises(compile_graph.GraphFailed, match="2 repair rounds"):
        await drive(graph, runtime)
    repairs = [node for node in store.nodes if node["kind"] == "repair"]
    assert [node["status"] for node in repairs] == ["done", "done"]
    assert not fs.batches  # nothing was written to the Wiki


@pytest.mark.asyncio
async def test_reuse_survives_a_new_graph_object_for_every_poll(staged):
    """The kernel builds a new graph object on each poll, as it does for every external task."""
    fs, store = staged, MemoryStore()
    await fail_late(fs, store)
    new_task = "cmp_" + "4" * 32

    class OnlyGlobal(FakeRuntime):
        async def create_session(self, request, key):
            assert request["payload"]["args"]["compile_node"]["kind"] == "global"
            return await super().create_session(request, key)

    runtime = OnlyGlobal(fs, lambda payload: act(fs, payload))
    # As the compile service does: the graph that starts the compile is told what to resume from.
    first = make_graph(fs, store, task_id=new_task, args={"resume_from": TASK}, **RESUMABLE)
    await first.adopt(TASK)
    await first.start()
    snapshot = None
    for _ in range(20):
        graph = make_graph(fs, store, task_id=new_task, args={"resume_from": TASK}, **RESUMABLE)
        snapshot = await graph.advance(get_session=runtime.get_session, create_session=runtime.create_session)
        if snapshot["status"] != "running":
            break
    assert snapshot["status"] == "completed", snapshot
    assert [request["payload"]["args"]["compile_node"]["kind"] for request in runtime.requests] == ["global"]
