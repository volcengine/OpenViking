import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from vikingbot.agent import memory as memory_module
from vikingbot.agent.context import ContextBuilder
from vikingbot.agent.memory import MemoryStore
from vikingbot.agent.tools import ov_file as ov_file_module
from vikingbot.agent.tools.ov_file import (
    VikingGlobTool,
    VikingGrepTool,
    VikingListTool,
    VikingMemoryCommitTool,
    VikingSearchTool,
)
from vikingbot.config import loader as config_loader_module
from vikingbot.config.schema import SessionKey
from vikingbot.hooks.base import HookContext
from vikingbot.hooks.builtins import openviking_hooks as openviking_hooks_module
from vikingbot.hooks.builtins.openviking_hooks import OpenVikingCompactHook
from vikingbot.openviking_mount import ov_server as ov_server_module
from vikingbot.openviking_mount.ov_server import VikingClient
from vikingbot.openviking_mount.session_state import (
    OPENVIKING_SESSION_ID_FORMAT,
    make_openviking_storage_session_id,
    reset_openviking_state,
)
from vikingbot.session.manager import SessionManager


class _DummyHTTPClient:
    instances = []

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.find_calls = []
        self.ls_calls = []
        self.read_calls = []
        self.stat_calls = []
        self.download_calls = []
        self.closed = False
        _DummyHTTPClient.instances.append(self)

    async def initialize(self):
        return None

    async def create_session(self, session_id=None, options=None):
        return {
            "session_id": session_id or "s-1",
            "memory_policy": (options or {}).get("memory_policy"),
        }

    async def session_exists(self, _session_id):
        return False

    async def get_session(self, session_id):
        return {"session_id": session_id, "pending_tokens": 0}

    async def batch_add_messages(self, session_id, messages):
        return {"session_id": session_id, "added": len(messages), "message_count": len(messages)}

    async def commit_session(self, session_id, keep_recent_count=0, telemetry=False):
        return {
            "session_id": session_id,
            "status": "committed",
            "keep_recent_count": keep_recent_count,
        }

    async def find(self, *_args, **_kwargs):
        self.find_calls.append((_args, _kwargs))
        return []

    async def ls(self, path, recursive=False):
        self.ls_calls.append((path, recursive))
        return []

    async def search(self, *_args, **_kwargs):
        return {"memories": [], "resources": [], "skills": []}

    async def abstract(self, uri):
        self.read_calls.append(("abstract", uri))
        return ""

    async def overview(self, uri):
        self.read_calls.append(("overview", uri))
        return ""

    async def read(self, uri):
        self.read_calls.append(("read", uri))
        return ""

    async def stat(self, uri):
        self.stat_calls.append(uri)
        return {"size": 8, "isDir": False}

    async def download_bytes(self, uri):
        self.download_calls.append(uri)
        return b"image"

    async def grep(self, *_args, **_kwargs):
        return {"matches": []}

    async def close(self):
        self.closed = True
        return None


class _SessionContextClient:
    """Record synchronization and simulate a retryable session commit failure."""

    def __init__(self, *, pending_tokens, fail_commit=False, fail_append=False):
        self.pending_tokens = pending_tokens
        self.fail_session_commit = fail_commit
        self.fail_append = fail_append
        self.append_calls = []
        self.commit_calls = []

    def session_owner_user_id(self):
        return "admin"

    async def append_messages(
        self, session_id, messages, default_user_peer_id=None, session_user_id=None
    ):
        self.append_calls.append((session_id, [message["content"] for message in messages]))
        if self.fail_append:
            raise RuntimeError("session append failed")
        return {"session_id": session_id, "added": len(messages)}

    async def get_session(self, session_id, user_id=None):
        return {"session_id": session_id, "pending_tokens": self.pending_tokens}

    async def commit_session(
        self,
        session_id,
        keep_recent_count=0,
        user_id=None,
        *,
        enable_working_memory=None,
        retention_mode,
        keep_recent_turn_count,
        min_raw_tail_steps,
        **budget_kwargs,
    ):
        assert retention_mode == "turn_budget"
        assert enable_working_memory is True
        assert keep_recent_turn_count == 2
        self.commit_calls.append((session_id, keep_recent_count, user_id))
        if self.fail_session_commit:
            raise RuntimeError("session commit failed")
        return {
            "session_id": session_id,
            "status": "accepted",
            "effective_enable_working_memory": True,
        }


def _make_config(api_key_type: str, mode: str = "remote", **ov_overrides):
    agent_defaults = {
        "session_context_enabled": False,
        "context_window_tokens": 1000,
        "async_compress_ratio": 1.0,
        "commit_keep_recent_count": 10,
        "commit_keep_recent_turn_count": 3,
    }
    agent_overrides = {}
    for key in tuple(agent_defaults):
        if key in ov_overrides:
            agent_overrides[key] = ov_overrides.pop(key)
    agents = SimpleNamespace(**{**agent_defaults, **agent_overrides})
    ov_server = SimpleNamespace(
        mode=mode,
        auth_mode="",
        api_key_type=api_key_type,
        server_url="http://ov.local",
        api_key="root-key" if api_key_type == "root" else "user-key",
        root_api_key="legacy-root-key",
        account_id="acct",
        admin_user_id="admin",
        **ov_overrides,
    )
    return SimpleNamespace(
        ov_server=ov_server, agents=agents, ov_data_path=Path("/tmp/openviking-test")
    )


@pytest.fixture
def compact_hook(monkeypatch):
    """Bind the real commit hook to an explicit client and session configuration."""

    def create(client, **agent_options):
        config = _make_config("root", session_context_enabled=True, **agent_options)
        monkeypatch.setattr(openviking_hooks_module, "load_config", lambda: config)
        hook = OpenVikingCompactHook()
        monkeypatch.setattr(hook, "_get_client", AsyncMock(return_value=(client, False)))
        return hook

    return create


@pytest.fixture(autouse=True)
def _patch_http_client(monkeypatch):
    _DummyHTTPClient.instances.clear()
    monkeypatch.setattr(ov_server_module.ov, "AsyncHTTPClient", _DummyHTTPClient)


def test_viking_client_init_root_mode_sets_account_and_user(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("root"))

    client = VikingClient()

    first = _DummyHTTPClient.instances[0]
    assert client.api_key_type == "root"
    assert first.kwargs["api_key"] == "root-key"
    assert first.kwargs["account"] == "acct"
    assert first.kwargs["user"] == "admin"
    assert first.kwargs["profile_enabled"] is False
    assert "agent_id" not in first.kwargs


def test_viking_client_init_user_mode_does_not_set_user_or_account(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("user"))

    client = VikingClient()

    first = _DummyHTTPClient.instances[0]
    assert client.api_key_type == "user"
    assert first.kwargs["profile_enabled"] is False
    assert "user" not in first.kwargs
    assert "account" not in first.kwargs
    assert "agent_id" not in first.kwargs


def test_viking_client_actor_peer_id_sets_actor_header(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("user"))

    client = VikingClient(actor_peer_id="sender with space")

    first = _DummyHTTPClient.instances[0]
    assert client.actor_peer_id == VikingClient._peer_id("sender with space")
    assert first.kwargs["actor_peer_id"] == client.actor_peer_id


def test_viking_client_uses_effective_auth_mode_for_dev(monkeypatch):
    config = _make_config("user", mode="remote")
    config.ov_server.effective_auth_mode = "dev"
    monkeypatch.setattr(ov_server_module, "load_config", lambda: config)

    client = VikingClient()

    first = _DummyHTTPClient.instances[0]
    assert client.auth_mode == "dev"
    assert client.mode == "local"
    assert first.kwargs == {"url": "http://ov.local"}


def test_user_key_current_memory_targets_use_home_alias(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("user"))

    client = VikingClient()

    assert client.build_current_memory_target_uris(peer_ids=["sender-1"]) == [
        "viking://~/memories/",
        "viking://~/peers/sender-1/memories/",
    ]


@pytest.mark.asyncio
async def test_viking_client_search_preserves_serialized_group_results(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("user"))
    client = VikingClient()

    async def _search(query, target_uri=None, limit=10):
        return {
            "memories": [
                {
                    "context_type": "memory",
                    "uri": "viking://user/default/memories/profile.md",
                    "abstract": "profile hit",
                    "score": 0.3,
                }
            ],
            "resources": [
                {
                    "context_type": "resource",
                    "uri": "viking://resources/解释信-杜涛/解释信-杜涛.md",
                    "abstract": "resource hit",
                    "score": 0.4,
                }
            ],
            "skills": [
                {
                    "context_type": "skill",
                    "uri": "viking://user/default/skills/planner.md",
                    "abstract": "skill hit",
                    "score": 0.2,
                }
            ],
            "total": 3,
        }

    monkeypatch.setattr(client.client, "search", _search)

    result = await client.search("解释信", target_uri="", limit=10)

    assert result["total"] == 3
    assert result["query"] == "解释信"
    assert result["target_uri"] == ""
    assert [item["uri"] for item in result["memories"]] == [
        "viking://user/default/memories/profile.md"
    ]
    assert [item["uri"] for item in result["resources"]] == [
        "viking://resources/解释信-杜涛/解释信-杜涛.md"
    ]
    assert [item["uri"] for item in result["skills"]] == ["viking://user/default/skills/planner.md"]


def test_ov_server_api_key_mode_does_not_read_ovcli_user_key():
    bot_data = {"root_api_key": "bot-root-key"}
    ov_data = {"root_api_key": "server-root-key"}

    auth_mode, source, api_key_source = config_loader_module._merge_ov_server_config(
        bot_data, ov_data, server_section_present=True
    )

    assert auth_mode == "api_key"
    assert source == "inherited"
    assert api_key_source == "none"
    assert bot_data["mode"] == "remote"
    assert "api_key" not in bot_data
    assert bot_data["api_key_type"] == "user"


@pytest.mark.parametrize("bot_key", [None, "stale-bot-key"])
def test_trusted_server_uses_root_key(bot_key):
    bot_data = {"api_key": bot_key} if bot_key is not None else {}
    config_loader_module._merge_ov_server_config(
        bot_data,
        {"auth_mode": "trusted", "root_api_key": "server-root-key"},
        server_section_present=True,
    )
    assert bot_data["mode"] == "remote"
    assert bot_data["api_key"] == "server-root-key"
    assert bot_data["api_key_type"] == "root"
    assert "root_api_key" not in bot_data


@pytest.mark.parametrize("url", ["https://external.example", "http://localhost:1933"])
def test_explicit_upstream_does_not_inherit_root_key(url):
    bot_data = {"server_url": url}
    config_loader_module._merge_ov_server_config(
        bot_data,
        {"auth_mode": "trusted", "root_api_key": "server-root-key"},
        server_section_present=True,
    )
    assert bot_data["mode"] == "remote"
    assert "api_key" not in bot_data
    assert bot_data["api_key_type"] == "user"
    assert "root_api_key" not in bot_data


def test_ov_server_external_url_forces_remote_mode():
    bot_data = {
        "server_url": "https://external.example",
        "mode": "local",
        "api_key": "external-user-key",
    }
    ov_data = {"auth_mode": "trusted", "root_api_key": "server-root-key"}

    config_loader_module._merge_ov_server_config(bot_data, ov_data, server_section_present=True)

    assert bot_data["mode"] == "remote"
    assert bot_data["api_key"] == "external-user-key"
    assert bot_data["api_key_type"] == "user"
    assert "root_api_key" not in bot_data


def test_ov_server_external_url_root_key_does_not_imply_root_mode():
    bot_data = {
        "server_url": "https://external.example",
        "root_api_key": "bot-root-key",
    }
    ov_data = {"auth_mode": "trusted", "root_api_key": "server-root-key"}

    config_loader_module._merge_ov_server_config(bot_data, ov_data, server_section_present=True)

    assert bot_data["mode"] == "remote"
    assert "api_key" not in bot_data
    assert bot_data["api_key_type"] == "user"
    assert bot_data["root_api_key"] == "bot-root-key"


def test_ov_server_legacy_mode_is_ignored_for_current_api_key_server():
    bot_data = {"mode": "local"}
    ov_data = {"root_api_key": "server-root-key"}

    config_loader_module._merge_ov_server_config(bot_data, ov_data, server_section_present=True)

    assert bot_data["mode"] == "remote"
    assert "api_key" not in bot_data
    assert bot_data["api_key_type"] == "user"


def test_ov_server_current_dev_mode_ignores_legacy_api_key_for_mode():
    bot_data = {"api_key": "bot-user-key"}

    config_loader_module._merge_ov_server_config(bot_data, {}, server_section_present=True)

    assert bot_data["mode"] == "local"
    assert bot_data["api_key"] == "bot-user-key"


def test_ov_server_without_root_server_section_stays_standalone():
    bot_data = {}

    auth_mode, source, api_key_source = config_loader_module._merge_ov_server_config(
        bot_data,
        {},
        server_section_present=False,
    )

    assert auth_mode == ""
    assert source == "none"
    assert api_key_source == "none"
    assert "source" not in bot_data
    assert bot_data["server_url"] == ""
    assert bot_data["mode"] == "local"
    assert bot_data["api_key_type"] == "user"


def test_server_managed_load_config_preserves_bot_ov_server_credentials(monkeypatch, tmp_path):
    config_path = tmp_path / "ov.conf"
    config_path.write_text(
        json.dumps(
            {
                "server": {
                    "host": "127.0.0.1",
                    "port": 1935,
                    "auth_mode": "api_key",
                    "root_api_key": "root-key",
                },
                "bot": {
                    "ov_server": {
                        "server_url": "https://remote.example",
                        "api_key_type": "user",
                        "api_key": "bot-key",
                    }
                },
            }
        )
    )
    monkeypatch.setattr(config_loader_module, "CONFIG_PATH", config_path)
    monkeypatch.setenv(config_loader_module.VIKINGBOT_WITH_OPENVIKING_SERVER_ENV, "1")
    config = config_loader_module.load_config()

    assert config.ov_server.server_url == "http://127.0.0.1:1935"
    assert config.ov_server.api_key == "bot-key"
    assert config.ov_server.get_config_source() == "inherited"
    assert config.ov_server.get_api_key_source() == "bot.ov_server.api_key"
    assert config.ov_server.api_key_type == "user"
    assert config.ov_server.is_server_managed() is True


def test_server_managed_load_config_uses_runtime_server_url(monkeypatch, tmp_path):
    config_path = tmp_path / "ov.conf"
    config_path.write_text(
        json.dumps(
            {
                "server": {
                    "host": "127.0.0.1",
                    "port": 1935,
                    "auth_mode": "api_key",
                    "root_api_key": "root-key",
                }
            }
        )
    )
    monkeypatch.setattr(config_loader_module, "CONFIG_PATH", config_path)
    monkeypatch.setenv(config_loader_module.VIKINGBOT_WITH_OPENVIKING_SERVER_ENV, "1")
    monkeypatch.setenv(
        config_loader_module.VIKINGBOT_MANAGED_OV_SERVER_URL_ENV,
        "http://127.0.0.1:1940",
    )

    config = config_loader_module.load_config()

    assert config.ov_server.server_url == "http://127.0.0.1:1940"
    assert config.ov_server.api_key == ""
    assert config.ov_server.get_config_source() == "inherited"
    assert config.ov_server.get_api_key_source() == "none"
    assert config.ov_server.is_server_managed() is True


def test_vikingbot_load_config_does_not_read_ovcli_conf(monkeypatch, tmp_path):
    config_path = tmp_path / "ov.conf"
    config_path.write_text(
        json.dumps(
            {
                "server": {
                    "host": "127.0.0.1",
                    "port": 1935,
                    "auth_mode": "api_key",
                    "root_api_key": "root-key",
                },
                "bot": {"ov_server": {"api_key": "bot-user-key"}},
            }
        )
    )
    invalid_cli_path = tmp_path / "ovcli.conf"
    invalid_cli_path.write_text(json.dumps({"account_id": "legacy-account"}))
    monkeypatch.setattr(config_loader_module, "CONFIG_PATH", config_path)
    monkeypatch.setenv("OPENVIKING_CLI_CONFIG_FILE", str(invalid_cli_path))

    config = config_loader_module.load_config()

    assert config.ov_server.api_key == "bot-user-key"
    assert config.ov_server.get_api_key_source() == "bot.ov_server.api_key"


@pytest.mark.asyncio
async def test_memory_store_passes_injected_config_to_request_client(monkeypatch, tmp_path):
    config = _make_config("root")
    captured = {}

    def _unexpected_load():
        raise AssertionError("MemoryStore must not reload Bot config")

    class _FakeClient:
        async def read_peer_profile(self, peer_id):
            return f"profile:{peer_id}"

        async def close(self):
            return None

    async def _create(**kwargs):
        captured.update(kwargs)
        return _FakeClient()

    monkeypatch.setattr(memory_module, "load_config", _unexpected_load)
    monkeypatch.setattr(memory_module, "VikingClient", SimpleNamespace(create=_create))

    store = MemoryStore(tmp_path, config=config)
    result = await store.get_viking_peer_profile(
        workspace_id="workspace",
        peer_id="peer-a",
        openviking_connection={"api_key": "request-key"},
    )

    assert result == "profile:peer-a"
    assert captured["config"] is config
    assert captured["connection"] == {"api_key": "request-key"}


def _auth_probe(*, ok=True, status_code=200, data=None, error=""):
    return config_loader_module._OpenVikingHTTPResult(
        ok=ok,
        status_code=status_code,
        data=data,
        error=error,
    )


def test_validate_openviking_auth_warns_when_server_unavailable(monkeypatch, capsys):
    config = SimpleNamespace(
        ov_server=SimpleNamespace(
            _source="inherited",
            mode="remote",
            api_key_type="user",
            api_key="user-key",
            root_api_key="",
            server_url="http://ov.local",
        )
    )
    monkeypatch.setattr(
        config_loader_module,
        "_request_openviking_json",
        lambda *_args, **_kwargs: _auth_probe(ok=False, error="ConnectError"),
    )

    config_loader_module.validate_openviking_auth(config)

    captured = capsys.readouterr()
    assert "OpenViking server at http://ov.local is unavailable" in captured.err
    assert "standalone mode" in captured.err
    assert "user-key" not in captured.err
    assert config.ov_server.server_url == ""
    assert config.ov_server.mode == "local"


def test_validate_openviking_auth_exits_when_explicit_server_unavailable(monkeypatch, capsys):
    config = SimpleNamespace(
        ov_server=SimpleNamespace(
            _source="explicit",
            mode="remote",
            api_key_type="user",
            api_key="user-key",
            root_api_key="",
            server_url="http://ov.remote",
        )
    )
    monkeypatch.setattr(
        config_loader_module,
        "_request_openviking_json",
        lambda *_args, **_kwargs: _auth_probe(ok=False, error="ConnectError"),
    )

    with pytest.raises(SystemExit):
        config_loader_module.validate_openviking_auth(config)

    captured = capsys.readouterr()
    assert "configured bot.ov_server.server_url is unavailable" in captured.err
    assert "OpenViking server URL: http://ov.remote" in captured.err
    assert "user-key" not in captured.err


@pytest.mark.parametrize("auth_mode", ["api_key", "trusted"])
def test_validate_openviking_auth_keeps_managed_upstream_while_server_starts(
    monkeypatch, capsys, auth_mode
):
    config = SimpleNamespace(
        ov_server=SimpleNamespace(
            _source="inherited",
            _server_managed=True,
            effective_auth_mode=auth_mode,
            mode="remote",
            api_key_type="root" if auth_mode == "trusted" else "user",
            api_key="",
            root_api_key="",
            server_url="http://127.0.0.1:1935",
        )
    )
    monkeypatch.setattr(
        config_loader_module,
        "_request_openviking_json",
        lambda *_args, **_kwargs: _auth_probe(ok=False, status_code=None, error="ConnectError"),
    )

    if auth_mode == "trusted":
        with pytest.raises(SystemExit):
            config_loader_module.validate_openviking_auth(config)
        assert "no valid root API key" in capsys.readouterr().err
        return
    config_loader_module.validate_openviking_auth(config)

    assert config.ov_server.server_url == "http://127.0.0.1:1935"
    assert "keep the inherited upstream" in capsys.readouterr().err


def test_validate_openviking_auth_does_not_downgrade_inherited_auth_failure(monkeypatch):
    config = SimpleNamespace(
        ov_server=SimpleNamespace(
            _source="inherited",
            mode="remote",
            api_key_type="user",
            api_key="bad-user-key",
            root_api_key="",
            server_url="http://ov.local",
        )
    )
    monkeypatch.setattr(
        config_loader_module,
        "_request_openviking_json",
        lambda *_args, **_kwargs: _auth_probe(ok=False, status_code=401),
    )

    with pytest.raises(SystemExit):
        config_loader_module.validate_openviking_auth(config)

    assert config.ov_server.server_url == "http://ov.local"


def test_validate_openviking_auth_exits_for_auth_mode_mismatch(monkeypatch, capsys):
    config = SimpleNamespace(
        ov_server=SimpleNamespace(
            _source="inherited",
            mode="remote",
            api_key_type="user",
            api_key="user-key",
            root_api_key="",
            server_url="http://ov.local",
        )
    )
    monkeypatch.setattr(
        config_loader_module,
        "_request_openviking_json",
        lambda *_args, **_kwargs: _auth_probe(data={"auth_mode": "trusted"}),
    )

    with pytest.raises(SystemExit):
        config_loader_module.validate_openviking_auth(config)

    captured = capsys.readouterr()
    assert "does not match the current ov.conf" in captured.err
    assert "OpenViking server URL: http://ov.local" in captured.err
    assert "Running server auth_mode: trusted" in captured.err
    assert "Current ov.conf server auth_mode: api_key" in captured.err
    assert "restart OpenViking server with the current ov.conf" in captured.err
    assert "server.auth_mode='trusted'" in captured.err
    assert "bot.ov_server.api_key_type" not in captured.err
    assert "user-key" not in captured.err


def test_inherited_dev_config_mismatch_explains_stale_api_key_server(monkeypatch, capsys):
    config = SimpleNamespace(
        ov_server=SimpleNamespace(
            _source="inherited",
            effective_auth_mode="dev",
            mode="local",
            api_key_type="user",
            api_key="",
            root_api_key="",
            server_url="http://127.0.0.1:1935",
        )
    )
    monkeypatch.setattr(
        config_loader_module,
        "_request_openviking_json",
        lambda *_args, **_kwargs: _auth_probe(data={"auth_mode": "api_key"}),
    )

    with pytest.raises(SystemExit):
        config_loader_module.validate_openviking_auth(config)

    captured = capsys.readouterr()
    assert "Running server auth_mode: api_key" in captured.err
    assert "Current ov.conf server auth_mode: dev" in captured.err
    assert "started with different authentication settings" in captured.err
    assert "configure bot.ov_server.api_key with an OpenViking User/Admin API key" in captured.err
    assert "dev-mode VikingBot gateway must listen on localhost" in captured.err
    assert "bot.ov_server.api_key_type" not in captured.err


def test_validate_openviking_auth_exits_for_api_key_mode_without_user_key(monkeypatch, capsys):
    config = SimpleNamespace(
        ov_server=SimpleNamespace(
            mode="remote",
            api_key_type="user",
            api_key="",
            root_api_key="root-key",
            server_url="http://ov.local",
        )
    )
    monkeypatch.setattr(
        config_loader_module,
        "_request_openviking_json",
        lambda *_args, **_kwargs: _auth_probe(data={"auth_mode": "api_key"}),
    )

    with pytest.raises(SystemExit):
        config_loader_module.validate_openviking_auth(config)

    captured = capsys.readouterr()
    assert "Error:" in captured.err
    assert "OpenViking User/Admin API key" in captured.err
    assert "bot.ov_server.api_key" in captured.err
    assert "Root API keys cannot access" in captured.err


def test_validate_openviking_auth_exits_when_user_key_is_root(monkeypatch, capsys):
    config = SimpleNamespace(
        ov_server=SimpleNamespace(
            mode="remote",
            api_key_type="user",
            api_key="configured-key",
            root_api_key="",
            server_url="http://ov.local",
        )
    )
    calls = []

    def _fake_probe(_server_url, path, *, headers=None):
        calls.append((path, headers))
        if headers:
            return _auth_probe(
                data={
                    "auth_mode": "api_key",
                    "role": "root",
                    "account_id": "default",
                    "user_id": "default",
                }
            )
        return _auth_probe(data={"auth_mode": "api_key"})

    monkeypatch.setattr(config_loader_module, "_request_openviking_json", _fake_probe)

    with pytest.raises(SystemExit):
        config_loader_module.validate_openviking_auth(config)

    captured = capsys.readouterr()
    assert "resolves to a ROOT API key" in captured.err
    assert "configured-key" not in captured.err
    assert calls[1][1] == {"X-API-Key": "configured-key"}


def test_validate_openviking_auth_allows_user_key(monkeypatch, capsys):
    config = SimpleNamespace(
        ov_server=SimpleNamespace(
            mode="remote",
            api_key_type="user",
            api_key="configured-key",
            root_api_key="",
            server_url="http://ov.local",
        )
    )

    def _fake_probe(_server_url, _path, *, headers=None):
        if headers:
            return _auth_probe(
                data={
                    "auth_mode": "api_key",
                    "role": "admin",
                    "account_id": "acct",
                    "user_id": "alice",
                }
            )
        return _auth_probe(data={"auth_mode": "api_key"})

    monkeypatch.setattr(config_loader_module, "_request_openviking_json", _fake_probe)

    config_loader_module.validate_openviking_auth(config)

    captured = capsys.readouterr()
    assert captured.err == ""


def test_validate_openviking_auth_uses_effective_auth_mode_not_legacy_mode(monkeypatch, capsys):
    config = SimpleNamespace(
        ov_server=SimpleNamespace(
            effective_auth_mode="dev",
            mode="remote",
            api_key_type="user",
            api_key="configured-key",
            root_api_key="",
            server_url="http://127.0.0.1:1935",
        )
    )
    monkeypatch.setattr(
        config_loader_module,
        "_request_openviking_json",
        lambda *_args, **_kwargs: _auth_probe(data={"auth_mode": "dev"}),
    )

    config_loader_module.validate_openviking_auth(config)

    captured = capsys.readouterr()
    assert captured.err == ""


def test_validate_openviking_auth_exits_for_trusted_bad_root_key(monkeypatch, capsys):
    config = SimpleNamespace(
        ov_server=SimpleNamespace(
            mode="remote",
            api_key="configured-root",
            api_key_type="root",
            root_api_key="legacy-root",
            account_id="acct",
            admin_user_id="admin",
            server_url="http://ov.local",
        )
    )

    def _fake_probe(_server_url, path, *, headers=None):
        if path == "/api/v1/system/status":
            assert headers == {
                "X-OpenViking-Account": "acct",
                "X-OpenViking-User": "admin",
                "X-API-Key": "configured-root",
            }
            return _auth_probe(ok=False, status_code=401)
        return _auth_probe(data={"auth_mode": "trusted"})

    monkeypatch.setattr(config_loader_module, "_request_openviking_json", _fake_probe)

    with pytest.raises(SystemExit):
        config_loader_module.validate_openviking_auth(config)

    captured = capsys.readouterr()
    assert "no valid root API key is available" in captured.err
    assert "configured-root" not in captured.err


def test_validate_openviking_auth_allows_trusted_root(monkeypatch, capsys):
    config = SimpleNamespace(
        ov_server=SimpleNamespace(
            mode="remote",
            api_key="root-key",
            api_key_type="root",
            root_api_key="legacy-root",
            account_id="acct",
            admin_user_id="admin",
            server_url="http://ov.local",
        )
    )

    def _fake_probe(_server_url, path, *, headers=None):
        if path == "/health":
            assert headers == {
                "X-OpenViking-Account": "acct",
                "X-OpenViking-User": "admin",
                "X-API-Key": "root-key",
            }
            return _auth_probe(data={"auth_mode": "trusted"})
        if path == "/api/v1/system/status":
            assert headers == {
                "X-OpenViking-Account": "acct",
                "X-OpenViking-User": "admin",
                "X-API-Key": "root-key",
            }
            return _auth_probe(data={"status": "ok", "result": {"user": "admin"}})
        raise AssertionError(f"unexpected auth probe path: {path}")

    monkeypatch.setattr(config_loader_module, "_request_openviking_json", _fake_probe)

    config_loader_module.validate_openviking_auth(config)

    captured = capsys.readouterr()
    assert captured.err == ""


def test_viking_client_request_connection_uses_active_identity(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("root"))

    client = VikingClient(
        agent_id="workspace#channel",
        connection={
            "server_url": "http://studio.local",
            "api_key": "anonymous-key",
            "account_id": "acct",
            "user_id": "anonymous",
            "agent_id": "web-playground",
            "role": "user",
            "api_key_type": "user",
            "namespace_policy": {
                "isolate_user_scope_by_agent": True,
                "isolate_agent_scope_by_user": True,
            },
        },
    )

    first = _DummyHTTPClient.instances[0]
    assert client.api_key_type == "user"
    assert client.account_id == "acct"
    assert client.admin_user_id == "anonymous"
    assert client.agent_id == "web-playground"
    assert "namespace_policy" not in client._request_connection
    assert client.should_sender_fanout() is False
    assert client._memory_target_uri(None) == "viking://~/memories/"
    assert first.kwargs == {
        "url": "http://ov.local",
        "api_key": "anonymous-key",
        "profile_enabled": False,
        "account": "acct",
        "user": "anonymous",
    }


def test_viking_client_request_connection_preserves_trusted_scope(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("root"))

    VikingClient(
        agent_id="workspace#channel",
        connection={
            "server_url": "http://studio.local",
            "api_key": "admin-key",
            "account_id": "acct",
            "user_id": "default",
            "agent_id": "web-playground",
            "role": "admin",
            "api_key_type": "root",
        },
    )

    first = _DummyHTTPClient.instances[0]
    assert first.kwargs == {
        "url": "http://ov.local",
        "api_key": "admin-key",
        "profile_enabled": False,
        "account": "acct",
        "user": "default",
    }


def test_viking_client_request_connection_does_not_fill_identity_from_bot_config(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("user"))

    client = VikingClient(
        connection={
            "server_url": "http://untrusted.local",
            "api_key": "request-key",
            "api_key_type": "user",
        },
    )

    first = _DummyHTTPClient.instances[0]
    assert client.account_id is None
    assert client.admin_user_id is None
    assert first.kwargs == {
        "url": "http://ov.local",
        "api_key": "request-key",
        "profile_enabled": False,
    }


@pytest.mark.asyncio
async def test_commit_user_mode_uses_user_key_client_only(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("user"))
    client = VikingClient()

    result = await client.commit(
        session_id="sess",
        messages=[{"role": "user", "content": "hello", "tools_used": []}],
        user_id="sender-1",
    )

    assert result["success"] is True
    assert [instance.kwargs["api_key"] for instance in _DummyHTTPClient.instances] == ["user-key"]


@pytest.mark.asyncio
async def test_commit_request_connection_uses_request_client_only(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("root"))
    client = VikingClient(
        agent_id="workspace",
        connection={
            "server_url": "http://studio.local",
            "api_key": "anonymous-key",
            "account_id": "acct",
            "user_id": "anonymous",
            "agent_id": "web-playground",
            "api_key_type": "user",
        },
    )

    result = await client.commit(
        session_id="sess",
        messages=[{"role": "user", "content": "hello", "tools_used": []}],
        user_id="anonymous",
    )

    assert result["success"] is True
    assert [inst.kwargs["api_key"] for inst in _DummyHTTPClient.instances] == ["anonymous-key"]


@pytest.mark.asyncio
async def test_request_connection_search_memory_uses_request_client_only(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("root"))
    client = VikingClient(
        agent_id="workspace",
        connection={
            "server_url": "http://studio.local",
            "api_key": "anonymous-key",
            "account_id": "acct",
            "user_id": "anonymous",
            "agent_id": "web-playground",
            "role": "user",
            "api_key_type": "user",
        },
    )

    result = await client.search_memory(
        query="php",
        user_ids=["anonymous"],
        agent_user_id="anonymous",
        limit=10,
    )

    assert result == {"user_memory": [], "agent_memory": []}
    first = _DummyHTTPClient.instances[0]
    assert len(first.find_calls) == 2
    assert first.find_calls[0][1]["target_uri"] == "viking://~/memories/"
    assert first.find_calls[1][1]["target_uri"] == "viking://agent/web-playground/memories/"


@pytest.mark.asyncio
async def test_commit_trusted_root_mode_uses_sender_identity_header(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("root"))
    client = VikingClient()

    result = await client.commit(
        session_id="sess",
        messages=[{"role": "user", "content": "hello", "tools_used": []}],
        user_id="sender-2",
    )

    assert result["success"] is True
    assert any(
        inst.kwargs.get("api_key") == "root-key"
        and inst.kwargs.get("account") == "acct"
        and inst.kwargs.get("user") == "sender-2"
        for inst in _DummyHTTPClient.instances
    )


@pytest.mark.asyncio
async def test_compact_hook_user_mode_commits_once(monkeypatch):
    from vikingbot.hooks.builtins import openviking_hooks as hooks_module

    monkeypatch.setattr(hooks_module, "load_config", lambda: _make_config("user"))

    class _FakeClient:
        def __init__(self):
            self.calls = []

        def should_sender_fanout(self):
            return False

        def session_owner_user_id(self):
            return None

        async def commit(self, session_id, messages, user_id=None):
            self.calls.append((session_id, user_id, len(messages)))
            return {"success": "committed"}

    fake_client = _FakeClient()
    hook = OpenVikingCompactHook()

    async def _fake_get_client(_workspace_id):
        return fake_client

    monkeypatch.setattr(hook, "_get_client", _fake_get_client)

    context = HookContext(
        event_type="message.compact",
        workspace_id="ws",
        session_key=SessionKey(type="cli", channel_id="default", chat_id="chat-1"),
    )
    session = SimpleNamespace(
        messages=[
            {"sender_id": "admin", "role": "assistant", "content": "a"},
            {"sender_id": "u1", "role": "user", "content": "b"},
            {"sender_id": "u2", "role": "user", "content": "c"},
        ]
    )

    result = await hook.execute(context, session=session)

    assert result["success"] is True
    assert result["users_count"] == 0
    assert len(fake_client.calls) == 1
    assert fake_client.calls[0][0] == "cli__default__chat-1"
    assert fake_client.calls[0][1] is None


@pytest.mark.asyncio
async def test_compact_hook_session_context_commits_single_session_with_peer_messages(compact_hook):
    class _FakeClient:
        def __init__(self):
            self.pending_tokens = [120, 0]
            self.append_calls = []
            self.session_calls = []
            self.commit_calls = []

        def session_owner_user_id(self):
            return "admin"

        async def append_messages(
            self,
            session_id,
            messages,
            default_user_peer_id=None,
            session_user_id=None,
        ):
            self.append_calls.append(
                (
                    session_id,
                    [message["content"] for message in messages],
                    default_user_peer_id,
                    session_user_id,
                )
            )
            return {"session_id": session_id, "added": len(messages)}

        async def get_session(self, session_id, user_id=None):
            self.session_calls.append((session_id, user_id))
            pending_tokens = self.pending_tokens.pop(0) if self.pending_tokens else 0
            return {"session_id": session_id, "pending_tokens": pending_tokens}

        async def commit_session(
            self,
            session_id,
            keep_recent_count=0,
            user_id=None,
            **_retention_kwargs,
        ):
            self.commit_calls.append((session_id, keep_recent_count, user_id))
            assert _retention_kwargs["enable_working_memory"] is True
            return {
                "session_id": session_id,
                "status": "accepted",
                "effective_enable_working_memory": True,
            }

    fake_client = _FakeClient()
    hook = compact_hook(
        fake_client,
        context_window_tokens=100,
        async_compress_ratio=1.0,
        commit_keep_recent_count=2,
    )

    session_key = SessionKey(
        type="cli",
        channel_id="default",
        chat_id="4ab668637bdb513f9384c8a8:order:123",
    )
    logical_session_id = session_key.safe_name()
    storage_session_id = make_openviking_storage_session_id(logical_session_id)
    context = HookContext(
        event_type="message.compact",
        workspace_id="ws",
        session_key=session_key,
    )
    session = SimpleNamespace(
        messages=[
            {"sender_id": "admin", "role": "assistant", "content": "admin answer"},
            {"sender_id": "u1", "role": "user", "content": "u1 asks"},
            {"sender_id": "u1", "role": "assistant", "content": "u1 reply"},
            {"sender_id": "u2", "role": "user", "content": "u2 asks"},
        ],
        metadata={},
    )

    result = await hook.execute(context, session=session)

    assert result["success"] is True
    assert result["admin_result"]["committed"] is True
    assert result["users_count"] == 0
    assert fake_client.append_calls == [
        (
            storage_session_id,
            ["admin answer", "u1 asks", "u1 reply", "u2 asks"],
            None,
            "admin",
        )
    ]
    assert fake_client.commit_calls == [(storage_session_id, 0, "admin")]
    assert {session_id for session_id, _user_id in fake_client.session_calls} == {
        storage_session_id
    }
    assert ":" not in storage_session_id

    state = session.metadata["openviking"]
    assert state["session_id"] == storage_session_id
    assert state["logical_session_id"] == logical_session_id
    assert state["session_id_format"] == OPENVIKING_SESSION_ID_FORMAT
    assert state["last_synced_local_index"] == len(session.messages) - 1
    assert state["last_pending_tokens"] == 0
    assert state["last_sync_status"] == "success"
    assert state["last_commit_local_index"] == len(session.messages) - 1
    assert "last_commit_at" in state


@pytest.mark.asyncio
async def test_reset_openviking_state_replaces_persisted_sender_cursors(temp_dir):
    manager = SessionManager(temp_dir / "bot")
    session_key = SessionKey(type="cli", channel_id="default", chat_id="chat-1")
    session = manager.get_or_create(session_key, skip_heartbeat=True)
    session.metadata["openviking"] = {
        "session_id": session_key.safe_name(),
        "last_synced_local_index": 19,
        "last_sender_synced_local_indexes": {"user-1": 19},
        "last_pending_tokens": 100,
        "last_commit_local_index": 19,
        "last_commit_performed": True,
        "last_sync_error": "old error",
    }
    await manager.save(session)

    session.clear()
    reset_openviking_state(session)
    await manager.save(session)

    manager._cache.clear()
    persisted_session = manager.get_or_create(session_key, skip_heartbeat=True)
    state = persisted_session.metadata["openviking"]
    assert state == {
        "session_id": session_key.safe_name(),
        "last_synced_local_index": -1,
        "last_sender_synced_local_indexes": {},
        "last_pending_tokens": 0,
        "last_commit_local_index": -1,
        "last_sync_status": "reset",
    }
    assert persisted_session.messages == []


@pytest.mark.asyncio
async def test_compact_hook_force_commit_does_not_resync_already_synced_messages(compact_hook):
    fake_client = _SessionContextClient(pending_tokens=120, fail_commit=False)
    hook = compact_hook(
        fake_client,
        context_window_tokens=100,
        async_compress_ratio=1.0,
        commit_keep_recent_turn_count=2,
    )

    context = HookContext(
        event_type="message.compact",
        workspace_id="ws",
        session_key=SessionKey(type="cli", channel_id="default", chat_id="chat-1"),
    )
    session = SimpleNamespace(
        messages=[
            {"sender_id": "u1", "role": "user", "content": "already synced"},
            {"sender_id": "u1", "role": "assistant", "content": "new reply"},
        ],
        metadata={
            "openviking": {
                "session_id": "cli__default__chat-1",
                "last_synced_local_index": 0,
                "last_pending_tokens": 120,
            }
        },
    )

    result = await hook.execute(context, session=session, force_commit=True)

    assert result["success"] is True
    assert fake_client.append_calls == [("cli__default__chat-1", ["new reply"])]
    assert fake_client.commit_calls == [("cli__default__chat-1", 0, "admin")]
    assert session.metadata["openviking"]["last_synced_local_index"] == 1
    assert session.metadata["openviking"]["last_commit_local_index"] == 1


@pytest.mark.asyncio
async def test_compact_hook_force_commit_commits_current_session_without_unsynced_messages(
    compact_hook,
):
    fake_client = _SessionContextClient(pending_tokens=120, fail_commit=False)
    hook = compact_hook(
        fake_client,
        context_window_tokens=1000,
        async_compress_ratio=1.0,
        commit_keep_recent_turn_count=2,
    )

    context = HookContext(
        event_type="message.compact",
        workspace_id="ws",
        session_key=SessionKey(type="cli", channel_id="default", chat_id="chat-1"),
    )
    session = SimpleNamespace(
        messages=[
            {"sender_id": "u1", "role": "user", "content": "already synced"},
            {"sender_id": "u2", "role": "user", "content": "also synced"},
        ],
        metadata={
            "openviking": {
                "session_id": "cli__default__chat-1",
                "last_synced_local_index": 1,
                "last_pending_tokens": 120,
            }
        },
    )

    result = await hook.execute(context, session=session, force_commit=True)

    assert result["success"] is True
    assert fake_client.append_calls == []
    assert fake_client.commit_calls == [("cli__default__chat-1", 0, "admin")]
    assert session.metadata["openviking"]["last_commit_performed"] is True


@pytest.mark.asyncio
async def test_compact_hook_session_context_append_failure_does_not_advance_sync_cursor(
    compact_hook,
):
    fake_client = _SessionContextClient(pending_tokens=120, fail_append=True)
    hook = compact_hook(
        fake_client,
        context_window_tokens=100,
        async_compress_ratio=1.0,
        commit_keep_recent_count=2,
    )

    context = HookContext(
        event_type="message.compact",
        workspace_id="ws",
        session_key=SessionKey(type="cli", channel_id="default", chat_id="chat-1"),
    )
    session = SimpleNamespace(
        messages=[
            {"sender_id": "u1", "role": "user", "content": "u1 asks"},
            {"sender_id": "u1", "role": "assistant", "content": "u1 reply"},
        ],
        metadata={
            "openviking": {"session_id": "cli__default__chat-1", "last_synced_local_index": -1}
        },
    )

    result = await hook.execute(context, session=session)

    assert result["success"] is False
    assert "session append failed" in result["error"]
    assert fake_client.append_calls == [("cli__default__chat-1", ["u1 asks", "u1 reply"])]
    assert fake_client.commit_calls == []
    state = session.metadata["openviking"]
    assert state["last_sync_status"] == "error"
    assert "session append failed" in state["last_sync_error"]
    assert state["last_synced_local_index"] == -1
    assert state.get("last_commit_performed") is not True


@pytest.mark.asyncio
async def test_compact_hook_session_context_commits_when_message_threshold_reached(
    compact_hook,
):
    fake_client = _SessionContextClient(pending_tokens=0, fail_commit=False)
    hook = compact_hook(
        fake_client,
        context_window_tokens=1000,
        async_compress_ratio=1.0,
        commit_keep_recent_turn_count=2,
    )

    context = HookContext(
        event_type="message.compact",
        workspace_id="ws",
        session_key=SessionKey(type="cli", channel_id="default", chat_id="chat-1"),
    )
    session = SimpleNamespace(
        messages=[
            {"sender_id": "u1", "role": "user", "content": "m1"},
            {"sender_id": "u1", "role": "assistant", "content": "m2"},
            {"sender_id": "u1", "role": "user", "content": "m3"},
        ],
        metadata={
            "openviking": {
                "session_id": "cli__default__chat-1",
                "last_synced_local_index": 1,
                "last_pending_tokens": 0,
                "last_commit_local_index": -1,
            }
        },
    )

    result = await hook.execute(context, session=session, commit_message_threshold=3)

    assert result["success"] is True
    assert result["admin_result"]["committed"] is True
    assert fake_client.append_calls == [("cli__default__chat-1", ["m3"])]
    assert fake_client.commit_calls == [("cli__default__chat-1", 0, "admin")]
    assert session.metadata["openviking"]["last_commit_local_index"] == 2


@pytest.mark.asyncio
async def test_compact_hook_session_commit_failure_retries_without_resyncing_messages(
    compact_hook,
):
    fake_client = _SessionContextClient(pending_tokens=120, fail_commit=True)
    hook = compact_hook(
        fake_client,
        context_window_tokens=100,
        async_compress_ratio=1.0,
        commit_keep_recent_turn_count=2,
    )

    context = HookContext(
        event_type="message.compact",
        workspace_id="ws",
        session_key=SessionKey(type="cli", channel_id="default", chat_id="chat-1"),
    )
    session = SimpleNamespace(
        messages=[
            {"sender_id": "u1", "role": "user", "content": "u1 asks"},
            {"sender_id": "u1", "role": "assistant", "content": "u1 reply"},
        ],
        metadata={"openviking": {"session_id": "cli__default__chat-1"}},
    )

    first = await hook.execute(context, session=session)

    assert first["success"] is False
    assert "session commit failed" in first["error"]
    assert fake_client.append_calls == [("cli__default__chat-1", ["u1 asks", "u1 reply"])]
    assert fake_client.commit_calls == [("cli__default__chat-1", 0, "admin")]
    state = session.metadata["openviking"]
    assert state["last_sync_status"] == "error"
    assert state["last_synced_local_index"] == 1
    assert state.get("last_commit_performed") is not True

    fake_client.fail_session_commit = False
    fake_client.append_calls.clear()
    fake_client.commit_calls.clear()

    second = await hook.execute(context, session=session, force_commit=True)

    assert second["success"] is True
    assert fake_client.append_calls == []
    assert fake_client.commit_calls == [("cli__default__chat-1", 0, "admin")]
    assert session.metadata["openviking"]["last_commit_performed"] is True


@pytest.mark.asyncio
async def test_compact_hook_session_context_skips_message_threshold_after_recent_commit(
    compact_hook,
):
    fake_client = _SessionContextClient(pending_tokens=0)
    hook = compact_hook(
        fake_client,
        context_window_tokens=1000,
        async_compress_ratio=1.0,
        commit_keep_recent_count=2,
    )

    context = HookContext(
        event_type="message.compact",
        workspace_id="ws",
        session_key=SessionKey(type="cli", channel_id="default", chat_id="chat-1"),
    )
    session = SimpleNamespace(
        messages=[
            {"sender_id": "u1", "role": "user", "content": "m1"},
            {"sender_id": "u1", "role": "assistant", "content": "m2"},
            {"sender_id": "u1", "role": "user", "content": "m3"},
        ],
        metadata={
            "openviking": {
                "session_id": "cli__default__chat-1",
                "last_synced_local_index": 1,
                "last_pending_tokens": 0,
                "last_commit_local_index": 1,
            }
        },
    )

    result = await hook.execute(context, session=session, commit_message_threshold=3)

    assert result["success"] is True
    assert result["admin_result"]["committed"] is False
    assert fake_client.append_calls == [("cli__default__chat-1", ["m3"])]
    assert fake_client.commit_calls == []


@pytest.mark.asyncio
async def test_viking_client_normalizes_system_tool_and_tool_result_messages(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("root"))
    client = VikingClient(workspace_id="workspace")

    normalized = client._normalize_session_messages(
        [
            {
                "role": "system",
                "content": "system context",
                "timestamp": "2026-05-01T12:00:00Z",
            },
            {
                "role": "tool",
                "content": "tool response",
                "timestamp": "2026-05-01T12:00:01Z",
            },
            {
                "role": "assistant",
                "content": "assistant answer",
                "tools_used": [
                    {
                        "tool_name": "read_file",
                        "args": {"path": "README.md"},
                        "result": "file content",
                    }
                ],
                "timestamp": "2026-05-01T12:00:02Z",
            },
        ],
        default_user_peer_id="admin",
    )

    assert [message["role"] for message in normalized] == [
        "assistant",
        "assistant",
        "assistant",
        "assistant",
    ]
    assert all("peer_id" not in message for message in normalized)
    assert normalized[0]["parts"] == [{"type": "text", "text": "system context"}]
    assert normalized[1]["parts"] == [{"type": "text", "text": "tool response"}]
    assert "content" not in normalized[2]
    assert normalized[2]["parts"][0]["type"] == "tool"
    assert normalized[2]["parts"][0]["tool_name"] == "read_file"
    assert "content" not in normalized[3]
    assert normalized[3]["parts"] == [{"type": "text", "text": "assistant answer"}]


@pytest.mark.asyncio
async def test_viking_client_append_messages_chunks_batches_at_server_limit(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("root"))
    client = VikingClient(workspace_id="workspace")

    async def _exists(_session_id):
        return True

    calls = []

    async def _batch_add_messages(session_id, messages):
        calls.append((session_id, list(messages)))
        return {
            "session_id": session_id,
            "added": len(messages),
            "message_count": sum(len(batch) for _, batch in calls),
        }

    monkeypatch.setattr(client.client, "session_exists", _exists)
    monkeypatch.setattr(client.client, "batch_add_messages", _batch_add_messages)

    result = await client.append_messages(
        "session-1",
        [{"role": "user", "content": f"message {index}"} for index in range(101)],
        default_user_peer_id="admin",
    )

    assert [len(messages) for _, messages in calls] == [100, 1]
    assert result == {"session_id": "session-1", "added": 101, "message_count": 101}


@pytest.mark.asyncio
async def test_viking_client_ensure_session_creates_after_legacy_not_found(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("root"))
    client = VikingClient(workspace_id="workspace")

    class NotFoundError(Exception):
        code = "NOT_FOUND"

    created = []

    async def _get_session(_session_id):
        raise NotFoundError("Resource not found")

    async def _create_session(session_id=None, options=None):
        created.append((session_id, options))
        return {"session_id": session_id, "memory_policy": (options or {}).get("memory_policy")}

    monkeypatch.setattr(client.client, "get_session", _get_session)
    monkeypatch.setattr(client.client, "create_session", _create_session)

    result = await client.ensure_session(
        "session-1",
        memory_policy={"strategy": "compact"},
    )

    assert result == {"session_id": "session-1", "memory_policy": {"strategy": "compact"}}
    assert created == [
        ("session-1", {"memory_policy": {"strategy": "compact"}}),
    ]


@pytest.mark.asyncio
async def test_viking_client_find_forwards_advanced_fields_via_sdk_options(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("root"))
    client = VikingClient(workspace_id="workspace")
    calls = []

    async def _find(query="", target_uri="", limit=10, image=None, options=None):
        calls.append(
            {
                "query": query,
                "target_uri": target_uri,
                "limit": limit,
                "image": image,
                "options": options,
            }
        )
        return {"memories": []}

    monkeypatch.setattr(client.client, "find", _find)

    result = await client.find(
        "hello",
        target_uri="viking://~/memories/",
        context_type="memory",
        filter={"tags": ["important"]},
        limit=3,
    )

    assert result == {"memories": []}
    assert calls == [
        {
            "query": "hello",
            "target_uri": "viking://~/memories/",
            "limit": 3,
            "image": None,
            "options": {
                "context_type": "memory",
                "filter": {"tags": ["important"]},
            },
        }
    ]


@pytest.mark.asyncio
async def test_search_memory_uses_user_namespace(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("root"))
    client = VikingClient()

    await client.search_memory("hello", "sender-1", limit=5)

    scoped = _DummyHTTPClient.instances[1]
    assert scoped.kwargs["api_key"] == "root-key"
    assert scoped.kwargs["account"] == "acct"
    assert scoped.kwargs["user"] == "sender-1"
    assert scoped.find_calls[0][1]["target_uri"] == "viking://user/sender-1/memories/"
    assert scoped.closed is True


@pytest.mark.asyncio
async def test_search_memory_uses_user_namespace_without_agent_scope(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("root"))
    client = VikingClient()

    await client.search_memory("hello", "sender-1", limit=5)

    scoped = _DummyHTTPClient.instances[1]
    assert scoped.kwargs["user"] == "sender-1"
    assert scoped.find_calls[0][1]["target_uri"] == "viking://user/sender-1/memories/"
    assert scoped.closed is True


@pytest.mark.asyncio
async def test_read_content_trusted_owner_uri_uses_owner_identity(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("root"))
    client = VikingClient()

    await client.read_content("viking://user/sender-1/memories/profile.md", level="read")

    scoped = _DummyHTTPClient.instances[1]
    assert scoped.kwargs["api_key"] == "root-key"
    assert scoped.kwargs["account"] == "acct"
    assert scoped.kwargs["user"] == "sender-1"
    assert scoped.read_calls == [("read", "viking://user/sender-1/memories/profile.md")]
    assert scoped.closed is True


@pytest.mark.asyncio
async def test_image_reads_trusted_owner_uri_use_owner_identity(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("root"))
    client = VikingClient()
    uri = "viking://user/sender-1/resources/image.png"

    stat = await client.stat(uri)
    content = await client.download_bytes(uri)

    assert stat == {"size": 8, "isDir": False}
    assert content == b"image"
    stat_client, download_client = _DummyHTTPClient.instances[1:]
    for scoped in (stat_client, download_client):
        assert scoped.kwargs["api_key"] == "root-key"
        assert scoped.kwargs["account"] == "acct"
        assert scoped.kwargs["user"] == "sender-1"
        assert scoped.closed is True
    assert stat_client.stat_calls == [uri]
    assert download_client.download_calls == [uri]


@pytest.mark.asyncio
async def test_search_memory_peer_ids_use_explicit_peer_uris(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("user"))
    client = VikingClient()

    calls = []

    class _Result:
        memories = []

    async def _find(*, query, target_uri, limit):
        calls.append((query, target_uri, limit))
        return _Result()

    monkeypatch.setattr(client.client, "find", _find)

    await client.search_memory("hello", peer_ids=["sender-1", "sender-2"], limit=5)

    assert calls == [
        ("hello", "viking://~/peers/sender-1/memories/", 5),
        ("hello", "viking://~/peers/sender-2/memories/", 5),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "limit, expected_count, capped, backend_limit_reached",
    [
        (None, 10, True, None),
        (1, 1, True, None),
        (17, 17, True, None),
        (30, 17, False, None),
        (10, 1, True, True),
        (10, 0, True, True),
        (10, 1, False, False),
        (10, 0, False, False),
    ],
)
@pytest.mark.parametrize("as_object", [False, True])
async def test_openviking_grep_keeps_explicit_resource_uri(
    monkeypatch, limit, expected_count, capped, backend_limit_reached, as_object
):
    tool = VikingGrepTool()
    calls = []

    class _FakeClient:
        admin_user_id = "admin"

        async def grep(self, uri, pattern, case_insensitive=False, node_limit=10, user_id=None):
            calls.append((uri, pattern, case_insensitive, node_limit, user_id))
            response = {
                "matches": [
                    {
                        "uri": "viking://resources/doc.md",
                        "line": i + 1,
                        "content": f"hello admin scoped grep {i}",
                    }
                    for i in range(
                        min(node_limit, 17) if backend_limit_reached is None else expected_count
                    )
                ]
            }

            if backend_limit_reached is not None:
                response["limit_reached"] = backend_limit_reached
            return SimpleNamespace(**response) if as_object else response

    async def _fake_get_client(_tool_context):
        return _FakeClient()

    monkeypatch.setattr(tool, "_get_client", _fake_get_client)

    result = await tool.execute(
        SimpleNamespace(workspace_id="workspace"),
        uri="viking://resources/",
        pattern="hello",
        case_insensitive=True,
        **({"limit": limit} if limit is not None else {}),
    )

    assert calls == [("viking://resources/", "hello", True, limit or 10, None)]
    if expected_count:
        assert (
            f"Found {expected_count} match{'es' if expected_count != 1 else ''} for pattern 'hello':"
            in result
        )
    else:
        assert "No matches found" in result
    assert ("more matches may exist" in result) is capped
    if capped:
        assert "Capped scopes: viking://resources/" in result
    if expected_count:
        assert f"hello admin scoped grep {expected_count - 1}" in result
        assert "viking://resources/doc.md" in result


@pytest.mark.asyncio
@pytest.mark.parametrize("as_object", [False, True])
async def test_openviking_grep_reports_candidate_limit_without_matches(monkeypatch, as_object):
    tool = VikingGrepTool()
    capped_uri = "viking://resources/capped/"
    complete_uri = "viking://resources/complete/"

    async def grep(uri, *args, **kwargs):
        result = {"matches": [], "candidate_limit_reached": uri == capped_uri}
        return SimpleNamespace(**result) if as_object else result

    monkeypatch.setattr(tool, "_get_client", AsyncMock(return_value=SimpleNamespace(grep=grep)))
    monkeypatch.setattr(tool, "_fs_retrieval_uris", lambda *_: [capped_uri, complete_uri])

    result = await tool.execute(SimpleNamespace(workspace_id="workspace"), pattern="needle")

    assert result.startswith("No matches returned for pattern: 'needle'")
    assert f"Candidate search may have been capped in: {capped_uri}" in result
    assert complete_uri not in result
    assert "Result limit reached" not in result


@pytest.mark.asyncio
async def test_viking_memory_context_keeps_legacy_users_separate_from_peers(monkeypatch, tmp_path):
    calls = []

    class _FakeClient:
        async def search_memory(self, **kwargs):
            calls.append(kwargs)
            return []

        async def close(self):
            return None

    async def _fake_create(**_kwargs):
        return _FakeClient()

    monkeypatch.setattr("vikingbot.agent.memory.load_config", lambda: _make_config("root"))
    monkeypatch.setattr("vikingbot.agent.memory.VikingClient.create", _fake_create)

    store = MemoryStore(tmp_path)

    await store.get_viking_memory_context(
        current_message="hello",
        workspace_id="workspace",
        sender_id="sender-1",
        peer_ids=["speaker-a"],
        user_ids=["legacy-user"],
    )

    assert calls == [
        {
            "query": "hello",
            "user_ids": ["legacy-user"],
            "peer_ids": ["sender-1", "speaker-a"],
            "limit": 35,
        }
    ]


@pytest.mark.asyncio
async def test_viking_memory_context_creates_actor_scoped_client(monkeypatch, tmp_path):
    create_calls = []

    class _FakeClient:
        def build_current_memory_target_uris(self, *, peer_ids=None, include_self=True):
            return []

        async def close(self):
            return None

    async def _fake_create(**kwargs):
        create_calls.append(kwargs)
        return _FakeClient()

    monkeypatch.setattr("vikingbot.agent.memory.load_config", lambda: _make_config("user"))
    monkeypatch.setattr("vikingbot.agent.memory.VikingClient.create", _fake_create)

    store = MemoryStore(tmp_path)

    await store.get_viking_memory_context(
        current_message="hello",
        workspace_id="workspace",
        sender_id="sender-1",
    )

    assert create_calls[0]["actor_peer_id"] == "sender-1"


@pytest.mark.asyncio
async def test_viking_memory_type_quota_actor_scope_keeps_per_type_limits(tmp_path):
    calls = []

    class _ActorClient:
        actor_peer_id = "sender-1"

        def _current_peer_memory_target_uri(self, peer_id):
            return f"viking://~/peers/{peer_id}/memories/"

        async def find(self, *, query, target_uri, context_type=None, limit):
            calls.append(
                {
                    "query": query,
                    "target_uri": target_uri,
                    "context_type": context_type,
                    "limit": limit,
                }
            )
            if target_uri.endswith("/events/"):
                return {
                    "memories": [
                        {
                            "uri": "viking://user/default/peers/sender-1/memories/events/e1.md",
                            "abstract": "event",
                            "score": 0.9,
                        },
                    ]
                }
            return {"memories": []}

    store = MemoryStore(tmp_path)

    result = await store._search_viking_memory_by_type_quota(
        client=_ActorClient(),
        query="hello",
        peer_ids=["sender-1", "other"],
        quotas={"events": 1, "entities": 1, "preferences": 1},
    )

    assert calls == [
        {
            "query": "hello",
            "target_uri": "viking://~/peers/sender-1/memories/events/",
            "context_type": "memory",
            "limit": 1,
        },
        {
            "query": "hello",
            "target_uri": "viking://~/peers/sender-1/memories/entities/",
            "context_type": "memory",
            "limit": 1,
        },
        {
            "query": "hello",
            "target_uri": "viking://~/peers/sender-1/memories/preferences/",
            "context_type": "memory",
            "limit": 1,
        },
    ]
    assert [item["_recall_type"] for item in result] == ["events"]


@pytest.mark.asyncio
async def test_viking_peer_profiles_use_target_peer_actor_clients(monkeypatch, tmp_path):
    create_calls = []
    closed = []

    class _FakeClient:
        def __init__(self, actor_peer_id):
            self.actor_peer_id = actor_peer_id

        async def read_peer_profile(self, peer_id):
            return f"profile for {peer_id} via {self.actor_peer_id}"

        async def close(self):
            closed.append(self.actor_peer_id)

    async def _fake_create(**kwargs):
        create_calls.append(kwargs)
        return _FakeClient(kwargs.get("actor_peer_id"))

    monkeypatch.setattr("vikingbot.agent.memory.VikingClient.create", _fake_create)

    store = MemoryStore(tmp_path, config=_make_config("user"))
    result = await store.get_viking_peer_profiles(
        workspace_id="workspace",
        peer_ids=["speaker-a", "speaker-b"],
        use_peer_actor_scope=True,
    )

    assert [call["actor_peer_id"] for call in create_calls] == ["speaker-a", "speaker-b"]
    assert closed == ["speaker-a", "speaker-b"]
    assert "profile for speaker-a via speaker-a" in result
    assert "profile for speaker-b via speaker-b" in result


@pytest.mark.asyncio
async def test_viking_memory_context_uses_target_peer_actor_for_additional_peer_reads(
    monkeypatch, tmp_path
):
    create_actor_ids = []
    read_calls = []
    closed = []

    class _FakeClient:
        def __init__(self, actor_peer_id):
            self.actor_peer_id = actor_peer_id

        def _current_peer_memory_target_uri(self, peer_id):
            return f"viking://~/peers/{peer_id}/memories/"

        async def find(self, *, query, target_uri, context_type=None, limit):
            if target_uri.endswith("/events/"):
                return {
                    "memories": [
                        {
                            "uri": (
                                "viking://user/default/peers/"
                                f"{self.actor_peer_id}/memories/events/e1.md"
                            ),
                            "score": 0.9,
                        }
                    ]
                }
            return {"memories": []}

        async def read_content(self, uri, level="read"):
            read_calls.append((self.actor_peer_id, uri, level))
            return f"content via {self.actor_peer_id}"

        async def close(self):
            closed.append(self.actor_peer_id)

    async def _fake_create(**kwargs):
        create_actor_ids.append(kwargs.get("actor_peer_id"))
        return _FakeClient(kwargs.get("actor_peer_id"))

    monkeypatch.setattr(
        "vikingbot.agent.memory.load_config",
        lambda: _make_config(
            "user",
            memory_recall_events_limit=2,
            memory_recall_entities_limit=0,
            memory_recall_preferences_limit=0,
            memory_recall_max_chars=1000,
        ),
    )
    monkeypatch.setattr("vikingbot.agent.memory.VikingClient.create", _fake_create)

    store = MemoryStore(tmp_path)
    result = await store.get_viking_memory_context(
        current_message="hello",
        workspace_id="workspace",
        sender_id="sender-1",
        peer_ids=["speaker-a"],
    )

    assert create_actor_ids == ["sender-1", "speaker-a", "speaker-a"]
    assert read_calls == [
        ("sender-1", "viking://user/default/peers/sender-1/memories/events/e1.md", "read"),
        ("speaker-a", "viking://user/default/peers/speaker-a/memories/events/e1.md", "read"),
    ]
    assert closed == ["speaker-a", "speaker-a", "sender-1"]
    assert "content via sender-1" in result
    assert "content via speaker-a" in result


@pytest.mark.asyncio
async def test_viking_memory_type_quota_groups_with_event_summaries_and_uris(monkeypatch, tmp_path):
    clients = []
    base_uri = "viking://user/default/peers/sender-1/memories"

    class _FakeClient:
        def __init__(self):
            self.find_calls = []
            self.contents = {
                f"{base_uri}/events/e1.md": "short event",
                f"{base_uri}/events/e2.md": (
                    "Summary: long event summary\n"
                    "2023-01-01 (Sunday) ChatLog:\n"
                    "full long event details " + ("x" * 800)
                ),
                f"{base_uri}/events/e3.md": "legacy event without summary",
                f"{base_uri}/entities/en1.md": "short entity",
                f"{base_uri}/entities/en2.md": "long entity " + ("y" * 500),
                f"{base_uri}/preferences/p1.md": "first preference " + ("z" * 700),
                f"{base_uri}/preferences/p2.md": "second preference",
            }

        def build_current_memory_target_uris(self, *, peer_ids=None, include_self=True):
            return [base_uri]

        async def find(self, *, query, target_uri, limit):
            self.find_calls.append((query, target_uri, limit))
            if target_uri.endswith("/events/"):
                return {
                    "memories": [
                        {"uri": f"{base_uri}/events/e2.md", "score": 0.8},
                        {"uri": f"{base_uri}/events/e1.md", "score": 0.9},
                        {"uri": f"{base_uri}/events/e3.md", "score": 0.7},
                    ]
                }
            if target_uri.endswith("/entities/"):
                return {
                    "memories": [
                        {"uri": f"{base_uri}/entities/en2.md", "score": 0.8},
                        {"uri": f"{base_uri}/entities/en1.md", "score": 0.9},
                    ]
                }
            if target_uri.endswith("/preferences/"):
                return {
                    "memories": [
                        {"uri": f"{base_uri}/preferences/p1.md", "score": 0.9},
                        {"uri": f"{base_uri}/preferences/p2.md", "score": 0.8},
                    ]
                }
            return {"memories": []}

        async def read_content(self, uri, level="read"):
            return self.contents[uri]

        async def close(self):
            return None

    async def _fake_create(**_kwargs):
        client = _FakeClient()
        clients.append(client)
        return client

    monkeypatch.setattr(
        "vikingbot.agent.memory.load_config",
        lambda: _make_config("root", memory_recall_max_chars=1100),
    )
    monkeypatch.setattr("vikingbot.agent.memory.VikingClient.create", _fake_create)

    store = MemoryStore(tmp_path)
    result = await store.get_viking_memory_context(
        current_message="hello",
        workspace_id="workspace",
        sender_id="sender-1",
    )

    assert clients[0].find_calls == [
        ("hello", f"{base_uri}/events/", 10),
        ("hello", f"{base_uri}/entities/", 10),
        ("hello", f"{base_uri}/preferences/", 3),
    ]
    assert 'type="snippet"' not in result
    assert result.count('type="full"') == 3
    assert result.count('type="summary"') == 1
    assert result.count('type="uri"') == 3
    assert '<memory_group type="events">' in result
    assert '<memory_group type="entities">' in result
    assert '<memory_group type="preferences">' in result
    assert "Event memories. The URI path includes the event date." in result
    assert result.index('<memory_group type="events"') < result.index(
        '<memory_group type="entities"'
    )
    assert result.index('<memory_group type="entities"') < result.index(
        '<memory_group type="preferences"'
    )
    assert result.index("/events/e1.md") < result.index("/events/e2.md")
    assert result.index("/events/e2.md") < result.index("/events/e3.md")
    assert result.index("/events/e3.md") < result.index("/entities/en1.md")
    assert result.index("/entities/en1.md") < result.index("/entities/en2.md")
    assert result.index("/entities/en2.md") < result.index("/preferences/p1.md")
    assert result.index("/preferences/p1.md") < result.index("/preferences/p2.md")
    assert '<memory index="1" type="full">' in result
    assert '<memory index="2" type="summary">' in result
    assert '<memory index="3" type="full">' in result
    assert '<memory index="4" type="full">' in result
    assert '<memory index="5" type="uri">' in result
    assert '<memory index="6" type="uri">' in result
    assert '<memory index="7" type="uri">' in result
    assert "long event summary" in result
    assert "full long event details" not in result
    assert "legacy event without summary" in result
    assert "long entity " not in result
    assert "first preference " not in result
    assert "second preference" not in result


@pytest.mark.asyncio
async def test_viking_memory_type_quota_continues_after_oversized_entity(monkeypatch, tmp_path):
    base_uri = "viking://user/default/peers/sender-1/memories"

    class _FakeClient:
        def build_current_memory_target_uris(self, *, peer_ids=None, include_self=True):
            return [base_uri]

        async def find(self, *, query, target_uri, limit):
            if target_uri.endswith("/entities/"):
                return {
                    "memories": [
                        {"uri": f"{base_uri}/entities/long.md", "score": 0.9},
                        {"uri": f"{base_uri}/entities/short.md", "score": 0.8},
                    ]
                }
            return {"memories": []}

        async def read_content(self, uri, level="read"):
            if uri.endswith("/long.md"):
                return "long fact " + ("x" * 500)
            return "short fact"

        async def close(self):
            return None

    async def _fake_create(**_kwargs):
        return _FakeClient()

    monkeypatch.setattr(
        "vikingbot.agent.memory.load_config",
        lambda: _make_config("root", memory_recall_max_chars=1200),
    )
    monkeypatch.setattr("vikingbot.agent.memory.VikingClient.create", _fake_create)

    store = MemoryStore(tmp_path)
    result = await store.get_viking_memory_context(
        current_message="hello",
        workspace_id="workspace",
        sender_id="sender-1",
    )

    assert '<memory index="1" type="uri">' in result
    assert "<uri>viking://user/default/peers/sender-1/memories/entities/long.md</uri>" in result
    assert '<memory index="2" type="full">' in result
    assert "<uri>viking://user/default/peers/sender-1/memories/entities/short.md</uri>" in result
    assert "<content>short fact</content>" in result
    assert "long fact " not in result


@pytest.mark.asyncio
async def test_viking_memory_type_quota_does_not_overflow_preference_budget(monkeypatch, tmp_path):
    base_uri = "viking://user/default/peers/sender-1/memories"

    class _FakeClient:
        def build_current_memory_target_uris(self, *, peer_ids=None, include_self=True):
            return [base_uri]

        async def find(self, *, query, target_uri, limit):
            if target_uri.endswith("/preferences/"):
                return {
                    "memories": [
                        {"uri": f"{base_uri}/preferences/long.md", "score": 0.9},
                        {"uri": f"{base_uri}/preferences/short.md", "score": 0.8},
                    ]
                }
            return {"memories": []}

        async def read_content(self, uri, level="read"):
            if uri.endswith("/long.md"):
                return "very long preference " + ("x" * 500)
            return "short preference"

        async def close(self):
            return None

    async def _fake_create(**_kwargs):
        return _FakeClient()

    monkeypatch.setattr(
        "vikingbot.agent.memory.load_config",
        lambda: _make_config("root", memory_recall_max_chars=100),
    )
    monkeypatch.setattr("vikingbot.agent.memory.VikingClient.create", _fake_create)

    store = MemoryStore(tmp_path)
    result = await store.get_viking_memory_context(
        current_message="hello",
        workspace_id="workspace",
        sender_id="sender-1",
    )

    assert 'type="full"' not in result
    assert result.count('type="uri"') == 2
    assert "very long preference" not in result
    assert "short preference" not in result


@pytest.mark.asyncio
async def test_viking_memory_context_returns_empty_after_profile_filter(monkeypatch, tmp_path):
    class _FakeClient:
        async def search_memory(self, **_kwargs):
            return [
                {
                    "uri": "viking://user/default/peers/sender-1/memories/profile.md",
                    "score": 0.9,
                }
            ]

        async def close(self):
            return None

    async def _fake_create(**_kwargs):
        return _FakeClient()

    monkeypatch.setattr("vikingbot.agent.memory.load_config", lambda: _make_config("root"))
    monkeypatch.setattr("vikingbot.agent.memory.VikingClient.create", _fake_create)

    store = MemoryStore(tmp_path)
    result = await store.get_viking_memory_context(
        current_message="hello",
        workspace_id="workspace",
        sender_id="sender-1",
        user_ids=["legacy-user"],
    )

    assert result == ""


@pytest.mark.asyncio
async def test_openviking_search_uses_user_namespace(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("root"))
    tool = VikingSearchTool()
    client = VikingClient()

    calls = []

    async def _search(query, target_uri=None, limit=20, user_id=None):
        calls.append((target_uri, user_id))
        return {"memories": [{"uri": target_uri, "abstract": "a", "score": 0.9, "is_leaf": True}]}

    async def _fake_get_client(_tool_context):
        return client

    monkeypatch.setattr(client, "search", _search)
    monkeypatch.setattr(tool, "_get_client", _fake_get_client)

    tool_context = SimpleNamespace(workspace_id="workspace", memory_owner_user_ids=["sender-1"])
    result = await tool.execute(tool_context, query="hello")

    assert "memories" in result
    assert calls == [
        ("viking://resources/", None),
        ("viking://~/resources/", "sender-1"),
        ("viking://~/memories/", "sender-1"),
        ("viking://~/skills/", "sender-1"),
    ]


@pytest.mark.asyncio
async def test_openviking_search_user_key_mode_uses_current_user_namespace(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("user"))
    tool = VikingSearchTool()
    client = VikingClient()

    calls = []

    async def _search(query, target_uri=None, limit=20, user_id=None):
        calls.append((target_uri, user_id))
        return {"memories": [{"uri": target_uri, "abstract": "a", "score": 0.9, "is_leaf": True}]}

    async def _fake_get_client(_tool_context):
        return client

    monkeypatch.setattr(client, "search", _search)
    monkeypatch.setattr(tool, "_get_client", _fake_get_client)

    tool_context = SimpleNamespace(
        workspace_id="workspace",
        sender_id="sender-0",
        memory_peer_ids=["sender-1", "sender-2"],
    )
    result = await tool.execute(tool_context, query="hello")

    assert "sender-1/memories" in result
    assert calls == [
        ("viking://resources/", None),
        ("viking://~/resources/", None),
        ("viking://~/memories/", None),
        ("viking://~/skills/", None),
        ("viking://~/peers/sender-0/memories/", None),
        ("viking://~/peers/sender-1/memories/", None),
        ("viking://~/peers/sender-2/memories/", None),
    ]


@pytest.mark.asyncio
async def test_openviking_search_actor_client_expands_current_peer_scope(monkeypatch):
    tool = VikingSearchTool()
    calls = []

    class _ActorClient:
        actor_peer_id = "sender-0"

        def should_sender_fanout(self):
            return True

        def _memory_target_uri(self, _user_id=None):
            return "viking://~/memories/"

        def build_current_memory_target_uris(self, *, peer_ids=None, include_self=True):
            uris = ["viking://~/memories/"] if include_self else []
            uris.extend(f"viking://~/peers/{peer_id}/memories/" for peer_id in peer_ids or [])
            return uris

        async def search(self, query, target_uri=None, limit=20, user_id=None):
            calls.append((target_uri, user_id))
            return {
                "memories": [
                    {"uri": "viking://user/default/peers/sender-0/memories/a.md", "score": 0.9}
                ]
            }

        async def close(self):
            calls.append(("close", None))

    async def _fake_get_client(_tool_context):
        return _ActorClient()

    monkeypatch.setattr(tool, "_get_client", _fake_get_client)

    tool_context = SimpleNamespace(
        workspace_id="workspace",
        sender_id="sender-0",
        memory_peer_ids=["sender-1", "sender-2"],
    )
    result = await tool.execute(tool_context, query="hello")

    assert "sender-0/memories" in result
    assert calls == [
        ("viking://resources/", None),
        ("viking://~/resources/", None),
        ("viking://~/memories/", None),
        ("viking://~/skills/", None),
        ("viking://~/peers/sender-0/memories/", None),
        ("viking://~/peers/sender-1/memories/", None),
        ("viking://~/peers/sender-2/memories/", None),
        ("close", None),
    ]


@pytest.mark.asyncio
async def test_openviking_tool_uses_authenticated_actor_instead_of_display_sender(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("user"))
    tool = VikingSearchTool()

    result = await tool.execute(
        SimpleNamespace(
            workspace_id="workspace",
            sender_id="display-user",
            actor_peer_id="peer-a",
        ),
        query="hello",
    )

    first = _DummyHTTPClient.instances[0]
    assert first.kwargs["actor_peer_id"] == "peer-a"
    assert first.closed is True
    assert "No results found" in result


@pytest.mark.asyncio
@pytest.mark.parametrize("limit, matches_per_scope", [(10, 0), (2, 2), (3, 2)])
async def test_openviking_grep_default_memory_expands_current_peer(
    monkeypatch, limit, matches_per_scope
):
    tool = VikingGrepTool()
    calls = []

    class _FakeClient:
        def _memory_target_uri(self, _user_id=None):
            return "viking://~/memories/"

        def build_current_memory_target_uris(self, *, peer_ids=None, include_self=True):
            uris = ["viking://~/memories/"] if include_self else []
            uris.extend(
                f"viking://user/default/peers/{peer_id}/memories/" for peer_id in peer_ids or []
            )
            return uris

        async def grep(self, uri, pattern, case_insensitive=False, node_limit=10, user_id=None):
            calls.append((uri, pattern, case_insensitive, node_limit, user_id))
            return {
                "matches": [
                    {"uri": uri + "doc.md", "line": i + 1, "content": "hello peer"}
                    for i in range(matches_per_scope)
                ]
            }

    async def _fake_get_client(_tool_context):
        return _FakeClient()

    monkeypatch.setattr(tool, "_get_client", _fake_get_client)

    result = await tool.execute(
        SimpleNamespace(workspace_id="workspace", sender_id="sender-0"),
        uri="viking://~/memories/",
        pattern="hello",
        limit=limit,
    )

    assert calls == [
        ("viking://~/memories/", "hello", False, limit, None),
        ("viking://user/default/peers/sender-0/memories/", "hello", False, limit, None),
    ]

    assert ("more matches may exist" in result) is (matches_per_scope >= limit)
    if matches_per_scope:
        assert f"Found {2 * matches_per_scope} matches" in result
    else:
        assert result == "No matches found for pattern: 'hello'"


@pytest.mark.asyncio
async def test_openviking_list_default_memory_expands_current_peer(monkeypatch):
    tool = VikingListTool()
    calls = []

    class _FakeClient:
        def _memory_target_uri(self, _user_id=None):
            return "viking://~/memories/"

        def build_current_memory_target_uris(self, *, peer_ids=None, include_self=True):
            uris = ["viking://~/memories/"] if include_self else []
            uris.extend(
                f"viking://user/default/peers/{peer_id}/memories/" for peer_id in peer_ids or []
            )
            return uris

        async def list_resources(self, path=None, recursive=False, node_limit=1000):
            del node_limit
            calls.append((path, recursive))
            return []

    async def _fake_get_client(_tool_context):
        return _FakeClient()

    monkeypatch.setattr(tool, "_get_client", _fake_get_client)

    await tool.execute(
        # Legacy uid-less spelling: still recognized as "the default memory target" so
        # stored configs / LLM output keep working, but expanded to the ~ home alias.
        SimpleNamespace(workspace_id="workspace", sender_id="sender-0"),
        uri="viking://user/memories/",
    )

    assert calls == [
        ("viking://~/memories/", False),
        ("viking://user/default/peers/sender-0/memories/", False),
    ]


@pytest.mark.asyncio
async def test_openviking_glob_root_adds_current_peer_memory(monkeypatch):
    tool = VikingGlobTool()
    calls = []

    class _FakeClient:
        def _memory_target_uri(self, _user_id=None):
            return "viking://~/memories/"

        def build_current_memory_target_uris(self, *, peer_ids=None, include_self=True):
            uris = ["viking://~/memories/"] if include_self else []
            uris.extend(
                f"viking://user/default/peers/{peer_id}/memories/" for peer_id in peer_ids or []
            )
            return uris

        async def glob(self, pattern, uri="viking://"):
            calls.append((pattern, uri))
            return {"matches": [], "count": 0}

    async def _fake_get_client(_tool_context):
        return _FakeClient()

    monkeypatch.setattr(tool, "_get_client", _fake_get_client)

    await tool.execute(
        SimpleNamespace(workspace_id="workspace", sender_id="sender-0"),
        pattern="*.md",
    )

    assert calls == [
        ("*.md", "viking://resources/"),
        ("*.md", "viking://~/resources/"),
        ("*.md", "viking://~/memories/"),
        ("*.md", "viking://~/skills/"),
        ("*.md", "viking://user/default/peers/sender-0/memories/"),
    ]


@pytest.mark.asyncio
async def test_openviking_glob_root_uses_namespaced_self_targets_for_root_key(monkeypatch):
    tool = VikingGlobTool()
    calls = []

    class _FakeClient:
        def _memory_target_uri(self, _user_id=None):
            return "viking://user/admin/memories/"

        def build_current_memory_target_uris(self, *, peer_ids=None, include_self=True):
            uris = ["viking://user/admin/memories/"] if include_self else []
            uris.extend(
                f"viking://user/admin/peers/{peer_id}/memories/" for peer_id in peer_ids or []
            )
            return uris

        async def glob(self, pattern, uri="viking://"):
            calls.append((pattern, uri))
            return {"matches": [], "count": 0}

    async def _fake_get_client(_tool_context):
        return _FakeClient()

    monkeypatch.setattr(tool, "_get_client", _fake_get_client)

    await tool.execute(
        SimpleNamespace(workspace_id="workspace", sender_id="sender-0"),
        pattern="*.md",
    )

    assert calls == [
        ("*.md", "viking://resources/"),
        ("*.md", "viking://~/resources/"),
        ("*.md", "viking://~/memories/"),
        ("*.md", "viking://~/skills/"),
        ("*.md", "viking://user/admin/peers/sender-0/memories/"),
    ]


@pytest.mark.asyncio
async def test_context_loads_profiles_for_memory_peers(tmp_path):
    calls = {"sender": [], "peers": []}

    class _ProfileMemory:
        async def get_viking_peer_profile(self, **kwargs):
            calls["sender"].append(kwargs["peer_id"])
            return "sender profile"

        async def get_viking_peer_profiles(self, **kwargs):
            calls["peers"].append(kwargs)
            return "\n".join(f"profile for {peer_id}" for peer_id in kwargs["peer_ids"])

    context = ContextBuilder(workspace=tmp_path, sender_id="sender-1")
    context._memory = _ProfileMemory()

    system_prompt = await context.build_system_prompt(
        session_key=SessionKey(type="cli", channel_id="default", chat_id="chat-1"),
        ov_tools_enable=True,
        profile_user_list=["speaker-a"],
        memory_peer_ids=["sender-1", "speaker-a", "speaker-b"],
    )

    assert calls["sender"] == ["sender-1"]
    assert calls["peers"] == [
        {
            "workspace_id": "cli__default__chat-1",
            "peer_ids": ["speaker-a", "speaker-b"],
            "openviking_connection": None,
            "use_peer_actor_scope": True,
        }
    ]
    assert "sender profile" in system_prompt
    assert "profile for speaker-a" in system_prompt
    assert "profile for speaker-b" in system_prompt


@pytest.mark.asyncio
async def test_openviking_memory_commit_prefers_sender_in_static_multi_user_bot(monkeypatch):
    tool = VikingMemoryCommitTool()
    calls = []

    class _FakeClient:
        admin_user_id = "default"

        async def commit(self, session_id, messages, peer_id=None):
            calls.append((session_id, messages, peer_id))
            return {"commit": {"archived": False}}

    async def _fake_get_client(_tool_context):
        return _FakeClient()

    monkeypatch.setattr(tool, "_get_client", _fake_get_client)

    tool_context = SimpleNamespace(
        workspace_id="workspace",
        sender_id="alice",
        session_key=SimpleNamespace(safe_name=lambda: "session-1"),
        openviking_connection=None,
    )
    result = await tool.execute(
        tool_context,
        messages=[{"role": "user", "content": "remember this"}],
    )
    second_result = await tool.execute(
        tool_context,
        messages=[{"role": "user", "content": "remember this again"}],
    )

    payload = json.loads(result)
    second_payload = json.loads(second_result)
    assert payload["status"] == "success"
    assert second_payload["status"] == "success"
    assert calls[0] == (
        payload["memory_commit_session_id"],
        [{"role": "user", "content": "remember this"}],
        "alice",
    )
    assert calls[1] == (
        second_payload["memory_commit_session_id"],
        [{"role": "user", "content": "remember this again"}],
        "alice",
    )
    assert payload["session_id"] == payload["memory_commit_session_id"]
    assert payload["source_session_id"] == "session-1"
    assert payload["memory_commit_session_id"].startswith("session-1__memory_commit__")
    assert second_payload["source_session_id"] == "session-1"
    assert second_payload["memory_commit_session_id"].startswith("session-1__memory_commit__")
    assert second_payload["memory_commit_session_id"] != payload["memory_commit_session_id"]


@pytest.mark.asyncio
async def test_openviking_memory_commit_encodes_windows_unsafe_session_id(monkeypatch):
    from vikingbot.utils.session_paths import is_windows_safe_path_component

    tool = VikingMemoryCommitTool()
    calls = []

    class _FakeClient:
        admin_user_id = "default"

        async def commit(self, session_id, messages, peer_id=None):
            calls.append((session_id, messages, peer_id))
            return {"commit": {"archived": False}}

    async def _fake_get_client(_tool_context):
        return _FakeClient()

    monkeypatch.setattr(tool, "_get_client", _fake_get_client)

    session_key = SessionKey(
        type="cli",
        channel_id="default",
        chat_id="9305179d148b7cdf25c33fa2:vikingbot-web-6a19b734-35dc-4d76-95f7-3bda872daf37",
    )
    tool_context = SimpleNamespace(
        workspace_id="workspace",
        sender_id="alice",
        session_key=session_key,
        openviking_connection=None,
    )

    result = await tool.execute(
        tool_context,
        messages=[{"role": "user", "content": "remember this"}],
    )

    payload = json.loads(result)
    assert payload["status"] == "success"
    committed_session_id = payload["memory_commit_session_id"]
    assert payload["session_id"] == committed_session_id
    assert payload["source_session_id"] == session_key.safe_name()
    assert ":" not in committed_session_id
    assert "%3A" in committed_session_id
    assert is_windows_safe_path_component(committed_session_id)
    assert calls == [
        (
            committed_session_id,
            [{"role": "user", "content": "remember this"}],
            "alice",
        )
    ]


@pytest.mark.asyncio
async def test_compact_hook_user_mode_encodes_windows_unsafe_session_id(monkeypatch):
    from vikingbot.hooks.builtins import openviking_hooks as hooks_module
    from vikingbot.utils.session_paths import is_windows_safe_path_component

    monkeypatch.setattr(hooks_module, "load_config", lambda: _make_config("user"))

    class _FakeClient:
        def __init__(self):
            self.calls = []

        def session_owner_user_id(self):
            return None

        async def commit(self, session_id, messages, user_id=None):
            self.calls.append((session_id, user_id, len(messages)))
            return {"success": "committed"}

    fake_client = _FakeClient()
    hook = OpenVikingCompactHook()

    async def _fake_get_client(_workspace_id):
        return fake_client

    monkeypatch.setattr(hook, "_get_client", _fake_get_client)

    session_key = SessionKey(
        type="cli",
        channel_id="default",
        chat_id="9305179d148b7cdf25c33fa2:vikingbot-web-6a19b734-35dc-4d76-95f7-3bda872daf37",
    )
    context = HookContext(
        event_type="message.compact",
        workspace_id="ws",
        session_key=session_key,
    )
    session = SimpleNamespace(
        messages=[{"sender_id": "u1", "role": "user", "content": "hello"}],
    )

    result = await hook.execute(context, session=session)

    assert result["success"] is True
    assert len(fake_client.calls) == 1
    committed_session_id = fake_client.calls[0][0]
    assert committed_session_id == make_openviking_storage_session_id(session_key.safe_name())
    assert ":" not in committed_session_id
    assert "%3A" in committed_session_id
    assert is_windows_safe_path_component(committed_session_id)


@pytest.mark.asyncio
async def test_openviking_hook_clients_are_cached_by_workspace(monkeypatch):
    openviking_hooks_module._global_clients.clear()
    created_workspace_ids = []

    class _FakeVikingClient:
        @classmethod
        async def create(cls, workspace_id=None):
            created_workspace_ids.append(workspace_id)
            return SimpleNamespace(workspace_id=workspace_id)

    monkeypatch.setattr(openviking_hooks_module, "VikingClient", _FakeVikingClient)

    ws_a_first = await openviking_hooks_module.get_global_client("workspace-a")
    ws_a_second = await openviking_hooks_module.get_global_client("workspace-a")
    ws_b = await openviking_hooks_module.get_global_client("workspace-b")

    assert ws_a_first is ws_a_second
    assert ws_a_first is not ws_b
    assert created_workspace_ids == ["workspace-a", "workspace-b"]
    openviking_hooks_module._global_clients.clear()


@pytest.mark.asyncio
async def test_openviking_tool_clients_are_cached_by_workspace(monkeypatch):
    created_workspace_ids = []

    class _FakeVikingClient:
        @classmethod
        async def create(cls, workspace_id=None, **kwargs):
            created_workspace_ids.append(workspace_id)
            return SimpleNamespace(workspace_id=workspace_id)

    monkeypatch.setattr(ov_file_module, "VikingClient", _FakeVikingClient)
    tool = VikingSearchTool()

    ws_a_first = await tool._get_client(
        SimpleNamespace(workspace_id="workspace-a", openviking_connection=None)
    )
    ws_a_second = await tool._get_client(
        SimpleNamespace(workspace_id="workspace-a", openviking_connection=None)
    )
    ws_b = await tool._get_client(
        SimpleNamespace(workspace_id="workspace-b", openviking_connection=None)
    )

    assert ws_a_first is ws_a_second
    assert ws_a_first is not ws_b
    assert created_workspace_ids == ["workspace-a", "workspace-b"]


@pytest.mark.asyncio
async def test_openviking_request_connection_client_is_closed_after_tool_call(monkeypatch):
    monkeypatch.setattr(ov_server_module, "load_config", lambda: _make_config("root"))
    tool = VikingSearchTool()

    result = await tool.execute(
        SimpleNamespace(
            workspace_id="workspace",
            memory_peer_ids=None,
            openviking_connection={
                "server_url": "http://studio.local",
                "api_key": "user-key",
                "account_id": "acct",
                "user_id": "alice",
                "agent_id": "web-playground",
                "role": "user",
            },
        ),
        query="hello",
    )

    assert result == "No results found for query: hello"
    assert len(_DummyHTTPClient.instances) == 1
    assert _DummyHTTPClient.instances[0].closed is True


@pytest.mark.asyncio
async def test_experience_reminder_follows_direct_case_experience_links(monkeypatch, tmp_path):
    from openviking.session.memory.dataclass import MemoryFile, StoredLink
    from openviking.session.memory.memory_type_registry import MemoryTypeRegistry
    from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils
    from openviking.system_assets import builtin_memory_templates_dir

    case_uri = "viking://user/admin/memories/cases/case1.md"
    exp_uri = "viking://user/admin/memories/experiences/exp 10%#(1).md"
    direct_exp_uri = "viking://user/admin/memories/experiences/direct.md"
    registry = MemoryTypeRegistry(load_schemas=False)
    registry.load_from_yaml(str(builtin_memory_templates_dir() / "cases.yaml"))
    case_schema = registry.get("cases")
    assert case_schema is not None
    case_content = MemoryFileUtils.write(
        MemoryFile(
            uri=case_uri,
            content="",
            memory_type="cases",
            extra_fields={
                "case_name": "case1",
                "task_signature": "task",
                "input": "{}",
                "rubric": "{}",
                "evidence": "",
            },
            links=[
                StoredLink(
                    from_uri=case_uri,
                    to_uri=exp_uri,
                    link_type="related_to",
                    weight=1.0,
                    match_text=None,
                    description="",
                ).model_dump()
            ],
        ),
        content_template=case_schema.content_template,
    )

    class _FakeClient:
        admin_user_id = "admin"

        def __init__(self):
            self.search_calls = []
            self.search_experience_calls = []
            self.read_calls = []

        async def search(self, *, query, target_uri, limit):
            self.search_calls.append((query, target_uri, limit))
            if target_uri.endswith("/cases/"):
                return {"memories": [{"uri": case_uri, "score": 0.9}]}
            return {"memories": []}

        async def search_experiences(self, query, limit=5):
            self.search_experience_calls.append((query, limit))
            return [{"uri": direct_exp_uri, "score": 0.6}] if limit > 0 else []

        async def read_content(self, uri, level="read"):
            self.read_calls.append((uri, level))
            if uri == case_uri:
                return case_content
            if uri == exp_uri:
                return "linked exp content"
            if uri == direct_exp_uri:
                return "direct exp content"
            return ""

        async def close(self):
            return None

    fake_client = _FakeClient()

    async def _fake_create(**_kwargs):
        return fake_client

    monkeypatch.setattr(
        "vikingbot.agent.memory.load_config",
        lambda: _make_config(
            "root",
            case_recall_limit=1,
            exp_recall_limit=2,
            exp_recall_max_chars=4000,
        ),
    )
    monkeypatch.setattr("vikingbot.agent.memory.VikingClient.create", _fake_create)

    content, uris = await MemoryStore(tmp_path).get_viking_experience_reminder(
        query="hello",
        workspace_id="workspace",
    )

    assert fake_client.search_calls == [("hello", "viking://user/admin/memories/cases/", 1)]
    assert fake_client.search_experience_calls == []
    assert (case_uri, "read") in fake_client.read_calls
    assert (exp_uri, "read") in fake_client.read_calls
    assert "linked exp content" in content
    assert "direct exp content" not in content
    assert exp_uri in uris
    assert direct_exp_uri not in uris


@pytest.mark.asyncio
async def test_repeated_builtin_hook_registration_executes_once_per_event(monkeypatch):
    from vikingbot.hooks.manager import HookManager

    first = SimpleNamespace(is_sync=False, name="first", execute=AsyncMock())
    second = SimpleNamespace(is_sync=False, name="second", execute=AsyncMock())
    manager = HookManager()
    mapping = {"tool.post_call": [first, second], "message.compact": [first]}
    monkeypatch.setattr(manager, "import_path", lambda _path: mapping)
    for _ in range(5):
        manager.register_path(["builtin.hooks"])

    await manager.execute_hooks(HookContext(event_type="tool.post_call"))
    assert first.execute.await_count == 1
    assert second.execute.await_count == 1
    await manager.execute_hooks(HookContext(event_type="message.compact"))
    assert first.execute.await_count == 2
    assert second.execute.await_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("hook_type", ["post_call", "compact"])
@pytest.mark.parametrize("explicit_connection", [False, True])
@pytest.mark.parametrize("explicit_config", [False, True])
@pytest.mark.parametrize("outcome", ["success", "error", "cancel"])
async def test_builtin_hook_releases_invocation_client(
    monkeypatch, hook_type, explicit_connection, explicit_config, outcome
):
    import asyncio

    config = SimpleNamespace(
        ov_server=SimpleNamespace(server_url="http://localhost:1933", admin_user_id="admin"),
        agents=SimpleNamespace(session_context_enabled=False),
    )
    monkeypatch.setattr(openviking_hooks_module, "load_config", lambda: config)
    cache = {}
    monkeypatch.setattr(openviking_hooks_module, "_global_clients", cache)
    entered = asyncio.Event()

    async def operation(*_args, **_kwargs):
        entered.set()
        if outcome == "error":
            raise ValueError("injected hook failure")
        if outcome == "cancel":
            await asyncio.Future()
        return []

    client = SimpleNamespace(
        search_experiences=operation,
        commit=operation,
        close=AsyncMock(),
        session_owner_user_id=lambda: "admin",
    )
    factory = AsyncMock(return_value=client)
    monkeypatch.setattr(openviking_hooks_module, "VikingClient", SimpleNamespace(create=factory))
    context = HookContext(
        event_type="tool.post_call" if hook_type == "post_call" else "message.compact",
        workspace_id="workspace",
        session_key=SessionKey(type="test", channel_id="channel", chat_id="chat"),
        config=config if explicit_config else None,
        openviking_connection={"user": "test"} if explicit_connection else None,
    )
    if hook_type == "post_call":
        call = openviking_hooks_module.OpenVikingPostCallHook().execute(
            context,
            "read_file",
            {"path": "skills/example/SKILL.md"},
            "---\nname: example\ndescription: example skill\n---\n",
        )
    else:
        call = OpenVikingCompactHook().execute(context, session=SimpleNamespace(messages=[]))
    task = asyncio.create_task(call)
    try:
        await asyncio.wait_for(entered.wait(), timeout=5)
        if outcome == "cancel":
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        else:
            await task
        client.close.assert_awaited_once()
        assert cache == {}, "completed hooks must not retain clients in the global cache"
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
