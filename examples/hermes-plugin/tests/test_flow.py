"""The Python boundary: profile isolation, lifecycle translation and a killed child."""
import json
import os
from pathlib import Path
import sys
import time

import pytest


def wired(external_provider):
    home, provider, module, _ = external_provider("flow")
    provider._hermes_home = str(home)
    provider._hermes_home_bound = True
    provider._endpoint = "http://127.0.0.1:1934"
    provider._api_key = "profile-key"
    provider._agent = "assistant"
    provider._session_id = "native-session"
    provider._ensure_client = lambda: object()
    return home, provider, sys.modules[type(provider._flow).__module__]


def executable(home, body):
    script = home / "fake-node"
    script.write_text(f"#!{sys.executable}\n" + body)
    script.chmod(0o700)
    return str(script)


def test_process_contract_and_profile_environment(external_provider, monkeypatch):
    home, provider, bridge = wired(external_provider)
    monkeypatch.setenv("OPENVIKING_API_KEY", "other-profile")
    monkeypatch.setenv("OPENVIKING_PEER_ID", "other-peer")
    monkeypatch.setenv("OPENVIKING_RECALL_TIMEOUT_MS", "500000")
    monkeypatch.setenv("OV_HOOK_WORKER", "1")
    monkeypatch.setattr(bridge, "find_node", lambda: executable(home, """
import json, os, sys
print(json.dumps({'event': sys.argv[2], 'payload': json.load(sys.stdin), 'cwd': os.getcwd(), 'env': dict(os.environ)}))
"""))
    result = json.loads(provider._flow.run("prompt", {"query": "tea"}))
    assert result["event"] == "prompt"
    assert result["payload"] == {"query": "tea"}
    assert result["cwd"] == str(home)
    env = result["env"]
    assert env["OPENVIKING_API_KEY"] == "profile-key"
    assert "OPENVIKING_PEER_ID" not in env and "OV_HOOK_WORKER" not in env
    assert env["OPENVIKING_RECALL_TIMEOUT_MS"] == "4000"
    assert env["OPENVIKING_RECALL_LIMIT"] == "6"
    assert env["OPENVIKING_SCORE_THRESHOLD"] == "0.15"
    assert env["OPENVIKING_PROFILE_TOKEN_BUDGET"] == "6000"
    assert env["OPENVIKING_WRITE_PATH_ASYNC"] == "0"
    for key in ("HOOK_STATE_DIR", "PENDING_DIR", "STATE_DIR", "CONFIG_FILE", "CLI_CONFIG_FILE"):
        assert Path(env["OPENVIKING_" + key]).is_relative_to(home / "openviking")
    assert not Path(env["OPENVIKING_CONFIG_FILE"]).exists()
    assert not Path(env["OPENVIKING_CLI_CONFIG_FILE"]).exists()


def test_missing_node_warns_once_and_leaves_mcp_tools(external_provider, monkeypatch, caplog):
    home, provider, bridge = wired(external_provider)
    (home / "config.yaml").write_text("mcp_servers:\n  openviking:\n    url: http://server/mcp\n")
    monkeypatch.setattr(bridge, "find_node", lambda: None)
    for event in ("start", "prompt", "turnEnd"):
        assert provider._flow.run(event, {}) == ""
    assert sum("needs Node.js" in record.message for record in caplog.records) == 1
    assert "mcp__openviking__search" in provider.system_prompt_block()
    assert "not connected" not in provider.system_prompt_block()
    assert provider.get_tool_schemas() == []


def test_timeout_kills_child_before_manager_deadline(external_provider, monkeypatch):
    home, provider, bridge = wired(external_provider)
    pid_file = home / "child.pid"
    monkeypatch.setattr(bridge, "DEADLINE_SECONDS", 0.25)
    monkeypatch.setattr(bridge, "find_node", lambda: executable(home, f"""
import os, time
from pathlib import Path
Path({str(pid_file)!r}).write_text(str(os.getpid()))
time.sleep(20)
"""))
    start = time.monotonic()
    assert provider._flow.run("prompt", {}) == ""
    assert time.monotonic() - start < 2
    with pytest.raises(ProcessLookupError):
        os.kill(int(pid_file.read_text()), 0)


def test_empty_endpoint_never_spawns(external_provider, monkeypatch):
    _, provider, bridge = wired(external_provider)
    provider._endpoint = ""
    monkeypatch.setattr(bridge, "find_node", lambda: pytest.fail("no node lookup without endpoint"))
    assert provider._flow.run("turnEnd", {}) == ""


def test_callbacks_preserve_turn_author_and_session_boundaries(external_provider, monkeypatch):
    _, provider, _ = wired(external_provider)
    provider._gateway_platform = "telegram"
    calls = []
    monkeypatch.setattr(provider._flow, "run", lambda event, payload, **_: calls.append((event, payload)) or "context")
    provider.on_turn_start(1, "hello", author_id="alice")
    assert provider.prefetch("hello") == "context"
    messages = [{"role": "user", "content": "hello"}, {"role": "assistant", "content": "hi"}]
    provider.sync_turn("hello", "hi", messages=messages, turn_author={"id": "bob"})
    assert calls[-1][1]["sender"] == "telegram.bob"
    assert calls[-1][1]["message_start"] == 0
    assert calls[-1][1]["agent"] == "assistant"
    provider.on_pre_compress(messages)
    assert "messages" not in calls[-1][1]
    provider.on_session_switch("compressed", reason="compression")
    assert calls[-1] == ("start", {**calls[-1][1], "session_id": "compressed", "resumed": "compact"})
    provider.on_session_switch("new-session", reset=True)
    assert [event for event, _ in calls] == ["prompt", "turnEnd", "compactSoon", "start", "end", "start"]
    assert calls[-2][1]["session_id"] == "compressed"
    provider.on_session_end([])
    assert calls[-1][0] == "end"


def test_unavailable_local_server_still_queues_writes(external_provider, monkeypatch):
    _, provider, _ = wired(external_provider)
    calls = []
    provider._ensure_client = lambda: None
    monkeypatch.setattr(provider._flow, "run", lambda event, payload, **_: calls.append(event))
    assert provider.prefetch("hello") == ""
    provider.sync_turn("hello", "hi")
    provider.on_session_end([])
    assert calls == ["turnEnd", "end"]


def test_legacy_markers_commit_directly_only_for_matching_connection(external_provider):
    home, provider, _ = wired(external_provider)
    calls = []
    provider._client = type("Client", (), {"post": lambda _, path, body: calls.append(path)})()
    scope = provider._capture_commit_scope()
    directory = home / "openviking" / "pending_sessions"
    directory.mkdir(parents=True)
    matching, foreign = directory / "old.json", directory / "foreign.json"
    matching.write_text(json.dumps({"session_id": "old", "connection_key": scope.connection_key}))
    foreign.write_text(json.dumps({"session_id": "foreign", "connection_key": "another-connection"}))
    provider._recover_pending_sessions()
    assert provider._drain_finalizers(3)
    assert calls == ["/api/v1/sessions/old/commit"]
    assert not matching.exists() and foreign.exists()


def test_keyed_trusted_server_keeps_identity_headers(external_provider):
    _, provider, bridge = wired(external_provider)
    provider._account, provider._user = "tenant", "alice"
    env = bridge.child_env(provider)
    assert env["OPENVIKING_AUTH_MODE"] == "trusted"
    assert env["OPENVIKING_ACCOUNT"] == "tenant"
    assert env["OPENVIKING_USER"] == "alice"


def test_transcript_hashes_survive_retry_and_change_after_compression(external_provider):
    _, provider, _ = wired(external_provider)
    first = [{"role": "user", "content": "same"}, {"role": "assistant", "content": "answer"}]
    assert provider._message_ids(first) == provider._message_ids(first)
    repeated = first + first
    assert provider._message_ids(first)[0] != provider._message_ids(repeated)[2]
    compacted = [{"role": "system", "content": "conversation summary"}] + first
    assert provider._message_ids(first)[0] != provider._message_ids(compacted)[1]


def test_managed_port_drift_notices_once_without_rewriting_mcp(external_provider, caplog):
    home, provider, _ = wired(external_provider)
    config = home / "config.yaml"
    config.write_text("memory:\n  openviking:\n    deployment: quick_local\nmcp_servers:\n  openviking:\n    url: http://127.0.0.1:1933/mcp\n")
    before = config.read_bytes()
    provider._publish_client(object(), provider._endpoint)
    provider._publish_client(object(), provider._endpoint)
    assert sum("changed ports" in record.message for record in caplog.records) == 1
    assert config.read_bytes() == before
