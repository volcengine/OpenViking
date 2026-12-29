---
description: Enable resource ACLs, manage user and group permissions under viking://resources/, and publish curated knowledge safely across users and accounts.
---

# Access Control and Knowledge Sharing

Access Control Lists (ACLs) govern who can read, edit, or manage shared resources (`viking://resources/...`) within a single Account. Personal memories, private resources, and Peer directories keep their User isolation boundary and do not accept shared-resource ACLs; to share insights from them, the owner publishes curated content into an authorized shared directory.

For inheritance semantics and directory-move behavior, see [Multi-Tenant & Access Control](../concepts/multi-tenant-and-access.md). For full HTTP/SDK endpoints, see [Admin & ACL API](../reference/api/acl.md).

## Sharing Patterns

| Scenario | Recommended approach |
| --- | --- |
| Share files within an account | Publish under `viking://resources/...` and grant `user:<id>` or `group:<id>` via ACL |
| Share personal memories within an account | Curate relevant memories into a shared document and publish under `viking://resources/...` |
| Deliver knowledge across accounts | Export or hand off approved content; the destination account imports it under its own credentials and ACLs |
| Maintain shared team memory across users | Coordinate curation and publication in your app/agent workflow (private memories are not auto-merged across users) |

## Prerequisites

Complete [Tenants, Users, and Peer Isolation](tenancy-and-peers.md) (with [Authentication Setup](../operate/security/authentication.md) enabled) so you have an account admin (`acme-admin`) and ordinary users (`acme-alice`, `acme-bob`). Account administrators always retain implicit `manage` access to shared resources, so test ACL enforcement with ordinary `USER` identities.

## 1. Enable Account ACL

Account ACL enforcement defaults to **off**. Writing ACL entries does not enable enforcement automatically. An Account `ADMIN` (or `ROOT`) turns it on via the Admin API:

```bash
export OV_URL="http://127.0.0.1:1933"
read -r -s ADMIN_KEY

curl -sS -X PATCH "$OV_URL/api/v1/admin/accounts/acme/configuration" \
  -H "X-API-Key: $ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"settings":{"acl":{"enabled":true}}}'
# Verify result.settings.acl.enabled == true

unset ADMIN_KEY
```

## 2. Create a Restricted Directory

By default, `viking://resources/` grants `manage` to everyone in the account, and children inherit parent permissions. Use `acl_mode: "restricted"` to break inheritance and assign explicit grants:

```bash
ov config switch acme-admin
ov mkdir viking://resources/team-knowledge \
  --acl '{"acl_mode":"restricted","entries":[{"principal":"user:alice","level":"manage"},{"principal":"user:bob","level":"read"}]}'
```

| Level | Permitted operations |
| --- | --- |
| `read` | Read, list, and retrieve (`ls`, `read`, `find`, `search`) |
| `write` | Includes `read`, plus writing, creating, deleting, or moving files |
| `manage` | Includes `write`, plus modifying ACLs and deleting or moving directories |

Alternatively, create the directory with the **Python SDK** as Alice. The parent grants her `manage`, but the restricted directory needs its own entry for Alice to keep managing it. Run only one of the two creation examples.

```python
uri = "viking://resources/team-knowledge"
grants = [
    {"principal": "user:alice", "level": "manage"},
    {"principal": "user:bob", "level": "read"},
]
client.mkdir(uri, acl={"acl_mode": "restricted", "entries": grants})
```

Before publishing files, check the directory as Alice. An account administrator has implicit `manage` even when Alice has no grant.

```bash
ov config switch acme-alice
ov acl get viking://resources/team-knowledge
```

```python
report = client.acl_get(uri)
print(report["acl_mode"], report["effective_entries"])
```

Check for `acl_mode` set to `restricted` and exactly two `effective_entries`, `user:alice` with `manage` and `user:bob` with `read`. Index updates can take a few seconds. If the report differs, leave the directory empty until you confirm the grants.

## 3. Manage Grants, Revocations, and Groups

Any principal with `manage` on the directory (here Alice) can grant or revoke access:

```bash
ov config switch acme-alice

# Upgrade Bob to write access
ov acl grant viking://resources/team-knowledge --principal user:bob --level write

# Downgrade back to read-only
ov acl grant viking://resources/team-knowledge --principal user:bob --level read

# Revoke Bob's direct grant
ov acl revoke viking://resources/team-knowledge --principal user:bob
```

Important enforcement notes:

- Permission index updates can have a short propagation delay (typically seconds); re-check if an immediate test still reflects the prior grant.
- `ov acl revoke` removes only the direct entry on that node. Access inherited from a parent directory or granted via a group remains active, and already-downloaded copies are unaffected.
- **Group grants:** For subteams, create an account-local group through the [Admin & ACL API](../reference/api/admin.md) and grant access to `group:<group_id>`. Membership updates take effect on subsequent requests without reissuing API keys or rewriting resource ACLs.

## 4. Publish and Share Knowledge Within an Account

Published shared resources are maintained independently from personal memories. Restore Bob's `read` grant on `viking://resources/team-knowledge` if you revoked it above, then choose one of two publishing flows.

### Option A: Server-Side Copy from Personal Resources

If the document already exists under Alice's personal resources (`viking://~/resources/...`), copy it directly without downloading (requires `read` on source and `write`/`manage` on target):

```bash
ov config switch acme-alice

# Copy a single file
ov mkdir viking://resources/team-knowledge/cape-review
ov cp viking://~/resources/cape-review/cape-review.md \
  viking://resources/team-knowledge/cape-review/cape-review.md -o json

# Or copy an entire directory into an existing parent
ov cp -r viking://~/resources/cape-review \
  viking://resources/team-knowledge/cape-review -o json
```

Server-side copy preserves existing vector records and refreshes parent summaries asynchronously (`semantic_status: queued` or `failed` with `semantic_error`). The result is an independent snapshot—future edits to Alice's private copy do not sync automatically. File copies overwrite existing targets; directory copies merge and keep target-only files. See [Filesystem API](../reference/api/filesystem.md).

### Option B: Curate Memories and Import a Local Draft

1. **Select and curate (Alice):**
   ```bash
   ov config switch acme-alice
   ov find "Cape project review conventions" --uri viking://~/memories
   ov read "<memory-uri>"
   ```
   Review the memories and draft a self-contained Markdown file (`cape-review.md`) containing only verified facts and links Bob can access (keep private memory URIs out of shared docs).
2. **Import into the authorized directory (Alice):**
   ```bash
   ov add-resource ./cape-review.md \
     --to viking://resources/team-knowledge/cape-review --wait
   ov tree viking://resources/team-knowledge/cape-review
   ```
3. **Verify retrieval and boundaries (Bob):**
   ```bash
   ov config switch acme-bob
   ov find "What review format does the Cape project use?" \
     --uri viking://resources/team-knowledge/cape-review
   ov read "<shared-source-uri>"
   ```
   Confirm Bob reads the shared document while writes to `team-knowledge` (with `read` grant) and reads to `viking://user/alice/...` are denied.
4. **Maintain updates (Alice):**
   Re-run `ov cp` for server-copied sources, or replace imported files in place while preserving directory ACLs:
   ```bash
   ov config switch acme-alice
   ov write "<shared-source-uri>" --from-file ./cape-review.md --mode replace --wait
   ```

## 5. Deliver Knowledge Across Accounts

ACLs are strictly scoped to a single account—`acme` cannot grant `user:bob` access to someone in account `beta`. To share across accounts:

1. Hand off the approved Markdown/source files (or export a package via [OVPack Import & Export](ovpack.md)) to the destination account's maintainer.
2. In `beta`, enable ACLs, create a restricted target directory, and import under `beta`'s credentials:
   ```bash
   ov config switch beta-admin
   ov add-resource ./cape-review.md \
     --to viking://resources/team-knowledge/cape-review --wait
   ```

Each account maintains its own independent copy. If subteams need to co-maintain one live copy over time, place them in the same Account and separate access with Groups and ACLs.

## Related Documentation

- [Authentication Setup](../operate/security/authentication.md)
- [Tenants, Users, and Peer Isolation](tenancy-and-peers.md)
- [Multi-Tenant & Access Control Concepts](../concepts/multi-tenant-and-access.md)
- [Admin & ACL API Reference](../reference/api/acl.md)
- [OVPack Import & Export](ovpack.md)
