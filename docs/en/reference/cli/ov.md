---
description: Complete command, subcommand, and flag reference for the ov CLI client.
---

# ov CLI Reference

`ov` is the Rust command-line client for OpenViking Server (also aliased as `openviking` when installed via the Python package, or installed standalone with `npm install -g @openviking/cli`). For HTTP endpoints and language SDKs, see [API Overview](../api/overview.md). For `ovcli.conf` profiles and environment variables, see [CLI Config and Profiles](./cli-config.md).

## Usage and Global Flags

```bash
ov [global-options] <command> [arguments] [command-options]
```

On first run, `ov` requires a display language (`ov language en` or `ov language zh-CN`, or `OPENVIKING_LANG` in non-interactive shells). `ov` has no `--config` flag; point it at another client config file using `OPENVIKING_CLI_CONFIG_FILE`.

| Flag | Values | Default | Description |
|---|---|---|---|
| `-o`, `--output` | `table`, `json` | `ovcli.conf` `output` (`table`) | Render human-readable tables or machine-readable JSON |
| `-c`, `--compact` | `true`, `false` (`--compact=false`) | `true` | Compact table/JSON formatting |
| `--account` | `<account>` | `ovcli.conf` `account` | Override `X-OpenViking-Account` header for this invocation |
| `--user` | `<user>` | `ovcli.conf` `user` | Override `X-OpenViking-User` header for this invocation |
| `--actor-peer-id` | `<id>` | `ovcli.conf` `actor_peer_id` | Send `X-OpenViking-Actor-Peer` scope header |
| `--view` | `<name>` | `ovcli.conf` `view` | Select a view for this command (`X-OpenViking-View`); see [Views](../../features/views.md) |
| `--sudo` | flag | `false` | Authenticate with `root_api_key` from `ovcli.conf`; supported **only** for `admin`, `system`, `reindex`, `task status`, and `task list` |
| `--profile` | flag | `false` | Request server cProfile output (`profile=1`; requires `server.profile_enabled: true`) |
| `-V`, `--version` | flag | — | Print CLI version |
| `-h`, `--help` | flag | — | Print command help (use `ov <command> --help`, not `ov help`) |

Legacy pre-command upload flags (`--progress`, `--no-progress`, `-v`/`--verbose`) remain accepted only on `add-resource`, `add-skill`, and `skills add`; prefer placing them after the subcommand name.

**Exit codes:** `0` success, `1` runtime/API error, `2` CLI usage, language-gate, or configuration error, `130` interrupted (`SIGINT`).

## Local and Interactive Commands

| Command | Signature & Key Options | Purpose |
|---|---|---|
| `ov config` | `ov config [show \| validate \| list \| switch [name] \| add ov-service\|custom \| edit <name> \| delete <name>]` | Manage `ovcli.conf` profiles (run without subcommand for interactive wizard). Full options in [CLI Config and Profiles](./cli-config.md) |
| `ov language` (`lang`) | `ov language [en\|zh-CN]` | Set CLI display language in `~/.openviking/ovcli.settings.conf` (interactive picker when omitted on TTY) |
| `ov version` | `ov version` | Print CLI version (does not require `ovcli.conf`) |
| `ov tui` | `ov tui [uri]` (default `/`) | Launch interactive terminal file explorer |
| `ov chat` | `ov chat [-m <text>] [-s <session-id>] [--sender <id>] [--stream <bool>] [--no-format] [--no-history]` | Chat with server-side VikingBot (reads `VIKINGBOT_ENDPOINT`, `OPENVIKING_URL`, `VIKINGBOT_API_KEY` when set) |

## Resources and Filesystem

### `ov add-resource`

Import a local file/directory, remote URL, Connector source, or OpenViking Assets manifest.

```bash
ov add-resource <path-or-url> [options]
ov add-resource -m <manifest.yaml> [--args <k:v|json>] [--wait]
```

| Option | Values / Default | Purpose |
|---|---|---|
| `-m`, `--manifest` | `<file>` | Apply an `openviking-assets/1` manifest (`--args` accepts local run options `catalog`, `dry_run`, `skip_failed`; conflicts with target/filter/ACL flags) |
| `--add-type` | `<type>` (e.g. `tos`, `git`) | Route verbatim path via server-side Connector (requires `--to`; conflicts with `--manifest`, `--parent`, `--parent-auto-create`) |
| `--to` | `<uri>` | Exact destination URI (must not already exist) |
| `--parent` | `<uri>` | Existing destination parent directory URI |
| `-p`, `--parent-auto-create` | `<uri>` | Destination parent URI, creating missing directories |
| `--wait` | flag | Wait for asynchronous ingestion and semantic processing to finish |
| `--processing-mode` | `semantic_and_vectors` (default), `vectors_only` | Post-ingestion processing level |
| `--include` / `--exclude` / `--ignore-dirs` | comma-separated globs/names | Local directory upload filters (merged additively with `ovcli.conf` `upload.*` and `.gitignore`) |
| `--strict` | flag | Fail directory import if unsupported files are encountered |
| `--no-directly-upload-media` | flag | Disable direct media file upload |
| `--watch-interval` | `<minutes>` | Register an auto-refresh Watch interval (`0` disables) |
| `--args` | `k:v` or JSON object | Parser/import arguments (e.g. `feishu_access_token:u-xxx`) or manifest run options |
| `--tags` / `--tag-mode` | `k=v,...` / `replace` (default), `append`, `clear` | Explicit retrieval tags applied after import |
| `--as-item` / `--item-attrs` | flag / flat JSON string map | Declare root as an Item with immutable attributes (commercial VikingDB only) |
| `--acl` | JSON object | Initial ACL, e.g. `'{"acl_mode":"restricted","entries":[]}'` |
| `--reason` / `--instruction` | `<text>` | Import context and custom processing instructions |
| `--progress` / `--no-progress` / `-v`, `--verbose` | flags | Override local upload progress and diagnostics |

### Directory, File, and Content Commands

| Command | Signature & Key Options | Purpose |
|---|---|---|
| `ov ls` (`list`) | `ov ls [uri]` (default `viking://`) `[-s/--simple] [-r/--recursive] [-a/--all] [-n/--node-limit 256] [--offset 0] [--limit <n>] [--sort-by name\|mtime] [--sort-order asc\|desc] [--include-abstract[=bool]] [--include-overview[=bool]] [-l/--abs-limit 256] [--overview-limit 4000] [-f/--fields <FIELDS>] [--tags k=v,...]` | List directory entries (`FIELDS`: `name,uri,path,type,size,mode,mtime,locked,id,count,tags,abstract,overview`) |
| `ov tree` | `ov tree <uri> [-L/--level-limit 3] [--directories-only] [-s/--simple] [-a/--all] [-n/--node-limit 256] [--offset 0] [--limit <n>] [--include-abstract[=bool]] [--include-overview[=bool]] [-l/--abs-limit 128] [--overview-limit 4000] [-f/--fields <FIELDS>] [--tags k=v,...]` | Display directory hierarchy |
| `ov stat` | `ov stat <uri>` | Show resource metadata |
| `ov read` | `ov read <uri> [--offset 0] [--limit -1]` | Read L2 file content (`--offset` is 0-indexed line offset; `--limit -1` reads to EOF) |
| `ov abstract` | `ov abstract <directory-uri>` | Read L0 abstract summary |
| `ov overview` | `ov overview <directory-uri>` | Read L1 directory overview |
| `ov get` | `ov get <uri> <local-path>` | Download file (including binaries/images) to a new local path |
| `ov write` | `ov write <uri> (--content <text> \| --from-file <path>) [--append \| --mode replace\|append\|create] [--wait] [--use-snapshot] [--processing-mode semantic_and_vectors\|vectors_only] [--defer-processing] [--tags k=v,...] [--tag-mode replace\|append\|clear] [--acl <json>]` | Write or append text content to a file URI |
| `ov mkdir` | `ov mkdir <uri> [--description <text>] [--as-item] [--item-attrs <json>] [--acl <json>]` | Create a directory |
| `ov rm` (`del`, `delete`) | `ov rm <uri> [-r/--recursive] [--wait]` | Delete a file or directory |
| `ov cp` | `ov cp <source> <target> [-r/--recursive]` | Copy a file or directory |
| `ov mv` (`rename`) | `ov mv <from-uri> <to-uri>` | Move or rename a file or directory |
| `ov attrs` | `ov attrs get <uri> [key]`<br>`ov attrs set-tags <uri> --tags <k=v,...> [--mode replace\|append\|clear] [--recursive]`<br>`ov attrs batch-set-tags <uri>... --tags <k=v,...> [--mode ...] [--recursive]` | Read extended attributes or update explicit retrieval tags (`append` supports `k=v`, `k+=n`, `k-=n`; hidden alias `ov set-tags` matches `attrs set-tags`) |
| `ov reindex` | `ov reindex <uri> [--mode vectors_only\|semantic_and_vectors] [--wait <bool>] [--force] [--tags k=v,...] [--tag-mode replace\|append\|clear] [--recursive <bool>]` | Rebuild vectors or semantic+vector artifacts (`--mode` defaults to `vectors_only`, `--wait` and `--recursive` default to `true`; supports `--sudo`) |

## Retrieval and Search

### `ov find` and `ov search`

```bash
ov find [query] [options]
ov search [query] [--search-type semantic|keywords] [--mode list|context] [--session-id <id>] [options]
```

| Option | Commands | Values / Default | Purpose |
|---|---|---|---|
| `--image` | `find`, `search` | `<path\|uri>` | Multimodal image query (local path, data URI, HTTP URL, or `viking://` URI) |
| `-u`, `--uri` | `find`, `search` | `<uri>` (default `""`) | Scope search to a target URI (`list` mode only for `search`) |
| `-n`, `--node-limit` (`--limit`) | `find`, `search` | integer (default `10`) | Max results (`find`: final results; `search`: per pass) |
| `-t`, `--threshold` | `find`, `search` | float | Minimum relevance score |
| `--after` / `--before` | `find`, `search` | `48h`, `7d`, `2026-03-10`, ISO-8601 | Time range bounds |
| `-L`, `--level` | `find`, `search` | `0,1,2` | Filter by layer (`0`=abstract, `1`=overview, `2`=file; ignored in `search --mode context`) |
| `--context-type` | `find`, `search` | `memory,resource,skill` | Restrict to context types |
| `--tags` | `find`, `search` | `k=v,...` | Require all matching explicit retrieval tags |
| `--read-content` | `find`, `search` | flag | Include full visible content for each matched URI (`list` mode only) |
| `--events-time-decay-protection` | `find`, `search` | `0` or `<n>m\|h\|d` | Event time-decay protection window |
| `--filter` | `find`, `search` | JSON object | Metadata filter JSON (`field=item_attrs` for Item attributes) |
| `--search-as-item` / `--aggregation` | `find`, `search` | flag / `max`, `sum` | Group chunks by Item root (commercial VikingDB only; conflicts with `--read-content` and decay protection) |
| `--search-type` | `search` | `semantic` (default), `keywords` | Semantic vector search vs BM25 keyword search |
| `--mode` | `search` | `list` (default), `context` | Return ranked hits or assembled context payload |
| `--session-id` | `search` | `<id>` | Enable session-aware intent analysis and query expansion |
| `--args` | `find`, `search` | JSON string | Extra backend parameters (e.g. BM25 `bm25_k1`/`bm25_b` or Item aggregation) |

### `ov grep` and `ov glob`

| Command | Signature & Key Options | Purpose |
|---|---|---|
| `ov grep` | `ov grep <pattern> -u <uri> [-u <uri>]... [-x/--exclude-uri <uri>] [-i/--ignore-case] [-l/--files-with-matches] [-a/--after-context 0] [-b/--before-context 0] [-n/--node-limit 256] [-L/--level-limit 10] [--tags k=v,...] [-f/--fields tags] [--strict]` | Specify a URI below the root with `-u`. The CLI rejects an omitted URI, `viking://`, or `viking:///`. You can repeat `-u`. `-l` prints only matching file URIs. |
| `ov glob` | `ov glob <pattern> [-u/--uri <uri>]... [-n/--node-limit 256] [-s/--simple] [--tags k=v,...] [-f/--fields <FIELDS>]` | Path glob search (`FIELDS`: `name,uri,path,type,size,mode,mtime,locked,id,tags`) |

## Sessions and Memory

| Command | Signature & Key Options | Purpose |
|---|---|---|
| `ov session new` | `ov session new [--session-id <id>] [--event-tags k=v,...] [--auto-commit-policy-json <json> \| --no-auto-commit]` | Create a session |
| `ov session list` | `ov session list` | List sessions |
| `ov session get` | `ov session get <session-id>` | Inspect session metadata and effective policy |
| `ov session get-session-context` | `ov session get-session-context <session-id> [--token-budget 128000]` | Fetch merged active messages and archive overview |
| `ov session get-session-archive` | `ov session get-session-archive <session-id> <archive-id>` | Read a specific completed archive |
| `ov session add-message` | `ov session add-message <session-id> --role <role> --content <text> [--peer-id <id>]` | Append a single message |
| `ov session add-messages` | `ov session add-messages <session-id> <messages-json>` | Append a JSON array of `{"role","content"}` objects |
| `ov session config set` | `ov session config set <session-id> [--event-tags k=v,... \| --no-event-tags] [--auto-commit-policy-json <json> \| --no-auto-commit]` | Update mutable session settings |
| `ov session commit` | `ov session commit <session-id> [--event-tags k=v,... \| --no-event-tags]` | Archive messages and trigger memory extraction |
| `ov session delete` | `ov session delete <session-id>` | Delete a session |
| `ov add-memory` | `ov add-memory <content>` | One-shot session create + add message(s) + commit (accepts plain text, a single JSON message object, or a JSON array of messages) |

## Skills, MCP, and Compile

### `ov skills` (and `ov add-skill`)

| Command | Signature & Key Options | Purpose |
|---|---|---|
| `ov skills add` (`ov add-skill`) | `ov skills add <source> [-s/--skill <NAME,...>\|'*'] [-l/--list] [-w/--wait] [-y/--yes] [-p/--parent-auto-create <uri>] [--progress\|--no-progress\|-v]` | Install skills from a local file/directory, Git repo, GitHub tree URL, or raw content (defaults to user-private skills) |
| `ov skills list` (`ls`) | `ov skills list [-n/--node-limit 1000] [-p/--uri <uri>]` | List installed skills (merged user + agent by default) |
| `ov skills find` | `ov skills find <query> [-n/--node-limit 10] [-t/--threshold <score>] [-L/--level 0,1,2] [-p/--uri <uri>]` | Semantic search over installed skills |
| `ov skills show` | `ov skills show <name> [-L/--level 0\|1\|2] [-f/--files] [--source] [--format table\|json] [-p/--uri <uri>]` | Inspect skill metadata, files, or `SKILL.md` content |
| `ov skills update` | `ov skills update [skill]... [-w/--wait] [-y/--yes] [-p/--parent-auto-create <uri>]` | Re-sync installed skills from their recorded source |
| `ov skills remove` (`rm`, `delete`) | `ov skills remove [skill]... [--all] [-y/--yes] [-p/--parent-auto-create <uri>]` | Remove one, several, or all installed skills |
| `ov skills validate` | `ov skills validate <path> [--strict]` | Validate a local `SKILL.md` or skill directory offline (does not require `ovcli.conf`) |

### `ov mcps`

Manage Streamable HTTP MCP servers, tool catalogs, and Live Context mounts (see [Live Context](../../features/live-context.md)).

| Command | Signature & Key Options | Purpose |
|---|---|---|
| `ov mcps add` | `ov mcps add <json> [-w/--wait] [-p/--uri <uri>]` | Register MCP server(s) from `{"mcpServers": {...}}` JSON |
| `ov mcps validate` | `ov mcps validate <json>` | Validate connectivity and tool discovery without registering |
| `ov mcps list` / `show` / `status` | `ov mcps list [-p <uri>]`<br>`ov mcps show\|status <name> [-p <uri>]` | List, inspect, or probe a registered MCP server |
| `ov mcps remove` | `ov mcps remove <name> [-p/--uri <uri>] [--unmount]` | Refuse removal with `CONFLICT` if associated mounts exist; `--unmount` deletes their nodes and mount records before removing the server |
| `ov mcps sync` | `ov mcps sync <name> [-w/--wait] [-p/--uri <uri>]` | Refresh a registered MCP server's tool catalog |
| `ov mcps find` | `ov mcps find <query> [-n/--limit 10] [-p/--uri <uri>]` | Search registered MCP tool catalogs (`limit` `1`–`100`) |
| `ov mcps invoke` | `ov mcps invoke <tool-uri> [--args <json>] [--timeout-seconds <sec>]` | Invoke a registered MCP tool |
| `ov mcps mount` | `ov mcps mount <mcp-tool-uri> <live-context-node-uri> --title <title> [--description <text>] [--timeout-seconds 60] [--args <json>] [-w/--wait]` | Mount an MCP tool as a Live Context Markdown node |
| `ov mcps unmount` | `ov mcps unmount <live-context-node-uri> [-w/--wait]` | Remove a Live Context mount |
| `ov mcps mounts` | `ov mcps mounts [--mcp <name>] [--tool <tool>] [--status VALID,REVIEW,INVALID,REMOVED,UNKNOWN] [-p/--uri <uri>] [--offset <N>] [--limit <N>]` | List Live Context mounts in both spaces; `--uri` filters by node URI or directory; defaults to offset 0 and limit 100 (maximum 1000) |

### `ov compile`

Run or save VikingBot Skill compilation jobs (see [Context Compilation](../../features/context-compilation.md)).

| Command | Signature & Key Options | Purpose |
|---|---|---|
| `ov compile` (one-off) | `ov compile --from <uri,...> --to <uri> --skill <uri\|memory> [--instruction <text>] [--args <json>]` | Submit a one-off compilation task (omit `--from` with `--skill memory` to consolidate `--to` in place) |
| `ov compile --compile-name` | `ov compile --compile-name <name> [--idempotency-key <key>] [--args <json>]` | Run a saved configuration. Pass `--args '{"is_full_mode":true}'` to force a full compile for this run only. Reuse `--idempotency-key` across retries. Omit `--from`, `--to`, `--skill`, and `--instruction` when running by name. |
| `ov compile create` | `ov compile create --compile-name <name> --from <uri,...> --to <uri> --skill <uri> [--instruction <text>] [--args <json>]` | Save a named Compile configuration without executing it |
| `ov compile list` / `get` / `update` | `ov compile list [--compile-name <name>] [--scope account] [--limit 20] [--cursor <c>]`; `ov compile get <name>`; `ov compile update <name> [--auto-update true\|false] [--update-schedule <json>] [--args <json>] [--unset-arg <key>]` | List, inspect, and merge-update saved configurations (sends saved `revision` automatically to detect concurrent edits; `--unset-arg` removes top-level arg keys) |
| `ov compile runs` | `ov compile runs list <name> [--limit 5] [--cursor <c>]`; `ov compile runs get <name> <task_id>`; `ov compile runs outputs <name> <task_id> [--limit 20] [--cursor <c>]` | Inspect run history, task status, and generated outputs |
| `ov compile memory` | `ov compile memory [--to viking://~/memories] [--instruction <text>] [--args <json>]` | Consolidate existing memories in place |
| `ov compile rules` | `ov compile rules [--instruction <text>] [--from <uri,...>]` | Compile rules into the current user's rules directory. Supply `--instruction`, `--from`, or both. |

## Snapshots and OVPack Transfer

### `ov snapshot`

| Command | Signature & Key Options | Purpose |
|---|---|---|
| `ov snapshot commit` | `ov snapshot commit -m <msg> [--paths <uri,...>] [--branch main] [--author-name <name>] [--author-email <email>]` | Create a snapshot commit (`--paths` required for USER/ADMIN; only local ROOT may omit for full account tree) |
| `ov snapshot restore` | `ov snapshot restore <source-commit> [project-dir] [--file <uri> [--current-commit-id <oid>]] [--branch main] [--dry-run] [-m <msg>] [--author-name <name>] [--author-email <email>]` | Restore a single file (`--file`, requires 40-char commit ID), directory, or full tree |
| `ov snapshot show` | `ov snapshot show <ref> [--path <uri>] [--out-file <file>]` | Show commit metadata or export a single file blob |
| `ov snapshot log` | `ov snapshot log [--branch main] [--limit 20] [--offset 0] [--paths <uri,...>]` | View commit history (newest first) |
| `ov snapshot diff` | `ov snapshot diff <uri> [--from <ref>] --to <ref>` | Diff one file across two snapshots |
| `ov snapshot diff-paths` | `ov snapshot diff-paths --paths <dir-uri,...> [--from <ref>] --to <ref> [--offset 0] [--limit 100]` | List changed source files under directories between snapshots (`limit` `1`–`1000`) |
| `ov snapshot ignore-get` / `ignore-set` / `ignore-delete` | `ov snapshot ignore-get`<br>`ov snapshot ignore-set (--content <text> \| --file <path>)`<br>`ov snapshot ignore-delete` | Manage account `.ovgitignore` rules |

### `ov export`, `ov backup`, `ov import`, and `ov restore`

| Command | Signature & Key Options | Purpose |
|---|---|---|
| `ov export` | `ov export <uri> [output] [--include-vectors] [--max-part-size [256MB]] [--max-download-mbps 20] [--wait true\|false]` | Export a URI subtree as `.ovpack` or a multi-part bundle directory (`output` required when `--wait true`) |
| `ov backup` | `ov backup [output] [--include-vectors] [--max-part-size [256MB]] [--max-download-mbps 20] [--wait true\|false]` | Back up all public OpenViking scopes as a restore-only `.ovpack` |
| `ov import` | `ov import <path> <target-uri> [--on-conflict fail\|overwrite\|skip] [--vector-mode auto\|recompute\|require] [--wait true\|false]` | Import a `.ovpack` file, bundle directory, or `manifest.json` into `<target-uri>` |
| `ov restore` | `ov restore <path> [--on-conflict fail\|overwrite\|skip] [--vector-mode auto\|recompute\|require] [--wait true\|false]` | Restore a backup `.ovpack` to its original public scope roots |

## Tasks and Watches

| Command | Signature & Key Options | Purpose |
|---|---|---|
| `ov wait` | `ov wait` | Wait until queued asynchronous processing completes |
| `ov task status` | `ov task status <task-id>` | Inspect async task progress/result (supports `--sudo`) |
| `ov task cancel` | `ov task cancel <task-id>` | Request cancellation of a running/pending task |
| `ov task list` | `ov task list [--task-type <type>] [--status pending\|running\|cancelling\|completed\|failed\|cancelled]` | List tracked tasks (supports `--sudo`) |
| `ov task watch ls` | `ov task watch ls [--active-only]` | List auto-refresh Watch subscriptions |
| `ov task watch show` / `rm` / `pause` / `resume` / `trigger` | `ov task watch <action> <task-id\|to-uri>` | Inspect, delete, pause, resume, or immediately trigger a Watch |
| `ov task watch update` | `ov task watch update <task-id\|to-uri> [--interval <min>] [--active true\|false] [--reason <text>] [--instruction <text>]` | Update mutable Watch properties (at least one flag required) |

## Access Control, Privacy, and Administration

### `ov acl`

| Command | Signature & Key Options | Purpose |
|---|---|---|
| `ov acl get` | `ov acl get <uri>` | Show effective ACL entries and mode for a URI |
| `ov acl set` | `ov acl set <uri> [--entry <spec>]... [--acl-mode inherit\|restricted]` | Replace ACL entries and/or mode |
| `ov acl grant` | `ov acl grant <uri> --principal <principal> --level <level>` | Grant permission to a principal |
| `ov acl revoke` | `ov acl revoke <uri> --principal <principal>` | Revoke a principal's direct grant |
| `ov acl rm` | `ov acl rm <uri>` | Remove explicit ACL overrides on a URI |

### `ov view`

Manage the current user's view definitions; no view selection is needed. See [Views](../../features/views.md) for the definition format.

| Command | Signature & Key Options | Purpose |
|---|---|---|
| `ov view create` | `ov view create -f <file> [--source-key-env <NAME>]...` | Create or replace a view from a JSON definition; `--source-key-env` names the environment variable that holds a source user's API key, pass it once per source user |
| `ov view list` | `ov view list` | List view names |
| `ov view get` | `ov view get <name>` | Show a view definition |
| `ov view delete` | `ov view delete <name>` | Delete a view definition and keep source data |

### `ov privacy`

Manage versioned private credentials and execute local commands with automatic secret masking.

| Command | Signature & Key Options | Purpose |
|---|---|---|
| `ov privacy categories` / `list` | `ov privacy categories`<br>`ov privacy list <category>` | List privacy categories or targets within a category |
| `ov privacy tree` | `ov privacy tree [--category <cat>] [--references]` | Display active targets and field names without revealing values |
| `ov privacy get` | `ov privacy get <category> <target-key>` | Read active target entry metadata |
| `ov privacy reference` | `ov privacy reference <category> <target-key> [field]` | Print owner-bound <code v-pre>{{ov_privacy:...}}</code> reference(s) without exposing values |
| `ov privacy resolve` | `ov privacy resolve (<reference\|uri> \| <category> <target-key> <field>)` | Reveal one active field value for immediate use |
| `ov privacy run` | `ov privacy run [--env NAME=ref]... [--env-file <path>]... -- <command> [args...]` | Run a local program with resolved <code v-pre>{{ov_privacy:...}}</code> references and masked stdout/stderr (set `OPENVIKING_PRIVACY_RUN_STRICT=1` to skip arg interpolation) |
| `ov privacy upsert` | `ov privacy upsert <category> <target-key> (--values-json <json> \| --values-file <path> \| --field k=v...) [--change-reason <text>] [--labels-json <json>]` | Create or update a versioned privacy target (`--key` is a compatibility alias for `--field`) |
| `ov privacy versions` / `version` / `activate` | `ov privacy versions <cat> <key>`<br>`ov privacy version\|activate <cat> <key> <ver>` | List versions, inspect a version, or activate a specific version |
| `ov privacy delete` | `ov privacy delete (<ref\|uri> \| <cat> <key> [field]) [--yes]` | Delete a target or remove an active field |
| `ov privacy scan` | `ov privacy scan --uri <uri> [--fix] [--node-limit 1000]` | Scan persisted content for registered privacy values (`--fix` rewrites unambiguous matches) |

### `ov admin`

Requires ROOT (`ov --sudo admin ...`) or Account ADMIN credentials depending on scope.

| Group | Commands |
|---|---|
| Accounts (ROOT) | `ov admin create-account <account-id> --admin <user-id> [--seed <seed>] [--user-config-json <json>]`<br>`ov admin list-accounts [--name <pattern>] [--limit <n>] [--page 1]`<br>`ov admin delete-account <account-id>`<br>`ov admin set-account-settings <account-id> --acl-enabled <true\|false>` |
| Users | `ov admin register-user <account-id> <user-id> [--role admin\|user\|global] [--seed <seed>] [--user-config-json <json>]`<br>`ov admin list-users <account-id> [--name <pattern>] [--role <role>] [--limit <n>] [--page 1] [--reveal-api-keys]`<br>`ov admin set-role <account-id> <user-id> <admin\|user>`<br>`ov admin regenerate-key <account-id> <user-id> [--seed <seed>]` (self-rotation also updates active `ovcli.conf`)<br>`ov admin remove-user <account-id> <user-id>` |
| Groups | `ov admin create-group <account-id> <group-id>`<br>`ov admin list-groups <account-id>`<br>`ov admin list-group-members <account-id> <group-id>`<br>`ov admin add-group-member <account-id> <group-id> <user-id>`<br>`ov admin remove-group-member <account-id> <group-id> <user-id>`<br>`ov admin delete-group <account-id> <group-id>` |
| File Freeze | `ov admin freeze-file <account-id> <user-id> <path>` (max 10 paths per account)<br>`ov admin unfreeze-file <account-id> <user-id> <path>`<br>`ov admin frozen-file-status <account-id> <user-id> <path>` |

## Health, System, and Observability

| Command | Signature & Key Options | Purpose |
|---|---|---|
| `ov health` | `ov health` | Quick server health check |
| `ov status` | `ov status [--verbose]` | Show server component status (`--verbose` prints full tables) |
| `ov system` | `ov system health \| status \| wait`<br>`ov system consistency <uri>`<br>`ov system crypto init-key [-f/--output-file ~/.openviking/master.key]` | System diagnostics, FS/VectorDB consistency check, and local 32-byte encryption root key generation (supports `--sudo`) |
| `ov observer` | `ov observer queue \| vikingdb \| models \| retrieval \| filesystem (fs) \| system` | Inspect runtime queue, vector DB, model, retrieval, filesystem, and system metrics |

## Related Pages

- [CLI Config and Profiles](./cli-config.md)
- [openviking-server Reference](./openviking-server.md)
- [Client Config (ovcli.conf)](../config/client.md)
- [CLI Setup](../../getting-started/cli.md)
