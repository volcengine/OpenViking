---
description: "Day-to-day operations for OpenViking SuperAgent: CLI commands, symlink upgrades and automatic rollback, autostart, multi-instance isolation, the local console, runtime failover, and troubleshooting."
---

# Operations

SuperAgent runs locally as a background daemon with releases, configuration, and bundled PM2 state consolidated under `~/.ov-superagent/`, isolated from your own Node, PM2, and project repositories.

## Commands {#commands}

```bash
ovsa status                            # status and channel health of every instance
ovsa logs [instance]                   # follow live logs
ovsa start|stop|restart [instance|console]
ovsa upgrade <instance>|all            # upgrade; --wait blocks until completion
ovsa job <job-id>                      # inspect a restart/upgrade job run by the console
ovsa setup                             # add, edit, or remove instances
ovsa login <channel> [instance]        # reauthorize after expiry or password change
ovsa autostart enable|disable          # toggle start at login
ovsa --lang zh|en                      # switch CLI display language
```

`ovsa restart` and `ovsa upgrade` hand off execution to the background console process and return immediately; pass `--wait` to follow progress. Once complete, the owner receives a chat notification with the running version (or the failure reason and retry instructions)—even when an instance triggers its own restart from its shell.

Configuration defaults to `~/.ov-superagent/config.json`. Editing a local source checkout does not affect an installed release; publish a release and run `ovsa upgrade`.

## Upgrade and rollback {#upgrade-and-rollback}

```bash
ovsa upgrade bob          # one instance
ovsa upgrade all --wait   # every instance, followed to the end
```

![Release layout, safe upgrades, and automatic rollback: left shows ~/.ov-superagent with releases, current and rollback symlinks, config.json, and isolated pm2; right shows download/checksum verify, smoke check, symlink switch, sequential restart, and automatic rollback on startup failure](/superagent/21-upgrade-rollback-topology.en.svg)

On macOS / Linux, the console fetches the latest release, verifies SHA-256 and file size, confirms that the bundled Node, Pi, and `ovsa` binaries run, switches `~/.ov-superagent/current`, and retains the previous version at `~/.ov-superagent/rollback`. Instances restart one at a time; if any instance fails to come up, it automatically reverts to `rollback`. User machines run no `npm ci` and require no git.

When the Codex or Claude Code your instances use is not current, the upgrade updates it too and names the version in its notice. If you switched the CLI's own updates off, or the update fails, the version you have stays in use.

Windows follows the preview channel: the PowerShell installer shipped with the release performs the same checks and switch, reverting everything if an instance fails to start.

To roll back manually:

```bash
# macOS / Linux
ln -sfn "$(readlink ~/.ov-superagent/rollback)" ~/.ov-superagent/current && ovsa restart
```

On Windows, rerun the installer with the version recorded in `~\.ov-superagent\rollback`:

```powershell
& ([scriptblock]::Create((irm https://ovrelease.tos-cn-beijing.volces.com/superagent/install.ps1))) -Version <version> -NoSetup
ovsa restart
```

## Autostart {#autostart}

```bash
ovsa autostart enable
```

Autostart installs under your normal user account with no root or administrator privileges: a systemd user unit on Linux, a LaunchAgent on macOS, and a Startup folder script on Windows. On Linux servers that must keep running after SSH logout, also run `loginctl enable-linger`. `ovsa setup` turns it on with the first instance. If you do not want it, run `ovsa autostart disable`; setup does not turn it on again.

## Multiple instances {#multiple-instances}

One machine can host multiple instances with distinct roles—for example `primary` acting as an engineering teammate and `qa` serving product Q&A groups. Run `ovsa setup` and choose "Add an instance"; once it is there, send `/onboard` in its Feishu chat to make it the Q&A assistant.

Each instance maintains its own ID, port, data directory, workspace, OpenViking configuration and user, and (for Feishu) its own Feishu app, so instances never collide while sharing one installed release, console, and bundled PM2. After editing `agents` in `config.json` manually, run `ovsa start <new-instance>` and `ovsa restart web`.

To remove an instance, select removal inside `ovsa setup` (defaulting to cancel). Removal deletes only the configuration entry and running process—preserving the workspace, chat history, credentials, OpenViking memory, and platform bots.

![Multi-instance isolation, local console, and runtime failover: top-left compares isolated primary and qa instances; top-right shows local console :3737 views and secure remote access; bottom shows automatic fallbackRuntime failover with 10-minute return alongside 3+1 Worker slot configuration](/superagent/22-multi-instance-and-failover.en.svg)

## Local console {#console}

Open `http://127.0.0.1:3737` in a browser to inspect every instance on the machine:

- **Status**: Everything `/status` reports, plus health checks and per-channel connectivity.
- **Conversations**: Browse messages and replies by channel, chat, and thread; open any message to see Router evidence, action taken, Worker assignment, and delivery outcome.
- **Tasks**: View each background task's timeline, final output, and Worker session.
- **Activity**: Inspect per-turn inputs, reasoning steps, tool calls, and replies.
- **Memory**: Monitor OpenViking sync progress, archived emails and meeting notes, `SOUL.md` source, and per-message preferences and recall hits.
- **Timers** and **Settings**: Manage timers, run the setup wizard in the browser, or start, stop, restart, and upgrade instances.

By default the console binds only to localhost (`127.0.0.1`). On remote servers, tunnel over SSH:

```bash
ssh -L 3737:127.0.0.1:3737 <server>
```

Where SSH is unavailable, run `ovsa console auth` to set an API key; the console then listens on all interfaces and enforces the key. Because the key travels over HTTP, place it behind a TLS reverse proxy on untrusted networks.

## Runtimes, models and background tasks {#runtime-and-workers}

Adjust runtimes and models anytime from owner DM:

- **`/runtime`**: Lists runtimes available on this machine and switches live. The new session loads recent history from OpenViking and carries over any interrupted messages so nobody has to resend them. On Feishu's `/runtime` card, foreground replies and background Workers can be set to different runtimes and models.
- **`/model` and `/effort`**: Change model and reasoning effort for the active runtime starting next turn without resetting the session.

Up to **3 regular background Workers** run concurrently by default, plus **1 reserved slot** dedicated to follow-ups on existing tasks. Tune them with `OV_SUPERAGENT_WORKER_SLOTS` and `OV_SUPERAGENT_WORKER_RESERVED_SLOTS` (under `env` in `config.json` to apply to all instances). Each Worker is its own CLI process, so scale according to API rate limits, memory, and CPU. See [Router and Worker Scheduling](./router-and-workers.md) for scheduling and directory cleanup details.

When the primary model service fails (network errors, timeouts, rate limits, upstream outages), configure a backup runtime to retry once and return to the primary after 10 minutes by default:

```json
{
  "primaryRuntime": "claude",
  "fallbackRuntime": "codex",
  "fallbackReturnAfterMs": 600000
}
```

## Troubleshooting {#troubleshooting}

| Symptom | What to Check |
| --- | --- |
| No response at all | Run `ovsa status` to check if the instance is online; check `curl http://127.0.0.1:3737/ready` (`200` means at least one channel is running, `degraded` identifies failing channels); inspect `ovsa logs <instance>` |
| Group message did not wake it | Send `/status` in owner DM to check that group's wake level and 24-hour context-only count |
| Should have answered but stayed silent | Open that message under **Conversations** in the local console to inspect the Router's decision and reason |
| Expired channel credentials | Run `ovsa login <channel>` |
| Runtime unavailable | Verify the CLI is signed in and meets version requirements in [Install and set up](./install.md#prerequisites) |
| Model API failure | SuperAgent replies in the original chat quoting the message with the actual error rather than dropping it silently |

SuperAgent uses its own bundled PM2 stored under `~/.ov-superagent/pm2`, completely separate from any PM2 you run yourself.
