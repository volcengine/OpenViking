"""Setup writes profile-scoped HTTP MCP configuration without leaking credentials."""

import copy
import json
import os
import shutil
import sys
from types import SimpleNamespace

import pytest


@pytest.fixture
def setup_context(external_provider, monkeypatch):
    home, provider, module, _ = external_provider("mcp-setup")
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override

    token = set_hermes_home_override(home)
    config = {"memory": {"provider": "openviking", "openviking": {"use_ovcli_config": False}}}
    yield home, provider, module, module._setup, config
    reset_hermes_home_override(token)


@pytest.mark.parametrize("endpoint,trust", [
    ("http://127.0.0.1:1934/", "full"), ("http://localhost:1934", "full"),
    ("http://[::1]:1934", "full"), ("https://localhost:1934", "untrusted"),
    ("http://localhost.example.test:1934", "untrusted"), ("http://192.168.1.5:1934", "untrusted"),
    ("https://example.test/openviking", "untrusted"),
])
def test_unauthenticated_mcp_carries_trusted_identity(setup_context, endpoint, trust):
    home, _, module, setup, config = setup_context
    module._write_env_vars(home / ".env", {
        "OPENVIKING_ENDPOINT": endpoint,
        "OPENVIKING_ACCOUNT": "tenant", "OPENVIKING_USER": "alice",
        "OPENVIKING_AGENT": "my-hermes",
    })
    assert setup._save_mcp_config(config, config["memory"]["openviking"], home / ".env")
    assert config["mcp_servers"]["openviking"] == {
        "url": endpoint.rstrip("/") + "/mcp", "trust": trust,
        "headers": {"X-OpenViking-Actor-Peer": "my-hermes",
                    "X-OpenViking-Account": "tenant", "X-OpenViking-User": "alice"},
    }


def test_authenticated_mcp_uses_only_profile_key(setup_context, monkeypatch):
    home, _, module, setup, config = setup_context
    monkeypatch.setenv("OPENVIKING_API_KEY", "other-profile-secret")
    module._write_env_vars(home / ".env", {
        "OPENVIKING_ENDPOINT": "https://example.test/openviking", "OPENVIKING_API_KEY": "own-secret",
        "OPENVIKING_AGENT": "my-hermes",
    })
    assert setup._save_mcp_config(config, config["memory"]["openviking"], home / ".env")
    entry = config["mcp_servers"]["openviking"]
    assert entry["url"] == "https://example.test/openviking/mcp"
    assert entry["trust"] == "untrusted"
    assert entry["headers"] == {
        "X-OpenViking-Actor-Peer": "my-hermes", "X-API-Key": "${OPENVIKING_API_KEY}",
        "Authorization": "Bearer ${OPENVIKING_API_KEY}",
    }
    assert "secret" not in json.dumps(config)
    assert "command" not in entry and "tools" not in entry


def test_ovcli_only_secret_leaves_mcp_unchanged_and_explains_migration(setup_context, capsys):
    home, _, _, setup, config = setup_context
    path = home / "ovcli.conf"
    path.write_text(json.dumps({"url": "https://example.test", "api_key": "ovcli-secret"}))
    settings = config["memory"]["openviking"]
    settings.update(use_ovcli_config=True, ovcli_config_path=str(path))
    config["mcp_servers"] = {"other": {"url": "https://other.test/mcp"}}
    before = copy.deepcopy(config)
    assert not setup._save_mcp_config(config, settings, home / ".env")
    assert config == before
    output = capsys.readouterr().out
    assert "OPENVIKING_API_KEY" in output and ".env" in output and "ovcli.conf" in output
    assert "ovcli-secret" not in output


@pytest.mark.parametrize("keep_in_ovcli", [False, True])
def test_link_preserves_key_moved_to_profile_env(setup_context, keep_in_ovcli):
    home, _, module, setup, config = setup_context
    path = home / "ovcli.conf"
    path.write_text(json.dumps({"url": "https://example.test", **({"api_key": "own-key"} if keep_in_ovcli else {})}))
    module._write_env_vars(home / ".env", {"OPENVIKING_API_KEY": "own-key"})
    settings = config["memory"]["openviking"]
    setup._link_ovcli_profile(config=config, provider_config=settings, env_path=home / ".env", ovcli_path=path)
    assert setup._profile_env(home / ".env")["OPENVIKING_API_KEY"] == "own-key"
    assert setup._save_mcp_config(config, settings, home / ".env")
    assert config["mcp_servers"]["openviking"]["headers"]["X-API-Key"] == "${OPENVIKING_API_KEY}"


def test_extra_headers_are_expanded_into_secret_placeholders(setup_context, monkeypatch):
    home, _, module, setup, config = setup_context
    monkeypatch.setenv("GATEWAY_TOKEN", "wrong-profile")
    value = "token # part's \\ tail"
    module._write_env_vars(home / ".env", {
        "OPENVIKING_API_KEY": "api-secret", "GATEWAY_TOKEN": json.dumps(value),
        "OPENVIKING_EXTRA_HEADERS": json.dumps({
            "CF-Access-Client-Secret": "${GATEWAY_TOKEN}", "X-Region": "region-1",
            "authorization": "must-not-override", "x-api-key": "must-not-override",
            "x-openviking-user": "must-not-override",
        }),
    })
    assert setup._save_mcp_config(config, config["memory"]["openviking"], home / ".env")
    headers = config["mcp_servers"]["openviking"]["headers"]
    secrets = setup._profile_env(home / ".env")
    assert secrets[headers["CF-Access-Client-Secret"][2:-1]] == value
    assert secrets[headers["X-Region"][2:-1]] == "region-1"
    assert all(name not in headers for name in ("authorization", "x-api-key", "x-openviking-user"))
    assert "token #" not in json.dumps(config) and "region-1" not in json.dumps(config)
    assert os.stat(home / ".env").st_mode & 0o777 == 0o600


def test_existing_profile_validates_key_moved_to_env(setup_context, monkeypatch):
    home, _, module, setup, config = setup_context
    path = home / "ovcli.conf"
    path.write_text('{"url":"https://example.test"}')
    module._write_env_vars(home / ".env", {"OPENVIKING_API_KEY": "moved-key"})
    checks = []

    def validate(values, **kwargs):
        checks.append(values["api_key"])
        return True, "", "user"

    monkeypatch.setattr(module, "_validate_openviking_setup_values", validate)
    profile = module._OvcliProfile("saved", "test", path, {"endpoint": "https://example.test"})
    settings = config["memory"]["openviking"]
    assert setup._run_existing_profile_setup(profiles=[profile], select=lambda *_, **__: 0,
        cancelled=-1, config=config, provider_config=settings, env_path=home / ".env")
    assert checks == ["moved-key"]
    assert setup._save_mcp_config(config, settings, home / ".env")


@pytest.mark.parametrize("extra", [
    {"X-Token": "${MISSING}"}, {"Bad\nName": "private-value"}, {"X-Token": "private\r\nvalue"},
])
def test_invalid_extra_headers_do_not_write_partial_mcp(setup_context, monkeypatch, capsys, extra):
    home, _, module, setup, config = setup_context
    monkeypatch.setenv("MISSING", "from-other-profile")
    module._write_env_vars(home / ".env", {"OPENVIKING_EXTRA_HEADERS": json.dumps(extra)})
    before = (home / ".env").read_bytes()
    assert not setup._save_mcp_config(config, config["memory"]["openviking"], home / ".env")
    assert "mcp_servers" not in config
    assert (home / ".env").read_bytes() == before
    assert "private" not in capsys.readouterr().out


def test_root_connection_includes_tenant_headers(setup_context):
    home, _, module, setup, config = setup_context
    settings = config["memory"]["openviking"]
    settings.update(api_key="legacy-yaml-key", root_api_key="legacy-root-key")
    setup._save_hermes_only_config(config=config, provider_config=settings, env_path=home / ".env", values={
        "endpoint": "https://example.test", "api_key": "root-secret", "account": "tenant", "user": "user",
    })
    assert setup._save_mcp_config(config, settings, home / ".env")
    headers = config["mcp_servers"]["openviking"]["headers"]
    assert config["mcp_servers"]["openviking"]["trust"] == "untrusted"
    assert headers["X-OpenViking-Account"] == "tenant"
    assert headers["X-OpenViking-User"] == "user"
    assert "api_key" not in settings and "root_api_key" not in settings


def test_quick_local_uses_dedicated_key_and_identity(setup_context, monkeypatch):
    home, _, module, setup, config = setup_context
    path = home / "ovcli.conf"
    profile = {"url": "http://127.0.0.1:1941", "root_api_key": "quick-secret",
               "account": "default", "user": "default", "actor_peer_id": "hermes"}
    path.write_text(json.dumps(profile))
    result = SimpleNamespace(paths=SimpleNamespace(ovcli_config=path), endpoint=profile["url"], reused=False)
    monkeypatch.setattr(setup.quick_local, "QuickLocalSetup", lambda **_: SimpleNamespace(
        preflight=lambda _: None, provision=lambda **_: result))
    monkeypatch.setattr(setup.quick_local, "connection_config", lambda *_: profile)
    settings = config["memory"]["openviking"]
    assert setup._run_quick_local_setup(config=config, provider_config=settings, env_path=home / ".env")
    assert setup._profile_env(home / ".env")["OPENVIKING_QUICK_LOCAL_API_KEY"] == "quick-secret"
    assert setup._save_mcp_config(config, settings, home / ".env")
    assert config["mcp_servers"]["openviking"] == {
        "url": "http://127.0.0.1:1941/mcp", "trust": "full", "headers": {
            "X-OpenViking-Actor-Peer": "hermes", "X-OpenViking-Account": "default",
            "X-OpenViking-User": "default", "X-API-Key": "${OPENVIKING_QUICK_LOCAL_API_KEY}",
            "Authorization": "Bearer ${OPENVIKING_QUICK_LOCAL_API_KEY}",
        },
    }
    assert "quick-secret" not in json.dumps(config)


@pytest.mark.parametrize("linked", [False, True])
def test_switching_away_removes_quick_local_key(setup_context, linked):
    home, _, module, setup, config = setup_context
    module._write_env_vars(home / ".env", {"OPENVIKING_QUICK_LOCAL_API_KEY": "old-local-key"})
    os.environ["OPENVIKING_QUICK_LOCAL_API_KEY"] = "old-local-key"
    settings = config["memory"]["openviking"]
    if linked:
        path = home / "ovcli.conf"
        path.write_text('{"url":"https://example.test","api_key":"new-key"}')
        setup._link_ovcli_profile(config=config, provider_config=settings, env_path=home / ".env", ovcli_path=path)
    else:
        setup._save_hermes_only_config(config=config, provider_config=settings, env_path=home / ".env", values={
            "endpoint": "https://example.test", "api_key": "new-key",
        })
    assert "OPENVIKING_QUICK_LOCAL_API_KEY" not in setup._profile_env(home / ".env")
    assert "OPENVIKING_QUICK_LOCAL_API_KEY" not in os.environ


@pytest.mark.parametrize("entry,notice", [
    ({"url": "https://operator.test/mcp"}, True),
    ({"url": "https://operator.test/mcp", "trust": "full"}, False),
    ({"url": "https://operator.test/mcp", "trust": "untrusted"}, False),
    ({"url": "http://127.0.0.1:1934/mcp"}, False),
    ({"command": "operator-mcp"}, False),
])
def test_declining_existing_mcp_cancels_without_writes(setup_context, monkeypatch, capsys, entry, notice):
    home, provider, _, setup, config = setup_context
    import hermes_cli.memory_setup as ui

    config["mcp_servers"] = {"openviking": {**entry, "tools": {"include": ["search"]}}}
    before = copy.deepcopy(config)
    file_before = (home / "config.yaml").read_bytes()
    monkeypatch.setattr(setup, "_select_usage_profile", lambda *_: "personal")
    monkeypatch.setattr(ui, "_curses_select", lambda *_, **__: 0)
    monkeypatch.setattr(setup, "_prepare_flow_runtime", lambda: pytest.fail("cancelled setup must not install"))
    assert not setup._confirm_replace_mcp(config, lambda *_, **__: 0, -1)
    assert capsys.readouterr().out == (
        "  Existing remote OpenViking MCP entry has no trust setting. Replace it to apply "
        "`trust: untrusted`, or set that field manually.\n" if notice else ""
    )
    provider.post_setup(str(home), config)
    assert config == before and (home / "config.yaml").read_bytes() == file_before
    assert not (home / ".env").exists()


def test_confirming_mcp_replacement_preserves_other_servers(setup_context):
    home, _, module, setup, config = setup_context
    other = {"command": "other-command"}
    config["mcp_servers"] = {"openviking": {"command": "old-command"}, "other": other}
    assert setup._confirm_replace_mcp(config, lambda *_, **__: 1, -1)
    module._write_env_vars(home / ".env", {"OPENVIKING_ENDPOINT": "http://127.0.0.1:1935"})
    assert setup._save_mcp_config(config, config["memory"]["openviking"], home / ".env")
    assert config["mcp_servers"]["other"] == other
    assert "command" not in config["mcp_servers"]["openviking"]


@pytest.mark.parametrize("available", [False, True])
def test_node_is_installed_only_if_absent(setup_context, monkeypatch, available):
    _, _, _, setup, _ = setup_context
    import hermes_constants

    calls = []
    monkeypatch.setattr(hermes_constants, "find_node_executable", lambda _: "/node" if available else None)
    monkeypatch.setitem(sys.modules, "pm", SimpleNamespace(
        ensure=lambda *args, **kwargs: calls.append((args, kwargs)),
        installed_package=lambda _: SimpleNamespace(binary="/managed/node"), InstallError=RuntimeError,
    ))
    assert setup._ensure_node()
    assert calls == ([] if available else [(("node",), {"explicit": True})])


def test_node_install_failure_gives_actionable_message(setup_context, monkeypatch, capsys):
    _, _, _, setup, _ = setup_context
    import hermes_constants

    monkeypatch.setattr(hermes_constants, "find_node_executable", lambda _: None)

    def fail(*_, **__):
        raise RuntimeError("download unavailable")

    monkeypatch.setitem(sys.modules, "pm", SimpleNamespace(ensure=fail, InstallError=RuntimeError))
    assert not setup._ensure_node()
    assert "hermes pm install node" in capsys.readouterr().out


@pytest.mark.parametrize("installed", [None, "2.9.0"])
def test_bridge_installs_through_hermes_when_missing_or_stale(setup_context, monkeypatch, installed):
    _, _, module, setup, _ = setup_context
    flow = sys.modules[module.__name__ + "._flow"]
    package = flow.BRIDGE_DIR / "package.json"
    shutil.rmtree(flow.BRIDGE_DIR, ignore_errors=True)  # a developer's linked bridge was copied in
    if installed:
        package.parent.mkdir(parents=True)
        package.write_text(json.dumps({"version": installed}))
    calls = []

    def install(plugin_dir, *, explicit):
        calls.append((plugin_dir, explicit))
        package.parent.mkdir(parents=True, exist_ok=True)
        package.write_text(json.dumps({"version": flow.bridge_version()}))

    monkeypatch.setitem(sys.modules, "pm.workspace", SimpleNamespace(install_node_sidecar=install))
    assert setup._ensure_bridge()
    assert calls == [(flow.PLUGIN_DIR, True)]
    assert setup._ensure_bridge() and len(calls) == 1
