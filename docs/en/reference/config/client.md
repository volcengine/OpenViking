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

<table class="ov-grouped-table">
  <thead>
    <tr><th>Group</th><th>Field</th><th>Default</th><th>Purpose</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-group" rowspan="3">Connection &amp; Routing</td>
      <td class="ov-key"><code>url</code></td>
      <td class="ov-def"><code>127.0.0.1:1933</code></td>
      <td>OpenViking server HTTP(S) endpoint</td>
    </tr>
    <tr>
      <td class="ov-key"><code>extra_headers</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>Extra HTTP headers sent on every request (legacy alias <code>extra_header</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>gateway_token</code></td>
      <td class="ov-def"><code>null</code></td>
      <td><code>X-Gateway-Token</code> used when retrying a gateway challenge</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="6">Keys &amp; Identity</td>
      <td class="ov-key"><code>api_key</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>User/admin key for normal data operations</td>
    </tr>
    <tr>
      <td class="ov-key"><code>root_api_key</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>Root key for <code>ov --sudo</code> admin commands (must match <code>server.root_api_key</code> in <code>ov.conf</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>account</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>Account identity header (<code>X-OpenViking-Account</code>) for trusted deployments</td>
    </tr>
    <tr>
      <td class="ov-key"><code>user</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>User identity header (<code>X-OpenViking-User</code>) for trusted deployments</td>
    </tr>
    <tr>
      <td class="ov-key"><code>actor_peer_id</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>Default Actor Peer header (<code>X-OpenViking-Actor-Peer</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>agent_id</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>Legacy compatibility alias; use <code>actor_peer_id</code> and never set both</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="4">LDAP / OIDC</td>
      <td class="ov-key"><code>auth_mode</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>Optional client auth mode: <code>"api_key"</code>, <code>"ldap"</code>, <code>"oidc"</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>ldap_username</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>Username for LDAP authentication</td>
    </tr>
    <tr>
      <td class="ov-key"><code>ldap_password</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>Password for LDAP authentication</td>
    </tr>
    <tr>
      <td class="ov-key"><code>oidc_token</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>Bearer token for OIDC authentication</td>
    </tr>
  </tbody>
</table>

### API Key Selection

| Configuration | Normal Commands | `ov --sudo` |
|---|---|---|
| `api_key` only | User/admin key | Unavailable |
| `root_api_key` plus `account` and `user` | Trusted mode: root key with explicit identity; API key mode: tenant data access denied | Root key |
| Both `api_key` and `root_api_key` | `api_key` | `root_api_key` |
| No keys | Local `dev` mode (unauthenticated) only | Unavailable |

`server.root_api_key` in [Server Configuration](./server.md) is the credential accepted by the server; keep `root_api_key` in `ovcli.conf` identical when the CLI administers that server.

## Command Behavior

<table class="ov-grouped-table">
  <thead>
    <tr><th>Field</th><th>Default</th><th>Purpose</th></tr>
  </thead>
  <tbody>
    <tr><td class="ov-key"><code>timeout</code></td><td class="ov-def"><code>60</code> (s)</td><td>HTTP request timeout (<code>&gt; 0</code>)</td></tr>
    <tr><td class="ov-key"><code>output</code></td><td class="ov-def"><code>"table"</code></td><td>Default CLI format (<code>"table"</code> / <code>"json"</code>), overridden by <code>-o</code></td></tr>
    <tr><td class="ov-key"><code>echo_command</code></td><td class="ov-def"><code>true</code></td><td>Print effective request parameters for <code>find</code>, <code>search</code>, <code>ls</code>, etc.</td></tr>
    <tr><td class="ov-key"><code>show_progress</code></td><td class="ov-def"><code>false</code></td><td>Display upload progress by default</td></tr>
    <tr><td class="ov-key"><code>verbose</code></td><td class="ov-def"><code>false</code></td><td>Print upload diagnostics by default</td></tr>
    <tr><td class="ov-key"><code>profile</code></td><td class="ov-def"><code>false</code></td><td>Append <code>profile=1</code> to requests (requires <code>server.profile_enabled: true</code>)</td></tr>
  </tbody>
</table>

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

<table class="ov-grouped-table">
  <thead>
    <tr><th>Section</th><th>Field</th><th>Default</th><th>Purpose</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-group" rowspan="4"><code>upload</code></td>
      <td class="ov-key"><code>ignore_dirs</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>Comma-separated directory names skipped during local directory uploads</td>
    </tr>
    <tr>
      <td class="ov-key"><code>include</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>Comma-separated globs; upload only matching files</td>
    </tr>
    <tr>
      <td class="ov-key"><code>exclude</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>Comma-separated globs; exclude matching files</td>
    </tr>
    <tr>
      <td class="ov-key"><code>mode</code></td>
      <td class="ov-def"><code>null</code></td>
      <td><code>"local"</code> / <code>"shared"</code> (Python HTTP SDK only; Rust <code>ov</code> CLI uses <code>OPENVIKING_UPLOAD_MODE=shared</code>)</td>
    </tr>
  </tbody>
</table>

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

<table class="ov-grouped-table">
  <thead>
    <tr><th>Section</th><th>Key</th><th>Values &amp; Purpose</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-group" rowspan="2"><code>peer</code></td>
      <td class="ov-key"><code>source</code></td>
      <td><code>"git"</code> / <code>"cwd"</code> / <code>"none"</code> / template or list: how the workspace peer is derived (Git repos only by default)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>id</code></td>
      <td>string: pin the peer explicitly; takes precedence over <code>peer.source</code></td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="6"><code>recall</code></td>
      <td class="ov-key"><code>enabled</code></td>
      <td>boolean: enable or disable recall</td>
    </tr>
    <tr>
      <td class="ov-key"><code>peer_scope</code></td>
      <td><code>"all"</code> (sweeps other peers with category demotion) or <code>"actor"</code> (user memories and this peer only)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>dedup_turns</code></td>
      <td>integer (<code>0</code>–<code>20</code>): recent turns a recalled item is deduplicated against</td>
    </tr>
    <tr>
      <td class="ov-key"><code>max_items</code></td>
      <td>integer (<code>1</code>–<code>50</code>): maximum recalled items</td>
    </tr>
    <tr>
      <td class="ov-key"><code>quotas</code></td>
      <td>Automatic <code>mode="context"</code> only. Set <code>plugin.recallQuotas</code> in <code>ovcli.conf</code> or <code>recall.quotas</code> in the workspace, e.g. <code>{"preferences": 3, "resources": 0}</code>. This overrides the <code>max_items</code> split. Counts must be nonnegative integers and are capped at 50 per category. Use zero to disable a category that a server profile might otherwise keep. Legacy <code>/recall</code> and raw search fallbacks do not apply these quotas. Explicit MCP searches are unchanged.</td>
    </tr>
    <tr>
      <td class="ov-key"><code>score_threshold</code></td>
      <td>number (<code>0</code>–<code>1</code>): minimum recall score</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="2"><code>capture</code></td>
      <td class="ov-key"><code>enabled</code></td>
      <td>boolean: enable or disable session capture</td>
    </tr>
    <tr>
      <td class="ov-key"><code>commit_token_threshold</code></td>
      <td>integer (<code>1000</code>–<code>1000000</code>): pending tokens at which the server commits the session</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="3">Other</td>
      <td class="ov-key"><code>bypass.session_patterns</code></td>
      <td>array of globs: sessions matching by ID or working directory skip recall and capture</td>
    </tr>
    <tr>
      <td class="ov-key"><code>usage.view</code> / <code>output</code></td>
      <td>Codex OV-Usage footer: <code>summary</code>/<code>expanded</code>/<code>off</code> and <code>auto</code>/<code>terminal</code>/<code>desktop</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>labels</code></td>
      <td>object: free-form metadata for humans; ignored by plugins</td>
    </tr>
  </tbody>
</table>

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
| `{harness}` | Running agent name (`claude-code`, `codebuddy`, `codex`, `dsh`, `opencode`, `pi`, `cursor`, `trae`, `trae-cn`, `zcode`, `qoder`, `copilot`, `mcode`, `antigravity`) | Never — note that the MCP proxy does not participate in derivation, so proxy-only read paths cannot resolve it |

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

For the full list of CLI environment variables, profile storage (`~/.openviking/ovcli.conf.<name>`), and scripted `ov config` commands, see [CLI Configuration and Profiles](../cli/cli-config.md). For an interactive CLI walkthrough, see [CLI Setup](../../getting-started/cli.md).
