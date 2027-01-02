# OpenViking belongs to OpenViking SuperAgent

Read this before you change how OpenViking SuperAgent syncs, recalls or exposes OpenViking memory, and before you add or upgrade an agent runtime.


OpenViking SuperAgent owns OpenViking memory for every agent it runs:

- The daemon writes the conversation (`ov-session-context.mjs`) and shows memory before a turn (`ov-recall.mjs`).
- The model reads and writes through the Core's `openviking_*` tools (`ov-tools.mjs`, `actions/`).
- Nothing else may touch the instance's OV memory.

Keep these rules when you change any of it:

- **No peers.** Synced lines carry no `peer_id`. A line's `from=` names its speaker. Events are kept once, in the instance's own memory.
- **Extraction writes neither preferences nor the agent itself.** The sync session is created with `memory_policy.memory_types` = `OV_MEMORY_TYPES` (profile, entities, events). Extraction picks whose a preference is from names: it merges namesakes and edits one person's file with another's request, so preferences are not extracted. Never add `soul` or `identity` either: a line that talks the agent into a new name or a global rule would rewrite who it is. Its name comes from the configuration, its soul (`viking://~/SOUL.md`, the historical `memories/soul.md` fallback through March 31, 2027 at the latest, or `agents[].soulUri`) is loaded into the policy when a runtime starts and written only through `openviking_write` on the owner's request, and its standing rules are the owner's preferences.
- **A preference is the sender's, named by the Core.** `openviking_remember` writes one file per topic into the directory of the person who sent the message `decision_id` names (`ov-person.mjs`): `memories/preferences/owner/` for the owner, `<name>~<id>` for anyone else, where `<id>` hashes the channel identity. The model supplies the topic and the words, never whose it is; recall and the tools find a person by that key, never by a display name.
- **OV Kanban has one writer.** For [goals](ov-kanban.md), the daemon persists verified steps, handoff states (`handing_off`), and backlog cards (`proposed`/`open`) to `viking://~/resources/kanban/ovsa-<instance>/` through its own OV connection, using `mode="create"` for new files and offset-based tail reads for incremental archive appends. Only the Core queues new turns and updates these files. The Router may create, inspect or update private goals via the `goal` tool only when carrying an authenticated owner direct-chat (`p2p`) `decision_id` and exact `revision` (a due owner-delivered timer with `purpose="goal_review"` may only `list`/`get`/`propose` unstarted candidates; ordinary and chat-delivered timers are denied by default). A goal worker receives a scoped `task_report` schema (including structured `handoff` requests) and the usual read tools; only the Router turn carrying the exact `[goal handoff]` inbox item may transition or settle it via `goal(action="handoff_result")`, bound to `goal_id`, `handoff_id`, `inbox_id`, and `revision`.
- **What the daemon keeps is not a tool target.** `add_resource` refuses mail, meeting notes, timer state, memories, sessions, peers and skills (`reservedTarget`).

## Every runtime keeps its own OpenViking plugin out

Codex, TraeX, Claude Code, Pi, OpenCode, Antigravity, GitHub Copilot CLI, Factory Droid and Qoder each have, or can import, an OpenViking plugin, skill or MCP server of their own, and the owner may have installed it. In a runtime OpenViking SuperAgent launches it must not load. It speaks as the whole process, with no idea who sent a line, and its hooks recall and capture on their own.

A runtime is registered in `runtime-catalog.mjs` with a required `ovIsolation`:

- `launch-args`: the launcher passes arguments that switch the plugin off.
- `config-home`: the launcher points the runtime at an OpenViking SuperAgent-owned config home.
- `closed`: the runtime loads no plugins at all.

The registration throws without one.

**Adding or upgrading a runtime:**

1. Find how that runtime discovers plugins, hooks, MCP servers, extensions and skills, and how its own CLI flags or environment can turn OpenViking's off. Never rely on the plugin honoring a switch: OpenViking SuperAgent does not control its version. Only OpenViking's pieces go; the owner's other plugins stay.
2. Implement it in `ov-isolation.mjs`, which only reads the owner's files and never writes them. Call it from the runtime's launcher.
3. Test it in `test/ov-isolation.test.mjs` and in the runtime's own launch test.
4. Verify against the real CLI before you rely on it. Install the OpenViking plugin into a throwaway home (`CODEX_HOME`, `TRAE_HOME` with `TRAECLI_HOME`, `CLAUDE_CONFIG_DIR`, `PI_CODING_AGENT_DIR`, `XDG_CONFIG_HOME`, Antigravity's `HOME`, `COPILOT_HOME`, `FACTORY_HOME_OVERRIDE`) and check what actually loaded:
   - Codex/TraeX: app-server `hooks/list` and `mcpServerStatus/list`.
   - Claude Code: the stream-json `init` event (`plugins`, `mcp_servers`) and hook events.
   - Pi: a real RPC turn must expose the Core's six `mcp__personal_agent__openviking_*` tools, built-in coding tools, and other extensions and MCP tools; marker extensions must prove OpenViking never loaded. Check direct, codemode and deferred MCP exposure.
   - OpenCode: a marker file plugin; `opencode debug config` alone is not proof, since a plugins-folder file loads even when the config lists none.
   - Antigravity: marker files written by OpenViking-named global plugins, MCP servers, hooks, skills and rules, plus `antigravity-cli/mcp/<server>/`. A tool list is not proof: MCP tools outside the session's own `mcpServers` are deferred behind `call_mcp_tool`, so they do not appear as `mcp_*` tools. `--include-default-customizations=false` does nothing and `--app-data-dir` refuses an absolute path. The workspace's `.agents/`, `.agent/`, `_agents/` and `_agent/`, at every level up to the git root, load anyway with no switch to stop them (agy 1.5.3); OpenViking SuperAgent warns about OpenViking pieces there instead, and the `OPENVIKING_*` variables keep them inert. `agy models` also starts the MCP servers it finds and takes no `--gemini-dir`, so setup's login check runs it with `HOME` pointing at the same filtered config home.
   - GitHub Copilot CLI (`config-home`): `COPILOT_HOME` is `<dataDir>/copilot/home`. `config.json` (which holds the login) and `settings.json` are copied without OpenViking, Copilot's own memory and auto-update off; `mcp-config.json` loses OpenViking's servers; `hooks/`, `installed-plugins/`, `plugin-data/`, `skills/`, `agents/` and `instructions/` are linked entry by entry, OpenViking's left out. `--disable-builtin-mcps` keeps the built-in GitHub MCP servers out, and `--no-custom-instructions` with the session option `skipCustomInstructions` keeps `AGENTS.md` and `.github/copilot-instructions.md` out. Workspace pieces cannot be switched off; OpenViking SuperAgent warns about them. Whether the switches hold on a signed-in account is not yet confirmed.
   - Factory Droid (`config-home`): `FACTORY_HOME_OVERRIDE` is `<dataDir>/droid/home`, whose `.factory/` links the login (`auth.v2.*`), `host.json`, certificates and binaries, copies `settings.json` and `mcp.json` without OpenViking, and links `hooks/`, `plugins/`, `skills/`, `droids/` and `commands/` entry by entry, OpenViking's left out. `HOME` stays, because the macOS Login Keychain that decrypts the login is found through it. The session is opened with `disableBuiltinSkills` and the policy as `systemPromptOverride`. Workspace pieces get a warning, as for Copilot.
   - Qoder (`launch-args`): the session's worker is started with `--setting-sources ''`, `--disable-builtin-skills` and `--strict-mcp-config` plus a generated `--mcp-config` that names `personal_agent` and explicitly configured ordinary MCP servers, with OpenViking entries filtered. The CLI keeps its own config home and login but does not discover owner instruction files, skills or MCP servers. Task workers use the same flags with only their task-authorized `personal_agent` server. The `system`/`init` frame names anything that still loaded.

   Never point these at the owner's real homes: some CLIs write to the real config even when only part of the home is redirected. TraeX, for example, needs `TRAE_HOME`, not just `TRAECLI_HOME`.

   CLIs differ from their help text. Two examples:
   - Pi (1.9.0, verified in its resource loader): `-ne` disables extension discovery and the built-in extensions while explicit `--extension` paths still load. Resolve enabled user/project extensions with Pi's package manager before passing paths back; walking only `extensions/` loses settings and package sources. Keep `codemode` and `tool-search` as well as `mcp`: other MCP servers need those indirect tools. Preserve the original agent directory so model and MCP configuration, credential storage and locks keep their usual paths.
   - Codex merges `-c mcp_servers={}` instead of replacing the table.

   Only the real binary tells you which way it behaves.

The `OPENVIKING_*` variables `openVikingAgentEnv` sets (`deployment-config.cjs`) keep a plugin that loads anyway inert. They are a second line, not the mechanism.
