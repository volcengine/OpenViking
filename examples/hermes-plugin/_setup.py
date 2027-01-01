"""Interactive ``hermes memory setup`` wizard for the OpenViking provider.

Pure UI flow: prompts, menus, and persistence of the chosen connection (Hermes
``.env`` only, or mirrored to an ``ovcli.conf.<name>`` profile that Hermes then
links). Network validation and file writers live in the package ``__init__`` and
are looked up there at call time so tests can monkeypatch them on the plugin module.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
from pathlib import Path
from typing import Optional

from . import quick_local

_SETUP_CANCELLED = object()
_CANCEL_OPTION = ("Cancel setup", "no changes saved")
_PERSONAL_PROFILE = "personal"
_SHARED_PROFILE = "shared"
_QUICK_LOCAL_KEY_ENV = "OPENVIKING_QUICK_LOCAL_API_KEY"
_MCP_HEADER_ENV_PREFIX = "OPENVIKING_MCP_HEADER_"
_ENV_REFERENCE = re.compile(r"\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}")


def _ov():
    """The plugin module — resolved lazily so monkeypatched validators are honored."""
    return sys.modules[__package__]


def _say(message: str) -> None:
    print(f"  {message}", flush=True)


def _profile_env(env_path: Path) -> dict:
    from agent.secret_scope import load_env_file

    # Never resolve a secondary profile's placeholders from the gateway process.
    return load_env_file(env_path)


def _ensure_node() -> bool:
    """Prepare the flow runtime during setup only, using Hermes's package manager."""
    from hermes_constants import find_node_executable

    if find_node_executable("node"):
        return True
    try:
        import pm
    except ImportError:
        _say("Node.js is required for OpenViking context. Install Node.js, then rerun setup.")
        return False
    _say("Preparing Node.js for OpenViking context...")
    try:
        pm.ensure("node", explicit=True)
        installed = pm.installed_package("node")
        if installed is None or installed.binary is None:
            raise pm.InstallError("node", "Node.js binary is missing after preparation")
    except pm.InstallError:
        _say("Node.js preparation failed. Run `hermes pm install node`, then rerun setup.")
        return False
    return True


def _ensure_bridge() -> bool:
    """Install the Node bridge the plugin's package.json pins, the way Hermes installs plugin Node deps."""
    from ._flow import PLUGIN_DIR, bridge_problem

    if bridge_problem() is None:
        return True
    _say("Installing the OpenViking Node bridge...")
    try:
        from pm.workspace import install_node_sidecar
    except ImportError:
        # Hermes releases without the Node sidecar (0.21.x) never install it; rerunning setup cannot help.
        problem, retry = "this Hermes cannot install plugin Node dependencies", ""
    else:
        problem, retry = install_node_sidecar(PLUGIN_DIR, explicit=True) or bridge_problem(), " or rerun setup"
    if problem:
        _say(f"The Node bridge is not installed: {problem}. Run `npm install` in {PLUGIN_DIR}{retry}.")
        return False
    return True


def _prepare_flow_runtime() -> None:
    """Automatic context needs Node and the bridge; MCP tools do not, so setup goes on without them."""
    if not (_ensure_node() and _ensure_bridge()):
        _say("Continuing without automatic context; OpenViking MCP tools will still be configured.")


def _confirm_replace_mcp(config: dict, select, cancelled) -> bool:
    servers = config.get("mcp_servers", {})
    if not isinstance(servers, dict):
        _say("The mcp_servers setting must be a mapping. Correct config.yaml and rerun setup.")
        return False
    if "openviking" not in servers:
        return True
    entry = servers["openviking"]
    endpoint = entry.get("url") if isinstance(entry, dict) else None
    if isinstance(endpoint, str) and endpoint and "trust" not in entry and not _ov()._is_local_openviking_url(endpoint):
        _say("Existing remote OpenViking MCP entry has no trust setting. Replace it to apply "
             "`trust: untrusted`, or set that field manually.")
    return select(
        "  OpenViking MCP server already exists",
        [("Keep existing configuration", "cancel setup without changing it"),
         ("Replace OpenViking MCP server", "use the selected OpenViking connection")],
        default=0, cancel_returns=cancelled,
    ) == 1


def _mcp_entry(settings: dict, secrets: dict, *, key_env: str, trusted: bool) -> tuple[dict, dict]:
    """Build direct HTTP config; all operator header values stay in the profile .env."""
    key = settings.get("api_key", "")
    if key and secrets.get(key_env) != key:
        raise ValueError(
            f"The API key is not in this profile's .env. Move it from ovcli.conf to "
            f"{key_env} in this profile's .env, then rerun `hermes memory setup`."
        )
    headers = {}
    writes = {}
    for name, value in settings.get("extra_headers", {}).items():
        lower = name.lower()
        if lower.startswith("x-openviking-") or lower in {"content-type", "user-agent"}:
            continue
        if key and lower in {"authorization", "x-api-key"}:
            continue
        if not re.fullmatch(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+", name):
            raise ValueError("An extra HTTP header has an invalid name. Correct it and rerun setup.")

        def expand(match):
            resolved = secrets.get(match[1])
            if not resolved:
                raise ValueError(f"Extra header variable {match[1]} is missing from this profile's .env.")
            return resolved

        value = _ENV_REFERENCE.sub(expand, str(value))
        if "${" in value or any(ord(char) < 32 or ord(char) == 127 for char in value):
            raise ValueError("An extra HTTP header contains an unresolved variable or line break.")
        if not value:
            raise ValueError("An extra HTTP header is empty. Correct it and rerun setup.")
        env_name = _MCP_HEADER_ENV_PREFIX + hashlib.sha256(lower.encode()).hexdigest()[:16].upper()
        # Quote dotenv metacharacters so spaces, #, quotes and backslashes survive reload.
        writes[env_name] = json.dumps(value, ensure_ascii=False)
        headers[name] = "${" + env_name + "}"
    if settings.get("agent"):
        headers["X-OpenViking-Actor-Peer"] = settings["agent"]
    if trusted:
        headers["X-OpenViking-Account"] = settings.get("account") or "default"
        headers["X-OpenViking-User"] = settings.get("user") or "default"
    if key:
        headers["X-API-Key"] = "${" + key_env + "}"
        headers["Authorization"] = "Bearer ${" + key_env + "}"
    return {
        "url": settings["endpoint"].rstrip("/") + "/mcp", "headers": headers,
        # MCP tool trust is independent of OpenViking identity headers.
        "trust": "full" if _ov()._is_local_openviking_url(settings["endpoint"]) else "untrusted",
    }, writes


def _save_mcp_config(config: dict, provider_config: dict, env_path: Path) -> bool:
    ov = _ov()
    secrets = _profile_env(env_path)
    settings = ov._resolve_connection_settings(provider_config, env=secrets, hermes_home=env_path.parent)
    local = provider_config.get("deployment") == quick_local.DEPLOYMENT
    source = ov._ovcli_values_for(provider_config, env=secrets)
    trusted = (
        local or not settings["api_key"]
        or source.get("root_api_key") == settings["api_key"]
        or bool(source.get("account") and source.get("user"))
        or bool(secrets.get("OPENVIKING_ACCOUNT") and secrets.get("OPENVIKING_USER"))
    )
    try:
        entry, writes = _mcp_entry(
            settings, secrets,
            key_env=_QUICK_LOCAL_KEY_ENV if local else "OPENVIKING_API_KEY",
            trusted=trusted,
        )
    except ValueError as exc:
        _say(f"OpenViking MCP configuration was not changed. {exc}")
        return False
    stale = tuple(key for key in secrets if key.startswith(_MCP_HEADER_ENV_PREFIX))
    ov._write_env_vars(env_path, writes, remove_keys=stale)
    config.setdefault("mcp_servers", {})["openviking"] = entry
    _say("OpenViking MCP tools configured. The server's tools are available in all Hermes contexts.")
    return True


def _select_usage_profile(select, cancelled, provider_config: dict) -> str | object:
    """Choose the original Personal/Shared preset before any connection writes."""
    default = 1 if provider_config.get("recall_scope") == "shared" else 0
    while True:
        choice = select(
            "  OpenViking usage profile",
            [("Personal Agent", "recall common and sender memory; keep sessions"),
             ("Shared Agent", "share history and recall all senders")],
            default=default, cancel_returns=cancelled,
        )
        if choice == cancelled:
            return _SETUP_CANCELLED
        if choice == 0:
            return _PERSONAL_PROFILE
        if choice != 1:
            continue
        from hermes_cli.curses_ui import curses_radiolist
        from hermes_cli.memory_setup import _clear_interactive_transition

        description = (
            "  Participants share conversation history within each group or thread.\n"
            "  Different groups keep separate conversation histories.\n"
            "  Recall includes common memory and all senders under this\n"
            "  OpenViking user, across chats."
        )
        print(description, flush=True)  # Also visible with Hermes's numbered fallback.
        confirm = curses_radiolist(
            "  Confirm Shared Agent",
            ["Apply Shared Agent", "Go back - choose a different usage profile",
             "Cancel setup - no changes saved"],
            selected=1, cancel_returns=cancelled,
            description=description,
        )
        _clear_interactive_transition()
        if confirm == 0:
            return _SHARED_PROFILE
        if confirm != 1:
            return _SETUP_CANCELLED


def _apply_usage_profile(config: dict, provider_config: dict, profile: str) -> None:
    if profile == _PERSONAL_PROFILE:
        provider_config["recall_scope"] = "peer"
    elif profile == _SHARED_PROFILE:
        provider_config["recall_scope"] = "shared"
        config["group_sessions_per_user"] = False
        config["thread_sessions_per_user"] = False
    else:
        raise ValueError(f"Unknown OpenViking usage profile: {profile}")


def _retry_or_cancel_manual_setup(select, title: str, message: str, cancelled):
    """-> True (retry) or _SETUP_CANCELLED."""
    _say(message)
    choice = select(title, [("Retry", "try this step again"), _CANCEL_OPTION], default=0, cancel_returns=cancelled)
    return True if choice == 0 else _SETUP_CANCELLED


def _handle_unreachable_endpoint(endpoint: str, message: str, select, cancelled, *, allow_local_autostart: bool = True):
    """-> True (reachable now) / False (re-prompt URL) / _SETUP_CANCELLED."""
    ov = _ov()
    is_local = ov._is_local_openviking_url(endpoint)
    if not (is_local and allow_local_autostart):
        title = "  OpenViking server unhealthy" if is_local else "  OpenViking server unreachable"
        return _retry_or_cancel_manual_setup(select, title, message, cancelled)
    _say(message)
    choice = select("  Local OpenViking server is down",
                    [("Start local OpenViking", "run openviking-server and retry"), ("Retry URL", "enter the server URL again"), _CANCEL_OPTION],
                    default=0, cancel_returns=cancelled)
    if choice == 1:
        return False
    if choice != 0:
        return _SETUP_CANCELLED
    start_state, start_message = ov._start_local_openviking_server(endpoint)
    _say(start_message)
    if start_state != ov._LOCAL_SERVER_STARTED:
        return False
    _say("Waiting for OpenViking server to become reachable...")
    if ov._wait_for_openviking_health(endpoint, timeout_seconds=ov._LOCAL_OPENVIKING_AUTOSTART_TIMEOUT):
        _say("OpenViking server is reachable.")
        return True
    _say("OpenViking server did not become reachable.")
    return False


def _prompt_profile_name(prompt, select, cancelled) -> str | object:
    ov = _ov()
    while True:
        name = ov._clean_config_value(prompt("OpenViking profile name"))
        if ov._is_valid_ovcli_profile_name(name):
            return name
        if _retry_or_cancel_manual_setup(
            select, "  Invalid OpenViking profile name",
            "Profile names can only contain letters, numbers, '-' and '_'.", cancelled,
        ) is _SETUP_CANCELLED:
            return _SETUP_CANCELLED


def _confirm_replace_existing_profile(path: Path, values: dict, select, cancelled):
    """-> True (write) / False (choose another name) / _SETUP_CANCELLED."""
    ov = _ov()
    if not path.exists():
        return True
    try:
        existing_data = ov._load_ovcli_config(path)
    except Exception:
        existing_data = {}
    if existing_data == ov._ovcli_data_from_connection_values(values):
        return True
    choice = select("  OpenViking profile already exists",
                    [("Choose another name", "leave the existing profile unchanged"), ("Replace profile", "overwrite this saved OpenViking profile"), _CANCEL_OPTION],
                    default=0, cancel_returns=cancelled)
    return {1: True, 0: False}.get(choice, _SETUP_CANCELLED)


def _prompt_endpoint(prompt, select, cancelled) -> str | object:
    """Ask for a server URL until it normalizes and answers /health."""
    ov = _ov()
    while True:
        try:
            value = ov._clean_config_value(prompt("OpenViking server URL", default=ov._DEFAULT_ENDPOINT))
            endpoint = ov._normalize_openviking_url(value)
        except ov._OpenVikingEndpointError as exc:
            if _retry_or_cancel_manual_setup(select, "  Invalid OpenViking endpoint", str(exc), cancelled) is _SETUP_CANCELLED:
                return _SETUP_CANCELLED
            continue
        _say("Checking OpenViking server...")
        reachable, message = ov._validate_openviking_reachability(endpoint)
        if reachable:
            _say("OpenViking server is reachable.")
            return endpoint
        retry = _handle_unreachable_endpoint(endpoint, message, select, cancelled,
                                             allow_local_autostart=not (message or "").startswith(ov._OPENVIKING_RESPONDED_FAILURE_PREFIX))
        if retry is True:
            return endpoint
        if retry is _SETUP_CANCELLED:
            return _SETUP_CANCELLED


# When the entered key turns out to have the other role: (note, menu title, switch option, re-enter label).
_REROUTE = {
    "root": ("That key is valid, but it is a user API key.", "  OpenViking key is a user key",
             ("Use as User API key", "server derives account/user automatically"), "Root API key"),
    "user": ("That key is valid, but it has root access.", "  OpenViking user API key is root key",
             ("Configure as Root API key", "provide account and user IDs"), "User API key"),
}


class _Cancelled(Exception):
    """Internal unwind for the manual-connection loop (converted to _SETUP_CANCELLED at the boundary)."""


def _prompt_manual_connection_values(prompt, select, cancelled, *, service: Optional[str] = None):
    """Loop until a validated connection dict is built, or _SETUP_CANCELLED.
    ``continue`` re-enters the loop with ``api_key_type`` / ``prefilled_api_key`` carried over."""
    ov = _ov()
    if service in ("Volcengine", "BytePlus"):
        endpoint = ov._BYTEPLUS_SERVICE_ENDPOINT if service == "BytePlus" else ov._OPENVIKING_SERVICE_ENDPOINT
        _say(f"OpenViking Service endpoint: {endpoint}")
    else:
        endpoint = _prompt_endpoint(prompt, select, cancelled)
        if endpoint is _SETUP_CANCELLED:
            return _SETUP_CANCELLED

    is_local = ov._is_local_openviking_url(endpoint)
    api_key_type = "user" if service else ""
    prefilled_api_key = ""

    def retry(title: str, message: str) -> None:
        """Retry/Cancel menu; returns to loop again, raises _Cancelled to abort."""
        if _retry_or_cancel_manual_setup(select, title, message, cancelled) is _SETUP_CANCELLED:
            raise _Cancelled

    def reroute(current: str) -> None:
        """Key has the other role: offer to use it as such (prefilled), re-enter, or cancel."""
        nonlocal api_key_type, prefilled_api_key
        note, title, switch_option, role_label = _REROUTE[current]
        _say(note)
        route_choice = select(title, [switch_option, (f"Re-enter {role_label}", f"try another {current} key"), _CANCEL_OPTION],
                              default=0, cancel_returns=cancelled)
        if route_choice not in (0, 1):
            raise _Cancelled
        api_key_type = ("user" if current == "root" else "root") if route_choice == 0 else current
        prefilled_api_key = values["api_key"] if route_choice == 0 else ""

    try:
        while True:
            values = {"endpoint": endpoint, "api_key": "", "root_api_key": "", "account": "", "user": "", "agent": ""}
            if not api_key_type:
                options = [
                    ("User API key", "recommended; server derives account/user automatically" if is_local else "server derives account/user automatically"),
                    ("Root API key", "requires account and user IDs"),
                ]
                if is_local:
                    options.append(("No API key", "only for explicitly unauthenticated local development"))
                credential_choice = select("  OpenViking credential" if is_local else "  OpenViking API key type", options, default=0, cancel_returns=cancelled)
                if credential_choice == cancelled:
                    raise _Cancelled
                if is_local and credential_choice == 2:
                    _say("Validating OpenViking local dev access...")
                    valid, message, _role = ov._validate_openviking_setup_values(values)
                    if valid:
                        _say("OpenViking local dev access validated.")
                        return values
                    retry("  OpenViking credential failed", message)
                    continue
                api_key_type = "root" if credential_choice == 1 else "user"

            values["api_key_type"] = api_key_type
            prompt_label = "OpenViking API key" if service else f"OpenViking {api_key_type} API key"
            if prefilled_api_key:
                values["api_key"], prefilled_api_key = prefilled_api_key, ""
            else:
                values["api_key"] = ov._clean_config_value(prompt(prompt_label, secret=True))
            if not values["api_key"]:
                retry("  OpenViking API key required", f"{prompt_label} is required.")
                continue

            if api_key_type == "root":
                _say("Validating OpenViking root API key...")
                valid, message, role = ov._validate_openviking_setup_values(values, require_api_key=True)
                if valid and role == "user":
                    reroute("root")
                    continue
                if not (valid and role == "root"):
                    retry("  OpenViking root API key failed", message)
                    continue
                _say("OpenViking root API key validated.")
                values["root_api_key"] = values["api_key"]
                identity_errors = []
                for field, label in (("account", "OpenViking account"), ("user", "OpenViking user")):
                    ok, error, values[field] = ov._validate_openviking_identity_value(prompt(label), field=field)
                    if not ok:
                        identity_errors.append(error)
                if identity_errors:
                    retry("  OpenViking tenant identity required", identity_errors[0])
                    prefilled_api_key = values["api_key"]
                    continue

            _say("Validating OpenViking API access...")
            valid, message, role = ov._validate_openviking_setup_values(values, require_api_key=bool(service) or not is_local)
            if not valid:
                retry("  OpenViking API access failed", message)
                continue
            if api_key_type == "user" and role == "root":
                reroute("user")
                continue
            if api_key_type == "root" and role != "root":
                retry("  OpenViking root API key failed", "The supplied key was not accepted as a root API key.")
                continue
            _say("OpenViking API access validated.")
            return values
    except _Cancelled:
        return _SETUP_CANCELLED


def _link_ovcli_profile(*, config: dict, provider_config: dict, env_path: Path, ovcli_path: Path) -> None:
    ov = _ov()
    secrets = _profile_env(env_path)
    values = ov._connection_values_from_ovcli(ov._load_ovcli_config(ovcli_path))
    # A user who moved the linked key into this profile's .env must be able to
    # rerun setup. Do not carry a previous connection's different key forward.
    matching_key = secrets.get("OPENVIKING_API_KEY")
    writes = {"OPENVIKING_API_KEY": matching_key} if matching_key and values.get("api_key") in ("", matching_key) else {}
    _stop_previous_quick_local(provider_config, env_path.parent, ovcli_path=ovcli_path)
    quick_local.clear_managed_settings(provider_config)
    for key in ("endpoint", "api_key", "root_api_key", "account", "user", "agent", "api_key_type"):
        provider_config.pop(key, None)
    provider_config["use_ovcli_config"] = True
    # Record the path only when it is not the default location (or the env var points elsewhere).
    if os.environ.get(ov._OVCLI_CONFIG_ENV, "").strip() or ovcli_path.expanduser() != ov._default_ovcli_config_path().expanduser():
        provider_config["ovcli_config_path"] = str(ovcli_path)
    else:
        provider_config.pop("ovcli_config_path", None)
    config["memory"]["provider"] = "openviking"
    config["memory"]["openviking"] = provider_config
    remove_keys = (*ov._OPENVIKING_ENV_KEYS, _QUICK_LOCAL_KEY_ENV)
    ov._write_env_vars(env_path, writes, remove_keys=remove_keys)
    for key in set(remove_keys) - set(writes):
        os.environ.pop(key, None)
    os.environ.update(writes)


def _save_hermes_only_config(*, config: dict, provider_config: dict, env_path: Path, values: dict) -> None:
    ov = _ov()
    _stop_previous_quick_local(provider_config, env_path.parent)
    quick_local.clear_managed_settings(provider_config)
    provider_config["use_ovcli_config"] = False
    provider_config.pop("ovcli_config_path", None)
    for key in ("api_key", "root_api_key"):
        provider_config.pop(key, None)
    # A newly selected connection must not inherit the previous YAML peer; a
    # non-empty peer, if supplied, is saved with the connection below.
    provider_config.pop("agent", None)
    config["memory"]["provider"] = "openviking"
    config["memory"]["openviking"] = provider_config
    # Publish the file writer's cleaned values to the current process as well.
    writes = {env_key: ov._env_line_safe(value) for env_key, key in zip(ov._OPENVIKING_ENV_KEYS, ov._CONNECTION_KEYS)
              if (value := ov._clean_config_value(values.get(key)))}
    remove_keys = (*ov._OPENVIKING_ENV_KEYS, _QUICK_LOCAL_KEY_ENV)
    ov._write_env_vars(env_path, writes, remove_keys=remove_keys)
    os.environ.update(writes)
    for key in set(remove_keys) - set(writes):
        os.environ.pop(key, None)


def _stop_previous_quick_local(provider_config: dict, home: Path, *, ovcli_path=None) -> None:
    if provider_config.get("deployment") != quick_local.DEPLOYMENT:
        return
    from .local_server import LocalServer

    server = LocalServer(home)
    if ovcli_path is not None and quick_local._paths_equivalent(ovcli_path, server.paths.ovcli_config):
        return  # Quick Local setup is relinking its own config.
    try:
        if server.paths.server_config.is_file() and server.stop():
            _say("Stopped this profile's Quick Local server. Its data is retained.")
    except (quick_local.QuickLocalSetupError, OSError):
        _say("The previous Quick Local server could not be stopped safely. Check it before removing the plugin.")


def _profile_display_name(profile) -> str:
    return {"env": _ov()._OVCLI_CONFIG_ENV, "active": "ovcli.conf"}.get(profile.source, profile.name)


def _print_openviking_ready(message: str, path: Optional[Path] = None) -> None:
    print("\n  OpenViking memory is ready")
    _say(message)
    if path is not None:
        _say(f"Config file: {path}")
    print("  Start a new Hermes session to activate.\n")


def _run_existing_profile_setup(*, profiles: list, select, cancelled, config: dict, provider_config: dict, env_path: Path) -> bool | object:
    ov = _ov()
    while True:
        choice = select(
            "  OpenViking profile",
            [(_profile_display_name(p), f"{ov._clean_config_value(p.values.get('endpoint')) or ov._DEFAULT_ENDPOINT} ({p.path})") for p in profiles],
            default=0, cancel_returns=cancelled,
        )
        if choice == cancelled or choice < 0 or choice >= len(profiles):
            return _SETUP_CANCELLED
        profile = profiles[choice]
        values = dict(profile.values)
        if not values.get("api_key"):
            values["api_key"] = _profile_env(env_path).get("OPENVIKING_API_KEY") or ""

        for attempt in (0, 1):
            _say("Validating OpenViking profile...")
            require_api_key = not ov._is_local_openviking_url(profile.values.get("endpoint", ""))
            ok, message, _role = ov._validate_openviking_setup_values(values, require_api_key=require_api_key)
            if ok:
                _link_ovcli_profile(config=config, provider_config=provider_config, env_path=env_path, ovcli_path=profile.path)
                _print_openviking_ready(f"Linked profile: {_profile_display_name(profile)}", profile.path)
                return True
            _say(message)
            if attempt == 1:
                break  # second failure returns to the profile picker
            retry = select("  OpenViking profile validation failed",
                           [("Choose another profile", "select a different OpenViking profile"), ("Retry validation", "try this profile again"), _CANCEL_OPTION],
                           default=0, cancel_returns=cancelled)
            if retry == 0:
                break
            if retry != 1:
                return _SETUP_CANCELLED


def _mirror_manual_config_to_openviking_store(*, prompt, select, cancelled, values: dict) -> Path | object:
    ov = _ov()
    while True:
        name = _prompt_profile_name(prompt, select, cancelled)
        if name is _SETUP_CANCELLED:
            return _SETUP_CANCELLED
        path = ov._default_ovcli_config_path().parent / f"{ov._OVCLI_SAVED_PREFIX}{name}"
        replace = _confirm_replace_existing_profile(path, values, select, cancelled)
        if replace is _SETUP_CANCELLED:
            return _SETUP_CANCELLED
        if replace is False:
            continue
        from hermes_constants import mkdir_under_hermes_home
        mkdir_under_hermes_home(path.parent)
        # atomic_json_write creates the temp file 0600 and os.replace()s it: no
        # half-written config on crash, no chmod-after-write window for the keys.
        ov.atomic_json_write(path, ov._ovcli_data_from_connection_values(values), mode=0o600)
        return path


def _run_quick_local_setup(*, config: dict, provider_config: dict, env_path: Path,
                           select=None, cancelled=None) -> bool:
    ov = _ov()

    def report_progress(event: quick_local.QuickLocalProgress) -> None:
        _say(event.message)

    setup = quick_local.QuickLocalSetup(
        health_check=ov._validate_openviking_reachability,
        progress=report_progress,
    )
    try:
        preflight = setup.preflight(env_path.parent)
    except quick_local.QuickLocalSetupError as exc:
        _say(f"Quick Local preflight failed: {exc}")
        return False

    try:
        result = setup.provision(hermes_home=env_path.parent, preflight=preflight)
    except quick_local.SourceBuildRequired as exc:
        _say(str(exc))
        if select is None or select(
            "  Allow a source build?",
            [("Cancel", "connect to a separate OpenViking server instead"),
             ("Build locally", "requires native build tools; can take several minutes")],
            default=0, cancel_returns=cancelled,
        ) != 1:
            return False
        setup.allow_source_build = True
        try:
            result = setup.provision(hermes_home=env_path.parent, preflight=preflight)
        except quick_local.QuickLocalSetupError as retry_exc:
            _say(f"Quick Local setup failed: {retry_exc}")
            return False
    except quick_local.QuickLocalSetupError as exc:
        _say(f"Quick Local setup failed: {exc}")
        return False

    _link_ovcli_profile(
        config=config,
        provider_config=provider_config,
        env_path=env_path,
        ovcli_path=result.paths.ovcli_config,
    )
    provider_config.update(
        deployment=quick_local.DEPLOYMENT,
    )
    values = ov._connection_values_from_ovcli(ov._load_ovcli_config(result.paths.ovcli_config))
    ov._write_env_vars(env_path, {_QUICK_LOCAL_KEY_ENV: values["api_key"]})
    os.environ[_QUICK_LOCAL_KEY_ENV] = values["api_key"]
    action = "Reused" if result.reused else "Configured"
    _print_openviking_ready(
        f"{action} Quick Local at {result.endpoint}.",
        result.paths.ovcli_config,
    )
    return True


def _run_create_profile_setup(*, prompt, select, cancelled, config: dict, provider_config: dict, env_path: Path) -> bool | object:
    source_choice = select("  OpenViking connection",
                           [("OpenViking Managed Service", "choose Volcengine or BytePlus"),
                            ("Custom", "use a local, VPS, or self-hosted OpenViking server"),
                            ("Quick Local", "install local embeddings; use the configured Hermes LLM")],
                           default=0, cancel_returns=cancelled)
    if source_choice == cancelled:
        return _SETUP_CANCELLED

    if source_choice == 2:
        return _run_quick_local_setup(config=config, provider_config=provider_config, env_path=env_path,
                                     select=select, cancelled=cancelled)

    service = None
    if source_choice == 0:
        language = (
            os.environ.get("OPENVIKING_LANG")
            or os.environ.get("LC_ALL")
            or os.environ.get("LC_MESSAGES")
            or os.environ.get("LANG")
            or "en"
        )
        provider_choice = select("  Cloud provider",
                                 [("Volcengine", "use your Volcengine OpenViking API key"),
                                  ("BytePlus", "use your BytePlus OpenViking API key")],
                                 default=0 if language.strip().lower().startswith("zh") else 1,
                                 cancel_returns=cancelled)
        if provider_choice == cancelled:
            return _SETUP_CANCELLED
        service = "BytePlus" if provider_choice == 1 else "Volcengine"

    values = _prompt_manual_connection_values(prompt, select, cancelled, service=service)
    if values is _SETUP_CANCELLED:
        return _SETUP_CANCELLED
    if values is None:
        return False

    save_choice = select("  Save OpenViking config",
                         [("Keep in Hermes only", "write values only to Hermes .env"),
                          ("Mirror to OpenViking store", "write ~/.openviking/ovcli.conf.<name> and link it")],
                         default=1, cancel_returns=cancelled)
    if save_choice == cancelled:
        return _SETUP_CANCELLED

    if save_choice == 1:
        ovcli_path = _mirror_manual_config_to_openviking_store(prompt=prompt, select=select, cancelled=cancelled, values=values)
        if ovcli_path is _SETUP_CANCELLED:
            return _SETUP_CANCELLED
        _link_ovcli_profile(config=config, provider_config=provider_config, env_path=env_path, ovcli_path=ovcli_path)
        _print_openviking_ready("Created and linked OpenViking profile.", ovcli_path)
        return True

    _save_hermes_only_config(config=config, provider_config=provider_config, env_path=env_path, values=values)
    _print_openviking_ready("Connection saved to Hermes .env.")
    return True


def run_setup(hermes_home: str, config: dict) -> None:
    """Entry point for ``OpenVikingMemoryProvider.post_setup``."""
    from hermes_cli.config import save_config
    from hermes_cli.memory_setup import _CANCELLED, _curses_select, _print_cancelled_setup, _prompt

    env_path = Path(hermes_home) / ".env"
    memory_config = config.get("memory")
    provider_config = memory_config.get("openviking", {}) if isinstance(memory_config, dict) else {}
    provider_config = provider_config if isinstance(provider_config, dict) else {}
    print("\n  OpenViking memory setup\n")
    usage_profile = _select_usage_profile(_curses_select, _CANCELLED, provider_config)
    if usage_profile is _SETUP_CANCELLED:
        _print_cancelled_setup()
        return
    if not _confirm_replace_mcp(config, _curses_select, _CANCELLED):
        _print_cancelled_setup()
        return
    _prepare_flow_runtime()
    if not isinstance(config.get("memory"), dict):
        config["memory"] = {}
    common = dict(select=_curses_select, cancelled=_CANCELLED, config=config, provider_config=provider_config, env_path=env_path)

    profiles = _ov()._discover_ovcli_profiles()
    if profiles:
        choice = _curses_select("  OpenViking config source",
                                [("Use existing OpenViking profile", "choose from detected ovcli.conf profiles"),
                                 ("Create new OpenViking profile", "enter a new URL/API key")],
                                default=0, cancel_returns=_CANCELLED)
        if choice == _CANCELLED:
            _print_cancelled_setup()
            return
        if choice == 0:
            result = _run_existing_profile_setup(profiles=profiles, **common)
        else:
            result = _run_create_profile_setup(prompt=_prompt, **common)
    else:
        _say("No existing OpenViking CLI profiles found. Creating a new config.")
        result = _run_create_profile_setup(prompt=_prompt, **common)
    if result is _SETUP_CANCELLED:
        _print_cancelled_setup()
    elif result:
        _apply_usage_profile(config, provider_config, usage_profile)
        _save_mcp_config(config, provider_config, env_path)
        # A saved environment override must not silently defeat the chosen preset.
        _ov()._write_env_vars(env_path, {}, remove_keys=("OPENVIKING_RECALL_SCOPE",))
        os.environ.pop("OPENVIKING_RECALL_SCOPE", None)
        save_config(config)
        if usage_profile == _SHARED_PROFILE:
            _say("Restart the Hermes gateway to apply the shared session settings.")
        else:
            _say("Personal recall enabled. Conversation-sharing settings are unchanged.")
