---
description: Understand OpenViking's at-rest envelope encryption, three-layer key hierarchy, and automatic privacy masking and restoration.
---

# Security & Privacy

<script setup>
import EncryptionFlowDiagram from '../../.vitepress/theme/components/EncryptionFlowDiagram.vue'
import KeyHierarchyDiagram from '../../.vitepress/theme/components/KeyHierarchyDiagram.vue'
</script>

OpenViking provides two complementary data-protection mechanisms: **at-rest envelope encryption** to protect stored files per tenant, and **privacy configs** to separate secrets from Skill and Session content via placeholders and controlled read-time restoration.

## At-Rest Data Encryption

When encryption is enabled, RAGFS encrypts file content before persisting it to storage and decrypts it transparently on authorized reads. Client APIs remain unchanged: authorized reads return plaintext, missing keys or failed ciphertext authentication raise errors, and existing plaintext files without the encryption header remain readable without automatic migration.

### Three-Layer Key Hierarchy

OpenViking uses envelope encryption across three key layers:

<KeyHierarchyDiagram />

| Layer | Scope | Purpose |
| --- | --- | --- |
| **Root Key** | 1 per instance | Master key used to derive all account keys |
| **Account Key** | 1 per account | Independently derived from Root Key + `account_id` via HKDF-SHA256 for tenant isolation |
| **File Key** | 1 per file write | One-time random AES-256-GCM key encrypting file bytes and wrapped by the Account Key |

Supported key providers manage how the Root Key is stored and unwrapped at startup (file operations never call KMS to derive account keys):

| Provider | Best For | Root Key Storage |
| --- | --- | --- |
| `volcengine_kms` | Volcengine production deployments | KMS-encrypted value stored in a local `key_file` |
| `local` | Development, single-node deployments | Local key file (e.g., `~/.openviking/master.key`) |
| `vault` | Other multi-cloud / self-managed KMS | Transit-encrypted value stored in HashiCorp Vault KV |

For setup commands and provider configuration, see [Encryption & Proxy](../operate/security/encryption-and-proxy.md) and [Server Configuration](../reference/config/server.md).

### Write & Read Flows

At startup, the configured provider loads or unwraps the Root Key and passes it to RAGFS `EncryptionWrappedFS`:

<EncryptionFlowDiagram mode="write" />

1. Derive the Account Key from the Root Key and `account_id` using HKDF-SHA256 (cached in memory at runtime).
2. Generate a random File Key and nonces.
3. Encrypt file bytes with AES-256-GCM using the File Key, then wrap the File Key with the Account Key.
4. Persist the `OVE1` envelope (4-byte magic `OVE1`, 1-byte version `0x01`, 1-byte provider ID, wrapped File Key, nonces, and ciphertext).

<EncryptionFlowDiagram mode="read" />

On read, files beginning with `OVE1` have their File Key unwrapped by the Account Key and ciphertext authenticated and decrypted; files without `OVE1` are returned as legacy plaintext. Account A's key cannot decrypt Account B's files.

### Encryption Boundaries

- **File backends only**: Encryption protects RAGFS backends where it is enabled. It does **not** automatically encrypt separate vector databases (whose records may include abstracts and memory text), server logs, or exported OVPack archives.
- **Per-backend check**: Multi-write backup backends can disable encryption individually; verify every storage backend's configuration.
- **No auto-migration**: Enabling encryption protects new writes only; protecting pre-existing plaintext files requires rewriting or migrating them.
- **Defense in depth**: Per-account keys complement authentication and ACLs—they do not replace access control.

## Privacy Configs & Automatic Masking

Privacy configs separate sensitive values (such as API keys and tokens) from stored Skill and Session content. Matched values are saved in versioned per-user privacy configs while stored content keeps placeholders that can be restored on demand. Privacy configs do **not** encrypt storage—combine them with at-rest encryption when disk-level protection is required.

### Storage Layout & Versioning

Privacy configs live inside each user's namespace, keyed by `category` (`skill`, `session`, or `credential`) and `target_key` (skill name, session ID, or credential name such as `github` or `database`):

```text
viking://user/{user_id}/privacy/{category}/{target_key}/
├── .meta.json          # active_version, latest_version, labels
├── current.json        # Active full snapshot of values
└── history/
    ├── version_1.json
    └── version_2.json
```

- **`upsert` semantics**: Each `upsert` submits a **full snapshot** (`values`), not a partial patch—omitted keys do not carry forward. Identical `values` creates no new version; changed `values` creates and activates a new version.
- **`activate` semantics**: Switches `current.json` and `active_version` to a historical version. Activating a version changes what OpenViking restores; it does not rotate or revoke credentials at external providers.

### Modes & Secret Detection

Automatic masking defaults to `mode=off`, while placeholder restoration defaults to `restore=true`. Configure `privacy` per user via user settings or set deployment defaults via `server.user_config_defaults.privacy` (user settings take precedence):

| `mode` | Automatic Discovery of New Secrets | Matching Registered Values |
| --- | --- | --- |
| `off` *(default)* | Disabled | Disabled |
| `registered` | Disabled | Skills and Sessions |
| `auto` *(recommended)* | Skills and Sessions | Skills and Sessions |
| `auto_strict` | Skills and Sessions | Skills, Sessions, ordinary file writes, resource imports, and default reads |

Additional controls:

- **`restore`**: Independent of `mode`; when `true`, explicit `raw=true` reads of Skills and Sessions restore placeholders. (`ov privacy resolve` is unaffected by `mode` or `restore`.)
- **Built-in & custom detectors**: Built-in detectors recognize structured credentials—OpenViking user keys, `ovrk_` root keys, `ovgw_`/`ovgm_` gateway keys, OAuth tokens, Volcengine/Ark keys, JWTs, private keys, and provider-prefixed tokens based on the [Betterleaks](https://github.com/betterleaks/betterleaks) rule set. Unformatted secrets (passwords, legacy unprefixed root keys, generic secrets) are not auto-discovered; register them under `credential` or add patterns via `custom_rules`. Exclude specific values with `never_mask`.
- **Matcher behavior (`PrivacySanitizer`)**: Never guesses sensitivity from field names. Active string values of at least 6 Unicode characters participate in substring scanning (shorter values can still be stored and explicitly resolved). Registered `credential` values take priority over recognized-format Skill/Session values. Matching respects word boundaries (including ASCII next to CJK scripts) and runs in RAGFS's Rust Aho-Corasick matcher (releasing the GIL), cached per user with immediate local invalidation and a 3,600-second TTL for cross-worker updates.

### Skill & Session Write / Read Lifecycle

| Context | Write-Time Masking | Read-Time Restoration (`raw=true` & `restore=true`) |
| --- | --- | --- |
| **Skill** (`add_skill`) | Scans `SKILL.md` body (rule detector by default; set `OPENVIKING_SKILL_PRIVACY_EXTRACTION_METHOD=vlm` for VLM extraction), preserving `name`/`description` metadata; does not scan arbitrary attachments. Replaces spans with <code>&#123;&#123;ov_privacy:skill:&#123;skill_name&#125;:&#123;field_name&#125;&#125;&#125;</code>. Updating a skill merges newly detected fields while keeping existing ones. | Matches `/skills/{name}/SKILL.md`. Replaces resolved placeholders; keeps unresolved ones and appends `[Privacy Config Notice]` (`Missing config` / `Configured but not referenced in content`) when the skill has a `current` config. |
| **Session** (`add_message`) | Scans `TextPart`, `ContextPart` abstracts, and nested strings in `ToolPart` input/output before tool externalization and persistence. Prefers personal `credential` placeholder (e.g., <code>&#123;&#123;ov_privacy:alice:viking://~/privacy/credential/github#/values/pat&#125;&#125;</code>), otherwise <code>&#123;&#123;ov_privacy:session:&#123;session_id&#125;:&#123;field_name&#125;&#125;&#125;</code>. | Matches `messages.jsonl`, `history/archive_*/messages.jsonl`, and `tool-results/{id}/output.txt`. Restores active values (preserving original JSON type for whole-value tool input placeholders); leaves missing, cross-user, or cross-session placeholders untouched. |

Restoration affects only the read response without modifying stored files. Because references resolve dynamically against `current.json`, rotating a credential or activating another version immediately updates subsequent reads of historical records.

## Related Documents

- [Encryption & Proxy Guide](../operate/security/encryption-and-proxy.md) — Setting up Volcengine KMS, Local, and Vault providers
- [Multi-Tenant & Access Control](multi-tenant-and-access.md) — Account, user, and ACL isolation
- [Admin & ACL API](../reference/api/privacy.md) — Privacy config and user settings APIs
- [Architecture & Storage](architecture.md) — Dual-layer RAGFS and vector storage boundaries
