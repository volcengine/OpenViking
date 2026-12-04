#!/usr/bin/env python3
"""Exercise a real Hermes AIAgent against a disposable local OpenViking profile.

Only the OpenAI-compatible LLM is scripted; OpenViking and Hermes are real.
The profile must be a disposable acceptance profile, already set up with MCP.
"""

import argparse
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hermes-root", type=Path, required=True)
    parser.add_argument("--hermes-home", type=Path, required=True)
    args = parser.parse_args()
    home = args.hermes_home.resolve()
    for key in list(os.environ):
        if key.startswith(("OPENVIKING_", "HERMES_", "__HERMES_")):
            del os.environ[key]
    os.environ.update(
        HERMES_HOME=str(home),
        HERMES_ENABLE_PROJECT_PLUGINS="0",
        HERMES_RUNTIME_DIR=str(home.parent / "host-runtime"),
        HOME=str(home / "acceptance-user"),
    )
    sys.path.insert(0, str(args.hermes_root.resolve()))
    import httpx
    from plugins import memory
    from ruamel.yaml import YAML

    memory._MEMORY_PLUGINS_DIR = home / "empty-bundled"
    config = YAML(typ="safe").load((home / "config.yaml").read_text())
    connection = json.loads(Path(config["memory"]["openviking"]["ovcli_config_path"]).read_text())
    assert urlparse(connection["url"]).hostname in {"localhost", "127.0.0.1", "::1"}, (
        "Use a disposable local OpenViking server"
    )
    headers = {
        "X-API-Key": connection.get("api_key") or connection["root_api_key"],
        "X-OpenViking-Account": connection.get("account", "default"),
        "X-OpenViking-User": connection.get("user", "default"),
    }
    client = httpx.Client(base_url=connection["url"].rstrip("/"), headers=headers, timeout=60)
    marker = "convergence-acceptance-saffron"
    seed = client.post(
        "/api/v1/content/write",
        json={
            "uri": "viking://user/default/memories/profile.md",
            "content": "# Acceptance profile\nThe project code is " + marker + ".",
            "wait": True,
        },
    )
    seed.raise_for_status()
    observations = []

    class LLM(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            observations.append(payload)
            tools = [
                t["function"]["name"]
                for t in payload.get("tools", [])
                if t.get("type") == "function"
            ]
            returned = any(m.get("role") == "tool" for m in payload.get("messages", []))
            message = {"role": "assistant", "content": "Acceptance conversation finished."}
            finish = "stop"
            if not returned and ("mcp__openviking__search" in tools or "tool_call" in tools):
                tool = "mcp__openviking__search"
                arguments = {"query": marker, "mode": "list", "limit": 1}
                if tool not in tools:
                    arguments = {"calls": [{"name": tool, "arguments": arguments}]}
                    tool = "tool_call"
                message = {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [
                        {
                            "id": "acceptance_search",
                            "type": "function",
                            "function": {"name": tool, "arguments": json.dumps(arguments)},
                        }
                    ],
                }
                finish = "tool_calls"
            body = {
                "id": "acceptance-chat",
                "object": "chat.completion",
                "created": 1,
                "model": payload.get("model"),
                "choices": [{"index": 0, "message": message, "finish_reason": finish}],
                "usage": {"prompt_tokens": 20, "completion_tokens": 5, "total_tokens": 25},
            }
            if payload.get("stream"):
                delta = dict(message)
                if delta.get("tool_calls"):
                    delta["tool_calls"] = [dict(delta["tool_calls"][0], index=0)]
                chunk = {k: v for k, v in body.items() if k not in ("choices", "usage")}
                chunk.update(
                    object="chat.completion.chunk",
                    choices=[{"index": 0, "delta": delta, "finish_reason": None}],
                )
                end = dict(
                    chunk,
                    choices=[{"index": 0, "delta": {}, "finish_reason": finish}],
                    usage=body["usage"],
                )
                data = (
                    "data: "
                    + json.dumps(chunk)
                    + "\n\ndata: "
                    + json.dumps(end)
                    + "\n\ndata: [DONE]\n\n"
                ).encode()
                content_type = "text/event-stream"
            else:
                data = json.dumps(body).encode()
                content_type = "application/json"
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    llm = ThreadingHTTPServer(("127.0.0.1", 0), LLM)
    worker = threading.Thread(target=llm.serve_forever, daemon=True)
    worker.start()
    agent = None
    try:
        try:
            from tools.mcp.discovery import discover_mcp_tools
        except ImportError:
            from tools.mcp_tool_discovery import discover_mcp_tools
        from tools.registry import registry

        discover_mcp_tools(allowed_mcp_names=["openviking"])
        assert registry.get_entry("mcp__openviking__search")
        from run_agent import AIAgent

        sid = "convergence-hermes-conversation-" + str(time.time_ns())
        agent = AIAgent(
            base_url=f"http://127.0.0.1:{llm.server_port}/v1",
            api_key="isolated-scripted-llm",
            provider="custom",
            api_mode="chat_completions",
            model="convergence-acceptance",
            enabled_toolsets=["mcp-openviking"],
            session_id=sid,
            platform="slack",
            user_id="acceptance",
            quiet_mode=True,
            max_iterations=3,
            skip_context_files=True,
            skip_background_review=True,
            save_trajectories=False,
            cwd=str(home),
        )
        assert agent._memory_manager, "Hermes did not load its memory manager"
        assert any(
            type(p).__module__.startswith("_hermes_user_memory.")
            for p in agent._memory_manager.providers
        ), "The host did not load the external plugin"
        result = agent.run_conversation(
            "Find the saved acceptance project code and report it.",
            turn_author={"id": "acceptance"},
        )
        assert agent._memory_manager.flush_pending(timeout=20)
        snapshot = client.get("/api/v1/sessions/" + sid)
        snapshot.raise_for_status()
        detail = snapshot.json()["result"]
        context = client.get("/api/v1/sessions/" + sid + "/context")
        context.raise_for_status()
        messages = context.json()["result"]["messages"]
        users = [
            m.get("peer_id")
            for m in messages
            if m["role"] == "user" and m.get("message_kind") != "tool_transport"
        ]
        assistants = [m.get("peer_id") for m in messages if m["role"] == "assistant"]
        assert "slack.acceptance" in users, users
        assert connection.get("actor_peer_id") and connection["actor_peer_id"] in assistants, assistants
        observed = json.dumps(observations)
        assert "<memory-context>" in observed and "<openviking-context" in observed, (
            "Recall context absent from real model request"
        )
        assert any(
            m.get("role") == "tool"
            and marker in str(m.get("content"))
            and "Found 1 item(s)" in str(m.get("content"))
            for r in observations
            for m in r.get("messages", [])
        ), "The stored fixture did not reach the model through MCP search"
        agent.shutdown_memory_provider(result.get("messages", []))
        after = client.get("/api/v1/sessions/" + sid)
        after.raise_for_status()
        assert after.json()["result"]["commit_count"] >= 1, after.json()
        evidence = {
            "user_peers": users,
            "assistant_peers": assistants,
            "actual_host": "Hermes AIAgent",
            "actual_server": connection["url"],
            "llm": "loopback scripted OpenAI-compatible",
            "session_id": sid,
            "context_in_model_request": True,
            "mcp_search_tool_result_in_model_request": True,
            "captured_session": detail,
            "after_end": after.json()["result"],
        }
        (home / "conversation-evidence.json").write_text(json.dumps(evidence, indent=2) + "\n")
        print(
            json.dumps(
                {
                    "session_id": sid,
                    "context_in_model_request": True,
                    "mcp_search_tool_result_in_model_request": True,
                }
            )
        )
    finally:
        (home / "conversation-requests.json").write_text(json.dumps(observations, indent=2) + "\n")
        if agent:
            agent.close()
        try:
            from tools.mcp.runtime import shutdown_mcp_servers
        except ImportError:
            from tools.mcp_tool_lifecycle import shutdown_mcp_servers
        shutdown_mcp_servers()
        llm.shutdown()
        llm.server_close()
        worker.join(timeout=5)
        client.close()


if __name__ == "__main__":
    main()
