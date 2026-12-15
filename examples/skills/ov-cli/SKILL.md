---
name: ov-cli
description: "Use this skill when the user asks about the OpenViking CLI (`ov`) or when available MCP tools cannot complete an OpenViking task. It covers Compile jobs and results, asynchronous tasks, Watch subscriptions for automatic resource updates, Privacy credentials, resource permissions (ACL), and service status. Use `ov --help` to find other commands."
---

# OpenViking CLI

Use the configured `ov` identity. Keep API keys and environment values out of commands, logs and chat. Use `ov -o json ...` for structured output.

Prefer the host's tools for ordinary search, file operations, memory and task tracking when available. Do not switch identities to work around a denial.

## Discover commands

For tasks beyond the guides below, use the installed CLI's help. Start with `ov --help` to find a command, then append `--help` at each level to check subcommands, required arguments and examples before running it.

For example, to view snapshot history, follow `ov --help` → `ov snapshot --help` → `ov snapshot log --help`. If the installed CLI has no matching command, report the limitation instead of guessing flags.

## Task guides

Read only the relevant guide. Paths are relative to this file.

- [Compile](references/compile.md) — create, update or run a compilation, inspect history or find changed files. Resolve missing inputs before submitting.
- [Privacy](references/privacy.md) — find a field reference, use it in a command or update selected fields without displaying secrets.
- [ACL](references/acl.md) — inspect or change access to a shared resource. Prefer the host's `get_acl` for read-only checks when available.
- **Asynchronous tasks** — use `ov task list` to find a task ID and `ov task status <task-id>` to check progress. If the user requests cancellation, run `ov task cancel <task-id>` and check the status again. A task marked `cancelling` is still stopping.
- **Watch** — list automatic refresh subscriptions with `ov task watch ls`. To stop future updates, run `ov task watch rm <task-or-uri>` with the subscription ID or target URI. The resource stays in place.
- **Service status** — run `ov -o json system status` and report whether the service is initialized.
