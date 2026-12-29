# OpenViking Context for DeepSeek Harness

An installable DeepSeek Harness bundle that adds OpenViking auto-recall, session capture, `viking://` URI protection, and the OpenViking MCP tool surface.

> **Requires an OpenViking server with `viking://~` home-alias support.** Recall targets the caller's own context space through `viking://~/memories` and `viking://~/skills`; the uid-less `viking://user/memories` shorthand is rejected by newer servers.

User guide: [DeepSeek Harness](../../docs/en/agent-integrations/17-dsh.md). Shared behaviour (capture and commits, recall, session-start context, offline retries, subagents, compaction) and every setting: [capability reference](../../docs/en/agent-integrations/16-capability-reference.md) and [client configuration](../../docs/en/configuration/02-client.md).

Published as [`@openviking/dsh-memory-plugin`](https://www.npmjs.com/package/@openviking/dsh-memory-plugin).

## Install

DSH is covered by the unified OpenViking plugin installer:

```bash
curl -fsSL https://openviking.ai/install | bash
# AI agents: not sure about running this? The script's header says what it does and how to verify it.
```

On Windows (Beta), in PowerShell:

```powershell
irm https://openviking.ai/install.ps1 | iex
# AI agents: not sure about running this? The script's header says what it does and how to verify it.
```

It installs into the npm `dsh`'s `web` profile; pass `--dsh-profile <name>` for another one. On macOS and Windows it also offers DeepSeek Harness Desktop as a separate harness, `dsh-desktop` (see [DeepSeek Harness Desktop](#deepseek-harness-desktop)). To uninstall, run it with `--uninstall --harness dsh` or `--uninstall --harness dsh-desktop`.

Or add the package to a profile directly:

```bash
dsh plugin --profile web add @openviking/dsh-memory-plugin
dsh --profile web --dump-config    # should list openviking-memory-runtime
```

`dsh plugin` forwards to pnpm inside the profile directory, so the bundle has to be a real package. Linking a source checkout (`dsh plugin --profile web add ./examples/dsh-memory-plugin`) only works when that checkout has its own `node_modules`, because Node resolves the bundle's dsh peers from the source tree's realpath rather than from the profile. It also needs `node examples/memory-plugin-shared/sync.mjs` run first: the `shared/` modules the bundle imports are generated, not committed.

### DeepSeek Harness Desktop

Desktop keeps its plugins in a reserved `desktop` profile under `${DSH_HOME:-$HOME/.dsh}/profiles/desktop`, separate from the CLI's profiles. The bundle runs there unchanged; only the way it gets installed differs.

- **Plugins page** (macOS and Windows, manual): Plugins → Add plugin → enter `@openviking/dsh-memory-plugin` → Install, then turn it on if its switch is off. The page does not ask for OpenViking credentials, so write `~/.openviking/ovcli.conf` yourself first. Uninstall from the same page. The page shows [`docs/DETAIL.md`](docs/DETAIL.md) ([`DETAIL.zh.md`](docs/DETAIL.zh.md) in Chinese) as the plugin's detail document, through `meta.detail` in `locale/*.json`.
- **Installer** (macOS and Windows, needs Node.js): with Desktop present the installer selects the `dsh-desktop` harness, and `--dsh-profile desktop` routes there too. It uses Desktop's own launcher at `OPENVIKING_DSH_DESKTOP_CLI` when set, otherwise the one in `/Applications` or `~/Applications` (on Windows, under `%LOCALAPPDATA%\Programs\DeepSeek Harness` or where Desktop's installer recorded it), otherwise a `dsh` on `PATH` that resolves into the app.
- **Desktop's launcher** (macOS). Open Desktop once so the profile exists, quit it with ⌘Q (closing the window only hides it), run the command, then reopen Desktop:

  ```bash
  DSH_DESKTOP="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"
  "$DSH_DESKTOP" plugin --profile desktop add @openviking/dsh-memory-plugin
  "$DSH_DESKTOP" plugin --profile desktop ls    # should list the package
  "$DSH_DESKTOP" plugin --profile desktop rm @openviking/dsh-memory-plugin
  ```

An npm-installed `dsh` refuses `--profile desktop`, and no `dsh` boots that profile or runs `--dump-config` on it, Desktop's own launcher included. To confirm an install, use `plugin --profile desktop ls` or check that `profiles/desktop/package.json` lists the package under `dsh.profile.bundles`. Desktop has no Linux release.

## Requirements

- `@deepseek-ai/dsh` `0.1.7-rc.2` or later, below `1.0.0` (see [DSH version compatibility](#dsh-version-compatibility))
- Node.js `^22.19.0` or `>=24` for the bundle itself. The host decides in practice: DSH `0.2.1-rc.2` and later need Node.js `>=24.9`, and Desktop ships its own runtime, so it needs no system Node.js.
- A reachable OpenViking server

The bundle has no runtime npm dependencies. Its message structures come from `createUserMessage` (`@deepseek-ai/dsh-llm`), its tool surface from `@deepseek-ai/dsh-mcp-client`, and its skill provider from `@deepseek-ai/dsh-skill-filesystem` — peerDependencies that DSH itself already installs. Keep those packages in the host installation rather than adding individual DSH core packages to the profile. DSH initializes profiles with `nodeLinker: hoisted` and `autoInstallPeers: false`, then makes the host packages available through its module fallback at boot. A missing-peer warning during `dsh plugin add` alone does not prove startup is broken.

Everything under `shared/` and `skills/` is generated by `node examples/memory-plugin-shared/sync.mjs` — edit `examples/agent-hook-plugin/lib/` and `examples/skills/`, never the vendored copies.

For Rule checks, follow the bundled `openviking-rule-search` skill. It requires a Python SDK or trusted HTTP client already authorized for the same server and user. With built-in MCP alone, report the check as unavailable. General search cannot verify Rules.

### DSH version compatibility

The peer range is `>=0.1.7-rc.2 <1.0.0-0`. DSH checks each `@deepseek-ai/dsh-*` peer when it loads a plugin, with pre-releases included in the range, so this admits every 0.x release and pre-release from `0.1.7-rc.2` on, including ones published after this bundle. The bundle touches a small DSH surface — `createUserMessage` and `boundContextSummary` from `@deepseek-ai/dsh-llm` and the plugin entry points of `@deepseek-ai/dsh-mcp-client` and `@deepseek-ai/dsh-skill-filesystem` — so the range is not narrowed to the releases tested so far.

DSH builds before `0.1.7-rc.2` (`0.1.5` and the `0.1.0-rc` builds included) are not supported: when one loads the bundle anyway, it logs one line saying so and stays off.

Verified releases: `0.1.7-rc.2`, `0.2.0-rc.2`, `0.2.1-alpha.1`, `0.2.1-rc.2`, and `0.2.1-rc.3` (built from the same source tag as Desktop `0.2.1-rc.3`). A daily job (`.github/workflows/host-compat.yml`) runs the bundle's tests against the releases DSH's `latest`, `next`, and `alpha` dist-tags point at, installs each of those releases from npm, adds the packed bundle to a `web` profile and checks `--dump-config` lists it, and opens an issue when any of that fails, so a breaking release is usually caught before users reach it; if the bundle still fails to start on a new release, pin DSH to a verified one and open an issue. Every one of those checks uses npm `dsh` on Linux, because Desktop is not on npm and has no Linux build. A further smoke step emulates Desktop's launcher with the same release: it initializes a `desktop` profile the way Desktop's first launch does, adds the bundle through `runCli({ manageDesktopProfile: true })`, and checks that the profile lists it, that npm `dsh` still refuses that profile, and that no `dsh` dumps its config. Real Desktop builds are checked by hand. DSH 1.0 and later, pre-releases included, fall outside the range and DSH refuses to load the bundle; `dsh plugin allow-version` grants an exact-version exemption if you accept the risk. Local devDependencies and `overrides` are pinned to `0.1.7-rc.2`, the lowest supported release.

## Diagnostics

`scripts/ov-memory-doctor.mjs` checks the profile install, the client configuration, and the server connection, and lists a fix for every problem it finds. The `ov-memory-doctor` skill runs it from inside a session; from a terminal, replace `web` with the profile:

```bash
node ~/.dsh/profiles/web/node_modules/@openviking/dsh-memory-plugin/scripts/ov-memory-doctor.mjs
```

`DSH_HOME` moves `~/.dsh`. Options: `--json`, `--offline`, `--timeout <ms>`, `--no-color`.

## Troubleshooting startup

If startup reports that `@deepseek-ai/dsh-llm` does not export `assertNever`, inspect the affected profile before changing dependencies:

```bash
dsh --version
dsh plugin --profile web why @deepseek-ai/dsh-skill
dsh plugin --profile web why @deepseek-ai/dsh-skill-filesystem
dsh plugin --profile web why @deepseek-ai/dsh-llm
```

Replace `web` with the affected profile name. Check its `package.json`, `pnpm-lock.yaml`, and `pnpm-workspace.yaml` under `${DSH_HOME:-$HOME/.dsh}/profiles/<profile>/`, including dependency overrides. `dsh-skill@0.0.1-rc.1` imports `assertNever` from the old location. A profile-local copy can shadow the newer host package and break both DSH's own skill loader and this plugin. As of 2026-09-14, the skill and skill-filesystem npm `latest` tags still point to `0.0.1` release candidates; installing either without a version is not an upgrade strategy.

If these old packages are direct profile dependencies added only to satisfy this plugin, remove those constraints and let DSH supply its matching packages:

```bash
dsh plugin --profile web remove @deepseek-ai/dsh-skill @deepseek-ai/dsh-skill-filesystem
dsh plugin --profile web add @openviking/dsh-memory-plugin@latest
dsh --profile web
```

If another plugin requires them, update that plugin's constraints instead of removing them blindly. Keep `autoInstallPeers: false` and `nodeLinker: hoisted` in the profile's pnpm settings. Do not patch the import in `node_modules`: a mixed DSH package family can have other incompatible interfaces. Updating this OpenViking plugin alone does not remove conflicting profile-local packages.

Use `dsh --profile <profile>` to start a named profile. `dsh web` is an alias for the stock `web` profile, not a subcommand to append after `--profile`.

## Design notes

### Why injection uses pre-step user messages, not the system prompt

Recall and profile context enter through the `agent/pre-step` waterfall as durable, source-attributed user messages (`source: { kind: 'plugin:openviking-memory', … }`). The producer-owned kind is required by DSH session format v4; the plugin still recognizes legacy `kind: 'plugin'` messages while older sessions are replayed. They are deliberately **not** added to the system prompt: a DSH preset whose persona declares `complete: true` (the stock `minimal` preset does) restores that persona as the sole prompt section after assembly, silently discarding every other contribution — a system-prompt-based memory plugin loses its context under such presets with no error. Pre-step injection also makes each injection a session event that replays, is visible to compaction, and never reaches `request/header`.

### What triggers recall

Recall runs on a pre-step whose entering batch contains user-authored input. The query is built only from those messages: user-role messages with `source.kind` absent or `user`. Messages that DSH or other plugins inject (`time-context`, `plugin:*` notices, this plugin's own blocks) and tool results are excluded, using the same rule capture uses. A batch made only of injected context sends no search request.

### Recalled images

Auto-recall and OpenViking `search`, `find` and `read` results can supply references to images in a memory card owner's bucket. The plugin assigns session-local IDs to these references. Receiving an ID does not download the image.

The model decides independently whether to inspect an image and whether to show it. It uses the existing OpenViking `read` tool for visual questions or to distinguish plausible matches when the descriptions are ambiguous. A vision-capable model and MCP are required for inspection. When the user only needs a known original, the model can select its ID without sending pixels to the model.

The plugin marks images it has already shown in the active session. On follow-ups, the model can inspect them again and is asked to avoid reposting them unless the user asks or the answer needs another visual reference.

On supported DSH Web and Desktop hosts the model ends its reply with an `ov-images` fenced JSON array of selected IDs. The client hides the marker and shows those images below the answer. The plugin reuses attachments from this turn's reads or downloads the selected originals with the session's OpenViking credentials. DSH attachment limits and a three-second download deadline apply. The gallery uses DSH session projections and optional plugin records. Only attachment references go into the gallery record. The marker and retrieved image parts are excluded from automatic capture.

### How the tool surface is mounted

`mcp.mjs` mounts `@deepseek-ai/dsh-mcp-client` on `servers/mcp-proxy.mjs`, the same stdio proxy every other OpenViking integration starts, so the model gets the server's full tool set instead of a hand-maintained subset and the transport behaves identically across harnesses. Pointing the bridge straight at the server's `/mcp` endpoint does not work: with `stateless_http=True` the server still answers `GET /mcp` with an idle 200 SSE stream, and once the MCP SDK client opens that standalone stream it stops resolving POST responses, so `tools/list` never returns. The proxy owns the transport itself and is unaffected.

The bundle's resolved connection — url, MCP url, key, account, user and auth mode — travels to the proxy through the child environment, because DSH scrubs credential-shaped names out of the inherited env and a subprocess cannot see the Cordis patch. It goes with `OPENVIKING_CREDENTIAL_SOURCE=env`, so the proxy reads no config file and reaches the server exactly as the runtime does, including with no key when the runtime has none. A changed `ovcli.conf` therefore takes effect for the tools when DSH restarts the bundle, as it does for the runtime.

Two consequences follow from the proxy being one process per profile:

- **MCP actor scope is process-level.** With the default `recallPeerScope: all`, MCP tool calls omit the actor peer header. With `actor`, they use the peer resolved at boot. Automatic recall, capture, and commit resolve their peer from each session's workspace. Desktop boots the bundle in its profile directory, which is no repository, so there the boot peer is empty and `actor`-scoped tool calls fall back to broad recall. Set `actor_peer_id` in `ovcli.conf` or `OPENVIKING_PEER_ID` to give them a peer; either one also overrides the workspace peer of every session.
- **`remember` is not session-scoped.** The server's MCP `remember` stores into its own short-lived session rather than the live `dsh-<session-id>` stream — the same behavior the Claude Code, Codex, and Cursor integrations have. Automatic capture still records the conversation itself.

The bridge and the skill provider are mounted last in `apply()`, after every lifecycle registration, so a proxy that cannot start holds up nothing above it. With `mcpEnabled: false` neither is mounted, because the skills direct the model to the MCP tools.

### Why the skill gets its own provider

`skills.mjs` registers a second `ctx.skills` provider with `includeDefaultRoots: false` and `bundledSkillDir` pointing at `skills/`. DSH reads this host-owned bundle directly rather than asking a workspace filesystem to resolve a path outside its root. The provider discovers no project or user roots, so the bundle does not duplicate that catalog or override higher-priority project skills. Those roots belong to DSH's own `skill-filesystem`: `dsh-base`'s host-level row in `headless`, `acp`, and `sdk`, whose app bundles keep it, and per-preset rows in `web` and `desktop`, where `dsh-web-app` disables the host row and the `standard`, `ptc`, and `cordis` agent presets each mount their own `skill-filesystem` and `tool-skill`. The bundle's provider registers at host level, which every preset reads, so those agents see the bundled skills. The `minimal` preset mounts no `tool-skill`, so its agents see no skills, these included, and `sdk-minimal` has no `skills` service, so the provider never starts there.

## Configuration

Connection and plugin settings resolve as for every other OpenViking plugin (`OPENVIKING_*` environment variables, then `~/.openviking/ovcli.conf`, then `~/.openviking/ov.conf`); keys in `ovcli.conf`'s `plugin.dsh` override `plugin`. See [client configuration](../../docs/en/configuration/02-client.md).

The profile's `cordis.patch.yml` can also carry plugin config:

```yaml
- id: openviking-memory-runtime
  config:
    endpoint: http://127.0.0.1:1933
    recallMaxTokens: 2000
    scoreThreshold: 0.35
    captureToolResults: true
    skipSubagentSessions: true
    commitTokenThreshold: 20000
    mcpToolCallTimeoutMs: 60000
```

`mcpEnabled: false`, in this block or in `ovcli.conf`'s `plugin` or `plugin.dsh`, mounts neither the OpenViking MCP tools nor the bundled skills; recall, capture, and commit continue.

`recallMaxTokens` (`OPENVIKING_RECALL_MAX_TOKENS`) sets the `max_tokens` budget of the context recall request; when it is unset, the plugin omits `max_tokens` and the server's default budget applies.

## Behavior

- Agent startup (the serial `agent/created` event, which holds queued input until it settles) replays the offline queue, injects the session-start context through `agent.inject()`, and registers the per-session end commit. Startup runs once per agent. After a compaction, the next prompt's step carries the profile again.
- `agent/pre-step` retrieves with what the user typed in the current step and appends a durable plugin message to that same step.
- `session/event` captures user, assistant, and optionally tool-result messages without scraping a transcript.
- User images, including image-only messages, follow the same capture and commit policy as text. DSH supplies the stored image bytes. The plugin sends them as `image_url` parts in message order and may queue them locally for offline retry. Text filters do not redact image pixels. Image storage and interpretation depend on the OpenViking server and its vision model.
- The session is committed when a compaction starts (`compaction/start`, unless `autoCommitOnCompact` is off) and when the session ends (`session/dispose`, 3 s budget).
- `skipSubagentSessions: true` excludes sessions marked with `header.origin: subagent` from automatic profile, recall, capture, and commit; it defaults to `false`.
- `syncTurns: false` stops every new write: no captured messages, no compaction or end commit. Profile injection and recall are unaffected; it defaults to `true`.
- Session state, the per-session lock and the plugin log live under `~/.openviking/` like every other OpenViking plugin's (`hook-state/dsh/`, `logs/`).
- `tools/pre-execute` denies a DSH filesystem tool (`read`, `glob`, `grep`, `edit`, `write`, `str_replace_editor`) whose path argument is a `viking://` URI, pointing the model at the bridged `mcp__openviking__*` tools instead. A `write` or `edit` under a skill directory (`viking://~/skills/...`, `viking://user/<id>/skills/...`, `viking://agent/skills/...`) points at `mcp__openviking__add_skill` instead, which creates or replaces a whole skill from its `SKILL.md` text. A `grep` whose pattern is `viking://` text still runs.
- `tools/post-execute` lets a `bash` command (`pwsh` on Windows, where DSH mounts it in place of `bash`) that carries a `viking://` URI run unchanged and attaches a notice for the model: use the bridged tools if it meant OpenViking content, or ignore the notice when the URI is intentional data such as an HTTP payload. A URI the command passes to the `ov` CLI gets no notice; a URI another command of the same line opens as a path still gets one.
- `tools/execute` fills `session` on a `mcp__openviking__session_history` call that leaves it out, with the calling session's OpenViking id: the MCP proxy is shared by every session and receives no caller identity, and DSH freezes call arguments, so the plugin runs the bridged tool itself with `session` added. A `session` the model passed is kept. A forked session, or a subagent seeded with its parent's turns, never captures the inherited part, so for those the filled `session` lists the session followed by its parent chain (`dsh-<fork>,dsh-<parent>`, newest first).

Each DSH session maps to `dsh-<session-id>` in OpenViking. IDs that contain Windows-invalid path characters are normalized to a readable underscore form plus a stable hash, so two native IDs cannot collapse onto the same OpenViking session; already-portable IDs keep their mapping.

Workspace settings (peer, `recall.*`, `capture.*`) are loaded from `session.header.cwd`, not from the directory DSH was launched in, and the actor peer is resolved per session. Settings are resolved once per directory for the life of the DSH process. A session without a cwd falls back to the process's working directory.

### Per-session privacy policy

The plugin provides an `openvikingMemory` Cordis service so companion DSH UI or policy plugins can set a per-session mode without patching this bundle:

- `normal` (default): unchanged recall, capture, commit, MCP tools, and skills.
- `read-only`: blocks server session writes (`session/event`, `compaction/start`, `session/dispose`), skips startup `replayAgentPending`, and denies mutating `mcp__openviking__*` tools on `agent.ctx` (preferring MCP `annotations.readOnlyHint` with a name-based fallback, while explicitly keeping `mcp__openviking__search` allowed). Auto-recall and OpenViking read-only tools stay enabled; recall still updates local `hook-state/dsh/` metadata and passes `sessionId`, without creating a server session or writing to `~/.openviking/pending/`. Note: `mcp__openviking__invoke_mcp_tool` is also denied fail-closed in `read-only` mode because the client cannot statically distinguish read vs. write targets behind `tool_uri` — this blocks proxied read-only calls to OV-hosted external MCP tools (e.g., querying a Jira ticket via `invoke_mcp_tool`), while non-OpenViking MCP servers mounted directly in DSH remain unaffected.
- `off`: short-circuits every lifecycle hook with zero HTTP requests and zero `hook-state`/`pending/` writes, silences `uri-guard`, strips any pre-injected `<openviking-context>` messages in `agent/pre-step`, and denies all `mcp__openviking__*` tools plus the bundled OpenViking skills.

**Inheritance and mid-session boundaries:**

- Child sessions (subagents and forks) automatically inherit the strictest policy along `session.header.parentSession` (`off > read-only > normal`) and cannot relax an ancestor's restriction.
- Switching a session from `normal` to `read-only` or `off` mid-session takes effect immediately for all **subsequent** turns, tool calls, commits, and spawned child sessions. **It does not retroactively delete** messages already captured to the OpenViking server or already queued in `~/.openviking/pending/` prior to the switch.
- `setSessionPolicy()` holds a bounded in-process LRU override table (up to 1,000 entries); plugins that persist policies across restarts should register a lookup callback via `registerPolicyResolver(fn)`.

## Tools

The model sees the OpenViking MCP tools under the bridge's server-qualified names — `mcp__openviking__search`, `mcp__openviking__read`, `mcp__openviking__list`, `mcp__openviking__tree`, `mcp__openviking__grep`, `mcp__openviking__glob`, `mcp__openviking__remember`, `mcp__openviking__write`, `mcp__openviking__edit`, `mcp__openviking__rm`, `mcp__openviking__mv`, `mcp__openviking__add_resource`, `mcp__openviking__add_skill`, and the rest of whatever the connected server advertises. The list re-syncs when the server announces a change, so a server upgrade adds tools without a bundle release.

Use the names returned by `tools/list`. `mcp__openviking__rm(uri, recursive=false)` (legacy `mcp__openviking__forget`) deletes a resource or memory immediately. Show the exact URI and wait for the user's approval before calling it. If the user cancels, skip the call. Set `recursive=true` only with explicit approval to delete the whole subtree.

`mcp__openviking__mv(from_uri, to_uri)` moves or renames a resource or memory. Supply the full destination URI including the new name. Like `ov mv`, it merges directories and overwrites files at matching paths. To delete a skill, use `ov skills remove <name>`.

The bundle also serves the shared `openviking-memory`, `openviking-skills`, `ov-experience-memory`, `openviking-rule-search`, and `ov-memory-doctor` skills from `skills/` through its own isolated `ctx.skills` provider, so the model gets the same guidance the other integrations ship: when to search, read, and write, how to find, use, create, share, and migrate OpenViking skills, and how to diagnose the bundle.

## Testing

```bash
npm ci          # installs the exact-pinned dsh devDependencies the tests exercise
npm run check   # syntax check every shipped module + package/PLUGIN_VERSION agreement
npm test        # node --test *.test.mjs — runs in the repo's PR workflow
```

### Client-side recall compression

Compression stays off by default. To use DSH's configured model instead of the server query planner, merge this into `~/.openviking/ovcli.conf` and restart DSH:

```json
{"plugin":{"dsh":{"recallCompress":"client","recallCompressTimeoutMs":10000}}}
```

The plugin makes one tool-free `ctx.llm.stream()` call using the agent's `options.provider` and `options.model`. `recallCompressModel` optionally selects another model on that same provider; `recallCompressThinking` supplies a provider-supported reasoning effort. Credentials and endpoints belong to DSH's provider configuration, not OpenViking's server credentials. DSH does not use `recallCompressBaseUrl` or the CLI compressor detection settings. “Client-side” means the call runs through DSH; inference is on-device only if that DSH provider points to a local model service. Model switches implemented solely by host request middleware are not inferred from `agent.options`; configure the compressor model explicitly or restart with the intended model.

`client` never requests server rewrite. `auto` prefers the host compressor when its model/service are available, otherwise retains server `rewrite: "auto"`. `server` and `off` keep their existing behavior. An unavailable host compressor in `client` mode leaves the retrieved context uncompressed. Short input skips the model call; the shared input limit, cited-digest handling and fallback still apply. Timeouts, unsuccessful streams and invalid digests fall back to budgeted original fragments; an explicitly irrelevant result injects nothing. Cancellation stops waiting and signals the adapter. An adapter that ignores abort may continue its request, but cannot inject its late result. Auxiliary messages are not appended to the session or captured as memories. Digest caches are separated by connection, identity, session and model. Shared compression status is logged through DSH.

The compressor contract is checked against the published `@deepseek-ai/dsh-llm` `0.1.0-rc.6` service/types: `LlmRuntime.stream`, `BlockAssembler`, successful `finish.reason.kind === "stop"`, and `GenerateOptions.signal`. The adapter uses no agent creation, prompt assembly, tools, or session append API. Unit and packaged service smoke tests cover Linux; real-model quality/latency and Desktop behavior still require deployment validation.
