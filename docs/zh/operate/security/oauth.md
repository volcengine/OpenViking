---
description: 为 Claude.ai、Claude Desktop、ChatGPT、Cursor 等 MCP 与 OAuth 客户端启用原生 OAuth 2.1（PKCE 与动态客户端注册）。
---

# MCP 客户端 OAuth 2.1

OpenViking 基于 `mcp.server.auth` 提供原生 OAuth 2.1 授权，支持 RFC 8414/9728 元数据发现、动态客户端注册（RFC 7591）与 PKCE（S256）。用户在 Web Studio 中确认授权，客户端获取不透明的 access token 和 refresh token；原有的 API Key 认证继续并行可用。

## 前置条件与生产启用

1. 先按[身份认证与租户管理](authentication.md)启用 **API Key 模式**并创建已注册的 User 或 Admin Key。OAuth 授权依赖已注册的个人 Key，开启 OAuth 不会自动创建账号或用户。
2. 配置**公网 HTTPS**（OAuth 2.1 与 MCP SDK 对非 localhost issuer 强制要求 HTTPS，见[加密与公网访问](encryption-and-proxy.md)）。
3. 在 `~/.openviking/ov.conf` 中启用 OAuth：
   ```json
   {
     "oauth": {
       "enabled": true
     }
   }
   ```
4. 在 Compose 的 `.env`（或服务端环境变量）中设置 `OPENVIKING_PUBLIC_BASE_URL=https://ov.your-domain.com`，并执行 `docker compose up -d` 使环境变量生效（仅执行 `docker compose restart` 不会重载 `.env`）。
5. 在客户端输入 `https://ov.your-domain.com/mcp`，按提示在 Studio 中粘贴 User/Admin API Key 登录，并在 `/studio/oauth/consent` 点击**授权**（英文界面为 **Authorize**）。

> 注意：拆分部署 `server.roles` 时，启用 OAuth 要求所有角色同进程运行，以保证删除账号或用户时同步清理 OAuth 状态。

## 授权流程

授权确认页面默认内嵌在同源的 Web Studio 中：

```text
1.  MCP 客户端  POST /mcp                                    -> 401 + WWW-Authenticate
2.  MCP 客户端  GET  /.well-known/oauth-protected-resource   (RFC 9728)
3.  MCP 客户端  GET  /.well-known/oauth-authorization-server (RFC 8414)
4.  MCP 客户端  POST /register                               动态客户端注册 (RFC 7591)
5.  MCP 客户端  GET  /authorize?...                          (浏览器重定向)
6.  服务端      ->   /studio/oauth/consent?pending=<id>
                     (请求 /api/v1/auth/oauth/pending/<id> 展示 client_name/redirect_host/scopes)
7.  用户        在 Studio 中点击“授权”（Authorize），或通过 IdentityPicker 临时换用其他 API Key
8.  Studio      POST /api/v1/auth/oauth-verify               (Authorization: Bearer <api-key>)
                服务端将调用方的 (account_id, user_id, role) 绑定至 pending 请求。
9.  Studio      轮询 /oauth/authorize/page/status            -> 携带 code 跳回客户端 redirect_uri
10. MCP 客户端  POST /token (PKCE S256)                      -> access_token (ovat_...) + refresh_token (ovrt_...)
11. MCP 客户端  POST /mcp (Authorization: Bearer ovat_...)   -> 调用 MCP 工具
```

**跨设备授权回退：** 若当前设备无法打开 Studio（如无浏览器 CLI 客户端），点击授权页的**在另一台设备上授权**（英文界面为 **Use another device**）进入 `/oauth/authorize/page` 获取 6 位大写 `display_code`，再到另一台已登录 Studio 的设备访问 `/studio/oauth/verify`（或点击侧边栏底部的 **OAuth 验证**）输入确认。

## 本地联调（HTTP，仅限 `127.0.0.1`）

MCP SDK 允许 `http://127.0.0.1` 与 `http://localhost` 免 HTTPS 联调，适合使用 [MCP Inspector](https://github.com/modelcontextprotocol/inspector) 验证链路（Claude.ai 等线上客户端仍强制要求公网 HTTPS）：

1. 保持 API Key 模式（不要用无认证 `dev` 模式完成授权），并在 `ov.conf` 添加 `{"oauth": {"enabled": true}}`。
2. 启动 `openviking-server`（或 `docker compose up -d`）。
3. 访问 `http://127.0.0.1:1933/studio`，在**连接设置**（英文界面为 **Connection & Identity**）中保存 User/Admin API Key，再用 MCP Inspector 连接 `http://127.0.0.1:1933/mcp`。

## 接入常见客户端

- **Claude.ai（Web）与 Claude Desktop：** Settings → Connectors → **Add connector** → 填写 `https://my.ov/mcp` → 如未登录 Studio 则先粘贴 API Key → 核对 `client_name`/`redirect_host` → 点击**授权**（Authorize）。
- **Claude Code：** 支持相同 OAuth 流程，也可直接使用 API Key 注册：
  ```bash
  claude mcp add --transport http openviking https://my.ov/mcp \
    --header "Authorization: Bearer <api-key>"
  ```
- **ChatGPT（Plus / Enterprise / Codex）：** 在开发者模式中创建自定义 App 并填入 `https://my.ov/mcp`，参见 [OpenAI 官方接入说明](https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt)。Codex 插件配置见[编码 Agent 集成](../../guides/agents/coding-agents.md)。
- **Cursor：** 在 MCP 设置中添加 `https://my.ov/mcp`，Cursor 收到 `401` + `WWW-Authenticate: Bearer resource_metadata=...` 后会自动发起 OAuth。

## 使用 `curl` 端到端验证

需准备 `curl`、`jq`、`openssl` 与 Python 3；将 `OV_OAUTH_ORIGIN` 和 `API_KEY` 替换为实际服务地址与已注册 User/Admin Key：

```bash
OV_OAUTH_ORIGIN=https://my.ov
CID=$(curl -fsS "$OV_OAUTH_ORIGIN/register" \
  -H "Content-Type: application/json" \
  -d '{"redirect_uris":["http://127.0.0.1:9999/cb"],"client_name":"test","token_endpoint_auth_method":"none"}' \
  | jq -er '.client_id')

VERIFIER=$(python3 -c 'import secrets; print(secrets.token_urlsafe(48))')
CHALLENGE=$(printf "%s" "$VERIFIER" | openssl dgst -sha256 -binary | openssl base64 -A | tr '+/' '-_' | tr -d '=')
STATE=$(python3 -c 'import secrets; print(secrets.token_urlsafe(16))')
printf '%s\n' "$OV_OAUTH_ORIGIN/authorize?response_type=code&client_id=$CID&redirect_uri=http://127.0.0.1:9999/cb&code_challenge=$CHALLENGE&code_challenge_method=S256&state=$STATE"

# 在浏览器打开上方 URL，在 Studio 确认授权（或将 pending ID 提交到下方接口）：
curl -fsS "$OV_OAUTH_ORIGIN/api/v1/auth/oauth-verify" \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"pending_id":"<pending-id>","decision":"approve"}'

# 核对回调 URL 中的 state 与 $STATE 一致，复制 code 并换取 token：
AUTH_CODE='<code-from-callback-url>'
ACCESS_TOKEN=$(curl -fsS "$OV_OAUTH_ORIGIN/token" \
  --data-urlencode "grant_type=authorization_code" \
  --data-urlencode "code=$AUTH_CODE" \
  --data-urlencode "client_id=$CID" \
  --data-urlencode "code_verifier=$VERIFIER" \
  --data-urlencode "redirect_uri=http://127.0.0.1:9999/cb" | jq -er '.access_token')

curl -fsS "$OV_OAUTH_ORIGIN/mcp" \
  -H "Authorization: Bearer $ACCESS_TOKEN" -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","method":"initialize","id":1,"params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"manual-test","version":"1"}}}'

curl -fsS "$OV_OAUTH_ORIGIN/mcp" \
  -H "Authorization: Bearer $ACCESS_TOKEN" -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'

curl -fsS "$OV_OAUTH_ORIGIN/mcp" \
  -H "Authorization: Bearer $ACCESS_TOKEN" -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","method":"tools/list","id":2}'
```

## 配置项与 Token 模型

`ov.conf` 配置片段：

```jsonc
{
  "oauth": {
    "enabled": false,                     // 默认关闭
    "issuer": null,                       // 可选，如 "https://my.ov"（OPENVIKING_PUBLIC_BASE_URL 优先级更高）
    "access_token_ttl_seconds": 3600,     // 1 小时
    "refresh_token_ttl_seconds": 2592000, // 30 天
    "auth_code_ttl_seconds": 300,         // 5 分钟
    "db_filename": "oauth.db"             // 相对 storage.workspace
  }
}
```

| Token | 格式 | 前缀 | 默认 TTL | 存储 |
| --- | --- | --- | --- | --- |
| Access token | `secrets.token_urlsafe(40)` | `ovat_` | 1 小时 | SQLite（SHA-256 索引） |
| Refresh token | `secrets.token_urlsafe(40)` | `ovrt_` | 30 天 | SQLite（SHA-256 索引） |
| Authorization code | `secrets.token_urlsafe(40)` | `ovac_` | 5 分钟 | SQLite（SHA-256 索引） |
| Display code | 6 位字符（排除 `O`、`0`、`I`、`1`） | — | 10 分钟 | SQLite（`oauth_pending_authorizations`） |

安全特性：

- 所有 token 均为**不透明令牌**（无需 JWT 签名密钥），每次请求按 SHA-256 查库校验。
- 每个 token 绑定授权时的 `(account_id, user_id, role)`，并记录授权 Key 的指纹 `sha256(stored_key_value)`（明文 Key 或 Argon2id 哈希）。一旦轮换（`regenerate_key`）或删除用户（`remove_user`），该用户名下所有 OAuth access/refresh token 在下次请求立即失效（`401`）。
- 后续提升用户角色不会升级已签发 token，用户角色降级后，旧 token 会被拒绝；OAuth token 也不能用来批准新的 OAuth 客户端。
- `ROOT` Key 与 `trusted` 模式身份无法签发 OAuth 授权（`/api/v1/auth/oauth-verify` 返回 `400`）。

## 故障排查

| 现象 | 原因与处理 |
| --- | --- |
| Claude.ai 提示 "We couldn't connect" 且无弹窗 | 检查 `curl -i https://my.ov/.well-known/oauth-protected-resource` 是否返回含 `authorization_servers` 的 JSON；返回 404 时核对 `oauth.enabled = true` 及反代对 `/.well-known/` 的转发 |
| 报 `Issuer URL must be HTTPS` | 设置 `OPENVIKING_PUBLIC_BASE_URL=https://my.ov` 或 `oauth.issuer` 为 `https://` 地址（仅本机测试可用 `http://127.0.0.1:1933`） |
| 跨设备验证报 `Invalid code` | 验证码为 6 位大写字符（不含 `O`/`0`/`I`/`1`），10 分钟过期 |
| 刷新一次后再用旧 refresh token 失败 | Refresh token 为一次性使用；重放旧 token 会吊销整条令牌链（RFC 9700 §4.14），需重新发起授权 |
| `/mcp` 401 缺少 `WWW-Authenticate` 头 | 确认 `oauth.enabled = true`，执行 `curl -i https://my.ov/mcp -d '{}' -H 'Content-Type: application/json' \| grep -i www-authenticate` 排查 |

## 相关文档

- [加密与公网访问](encryption-and-proxy.md) — HTTPS、Caddy、nginx 与 `OPENVIKING_PUBLIC_BASE_URL`
- [MCP 集成](../../guides/agents/mcp.md)
- [MCP Authorization 规范](https://modelcontextprotocol.io/specification/2025-03-26/basic/authorization) · [RFC 8414](https://datatracker.ietf.org/doc/html/rfc8414) · [RFC 9728](https://datatracker.ietf.org/doc/html/rfc9728) · [RFC 7591](https://datatracker.ietf.org/doc/html/rfc7591) · [RFC 7636](https://datatracker.ietf.org/doc/html/rfc7636)
