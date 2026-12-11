"""The default compile store is a directory of files, not a database; the graph must run on it."""

import pytest

from openviking.service.compile_graph import NodeStore
from openviking.service.compile_targets import CompileStateStore

TASK = "cmp_" + "e" * 32


def node(node_id, kind, status, **extra):
    return {
        "node_id": node_id, "kind": kind, "status": status, "group_key": None, "depends_on": [],
        "manifest_uri": "m", "output_uri": "o", "session_id": None, "attempt": 0, "payload": None,
        "created_at": 1.0, "updated_at": 1.0, **extra,
    }


@pytest.mark.asyncio
async def test_graph_nodes_are_kept_in_a_file_on_the_default_store(client, service):
    agfs = service._agfs_client
    nodes = NodeStore(CompileStateStore(agfs), "acct", TASK)
    rows = [
        node("n0001", "graph", "done", manifest_uri="", output_uri=""),
        node("n0002", "leaf", "running", depends_on=["n0001"], session_id="s1", attempt=1),
    ]
    await nodes.save(rows)
    assert await nodes.load() == rows

    # After a restart the kernel builds new store objects and must find the same nodes.
    restarted = NodeStore(CompileStateStore(agfs), "acct", TASK)
    loaded = await restarted.load()
    assert [item["node_id"] for item in loaded if item["status"] == "done"] == ["n0001"]
    loaded[1].update(status="done", session_id=None)
    await restarted.save(loaded)
    assert [item["status"] for item in await NodeStore(CompileStateStore(agfs), "acct", TASK).load()] == ["done", "done"]

    await restarted.clear()
    assert await nodes.load() == []
