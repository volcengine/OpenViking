---
description: Complete field reference for ovcli.conf, agent memory plugin settings, workspace configuration layers, and workspace peer rules.
---

# Client Configuration (`ovcli.conf`)

`ovcli.conf` is the shared client configuration file for the `ov` CLI and Python HTTP SDK. It stores server connection details, authentication identity, command defaults, and upload filters.

> **Complete JSON Schema**: [`ovcli.conf.schema.json`](/schemas/ovcli.conf.schema.json) (auto-exported from `OVCLIConfig` and verified in CI). Map it via your editor's `json.schemas` setting rather than adding an inline `"$schema"` key to `ovcli.conf` (strict config loading rejects unknown top-level keys).

Agent memory plugins built on the shared configuration loader also read the `plugin` section of `ovcli.conf`, repository workspace files, and `OPENVIKING_*` environment variables for recall, capture, and diagnostics. See [Agent Integrations](../../agents/overview.md) for host-specific support.

Use `ov config` to manage CLI profiles and `ov config show` to inspect the active file with secrets masked. Editing or renaming a profile preserves extra top-level keys such as `plugin`; switching profiles preserves the active file's `plugin` section whenever the incoming profile omits it. See [CLI Configuration and Profiles](../cli/cli-config.md) for profile management and environment-variable precedence.

Default path:

```text
~/.openviking/ovcli.conf
```

Select another file with:

```bash
export OPENVIKING_CLI_CONFIG_FILE=/path/to/ovcli.conf
```

## Complete Example

```json
{
  "url": "https://openviking.example.com",
  "api_key": "<user-or-admin-key>",
  "root_api_key": "<root-key>",
  "actor_peer_id": "agent:research-assistant",
  "timeout": 60,
  "output": "table",
  "echo_command": true,
  "show_progress": false,
  "verbose": false,
  "profile": false,
  "upload": {
    "ignore_dirs": "node_modules,.cache,dist",
    "include": "*.md,*.pdf",
    "exclude": "*.tmp,*.log"
  },
  "extra_headers": {
    "X-Tenant": "acme"
  },
  "gateway_token": "<gateway-token>",
  "plugin": {
    "recallCompress": "off"
  }
}
```

Omit fields you do not need; a local server in `dev` mode usually needs only `url`. Trusted deployments also set `account`, `user`, and the required credentials described in [Authentication](../../operate/security/authentication.md). In `api_key` mode, the server derives tenant identity from the key and ignores `account` and `user`.

## Connection and Authentication

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `url` | HTTP(S) URL | `"http://127.0.0.1:1933"` | OpenViking server endpoint |
| `api_key` | string / `null` | `null` | User/admin key for normal data operations |
| `root_api_key` | string / `null` | `null` | Root key for `ov --sudo` administrative commands (must match `server.root_api_key` in `ov.conf`) |
| `account` | string / `null` | `null` | Account identity header (`X-OpenViking-Account`) for trusted deployments |
| `user` | string / `null` | `null` | User identity header (`X-OpenViking-User`) for trusted deployments |
| `actor_peer_id` | string / `null` | `null` | Default Actor Peer header (`X-OpenViking-Actor-Peer`) |
| `agent_id` | string / `null` | `null` | Legacy compatibility alias; use `actor_peer_id` for new configs and never set both |
| `extra_headers` | object / `null` | `null` | Extra HTTP headers sent on every request (`extra_header` is accepted as a legacy alias) |
| `gateway_token` | string / `null` | `null` | `X-Gateway-Token` used when retrying a gateway challenge |
| `auth_mode` | `"api_key"`, `"ldap"`, `"oidc"` / `null` | `null` | Optional client authentication mode selector |
| `ldap_username` | string / `null` | `null` | Username for LDAP authentication |
| `ldap_password` | string / `null` | `null` | Password for LDAP authentication |
| `oidc_token` | string / `null` | `null` | Bearer token for OIDC authentication |

### API Key Selection

| Configuration | Normal Commands | `ov --sudo` |
|---|---|---|
| `api_key` only | User/admin key | Unavailable |
| `root_api_key` plus `account` and `user` | Trusted mode: root key with explicit identity; API key mode: tenant data access denied | Root key |
| Both `api_key` and `root_api_key` | `api_key` | `root_api_key` |
| No keys | Local `dev` mode (unauthenticated) only | Unavailable |

`server.root_api_key` in [Server Configuration](./server.md) is the credential accepted by the server; keep `root_api_key` in `ovcli.conf` identical when the CLI administers that server.

## Command Behavior

| Field | Type / Values | Default | Purpose |
|---|---|---|---|
| `timeout` | number (seconds, `> 0`) | `60` | HTTP request timeout |
| `output` | `"table"` / `"json"` | `"table"` | Default CLI output format; overridden by `-o table` or `-o json` |
| `echo_command` | boolean | `true` | Print effective request parameters for commands such as `find`, `search`, and `ls` |
| `show_progress` | boolean | `false` | Display upload progress by default |
| `verbose` | boolean | `false` | Print upload diagnostics by default |
| `profile` | boolean | `false` | Append `profile=1` to requests (also requires `server.profile_enabled: true`) |

Command-line flags (`-o/--output`, `--profile`, `--progress`, `--no-progress`, `-v/--verbose`) override these fields for the current invocation.

## Upload Filters

```json
{
  "upload": {
    "ignore_dirs": "node_modules,.cache,dist",
    "include": "*.md,*.pdf",
    "exclude": "*.tmp,*.log"
  }
}
```

| Field | Type / Format | Default | Purpose |
|---|---|---|---|
| `upload.ignore_dirs` | comma-separated string / `null` | `null` | Directory names to skip during local directory uploads |
| `upload.include` | comma-separated globs / `null` | `null` | Upload only matching files |
| `upload.exclude` | comma-separated globs / `null` | `null` | Exclude matching files |
| `upload.mode` | `"local"` / `"shared"` / `null` | `null` | Python HTTP SDK temporary upload backend only. The Rust `ov` CLI ignores this field; set `OPENVIKING_UPLOAD_MODE=shared` for `ov` |

Local directory uploads also honor `.gitignore`. Command-line `--ignore-dirs`, `--include`, and `--exclude` flags merge additively with `ovcli.conf`.

## Plugin Settings

Memory plugin defaults live under `plugin`. Direct keys apply to all plugins using the shared loader; a nested object named after a harness (such as `claude_code`, `codex`, or `opencode`) overrides them for that harness.

```json
{
  "url": "https://openviking.example.com",
  "api_key": "<user-or-admin-key>",
  "plugin": {
    "recallCompress": "off",
    "bypassSessionPatterns": ["/tmp/**", "**/scratch/**"],
    "claude_code": {
      "captureAssistantTurns": false
    }
  }
}
```

Many plugin settings map to `OPENVIKING_*` environment variables (for example `OPENVIKING_RECALL_LIMIT` → `recallLimit`, `OPENVIKING_CAPTURE_ASSISTANT_TURNS` → `captureAssistantTurns`, `OPENVIKING_BYPASS_SESSION` → `plugin.bypassSession`). Do not write environment variable names as JSON keys. List-valued settings (`bypassSessionPatterns`, `recallQueryFilters`, `captureFilters`) are JSON arrays here and comma-separated strings in environment variables, so entries containing a literal comma must be placed in the JSON array.

Resolution order (highest first): environment variables → [workspace layers](#workspace-configuration) → `plugin.<harness>` → `plugin` → legacy per-harness block in `ov.conf` → built-in defaults. Separately launched hooks reread files on every invocation; persistent plugins and environment changes require restarting the host agent. Run `ov-memory-doctor` to inspect resolved values and detect misspelled keys. See [Plugin Development and Capabilities](../../agents/plugin-development.md) for per-harness support.

### Commit Settings

Shared-loader memory plugins commit before host compaction and at session end. Between those points, the server commits using the session's auto-commit policy applied after the first write:

| Setting | Environment Variable | Default | Effect |
|---|---|---|---|
| `commitTokenThreshold` | `OPENVIKING_COMMIT_TOKEN_THRESHOLD` | `100000` | Server commits once pending tokens reach this count |
| `commitIdleSeconds` | `OPENVIKING_COMMIT_IDLE_SECONDS` | `1800` | Server commits after this many idle seconds (`0` disables; values below `300` clamp to `300`; requires `memory.session_auto_commit.enabled` on the server) |
| `autoCommitOnCompact` | `OPENVIKING_AUTO_COMMIT_ON_COMPACT` | `true` | Commit before host context compaction |

Threshold and idle commits require OpenViking Server `0.4.14+` (older servers commit only on compaction and session end). `commitTurnThreshold` and `commitKeepRecentCount` are no longer read by shared-loader plugins (OpenClaw retains its own `commitKeepRecentCount`). `recallCompress` defaults to `"off"` across all plugins; set `"auto"` to request a recall digest.

## Workspace Configuration

A repository can carry its own plugin settings so project memory behavior travels with the checkout. Two files sit under the workspace root, and a third per-machine layer lives in the home directory:

```text
<repo-root>/.openviking/config.json         # committed, shared by the team
<repo-root>/.openviking/config.local.json   # private, not committed
~/.openviking/workspaces/<slot>.json        # per-machine registry, one file per workspace
```

The workspace root is the nearest ancestor containing `.git`, `.openviking/config.json`, or `.openviking/config.local.json`, whichever is reached first walking upward. `$HOME` and the filesystem root are never workspace roots. A directory with none of these is not a workspace: no workspace layers, no registry entry, and no derived peer. Registry `<slot>` names combine the root directory name with a hash of its full path so separate clones on one machine never collide. Shared-loader memory plugins read these layers; `ov` commands do not.

### Precedence

Highest first:

| Layer | Scope |
|---|---|
| `OPENVIKING_*` environment variables | Current process |
| `~/.openviking/workspaces/<slot>.json` | This machine, this workspace |
| `<repo-root>/.openviking/config.local.json` | This checkout, private |
| `<repo-root>/.openviking/config.json` | This repository, committed |
| `ovcli.conf` [`plugin.<harness>`](#plugin-settings) | This machine, one harness |
| `ovcli.conf` `plugin` | This machine, every harness |
| `ov.conf` harness section | Legacy compatibility layer |
| Built-in defaults | Fallback |

Higher-layer scalars replace lower ones. Lists union across layers; a leading `"!reset"` element drops lower-layer items (for example, `["!reset", "*/scratch/*"]`). No command writes the registry file; create it manually at the path printed by `ov-memory-doctor` using the same schema (`version: 1`).

### Schema

`version: 1` is required. Any file declaring another version is skipped with a warning.

```json
{
  "version": 1,
  "peer": { "source": "git" },
  "recall": { "peer_scope": "actor", "max_items": 20 },
  "capture": { "commit_token_threshold": 100000 },
  "labels": { "team": "search" }
}
```

| Key | Type / Values | Purpose |
|---|---|---|
| `peer.source` | `"git"` / `"cwd"` / `"none"` / template / template list | How the workspace peer is derived (only Git repositories get one by default) |
| `peer.id` | string | Pin the peer explicitly; takes precedence over `peer.source` |
| `recall.enabled` | boolean | Enable or disable recall |
| `recall.peer_scope` | `"all"` / `"actor"` | `all` sweeps other peers with category demotion; `actor` reads only user-level memories and this workspace's peer |
| `recall.dedup_turns` | integer (`0`–`20`) | Recent turns a recalled item is deduplicated against |
| `recall.max_items` | integer (`1`–`50`) | Maximum recalled items |
| `recall.score_threshold` | number (`0`–`1`) | Minimum recall score |
| `capture.enabled` | boolean | Enable or disable session capture |
| `capture.commit_token_threshold` | integer (`1000`–`1000000`) | Pending tokens at which the server commits the session |
| `bypass.session_patterns` | array of globs | Sessions matching by ID or working directory skip recall and capture |
| `usage.view` / `usage.output` | string | Codex OV-Usage footer: `summary` / `expanded` / `off`, and `auto` / `terminal` / `desktop` |
| `labels` | object | Free-form metadata for humans; ignored by plugins |

Out-of-range numbers are clamped to the nearest bound and reported; unrecognized enum values and unknown keys are ignored.

### Workspace Peer

A peer is a path prefix under your user space — `viking://user/<you>/peers/<peer>/memories` — that groups one project's memories together. By default only a Git repository gets one: the normalized `origin` URL, else the repository root path. Non-repository directories send no peer, writing to your user-level space at `viking://user/<you>/memories` instead, so throwaway task directories do not mint empty peers.

`peer.source` controls derivation (spelled `OPENVIKING_PEER_SOURCE` in the environment and `plugin.peerSource` or `plugin.<harness>.peerSource` in `ovcli.conf`).

Remote identity comes exclusively from `origin` (never falling back to `upstream`, and never using root-commit hashes, which collide on forks or shift on shallow clones). Without `origin`, a Git repository uses its root path. Set an explicit `peer.id` when multiple repositories should share memory or when a local repository must keep its identity after being moved.

#### Give a Directory Its Own Peer

Create `.openviking/config.json` in the directory:

```json
{"version": 1, "peer": {"id": "my-project"}}
```

Unless overridden by a higher-priority setting or nested workspace, memories captured in that directory and its subdirectories write under peer `my-project`, whether or not it is a Git repository. Because the ID contains no path, it survives moves, renames, and separate machines; two directories using the same server, account, user, and peer ID intentionally share memory.

Other ways to set the peer (highest precedence first):

| Where | Effect |
|---|---|
| `OPENVIKING_PEER_ID=my-project` | Sets peer for one process; ignored when credentials are pinned to `ovcli.conf`, and an explicit host peer takes precedence |
| `peer.id` in `.openviking/config.json` | Names this workspace's peer (recommended; use `config.local.json` to keep it private) |
| `peer.source` in the same file | Derives the peer (`"cwd"` for directory path, `"team-{dir}"` for a template) |
| `plugin.peerSource` in `ovcli.conf` or `OPENVIKING_PEER_SOURCE` | Machine-wide default; `"cwd"` restores pre-`git` behavior everywhere |

| `peer.source` | Meaning |
|---|---|
| `"git"` | Default. Normalized `origin` URL, else repository root path — equivalent to `["{git_remote}", "{git_root}"]`. Outside a repository nothing is sent. No prefix is added. |
| `"cwd"` | Working directory with every non-alphanumeric character replaced by `-`, matching earlier releases byte-for-byte |
| `"none"` | Send no peer (`OPENVIKING_WORKSPACE_PEER=0` means the same) |
| template / list of templates | E.g. `"git-{git_remote}"` or `["{git_remote}", "team-{dir}"]`; tried in order, falling through when variables are empty |

| Variable | Value | Empty When |
|---|---|---|
| `{git_remote}` | Normalized `origin`, as `github.com-org-repo` | Outside a Git repository, or no `origin` remote |
| `{git_root}` | Repository root path with non-alphanumeric characters replaced by `-` | Outside a Git repository (a `.openviking/config.json` in a subdirectory still keeps the repository root) |
| `{cwd}` | Working directory with non-alphanumeric characters replaced by `-` | Never — excluded from default chains, so bare paths only become peers when requested |
| `{dir}` | Workspace root directory name (repository root or directory holding `.openviking/config.json`) | Directory is not a workspace |
| `{harness}` | Running agent name (`claude-code`, `codebuddy`, `codex`, `dsh`, `opencode`, `pi`, `cursor`, `trae`, `trae-cn`, `zcode`, `qoder`, `copilot`, `antigravity`) | Never — note that the MCP proxy does not participate in derivation, so proxy-only read paths cannot resolve it |

Derivation reads Git metadata files directly (no `git` binary required), normalizes SSH and HTTPS URLs to the same identifier, and strips any embedded URL token.

#### By Situation

| Situation | Action |
|---|---|
| Repository with `origin` | Do nothing; all clones, worktrees, and subdirectories share one peer |
| Fork | Separate from upstream by default; set the same `peer.id` in both to merge |
| Local Git repository with no remote | Uses repository root path (machine-dependent); set a `peer.id` for long-lived projects |
| Long-lived non-Git directory | Create `.openviking/config.json` with a `peer.id` |
| Monorepo subproject needing separate memory | Add `.openviking/config.json` in the subproject with `peer.source: "{git_remote}-{dir}"` |
| Throwaway task directory | Do nothing; memories go to user-level space |
| Per-agent memory within one repository | Set `peer.source: "{git_remote}-{harness}"` explicitly |
| Multiple directories sharing one memory | Set the same `peer.id` in each |
| No per-project separation | Set `peer.source: "none"` (or `OPENVIKING_WORKSPACE_PEER=0`) |

### Recall Isolation

`peer.source` controls where memories are written; `recall.peer_scope` controls what is read back (spelled `plugin.recallPeerScope` in `ovcli.conf` and `OPENVIKING_RECALL_PEER_SCOPE` in the environment). A peer is a path prefix, not a tenant boundary.

| `recall.peer_scope` | Recall Behavior |
|---|---|
| `"all"` (default) | Reads user-level memories and this workspace's peer at full weight, plus a sweep across the user's other peers demoted by `other_peer_penalty` (server defaults: `0.1` for events/entities, `0.02` for preferences/experiences/resources/skills) |
| `"actor"` | Reads only user-level memories and this workspace's peer, plus one fallback lookup for the pre-`git` cwd-derived peer so historical memories remain accessible |

Switching to the `"git"` default requires no data migration. Against an older server that does not recognize `peer_scope`, the plugin records the downgrade once and warns rather than silently falling back.

### What a Workspace File May Not Set

Because hooks execute non-interactively, workspace files enforce structural restrictions:

- Connection and credential keys (`url`, `api_key`, `root_api_key`, `account`, `user`, `extra_headers`, etc.) are stripped with a warning wherever they appear. Target server and credentials come strictly from `ovcli.conf` and the environment.
- `${VAR}` expansion is never performed in workspace files.

Narrow `.gitignore` so `.openviking/config.json` can be committed while ignoring local scratch files:

```text
.openviking/media/
.openviking/downloads/
.openviking/config.local.json
```

`ov-memory-doctor` reports every workspace-scoped override and warns if a blanket `.openviking/` ignore rule is active.

## Environment Variables and Multiple Profiles

In container or cloud environments, `ovcli.conf` supports whole-field environment variable references in `url`, `api_key`, and `root_api_key`:

```json
{
  "url": "${OPENVIKING_URL}",
  "api_key": "${OPENVIKING_API_KEY}"
}
```

The reference must occupy the entire field value (`url` must resolve to an HTTP(S) base URL without credentials, query, or fragment; keys cannot have leading/trailing whitespace). The CLI resolves only the fields used by the active command, reports missing or blank variables by name, and retains the references in the file (check with `ov config validate`; if other clients share `~/.openviking/ovcli.conf`, isolate references in a separate file selected via `OPENVIKING_CLI_CONFIG_FILE`).

High-frequency Agent plugin environment overrides (highest precedence; restart the host after changing): `OPENVIKING_AUTO_RECALL` (`1`/`0`, default `1`, toggle per-prompt recall), `OPENVIKING_AUTO_CAPTURE` (`1`/`0`, default `1`, toggle turn capture), and `OPENVIKING_DEBUG_LOG` (diagnostic log path used with `ov-memory-doctor`).

For the full list of CLI environment variables, profile storage (`~/.openviking/ovcli.conf.<name>`), and scripted `ov config` commands, see [CLI Configuration and Profiles](../cli/cli-config.md). For an interactive CLI walkthrough, see [CLI and Studio](../../getting-started/cli-and-studio.md).
