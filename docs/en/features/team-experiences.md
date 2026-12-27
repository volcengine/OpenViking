---
description: Compile individual members' experiences into shared team knowledge using the GLOBAL role, per-user GLOBAL_POLICY.md boundaries, incremental ov compile jobs, and system-level context_quotas.json recall.
---

# Team Experience Compilation

By default, OpenViking isolates each member's experience memories inside their private namespace (`viking://user/<user_id>/memories/experiences/`). Combining the **`GLOBAL` role**, per-user **`GLOBAL_POLICY.md`** consent rules, incremental **`ov compile`**, and **`context_quotas.json`** lets teams distill reusable team knowledge without exposing private secrets or raw conversations, and surface it automatically in every member's agent recall:

```text
Member workspaces (governed by per-user GLOBAL_POLICY.md)
  ├─ viking://user/alice/memories/experiences/   (allowed)
  ├─ viking://user/bob/memories/experiences/     (allowed)
  └─ privacy/ · sessions/                        (hard-blocked, never readable)
         │
         ▼  GLOBAL identity runs ov compile (incremental / scheduled)
Account-shared output: viking://resources/team-experiences/
         │
         ▼  ADMIN configures viking://system/strategy/search/context_quotas.json
Team-wide search --mode context automatically recalls the team_experiences bucket
```

## 1. Per-User Consent Boundary: `GLOBAL_POLICY.md`

Cross-user reads by `GLOBAL` are strictly governed by `viking://~/GLOBAL_POLICY.md` inside each user's workspace (pre-populated when `user_config_defaults.preset_global_policy` is enabled). YAML frontmatter defines the machine-enforced rules while the body states usage boundaries:

```markdown
---
type: global-access-policy
schema_version: 1
default: deny
rules:
  - effect: allow
    path: memories/experiences
    recursive: true
  - effect: allow
    path: peers
    recursive: true
---

# Note to Global Agent

- Allowed: distill reusable team experiences as reference for team Q&A.
- Prohibited: performance evaluation, HR decisions, sharing outside the team, or model training.
```

Enforced guardrails (evaluated by the server and Rust policy engine):
- **Fail-closed**: missing, malformed, or unsupported-schema `GLOBAL_POLICY.md` files deny `GLOBAL` access to that user's data.
- **Hard-protected roots**: `privacy/` and `sessions/` are never readable by `GLOBAL`, even if mentioned in a policy file.
- **User control**: any member can edit their own `viking://~/GLOBAL_POLICY.md` at any time to narrow or revoke access (e.g., keeping `default: deny` with no allow rules).

## 2. Provision the `GLOBAL` Identity and Output Directory

`GLOBAL` is an account-scoped data-plane identity created, rotated, and removed exclusively by platform `ROOT` (it cannot convert to or from other roles):

```bash
# Platform ROOT provisions a GLOBAL identity for account "acme"
ov --sudo admin register-user acme team-compiler --role global
```

- Account `ADMIN` and `ROOT` may store account-wide compile references under `viking://system/compile/global/...` (account-isolated; read-only to `USER` and `GLOBAL`).
- Prepare the shared output directory (for example `viking://resources/team-experiences`) and configure visibility with [Access Control and Knowledge Sharing](access-control.md) if needed.

## 3. Run Incremental Team Experience Compilation

Switch to the `GLOBAL` CLI profile, install or select your compilation Skill (`knowledge-distillation`, `llm-wiki`, or a custom team-experience Skill), and create a named incremental compile configuration:

```bash
# Switch to the GLOBAL profile
ov config switch acme-global

# Create an incremental compile configuration targeting the shared directory
ov compile create --compile-name team-experiences \
  --from viking://user/alice/memories/experiences,viking://user/bob/memories/experiences \
  --to viking://resources/team-experiences \
  --skill viking://agent/skills/knowledge-distillation \
  --instruction "Distill reusable troubleshooting lessons, architectural conventions, and best practices across members; omit personal data and unconfirmed discussions; keep source URIs"

# Run the initial full compile (subsequent runs advance the incremental baseline)
ov compile --compile-name team-experiences

# Optionally enable recurring runs (requires compile_api.scheduler_enabled=true and Redis CacheRuntime)
ov compile update team-experiences \
  --auto-update true \
  --update-schedule '{"frequency":"daily","hour":2,"minute":0}'
```

- `GLOBAL` callers may pass `args.owner_user_id` to set configuration ownership (ordinary users receive `403`). Account admins can inspect all configurations via `ov compile list --scope account`.

## 4. Wire Into Team-Wide Recall via `context_quotas.json`

Once outputs land in `viking://resources/team-experiences/`, an account `ADMIN` (or `ROOT`) writes `viking://system/strategy/search/context_quotas.json` to include a dedicated `team_experiences` bucket in every member's `search --mode context` recall:

```bash
ov write viking://system/strategy/search/context_quotas.json --content '{
  "default": {
    "events": { "uri": ["viking://~/memories/events"], "limit": 3 },
    "entities": { "uri": ["viking://~/memories/entities"], "limit": 2 },
    "preferences": { "uri": ["viking://~/memories/preferences"], "limit": 1 },
    "experiences": { "uri": ["viking://~/memories/experiences"], "limit": 1 },
    "team_experiences": {
      "uri": ["viking://resources/team-experiences/"],
      "limit": 3,
      "min_score": 0.2
    },
    "resources": { "uri": ["viking://resources/"], "limit": 2 },
    "skills": { "uri": ["viking://~/skills/", "viking://agent/skills/"], "limit": 2 }
  }
}'
```

- Writing the file immediately invalidates the account's quota cache (30-second default TTL) so subsequent `search --mode context` calls pick up the new bucket. For full schema limits and precedence rules, see [Context Assembly and Recall Tuning](context-assembly.md#system-context-quotas).

## Related Documentation

- [Context Compilation](context-compilation.md) — Named configs, incremental baselines, sandboxes, and schedules
- [Compile Workflows](compile-workflows.md) — LLM Wiki, Knowledge Graph, Daily Report, and Knowledge Distillation
- [Context Assembly and Recall Tuning](context-assembly.md) — `context_quotas.json` rules and token budgets
- [Tenants, Users, and Peer Isolation](tenancy-and-peers.md) — `ROOT` / `ADMIN` / `USER` / `GLOBAL` role boundaries
- [Memory and Sessions](memory-and-sessions.md) — Member `experiences` extraction and Agent Evolution
