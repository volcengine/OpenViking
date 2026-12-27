"""The Python boundary: profile isolation, lifecycle translation and a killed child."""
import json
import os
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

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
    bridge = sys.modules[type(provider._flow).__module__]
    # Mark the declared bridge installed; the tests stand in a fake node for running it.
    shutil.rmtree(bridge.BRIDGE_DIR, ignore_errors=True)
    bridge.BRIDGE_DIR.mkdir(parents=True)
    (bridge.BRIDGE_DIR / "package.json").write_text(json.dumps({"version": bridge.bridge_version()}))
    return home, provider, bridge


def executable(home, body):
    script = home / "fake-node"
    # Python reads a script's source as UTF-8, so write the stand-in as UTF-8
    # whatever the test process's own default encoding is.
    script.write_text(f"#!{sys.executable}\n" + body, encoding="utf-8")
    script.chmod(0o700)
    return str(script)


def non_utf8_child(script, *args):
    """Run ``script`` in a child interpreter whose default text encoding is not
    UTF-8 (UTF-8 mode off, C locale) — where a Windows plugin process sits when
    the system locale's ANSI code page is not UTF-8. This repository's runner
    starts the test process in UTF-8 mode, which pins the default encodings, so
    only a child interpreter can put the code under another default."""
    # A Windows interpreter needs more than PATH and HOME to start and to open
    # sockets (without SystemRoot a process can fail with WinError 10106), so
    # pass through what an interpreter needs on either platform and nothing
    # that starts with PYTHON; the forcing variables below stay authoritative.
    env = {key: os.environ[key] for key in
           ("SystemRoot", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "USERPROFILE", "HOME", "PATH")
           if key in os.environ}
    env.update({"LC_ALL": "C", "LANG": "C", "PYTHONCOERCECLOCALE": "0", "PYTHONUTF8": "0"})
    # Popen rather than run(): tests that pin subprocess.run to prove no bridge
    # is spawned must not take out the launcher too.
    child = subprocess.Popen([sys.executable, "-X", "utf8=0", "-c", script, *args],
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
    stdout, stderr = child.communicate(timeout=60)
    assert child.returncode == 0, stderr
    return stdout


# One child script, two modes: "flow" runs Flow.run against a stand-in provider
# and stand-in node (argv: plugin dir, hermes home, node script); "mcp" runs
# _mcp_connected against the profile's config.yaml (argv: plugin dir, hermes
# home). Either way the child reports one JSON object on stdout, exceptions
# included.
_CHILD = """
import importlib.util, json, sys, types
from pathlib import Path

mode, plugin_dir, home = sys.argv[1:4]
try:
    if mode == "flow":
        spec = importlib.util.spec_from_file_location("_flow", Path(plugin_dir) / "_flow.py")
        flow = importlib.util.module_from_spec(spec)
        sys.modules["_flow"] = flow
        spec.loader.exec_module(flow)
        provider = types.SimpleNamespace(
            _shutting_down=False, _hermes_home=home, _endpoint="http://127.0.0.1:1934",
            _api_key="profile-key", _account=None, _user=None, _agent="assistant",
            _extra_headers={}, _profile_config_and_env=lambda: ({}, {}),
            _setting=lambda key, cfg, env=None: {"recall_timeout_seconds": 4.0}.get(key),
            _flow_auth_mode=lambda cfg, env: "api_key")
        flow.find_node = lambda: sys.argv[4]
        context = json.loads(flow.Flow(provider).run("prompt", {"query": "tea"}))["context"]
        print(json.dumps({"context": context}))
    else:
        spec = importlib.util.spec_from_file_location(
            "openviking", Path(plugin_dir) / "__init__.py", submodule_search_locations=[plugin_dir])
        plugin = importlib.util.module_from_spec(spec)
        sys.modules["openviking"] = plugin
        spec.loader.exec_module(plugin)
        provider = plugin.OpenVikingMemoryProvider()
        provider._hermes_home = home
        print(json.dumps({"connected": provider._mcp_connected()}))
except Exception as exc:  # a decode failure is a report, not a lost traceback
    print(json.dumps({"error": f"{type(exc).__name__}: {exc}"}))
"""


def test_process_contract_and_profile_environment(external_provider, monkeypatch):
    home, provider, bridge = wired(external_provider)
    unrelated = ("OPENAI_API_KEY", "ANTHROPIC_API_KEY", "TELEGRAM_BOT_TOKEN", "CUSTOM_SECRET",
                 "GATEWAY_TOKEN", "NODE_OPTIONS", "NODE_PATH", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES")
    for key in unrelated:
        monkeypatch.setenv(key, "test-secret" if key.endswith(("KEY", "TOKEN", "SECRET")) else "")
    runtime = {
        "PATH": os.environ.get("PATH", ""), "HOME": str(home), "USERPROFILE": str(home),
        "TMPDIR": str(home), "TEMP": str(home), "TMP": str(home), "LANG": "C", "TZ": "UTC",
        "HTTPS_PROXY": "http://proxy.test:8080", "https_proxy": "http://proxy.test:8080",
        "NO_PROXY": "localhost,127.0.0.1", "NODE_USE_ENV_PROXY": "1",
        "NODE_EXTRA_CA_CERTS": str(home / "ca.pem"), "SSL_CERT_FILE": str(home / "ca.pem"),
    }
    for key, value in runtime.items():
        monkeypatch.setenv(key, value)
    provider._extra_headers = {"X-Gateway-Token": "resolved-profile-token"}
    monkeypatch.setenv("OPENVIKING_API_KEY", "other-profile")
    monkeypatch.setenv("OPENVIKING_PEER_ID", "other-peer")
    monkeypatch.setenv("OPENVIKING_RECALL_TIMEOUT_MS", "500000")
    monkeypatch.setenv("OV_HOOK_WORKER", "1")
    context = "recalled — ‘facts’ café"
    node = executable(home, f"""
import json, os, sys
payload = json.load(sys.stdin)
sys.stdout.buffer.write(json.dumps({{'event': sys.argv[2], 'payload': payload, 'cwd': os.getcwd(), 'env': dict(os.environ),
                  'own_group': os.name == 'nt' or os.getpgid(0) == os.getpid(), 'context': {context!r}}},
                  ensure_ascii=False).encode('utf-8'))
""")
    monkeypatch.setattr(bridge, "find_node", lambda: node)
    result = json.loads(provider._flow.run("prompt", {"query": "tea"}))
    assert result["event"] == "prompt"
    assert result["own_group"]  # a signal sent to Hermes's process group must not stop a write
    assert result["payload"] == {"query": "tea"}
    assert result["context"] == context
    assert result["cwd"] == str(home)
    env = result["env"]
    assert not set(unrelated).intersection(env)
    assert {key: env[key] for key in runtime} == runtime
    assert env["HERMES_HOME"] == str(home)
    assert json.loads(env["OPENVIKING_EXTRA_HEADERS"]) == {"X-Gateway-Token": "resolved-profile-token"}
    assert env["OPENVIKING_INTEGRATION_VERSION"] == bridge.bridge_version()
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
    # The bridge writes UTF-8; the plugin must decode it as UTF-8 even when the
    # host locale's default encoding is not (Windows ANSI code page, C locale).
    child = non_utf8_child(_CHILD, "flow", str(bridge.PLUGIN_DIR), str(home), node)
    assert json.loads(child).get("context") == context, child


@pytest.mark.parametrize(("budget", "expected"), [(None, None), (63, "64"), (900, "900"), (32001, "32000")])
def test_dynamic_recall_budget_is_independent_of_profile(external_provider, budget, expected):
    home, provider, bridge = wired(external_provider)
    with (home / "config.yaml").open("a", encoding="utf-8") as config:
        config.write("    profile_token_budget: 1500\n    recall_scope: peer\n")
        if budget is not None:
            config.write(f"    recall_max_tokens: {budget}\n")

    env = bridge.child_env(provider)
    assert env.get("OPENVIKING_RECALL_MAX_TOKENS") == expected
    assert env["OPENVIKING_PROFILE_TOKEN_BUDGET"] == "1500"
    assert env["OPENVIKING_RECALL_PEER_SCOPE"] == "actor"


@pytest.mark.parametrize("installed", ["no node", None, "2.9.0"])
def test_missing_runtime_warns_once_and_leaves_mcp_tools(external_provider, monkeypatch, caplog, installed):
    home, provider, bridge = wired(external_provider)
    (home / "config.yaml").write_text(
        "mcp_servers:\n  openviking:\n    url: http://server/mcp\n"
        "memory:\n  openviking:\n    agent: assistant — ‘history’\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(bridge, "find_node", lambda: None if installed == "no node" else sys.executable)
    if installed is None:
        shutil.rmtree(bridge.BRIDGE_DIR)
    elif installed != "no node":
        (bridge.BRIDGE_DIR / "package.json").write_text(json.dumps({"version": installed}))
    monkeypatch.setattr(bridge.subprocess, "run", lambda *_, **__: pytest.fail("no bridge to spawn"))
    for event in ("start", "prompt", "turnEnd"):
        assert provider._flow.run(event, {}) == ""
    assert sum("hermes memory setup openviking" in record.message for record in caplog.records) == 1
    prompt = provider.system_prompt_block()
    assert "mcp__openviking__search" in prompt
    assert "mcp__openviking__rule_search" not in prompt
    assert "/api/v1/rules/search" in prompt
    assert "not connected" not in prompt
    # Hermes writes config.yaml as UTF-8; reading it with the host locale's
    # default encoding would make a connected profile look disconnected.
    child = non_utf8_child(_CHILD, "mcp", str(bridge.PLUGIN_DIR), str(home))
    assert json.loads(child).get("connected") is True, child
    assert provider.get_tool_schemas() == []


@pytest.mark.parametrize(("platform", "callback"), [
    ("desktop", "notice_callback"),
    ("cli", "warning_callback"),  # Hermes before 1.0
])
def test_missing_bridge_is_shown_to_the_user_once(external_provider, monkeypatch, platform, callback):
    home, provider, bridge = wired(external_provider)
    shutil.rmtree(bridge.BRIDGE_DIR)
    (home / ".env").write_text("OPENVIKING_ENDPOINT=http://openviking.test\n")
    module = sys.modules[type(provider).__module__]
    monkeypatch.setattr(bridge, "find_node", lambda: sys.executable)
    monkeypatch.setattr(provider, "_build_client", lambda: None)
    monkeypatch.setattr(module, "_classify_runtime_openviking_health", lambda *_: ("healthy", ""))
    shown = []

    def show(notice):
        shown.append(getattr(notice, "text", notice))
        raise RuntimeError("a broken UI must not break the turn")

    provider.initialize("session", platform=platform, hermes_home=str(home), **{callback: show})
    provider._flow_start_thread.join(5)
    assert shown == []  # a gateway has no notice sink until the first turn
    assert provider.prefetch("tea") == provider.prefetch("more tea") == ""
    assert len(shown) == 1
    assert "is not installed. Run `hermes memory setup openviking`" in shown[0]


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


def test_capture_takes_user_words_without_skill_body(external_provider, monkeypatch):
    _, provider, _ = wired(external_provider)
    calls = []
    monkeypatch.setattr(provider._flow, "run", lambda event, payload, **_: calls.append(payload))
    messages = [{"role": "user", "content": "[skill body]\n\nsummarize this"}, {"role": "assistant", "content": "done"}]
    provider.sync_turn("summarize this", "done", messages=messages)
    assert calls[-1]["messages"][0]["content"] == "summarize this"
    assert messages[0]["content"].startswith("[skill body]")  # Hermes's transcript is not rewritten
    provider.sync_turn("", "done", messages=messages)
    assert len(calls) == 1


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


def test_prefetch_returns_while_managed_server_start_is_blocked(external_provider, monkeypatch):
    home, provider, _ = wired(external_provider)
    module = sys.modules[type(provider).__module__]
    import importlib
    local = importlib.import_module(module.__name__ + ".local_server")
    started, release = threading.Event(), threading.Event()

    def blocked_start(_):
        started.set()
        release.wait(3)
        raise RuntimeError("test stopped before server launch")

    monkeypatch.setattr(local.LocalServer, "start", blocked_start)
    monkeypatch.setattr(provider, "_profile_config_and_env", lambda: ({"deployment": "quick_local"}, {}))
    provider._env_refresh_enabled = True
    monkeypatch.setattr(provider, "_ensure_client", type(provider)._ensure_client.__get__(provider))
    monkeypatch.setattr(provider, "_ensure_client_locked", lambda **_: provider._handle_runtime_openviking_unreachable())
    begin = time.monotonic()
    try:
        assert provider.prefetch("hello") == ""
        assert time.monotonic() - begin < 0.5
        assert started.wait(1)
    finally:
        release.set()
        provider._runtime_launch_thread.join(3)


def test_prefetch_does_not_wait_for_local_startup_lock(external_provider, monkeypatch):
    _, provider, _ = wired(external_provider)
    module = sys.modules[type(provider).__module__]
    provider._client = None
    settings = dict(zip(module._CONNECTION_KEYS, provider._settings_tuple(), strict=True))
    monkeypatch.setattr(provider, "_resolve_bound_connection_settings", lambda *_: settings)
    token = module._PREFETCH_DEADLINE.set(time.monotonic() + 7)
    provider._runtime_start_lock.acquire()
    begin = time.monotonic()
    try:
        assert provider._ensure_client_locked() is None
        assert time.monotonic() - begin < 0.5
    finally:
        provider._runtime_start_lock.release()
        module._PREFETCH_DEADLINE.reset(token)


def test_prefetch_waits_for_readiness_before_reading_changed_credentials(external_provider, monkeypatch):
    _, provider, bridge = wired(external_provider)
    provider._env_refresh_enabled = True
    provider._client = object()
    provider._account, provider._user = "old-tenant", "old-user"
    started, release = threading.Event(), threading.Event()
    captured = []
    checks = []

    def refresh(**_):
        checks.append(True)
        # Simulate a connection switch paused between field assignments.
        provider._endpoint = "https://new.example"
        started.set()
        release.wait(3)
        provider._api_key = "new-key"
        provider._account, provider._user = "new-tenant", "new-user"
        provider._client = object()
        return provider._client

    def run(*_args, **_kwargs):
        captured.append(bridge.child_env(provider))
        return "refreshed context"

    monkeypatch.setattr(provider, "_ensure_client", type(provider)._ensure_client.__get__(provider))
    monkeypatch.setattr(provider, "_ensure_client_locked", refresh)
    monkeypatch.setattr(provider._flow, "run", run)
    begin = time.monotonic()
    try:
        assert provider.prefetch("hello") == ""
        assert started.wait(1)
        assert provider.prefetch("retry while checking") == ""
        assert time.monotonic() - begin < 0.5
        assert captured == []
    finally:
        release.set()
        provider._runtime_launch_thread.join(3)

    assert provider.prefetch("retry after checking") == "refreshed context"
    assert len(checks) == 1  # consume the completed check instead of starving on another one
    assert len(captured) == 1
    assert {key: captured[0]["OPENVIKING_" + key] for key in ("BASE_URL", "API_KEY", "ACCOUNT", "USER")} == {
        "BASE_URL": "https://new.example", "API_KEY": "new-key",
        "ACCOUNT": "new-tenant", "USER": "new-user",
    }
