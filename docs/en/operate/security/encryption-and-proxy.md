---
description: Enable at-rest encryption with Local, HashiCorp Vault, or Volcengine KMS, configure Argon2id API key hashing, and expose OpenViking over HTTPS with Caddy or nginx.
---

# Encryption and Public Access

Before exposing OpenViking to shared networks or the public internet, protect stored data at rest and terminate TLS in front of port `1933`. For encryption internals and key hierarchy architecture, see [Security & Privacy](../../concepts/security-and-privacy.md).

## Part 1: Encryption at Rest and API Key Hashing

OpenViking encrypts newly written files transparently in RAGFS using per-account AES-GCM keys while continuing to read legacy plaintext files.

In [Multi-Write Storage](../storage/storage-and-cache.md): when global `encryption.enabled` is `true`, the primary backend must be encrypted, each backup backend controls its own `encryption.enabled`, and V2 multi-write metadata stays on raw primary outside `EncryptionWrappedFS`.

### File Encryption vs API Key Hashing

These two controls are independent:

| Layer | Config key | Algorithm | Reversible | Default |
| --- | --- | --- | --- | --- |
| File storage | `encryption.enabled` | AES-GCM | Yes | `false` |
| API key fields | `encryption.api_key_hashing.enabled` | Argon2id | No | `false` |

When `encryption.api_key_hashing.enabled` is `true`, plaintext keys are never persisted (only `key_prefix` appears in `ov admin list-users`; full keys are shown only on user creation or key rotation). When `false`, `ov admin list-users --reveal-api-keys` can display full keys.

### Choose a Key Provider

| Provider | Best for | Notes |
| --- | --- | --- |
| `local` | Dev / single-node | Simple; manage `0600` permissions and key backups yourself |
| `vault` | Production / multi-cloud | HashiCorp Vault Transit + KV (`hvac` Python package required) |
| `volcengine_kms` | Volcengine deployments | Cloud-managed AES-256 KMS key + local encrypted root-key cache |

#### Local Key Provider

Generate a root key file (`chmod 600` and back up outside the repo):

```bash
ov system crypto init-key --output-file ~/.openviking/master.key
```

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

Alternatively, pass the 32-byte key inline as 64 hex characters (`openssl rand -hex 32`) via `encryption.local.root_key` instead of `key_file` (do not set both; treat `ov.conf` as a secret key file).

#### HashiCorp Vault Provider

Install `hvac` in the server environment, enable Transit and KV, and pre-create the Transit key:

```bash
vault secrets enable transit
vault secrets enable -path=secret -version=2 kv
vault write -f transit/keys/openviking-root-key type=aes256-gcm96
```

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

Minimal Vault policy (for KV v1, change `secret/data/...` to `secret/...`):

```hcl
path "auth/token/lookup-self" { capabilities = ["read"] }
path "transit/keys/openviking-root-key" { capabilities = ["read"] }
path "secret/data/openviking-encrypted-root-key" { capabilities = ["read", "create", "update"] }
path "transit/encrypt/openviking-root-key" { capabilities = ["update"] }
path "transit/decrypt/openviking-root-key" { capabilities = ["update"] }
```

#### Volcengine KMS Provider

Create a symmetric `AES_256` key in the [Volcengine KMS Console](https://console.volcengine.com/kms) and grant only `kms:Encrypt` and `kms:Decrypt` on that key ARN:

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

### Verify and Migrate Encrypted Data

API reads always return plaintext. Verify encryption directly on a newly written physical backend file—encrypted files start with magic bytes `OVE1` (`4f 56 45 31`):

```bash
hexdump -C ./data/agfs/your-file | head -1
# Encrypted: 00000000  4f 56 45 31 ... |OVE1...|
```

Restart the server and read the same URI back via the API to verify the deployment reloads the key cleanly.

**Encrypting existing plaintext data or switching key providers:** Enabling encryption or changing providers in place does not re-encrypt old files. Instead, stop writes, export with `ov backup`, deploy a **new, empty** encrypted workspace/backend, initialize the target account, and run `ov restore <file.ovpack> --on-conflict overwrite` (only after verifying the target has no existing business data; see [Backup & Restore](../storage/backup-and-restore.md)).

**Never generate a replacement root key** to recover unreadable ciphertext—retain the original root key, provider config, Vault Transit + KV entry, or KMS key + wrapped `key_file`.

---

## Part 2: Public Access, Reverse Proxy, and TLS

OpenViking serves REST API, MCP, OAuth, `.well-known/*`, Web Studio (`/studio`), and embedded Gateway (`/gateway`) on port `1933`. Public HTTPS is mandatory for OAuth 2.1 MCP clients (Claude.ai, Claude Desktop, ChatGPT, Cursor) and strongly recommended for all remote deployments.

### 1. Enforce Authentication Before Exposing Any Route

TLS and `OPENVIKING_PUBLIC_BASE_URL` do **not** add authentication. Never expose `dev` mode behind a reverse proxy, never configure a proxy to inject `root_api_key`, and never expose `trusted` mode to untrusted callers. Verify access control on your public domain before onboarding users:

```bash
# Expect 401 (never 200)
curl -sS -o /dev/null -w '%{http_code}\n' \
  'https://ov.your-domain.com/api/v1/fs/ls?uri=viking://resources'

# Expect 200 with a tenant-bound User/Admin key
curl -sS -o /dev/null -w '%{http_code}\n' \
  -H "X-API-Key: $OPENVIKING_API_KEY" \
  'https://ov.your-domain.com/api/v1/fs/ls?uri=viking://resources'
```

### 2. Option A: Bundled Caddy with Automatic HTTPS (Docker Compose)

1. Create `.env` beside `docker-compose.yml`:
   ```dotenv
   OPENVIKING_PUBLIC_BASE_URL=https://ov.your-domain.com
   OV_ACME_EMAIL=admin@your-domain.com
   ```
2. Add the HTTPS block to `Caddyfile` (automatically covers `/studio`, `/mcp`, and `/gateway`):
   ```caddyfile
   {$OPENVIKING_PUBLIC_BASE_URL} {
       reverse_proxy openviking:{$OPENVIKING_SERVER_PORT:1933}
       tls {$OV_ACME_EMAIL} {
           key_type p384
       }
   }
   ```
3. In `docker-compose.yml`, uncomment Caddy ports `80:80` and `443:443` plus `caddy_data`/`caddy_config` volumes. Remove public host port bindings for `1933` and legacy `1934` (or bind them to `127.0.0.1`), then run `docker compose up -d`.
4. Verify `https://ov.your-domain.com/health`, `/.well-known/oauth-authorization-server` (if OAuth is enabled), and `/studio`.

### 3. Option B: nginx, Standalone Caddy, or CDN

Disable response buffering so streamed MCP and Gateway responses flush immediately:

```nginx
server {
    listen 443 ssl;
    http2 on;  # nginx < 1.25.1: use `listen 443 ssl http2;` instead
    server_name ov.your-domain.com;

    ssl_certificate     /etc/letsencrypt/live/ov.your-domain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/ov.your-domain.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:1933;
        proxy_http_version 1.1;
        proxy_buffering off;
        proxy_read_timeout 300s;
        proxy_set_header Host              $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host  $host;
    }
}

server {
    listen 80;
    server_name ov.your-domain.com;
    return 301 https://$host$request_uri;
}
```

For Cloudflare or another CDN, use verified HTTPS or a private origin tunnel, restrict direct origin access to the proxy, set `OPENVIKING_PUBLIC_BASE_URL`, and preserve streaming and upload size limits.

### 4. Public URL Resolution and Legacy Port `1934`

Behind a reverse proxy, set `OPENVIKING_PUBLIC_BASE_URL="https://ov.your-domain.com"` (in `.env` for Compose, applied via `docker compose up -d`). Resolution order:

- **OAuth origin / `WWW-Authenticate`:** `OPENVIKING_PUBLIC_BASE_URL` → `oauth.issuer` → `X-Forwarded-Proto` + `X-Forwarded-Host` → `Host`. (The authorization server issuer fixes at startup as env var → `oauth.issuer` → `http://127.0.0.1:1933`; keep `oauth.issuer` aligned if set.)
- **MCP upload URLs:** `OPENVIKING_PUBLIC_BASE_URL` → `server.public_base_url` → forwarded headers → `Host` → listen address.
- **Legacy `:1934`:** Only kept for older Compose bookmarks; port `1933` now serves all APIs including `/gateway`. Remove `1934` mappings on new deployments.

### 5. TLS Cryptography and Post-Quantum Readiness

Because TLS terminates at your proxy/CDN, audit two ecosystem milestones:

- **Avoid ECDSA P-256 CA chains before 2027-03-15:** Chrome and Edge will distrust any certificate chain containing a P-256 CA key. Prefer P-384 (`key_type p384`) or RSA-3072 leaf keys and inspect the full served chain:
  ```bash
  openssl s_client -connect ov.your-domain.com:443 -showcerts </dev/null 2>/dev/null \
    | awk '/BEGIN CERT/{i++} /BEGIN CERT/,/END CERT/{print > ("/tmp/ov-cert" i ".pem")}'
  for c in /tmp/ov-cert*.pem; do
    echo "== $c $(openssl x509 -in "$c" -noout -subject)"
    openssl x509 -in "$c" -noout -text | grep -A1 "Public Key Algorithm"
  done
  ```
- **Enable ML-KEM hybrid key agreement (`X25519MLKEM768`):** Protects long-lived agent memories against harvest-now-decrypt-later attacks. Pin the Compose Caddy image to `caddy:2.10` or newer (enabled by default).

## Related Documentation

- [Security & Privacy Concepts](../../concepts/security-and-privacy.md)
- [Authentication and Tenants](authentication.md) and [OAuth 2.1](oauth.md)
- [Gateway Operations](../../agents/gateway/operations.md)
- [Backup & Restore](../storage/backup-and-restore.md)
