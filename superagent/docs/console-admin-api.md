# OVSA control page and admin API

The control page in web-studio (`/admin/superagent`) shows what the daemon on
this machine is doing and edits the same settings the `/runtime` card in the
agent chat edits. It is the first half of putting OVSA into Lark: the page and
the API come first, the Feishu web-app shell and its open_id login later.

## What it does

- **Status**: daemon version, uptime and subscriber state, the router's runtime,
  model, effort and queue, the workers' slots and runtime, and the live and
  recently ended tasks.
- **Settings**: router runtime, model and effort; worker runtime, model, effort,
  worker slots and the follow-up reserve. Writes go through the commands the
  chat card already uses (`/runtime`, `/model`, `/effort`, worker settings), so
  validation, wording and scope are the ones the owner knows.
- **Audit**: every accepted submission is appended to
  `<dataDir>/admin-audit.jsonl` (mode 0600) and to the daemon's activity feed.

Nothing on this page restarts or upgrades the daemon. Every setting it edits is
read at the next decision, so no restart is required; the answer says so
explicitly (`restartRequired: false`).

## Setup

1. Run the daemon (`ov-superagent start`). The admin API is part of its HTTP
   listener (`OV_SUPERAGENT_PORT`, 3738 by default, loopback only).
2. Open web-studio at `/admin/superagent` (management mode), keep the default
   `http://127.0.0.1:3738`, and press Connect.
3. If the daemon sets `OV_SUPERAGENT_ADMIN_TOKEN`, paste that value into the
   token field. It is kept in this browser's localStorage only.

Options:

| Variable | Meaning |
| --- | --- |
| `OV_SUPERAGENT_ADMIN_TOKEN` | Optional bearer token. At least 16 characters. When set, every admin request must carry it. |
| `OV_SUPERAGENT_ADMIN_ORIGINS` | Comma-separated origins allowed to call the admin API besides loopback pages, e.g. `https://studio.example.com`. Only meaningful with a token. |

Without a token the API accepts only pages that are themselves on this machine:
the request's `Host` must be loopback and its `Origin`, when present, a loopback
origin. A page on another site cannot read or change anything.

## API

All routes are under `/api/v1/admin`, answer JSON, and never cache.

### `GET /status`

```json
{
  "generatedAt": "2026-12-01T10:00:00.000Z",
  "revision": "0f1c…",
  "daemon": { "version": "0.5.7-preview", "instanceId": "default", "pid": 4242,
              "uptimeSeconds": 3725, "status": "ready", "ready": true,
              "subscriber": "running", "connectors": { "lark": { "running": true } } },
  "router": { "runtime": "codex", "model": "gpt-x", "resolvedModel": "gpt-x-2026",
              "effort": "medium", "phase": "ready", "connected": true, "queued": 0 },
  "workers": { "runtime": "router", "effectiveRuntime": "codex", "model": "",
               "effort": "", "slots": 3, "reservedSlots": 1, "inUse": 1, "reservedInUse": 0 },
  "tasks": { "total": 12, "live": [], "recent": [] }
}
```

`revision` identifies the settings as they are now; a write sends the revision it
read, and a write against an older one is refused with 409 instead of applying
over someone else's change.

### `GET /settings`

The current router and worker settings, the runtimes this machine can start
(with their known models and effort levels), the slot bounds, and
`restartRequired: false`. A runtime the machine cannot start is listed with
`available: false` rather than hidden, so a page never silently loses the value
the daemon is running on.

### `PUT /settings`

```json
{
  "revision": "0f1c…",
  "router": { "runtime": "pi", "model": "claude-sonnet", "effort": "low" },
  "worker": { "runtime": "codex", "model": "gpt-x", "slots": 5, "reservedSlots": 2 }
}
```

Only the fields present are applied; a value equal to the current one is not a
change. The answer lists what each step did, in the order the chat card applies
them (router runtime, model, effort; worker runtime, model, effort, slots):

```json
{
  "ok": true,
  "appliedAt": "2026-12-01T10:01:00.000Z",
  "steps": [{ "key": "router.runtime", "label": "router Runtime", "ok": true, "text": "已切换 Runtime：pi…" }],
  "settings": { }
}
```

Unknown fields and values outside the bounds are refused with 400 rather than
ignored. `worker.runtime` may be `"router"` for "follow the router".

### `GET /audit?limit=20`

The most recent submissions, newest first: when, what each step did, and whether
all of them applied. Task titles, chat names and message text never enter it.

## Limits of this phase

- Read status and change parameters only. Upgrade, restart and log streaming are
  a later phase, and they need the page to reconnect by itself.
- No login of its own: loopback and an optional token. The Feishu web app gets
  open_id verification and a per-person allowlist when it is built.
- The page changes settings for the instance the daemon serves; it does not
  manage several instances.
