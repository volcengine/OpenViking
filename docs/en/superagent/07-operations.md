---
description: "Running OpenViking SuperAgent day to day: start, stop and logs, upgrades and rollback, autostart, multiple instances, the local console, runtimes and background tasks, and troubleshooting."
---

# Operations

## Commands {#commands}

```bash
ovsa status                            # status of every instance
ovsa logs [instance]                   # follow logs
ovsa start|stop|restart [instance|console]
ovsa upgrade <instance>|all            # upgrade; --wait follows it to the end
ovsa job <job-id>                      # how a restart/upgrade handed to the console went
ovsa setup                             # add, edit or remove instances
ovsa login <channel> [instance]        # reauthorize after expiry or a password change
ovsa autostart enable|disable          # start at login
ovsa --lang zh|en                      # CLI language
```

`ovsa restart` and `ovsa upgrade` hand the work to the console process and return quickly; add `--wait` to follow it. When an instance has restarted or upgraded, its owner gets a message in chat with the version it now runs; on failure, the reason and how to retry. The same notice is sent when an instance restarts itself from its own shell.

Configuration defaults to `~/.ov-superagent/config.json`. Editing a source checkout does not change an installed service; publish a release and run `ovsa upgrade`.

## Upgrade and rollback {#upgrade-and-rollback}

```bash
ovsa upgrade primary
ovsa upgrade all --wait
```

On macOS / Linux, the console reads the latest published release, downloads it, verifies its SHA-256 and size, checks that the bundled Node, Pi and `ovsa` run, then switches `~/.ov-superagent/current` and keeps the previous release as `~/.ov-superagent/rollback`. Instances restart one at a time, and one that does not come up goes back to the previous release. User machines run no `npm ci` and need no git.

Windows follows the preview channel: the PowerShell installer shipped with the release does the same verification and switch, and moves everything back if an instance cannot start.

Manual rollback:

```bash
# macOS / Linux
ln -sfn "$(readlink ~/.ov-superagent/rollback)" ~/.ov-superagent/current && ovsa restart
```

On Windows, rerun the installer with the version named by `~\.ov-superagent\rollback`:

```powershell
& ([scriptblock]::Create((irm https://ovrelease.tos-cn-beijing.volces.com/superagent/install.ps1))) -Version <version> -NoSetup
ovsa restart
```

## Autostart {#autostart}

```bash
ovsa autostart enable
```

Linux uses a systemd user unit, macOS a LaunchAgent, and Windows a script in the current user's Startup folder (no service, no administrator). On a Linux server that must keep running after logout, also run `loginctl enable-linger`. Setup asks about autostart when it finds it off.

## Multiple instances {#multiple-instances}

One machine can run several instances, for example one working as a colleague in team groups and one answering questions. The easiest way is to run `ovsa setup` again and choose to add one.

Each instance has its own ID, port, data directory, workspace, OpenViking configuration and, with Feishu, its own Feishu app, so they do not interfere; they share the installed release and the console. After editing `agents` in `config.json` by hand, run `ovsa start <new-instance>` and `ovsa restart web`.

To remove an instance, choose removal in `ovsa setup` (the default is cancel). Only its configuration and processes are removed; the workspace, chat history, credentials, OpenViking memory and the bots on each platform stay.

## Local console {#console}

Open `http://127.0.0.1:3737` in a browser to see every instance:

- **Status**: what `/status` shows, plus health and each channel's connection.
- **Conversations**: messages and replies by channel, conversation and thread. Open a message to see the router's evidence, its action, the worker it went to and how the reply was delivered.
- **Tasks**: each background task's timeline, result and worker session.
- **Activity**: for each turn, what came in, what the model thought, which tools it called and what it sent.
- **Memory**: how much of the conversation is synced into OpenViking, the email and meeting notes stored, where the Soul comes from, and the preferences and search results attached to each line.
- **Timers** and **Settings**: settings can run the same wizard as `ovsa setup`, and start, stop, restart or upgrade instances.

The console answers local requests only by default. On a server, forward it over SSH:

```bash
ssh -L 3737:127.0.0.1:3737 <server>
```

Where SSH is not an option, `ovsa console auth` gives the console an API key; it then listens on every interface and asks for the key. The key travels over plain HTTP, so put the console behind a TLS reverse proxy on a network you do not trust.

## Runtimes, models and background tasks {#runtime-and-workers}

In the owner's direct chat:

- `/runtime` shows or switches the runtime, listing only those this machine can start. The new session carries OpenViking's recent conversation, and messages the switch interrupted are handed to the new runtime, so nobody has to send them again.
- `/model` and `/effort` change only the current runtime's model and reasoning effort, from the next turn, without a new session.
- Answering messages and background work can use different runtimes and models, set separately on the `/runtime` card.

Up to 3 background workers run at once by default, plus 1 kept for follow-ups to existing tasks. Adjust them with `OV_SUPERAGENT_WORKER_SLOTS` and `OV_SUPERAGENT_WORKER_RESERVED_SLOTS` (under `env` in `config.json` they apply to every instance). Each worker is its own CLI process, so how many you add depends on your model service's rate limits and the machine's memory and CPU.

When the model service fails (network errors, timeouts, rate limits, upstream failures), the failed turn can be retried once on a backup runtime, returning to the primary after 10 minutes by default. Configure it in the instance entry of `config.json`:

```json
{
  "primaryRuntime": "claude",
  "fallbackRuntime": "codex",
  "fallbackReturnAfterMs": 600000
}
```

## Troubleshooting {#troubleshooting}

| Symptom | Check |
| --- | --- |
| No response at all | `ovsa status` to see whether the instance is up; `curl http://127.0.0.1:3737/ready` returns 200 while at least one channel runs, and `degraded` names the failing channel; then `ovsa logs <instance>` |
| A group line did not wake it | `/status` in your direct chat shows that group's wake level and how many lines were kept as context in the last 24 hours |
| It should have answered but did not | Open that message under **Conversations** in the console to see the router's decision and its reason |
| Expired credentials | `ovsa login <channel>` |
| A runtime is unavailable | Whether that CLI is signed in and recent enough; see [Install and set up](./02-install.md#prerequisites) |
| A model call failed | It replies in the original conversation, quoting the message, with the actual error; messages are not dropped silently |

SuperAgent uses its own bundled PM2 with state under `~/.ov-superagent/pm2`, separate from any PM2 you run yourself.
