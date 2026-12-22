---
description: Manage versioned secrets in OpenViking Privacy spaces, mask credentials automatically in Skills and Sessions, inject secrets safely into subprocesses, and scan existing content.
---

# Privacy Masking and Secrets

**Privacy** separates API keys, tokens, and other secrets from Skills, Sessions, and context files: secret values are stored in versioned user-private configs under `viking://~/privacy/{category}/{target_key}/`, while documents retain canonical placeholders that resolve on demand or inject safely into commands.

For matching engine rules and envelope-encryption boundaries, see [Security & Privacy](../concepts/security-and-privacy.md). For full HTTP endpoints, see [Privacy Config API](../reference/api/privacy.md).

> Privacy masking keeps plaintext secrets out of stored Markdown and centralizes rotation, but it **does not replace encryption at rest**. Combine it with storage encryption when disk-level ciphertext is required (see [Encryption and Public Access](../operate/security/encryption-and-proxy.md)).

## Storing and Versioning Secrets

Privacy configs work even when automatic masking is disabled (`mode=off`). Every `upsert` writes a full snapshot of `values` as a new active version:

```bash
# Create or update a versioned credential (--field / --values-json / --values-file)
ov privacy upsert credential github-prod \
  --field api_key=ghp_example_token_123456 \
  --change-reason "rotate prod PAT"

# Inspect targets and canonical references without exposing values
ov privacy tree --category credential --references
ov privacy reference credential github-prod api_key

# List versions and roll back active version (updates OpenViking only; never rotates external keys)
ov privacy versions credential github-prod
ov privacy activate credential github-prod 1
```

Canonical references use the format <code v-pre>{{ov_privacy:&lt;owner&gt;:viking://~/privacy/&lt;category&gt;/&lt;target_key&gt;#/values/&lt;field&gt;}}</code>.

## Resolving Values and Running Commands Safely

- **Resolve a single active field** (unaffected by `mode` or `restore`):
  ```bash
  ov privacy resolve credential github-prod api_key
  ```
- **Inject secrets into a subprocess with masked output**: `ov privacy run` resolves references into child environment variables and masks `stdout`/`stderr` so secrets do not leak into terminal logs or agent context (set `OPENVIKING_PRIVACY_RUN_STRICT=1` to disable CLI argument expansion):
  ```bash
  ov privacy run \
    --env GITHUB_TOKEN='{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}' \
    -- gh api user
  ```

## Enabling Automatic Masking and Restoration

Automatic masking defaults to `mode=off` while placeholder restoration defaults to `restore=true`. Configure `privacy` per user or via `server.user_config_defaults.privacy`:

| `mode` | Auto-discover new secrets | Match registered secrets |
| --- | --- | --- |
| `off` (default) | Off | Off |
| `registered` | Off | Skills, Sessions |
| `auto` (recommended) | Skills, Sessions | Skills, Sessions |
| `auto_strict` | Skills, Sessions | Skills, Sessions, file writes, resource imports, default reads |

- Built-in detectors cover common cloud/model/git token prefixes, JWTs, private keys, and OpenViking's own keys. Unstructured secrets (passwords, unprefixed keys) can be registered under `credential` or matched via `custom_rules`; exclude specific strings with `never_mask`.
- With `restore=true`, reading Skills or Sessions with `raw=true` resolves placeholders against the active version in the response without mutating stored files. Missing values or references owned by another user remain untouched.

## Scanning and Sealing Existing Content

Scan persisted URIs for already-registered secret values and optionally replace unambiguous matches in place with `--fix`:

```bash
# Report matches without modifying files
ov privacy scan --uri viking://~/memories

# Replace unambiguous matches with canonical placeholders
ov privacy scan --uri viking://~/memories --fix
```

## Related Documentation

- [Security & Privacy](../concepts/security-and-privacy.md) — Matching engine, Skill/Session restoration paths, and encryption at rest
- [Privacy Config API](../reference/api/privacy.md) — Versioning, resolution, scanning, and sealing HTTP endpoints
- [Encryption and Public Access](../operate/security/encryption-and-proxy.md) — Storage-layer envelope encryption and KMS setup
- [Live Context](live-context.md) — Automatic extraction of MCP header and query credentials into Privacy space
