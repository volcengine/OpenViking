#!/usr/bin/env python3
"""Run real Quick Local installation, local embeddings and profile lifecycle.

Uses a loopback scripted LLM. Hermes loads the installed plugin and discovers
the actual OpenViking MCP server; no remote LLM credentials are required.
"""

import argparse
import importlib
import json
import os
import shutil
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


def wait_for_provider(provider, timeout=180):
    """Exercise retained-provider autostart, never the controller's start path."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if provider._ensure_client() is not None:
            return
        time.sleep(.1)
    raise AssertionError("The retained external provider did not recover its managed server")


def check_mcp_tools(home, host):
    """Discover and call tools through the real Hermes MCP registry in a fresh process."""
    env = {key: value for key, value in os.environ.items() if not key.startswith("OPENVIKING_")}
    env["HERMES_HOME"] = str(home)
    probe = """
import json
try:
    from tools.mcp.discovery import discover_mcp_tools
    from tools.mcp.runtime import shutdown_mcp_servers, reconnect_mcp_server
except ImportError:
    from tools.mcp_tool_discovery import discover_mcp_tools
    from tools.mcp_tool_lifecycle import shutdown_mcp_servers
    from tools.mcp_tool_loop import reconnect_mcp_server
from tools.registry import registry
try:
    discover_mcp_tools(allowed_mcp_names=["openviking"])
    tool = "mcp__openviking__search"
    assert registry.get_entry(tool), "The real Hermes host did not discover OpenViking search"
    result = registry.dispatch(tool, {"query": "acceptance context", "mode": "list", "limit": 1})
    parsed = json.loads(result) if isinstance(result, str) and result.lstrip().startswith("{") else result
    assert not (isinstance(parsed, dict) and parsed.get("error")), parsed
    toolset = registry.get_toolset_for_tool(tool)
    assert reconnect_mcp_server("openviking"), "Hermes did not accept a live MCP reconnect"
    print(json.dumps({"tool": tool, "toolset": toolset, "called": True, "reconnect_requested": True}))
finally:
    shutdown_mcp_servers()
"""
    result = subprocess.run([sys.executable, "-c", probe], cwd=host, env=env,
                            text=True, capture_output=True, timeout=90)
    (home / "mcp-acceptance.log").write_text(result.stdout + result.stderr, encoding="utf-8")
    result.check_returncode()
    return json.loads(result.stdout.strip().splitlines()[-1])


def check_llm_transports(home, ql, runtime_python):
    """Resolve persisted Hermes routes and observe real installed OV requests."""
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override

    requests = []
    request_headers = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            requests.append(self.path)
            request_headers.append(dict(self.headers))
            print("Observed LLM request: " + self.path, flush=True)
            if self.path in {"/v1/chat/completions", "/v1beta/openai/chat/completions"}:
                body = {"id": "chat-test", "object": "chat.completion", "model": "gpt-test",
                        "choices": [{"index": 0, "message": {"role": "assistant", "content": "transport-ok"},
                                     "finish_reason": "stop"}],
                        "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}}
            elif self.path in {"/anthropic/v1/messages", "/coding/v1/messages"}:
                body = {"id": "msg-test", "type": "message", "role": "assistant", "model": "claude-test",
                        "content": [{"type": "text", "text": "transport-ok"}], "stop_reason": "end_turn",
                        "stop_sequence": None, "usage": {"input_tokens": 1, "output_tokens": 1}}
            else:
                self.send_error(404)
                return
            data = json.dumps(body).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    worker = threading.Thread(target=server.serve_forever, daemon=True)
    worker.start()
    token = set_hermes_home_override(home)
    try:
        home.mkdir(parents=True, exist_ok=True)
        for mode, suffix, model, expected in (
            ("chat_completions", "/v1", "gpt-test", "/v1/chat/completions"),
            ("anthropic_messages", "/anthropic", "claude-test", "/anthropic/v1/messages"),
            ("anthropic_messages", "/anthropic/v1", "claude-test", "/anthropic/v1/messages"),
            ("anthropic_messages", "/anthropic/v1/", "claude-test", "/anthropic/v1/messages"),
            ("chat_completions", "/v1beta", "gemini-test", "/v1beta/openai/chat/completions"),
            ("anthropic_messages", "/coding", "claude-test", "/coding/v1/messages"),
        ):
            base = f"http://127.0.0.1:{server.server_port}{suffix}"
            if suffix == "/v1beta":
                base = "https://generativelanguage.googleapis.com/v1beta"
            elif suffix == "/coding":
                base = "https://api.kimi.com/coding"
            config = {"model": {"provider": "custom:transport", "default": model}, "custom_providers": [
                {"name": "transport", "base_url": base,
                 "api_key": "static-test-key", "api_mode": mode}
            ]}
            (home / "config.yaml").write_text(json.dumps(config), encoding="utf-8")
            vlm = ql.resolve_hermes_vlm_config()
            if suffix in {"/v1beta", "/coding"}:
                from urllib.parse import urlparse

                # Resolve with the real provider host, then use the loopback
                # fixture only for observing the installed backend's request.
                vlm["api_base"] = f"http://127.0.0.1:{server.server_port}" + urlparse(vlm["api_base"]).path
            script = (
                "import json,sys; from openviking.models.vlm import VLMFactory; "
                "v=VLMFactory.create(json.load(sys.stdin)); "
                "assert v.get_completion(prompt='Reply transport-ok')=='transport-ok'"
            )
            count = len(requests)
            subprocess.run([str(runtime_python), "-c", script], input=json.dumps(vlm),
                           text=True, check=True, timeout=120)
            assert requests[count:] == [expected], requests[count:]
            if suffix == "/coding":
                assert request_headers[-1]["User-Agent"].startswith("HermesAgent/")
                assert request_headers[-1]["x-api-key"] == "static-test-key"
        return requests
    finally:
        reset_hermes_home_override(token)
        server.shutdown()
        server.server_close()
        worker.join(timeout=5)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hermes-root", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--legacy-uv", action="store_true")
    args = parser.parse_args()
    root = args.output_dir.resolve()
    root.mkdir(parents=True, exist_ok=True)
    host = args.hermes_root.resolve()
    sys.path.insert(0, str(host))
    for key in list(os.environ):
        if key.startswith(("OPENVIKING_", "HERMES_", "__HERMES_")):
            del os.environ[key]
    os.environ.update(
        HOME=str(root / "user"),
        HERMES_HOME=str(root / "a"),
        HERMES_RUNTIME_DIR=str(root / "host-runtime"),
        HERMES_ENABLE_PROJECT_PLUGINS="0",
    )
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override
    from plugins import memory

    memory._MEMORY_PLUGINS_DIR = root / "empty-bundled"
    source = Path(__file__).resolve().parents[1] / "examples/hermes-plugin"
    servers, providers = [], []
    evidence = {"legacy_uv": args.legacy_uv, "profiles": []}
    llm_requests = []
    preflight_errors = []

    class LLMHandler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            anthropic = self.path == "/anthropic/v1/messages"
            key = (self.headers.get("x-api-key") if anthropic
                   else self.headers.get("Authorization", "").removeprefix("Bearer "))
            if (self.path not in {"/v1/chat/completions", "/anthropic/v1/messages"}
                    or key not in {"isolated-static-test-key", "updated-isolated-static-key"}):
                self.send_error(401)
                return
            llm_requests.append(self.path)
            if preflight_errors:
                self.send_error(preflight_errors.pop(0), "private provider response")
                return
            body = json.dumps(
                {"id": "msg-test", "type": "message", "role": "assistant", "model": "claude-test",
                 "content": [{"type": "text", "text": "OK"}], "stop_reason": "end_turn",
                 "usage": {"input_tokens": 1, "output_tokens": 1}} if anthropic else
                {"id": "setup-test", "object": "chat.completion", "model": "test-model",
                 "choices": [{"index": 0, "message": {"role": "assistant", "content": "OK"},
                              "finish_reason": "stop"}],
                 "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}}
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    llm_server = ThreadingHTTPServer(("127.0.0.1", 0), LLMHandler)
    llm_worker = threading.Thread(target=llm_server.serve_forever, daemon=True)
    llm_worker.start()
    try:
        for name in ("a", "b"):
            home = root / name
            shutil.copytree(
                source,
                home / "plugins/openviking",
                dirs_exist_ok=True,
                ignore=shutil.ignore_patterns("tests", "__pycache__"),
            )
            config = {
                "model": {"provider": "custom:test", "default": "test-model"},
                "custom_providers": [
                    {
                        "name": "test",
                        "base_url": f"http://127.0.0.1:{llm_server.server_port}/v1",
                        "api_key": "isolated-static-test-key",
                        "api_mode": "chat_completions",
                    }
                ],
                "memory": {"provider": "openviking", "openviking": {
                    "deployment": "quick_local", "use_ovcli_config": True,
                }},
                "plugins": {"enabled": ["openviking"]},
            }
            (home / "config.yaml").write_text(json.dumps(config), encoding="utf-8")
            if os.name != "nt":
                (home / "config.yaml").chmod(0o600)
            token = set_hermes_home_override(home)
            try:
                assert memory.find_provider_dir("openviking") == home / "plugins/openviking"
                provider = memory.load_memory_provider("openviking", register_skills=False)
                assert type(provider).__module__.startswith("_hermes_user_memory.")
                ql = importlib.import_module(type(provider).__module__ + ".quick_local")
                lifecycle = importlib.import_module(type(provider).__module__ + ".local_server")
                if args.legacy_uv:
                    assert not ql._pm_available(), "Use a pre-PM Hermes host for the legacy test"
                server = lifecycle.LocalServer(home)
                servers.append(server)
                providers.append(provider)
                module = importlib.import_module(type(provider).__module__)
                setup = ql.QuickLocalSetup(health_check=module._validate_openviking_reachability)
                setup_flow = importlib.import_module(type(provider).__module__ + "._setup")
                assert setup_flow._ensure_node(), "Hermes did not prepare the flow runtime"
                assert setup_flow._run_quick_local_setup(
                    config=config, provider_config=config["memory"]["openviking"], env_path=home / ".env"
                ), "Quick Local setup did not complete"
                assert setup_flow._save_mcp_config(config, config["memory"]["openviking"], home / ".env")
                (home / "config.yaml").write_text(json.dumps(config), encoding="utf-8")
                assert len(llm_requests) >= len(evidence["profiles"]) + 1
                before = {path: path.read_bytes() for path in (
                    server.paths.server_config, server.paths.ovcli_config
                )}
                config["custom_providers"][0]["api_key"] = "invalid-static-test-key"
                (home / "config.yaml").write_text(json.dumps(config), encoding="utf-8")
                try:
                    setup.provision(hermes_home=home)
                except ql.QuickLocalSetupError as error:
                    assert "LLM settings failed the access check" in str(error), str(error)
                else:
                    raise AssertionError("Invalid copied LLM key passed setup")
                finally:
                    config["custom_providers"][0]["api_key"] = "isolated-static-test-key"
                    (home / "config.yaml").write_text(json.dumps(config), encoding="utf-8")
                assert all(path.read_bytes() == data for path, data in before.items())
                assert not server.paths.restart_required_marker.exists()
                if name == "a":
                    evidence["llm_request_paths"] = check_llm_transports(
                        root / "transport-config", ql, server.paths.runtime_python
                    )
                    evidence["llm_preflight"] = []
                    for route in ("openai", "anthropic"):
                        check_config = json.loads(server.paths.server_config.read_text())
                        if route == "anthropic":
                            check_config["vlm"].update(provider="litellm", model="anthropic/claude-test",
                                                       api_base=f"http://127.0.0.1:{llm_server.server_port}/anthropic")
                        check_path = root / "preflight-check.json"
                        check_path.write_text(json.dumps(check_config), encoding="utf-8")
                        for errors in ([401], [403], [404], [429], [500], [503], [429, 429]):
                            preflight_errors[:] = errors
                            count = len(llm_requests)
                            log_path = home / "logs/openviking-server.log"
                            log_size = log_path.stat().st_size
                            failed = False
                            try:
                                ql._validate_vlm(server.paths, check_path)
                            except ql.QuickLocalSetupError as error:
                                failed = True
                                assert f"HTTP {errors[-1]}" in str(error), str(error)
                                assert "private provider response" not in str(error)
                            assert failed == (errors[0] in {401, 403, 404} or len(errors) == 2)
                            expected = 1 if errors[0] in {401, 403, 404} else 2
                            assert len(llm_requests) - count == expected
                            assert "private provider response" not in log_path.read_bytes()[log_size:].decode()
                            evidence["llm_preflight"].append({"route": route, "errors": errors,
                                                              "requests": expected, "failed": failed})
                    assert not preflight_errors
                provider.initialize("local-smoke-" + name, hermes_home=str(home), platform="cli")
                assert provider._client is not None
                provider.sync_turn(
                    "A captured local test message",
                    "Acknowledged",
                    session_id="local-smoke-" + name,
                )
                session = provider._client.get("/api/v1/sessions/local-smoke-" + name)["result"]
                assert session["pending_tokens"] > 0
                assert provider.get_tool_schemas() == []
                evidence.setdefault("mcp", []).append(check_mcp_tools(home, host))
                # Keep this provider/session alive through a crash and an
                # explicit stop. Later use must recover without a new agent.
                import psutil

                for action in ("crash", "stop"):
                    old_pid = server.status()["pid"]
                    assert isinstance(old_pid, int), "Managed server must have a verified PID"
                    if action == "crash":
                        process = psutil.Process(old_pid)
                        owned = [*process.children(recursive=True), process]
                        for child in owned:
                            try:
                                child.kill()
                            except psutil.NoSuchProcess:
                                pass
                        psutil.wait_procs(owned, timeout=5)
                    else:
                        server.stop()
                    assert provider._ensure_client() is None
                    wait_for_provider(provider)
                    assert server.status()["pid"] != old_pid
                    assert provider._client.get("/api/v1/sessions/local-smoke-" + name)["result"]["pending_tokens"] > 0
                old_pid = server.status()["pid"]
                updated = server._config()
                updated["vlm"]["api_key"] = "updated-isolated-static-key"
                server.configure(updated)
                server.wait_ready(server.start(), setup._health_check, timeout=120)
                assert server.status()["pid"] != old_pid
                assert (
                    provider._client.get("/api/v1/sessions/local-smoke-" + name)["result"][
                        "pending_tokens"
                    ]
                    > 0
                )
                probe = (
                    "from concurrent.futures import ThreadPoolExecutor; "
                    "from openviking.models.embedder.local_embedders import LocalDenseEmbedder; "
                    "import math; e=LocalDenseEmbedder(model_name='bge-small-zh-v1.5-f16',cache_dir="
                    + repr(str(server.paths.model_cache))
                    + "); "
                    "pool=ThreadPoolExecutor(max_workers=4); "
                    "vectors=list(pool.map(lambda i: e.embed(f'local embedding validation {i}').dense_vector, range(8))); "
                    "pool.shutdown(); "
                    "assert all(len(v)==512 and all(math.isfinite(x) for x in v) and any(v) for v in vectors); "
                    "e.close()"
                )
                subprocess.run(
                    [str(server.paths.runtime_python), "-c", probe], check=True, timeout=120
                )
                versions = json.loads(subprocess.check_output(
                    [str(server.paths.runtime_python), "-c",
                     "import json; from importlib.metadata import version; "
                     "print(json.dumps({k:version(k) for k in ('openviking','volcengine-ark-runtime','litellm','llama-cpp-python')}))"],
                    text=True, timeout=30,
                ))
                from packaging.requirements import Requirement

                assert versions["openviking"] in Requirement(ql.OPENVIKING_REQUIREMENT).specifier
                evidence["profiles"].append({**server.status(), "versions": versions})
            finally:
                reset_hermes_home_override(token)
        assert servers[0].status()["endpoint"] != servers[1].status()["endpoint"]
        # A's saved port is taken by B while A is stopped. A must move and keep
        # its captured session, without stopping or reconfiguring B.
        a, b = servers
        previous = a.status()["endpoint"]
        a.stop()
        config = b._config()
        config["server"]["port"] = b.ql._endpoint_port(previous)
        b.configure(config)
        b.wait_ready(
            b.start(), lambda url: (b.ql.server_belongs_to_profile(b.paths, url), ""), timeout=120
        )
        foreign_pid = b.status()["pid"]
        token = set_hermes_home_override(a.paths.root.parent)
        try:
            assert providers[0]._ensure_client() is None
            wait_for_provider(providers[0])
            assert providers[0]._endpoint != previous and b.status()["pid"] == foreign_pid
            assert providers[0]._client.get("/api/v1/sessions/local-smoke-a")["result"]["pending_tokens"] > 0
            home = a.paths.root.parent
            repaired = json.loads((home / "config.yaml").read_text())
            assert repaired["mcp_servers"]["openviking"]["url"] == previous + "/mcp"
            # A managed port move asks the user to rerun setup; runtime does not rewrite MCP config.
            setup_flow = importlib.import_module(type(providers[0]).__module__ + "._setup")
            assert setup_flow._run_quick_local_setup(
                config=repaired, provider_config=repaired["memory"]["openviking"], env_path=home / ".env"
            )
            assert setup_flow._save_mcp_config(repaired, repaired["memory"]["openviking"], home / ".env")
            (home / "config.yaml").write_text(json.dumps(repaired), encoding="utf-8")
            evidence["mcp_after_port_setup"] = check_mcp_tools(home, host)
            assert b.status()["pid"] == foreign_pid
        finally:
            reset_hermes_home_override(token)
        evidence.update(
            external_loader=True,
            real_embeddings=True,
            concurrent_embeddings=True,
            captured_turns=True,
            restart_preserved_data=True,
            foreign_port_recovery=True,
            retained_provider_recovery=True,
            llm_access_validated=True,
            llm_failure_preserved_configuration=True,
        )
        print(json.dumps(evidence))
    finally:
        for provider in providers:
            provider.shutdown()
        for server in reversed(servers):
            if server.paths.server_config.exists():
                server.stop()
        llm_server.shutdown()
        llm_server.server_close()
        llm_worker.join(timeout=5)
        (root / "evidence.json").write_text(json.dumps(evidence, indent=2) + "\n")


if __name__ == "__main__":
    main()
