---
description: Understand Viking URI syntax, public and internal scopes, the home alias (~), directory layout, deterministic file IDs, and calendar path variables.
---

# Viking URI

Every file and directory in OpenViking is addressed by a `viking://` URI. A unified URI scheme lets agents, CLIs, SDKs, and access control rules refer to resources, memories, skills, and sessions consistently.

## Format & Scopes

```text
viking://{scope}/{path}
```

- **scheme**: Always `viking`
- **scope**: Top-level namespace (`resources`, `user`, `agent` are public; `queue`, `temp`, `upload` are internal)
- **path**: Hierarchical path inside the scope

| Scope | Purpose | Lifecycle | Visibility |
| --- | --- | --- | --- |
| `resources` | Account-shared reference material and objective knowledge | Long-term | Account-global (refinable via [ACL](multi-tenant-and-access.md)) |
| `user` | User-owned memories, private resources, skills, peers, and sessions | Long-term / session lifetime | Owning user |
| `agent` | Account-shared skills and tool definitions (`endpoints` and `payments` are planned) | Long-term | Account-global |
| `queue`, `temp`, `upload` | Processing queues, parsing workspace, temporary uploads | Temporary | Internal only |

Public API and CLI operations accept the public scopes (`resources`, `user`, `agent`) and root `viking://`. Internal scopes (`queue`, `temp`, `upload`) cannot be addressed directly through public URI parameters.

## Home Alias (`~`)

`~` is a server-side alias for the authenticated caller's own user root: `viking://~` expands to `viking://user/{user_id}` and `viking://~/memories/note.md` expands to `viking://user/{user_id}/memories/note.md`.

Key resolution rules:

- **Universal across control planes**: Accepted wherever a public-scope URI is valid (REST API, `ov` CLI, SDKs, MCP).
- **First segment only**: `~` is expanded only as the leading segment; `viking://resources/~/x` and `viking://user/alice/~/x` treat `~` as a literal segment.
- **Always canonicalized on output and storage**: Responses echo the expanded canonical URI, and persisted records (vector entries, watch keys) store canonical URIs rather than `viking://~`.
- **Requires request identity**: Expansion uses the request's effective `user_id` for all roles (including `root`). Contexts without a request identity (internal storage paths, background jobs) reject `~` rather than guessing a user.
- **Replaces legacy shorthands**: Legacy uid-less paths (`viking://user/memories/...`, `resources`, `skills`, `peers`, `privacy`, `sessions`) and `viking://session/{session_id}` are no longer accepted. Requests using uid-less user paths fail with an error pointing to `viking://~/...`. Listing `viking://user/` itself shows the container of user spaces (a user key lists only its own space).

Identity path segments (`{user_id}`, `{peer_id}`) must be safe single segments such as `alice` or `web-visitor-alice`.

## Canonical Directory Layout

```text
viking://
├── resources/                          # Account-shared resources (ACL-capable)
│   └── {project}/
│       ├── .abstract.md                # L0 directory abstract
│       ├── .overview.md                # L1 directory overview
│       └── {files...}                  # L2 content
│
├── user/
│   └── {user_id}/                      # Alias: viking://~/
│       ├── memories/                   # User memories
│       │   ├── profile.md
│       │   ├── preferences/
│       │   ├── entities/
│       │   ├── events/
│       │   ├── cases/
│       │   ├── trajectories/
│       │   └── experiences/
│       ├── resources/                  # User-private resources
│       ├── skills/                     # User-private skills
│       ├── peers/
│       │   └── {peer_id}/
│       │       ├── memories/           # Peer-scoped memories
│       │       └── resources/          # Peer-scoped resources
│       └── sessions/
│           └── {session_id}/
│               ├── .abstract.md
│               ├── .overview.md
│               ├── .meta.json
│               ├── messages.jsonl
│               ├── tools/
│               └── history/
│
└── agent/                              # Account-shared capabilities (no Agent ID layer)
    ├── skills/                         # Shared skill definitions
    ├── tools/                          # Shared MCP tool definitions
    ├── endpoints/                      # Planned (A2A, ANP, etc.)
    └── payments/                       # Planned (AP2, etc.)
```

### Namespace Boundaries

- **Shared vs. private resources**: `viking://resources/...` is account-shared and supports per-directory or per-file [ACLs](multi-tenant-and-access.md). `viking://user/{user_id}/resources/...` is private; move a resource into `viking://resources/` to share it.
- **User access boundary**: Even `ADMIN` keys can access only their own `viking://user/{user_id}/...` path. `ROOT` can inspect across user spaces, though `ROOT` API keys cannot invoke data APIs in `api_key` mode.
- **Account-shared `agent` scope**: `viking://agent/...` does not carry an Agent ID identity layer and is not filtered by `actor_peer_id`; sharing is isolated per account. Peer-specific data always belongs under `viking://user/{user_id}/peers/{peer_id}/...`.
- **Skill registration boundary**: Placing `SKILL.md` under `viking://resources/` stores an ordinary document, not an active Skill. Skills must be installed under `viking://~/skills/` or `viking://agent/skills/` via the Skill API or CLI.

## Deterministic File IDs & Special Files

Every regular file (L2) automatically receives a deterministic `id` computed as `md5(f"{account_id}:{uri}")`, which serves as the primary key of its vector index record and is returned by `stat()`.

- Callers can cross-reference vector records directly from metadata without an extra lookup.
- Moving or renaming a file changes its `id` (vector records are re-keyed during URI migration).
- Directories do not expose a single `id` because they may have separate records for L0 and L1.

Directories may contain three special system files:

| Special File | Role |
| --- | --- |
| `.abstract.md` | L0 directory abstract (default body budget: 256 characters) |
| `.overview.md` | L1 directory overview (default body budget: 4,000 characters) |
| `.meta.json` | Structured metadata (for example, session metadata) |

## Server-Side Path Variables

Viking URI supports `{namespace:key}` template variables resolved **server-side** at request execution time (clients pass the template string as-is). The built-in `calendar` namespace simplifies organizing time-series resources such as logs, emails, reports, and snapshots:

| Variable | Meaning | Example (`2026-05-07`) |
| --- | --- | --- |
| `{calendar:today}` | Full current date path | `2026/05/07` |
| `{calendar:yesterday}` | Previous date path | `2026/05/06` |
| `{calendar:tomorrow}` | Next date path | `2026/05/08` |
| `{calendar:year}` | 4-digit year | `2026` |
| `{calendar:month}` | Zero-padded month | `05` |
| `{calendar:day}` | Zero-padded day | `07` |
| `{calendar:ym}` | Year/month | `2026/05` |
| `{calendar:quarter}` | Quarter (`Q1`–`Q4`) | `Q2` |
| `{calendar:yq}` | Year/quarter | `2026/Q2` |
| `{calendar:week}` | Zero-padded ISO week | `19` |
| `{calendar:yw}` | Year/ISO week | `2026/w19` |

Examples of server-side rendering:

```text
viking://resources/emails/{calendar:today}/inbox      → viking://resources/emails/2026/05/07/inbox
viking://resources/logs/{calendar:yesterday}/app.log  → viking://resources/logs/2026/05/06/app.log
viking://resources/reports/{calendar:ym}/summary.pdf  → viking://resources/reports/2026/05/summary.pdf
```

By convention, use a trailing slash for directory URIs (`viking://resources/docs/`) and omit it for files (`viking://resources/docs/api.md`). For filesystem commands and API calls over URIs, see [Filesystem API](../reference/api/filesystem.md).

## Related Documents

- [Context Model](context-model.md) — Context types and L0/L1/L2 sidecars
- [Architecture & Storage](architecture.md) — How VikingFS maps URIs to RAGFS and vectors
- [Multi-Tenant & Access](multi-tenant-and-access.md) — Account, user, peer isolation, and resource ACLs
- [Memory and Sessions Guide](../features/memory-and-sessions.md) — Session storage layout and memory audit records
