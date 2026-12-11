---
description: 配置 Local、HashiCorp Vault 或火山引擎 KMS 静态加密、Argon2id API Key 哈希，以及通过 Caddy 或 nginx 开放公网 HTTPS 访问。
---

# 加密与公网访问

将 OpenViking 开放到共享网络或公网前，应同时落实存储静态加密与 1933 端口前的 HTTPS 反向代理。加密原理与密钥体系架构见[安全与隐私概念](../../concepts/security-and-privacy.md)。

## 第一部分：静态数据加密与 API Key 哈希

OpenViking 在 RAGFS 层按账号使用独立 AES-GCM 密钥透明加密新写入文件，同时向后兼容读取历史明文文件。

在[主备存储](../storage/storage-and-cache.md)中：开启全局 `encryption.enabled: true` 时主后端必须加密，各备后端可独立控制自身的 `encryption.enabled`，V2 多写元数据存放在底层主后端且不经过 `EncryptionWrappedFS`。

### 文件加密与 API Key 哈希对比

两项能力相互独立：

| 加密层 | 配置项 | 算法 | 可逆 | 默认值 |
| --- | --- | --- | --- | --- |
| 文件存储层 | `encryption.enabled` | AES-GCM | 是 | `false` |
| API Key 字段层 | `encryption.api_key_hashing.enabled` | Argon2id | 否 | `false` |

启用 `encryption.api_key_hashing.enabled: true` 后，服务端不再保存明文 Key（`ov admin list-users` 仅显示 `key_prefix`，完整 Key 仅在创建用户或轮换时展示一次）；未启用时可通过 `ov admin list-users --reveal-api-keys` 查看完整 Key。

### 选择密钥提供方

| 提供方 | 适用场景 | 说明 |
| --- | --- | --- |
| `local` | 开发环境 / 单节点 | 简单直接；需自行管理 `0600` 权限与异地备份 |
| `vault` | 生产环境 / 多云 | HashiCorp Vault Transit + KV（服务端需安装 Python 包 `hvac`） |
| `volcengine_kms` | 火山引擎部署 | 云托管 AES-256 密钥 + 本地密文根密钥缓存 |

#### Local 模式

生成根密钥文件（设置 `chmod 600` 并在代码仓库之外妥善备份）：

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

也可以将 32 字节密钥以 64 位十六进制字符串（`openssl rand -hex 32`）直接写入 `encryption.local.root_key`（不要与 `key_file` 同时配置，且须将 `ov.conf` 按密钥文件同等保护）。

#### HashiCorp Vault 模式

在服务端环境安装 `hvac`，启用 Transit 和 KV 引擎并预建 Transit 密钥：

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

最小 Vault 权限策略（KV v1 将 `secret/data/...` 改为 `secret/...`）：

```hcl
path "auth/token/lookup-self" { capabilities = ["read"] }
path "transit/keys/openviking-root-key" { capabilities = ["read"] }
path "secret/data/openviking-encrypted-root-key" { capabilities = ["read", "create", "update"] }
path "transit/encrypt/openviking-root-key" { capabilities = ["update"] }
path "transit/decrypt/openviking-root-key" { capabilities = ["update"] }
```

#### 火山引擎 KMS 模式

在[火山引擎 KMS 控制台](https://console.volcengine.com/kms)创建 `AES_256` 对称密钥，并为 Access Key 仅授予该密钥的 `kms:Encrypt` 与 `kms:Decrypt` 权限：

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

### 验证加密与存量数据迁移

API 读取始终返回解密后的明文，验证是否加密需直接检查物理存储文件头部是否以魔数 `OVE1`（`4f 56 45 31`）开头：

```bash
hexdump -C ./data/agfs/your-file | head -1
# 加密文件示例：00000000  4f 56 45 31 ... |OVE1...|
```

随后重启服务并通过 API 读回同一文件，确认服务重启后可正常重载密钥并解密。

**存量明文加密或切换密钥提供方：** 就地开启加密或更换密钥提供方不会重加密旧文件。正确流程为：停止写入 → `ov backup` 导出逻辑备份 → 启动指向**全新空存储**的加密环境并创建账号 → 确认目标无业务数据后执行 `ov restore <file.ovpack> --on-conflict overwrite`（详见[备份与恢复](../storage/backup-and-restore.md)）。

**切勿通过生成新根密钥修复无法读取的旧密文**——务必保留原始根密钥、提供方配置、Vault Transit + KV 条目，或 KMS 密钥与本地 `key_file`。

---

## 第二部分：公网访问、反向代理与 TLS

OpenViking 在 1933 端口统一提供 REST API、MCP、OAuth、`.well-known/*`、Web Studio（`/studio`）以及内嵌网关（`/gateway`）。OAuth 2.1 MCP 客户端（Claude.ai、Claude Desktop、ChatGPT、Cursor）强制要求公网 HTTPS，生产环境亦应全程启用 TLS。

### 1. 先启用认证，再开放反代

TLS 与 `OPENVIKING_PUBLIC_BASE_URL` **不会**替代认证。切勿把 `dev` 模式挂到公网反代后，勿让反代自动注入 `root_api_key`，也勿向不受信任的调用方暴露 `trusted` 后端。对外开放前在公网域名上验证访问控制是否生效：

```bash
# 预期返回 401（绝不能返回 200）
curl -sS -o /dev/null -w '%{http_code}\n' \
  'https://ov.your-domain.com/api/v1/fs/ls?uri=viking://resources'

# 使用绑定租户的 User/Admin Key，预期返回 200
curl -sS -o /dev/null -w '%{http_code}\n' \
  -H "X-API-Key: $OPENVIKING_API_KEY" \
  'https://ov.your-domain.com/api/v1/fs/ls?uri=viking://resources'
```

### 2. 方式 A：Compose 自带 Caddy 自动 HTTPS（推荐）

1. 在 `docker-compose.yml` 同目录创建 `.env`：
   ```dotenv
   OPENVIKING_PUBLIC_BASE_URL=https://ov.your-domain.com
   OV_ACME_EMAIL=admin@your-domain.com
   ```
2. 在 `Caddyfile` 中添加域名块（自动覆盖 `/studio`、`/mcp` 与 `/gateway`）：
   ```caddyfile
   {$OPENVIKING_PUBLIC_BASE_URL} {
       reverse_proxy openviking:{$OPENVIKING_SERVER_PORT:1933}
       tls {$OV_ACME_EMAIL} {
           key_type p384
       }
   }
   ```
3. 在 `docker-compose.yml` 中取消 Caddy `80:80`、`443:443` 及 `caddy_data`/`caddy_config` 卷的注释；移除或仅对 `127.0.0.1` 绑定 `1933` 与旧 `1934` 端口，然后执行 `docker compose up -d`。
4. 验证 `https://ov.your-domain.com/health`、`/.well-known/oauth-authorization-server`（开启 OAuth 时）及 `/studio`。

### 3. 方式 B：自有 nginx、宿主机 Caddy 或 CDN

务必关闭响应缓冲，避免阻塞 MCP 与网关的流式输出：

```nginx
server {
    listen 443 ssl;
    http2 on;  # nginx < 1.25.1 改用 `listen 443 ssl http2;`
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

使用 Cloudflare 或其他 CDN 时，应配置校验证书的 HTTPS 源站或私有源站隧道、限制源站只接受代理访问、设置 `OPENVIKING_PUBLIC_BASE_URL`，并确认已放行流式响应，且配置了足够的长请求超时与文件上传体积上限。

### 4. 公网 URL 解析顺序与旧版 `:1934` 端口

反向代理后统一在服务端环境（Compose 写在 `.env` 并 `docker compose up -d`）配置 `OPENVIKING_PUBLIC_BASE_URL="https://ov.your-domain.com"`：

- **OAuth origin / `WWW-Authenticate`：** `OPENVIKING_PUBLIC_BASE_URL` → `oauth.issuer` → `X-Forwarded-Proto` + `X-Forwarded-Host` → `Host`。（授权服务 issuer 在启动时按“环境变量 → `oauth.issuer` → `http://127.0.0.1:1933`”顺序确定；若同时配置 `oauth.issuer` 请保持一致。）
- **MCP 上传 URL：** `OPENVIKING_PUBLIC_BASE_URL` → `server.public_base_url` → 转发头 → `Host` → 监听地址。
- **旧端口 `:1934`：** 仅用于兼容早期 Compose 入口；1933 端口现已承载含 `/gateway` 在内的所有接口，新部署可直接移除 `1934` 映射。

### 5. TLS 算法与后量子（PQC）检查

TLS 由入口反代/CDN 终结，建议定期核对两项 TLS 生态演进要求：

- **2027-03-15 前淘汰 ECDSA P-256 CA 链：** Chrome 与 Edge 将停止信任证书链中任意一层含 P-256 CA 密钥的站点。站点证书推荐使用 P-384（`key_type p384`）或 RSA-3072，并检查完整证书链：
  ```bash
  openssl s_client -connect ov.your-domain.com:443 -showcerts </dev/null 2>/dev/null \
    | awk '/BEGIN CERT/{i++} /BEGIN CERT/,/END CERT/{print > ("/tmp/ov-cert" i ".pem")}'
  for c in /tmp/ov-cert*.pem; do
    echo "== $c $(openssl x509 -in "$c" -noout -subject)"
    openssl x509 -in "$c" -noout -text | grep -A1 "Public Key Algorithm"
  done
  ```
- **启用 ML-KEM 混合密钥交换（`X25519MLKEM768`）：** 防范针对长周期 Agent 记忆的“先截获后解密”攻击；Compose 自带 Caddy 固定到 `caddy:2.10` 及以上即默认开启。

## 相关文档

- [安全与隐私概念](../../concepts/security-and-privacy.md)
- [身份认证与租户管理](authentication.md) 与 [MCP 客户端 OAuth 2.1](oauth.md)
- [网关运维](../../agents/gateway/operations.md)
- [备份与恢复](../storage/backup-and-restore.md)
