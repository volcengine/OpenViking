---
description: Reference for ovcli.conf file resolution, multi-profile management with ov config, credential precedence, and CLI environment variables.
---

# CLI Configuration and Profiles

This page documents how the `ov` CLI locates `ovcli.conf`, manages named connection profiles with `ov config`, resolves credentials and display language, and reads environment variables. For the full `ovcli.conf` JSON schema, `plugin` settings, and repository workspace layers, see [Client Configuration](../config/client.md).

## Configuration Files

| File | Default Path | Purpose |
|---|---|---|
| Active CLI config | `~/.openviking/ovcli.conf` | Connection URL, credentials, identity headers, command defaults, upload filters, and optional `plugin` block |
| Named profiles | `~/.openviking/ovcli.conf.<name>` | Saved server profiles stored beside the active config file |
| CLI UI settings | `~/.openviking/ovcli.settings.conf` | Display language saved by `ov language` (`{"language": "en"}` or `{"language": "zh-CN"}`) |
| Assets credentials | `~/.openviking/openviking_assets_credentials.yaml` | Optional alias-to-credentials YAML used by `ov add-resource -m <manifest.yaml>` |

Minimal `ovcli.conf` for a remote API-key server:

```json
{
  "url": "https://openviking.example.com",
  "api_key": "<user-or-admin-key>",
  "timeout": 120,
  "output": "table"
}
```

## Config File Resolution

### `ov` CLI

`ov` resolves the effective config path in two steps:

1. `OPENVIKING_CLI_CONFIG_FILE` (if set and non-empty). This path is authoritative; an empty value is a configuration error, and a missing file fails any command that requires a server connection.
2. Default path `~/.openviking/ovcli.conf`.

The following local commands work without an existing `ovcli.conf`: `ov config` (interactive manager), `ov config add`, `ov config edit`, `ov config delete`, `ov config list`, `ov config switch`, `ov skills validate`, `ov language`, and `ov version`. All other commands require the resolved `ovcli.conf` file to exist.

> The Python HTTP SDK (`SyncHTTPClient` / `AsyncHTTPClient`) uses a four-level lookup (`config_path` argument → `OPENVIKING_CLI_CONFIG_FILE` → `~/.openviking/ovcli.conf` → `/etc/openviking/ovcli.conf`), and explicit constructor parameters override file values.

### Named Profiles

`ov config list`, `switch`, `add`, `edit`, and `delete` store named profiles in the same directory as the effective active config file:

```text
<active-config-dir>/ovcli.conf.<name>
```

When `OPENVIKING_CLI_CONFIG_FILE` is unset, named profiles live at `~/.openviking/ovcli.conf.<name>`.

## Managing Profiles with `ov config`

Run `ov config` with no arguments to open the interactive manager, or use subcommands for scripting and agent automation:

| Subcommand | Signature | Purpose |
|---|---|---|
| `ov config` | `ov config` | Open interactive profile manager (add, edit, switch, delete) |
| `ov config show` | `ov config show` | Print the active config with secrets masked |
| `ov config validate` | `ov config validate` | Validate JSON syntax, runtime values, server reachability, and auth |
| `ov config list` | `ov config list` | List saved profiles and highlight the active one |
| `ov config switch` | `ov config switch [name]` | Activate `<name>` (opens interactive selector when omitted) |
| `ov config add ov-service` | `ov config add ov-service [options]` | Non-interactively add an OpenViking Managed Service profile |
| `ov config add custom` | `ov config add custom [options]` | Non-interactively add a self-hosted / custom URL profile |
| `ov config edit` | `ov config edit <name> [options]` | Non-interactively edit or rename a saved profile |
| `ov config delete` | `ov config delete <name> [--force]` | Delete a saved profile (`--force` deletes even if unparseable) |

### Options for `ov config add` and `ov config edit`

| Option | Commands | Purpose |
|---|---|---|
| `--name <name>` | `add ov-service`, `add custom` | Saved profile name (pass explicitly for idempotent agent retries; auto-generated when omitted) |
| `--new-name <name>` | `edit` | Rename an existing saved profile |
| `--provider <volcengine\|byteplus>` | `add ov-service` | Managed service provider, which sets the endpoint URL (default `volcengine`; use `byteplus` with a BytePlus API key) |
| `--url <url>` | `add custom`, `edit` | Server endpoint URL |
| `--api-key-env <ENV>` | `add`, `edit` | Read `api_key` from environment variable `<ENV>` and write it into the profile |
| `--api-key-stdin` | `add`, `edit` | Read `api_key` from standard input (conflicts with `--api-key-env` and `--root-api-key-stdin`) |
| `--clear-api-key` | `edit` | Remove `api_key` from the profile |
| `--root-api-key-env <ENV>` | `add custom`, `edit` | Read `root_api_key` from environment variable `<ENV>` and write it into the profile |
| `--root-api-key-stdin` | `add custom`, `edit` | Read `root_api_key` from standard input |
| `--clear-root-api-key` | `edit` | Remove `root_api_key` from the profile |
| `--account <account>` | `add`, `edit` | Set `account` (`X-OpenViking-Account`) |
| `--user <user>` | `add`, `edit` | Set `user` (`X-OpenViking-User`) |
| `--activate` | `add`, `edit` | Copy the validated profile to the active config file |
| `--force` | `add`, `edit`, `delete` | Overwrite an existing profile (or delete a malformed one) |

### Profile Switching Behavior

- `ov config switch <name>` copies `ovcli.conf.<name>` onto the **effective active file** — including whatever path `OPENVIKING_CLI_CONFIG_FILE` points to. Unset `OPENVIKING_CLI_CONFIG_FILE` first if you intend to switch `~/.openviking/ovcli.conf`.
- If `OPENVIKING_CLI_CONFIG_FILE` points directly to a named file `ovcli.conf.<name>`, that profile is shown as active and cannot be deleted or renamed while selected.
- Editing or renaming a profile preserves extra top-level keys such as `plugin`. Switching preserves the active file's existing `plugin` section if the incoming profile omits `plugin`; if the incoming profile explicitly sets `plugin`, the incoming value wins.
- New `ov` invocations immediately read the updated file; long-running agent plugins must restart before picking up changes.

### Scripted Setup Examples

Add and activate a profile without putting secrets in shell history:

```bash
export OPENVIKING_API_KEY="your-user-or-admin-key"
ov config add custom \
  --name prod \
  --url https://openviking.example.com \
  --api-key-env OPENVIKING_API_KEY \
  --activate

ov config validate
ov health
```

Or read the key from standard input:

```bash
printf '%s' "$MY_SECRET_KEY" | ov config add custom \
  --name staging \
  --url https://staging.openviking.example.com \
  --api-key-stdin \
  --activate
```

For a managed service profile, choose the provider with `--provider`, for example BytePlus:

```bash
ov config add ov-service \
  --provider byteplus \
  --name byteplus \
  --api-key-env OPENVIKING_API_KEY \
  --activate
```

## Credential, Identity, and Option Precedence

### API Key Selection

| Mode | Precedence (Highest First) |
|---|---|
| `ov --sudo <cmd>` | `ovcli.conf` `root_api_key` only (fails with exit code `2` if unset; `--sudo` is accepted only on `admin`, `system`, `reindex`, `task status`, and `task list`) |
| Normal `ov <cmd>` | `ovcli.conf` `api_key` → `ovcli.conf` `root_api_key` fallback → unauthenticated (local `dev` server only) |
| Python HTTP SDK | Explicit constructor `api_key` → `ovcli.conf` `api_key` (does **not** fall back to `root_api_key`) |

### Request Headers and Command Options

| Setting | Precedence (Highest First) |
|---|---|
| `X-OpenViking-Account` | `--account` flag → `ovcli.conf` `account` |
| `X-OpenViking-User` | `--user` flag → `ovcli.conf` `user` |
| `X-OpenViking-Actor-Peer` | `--actor-peer-id` flag → `ovcli.conf` `actor_peer_id` → legacy `ovcli.conf` `agent_id` (`actor_peer_id` and `agent_id` cannot both be set in the file) |
| `X-Gateway-Token` | `ovcli.conf` `gateway_token` → `ovcli.conf` `extra_headers["X-Gateway-Token"]` (case-insensitive; stripped from regular extra headers and reserved for gateway challenge retries) |
| Output format | `-o` / `--output` flag → `ovcli.conf` `output` → `"table"` |
| Profiling / Upload UI | `--profile`, `--progress` / `--no-progress`, `-v` / `--verbose` → `ovcli.conf` booleans |
| Upload filters (`add-resource`) | CLI `--ignore-dirs`, `--include`, `--exclude` are **merged additively** with `ovcli.conf` `upload.*` (plus `.gitignore`) |

### Display Language Precedence

1. Saved language in `~/.openviking/ovcli.settings.conf` (written by `ov language en` or `ov language zh-CN`)
2. `OPENVIKING_LANG` environment variable (`en`, `zh`, `zh-CN`, etc.)
3. POSIX locale variables in order: `LC_ALL` → `LC_MESSAGES` → `LANG`
4. Fallback: `en`

In non-interactive environments (CI, containers, agent shells), if `~/.openviking/ovcli.settings.conf` has no saved language, set `OPENVIKING_LANG=en` (or `zh-CN`) or run `ov language en` once to pass the first-run language gate.

## CLI Environment Variables

| Variable | Read By | Effect |
|---|---|---|
| `OPENVIKING_CLI_CONFIG_FILE` | `ov`, Python HTTP SDK | Authoritative path to `ovcli.conf` (overrides `~/.openviking/ovcli.conf`) |
| `OPENVIKING_LANG` | `ov` | Display language (`en` or `zh-CN`) when no language is saved in `ovcli.settings.conf`; satisfies non-interactive language gate |
| `OPENVIKING_UPLOAD_MODE` | `ov` | Temporary upload backend for local files: `local` or `shared` (the Rust CLI does not read `upload.mode` from `ovcli.conf`) |
| `OPENVIKING_PRIVACY_RUN_STRICT` | `ov privacy run` | When set to `1`, disables resolving <code v-pre>{{ov_privacy:...}}</code> placeholders inside command arguments (env injection via `--env`/`--env-file` remains active) |
| `OPENVIKING_ASSETS_CREDENTIALS_FILE` | `ov add-resource -m` | Path to OpenViking Assets credentials YAML (default `~/.openviking/openviking_assets_credentials.yaml`) |
| `VIKINGBOT_ENDPOINT` | `ov chat` | Direct VikingBot endpoint override |
| `OPENVIKING_URL` | `ov chat` (and agent plugins) | Fallback base URL for `ov chat` (`<OPENVIKING_URL>/bot/v1`) when `VIKINGBOT_ENDPOINT` is unset. General `ov` commands read `url` from `ovcli.conf` instead |
| `VIKINGBOT_API_KEY` | `ov chat` | Optional API key override for `ov chat` |
| `OPENVIKING_API_KEY` (or custom `<ENV>`) | Agent plugins, SDK scripts, `ov config add/edit --api-key-env` | Not implicitly read by general `ov` commands; pass `--api-key-env OPENVIKING_API_KEY` to store it in a profile, or use it directly with memory plugins |

## Related Pages

- [`ov` CLI Reference](./ov.md)
- [Client Configuration (`ovcli.conf`)](../config/client.md)
- [`openviking-server` CLI Reference](./openviking-server.md)
- [CLI Setup](../../getting-started/cli.md)
