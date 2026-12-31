---
description: Official desktop app for OpenViking bringing context workspace, local folder sync, multi-agent setup, live recall tracing, and asset sync into one interface.
---

# OpenViking Desktop

OpenViking Desktop is the official desktop app for OpenViking. It brings the context workspace, multi-agent setup and asset sync, and live session and memory inspection into a single interface.

It does not replace the individual agent integrations. Instead, it uses the same OpenViking configuration so you can manage service profiles and context files, connect coding agents on your machine or over SSH, sync local sessions and assets, and verify recall and memory extraction in real conversations. If you prefer the terminal, you can set up the same agent integrations on macOS, Linux, or Windows with the [unified installer](./overview.md#install-the-plugins).

OpenViking Desktop supports macOS (Apple Silicon and Intel), Windows (x64), and Linux (x64 and arm64). It ships with English and Chinese UI, light/dark/system themes, and built-in automatic updates, all configurable under **Settings**.

## Download

This page fetches the latest release automatically when opened; you can also download the matching installer directly below.

<DesktopDownloads>

| Platform | Architecture | Download (v1.0.47) |
|----------|--------------|--------------------|
| macOS | Apple Silicon (arm64) | [Download DMG](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/darwin-arm64/OpenViking-1.0.47-mac-arm64.dmg) |
| macOS | Intel (x64) | [Download DMG](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/darwin-x64/OpenViking-1.0.47-mac-x64.dmg) |
| Windows | x64 | [Download installer (.exe)](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/win32-x64/OpenViking-1.0.47-win-x64.exe) |
| Linux | x64 | [Download AppImage](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/linux-x64/OpenViking-1.0.47-linux-x86_64.AppImage) · [Download .deb](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/linux-x64/OpenViking-1.0.47-linux-amd64.deb) |
| Linux | arm64 | [Download AppImage](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/linux-arm64/OpenViking-1.0.47-linux-arm64.AppImage) |

</DesktopDownloads>

## Get started

1. Download and launch the package that matches your platform and architecture.
2. Choose your display language and theme in the first-run wizard.
3. Connect to OpenViking: sign in with your OpenViking email account for the hosted workspace, or enter a server URL and API Key for a self-hosted service (you can also import an existing local `~/.openviking/ovcli.conf`). Multiple profiles can be saved and switched at any time.
4. Open **Agent** to see automatically discovered coding tools on this machine or remote SSH hosts, install or update integrations in one click, and restart each agent when prompted.
5. Switch between **Workspace**, **Activity**, and **Agent** in the left rail to browse context, inspect recall and commits, and sync local assets.

## Context workspace and folder sync

**Workspace** gives you the unified OpenViking virtual filesystem (`user`, `agent`, `resources`, `system`) with live Markdown preview, editing, and quick switching across connections, accounts, and user scopes.

- Import local files or folders into your knowledge base, or watch local directories for automatic re-sync;
- Use **VikingBot** or the built-in **OpenViking CLI terminal** in the right panel to query your directory or run commands such as `add-resource`, `add-memory`, and `find`.

![OpenViking Desktop Workspace view](../../images/openviking-desktop/workspace-en.webp)

## Agent hub and asset sync

**Agent** detects installed coding tools and agents locally (and on configured SSH machines), including Claude Code, Codex, Cursor, TRAE / TRAE CN, Antigravity, OpenCode, GitHub Copilot, pi Coding Agent, DeepSeek Harness, and OpenViking CLI.

- Install, repair, or update plugins, hooks, and MCP configurations in one click, and verify connection alignment;
- Browse per-agent **Sessions**, **Memories**, **Skills (`SKILL.md`)**, and agent-specific instructions or rules (such as Codex `AGENTS.md`, Claude Code `.claude/rules` and commands, and Antigravity workflows);
- Track sync status per active connection and scope, with single-item sync, recent 7-day batch sync, or full sync.

![OpenViking Desktop Agent hub](../../images/openviking-desktop/agent-hub-en.webp)

Exact lifecycle hooks, MCP tools, and automatic recall behavior still depend on each host integration. Refer to the corresponding integration guide for host-specific details.

## Live activity and memory impact

**Activity** pairs the agent conversation on the left with OpenViking Hook / API calls in the middle and the memory engine output on the right.

- Inspect which memories and resources were recalled and injected before each prompt;
- Verify when `commit` runs on session end or before compaction, and see the memory categories affected (profile, entities, events, preferences, cases, and patterns);
- Quickly confirm that an integration is active and diagnose configuration, hook, or connectivity issues.

![OpenViking Desktop Activity and recall trace view](../../images/openviking-desktop/activity-en.webp)

## Local data and privacy

To display integration status, session traces, and local assets, OpenViking Desktop reads the relevant agent configurations, logs, and memory files on your machine (or remote SSH machines you explicitly add). OpenViking Desktop encrypts the API key copy saved in its own local connection store; however, when you sync an API-key connection to an agent or the CLI, it also writes that key as a plain JSON field in `~/.openviking/ovcli.conf` on the local or selected SSH machine so the CLI and agent plugins can read it. Protect `~/.openviking/ovcli.conf` with restrictive file permissions and exclude it when sharing directories or creating backups. Selected content is sent to the active OpenViking service only when you sync it or invoke a service-backed action. Before syncing, confirm the target service address and review your selection for sensitive data.

## See also

- [Capability Reference](./plugin-development.md)
- [Choose an agent integration](./overview.md)
- [Claude Code Plugin](./claude-code.md)
- [Codex Plugin](./codex.md)
- [Cursor Integration](./cursor.md)
- [TRAE Integration](./trae.md)
- [Antigravity Integration](./antigravity.md)
- [OpenCode Plugin](./opencode.md)
