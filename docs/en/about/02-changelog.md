# Changelog

All notable changes to OpenViking will be documented in this file.
This changelog is automatically generated from [GitHub Releases](https://github.com/volcengine/OpenViking/releases).

> Release entries describe behavior at that version, including commands and defaults that may since have changed. Use the current [deployment guide](../guides/03-deployment.md) for installation. Before any historical upgrade step that clears a workspace, stop writes and make a restorable backup; never apply those cleanup instructions to an unrelated upgrade.

## Unreleased

- **OpenViking Gateway renamed to OpenViking Context API (new `/context` prefix, upgrade action for path-routing proxies)**:
  - OpenViking Gateway is now called **OpenViking Context API** (`OpenViking 上下文 API`), and its Beta label is removed. All code, config, command and credential identifiers (`openviking-gateway`, `gateway` config section, `OPENVIKING_GATEWAY_*`, `ovgw_` and `ovgm_` keys, doc slugs and the `/studio/admin/gateway` route) stay the same.
  - The primary URL prefix is now `/context` (`/context/v1`, `/context/api/v3`, `/context/uploads`, `/context/downloads`, `/context/admin/...`), and server-generated setup guide URLs and tool upload/download links now use `/context`. The `/gateway` prefix is deprecated and will be removed soon; migrate existing setups to `/context`.
  - Reverse proxies that forward all paths need no change. Deployments whose reverse proxy only forwarded `/gateway` must forward `/context` (tool upload and download links always point to `/context/...`), and existing clients should switch from `/gateway` to `/context` before `/gateway` is removed.
  - The setup wizards (`openviking-server init` and `openviking-gateway init`) and Studio navigation/page headers now use **OpenViking Context API** / **Context API** (`OpenViking 上下文 API` / `上下文 API`), including the `Enable OpenViking Context API on the same port?` prompt and `Update Context API` menu item.
- **LangGraph Store discovery errors**: Non-semantic `search()` and
  `list_namespaces()` now propagate backend listing failures, including permission
  and availability errors. Explicitly missing namespace roots still return empty results.
- **Legacy session migration removed (breaking change)**: Removed the legacy
  implementation, `ov admin migrate` (including `--cleanup`), and the corresponding
  Python, TypeScript, and Go SDK methods. The ROOT-only `POST /api/v1/admin/migrate`
  endpoint remains reserved and currently returns `400 / INVALID_ARGUMENT` without
  creating a task. New releases no longer
  provide migration or cleanup of legacy 0.3.x sessions; upgrading does not move or
  delete those old directories. Migrated sessions and normal session operations
  are unaffected.
- **Gateway deployment and behavior**:
  - New standalone Helm chart, `deploy/helm/openviking-gateway`: one SQLite replica with a
    PVC, or several replicas sharing Redis. Until a release includes these features, set
    `image.tag` explicitly; see the [operations guide](../guides/22-gateway-operations.md#helm).
  - New opt-in settings: `storage` (Redis), `management_api`, `openviking_keys`, `tenancy`,
    `default_upstreams` and `default_profile`, `request_log_sink` and `keep_alive_seconds`.
    SQLite remains the default storage.
  - New `X-OpenViking-Upstream-URL` request header picks one of the allowed upstreams by its
    Base URL; see [Pick the upstream per request](../gateway/07-upstreams.md#upstream-url-header).
  - `session_ttl_days` is replaced by `session_ttl_seconds` (at least 3600), so sessions can
    expire in under a day. The old setting is ignored with a startup warning; set the new one
    when upgrading.
  - `session_ttl_seconds` now defaults to one day (`86400`) instead of 30 days, and the Helm chart no longer sets it to seven days (upgrade action). A conversation idle for longer loses its gateway state: when it continues, the memory, tool results and summaries added earlier are not put back and its whole history is saved again into a new OpenViking session. Set `session_ttl_seconds` to keep a longer retention.
  - Behavior changes with no configuration change: standalone keep-alive rises from 5 to 75
    seconds; a gateway bound to a public address waits and retries at startup while
    OpenViking is unreachable or returns 5xx; idle SSE streams carry a comment heartbeat every
    15 seconds; and a request whose key OpenViking refuses with 402 or 403 is rejected instead of
    forwarded.
  - Saving conversations (upgrade action): the request that ends a turn writes it to OpenViking right after its reply, with no wait for the next message or for 10 quiet minutes; a reply that hands the turn to client tools saves nothing until the turn ends. Regenerated, edited and client-compacted histories go on in the same OpenViking session, which then keeps both versions. The gateway stores no conversation text for saving and does not retry writes: each finished turn gets one attempt, a failure shows as `capture_status: "failed"` with `capture_reason` on the request record, and the next finished turn writes what is missing. Request records gain `capture_messages` and `openviking_session`; the `retrying`, `paused` and `lost` statuses, `kind: capture` records and `capture_retry_at` are gone; `/overview` reports `capture_issues` as `{"failed": n}`; and the status line's `capture` keeps only `delivered` and `failed`. The gateway still commits by default, by the profile's `commit_tokens`, `keep_recent_messages` (now a plain message count, not rounded to whole turns) and `idle_seconds`; the idle wait is recorded with the conversation's saving state, so when the gateway process that saved the turn restarts or is replaced, any gateway process makes the commit within a minute or two of its due time. The new `openviking_auto_commit: true` leaves both commits to OpenViking's session auto-commit, whose idle commit needs `memory.session_auto_commit.enabled: true` on the server. `capture_concurrency` and `capture_delivery_records` are removed and ignored with a startup warning. On upgrade, a last turn that was queued but not yet written is written by the conversation's next turn, not in the background; during a rolling upgrade on shared storage, a replica of the earlier version forwards requests without memory for conversations a new replica has already handled, until it is replaced; going back to the earlier version needs fresh gateway storage.
  - Context profiles now select every OpenViking tool by default, including the ones that change data such as `forget` and `set_acl`; earlier releases left 8 of them unchecked. Saved profiles and ongoing conversations keep their tools. Accounts without a saved `default` profile, and management API requests that omit `disabled_tools`, now get every tool; set `default_profile.disabled_tools` or save a `default` profile to keep the old selection.
  - `X-OpenViking-Context` can only narrow tool access: `disabled_tools` adds to the profile's exclusions and `gateway_tools` cannot turn tools back on. Clients that sent `{"disabled_tools":[]}` or `{"gateway_tools":true}` to get tools the profile withholds no longer get them; change the profile instead.
  - The `file` request log sink rotates like the server's usage log (upgrade action): every hour (`request_log_rotation_interval_hours`), keeping 168 old files (`request_log_backup_count`) named after the UTC hour they started, such as `requests.jsonl.2026-01-31_13`, instead of `requests.jsonl.1` … `.4` at 256 MiB. It also creates a missing parent directory. `request_log_max_bytes` is ignored with a startup warning; update log collectors that match the old file names, and delete the old `requests.jsonl.1` … `.4` files, which are not removed automatically.
- **Volcengine KMS `key_file` (upgrade action)**: `encryption.volcengine_kms.key_file` now takes
  effect for the server and the gateway; earlier releases ignored it and kept the root key at
  `~/.openviking/openviking-volcengine-root-key.enc`. If you set `key_file`, move that file to
  the configured path before upgrading. While the configured file is missing and the default
  one exists, startup fails instead of creating a new root key.
- **LangChain import migration (breaking change)**: The server no longer ships
  `openviking.integrations.langchain` or its forwarding modules. Old imports fail
  immediately; there is no deprecation period or compatibility stub. Install
  `langchain-openviking` (or `pip install "langchain-openviking[langgraph]"` for
  LangGraph) and replace the `openviking.integrations.langchain` prefix with
  `langchain_openviking`, including submodule imports. For example, use
  `from langchain_openviking import OpenVikingRetriever`. The maintained packages
  and examples now live under `integrations/frameworks/`; package names and
  canonical imports are unchanged. See the [migration guide](../agent-integrations/07-langchain-langgraph.md).
- **Working Memory defaults off (behavior change)**: Commits continue to archive raw messages
  and extract long-term memories, but generate no WM/checkpoint summaries by default.
  Update installed agent plugins separately: automatic archive injection and takeover now
  default off, and host history/compaction stays in use. VikingBot retains OV-managed
  context and compaction and explicitly requests WM on session-context commits.
  The old serializer omitted WM=true,
  so previously saved policies without that field now become false even if true was once
  chosen explicitly. Already-queued legacy tasks retain their submission-time semantics.
  A new per-commit `enable_working_memory` boolean can opt in without replacing other
  policy fields. Completed WM-off archives remain readable as raw messages with empty
  summary fields. See the [upgrade guide](../guides/working-memory-default-off.md), including
  handoffs for old conversations that no longer have complete host history.
- **Watch API migration (breaking change)**: Re-importing with `watch_interval > 0`
  no longer updates or reactivates an existing Watch. Native Watches retain exclusive
  ownership while paused, and incompatible target reuse returns `409 Conflict`.
  Replace scripts that re-import to update a Watch with `PATCH /api/v1/watches/{task_id}`
  (use `is_active: true` to resume), or delete the old Watch before creating its replacement.
  Connector Watches may share targets; repeating the same source and target creates a new
  independent Watch, so retries are not idempotent. Use task IDs to manage shared targets;
  URI lookups with multiple accessible Watches return 409. One-off Connector imports
  (`watch_interval <= 0`) leave existing Watches untouched; pause or delete them through
  the watches API. See [resource task management](../api/02-resources.md#task-management-operations).
- **Session policy compatibility**: String `"false"` memory-policy switches now disable
  extraction correctly. Existing boolean-like values remain temporarily compatible and
  emit deprecation warnings; use JSON booleans for new configurations.
- **Workspace peer derivation**: The coding-agent plugins now derive a workspace's peer from git instead of from the working directory. The new default, `peer.source: "git"`, uses the repository's normalized `origin` URL (`github.com-volcengine-openviking`), falling back to the repository root path, so every clone, worktree, and subdirectory of one repository shares a single peer while a fork keeps its own. A directory that is not a git repository now gets no peer at all, and what is remembered there goes to the user-level space instead of a fresh namespace per folder. Give such a directory a memory of its own by creating `.openviking/config.json` with `{"version": 1, "peer": {"id": "my-project"}}`. No migration is required: the previous cwd-derived id can always be recomputed locally, and the default `peer_scope: "all"` recall already sweeps every peer, so memories written under it keep coming back (with `peer_scope: "actor"`, the Claude Code, Codex, OpenCode, and DSH plugins query that id as well). Set `peer.source: "cwd"` — or `OPENVIKING_PEER_SOURCE=cwd` — to keep the old behavior.
- **Pi extension tool surface (breaking change)**: The pi extension 0.4.0 replaces its seven hand-written `viking_*` REST tools with the server's own MCP tools through the official MCP client, so the tool list now follows whatever the server's `tools/list` returns instead of a catalogue shipped with the extension. Every tool is `openviking_` plus the server's name (`viking_search` → `openviking_search`), with no alias period, and pi matches `--tools` and `--exclude-tools` entries by exact name, so an allowlist that still says `viking_search` loses that tool silently and has to be renamed by hand. The tools now behave as they do on every other MCP harness: `remember` commits a session of its own rather than appending to the live pi session, `read` returns text with line-based pagination (the `level="abstract"` and `level="overview"` tiers are gone — `openviking_search(mode="context", detail="overview")` is the substitute), `forget` deletes the URI it is handed, and `add_resource` answers a local path with a one-time upload URL to POST the file to. A root api key is refused on `/mcp` with 403 and now leaves the session with no tools at all, where before the tools registered and every call came back empty; create a user or admin key for it. The shared `mcpEnabled: false` switch now takes effect for pi as well, and tools turned off that way are not reported as a failure. Recall, session capture, and context takeover keep working in all of these cases, and no other harness is affected. The extension README's [Upgrading from 0.3.x](https://github.com/volcengine/OpenViking/blob/main/examples/pi-coding-agent-extension/README.md#upgrading-from-03x) has the full list.
- **Coding-agent plugins merged (breaking change)**: The Claude Code and Codex plugins now ship from the merged `examples/agent-hook-plugin`, version 1.0.0, under the same plugin names. The Codex hooks file moved, so Codex asks to trust the OpenViking hooks again after the update; until then recall and capture do not run. OpenCode 1.x is no longer supported: upgrade to OpenCode 2, or pin `@openviking/opencode-plugin@2026.11.26`, the last release that supports it. `@openviking/dsh-memory-plugin` 1.0 needs DSH 0.1.7-rc.2 or later; on an older DSH keep `@openviking/dsh-memory-plugin@0`. Commits during a session now come from the server's auto-commit policy, which needs OpenViking server 0.4.13 or later; the plugins still commit before a compaction and at session end. `commitTokenThreshold` defaults to 100000 (was 20000), `commitIdleSeconds` (default 1800) is new, and `commitTurnThreshold` and `commitKeepRecentCount` are removed.
- **External peer identity migration**: Mixed-script log-ingestion identities now use
  lossless `ext-<base64>` ids. The `ext-` namespace is reserved, so ASCII identities that
  would otherwise enter it are encoded as well. Older lossy peer directories are not read
  automatically because multiple identities may have collided with each other or with a
  real ASCII peer; migrating that ambiguous history requires an operator-controlled
  ownership decision.

## v0.4.9 (2026-07-10)

### Highlights

- **Agent workspace isolation**: Codex, Claude Code, OpenCode, and Pi integrations gain workspace-derived peer identity for per-project memory, together with broader shared installer and hybrid MCP support.
- **Retrieval and memory correctness**: image search is supported, agent-only and peer-only memory scopes are respected, and nested rendered memory links are avoided.
- **Storage and security hardening**: local collection loading is serialized, VikingDB content writes are backend-aware, and Git submodule ingestion blocks SSRF targets.
- **VikingBot and platform fixes**: unified gateway routing and OpenViking authentication were added, with fixes for channel sender metadata, VLM-only configurations, Windows vector backends, and benchmark concurrency.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.4.8...v0.4.9)

## v0.4.8 (2026-07-08)

### Highlights

- **NVIDIA cuVS vector backend**: opt-in exact and approximate GPU retrieval, plus memory-aware fallback from the local backend.
- **Recursive web ingestion**: bounded same-site crawling with depth, page, path, and download-link controls, backed by Scrapy and trafilatura.
- **Memory v3 and training**: v3 extraction is the active pipeline, with streaming patch-merge updates and session train/eval support.
- **Agent plugin installation**: Codex and Claude Code support remote marketplaces and a stdio MCP proxy that shares `ovcli.conf` credentials with hooks.
- **Filesystem and RAGFS improvements**: backend-paged glob, stable directory-first ordering, and standard relative-path matching.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.4.7...v0.4.8)

## v0.4.7 (2026-07-02)

### Highlights

- **MCP local-file flow**: compact tool descriptions reduce context usage, while signed `temp_upload` tokens automatically ingest local uploads.
- **Filesystem and versioning**: filesystem attrs and account-level `.ovgitignore` rules expand metadata and snapshot controls.
- **SDK and authentication**: the Go SDK adds skill scoping and grep depth controls; OAuth client scopes are persisted and seeded API keys are supported.
- **Studio and setup UX**: Connection & Identity was redesigned, assumed accounts are pinned correctly, and initialization gains a TUI-style setup wizard.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.4.6...v0.4.7)

## v0.4.6 (2026-06-29)

### Highlights

- **VikingFS snapshot versioning**: Git-backed `commit`, `log`, `show`, and `restore` across HTTP, Python SDK, and CLI surfaces.
- **Whole-site ingestion**: sitemap, sitemap-index, RSS, and Atom imports produce watchable resource trees.
- **Shared Agent Skills**: `viking://agent/skills` is restored as the account-shared skill root, while user-private skills remain the default.
- **VikingDB BM25 grep and Studio metrics**: keyword retrieval and user-visible usage dashboards expand search and observability.

### Upgrade Notes

- Deployments upgrading from 0.3.x with legacy agent/session data should migrate and clean up on v0.4.5 before upgrading to v0.4.6 or later.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.4.5...v0.4.6)

## v0.4.5 (2026-06-24)

### Highlights

- **Auth role serialization and trusted mode**: request identity roles are now serialized consistently as string roles across storage, resource, session, queue, watch, summarizer, and semantic-processing paths, and OpenViking-backed VikingBot flows gain trusted `auth_mode` support.
- **CLI, Web Studio, and bot setup reliability**: user-management setup in the CLI config wizard is clearer, Web Studio account selection is more stable, VikingBot auth handling is simplified, and failed session archives can now be skipped.
- **Agent integration recall and OpenCode docs**: Codex and OpenCode integrations now include session-aware recall, while the OpenCode plugin docs are consolidated around the single maintained plugin.
- **Storage and session hardening**: QueueFS semantic processing handles non-directory memory URIs, glob URI schemes are preserved, event summaries fall back more safely, memory abstracts are truncated defensively, and path-lock progress logging is improved.
- **CLI / SDK surface polish**: CLI validation errors are clearer, requests omit newer fields when talking to older servers, the Go SDK exposes `set_tags`, and the standalone Python HTTP SDK extraction is included.
- **New integration examples**: OpenWebUI and Pi coding-agent examples were added.

### Upgrade Notes

- Upgrade to this release if you run authenticated or trusted-mode multi-tenant deployments and need the role serialization fix.
- The Python package version is derived from the `v0.4.5` tag.
- Docker images are published with both `v0.4.5` and `latest` tags by the release workflow.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.4.4...v0.4.5)

## v0.4.4 (2026-06-18)

### Highlights

- **Plugin-based authentication architecture**: authentication internals were refactored around a plugin-based architecture, laying groundwork for cleaner auth-mode extension and maintenance.
- **Go SDK search filters**: the Go SDK now exposes search date and level filters so clients can constrain retrieval more precisely.
- **RAGFS encryption-account fix**: RAGFS now handles root-directory encryption account ID acquisition correctly, avoiding exceptions in that path.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.4.3...v0.4.4)

## v0.4.3 (2026-06-18)

### Highlights

- **RAGFS cache and migration reliability**: CachedFileSystem was added with Redis, Mooncake, and Yuanrong cache providers, while legacy shape probing skips zero-byte files and path locks, S3 head-object handling is clearer, and encrypted reads gain a plaintext fallback for migration.
- **Go SDK and code navigation**: the Go HTTP SDK is supported and documented, and new code navigation endpoints were added for the OpenCode plugin.
- **Docs search and localization**: OpenViking-powered documentation search was added, localized, and refreshed alongside SDK and Hermes wording updates.
- **Parser, session, and task fixes**: session ID encoding, Feishu URL host matching, task tracker encryption binding, and event overview refresh behavior were fixed.
- **Security dependency updates**: `python-multipart` and `cryptography` floors were raised to address high-severity advisories, and UnderstandingAPI zip downloads now use safe extraction to close Zip Slip risk.
- **Plugin and memory follow-ups**: memory plugin recall/auth handling, OpenClaw plugin release metadata, session skill YAML rules, and tag-setting support were updated.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.4.2...v0.4.3)

## v0.4.2 (2026-06-17)

### Highlights

- **OpenClaw installer and runtime docs hardening**: the OpenClaw installer flow, runtime setup modules, and related documentation tests were refreshed so plugin setup contracts stay covered.
- **Wiki and RAGFS follow-ups**: wiki links were corrected, and RAGFS shape probing now ignores legacy task records.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.4.1...v0.4.2)

## v0.4.1 (2026-06-16)

### Highlights

- **User / Peer identity model**: OpenViking now separates data ownership (`user`) from interaction counterparts (`peer`), with legacy `agent_id` mapped as a transition setting.
- **0.3.x legacy migration path**: legacy `viking://agent/...` and `viking://session/...` data can be read compatibly, migrated to the new `viking://user/...` layout, verified, and cleaned up after rollback is no longer needed.
- **Multimodal ingestion expansion**: sessions and resources now cover image messages, Markdown image rewrites, Feishu user tokens, external parser routing, and richer image/vectorization flows.
- **OpenClaw and retrieval diagnostics**: retrieval supports `context_type`, while OpenClaw adds Recall Trace, runtime query config, feature gates, and actor peer scope wiring.
- **Skills and plugin lifecycle updates**: Skills are user-scoped context assets, and the Codex / Claude Code plugin path gains stronger install, pending-queue, recall-cache, and failure-cache support.
- **Model and storage reliability**: ordered VLM/embedding credentials, failover/failback classification, RAGFS multi-write, S3 content-type autodetection, vector migration fixes, and task durability improve production operation.

### Upgrade Notes

- New writes should move to `viking://user/...`; `viking://agent/...` remains readable for old data but is no longer the target for new memory, resource, session, or skill writes.
- `agent_id` is a legacy transition setting that maps to request-level `actor_peer_id`; do not configure `agent_id` and `actor_peer_id` together, and do not send message-level `peer_id` from a legacy `agent_id` client.
- Legacy `role_id` memory isolation is no longer supported; use the User / Peer model for isolation boundaries.
- Before upgrading a 0.3.x deployment, back up data, upgrade server / CLI / SDK to 0.4.1, verify legacy reads, run `ov --sudo admin migrate --output json`, inspect the task result, and only then run cleanup.
- Regenerate clients or pinned schemas for integrations that use the new retrieval, skill, migration, or OpenClaw surfaces.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.3.24...v0.4.1)

## v0.3.24 (2026-06-05)

### Highlights

- **CLI configuration UX and non-interactive setup**: `ov config` ships a refreshed wizard and clearer result output, and new non-interactive config commands let configuration be scripted in automation without interactive prompts.
- **Durable async resource imports**: asynchronous `add_resource` tasks are now persisted, so an in-progress import survives a server restart instead of being dropped.
- **Storage internals**: the snapshot tree function is optimized, and the deprecated agfs HTTP-mode client has been removed.
- **MiniMax default model upgraded to M3**: the default MiniMax model is now M3.
- **More precise embedding error classification**: `classify_api_error` uses word-boundary matching for numeric error patterns, reducing misclassification of provider error codes.

### Upgrade Notes

- The agfs HTTP-mode client has been removed; switch to the supported agfs access path if you relied on HTTP mode.
- The default MiniMax model is now M3 — pin an explicit model in your config if you need the previous default.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.3.23...v0.3.24)

## v0.3.23 (2026-06-03)

### Highlights

- **Native `ov` CLI refresh**: `ov config` is now the interactive configuration manager for adding, editing, deleting, and switching saved configs, while `ov config show`, `ov config validate`, and `ov config switch` remain explicit subcommands. New `ov language` / `ov lang` selects the display language, `ov status [--verbose]` provides aggregated diagnostics, and `ov health` plus runtime errors render with clearer guidance.
- **Web Studio Playground and identity management**: Studio adds a Playground with a context tree, Terminal, and Agent panel, plus a Connection & Identity page that can save connection state, select account/user identity, create accounts and users, and copy or regenerate API keys.
- **Config-driven VikingBot experience recall**: New `bot.ov_server.exp_recall_limit` and `exp_recall_max_chars` tune agent experience recall, and both local and remote modes isolate experience namespaces by incoming `agent_id`.
- **Simpler resource watches**: `add_resource` no longer requires an explicit `to` when `watch_interval > 0`; when the import returns a stable `root_uri`, the watch task binds to it automatically, with CLI, MCP, and docs examples updated to match.
- **Structured plugin tool results and CJK token estimation**: Claude Code and OpenClaw plugins now write structured tool parts instead of flattening calls and results into text only, and CJK-aware token estimation is shared across Python and plugin code to reduce budget underestimation for Chinese, Japanese, and Korean sessions.

### Upgrade Notes

- `ov config setup-cli` has been removed; use bare `ov config` for setup. On first use the new CLI prompts for a display language in interactive shells, so non-interactive automation should run `ov language en` or `ov language zh-CN` first.
- `ov status` now defaults to a curated diagnostic view; use `ov status --verbose` or `-o json` for raw component data.
- `ovcli.conf` defaults to `http://127.0.0.1:1933`, and config serialization now omits default and empty fields.
- Semantic processing concurrency now defaults to 64 instead of 100, and the documented `vlm.max_concurrent` default is corrected to 64. Local directory uploads now skip symlinks to avoid recursive, duplicate, or out-of-scope ingestion.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.3.22...v0.3.23)

## v0.3.22 (2026-05-29)

### Highlights

- **Configurable retrieval query planner**: Added a lightweight query-planner config so the intent-analysis model used during retrieval can be selected and tuned.
- **Legacy Memory V1 removed**: The deprecated memory v1 path was removed, and the memory `version` field now rejects `v1` payloads.
- **LangChain reliability**: Stale OpenViking clients are now recovered automatically, and LangChain integrations can perform local batch message writes.
- **VikingDB robustness**: Vector search now skips candidates with corrupted JSON fields, and `ap-southeast-1` region host mappings were added for VikingDB.
- **CLI and server polish**: The `ov` CLI reports a missing CLI config before issuing server requests, server-mode terminology was clarified from `dev-implicit` to `dev`, and embedding input truncation was unified.

### Upgrade Notes

- Memory V1 has been removed; callers must use the current memory `version`, and `v1` payloads are now rejected.
- Server-mode wording changed from `dev-implicit` to `dev`; update scripts or dashboards that match on the previous term.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.3.21...v0.3.22)

## v0.3.21 (2026-05-27)

### Highlights

- **More retrievable trajectory memory**: The trajectory schema now has `retrieval_anchor` and an `embedding_template`, so vector indexing uses `trajectory_name + retrieval_anchor` instead of the full operation contract. Experiences and trajectories are connected with system-managed `derived_from` `StoredLink` records (forward `links` + reverse `backlinks`), replacing fragile `source_trajectories` metadata.
- **Batch session message ingestion**: Added `POST /api/v1/sessions/{session_id}/messages/batch` and `ov session add-messages` to add multiple messages in one call (useful for history import and memory extraction); `ov add-memory` now uses the same stricter JSON message parser.
- **OpenClaw search is now `ov_search`**: The OpenViking OpenClaw plugin no longer registers `memory_search`, avoiding collisions with OpenClaw built-ins. Use `ov_search` or `/ov-search` after importing resources or skills.
- **Stronger URL and document parsing**: HTTP import detection now recognizes image, audio, video, Office, EPUB, and zip downloads, and re-checks headers after `GET` when `HEAD` is unreliable. Local Word/PowerPoint/Excel/EPUB/legacy-doc conversions now run in worker threads so they no longer block the event loop.
- **Web Studio ships with Python installs**: `setup`/`build` now builds and bundles the Web Studio static assets, so `/studio` works from pip/pipx installs without Docker.
- **NVIDIA NIM through LiteLLM VLM**: Model names containing `nvidia_nim` or `nemotron` now route through the NVIDIA NIM LiteLLM prefix and `NVIDIA_NIM_API_KEY`.
- **tau2/VikingBot benchmark runner**: Added `benchmark/tau2/vikingbot` for cold start, train trajectory commits, repeated test averaging, and cross-epoch self-improvement; the previous tau2 LLM harness moved to `benchmark/tau2/llm`.

### Upgrade Notes

- OpenClaw users should migrate `/memory-search` and `memory_search` calls to `/ov-search` and `ov_search`.
- pip/pipx and Docker builds now produce the Web Studio bundle through the Python build path; set `OV_SKIP_STUDIO_BUILD=1` to skip the Studio build during local development.
- `content.read` adds a `raw=true` parameter; default reads still hide memory internals for compatibility.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.3.20...v0.3.21)

## v0.3.20 (2026-05-25)

### Highlights

- **Request-scoped HTTP profiling**: Servers can enable `server.profile_enabled`; requests with `profile=1` then run `cProfile` for only that HTTP request and append `profile` lines to JSON responses. The `ov` CLI can enable and display this with `--profile`.
- **Batch Session message ingestion**: Added `POST /api/v1/sessions/{session_id}/messages/batch` plus Python HTTP client and Session wrapper support via `batch_add_messages` (up to 100 messages per request), reducing HTTP round trips for LangChain/LangGraph-style integrations.
- **Memory embedding templates**: Memory schemas now support a top-level `embedding_template`, replacing field-level `searchable` flags. The built-in `entities`, `events`, and `preferences` templates include key fields plus final content in embedding input.
- **Semantic indexing reliability**: Resource processing now syncs temp source trees into the target before running the semantic tree (diff results use target URIs); stale semantic lock handoffs can be recovered by reacquiring tree locks, and lock acquisition failures requeue work instead of tripping the API circuit breaker.
- **Embedding input guardrails**: Embedding queue input is truncated according to `embedding.max_input_tokens`, and oversized-input errors are classified as `input_too_large` to avoid repeated retries for unrecoverable payloads.

### Upgrade Notes

- If a custom memory schema still uses field-level `searchable: true`, migrate it to top-level `embedding_template`; field-level `searchable` no longer contributes to embedding text generation.
- Rename `memory.enable_role_id_memory_isolate` to `memory.role_id_memory_isolation_enabled` in custom `ov.conf` files.
- Treat `profile=1` as a debugging tool, not a high-traffic production default. Profile output is capped at about 16 KiB.
- The batch message endpoint accepts up to 100 messages per request.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.3.19...v0.3.20)

## v0.3.19 (2026-05-22)

### Highlights

- **Breaking Console BFF timezone semantics**: `/api/v1/console/dashboard/summary`, `/tokens`, and `/context-commits` now accept an IANA `timezone` query parameter and return viewer-timezone buckets from the server. Consumers should treat returned `date` and `hour` fields as already localized instead of shifting them again on the client.
- **Usage/Audit UTC persistence**: Token, retrieval, context-commit, agent-activity, and audit rollups now persist UTC `date_utc`, `hour_utc`, and `created_at` values, with read-time re-bucketing through `zoneinfo` for DST and half-hour timezone support.
- **Local Usage/Audit schema reset**: The SQLite store tracks schema version v3 and resets incompatible local Usage/Audit tables on upgrade, avoiding mixed local/UTC rows and partial daily/hourly migrations for short-retention pre-GA data.
- **Web Studio heatmap alignment**: Web Studio injects the browser timezone into Console BFF requests and the heatmap now uses server-returned bucket dates directly, fixing the UTC+ viewer double-shift that could push today's commits into tomorrow.
- **Adjacent updates**: Added session skill extraction behind `memory.session_skill_extraction_enabled`, Hermes OpenViking LoCoMo benchmark scripts, an OAuth docs correction for the new Studio OAuth setup entry, and a LiteLLM dependency refresh.

### Upgrade Notes

- This release has a breaking BFF behavior change: custom Console clients, generated SDKs, or dashboards using `/api/v1/console/*` should send `timezone=<IANA name>` where appropriate and remove client-side UTC-to-local bucket shifting.
- Returned `date` / `hour` buckets from `tokens` and `context-commits` are viewer-timezone buckets. `audit.created_at` remains UTC ISO and should only be formatted for display.
- On first boot with the new Usage/Audit SQLite schema, incompatible local usage/audit tables are dropped and recreated. Existing short-retention usage rollups and request audit rows may be discarded.
- Regenerate any pinned OpenAPI clients or static Console API types so the new `timezone` parameter is available.
- If `timezone` is omitted, Console BFF falls back to `server.observability.usage_audit.timezone` (default `local`); set it explicitly for server-side integrations that need stable user-facing day boundaries.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.3.18...v0.3.19)

## v0.3.18 (2026-05-22)

### Highlights

- **Web Studio as the default console**: Added the `web-studio` console workspace, shipped it in Docker and pip distributions, served it at `/studio`, moved OAuth authorize UI into it, and retired the legacy console while keeping favicon compatibility routes.
- **MCP, API, and CLI automation**: Added Watch Management across REST, `ov`, and MCP; added progressive single-entrypoint local-file upload; added `code_outline`, `code_search`, and `code_expand`; and tightened upload-only and zip `--ignore-dirs` handling.
- **Agent and OpenClaw ecosystem**: OpenClaw setup helper now supports npm plugin installs, plugin docs align with ClawHub package metadata, `ov_dream` was added as an OpenClaw skill, and oversized OpenClaw tool results can be externalized to OpenViking.
- **Memory and retrieval**: Upgraded trajectory extraction, added memory link support, added switchable Vaka memory templates, fixed missing tool-call counts and missing message-peer retrieval, and parallelized hierarchical child search.
- **Storage, VectorDB, and model reliability**: Async storage locks/IO and loop-isolated async clients reduce contention; fixes cover semantic lock ownership, false `mv not found`, URI remapping, S3 grep performance, VectorDB Unicode recovery, oversized byte rows, embedding error surfacing, and VLM LiteLLM native routes.
- **Observability, docs, and deployment polish**: Added VikingBot feedback observability, centralized the metric registry, moved usage audit SQLite into system data, refreshed Helm chart defaults, updated brand assets and QR code, and documented public base URL, signed upload TTLs, Watch APIs, MCP code tools, readiness probes, and the `/studio` migration.

### Upgrade Notes

- Legacy console and `8020` references should migrate to Web Studio at `/studio`; update custom reverse proxies, bookmarks, and deployment docs.
- Docker and pip packages now include Web Studio assets; deployments with custom Dockerfile, Caddy, or Helm overlays should review the refreshed defaults before rolling forward.
- Usage audit SQLite now lives under system data; deployments with hand-managed local audit files should confirm the new path and retention expectations.
- Embedding upstream failures are no longer hidden behind silent timeouts; callers and health probes should expect explicit provider errors.
- Watch Management, MCP upload, and code-navigation tools expand public integration surfaces; regenerate clients or static API/MCP schema snapshots where applicable.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.3.17...v0.3.18)

## v0.3.17 (2026-05-15)

### Highlights

- **Agent Integrations**: New LangChain and LangGraph integration via `openviking.integrations.langchain` (`OpenVikingRetriever`, `with_openviking_context()`, `OpenVikingChatMessageHistory`, `OpenVikingContextMiddleware`, `OpenVikingStore` as a LangGraph store, `create_openviking_tools()`); revamped Codex / OpenCode plugins use lifecycle hooks for auto-recall, incremental capture, and PreCompact commit, and connect directly to the native `/mcp` endpoint.
- **OVPack v2 and full backup/restore**: `ov export` / `ov import` support v2 manifests, file checksums, portable index scalar fields, optional dense vector snapshots, and conflict policies; new `ov backup` / `ov restore` cover full public-scope migration.
- **Native CLI distribution**: New `@openviking/cli` npm package installs the platform `ov` binary via `npm i -g @openviking/cli`; Rust CLI release pipeline adds Linux musl artifacts, npm trusted publishing, and a broader integration test suite.
- **Retrieval and filesystem**: `find` / `search` accept a `level` filter for L0 abstracts, L1 overviews, and L2 file hits. Resource files gained a Phase 1 WebDAV adapter, and `observer.filesystem` exposes filesystem-level observability.
- **Console and Usage/Audit**: New Usage/Audit module and `/api/v1/console/*` BFF aggregate token usage, retrieval counts, context commit heatmaps, request audit logs, and context inventory from the existing observability event bus.
- **Storage and concurrency reliability**: Strengthened exact-path and lifecycle locks fix content-write races; blocking backend calls moved off the event loop; QueueFS SQLite persistence expanded; task records are now persisted for cross-instance lookup; Git repository `add_resource(wait=false)` returns a reserved `root_uri` plus persistent task progress while ingestion completes.

### Upgrade Notes

- `storage.task_tracker` is deprecated and ignored. Task records are always persisted under each account's `_system/tasks` directory.
- `vlm.backup` is a single-tier failover and only triggers on retryable errors (rate limit, `5xx`, connection failure, timeout). Auth, authorization, and billing failures do not trigger failover.
- `vlm.extra_request_body` is merged into the OpenAI SDK / LiteLLM `extra_body`, useful for Ollama, OpenAI-compatible gateways, and providers requiring extra JSON fields.
- New Codex memory plugin deployments should prefer `OPENVIKING_*` environment variables for tuning; the legacy `codex.*` block in `ov.conf` remains supported for backward compatibility but is no longer recommended.
- OVPack dense vector snapshots require pure dense indexes; embedding provider, model, input, parameters, and dimension must match. Mismatches fall back to recompute under `--vector-mode auto` or fail under `--vector-mode require`.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.3.16...v0.3.17)

## v0.3.14 (2026-04-30)

### Highlights

- **Observability**: OTLP export now supports custom `headers` for traces, logs, and metrics, enabling direct connection to backends that require extra auth or gRPC metadata.
- **Upload**: Local directory scans and uploads now respect root and nested `.gitignore` rules, reducing noise from build artifacts and temp files.
- **Search**: `search` and `find` now accept multiple target URIs for cross-directory and cross-repo retrieval.
- **Multi-tenant**: OpenClaw plugin clarifies `peer_prefix` as peer metadata only; OpenCode memory plugin adds tenant header forwarding.
- **Admin**: Deprecated agent namespace discovery surfaces are removed.

### Upgrade Notes

- OTLP backends requiring extra auth can now use `headers` across all three exporter types (gRPC metadata in gRPC mode, HTTP headers in HTTP mode).
- Local directory uploads will now filter files per `.gitignore` by default — previously imported temp/generated files may be excluded after upgrade.
- OpenClaw plugin runtime identity now maps through `peer_prefix` peer metadata instead of an OpenViking agent namespace.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.3.13...v0.3.14)

## v0.3.13 (2026-04-29)

### Highlights

- **Native MCP endpoint**: `openviking-server` now exposes `/mcp` on the same port as the REST API, reusing API-Key auth and providing 9 tools (`search`, `read`, `list`, `store`, `add_resource`, `grep`, `glob`, `forget`, `health`).
- **User-level privacy configs**: New `/api/v1/privacy-configs` API and `openviking privacy` CLI for managing sensitive skill settings with version history and rollback.
- **Observability upgrade**: Unified `server.observability` config enables Prometheus `/metrics` and OpenTelemetry exporters for metrics, traces, and logs.
- **Retrieval tuning**: New `embedding.text_source`, `embedding.max_input_tokens`, `retrieval.hotness_alpha`, and `retrieval.score_propagation_alpha` controls.
- **API semantics**: Empty search queries rejected early; stricter `viking://` URI validation; standard error envelopes for processing/zip/HTTP errors.
- **Docker experience**: Persistent state consolidated under `/app/.openviking`; missing `ov.conf` returns 503 initialization guide instead of crashing.
- **Security**: Bot image tool sandboxed from host filesystem; health checks skip identity resolution without credentials; API key hashing is now an explicit separate switch.

### Upgrade Notes

- `encryption.api_key_hashing.enabled` must now be configured explicitly (defaults to `false`). If you relied on implicit hashing, add it to your config.
- OpenClaw plugin is remote-only (no local subprocess), runtime agent identity moved to peer metadata, `recallTokenBudget` → `recallMaxInjectedChars`.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.3.12...v0.3.13)

## v0.3.12 (2026-04-24)

### Highlights

- **New Integrations**: Added Azure DevOps support for Git hosting and larkoffice.com URL parsing for Feishu documents.
- **Security**: Overhauled API key management with security hardening, fixed account name exposure, and resolved a trusted-mode 500 regression in proxy role lookups.
- **Documentation**: Launched a VitePress-powered docs site with GitHub Pages deployment, added llms.txt support and a Copy Markdown button.
- **Bug Fixes**: Corrected Feishu config limit validation, SSH repository host recognition with userinfo, AGFS URI error mapping, and token counting for pending tool parts.
- **Developer Experience**: Added maintainer routing map to contributing docs and S3 key normalization encoding for RAGFS.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.3.10...v0.3.12)

## v0.3.10 (2026-04-23)

### Highlights

- Added Codex, Kimi, and GLM VLM providers, plus `vlm.timeout` for per-request HTTP timeouts.
- Added VikingDB `volcengine.api_key` data-plane mode for accessing pre-created cloud VikingDB collections and indexes with an API key.
- Added `write(mode="create")` for creating new text resource files and automatically refreshing related semantics and vectors.
- Added ClawHub publishing, an interactive setup wizard, and `OPENCLAW_STATE_DIR` support for the OpenClaw plugin.
- Added a SQLite backend for QueueFS with persisted queues, ack support, and stale processing message recovery.
- Added Locomo / VikingBot evaluation preflight checks and result validation.

### Improvements

- Adjusted the default `recallTokenBudget` and `recallMaxContentChars` to reduce the risk of overlong OpenClaw auto-recall context injection.
- `ov add-memory` now returns `OK` for asynchronous commit workflows instead of implying the background task has already finished.
- `ov chat` now reads authentication from `ovcli.conf` and sends the required request headers.
- The OpenClaw plugin now aligns remote connection behavior, auth, namespace, and `peer_id` handling with the server multi-tenant model.

### Fixes

- Fixed Bot API channel auth checks, startup port preflight checks, and installed-version reporting.
- Fixed orphan `toolResult` errors caused by incompatible OpenClaw tool-call message formats.
- Fixed console `add_resource` target fields, repo target URIs, filesystem `mkdir`, and the reindex maintenance route.
- Fixed Windows `.bat` environment read/write, shell escaping, `ov.conf` validation, and hardcoded paths.
- Fixed LiteLLM `cache_control` 400 errors for Gemini + tools and added support for OpenAI reasoning model families.
- Fixed S3FS directory mtime stability, Rust native build environment pollution, and SQLite database extension parsing.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.3.9...v0.3.10)

## v0.3.9 (2026-04-18)

### Highlights

- **Memory**: Shipped Memory V2 as the new default, including a full test suite, session row migration, and a fix for file lock conflicts in concurrent scenarios.
- **OpenClaw**: Refactored context partitioning into Instruction/Archive/Session layers, unified `ov_import` and `ov_search` in the plugin, and extended Phase 2 commit wait timeout.
- **Bot & MCP**: Ported MCP client support from HKUDS/nanobot v0.1.5, added per-channel OpenViking config disable, and fixed heartbeat reliability.
- **Search & Retrieval**: Optimized large-directory search by skipping redundant scope checks, fixed sparse embedder async initialization, and added rerank extra-headers support.
- **Setup & Onboarding**: Introduced an interactive `openviking-server init` wizard for local Ollama deployment and added a default file/dir ignore config for `ovcli.conf`.
- **Infrastructure**: Added a metric system, updated the default Doubao embedding model, raised the Rust toolchain for RAGFS Docker builds, and split the parser layer into accessor and parser sublayers.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.3.8...v0.3.9)

## v0.3.8 (2026-04-15)

### Memory V2 Spotlight

Memory V2 is now the default memory pipeline, featuring a redesigned format, refactored extraction and dedup flow, and improved long-term memory quality.

### Highlights

- Memory V2 by default with improved format and extraction pipeline.
- Local deployment and setup experience enhancements (`openviking-server init`).
- Plugin and agent ecosystem improvements (Codex, OpenClaw, OpenCode examples).
- Config and deployment improvements (S3 batch delete toggle, OpenRouter `extra_headers`).
- Performance and reliability improvements across memory, session, and storage layers.

### Upgrade Notes

- If you frequently upload directories through the CLI, consider setting `upload.ignore_dirs` in `ovcli.conf` to reduce noisy uploads.
- Legacy memory v1 has been removed; memory extraction now uses v2 only.
- `ov init` / `ov doctor` → `openviking-server init` / `openviking-server doctor`.
- OpenRouter/compatible rerank/VLM providers can use `extra_headers` for required headers.
- S3-compatible services with batch-delete quirks: enable `storage.agfs.s3.disable_batch_delete`.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.3.5...v0.3.8)

## v0.3.5 (2026-04-10)

### Highlights

- **Storage**: Added a `disable_batch_delete` option to S3FS for OSS compatibility and improved RAGFS path scope fallback to prefix filters.
- **Session & Memory**: Fixed auto-creation of missing sessions on first message add and resolved a Memory V2 config initialization ordering issue.
- **Bot**: Fixed multi-user memory commits, response language handling, and ensured `afterTurn` stores messages with correct roles while skipping heartbeat entries.
- **Security & CI**: Removed a leaked token from settings.py, sanitized internal error details in bot proxy responses, and streamlined CI with a conditional OS matrix.
- **Developer Experience**: Added scenario-based API tests and exposed re-enqueue counts in queue status for easier debugging.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.3.4...v0.3.5)

## v0.3.4 (2026-04-09)

### Highlights

- OpenClaw plugin defaults adjusted (`recallPreferAbstract` and `ingestReplyAssist` now `false`); eval scripts and recall query sanitization added.
- Memory and session runtime stability improved: request-scoped write waits, PID lock recovery, orphan compressor refs, async contention fixes.
- Security tightened: SSRF protection for HTTP resource imports, localhost-only trusted mode without API key, configurable embedding circuit breaker.
- Ecosystem expansion: Volcengine Vector DB STS Token, MiniMax-M2.7 provider, Lua parser, bot channel mention.
- CI/Docker: auto-update `main` on release, Docker Hub push, Gemini optional dependency in image.

### Upgrade Notes

- OpenClaw `recallPreferAbstract` and `ingestReplyAssist` now default to `false` — enable explicitly if needed.
- HTTP resource imports now enforce private-network SSRF protection by default.
- Trusted mode without API key is restricted to localhost only.
- Write interface now uses request-scoped wait — review external orchestration timing dependencies.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.3.3...v0.3.4)

## v0.3.3 (2026-04-03)

### Highlights

- RAG benchmark evaluation framework added; OpenClaw LoCoMo eval scripts; content write API.
- OpenClaw plugin: architecture docs, installer no longer overwrites `gateway.mode`, e2e healthcheck tool, bypass session patterns, fault isolation from OpenViking.
- Test coverage: OpenClaw plugin unit tests, e2e tests, oc2ov integration tests and CI.
- Session creation now supports specifying `session_id`; CLI chat endpoint priority and `grep --exclude-uri/-x` enhanced.
- Security: task API ownership leak fix, unified stale lock handling, ZIP encoding fix, embedder dimension passthrough.

### Upgrade Notes

- OpenClaw installer no longer writes `gateway.mode` — manage explicitly after upgrade.
- `--with-bot` failures now return error codes; scripts relying on "fail-but-continue" need adjustment.
- OpenAI Dense Embedder now correctly passes custom dimension to `embed()`.
- Cross-subtree retrieval via tags metadata was added then reverted in this release window — not a final capability.
- `litellm` dependency updated to `>=1.0.0,<1.83.1`.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.3.2...v0.3.3)

## v0.3.2 (2026-04-01)

### Highlights

- **Docker**: Added VikingBot and Console services to Docker setup; updated examples to use latest image tags.
- **OpenClaw Plugin**: Added session-pattern guard for ingest reply assist; unified test directory structure.
- **VLM**: Rolled back ResponseAPI to Chat Completions while preserving tool call support.
- **Reliability**: Fixed HTTPX SOCKS5 proxy crash; improved PyPI mirror fallback in installer; skipped FUSE-incompatible filesystem tests on Windows.
- **Docs**: Added OVPack guide in Chinese and English; reorganized observability documentation; retired legacy integration examples.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.3.1...v0.3.2)

## v0.3.1 (2026-03-31)

### Highlights

- **Language Support**: Added PHP tree-sitter AST parsing.
- **Storage**: Introduced auto language detection for semantic summary generation; fixed parent URI compatibility with legacy records.
- **CI**: Expanded API test coverage to 5 platforms; switched to native per-arch Docker image builds; refreshed uv.lock for release.
- **Configuration**: Added configurable prompt template directories; unified archive context handling in session management.
- **OpenClaw Plugin**: Simplified install flow, hardened helpers, and preserved existing `ov.conf` on auto install.
- **Memory**: Applied memory optimization improvements.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.2.14...v0.3.1)

## v0.2.14 (2026-03-30)

### Highlights

- Multi-tenant identity management: CLI tenant defaults and overrides, `agent-only` memory scope, multi-tenant usage guide.
- Parsing: image OCR text extraction, `.cc` file recognition, duplicate title filename conflict fix, upload-id based HTTP upload flow.
- OpenClaw plugin: unified installer/upgrade flow, default latest Git tag install, session API and context pipeline refactoring, Windows/compaction/subprocess compatibility fixes.
- Bot and Feishu: proxy auth fix, Moonshot compatibility, Feishu interactive card markdown upgrade.
- Storage: queuefs embedding tracker hardening, vector store `parent_uri` removal, Docker doctor alignment, eval token metrics.

### Upgrade Notes

- Bot proxy endpoints `/bot/v1/chat` and `/bot/v1/chat/stream` now require authentication.
- HTTP file uploads should use the `temp_upload → temp_file_id` flow.
- OpenClaw plugin compaction delegation requires `openclaw >= v2026.3.22`.
- OpenClaw installer now defaults to latest Git tag — specify explicitly to pin versions.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.2.13...v0.2.14)

## v0.2.13 (2026-03-26)

### Highlights

- **Testing**: Added comprehensive unit tests for core utilities; improved API test infrastructure with dual-mode CI support.
- **Platform**: Fixed Windows engine wheel runtime packaging.
- **VLM**: Scoped LiteLLM thinking parameter to DashScope providers only.
- **OpenClaw Plugin**: Hardened duplicate registration guard.
- **Docs**: Added basic usage examples and Chinese documentation.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.2.12...v0.2.13)

## v0.2.12 (2026-03-25)

This patch release stabilizes the server shutdown sequence by properly handling `CancelledError`, rolls back a bot configuration regression, and tightens the Docker build by switching to `uv sync --locked` for reproducible dependency resolution.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.2.11...v0.2.12)

## v0.2.11 (2026-03-25)

### Highlights

- Model ecosystem: MiniMax embedding, Azure OpenAI embedding/VLM, GeminiDenseEmbedder, LiteLLM embedding and rerank, OpenAI-compatible rerank, Tavily search backend.
- Content pipeline: Whisper ASR for audio, Feishu/Lark document parser, configurable file vectorization strategy, search result provenance metadata.
- Server ops: `ov reindex`, `ov doctor`, Prometheus exporter, memory health stats API, trusted tenant header mode, Helm Chart.
- Multi-tenant security: file encryption, document encryption, tenant context passthrough fixes, ZIP Slip fix, trusted auth API key enforcement.
- Stability: vector score NaN/Inf clamping, async/concurrent session commit fixes, Windows stale lock and TUI fixes, proxy compatibility, API retry storm protection.

### Upgrade Notes

- `litellm` security policy: temporarily disabled, then restored as `<1.82.6` — pin your dependency version explicitly.
- Trusted auth mode now requires a server-side API key.
- Helm default values updated for Volcengine — review values config on chart upgrade.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.2.10...v0.2.11)

## v0.2.10 (2026-03-24)

### LiteLLM Security Hotfix

Emergency hotfix due to a supply chain security incident in the upstream `LiteLLM` dependency. All LiteLLM-related entry points are temporarily disabled.

### Action Required

1. Check if `litellm` is installed in your environment
2. Uninstall suspicious versions and rebuild virtual environments, images, or artifacts
3. Rotate API keys and credentials on machines that installed suspicious versions
4. Upgrade to this hotfix version

LiteLLM features will remain unavailable until a trusted upstream fix is released.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.2.9...v0.2.10)

## v0.2.9 (2026-03-19)

This release focuses on stability and developer experience improvements. Key fixes address RocksDB lock contention by sharing a single adapter across account backends, restore previously lost plugin bug fixes, and improve vector store incremental updates. New features include a bot debug mode with `/remember` command support, summary-based file embedding in the semantic pipeline, and comprehensive PR-Agent review rules for CI. Documentation also received Docker Compose and Mac port forwarding guidance.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.2.8...v0.2.9)

## v0.2.8 (2026-03-19)

### Highlights

- OpenClaw plugin upgraded to 2.0 (context engine), OpenCode memory plugin added, multi-agent memory isolation via peer metadata.
- Memory cold-storage archival with hotness scoring, chunked vectorization for long memories, `used()` tracking interface.
- Rerank integration in hierarchical retrieval, RetrievalObserver for quality metrics.
- Resource watch scheduling, reindex endpoint, legacy `.doc`/`.xls` parser support, path locking and crash recovery.
- Request-level trace metrics, memory extract telemetry breakdown, OpenAI VLM streaming, `<think>` tag cleanup.
- Cross-platform fixes (Windows zip, Rust CLI), AGFS Makefile refactor, CPU-variant vectordb engine, Python 3.14 wheel support.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.2.6...v0.2.8)

## v0.2.6 (2026-03-11)

### Highlights

- CLI UX: `ov chat` with `rustyline` line editing, Markdown rendering, chat history.
- Async capabilities: session commit with `wait` parameter, configurable worker count.
- New OpenViking Console web UI for debugging and API exploration.
- Bot enhancements: eval support, `add-resource` tool, Feishu progress notifications.
- OpenClaw memory plugin major upgrade: npm install, consolidated installer, stability fixes.
- Platform: Linux ARM support, Windows UTF-8 BOM fix, CI runner OS pinning.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.2.5...v0.2.6)

## v0.2.5 (2026-03-06)

### Highlights

- **PDF & Parsing**: Font-based heading detection and bookmark extraction as structured markdown headings; `add_resource` now supports index control with refactored embedding logic and correctly handles ZIP-based container formats.
- **Session & Memory**: `add_message()` adds `parts` parameter support; semantic indexing triggered for parent directories after memory extraction.
- **URI Handling**: Short-format `VikingURI` support, `git@` SSH URL format in the CLI, and GitHub `tree/<ref>` URL for code repository import.
- **Bot & Integrations**: VikingBot refactored with new evaluation module, Feishu multi-user and channel enhancements, OpenAPI standardization; Telegram crash fix for Claude.
- **Infrastructure**: `agfs` gains ripgrep-based grep acceleration and async grep support with optional binding client mode; automated PR review workflows using Doubao model with severity classification.
- **Installation**: curl-based installation works correctly on Ubuntu/Debian without triggering system protection errors; Rust compile fixed for `uv pip install -e .`.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.2.3...v0.2.5)

## v0.2.3 (2026-03-03)

### Breaking Change

Datasets and indexes generated by previous versions are incompatible with this release and cannot be reused. A full rebuild is required after upgrading to avoid retrieval anomalies, inconsistent filtering, or runtime errors. Stop the service, remove your workspace directory (`rm -rf ./your-openviking-workspace`), then restart with `openviking-server`.

This release delivers CLI optimizations including `glob -n` flag support and `cmd echo`, alongside README updates for both English and Chinese documentation.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.2.2...v0.2.3)

## v0.2.2 (2026-03-03)

### Breaking Change

Before upgrading, stop the VikingDB Server and clear your workspace directory. Indexes from prior versions are not forward-compatible with this release.

This release adds C# AST extractor support for code parsing, fixes multi-tenant filtering, normalizes OpenViking memory target paths, and improves git repository detection with `git@` SSH URL support. The `agfs` dependency libraries and binaries are now pre-compiled, eliminating the need for a build step at install time. Documentation adds Qwen model usage instructions.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.2.1...v0.2.2)

## v0.2.1 (2026-02-28)

### Highlights

- **Multi-tenancy**: Foundational multi-tenancy support at the API layer for isolated multi-user/team usage.
- **Cloud-Native**: Cloud-native VikingDB support, improved cloud deployment docs and Docker CI.
- **OpenClaw/OpenCode**: Official `openclaw-openviking-plugin` installation, `opencode` plugin introduction.
- **Storage**: Vector database interface refactored, AGFS binding client, AST code skeleton extraction, private GitLab domain support.
- **CLI**: `ov` command wrapper, `add-resource` enhancements, `ovcli.conf` timeout support, `--version` flag.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.1.18...v0.2.1)

## cli@0.2.0 (2026-02-27)

Updated CLI binary release with cross-platform support for macOS and Linux, aligned with the v0.1.18 feature set including the Rust-based implementation and expanded file parser capabilities.

[Full Changelog](https://github.com/volcengine/OpenViking/releases/tag/cli%400.2.0)

## v0.1.18 (2026-02-23)

This release brings major new capabilities to OpenViking. A high-performance Rust CLI is introduced alongside a terminal UI for filesystem navigation. File parsing is significantly expanded with support for Word, PowerPoint, Excel, EPub, and ZIP formats. Multi-provider support is added for embedding and VLM backends. Memory handling is redesigned with conflict-aware deduplication and a new extraction flow.

### Highlights

- **Rust CLI**: New blazing-fast CLI implementation.
- **File Parsers**: Word, PowerPoint, Excel, EPub, ZIP support via markitdown-inspired parsers.
- **TUI**: Basic terminal UI for filesystem navigation (`ov tui`).
- **Multi-provider**: Support for multiple embedding and VLM providers.
- **Memory**: Redesigned extraction and deduplication flow with conflict awareness.
- **Skills**: New memory, resource, and search skills; improved skill search ranking.
- **Directory Parsing**: Added directory-level parsing support.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.1.17...v0.1.18)

## cli@0.1.0 (2026-02-14)

Initial CLI binary release with cross-platform support for macOS and Linux, providing a standalone distributable for OpenViking server management and resource operations.

[Full Changelog](https://github.com/volcengine/OpenViking/releases/tag/cli%400.1.0)

## v0.1.17 (2026-02-14)

A stability-focused patch release. Reverts dynamic project name configuration in VectorDB due to instability, fixes CI workspace cleanup, and resolves a tree URI output error with added validation of `ov.conf` on startup.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.1.16...v0.1.17)

## v0.1.16 (2026-02-13)

A focused bug-fix and improvement release. Fixes VectorDB connectivity issues and a server conflict between uvloop and nest_asyncio. Temporary URIs are now human-readable, resource add timeouts are enlarged, and dynamic project name configuration is introduced for VectorDB and Volcengine backends.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.1.15...v0.1.16)

## v0.1.15 (2026-02-13)

This release focuses on architectural refactoring and reliability improvements. The HTTP client is split into distinct embedded and HTTP modes for cleaner separation of concerns. The CLI launch speed is improved through directory restructuring. VectorDB timestamp and collection creation bugs are resolved.

### Highlights

- **Refactor**: HTTP client split into embedded and HTTP modes; QueueManager decoupled from VikingDBManager.
- **CLI**: Faster launch speed; improved `ls` and `tree` output.
- **VectorDB**: Fixed timestamp format and collection creation issues.
- **Parser**: Support for repository branch and commit refs.
- **OpenClaw**: Initial memory output language pipeline adaptation.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.1.14...v0.1.15)

## v0.1.14 (2026-02-12)

A major infrastructure release. An HTTP server and Python HTTP client are introduced, enabling remote access to OpenViking services. The OpenClaw skill adds MCP integration support. Directory pre-scan validation, DAG-triggered embedding, and parallel resource addition improve performance and reliability.

### Highlights

- **HTTP Server**: New server mode with Python HTTP client for remote access.
- **OpenClaw Skill**: MCP integration for OpenViking.
- **CLI**: Full Bash CLI framework with comprehensive command implementation.
- **Embedding**: DAG-triggered embedding and parallel add support.
- **Directory Scan**: Pre-scan validation module added.
- **Config**: Default configuration directory set to `~/.openviking`.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.1.12...v0.1.14)

## v0.1.12 (2026-02-09)

This release improves search quality, storage reliability, and code maintainability. Sparse logit alpha search is added for enhanced retrieval. Query embeddings are reused in the hierarchical retriever for better performance. Native VikingDB deployment is now supported. A critical Zip Slip path traversal vulnerability (CWE-22) is patched.

### Highlights

- **Search**: Sparse logit alpha support and optimized query embedding reuse.
- **VikingDB**: Native deployment support.
- **Security**: Zip Slip path traversal fix (CWE-22).
- **Refactor**: Unified async execution utilities; restructured S3 configuration.
- **MCP**: Query support added and validated with Kimi.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.1.11...v0.1.12)

## v0.1.11 (2026-02-05)

Adds support for ingesting small GitHub code repositories, enabling OpenViking to index and search public codebases directly.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.1.10...v0.1.11)

## v0.1.10 (2026-02-05)

Patch release fixing a compilation error and resolving a Windows binary release packaging issue.

[Full Changelog](https://github.com/volcengine/OpenViking/compare/v0.1.9...v0.1.10)

## v0.1.9 (2026-02-05)

The initial public release of OpenViking. This release establishes the core project structure with cross-platform support including Linux and Intel Mac. It introduces the service layer architecture, separating embedding and VLM backends into configurable providers. Memory deduplication is improved and retrieval recursion bugs are fixed. Python 3.13 compatibility, S3FS support, and usage examples for chat and memory workflows are included.

### Highlights

- **Initial Release**: Core OpenViking server, client, and CLI foundation.
- **Providers**: Configurable embedding and VLM backends with provider abstraction.
- **Architecture**: Service layer extracted from async client; ObserverService separated from DebugService.
- **Platform**: Linux compile support, Intel Mac compatibility, Python 3.13 support.
- **Memory**: Simplified deduplication logic and fixed retrieval recursion bug.
- **Examples**: Chat and chat-with-memory usage examples added.

[Full Changelog](https://github.com/volcengine/OpenViking/releases/tag/v0.1.9)
