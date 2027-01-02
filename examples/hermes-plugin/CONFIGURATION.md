# Configuration

Configure the active profile with `hermes memory setup`. Connection settings resolve in Python before invoking the shared flow. The profile's `memory.openviking` settings and secret scope remain authoritative; linked `ovcli.conf` profiles continue to work for automatic capture and recall.

```yaml
memory:
  provider: openviking
  openviking:
    endpoint: http://127.0.0.1:1933
    agent: hermes
    recall_scope: shared
    recall_limit: 6
    recall_score_threshold: 0.15
    recall_timeout_seconds: 4
    profile_token_budget: 6000
    commit_token_threshold: 20000
```

Connection values use `OPENVIKING_ENDPOINT`, `OPENVIKING_API_KEY`, `OPENVIKING_ACCOUNT`, `OPENVIKING_USER` and `OPENVIKING_AGENT`. Store secrets in the profile `.env`. A linked profile uses `use_ovcli_config: true` and `ovcli_config_path`; `OPENVIKING_CLI_CONFIG_FILE` can select its path. Multiplexed gateway profiles resolve their own environment, not the launch profile's credentials.

## MCP credentials

Setup writes `trust: untrusted` for remote endpoints. Hermes applies its MCP approval gate to these tools; unattended calls can be blocked without approval. Plain HTTP loopback endpoints (`localhost`, `127.0.0.1`, `::1`), including Quick Local, use `trust: full`. This tool policy is separate from OpenViking authentication and account/user headers. Existing entries change only when setup replaces them; rerun setup or set `mcp_servers.openviking.trust: untrusted`, then restart Hermes or use `/reload-mcp`.

The wizard writes the server endpoint plus `/mcp` and headers for the configured actor. Without a key, trusted identity uses account/user headers. An API key is represented as `${OPENVIKING_API_KEY}` in both `X-API-Key` and `Authorization: Bearer …`; the key itself stays in the profile `.env`.

When the key exists only in a linked `ovcli.conf`, setup explains how to move it into the profile `.env` and leaves MCP unconfigured until that step is complete. It never copies the clear key into `config.yaml`. Operator extra headers are supported, with reserved `X-OpenViking-*` names filtered out. Secret header values are kept in profile environment variables and referenced by placeholders.

Quick Local uses `${OPENVIKING_QUICK_LOCAL_API_KEY}` and explicit `default` account/user plus actor `hermes`. Its own connection ignores ordinary connection environment overrides; setup and runtime read the managed configuration. Keep the private configuration files at mode 0600.

## Automatic context settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `agent_source` | `static` | Set to `git` to opt into per-repository assistant peers in CLI sessions. |
| `recall_scope` | `shared` when unset | `shared` searches all peers; `peer` limits reads to the current sender. |
| `recall_limit` | 6 | Maximum recalled items. Shared flow caps this at 50. |
| `recall_max_tokens` | Server default | Token budget for dynamic recall, independent of `profile_token_budget`. Integers are clamped to 64–32,000. Leave unset to omit `max_tokens` from the search request. |
| `recall_score_threshold` | 0.15 | Minimum relevance score. |
| `recall_timeout_seconds` | 4 | Recall request deadline; capped at 6 seconds within the process budget. |
| `recall_compress` | `off` | `off`, `server`, or `auto`; no local compressor. |
| `recall_prefer_abstract` | false | Prefer summaries when enabled. |
| `profile_token_budget` | 6000 | Session/peer profile budget. |
| `commit_token_threshold` | 20000 | Server session policy token threshold. |

Their `OPENVIKING_<SETTING>` forms override YAML. The four retired keys listed in the README no longer affect behavior. The server also receives the shared idle commit policy; idle extraction requires server-side `memory.session_auto_commit.enabled`.

## State and isolation

All generated state is under the active `$HERMES_HOME/openviking/`: `hooks/` holds flow state and locks, `pending/` holds offline writes, and `state/` holds shared caches. The child starts in `$HERMES_HOME`, receives only explicitly translated OpenViking variables, and has both shared-library config paths pointed at nonexistent files. Its host reports `cwd: null`, so chat events do not load workspace settings.

With `memory.openviking.agent_source: git`, the CLI resolves its assistant peer once at initialization. An explicit `agent` takes precedence. Otherwise the bridge uses the normalized Git origin of the launch directory. Clones with the same origin share a peer. Without a usable origin the peer stays empty. Set `recall_scope: peer` to scope automatic recall to this peer. CLI user messages keep their existing attribution. Gateway conversations and the separate MCP configuration are unchanged.

The bridge inherits only the runtime, locale, temporary-directory, proxy and CA variables listed in `_flow.py`. Resolved OpenViking settings and `HERMES_HOME` come from the active profile. Unrelated provider/bot credentials and executable-loading settings such as `NODE_OPTIONS` are not forwarded. Connection-specific header secrets must use the profile's `OPENVIKING_EXTRA_HEADERS` configuration.

`pending_sessions/` and `runs/` are old migration files. Recovery directly commits only markers belonging to a matching connection and a dead owner, deleting successful markers. Old run-lock pathnames remain stable so concurrent recovery uses the same inode. Remove stale run files only while all Hermes processes using that profile are stopped.

Native mirrors use `memory_mirror_registry.json` to preserve exact entry identity. A successful native add is mirrored to preferences or patterns; replacement/removal requires the host's authoritative previous entry. Failed native operations have no remote effect. Unknown old entries are not guessed.
