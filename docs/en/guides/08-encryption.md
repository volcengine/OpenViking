# Encryption Guide

This guide explains how to enable and operate at-rest data encryption and API key hashing in OpenViking. See [Data Encryption](../concepts/10-encryption.md) for the key hierarchy and cryptographic design.

## Overview

OpenViking transparently encrypts newly written storage files with per-account keys inside RAGFS—existing APIs, SDKs, and CLI workflows require no changes:

- **Per-account isolation**: Different accounts derive independent encryption keys.
- **Three key providers**: Local (`local`), HashiCorp Vault (`vault`), and Volcengine KMS (`volcengine_kms`).
- **Backward compatible**: Enabling encryption does not rewrite existing plaintext files; they remain readable while new writes are encrypted.

**Multi-write storage rules** (see [Multi-Write Storage Guide](./13-multi-write-storage.md)):
- When global `encryption.enabled=true`, the primary backend must be encrypted.
- Each backup backend independently controls its own `encryption.enabled`.
- V2 multi-write metadata is stored on the raw primary and bypasses `EncryptionWrappedFS`; no public encryption API is exposed for internal files.

## Quick Start (Local Mode)

1. Generate a local root key:

```bash
ov system crypto init-key --output-file ~/.openviking/master.key
chmod 600 ~/.openviking/master.key
```

2. Merge the `encryption` block into `~/.openviking/ov.conf` (keeping your existing model and server settings):

```json
{
  "encryption": {
    "enabled": true,
    "provider": "local",
    "local": {
      "key_file": "~/.openviking/master.key"
    }
  },
  "storage": {
    "workspace": "./data"
  }
}
```

3. Restart `openviking-server`, write or import a test file via the [Python SDK](../api/01-overview.md#using-python-sdk-client-without-configuration-file) (or `ov`), and inspect the stored file header:

```python
from pathlib import Path
from openviking_sdk import SyncHTTPClient

# Set OPENVIKING_API_KEY to a tenant-bound user/admin key when authentication is enabled.
client = SyncHTTPClient(url="http://localhost:1933")
try:
    client.initialize()
    sample = Path("./encrypted-sample.txt")
    sample.write_text("Hello, encrypted world!", encoding="utf-8")
    imported = client.add_resource(path=str(sample), wait=True, timeout=120)
    results = client.find(query="encrypted", target_uri=imported["root_uri"])
    print(f"Found {len(results.get('resources', []))} resources")
finally:
    client.close()
```

Successful API retrieval alone does not prove encryption at rest—confirm the physical backend file begins with magic `OVE1` as shown in [Verifying Encryption](#verifying-encryption).

## API Key Hashing

File encryption and API key hashing are independent controls:

| Layer | Config Key | Algorithm | Reversible | Purpose |
| --- | --- | --- | --- | --- |
| **File layer** | `encryption.enabled` | AES-GCM | Yes | Protects entire stored files at rest |
| **API key field layer** | `encryption.api_key_hashing.enabled` | Argon2id | No | Protects stored API keys irreversibly |

By default, `encryption.api_key_hashing.enabled` is `false`: API keys are stored in plaintext inside JSON files (protected by AES-GCM when `encryption.enabled=true`), `ov admin list-users --reveal-api-keys` can display full keys, and the server logs an informational reminder at startup if file encryption is enabled without hashing.

Enable Argon2id one-way hashing to stop storing recoverable plaintext keys:

```json
{
  "encryption": {
    "enabled": true,
    "provider": "local",
    "local": {
      "key_file": "~/.openviking/master.key"
    },
    "api_key_hashing": {
      "enabled": true
    }
  }
}
```

When enabled, plaintext keys cannot be recovered from stored hashes, `ov admin list-users` returns only `key_prefix` (even for the caller's own row), and plaintext keys are shown only when creating a user or regenerating a key.

## Key Providers

| Provider | Best For | Trade-offs |
| --- | --- | --- |
| `local` | Development, single-node | Simple, no external service; requires managing file permissions and separate key backups |
| `vault` | Production, multi-cloud | Enterprise KMS and version control; requires operating HashiCorp Vault |
| `volcengine_kms` | Volcengine cloud | Cloud-native KMS; tied to Volcengine |

### Local (`local`)

Initialize a key file with `ov system crypto init-key --output-file ~/.openviking/master.key` (short flag `-f`). Set permissions to `600`, back up the key separately, and never commit it to version control.

For controlled deployments, you can supply the same 32-byte root key inline in `ov.conf` as 64 hexadecimal characters (generated via `openssl rand -hex 32` or copied from `master.key`):

```json
{
  "encryption": {
    "enabled": true,
    "provider": "local",
    "local": {
      "root_key": "<64-character hexadecimal root key>"
    }
  }
}
```

- Do not set `root_key` and `key_file` together. If both are omitted, OpenViking defaults to `~/.openviking/master.key`.
- Inline keys are never auto-generated. Losing or changing the key renders existing ciphertext unreadable.
- Treat `ov.conf` as secret key material (service-user permissions only, secure backup, no VCS); prefer Vault or KMS in production.

### HashiCorp Vault (`vault`)

**Prerequisites:** Running Vault server, Python `hvac` installed in the server environment, Transit and KV engines enabled, and a Vault token with the policy below.

1. Enable Transit, enable **one** KV version (v2 recommended), and pre-create the Transit key with an admin token:

```bash
vault secrets enable transit
vault secrets enable -path=secret -version=2 kv   # or -version=1 for KV v1
vault write -f transit/keys/openviking-root-key type=aes256-gcm96
```

2. Configure `ov.conf`:

```json
{
  "encryption": {
    "enabled": true,
    "provider": "vault",
    "vault": {
      "address": "https://vault.example.com:8200",
      "token": "hvs.xxxxxxxxxxxxxxxxxxxxx",
      "mount_point": "transit",
      "kv_mount_point": "secret",
      "kv_version": 2,
      "root_key_name": "openviking-root-key",
      "encrypted_root_key_key": "openviking-encrypted-root-key"
    }
  }
}
```

| Parameter | Default | Description |
| --- | --- | --- |
| `address` / `token` | Required | Vault server URL and auth token |
| `mount_point` / `kv_mount_point` | `"transit"` / `"secret"` | Transit and KV engine mount paths |
| `kv_version` | `1` | KV engine version (`1` or `2`) |
| `root_key_name` | `"openviking-root-key"` | Key name in Transit engine |
| `encrypted_root_key_key` | `"openviking-encrypted-root-key"` | KV path storing the wrapped root key |

3. Recommended minimal Vault HCL policy (for KV v1, change `secret/data/...` to `secret/...`; `sys/mounts` probe denial logs a warning without blocking startup when Transit is already enabled):

```hcl
path "auth/token/lookup-self" {
  capabilities = ["read"]
}

path "transit/keys/openviking-root-key" {
  capabilities = ["read"]
}

path "secret/data/openviking-encrypted-root-key" {
  capabilities = ["read", "create", "update"]
}

path "transit/encrypt/openviking-root-key" {
  capabilities = ["update"]
}

path "transit/decrypt/openviking-root-key" {
  capabilities = ["update"]
}
```

### Volcengine KMS (`volcengine_kms`)

**Prerequisites:** Volcengine KMS enabled, a symmetric `AES_256` key created in the [Volcengine KMS Console](https://console.volcengine.com/kms), and an Access Key / Secret Key pair.

```json
{
  "encryption": {
    "enabled": true,
    "provider": "volcengine_kms",
    "volcengine_kms": {
      "key_id": "d926aa0d-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
      "region": "cn-beijing",
      "access_key": "AKLTxxxxxxxxxxxxxxxxxx",
      "secret_key": "Tmpxxxxxxxxxxxxxxxxxxxxxx",
      "endpoint": null,
      "key_file": "~/.openviking/openviking-volcengine-root-key.enc"
    }
  }
}
```

| Parameter | Default | Description |
| --- | --- | --- |
| `key_id` / `region` | Required | KMS key ID and region |
| `access_key` / `secret_key` | Required | Volcengine credentials |
| `endpoint` | `null` | Optional custom KMS endpoint |
| `key_file` | `"~/.openviking/openviking-volcengine-root-key.enc"` | Local cache file for the wrapped root key |

Recommended minimal IAM policy:

```json
{
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["kms:Encrypt", "kms:Decrypt"],
      "Resource": ["trn:kms:*:*:key/d926aa0d-xxxx-xxxx-xxxx-xxxxxxxxxxxx"]
    }
  ]
}
```

## Verifying Encryption

1. **Inspect physical backend bytes** (API responses are already decrypted). Encrypted files begin with magic `OVE1` (`4f 56 45 31`):

```bash
hexdump -C ./data/agfs/your-file | head -1
# Encrypted:   00000000  4f 56 45 31 01 01 00 00  00 20 8a 7b 2c 9d 1e  |OVE1..... .{,..|
# Plaintext:   00000000  7b 22 63 6f 6e 74 65 6e  74 73 22 3a 5b 7b 22 70  |{"contents":[{"p|
```

2. **Restart and read back**: Read the same imported file via the API before and after restarting `openviking-server`, confirm identical plaintext, and verify the physical header above. Do not treat an arbitrary exception in an internal provider call as an encryption proof (argument, dependency, or network errors can fail before decryption).

## Migration and Switching Key Providers

Enabling encryption or switching `encryption.provider` in place **does not re-encrypt existing files**. To encrypt existing public scopes or move between providers, migrate logically via [OVPack](09-ovpack.md#full-backup-and-restore) into a **new, empty** encrypted environment:

1. Pause application writes and export a backup while the original environment (and old key/provider) is still running:

```bash
ov backup ./backups/before-encryption.ovpack
```

2. Stop OpenViking. Configure encryption (or the new key provider) pointing at a **new, empty** workspace/backend. Retain original data and encryption key backups until verification completes.
3. Start the new encrypted environment. In `api_key` mode, create the target account and an admin operator, then point the CLI at the target with that admin key. Confirm the target contains **only** the newly initialized account's empty scope directories before running `--on-conflict overwrite` (account creation creates scope directories, which `fail` rejects; if business data already exists, stop and follow the OVPack conflict-review workflow):

```bash
ov restore ./backups/before-encryption.ovpack --on-conflict overwrite
```

4. Verify resources, users, sessions, access permissions, and rebuilt indexes before switching traffic. OVPack excludes runtime/internal state (queues, uploads, locks, watches, relations); recreate or validate those separately.

## Troubleshooting

| Issue | Resolution |
| --- | --- |
| `Key file not found: ~/.openviking/master.key` | Verify the file exists, use an absolute path, and ensure `~` is expanded |
| `Failed to connect to Vault` | Verify Vault status, `address`, network/firewall connectivity, and token validity/expiration |
| `Invalid credentials` (Volcengine KMS) | Verify `access_key`, `secret_key`, IAM `kms:Encrypt`/`kms:Decrypt` policy, and `region` |
| Existing ciphertext unreadable | Confirm the original root key, provider config, account identity, and intact ciphertext. Vault requires both the Transit key and the KV wrapped-key entry; KMS requires both the KMS key and local wrapped-key file. **Never generate a new root key to repair access to old ciphertext.** |
| Partial read returns ciphertext | Partial reads authenticate the full encrypted file before slicing plaintext. Record the server version, compare full vs. partial reads on a copy, check encryption config and fixes before upgrading, and retain original data and keys for rollback |

## Related Documentation

- [Data Encryption](../concepts/10-encryption.md) — key hierarchy and cryptographic architecture
- [Server Configuration](../configuration/01-server.md) — complete `ov.conf` reference
- [Multi-Tenant](../concepts/11-multi-tenant.md) — account, user, and agent isolation model
- [Multi-Write Storage Guide](./13-multi-write-storage.md) — primary/backup storage encryption rules
- [OVPack Import and Export](09-ovpack.md#full-backup-and-restore) — logical backup and restore for migration
- Vault external references: [KV v2](https://developer.hashicorp.com/vault/docs/secrets/kv/kv-v2), [Transit API](https://developer.hashicorp.com/vault/api-docs/secret/transit)
