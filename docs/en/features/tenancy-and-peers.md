---
description: Isolate resources, sessions, and memories across teams, users, and counterparts using OpenViking's Account, User, Role, and Peer scoping model.
---

# Tenants, Users, and Peer Isolation

OpenViking enforces three isolation layers — **Account → User → Peer** — so multiple teams can share one deployment while individual users can separate resources and memories across distinct counterparts or sub-agents.

For server authentication setup (API Key, OIDC, LDAP, Trusted), see [Authentication Setup](../operate/security/authentication.md). For shared directory permissions, see [Access Control and Knowledge Sharing](access-control.md). For underlying semantics, see [Multi-Tenant & Access Control](../concepts/multi-tenant-and-access.md).

## Three-Layer Isolation and Roles

<TenantHierarchyDiagram />

| Concept | Scope | Isolation & Typical Paths |
| --- | --- | --- |
| **Account** | Team or business tenant | Hard logical isolation; identical URIs such as `viking://resources/...` stay separate per account |
| **User** | Data owner inside an account | Personal workspace at `viking://user/<user>/` (aliased as `viking://~/`) containing `memories/`, `resources/`, `skills/`, `peers/`, `sessions/` |
| **Peer** | Stable counterpart under a user | Subtree at `viking://user/<user>/peers/<peer_id>/` (aliased as `viking://~/peers/<peer_id>/`); does not create a separate User or credential |

| Role | Scope | Capabilities |
| --- | --- | --- |
| `ROOT` | Platform | Account administration and system operations; cannot access tenant data APIs in `api_key` mode |
| `ADMIN` | Own account | Personal space, user/group administration within the account, implicit management of shared `viking://resources/` |
| `USER` | Own account | Personal space and ACL-authorized shared resources |
| `GLOBAL` | Own account | Account-scoped data-plane identity managed exclusively by `ROOT` (cannot convert to or from other roles) |

## Managing Accounts, Users, and Groups

Once server authentication is enabled (see [Authentication Setup](../operate/security/authentication.md)), a platform `ROOT` creates each team Account with its first `ADMIN`, who then registers users and groups:

```bash
# Platform admin (ROOT) creates account "acme" with admin "team-admin"
ov --sudo admin create-account acme --admin team-admin

# Team admin registers regular users and creates an ACL group
ov admin register-user acme alice --role user
ov admin register-user acme bob --role user
ov admin create-group acme eng
ov admin add-group-member acme eng alice
```

Switch CLI profiles to verify identity and tenant isolation:

```bash
ov config switch acme-alice
ov health -o json       # Confirm account_id=acme, user_id=alice, role=user
ov ls viking://~/       # Expands to viking://user/alice/
```

Isolation guarantees:
- `alice` cannot read `viking://user/bob/...`, nor see `viking://resources/...` belonging to another account (such as `beta`).
- ACL group memberships are resolved server-side into `RequestContext.group_ids` on every request — adding or removing members does not require reissuing API keys.

## Peer Scoping Under a User

A **Peer** separates resources and memories for a stable counterpart inside a user's workspace (for example a specific teammate in group chat, an external customer, or a review sub-agent). Keep `peer_id` as a single path segment without `/`.

### 1. Request-Level View Restriction (`actor_peer_id`)

Pass `--actor-peer-id` (or the equivalent HTTP/SDK option) to restrict a request's Peer view to one counterpart:

```bash
ov --actor-peer-id review-agent ls viking://~/peers
ov --actor-peer-id review-agent find "review format" \
  --uri viking://~/peers/review-agent/resources
```

Other Peers under `viking://~/peers/` are denied for that request, while user-level memories and authorized shared resources remain accessible per normal permissions.

### 2. Message-Level Peer Memory (`peer_id`)

Enable `peer` extraction in `memory_policy` and tag messages with `--peer-id` to route extracted facts and preferences into `viking://~/peers/<peer_id>/memories/`:

```bash
curl -sS -X POST "$OV_URL/api/v1/sessions" \
  -H "X-API-Key: $ALICE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"session_id":"peer-review-a","auto_commit_policy":null,"memory_policy":{"self":{"enabled":false},"peer":{"enabled":true},"memory_types":["preferences"]}}'

ov session add-message peer-review-a --role user --peer-id review-agent \
  --content "Prefer review recommendations in Issue, Impact, and Recommendation columns."
ov session commit peer-review-a
```

> **Security boundary**: Peers provide logical scoping under a single user. For external participants, a trusted gateway or backend must enforce `actor_peer_id` — any client holding the user's raw key can omit or alter it. Create separate Users when hard isolation is required.

## Related Documentation

- [Memory and Sessions](memory-and-sessions.md) — User and Peer memory extraction, recall, and audit logs
- [Access Control and Knowledge Sharing](access-control.md) — Shared directory ACLs and group grants
- [Authentication Setup](../operate/security/authentication.md) — Enabling API Key, OIDC, LDAP, and Trusted modes
- [Multi-Tenant & Access Control](../concepts/multi-tenant-and-access.md) — Identity resolution, path rewriting, and ACL inheritance
- [Admin API](../reference/api/admin.md) — Account, user, group, and key-rotation endpoints
