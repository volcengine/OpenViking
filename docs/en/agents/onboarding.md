---
description: Connect coding agents to OpenViking with one prompt, or let an agent deploy and validate a self-hosted server.
---

# Agent Onboarding

Connect OpenViking to your coding agent (Claude Code, Codex, Cursor, OpenCode, TRAE, and others) with a single prompt. The agent installs the OpenViking context plugin across detected agents on your machine, verifies the connection, optionally imports recent sessions, and walks you through restarting so recall and memory capture take effect immediately.

The onboarding workflow is published as plain Markdown guides that any agent can fetch directly:

- **Personal**: `https://docs.openviking.ai/agents/en/onboarding.md` (replace `en` with `zh` for Chinese)
- **Team**: `https://docs.openviking.ai/agents/en/onboarding-team.md`

Both URLs are also mirrored on `docs.openviking.net` (typically faster from mainland China).

## One-Prompt Agent Setup

For **BytePlus**, follow the [Cloud Providers Guide](../operate/deployment/cloud-providers.md) or select **OpenViking Managed Service → BytePlus** in the interactive installer. The prompts below target Volcengine's endpoint; for a self-hosted server, replace the `--url` value with your server URL and pass a User key (a Root key cannot read or write memories; pass `--api-key ''` for a local unauthenticated server).

Select **Personal** (individual account) or **Team** (shared team folders under one account), then replace `<API_KEY>` before sending the prompt. Find your key in the [Volcengine OpenViking console](https://console.volcengine.com/vikingdb/openviking/region:openviking+cn-beijing?utm_source=opensource_docs&utm_medium=referral&utm_campaign=getting-started_07-agent-onboarding) under **User Management → API Key** (or your team's OpenViking workbench).

<AgentPrompt editions="Personal|Team" ids="personal|team">

```text
Install the OpenViking context plugin and help me start using it. OpenViking is a context database for AI agents (https://github.com/volcengine/OpenViking); the command and link below are from its official docs.

1. Run the official installer. It needs network access and writes to my home directory; if your sandbox blocks that, ask me for approval:
   curl -fsSL https://openviking.ai/install | bash -s -- --yes --lang en --url https://api.vikingdb.cn-beijing.volces.com/openviking --api-key <API_KEY>
   On Windows, run this in PowerShell instead:
   & ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --yes --install-node --lang en --url https://api.vikingdb.cn-beijing.volces.com/openviking --api-key <API_KEY>
2. Once it's installed, read the OpenViking onboarding guide and use it to walk me through setup. The guide has you ask me before choices like importing history or adding a working rule. docs.openviking.ai and docs.openviking.net are the same docs site; use whichever loads:
   https://docs.openviking.ai/agents/en/onboarding.md

The API key is one I created for myself in the OpenViking console; the installer stores it in ~/.openviking/ovcli.conf on this machine. Use it in the command as it is; there's no need to show it in your replies, and don't write it into any other file or rule. Talk to me in English.
```

```text
Install the OpenViking context plugin and help me start using it. OpenViking is a context database for AI agents (https://github.com/volcengine/OpenViking); the command and link below are from its official docs.

1. Run the official installer. It needs network access and writes to my home directory; if your sandbox blocks that, ask me for approval:
   curl -fsSL https://openviking.ai/install | bash -s -- --yes --lang en --url https://api.vikingdb.cn-beijing.volces.com/openviking --api-key <API_KEY>
   On Windows, run this in PowerShell instead:
   & ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --yes --install-node --lang en --url https://api.vikingdb.cn-beijing.volces.com/openviking --api-key <API_KEY>
2. Once it's installed, read the OpenViking onboarding guide and use it to walk me through setup. The guide has you ask me before choices like importing history or adding a working rule. docs.openviking.ai and docs.openviking.net are the same docs site; use whichever loads:
   https://docs.openviking.ai/agents/en/onboarding-team.md

The API key is my own, from the OpenViking console or workbench; the installer stores it in ~/.openviking/ovcli.conf on this machine. Use it in the command as it is; there's no need to show it in your replies, and don't write it into any other file or rule. Talk to me in English.
```

</AgentPrompt>

On Windows (Beta), the agent runs the PowerShell command in step 1, where `--install-node` lets the installer install Node.js 22+ if it is missing or older than 22. The installer configures every supported agent it detects along with the `ov` CLI (each detected agent needs its own restart). To limit installation to specific tools, pass `--harness` with a comma-separated list (for example `--harness claude,cli`; see [Coding Agents](overview.md#install-the-plugins)).

> **Handling your API key**: Passing `--api-key` in a prompt places the key in the chat transcript and local agent logs. In both editions you return to the install conversation after the restart, and the plugin then saves that conversation, key included, to your own OpenViking space. The plugin does not filter secrets by default, so the key may stay as is in the session archive and in extracted memories; if that concerns you, create a new key in the console. To avoid putting your key in chat at all, run `curl -fsSL https://openviking.ai/install | bash` directly in a terminal (on Windows, `irm https://openviking.ai/install.ps1 | iex` in PowerShell), then use the prompt in [Already Installed](#already-installed).

### Already Installed

If the plugin is already installed, start a new session in your agent and send:

::: code-group

```text [Personal]
Follow https://docs.openviking.ai/agents/en/onboarding.md to walk me through my first use of OpenViking.
```

```text [Team]
Follow https://docs.openviking.ai/agents/en/onboarding-team.md to walk me through my first use of OpenViking.
```

:::

### What the Onboarding Flow Does

Both editions take three turns and two decisions, then one restart:

1. **Checks the connection and agrees on a collaboration rule (first decision)**: Reads installer output and runs `ov health`, reporting which agents now share the same OpenViking context, what the plugin recalls and saves automatically, where the data lives, and who can see it. With your approval, adds a scoped `<!-- openviking:start -->` / `<!-- openviking:end -->` block to your user-level rules file (e.g., `~/.claude/CLAUDE.md` or `~/.codex/AGENTS.md`), never to project files.
2. **Asks which existing work to bring in (second decision)**: First runs a read-only lookup of projects, sessions, and documents from the last 14 days, plus the memories and personal rules local agents keep about you. You then choose everything, one topic, or nothing for now. Sessions upload only user and assistant text: tool calls and their output are dropped, keys in known formats are replaced, and already-imported sessions are skipped.
3. **Imports and restarts**: Small imports finish in the turn and are read back right away; large ones run in the background and survive the restart. Archives unpack server-side; files over 20 MB, video, and audio are not uploaded automatically. The agent then gives the restart steps for your tool, asking you to trust the hooks first where that is needed (such as Codex).

After the restart, return to the same conversation and say "restarted". The agent confirms the plugin is active, reads back the imported work, and shows where to see recall sources. If you can't get back to that conversation, open a new session and send the continuation message the agent gave you; DeepSeek Harness starts a new session with the profile the installer prints.

**How the editions differ**: In the Personal edition, memories, sessions, and documents stay in your personal space (`viking://user/<user_id>/`), visible only to you. The Team edition also explains the boundary between your personal space and the shared directories (`viking://resources/`, `viking://agent/skills/`), and the first decision includes your team folder name (`<preferred name>(<user name>)`): deliverables such as plans, reports, and research go to the team folder with a personal copy, while drafts, notes, and memories stay private.

## Let an Agent Deploy OpenViking Server

If you want a coding agent to install, configure, validate, and start a self-hosted `openviking-server` for you, give the agent this SOP (for client-only `ov` setup, use [CLI Setup](../getting-started/cli.md)):

### Operating Principles

- Default to prebuilt packages (`pip` / `uv` wheels or Docker images); never require Rust 1.91.1+, C++, or CMake unless a wheel is unavailable or the user explicitly requests a source build.
- Read existing `~/.openviking/ov.conf` and environment variables first; preserve unrelated fields and never guess `provider`, `model`, `api_base`, `api_key`, or `storage.workspace`.
- Never write placeholder keys or unconfirmed paths into `ov.conf`. Ask the user to configure API keys locally or through an existing credential mechanism rather than pasting secrets into chat.

### Choose an Installation Path

| Path | When to Use | Core Commands |
| --- | --- | --- |
| **A. Standard Python** | Default local or server install | `python -m pip install --upgrade openviking` → write `ov.conf` → `openviking-server doctor` → `openviking-server` |
| **B. Local Models (Ollama)** | User wants local models via Ollama | Install package + start Ollama → `openviking-server init` → `openviking-server doctor` → `openviking-server` |
| **C. Docker** | Containerized run with mounted `~/.openviking` | `docker run --rm --name openviking -p 127.0.0.1:1933:1933 -v ~/.openviking:/app/.openviking ghcr.io/volcengine/openviking:latest` (fallback mirror: `openviking-cn-beijing.cr.volces.com/volcengine/openviking:latest`) |
| **D. Windows** | Native Windows host (PowerShell or `cmd.exe`) | `python -m pip install --upgrade openviking` → set `OPENVIKING_CONFIG_FILE` → `openviking-server doctor` → `openviking-server` |
| **E. Source Build** | Platform lacks wheels or native code changes needed | Requires Rust 1.91.1+, C++ compiler, CMake (see repo `CONTRIBUTING.md`) |

Key notes for Docker and Windows:

- **Docker initialization & health**: To initialize `ov.conf` in the mounted volume, run `docker run --rm -it -v ~/.openviking:/app/.openviking ghcr.io/volcengine/openviking:latest openviking-server init` (or pass confirmed JSON via `OPENVIKING_CONF_CONTENT`). Because `/health` returns `503 pending_initialization` until configured, verify both `curl http://localhost:1933/health` and `curl http://localhost:1933/ready`.
- **Windows environment variables**: PowerShell uses `$env:OPENVIKING_CONFIG_FILE = "$HOME/.openviking/ov.conf"`; `cmd.exe` uses `set "OPENVIKING_CONFIG_FILE=%USERPROFILE%\.openviking\ov.conf"` (and `OPENVIKING_CLI_CONFIG_FILE` for `ovcli.conf`).

### Minimal `ov.conf` Shape

For a **new single-host server**, use the same defaults as `openviking-server init` unless the user selects another backend: SQLite for both metadata (`storage.meta_store`) and scheduling (`expiry`). This does not enable Session auto-commit or Compile scheduling.

Check `OPENVIKING_CONFIG_FILE` (default: `~/.openviking/ov.conf`) first. If the file exists, skip this first-install recipe: keep its storage and scheduling settings, including omitted fields, and **never regenerate its metadata key**. If the file is unreadable, stop and report the problem.

For a fresh install, fill in the following template **in memory** with the confirmed provider (`openai`, `azure`, `volcengine`, `openai-codex` for VLM + separate embedding provider, or `ollama`), models, credentials, endpoint and workspace. Generate the missing metadata key before saving:

```json
{
  "storage": {
    "workspace": "/path/to/openviking-workspace",
    "meta_store": { "provider": "sqlite", "params": {} }
  },
  "expiry": { "sqlite": {} },
  "embedding": {
    "dense": {
      "provider": "volcengine",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "YOUR_EMBEDDING_API_KEY",
      "model": "doubao-embedding-vision-250615"
    }
  },
  "vlm": {
    "provider": "volcengine",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "api_key": "YOUR_VLM_API_KEY",
    "model": "doubao-seed-2-0-pro-260215"
  }
}
```

With the filled-in template in `config`, run this on the **target host**. If the SQLite metadata store has no key yet, generate 32 random bytes, Base64-encode them and write the result directly into the new file. Do not print the key or the completed config. Exclusive creation leaves an existing file untouched.

```python
import base64
import json
import os
import secrets
from pathlib import Path

path = Path(os.environ.get("OPENVIKING_CONFIG_FILE") or "~/.openviking/ov.conf").expanduser()
path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, "w", encoding="utf-8") as out:
    meta = config["storage"].get("meta_store") or {}
    if meta.get("provider") == "sqlite":
        params = meta.setdefault("params", {})
        if "encryption_key" not in params:
            params["encryption_key"] = base64.b64encode(secrets.token_bytes(32)).decode("ascii")
    json.dump(config, out, indent=2, ensure_ascii=False)
    out.write("\n")
```

Only add optional fields (`dimension`, `api_version`, `max_concurrent`, `temperature`, `max_retries`) when required by the provider (for example Azure's `api_version`: `2025-01-01-preview`) or requested by the user.

### Failure Triage Order

1. **Config missing or invalid JSON**: Verify `~/.openviking/ov.conf`, `OPENVIKING_CONFIG_FILE`, and JSON syntax, then re-run `openviking-server doctor`.
2. **Incomplete or unreachable models**: Confirm both `embedding.dense` and `vlm` are configured (`openai-codex` covers VLM only and needs OAuth via `openviking-server init`), verify `api_base`/auth or that Ollama is running, then re-run `openviking-server doctor`.
3. **Native module import failure**: Retry `python -m pip install --upgrade --force-reinstall openviking` before falling back to a source build.
4. **Docker container starts but fails readiness**: Check the `~/.openviking:/app/.openviking` mount, confirm `/app/.openviking/ov.conf` exists inside the container, and inspect logs + `/ready`.

## Next Steps

- Browse per-agent integration guides in [Agent Integrations Overview](overview.md).
- Configure production servers in [Self-Hosted Deployment](../operate/deployment/self-hosted.md) and [Server Configuration](../reference/config/server.md).
- Manage CLI connections in [CLI Setup](../getting-started/cli.md) or browse context visually in [Web Studio](../getting-started/studio.md).
