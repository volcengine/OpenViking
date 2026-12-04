"""One bounded Node invocation per Hermes event; no runtime installation."""
from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import time
from pathlib import Path

import tomllib

logger = logging.getLogger(__name__)
DEADLINE_SECONDS = 7.0
_VERSION = tomllib.loads((Path(__file__).parent / "pyproject.toml").read_text())["project"]["version"]


def find_node():
    try:
        from hermes_constants import find_node_executable
        return find_node_executable("node")
    except (ImportError, OSError):
        return shutil.which("node")


def child_env(provider):
    """Translate resolved Hermes settings; inherited lib settings never leak in."""
    cfg, profile_env = provider._profile_config_and_env()
    def setting(key):
        return provider._setting(key, cfg, env=profile_env)
    home = Path(provider._hermes_home)
    state = home / "openviking"
    env = {key: value for key, value in os.environ.items() if not key.startswith(("OPENVIKING_", "OV_HOOK_"))}
    values = {
        "CREDENTIAL_SOURCE": "env", "BASE_URL": provider._endpoint, "INTEGRATION_VERSION": _VERSION,
        "API_KEY": provider._api_key, "ACCOUNT": provider._account or "default", "USER": provider._user or "default",
        "EXTRA_HEADERS": json.dumps(provider._extra_headers),
        "AUTH_MODE": provider._flow_auth_mode(cfg, profile_env),
        "CLI_CONFIG_FILE": str(state / ".flow-no-cli-config"),
        "CONFIG_FILE": str(state / ".flow-no-server-config"),
        "HOOK_STATE_DIR": str(state / "hooks"), "PENDING_DIR": str(state / "pending"),
        "STATE_DIR": str(state / "state"), "WORKSPACE_PEER": "0", "WRITE_PATH_ASYNC": "0",
        "RECALL_LIMIT": setting("recall_limit"), "SCORE_THRESHOLD": setting("recall_score_threshold"),
        "RECALL_TIMEOUT_MS": min(6000, int(setting("recall_timeout_seconds") * 1000)),
        "PROFILE_TOKEN_BUDGET": setting("profile_token_budget"),
        "COMMIT_TOKEN_THRESHOLD": setting("commit_token_threshold"),
        "RECALL_PEER_SCOPE": "actor" if setting("recall_scope") == "peer" else "all",
        "RECALL_COMPRESS": setting("recall_compress"),
        "RECALL_PREFER_ABSTRACT": "1" if setting("recall_prefer_abstract") else "0",
        "CAPTURE_TOOL_RESULTS": "1", "TIMEOUT_MS": "6000",
    }
    env.update({"OPENVIKING_" + key: str(value) for key, value in values.items()})
    env["HERMES_HOME"] = str(home)
    return env


class Flow:
    def __init__(self, provider):
        self.provider = provider
        self._warned = False

    def run(self, event, payload, *, deadline=None):
        provider = self.provider
        if not provider._endpoint or provider._shutting_down:
            return ""
        node = find_node()
        if not node:
            if not self._warned:
                logger.warning("OpenViking automatic context needs Node.js; run hermes memory setup. MCP tools remain available.")
                self._warned = True
            return ""
        remaining = min(DEADLINE_SECONDS, deadline - time.monotonic()) if deadline is not None else DEADLINE_SECONDS
        if remaining <= 0:
            return ""
        try:
            result = subprocess.run(
                [node, str(Path(__file__).parent / "node" / "run.mjs"), event],
                input=json.dumps(payload), text=True, capture_output=True,
                env=child_env(provider), cwd=provider._hermes_home,
                timeout=remaining, check=False,
            )
            return result.stdout.strip() if result.returncode == 0 else ""
        except (OSError, subprocess.TimeoutExpired):
            # subprocess.run kills and waits for the child before returning.
            return ""
