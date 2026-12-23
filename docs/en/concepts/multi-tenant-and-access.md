---
description: Understand OpenViking's multi-tenant identity model (account, user, peer, roles), authentication modes, and hierarchical resource ACLs.
---

# Multi-Tenant & Access Control

A single OpenViking Server serves multiple teams or applications through two layered identity boundaries—`account` and `user`—combined with optional in-account **Resource Access Control (ACL)** for fine-grained sharing under `viking://resources/`.

## Identity Model & Roles

### Identity Hierarchy

- **`account_id` (Tenant boundary)**: Outer isolation unit representing a workspace, team, or customer. All data (`resources`, `user`, `agent`, `sessions`) is strictly isolated across accounts; underlying storage paths automatically carry `/local/{account_id}/...`.
- **`user_id` (User boundary)**: Per-account user identity isolating memories, private resources, private skills, and sessions. Even an `ADMIN` accesses only its own user space for data operations.
- **`peer_id` (Sub-scope inside a user)**: Identifies an interaction peer under `viking://user/{user_id}/peers/{peer_id}/...`. `peer_id` never defines a tenant or changes user identity. Passing `X-OpenViking-Actor-Peer: <peer_id>` (or SDK/CLI `actor_peer_id`) restricts filesystem and retrieval views under `peers/` to that single peer while leaving user memories, private/shared resources, skills, and session ownership unchanged. Identity path segments must be safe single segments (for example, `web-visitor-alice`).

### Roles

| Role | Scope | Capabilities |
| --- | --- | --- |
| `ROOT` | Global | Create/delete accounts, manage users, operations/diagnostics; **cannot** call tenant-scoped data APIs in `api_key` mode because it is not bound to a tenant user |
| `ADMIN` | Single account | Manage users and keys inside its account; implicitly holds `manage` on `viking://resources/...`; calls data APIs as its own user identity |
| `USER` | Single account | Access its own user/peer/session data and permitted shared resources/skills within its account |

## Authentication Modes

| Mode | Configuration | Identity Source | Notes |
| --- | --- | --- | --- |
| `api_key` | `server.auth_mode = "api_key"` + `root_api_key` | Root key or user/admin API key | Server resolves `account_id`, `user_id`, and role from the key; do not pass `X-OpenViking-Account` / `X-OpenViking-User` headers |
| `trusted` | `server.auth_mode = "trusted"` | Upstream gateway headers `X-OpenViking-Account` and `X-OpenViking-User` | Gateway may also assert `X-OpenViking-Role: user` or `admin` when `root_api_key` is configured and matched; `X-OpenViking-Role: root` is rejected |
| Dev mode | `auth_mode = "api_key"` without `root_api_key` | Fixed `default/default` as `ROOT` | Localhost only; **not** a production single-tenant mode |

### Choosing an Integration Pattern

| Deployment Scenario | Recommended Pattern |
| --- | --- |
| One agent instance per user (e.g., OpenClaw plugin) | User API key (`account`/`user` resolved from key; optional `peer_prefix` for runtime labeling) |
| Multi-user gateway or bot service (e.g., VikingBot) | Distinct per-user connections (`api_key_type: "user"`) or `trusted` identity forwarding (`api_key_type: "root"` behind a trusted entry point) |
| Upstream IAM / API gateway | `trusted` mode with header assertion |
| Local single-user evaluation | Dev mode on localhost |

Note that multiple chat participants sharing a single user key remain inside one OpenViking user boundary—`actor_peer_id` narrows the `peers` collection view but does not privatize the user's own memories or shared resources per participant.

## Sharing & Isolation Boundaries

<TenantHierarchyDiagram />

| Data Space | Shared Across Accounts | Shared Within Account | Default Isolation |
| --- | --- | --- | --- |
| Shared resources (`viking://resources`) | No | Yes by default; refinable via ACL | Account / ACL |
| User resources (`viking://user/{user_id}/resources`) | No | No (move to `viking://resources` to share) | User |
| Peer resources (`viking://user/{user_id}/peers/{peer_id}/resources`) | No | No | User / Peer |
| Memories (`~/memories`, `peers/.../memories`) | No | No | User / Peer |
| Private skills (`viking://user/{user_id}/skills`) | No | No | User |
| Shared skills (`viking://agent/skills`) | No | Yes, subject to access permissions | Account |
| Sessions (`viking://user/{user_id}/sessions`) | No | No | User / Session |

Both filesystem APIs and semantic retrieval apply the same tenant, owner, actor-peer, and ACL filters so **what you can search always matches what you can read**.

## Resource Access Control (ACL)

ACL provides collaborative-document style sharing for directories and files inside one account. It never crosses account boundaries and applies **only** to `viking://resources/...` (private `viking://user/{user_id}/resources/...` never carries ACLs).

### Account Switch, Root Rule, and Implicit Admin

- **Account switch (`acl.enabled`)**: Disabled by default. While off, ACL checks and retrieval ACL filters are skipped, though newly indexed records still maintain ACL metadata so enabling the switch later requires no historical migration.
- **Immutable root**: `viking://resources` carries a fixed `user:* = manage` grant; descendants inherit it unless interrupted by a `restricted` boundary.
- **Implicit admin**: Account `ADMIN` users always have implicit `manage` on all `viking://resources/...` (not stored as an ACL entry and cannot be revoked), guaranteeing permissions can always be recovered.

### Principals & Permission Levels

| Principal | Meaning |
| --- | --- |
| `user:{user_id}` | Specific user in the current account |
| `group:{group_id}` | Caller-supplied flat group ID unique to the account (membership changes take effect on the next request via `RequestContext.group_ids` without rewriting stored records) |
| `user:*` | Any user in the current account (`group:*` is unsupported) |

Permission levels are cumulative (encoded in index records as `{mask}:{principal}`):

| Level | Bitmask | Allowed Operations |
| --- | --- | --- |
| `read` | `1` | `read`, `stat`, `ls`, `tree`, `find`, `search`, `grep`, `glob` |
| `write` | `3` | `read` + `write`, create, `mkdir`, tag updates |
| `manage` | `7` | `write` + file/directory delete/move and ACL management |

Asynchronous parse and semantic tasks spawned after an authorized write preserve the caller's group identity and use an explicit internal ACL bypass for derived semantic maintenance without elevating the caller to `ADMIN`.

### Inheritance & `acl_mode`

Every shared resource node evaluates effective permissions as:

```text
effective(node) = direct(node) + (acl_mode(node) == "restricted" ? empty : inherited(node))
```

| `acl_mode` | Behavior |
| --- | --- |
| `none` | ACL fields not yet materialized; uses default root inheritance when `acl.enabled` is on |
| `inherit` | Combines direct grants with parent's effective permissions |
| `restricted` | Applies direct grants only; `inherited(node)` continues refreshing silently so exiting `restricted` restores current parent permissions immediately |

Key inheritance boundaries:

- Descendants inherit their parent's **effective** permissions, so they cannot bypass an ancestor's `restricted` boundary.
- Users with `manage` can toggle between `inherit` and `restricted`, but cannot set `none` to bypass parent rules.
- Creating a node inside a directory does not grant extra permissions to the creator; without explicit ACL parameters, new nodes start with empty direct grants and inherit their parent's effective permissions.
- Copies and moves **do not carry source ACLs**: existing destinations keep their ACLs, new destinations inherit the destination parent's ACL, and private destinations clear ACLs.

### Operation & Retrieval Enforcement

- **Subtree vs. entry checks**: Deleting or moving a directory checks `manage` on that directory (covering its entire subtree, including restricted descendants). `copy` checks for unreadable descendants before proceeding and rejects the copy if any exist. `ls`, `tree`, and batch listings verify every returned node because open directories can contain restricted children; `stat.count` counts only records visible to the caller.
- **Native scalar retrieval filtering**: ACL metadata (`acl_mode`, `acl_direct_grants`, `acl_inherited_grants`, with empty lists encoded as `["none"]`) lives directly in the context vector collection—there is no separate ACL collection. Re-embedding or ordinary content updates preserve existing direct ACLs.
- **Deep discovery**: A retrieval `target_uri` defines only a search scope—callers do not need `read` access on intermediate directories to discover a deeply shared file.
- **Eventual consistency**: Because ACLs update alongside vector index records, reads observe one consistent index snapshot per request rather than blocking across replicas; permission updates take effect as index writes complete.

## Related Documents

- [Viking URI](viking-uri.md) — Canonical paths for accounts, users, peers, and shared scopes
- [Authentication Guide](../operate/security/authentication.md) — Configuring `api_key`, `trusted` mode, accounts, and keys
- [Tenants, Users, and Peer Isolation](../features/tenancy-and-peers.md) — Managing accounts, users, roles, and Peer scoping
- [Access Control Guide](../features/access-control.md) — Managing groups, grants, and restricted folders
- [Admin & ACL API](../reference/api/acl.md) — HTTP, SDK, and CLI interfaces
- [Security & Privacy](security-and-privacy.md) — At-rest encryption and privacy masking in multi-tenant deployments
