"""Hermes resolves usage opt-in and forwards stable turn identity to the shared flow."""


def test_usage_opt_in_and_environment_override(external_provider):
    _, provider, module, _ = external_provider("usage-config")
    assert "recall_track_usage" in {field["key"] for field in provider.get_config_schema()}
    setting = module.OpenVikingMemoryProvider._setting
    assert setting("recall_track_usage", {}, env={}) is False
    assert setting("recall_track_usage", {"recallTrackUsage": True}, env={}) is True
    assert setting("recall_track_usage", {"recall_track_usage": True}, env={"OPENVIKING_RECALL_TRACK_USAGE": "false"}) is False
    assert setting("recall_track_usage", {"recall_track_usage": False}, env={"OPENVIKING_RECALL_TRACK_USAGE": "true"}) is True


def test_bridge_receives_only_resolved_profile_usage_setting(external_provider, monkeypatch):
    import sys
    home, provider, _, _ = external_provider("usage-env")
    provider._hermes_home = str(home)
    bridge = sys.modules[type(provider._flow).__module__]
    monkeypatch.setenv("OPENVIKING_RECALL_TRACK_USAGE", "true")
    monkeypatch.setattr(provider, "_profile_config_and_env", lambda: ({}, {}))
    assert bridge.child_env(provider)["OPENVIKING_RECALL_TRACK_USAGE"] == "0"
    monkeypatch.setattr(provider, "_profile_config_and_env", lambda: ({"recall_track_usage": True}, {}))
    assert bridge.child_env(provider)["OPENVIKING_RECALL_TRACK_USAGE"] == "1"
    monkeypatch.setattr(provider, "_profile_config_and_env", lambda: ({"recall_track_usage": True}, {"OPENVIKING_RECALL_TRACK_USAGE": "false"}))
    assert bridge.child_env(provider)["OPENVIKING_RECALL_TRACK_USAGE"] == "0"


def test_prefetch_forwards_turn_identity_without_native_recall(external_provider, monkeypatch):
    _, provider, _, _ = external_provider("usage-prefetch")
    calls = []
    monkeypatch.setattr(provider, "_ensure_client", lambda: True)
    monkeypatch.setattr(provider._flow, "run", lambda event, payload, **_: calls.append((event, payload)) or "delivered context")
    provider.on_turn_start(1, "fact")
    assert provider.prefetch("fact", session_id="native") == "delivered context"
    provider.prefetch("fact", session_id="native")
    assert calls[0][1]["turn_id"] == calls[1][1]["turn_id"]
    assert calls[0][0] == "prompt" and calls[0][1]["session_id"] == "native"
    provider.on_turn_start(2, "fact")
    provider.prefetch("fact", session_id="native")
    assert calls[2][1]["turn_id"] != calls[0][1]["turn_id"]
    assert provider.get_tool_schemas() == []


def test_skill_only_turn_reports_mcp_results_without_capturing_scaffolding(external_provider, monkeypatch):
    _, provider, _, _ = external_provider("usage-skill")
    calls = []
    monkeypatch.setattr(provider, "_ensure_client", lambda: True)
    monkeypatch.setattr(provider, "_profile_config_and_env", lambda: ({"recall_track_usage": True}, {}))
    monkeypatch.setattr(provider._flow, "run", lambda event, payload, **_: calls.append((event, payload)) or "")
    provider.on_turn_start(1, "/skill")
    messages = [
        {"role": "user", "content": "[expanded skill instructions]"},
        {"role": "assistant", "tool_calls": [{"id": "read-1", "type": "function", "function": {
            "name": "mcp__openviking__read", "arguments": '{"uri":"viking://user/default/memories/fact.md"}',
        }}]},
        {"role": "tool", "tool_call_id": "read-1", "content": "Useful fact."},
        {"role": "assistant", "content": "done"},
    ]
    provider.sync_turn("", "done", session_id="native", messages=messages)
    assert calls[0][0] == "usage"
    payload = calls[0][1]
    assert payload["session_id"] == "native" and payload["turn_id"] == provider._usage_turn.get()
    assert payload["messages"][0]["content"] == ""
    assert payload["messages"][2]["tool_call_id"] == "read-1"
    assert messages[0]["content"] == "[expanded skill instructions]"
    monkeypatch.setattr(provider, "_profile_config_and_env", lambda: ({"recall_track_usage": True}, {"OPENVIKING_RECALL_TRACK_USAGE": "false"}))
    provider.sync_turn("", "done", messages=messages)
    assert len(calls) == 1
