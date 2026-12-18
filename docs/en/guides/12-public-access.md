# Public Access & Reverse Proxy

OpenViking serves REST API, MCP, OAuth, `.well-known/*`, and Web Studio
(`/studio`) on port 1933 by default. This guide shows how to put it behind a
public HTTPS domain.

> **Why HTTPS**: OAuth 2.1 / the MCP SDK **require HTTPS** for any
> non-localhost issuer — Claude.ai, Claude Desktop, ChatGPT, Cursor and other
> OAuth MCP clients refuse to connect over plain HTTP and report "Issuer URL
> must be HTTPS". API-key-only clients (including Claude Code with
> `--header`) work over HTTP, but TLS is still strongly recommended for
> production.

Prerequisites: a public domain, ports 80 + 443 reachable, DNS pointing at
your host.

## Authenticate before exposing the proxy

Configure authentication before publishing any route, including when the upstream listens on `127.0.0.1`. A reverse proxy makes that localhost service reachable from the internet. The default `dev` mode accepts requests as ROOT; TLS and `OPENVIKING_PUBLIC_BASE_URL` do not add authentication.

For API key authentication, merge this section into `ov.conf`, replace the placeholder with a secret, and restart the server:

```json
{
  "server": {
    "auth_mode": "api_key",
    "root_api_key": "<your-secret-root-key>"
  }
}
```

Use the root key only for administration, such as creating the account and its first admin through the [Admin API](04-authentication.md#managing-accounts-and-users). Use the resulting user/admin key for tenant data APIs. Do not put the root key in a public browser client or configure the proxy to attach it to all requests. Keep the backend port private so clients use the intended HTTPS entrypoint.

Before allowing users to connect, check the public URL:

```bash
# Expected: 401 in the API key setup above, never a successful directory listing.
curl -sS -o /dev/null -w '%{http_code}\n' \
  'https://ov.your-domain.com/api/v1/fs/ls?uri=viking://resources'

# Set OPENVIKING_API_KEY to a tenant-bound user/admin key first. Expected: 200.
curl -sS -o /dev/null -w '%{http_code}\n' \
  -H "X-API-Key: $OPENVIKING_API_KEY" \
  'https://ov.your-domain.com/api/v1/fs/ls?uri=viking://resources'

# Health is intentionally unauthenticated; 200 here does not verify access control.
curl -sS https://ov.your-domain.com/health
```

If you use OIDC or a trusted identity gateway instead, follow that mode's [authentication requirements](04-authentication.md) and verify rejection of unauthenticated data requests. Do not expose a `trusted` backend directly to callers who can supply their own identity headers.

<a id="adding-https-for-public-access"></a>

## Option A: bundled Caddy with auto Let's Encrypt (recommended)

`docker compose up` already brings up a Caddy reverse-proxy container. Add a
domain block to it and you get HTTPS on 443 with auto-renewal.

### 1. Create `.env`

```dotenv
OPENVIKING_PUBLIC_BASE_URL=https://ov.your-domain.com
OV_ACME_EMAIL=admin@your-domain.com   # optional; recommended for Let's Encrypt
```

`OPENVIKING_PUBLIC_BASE_URL` is read by both the OpenViking container (used
as the issuer in OAuth metadata and `WWW-Authenticate` headers) and Caddy
(as the HTTPS site address).

### 2. Add a domain block to `Caddyfile`

```caddyfile
{$OPENVIKING_PUBLIC_BASE_URL} {
    reverse_proxy openviking:{$OPENVIKING_SERVER_PORT:1933}
    # ECDSA P-384 site key: avoids the P-256 keys being phased out of the
    # web PKI (Chrome/Edge stop trusting P-256 CA chains on 2027-03-15).
    # With an ACME email: tls {$OV_ACME_EMAIL} { key_type p384 }
    tls {
        key_type p384
    }
}
```

With OpenViking Context API enabled (`gateway.enabled: true`), the model APIs and the gateway management API are served under `/context` on the server port, so this proxy block covers them too. No extra upstream or path-based routing is needed.

### 3. Uncomment HTTPS lines in `docker-compose.yml`

Three places:

```yaml
# In caddy.ports — uncomment:
- "80:80"
- "443:443"

# In caddy.volumes — uncomment:
- caddy_data:/data
- caddy_config:/config

# At the bottom — uncomment:
volumes:
  caddy_data:
  caddy_config:
```

For a proxy-only public entrypoint, remove the OpenViking host port mapping, or bind it to `127.0.0.1`. Also remove the legacy `1934:1934` mapping or bind it to localhost. Caddy can still reach `openviking:1933` through the Compose network.

### 4. Launch

```bash
docker compose up -d
```

Caddy obtains and renews certificates for the configured domain. Check its logs if issuance fails; on-demand issuance is a separate configuration. See [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https).

### 5. Verify

```bash
curl https://ov.your-domain.com/health
# {"status": "ok"}

# OAuth metadata (if oauth.enabled = true):
curl https://ov.your-domain.com/.well-known/oauth-authorization-server

# Open Studio in the browser:
open https://ov.your-domain.com/studio
```

## Option B: bring your own reverse proxy

If you already run nginx / Traefik / Envoy / Cloudflare for TLS termination,
point the upstream straight at OV's 1933.

### nginx

This example assumes nginx and OpenViking share a host. The upstream timeout is an example; size it for your longest request. Disabling response buffering lets streamed MCP responses reach the client promptly; see [nginx proxy buffering](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_buffering).

```nginx
server {
    listen 443 ssl;
    http2 on;  # nginx < 1.25.1: remove this line and use `listen 443 ssl http2;`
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

### Caddy (host install, no compose)

```caddyfile
ov.your-domain.com {
    reverse_proxy 127.0.0.1:1933
}
```

### Cloudflare / CDN

Configure an HTTPS origin with certificate validation, or a private origin tunnel. Keep direct origin access restricted to the proxy. Set `OPENVIKING_PUBLIC_BASE_URL=https://ov.your-domain.com`, forward the public host/protocol headers, and check that the proxy preserves streaming and allows your request duration and upload sizes.

## TLS cryptography and post-quantum readiness

The OpenViking server never terminates TLS itself; the cryptography of your public HTTPS entrypoint is decided entirely by the reverse proxy / CDN in front of it. The ecosystem began an accelerated post-quantum migration in December 2026 — two dates matter:

- **Dec 2026**: Chrome 124+ already negotiates X25519MLKEM768 hybrid key agreement for TLS 1.3 and QUIC by default, and the enterprise opt-out is scheduled for removal in Chrome 146. The NSA recommends RSA-3072 or P-384 as minimum root-of-trust key sizes.
- **2027-03-15**: Chrome and Edge will **stop trusting certificate chains that contain an ECDSA P-256 CA key** — any link of the chain counts, even if the site certificate itself is valid. Affected sites show a full-page warning. About 27.5% of newly issued certificates chain through a P-256 CA, so do not assume you are unaffected.

Two checks:

```bash
# 1. Inspect the full served chain: any layer showing "id-ecPublicKey" with
#    "prime256v1" must be replaced with a chain that has no P-256 CA key
#    before 2027-03-15.
openssl s_client -connect ov.your-domain.com:443 -showcerts </dev/null 2>/dev/null \
  | awk '/BEGIN CERT/{i++} /BEGIN CERT/,/END CERT/{print > ("/tmp/ov-cert" i ".pem")}'
for c in /tmp/ov-cert*.pem; do
  echo "== $c $(openssl x509 -in "$c" -noout -subject)"
  openssl x509 -in "$c" -noout -text | grep -A1 "Public Key Algorithm"
done

# 2. Confirm the entrypoint enables ML-KEM hybrid key agreement (mitigates
#    harvest-now-decrypt-later). With the bundled Compose Caddy, pinning the
#    image to caddy:2.10 or newer enables it by default.
docker exec openviking-caddy caddy version
#    From a browser, https://pq.cloudflareresearch.com/ shows the negotiated result.
```

Notes:

- Prefer P-384 or RSA-3072 keys for the site (leaf) certificate — the `key_type p384` line inside the `tls` block of the Caddyfile example above (`key_type` must live inside a `tls` block or the global options block, not as a bare site-block directive) — and make sure automated renewal never falls back to a P-256 chain.
- X25519MLKEM768 protects transport confidentiality only; it does **not** fix certificate-chain trust. Check both.
- P-384 is an interim option, not post-quantum protection; post-quantum certificate schemes such as Merkle Tree Certificates are expected to become available in early 2027.
- The agent memories and context OpenViking stores are long-lived sensitive data — exactly what harvest-now-decrypt-later attacks target. Enabling ML-KEM hybrid key agreement at the public entrypoint materially reduces that risk.

## Telling the server its public URL

OAuth metadata and `WWW-Authenticate` headers need the public origin. The OAuth origin helper resolves it in this order (**highest to lowest**):

1. `OPENVIKING_PUBLIC_BASE_URL` environment variable
2. `oauth.issuer` in `ov.conf`
3. `X-Forwarded-Proto` + `X-Forwarded-Host` request headers
4. The request's `Host` header

The authorization-server issuer is fixed at startup: environment variable → `oauth.issuer` → `http://127.0.0.1:1933`; forwarded headers do not change it. Protected-resource metadata uses an explicit `oauth.issuer` for `authorization_servers`, even when the environment variable is set.

MCP upload URLs use: environment variable → `server.public_base_url` → forwarded host/protocol → `Host` → listen-address fallback. Setting the environment variable keeps both aligned; if you also set `oauth.issuer`, use the same origin.

Behind a reverse proxy, set option 1 in the server process environment:

```bash
export OPENVIKING_PUBLIC_BASE_URL="https://ov.your-domain.com"
```

For Compose, set it in `.env` and run `docker compose up -d`; an `export` in an unrelated shell does not update an existing container. If configuring the OAuth issuer in `ov.conf` instead:

```jsonc
{
  "oauth": {
    "enabled": true,
    "issuer": "https://ov.your-domain.com"
  }
}
```

<a id="compatibility-note-the-1934-single-upstream-proxy"></a>

## Compatibility note: the `:1934` proxy

The bundled Caddy's compatibility port 1934 forwards all paths to `openviking:{$OPENVIKING_SERVER_PORT:1933}`. With OpenViking Context API enabled, port 1933 serves the regular OpenViking APIs and, under `/context`, the model APIs, tool uploads and the gateway management API. You no longer need a separate gateway container, port 1935 or path-based routing rules.

Keep 1934 if existing bookmarks or clients still use it; otherwise remove its port mapping. Public clients should use the HTTPS entrypoint.


## Related

- [Deployment Guide](03-deployment.md) — Docker, systemd, Kubernetes
- [OAuth Guide](11-oauth.md) — OAuth 2.1 setup and client onboarding
- [Authentication](04-authentication.md) — API key management
- [OpenViking Context API deployment and operations](22-gateway-operations.md) — deploying the gateway, its routes and reverse proxy requirements
