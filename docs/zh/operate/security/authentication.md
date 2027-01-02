---
description: 配置 OpenViking 服务端认证模式（API Key、OIDC、LDAP、Trusted、Dev）或注册自定义认证插件。
---

# 身份认证配置

OpenViking Server 校验调用方凭据并解析租户身份（`account_id`、`user_id`、`role`）。Account / User / Peer 业务用法与角色隔离见[租户、用户与 Peer 隔离](../../features/tenancy-and-peers.md)。

## 认证模式总览

| 模式 | `server.auth_mode` | 凭据来源 | 适用场景 |
| --- | --- | --- | --- |
| **API Key**（推荐） | `api_key` | Root Key + 三段式 User/Admin Key | 标准自建多租户部署 |
| **OIDC** | `oidc` | 外部 IdP 签发 JWT（Okta/Auth0/Keycloak/Azure AD） | 企业 SSO |
| **LDAP** | `ldap` | 企业 LDAP / AD（HTTP Basic Auth） | 现有企业目录 |
| **Trusted** | `trusted` | `X-OpenViking-Account`/`User` + `root_api_key` | 受信任网关/内网之后 |
| **Dev** | `dev` | 无认证（固定 `ROOT`、`default`/`default`） | 仅本机回环开发 |

- 省略 `auth_mode` 时，配置非空 `root_api_key` 自动选 `api_key`，否则进入 `dev`（`root_api_key: ""` 非法；`dev` 禁止绑定非回环地址）。匿名 `GET /health` 始终无需凭据。

## API Key 模式（推荐）

生成 Root Key（`python3 -c 'import secrets; print("ovrk_" + secrets.token_hex(32))'`）并写入 `ov.conf` 重启：

```json
{
  "server": {
    "host": "127.0.0.1",
    "auth_mode": "api_key",
    "root_api_key": "your-secret-root-key"
  }
}
```

用 Root Key 创建团队账号与首个 `ADMIN`，再由团队管理员注册普通用户（见[管理 API](../../reference/api/admin.md)）：

```bash
curl -sS -X POST "$OV_URL/api/v1/admin/accounts" \
  -H "X-API-Key: $ROOT_KEY" -H "Content-Type: application/json" \
  -d '{"account_id":"acme","admin_user_id":"team-admin"}'

ov admin register-user acme alice --role user
```

- User/Admin Key 固定三段式 `base64url(account).base64url(user).base64url(secret)`（支持 `X-API-Key` 或 `Authorization: Bearer`；客户端配置见[客户端配置](../../reference/config/client.md)）。
- `api_key` 模式下拒绝 `X-OpenViking-Account`/`User` 头；`ROOT` 不可访问租户数据 API，`ov --sudo` 仅用于 `admin`/`system`/`reindex`；ACL 用户组成员每次请求实时解析，无需重签 Key。

## OIDC 认证

安装可选依赖 `uv pip install "openviking[auth]"`，在 `ov.conf` 配置 `auth_mode: "oidc"`（`issuer` 须与 JWT `iss` 完全一致，含末尾 `/`；`jwks_uri` 默认自动发现）：

```json
{
  "server": {
    "auth_mode": "oidc",
    "oidc": {
      "issuer": "https://your-oidc-provider.com/",
      "client_id": "your-client-id",
      "audience": "openviking",
      "identity": {
        "account_id": { "mode": "organization", "source": "claim", "claim": "tenant_id", "prefix": "org-", "fallback": "default-org" },
        "user_id": { "source": "claim", "claim": "sub", "prefix": "user-" }
      }
    }
  }
}
```

- **严格 ID 校验**：映射结果原样校验（仅 `a-zA-Z0-9_.@-`、不得为 `.`/`..`、最多一个 `@`、`account_id` 不得以 `_` 开头），非法返 `401`。若 `sub` 含 `|`（如 Auth0），由 IdP 签发专用 claim 映射；进阶 `source` 支持 `composite`、`regex` 与多字段 `claims`。客户端带 `Authorization: Bearer <token>` 请求。

### 跨客户端令牌与用户组 ACL

为 REST 和 MCP 配置专用的 API 受众，并列出允许为该受众申请令牌的客户端。可在上例的 `server.oidc` 中设置以下字段。

```json
{
  "audience": "openviking-api",
  "allowed_client_ids": ["example-cli", "example-mcp"],
  "groups_claim": "groups"
}
```

使用 [Dex 跨客户端信任](https://dexidp.io/docs/configuration/custom-scopes-claims-clients/#cross-client-trust-and-authorized-party) 时，将这些客户端加入 API 客户端的 `trustedPeers`。申请 `openid groups audience:server:client_id:openviking-api` 作用域，通过 HTTPS 将获得的 ID 令牌作为 Bearer 令牌发送。

- OpenViking 校验签名、签发者和 API 受众。启用白名单后，每个令牌都必须含有 `sub`、`iat`、`exp`，且 `azp` 必须在白名单内。`aud` 只能包含 API 和该客户端。客户端不在白名单内或包含额外受众时返回 `401`。
- 默认情况下，OpenViking 拒绝含 `at_hash` 的令牌。启用白名单后，OpenViking 接受此类令牌，无需同时提交访问令牌。收到两个令牌的客户端可[校验访问令牌](https://openid.net/specs/openid-connect-core-1_0.html#CodeFlowTokenValidation)。
- 启用[账户 ACL](../../features/access-control.md) 并向 `group:authors` 授权，即可使用签名令牌中的 `"groups": ["authors"]`。缺少该字段时用户不属于任何组，组 ID 非法或字段不是数组时返回 `401`。组成员身份在令牌有效期内生效。OIDC 用户的角色始终为 `USER`。

## LDAP 认证

安装 `openviking[auth]`，推荐 Search Bind（配置 `bind_dn`），Direct Bind 可配 `user_dn_pattern`：

```json
{
  "server": {
    "auth_mode": "ldap",
    "ldap": {
      "host": "ldap.example.com",
      "port": 636,
      "use_ssl": true,
      "bind_dn": "cn=openviking,dc=example,dc=com",
      "bind_password": "${LDAP_BIND_PASSWORD}",
      "base_dn": "dc=example,dc=com",
      "user_search_filter": "(uid=%s)",
      "identity": {
        "account_id": { "mode": "team", "source": "dn_attribute", "attribute": "ou", "prefix": "team-", "fallback": "default" },
        "user_id": { "source": "attribute", "attribute": "uid", "normalize": "lowercase" },
        "role": { "source": "group_membership", "group_mapping": { "cn=openviking-admins,ou=groups,dc=example,dc=com": "admin" }, "default": "user" }
      }
    }
  }
}
```

客户端使用 HTTP Basic Auth，或在 `0600` 权限的 `ovcli.conf` 配置 `"auth_mode": "ldap"`、`ldap_username` 与 `ldap_password`（生产务必用 HTTPS）。

## Trusted 模式

将认证委托给受信任网关/反代，**无论是否绑定回环都须配非空 `root_api_key`**：

```bash
curl http://127.0.0.1:1933/api/v1/fs/ls?uri=viking:// \
  -H "X-API-Key: $ROOT_KEY" \
  -H "X-OpenViking-Account: acme" \
  -H "X-OpenViking-User: alice"
```

- 不生成个人 Key（重置 Key 返 `412`）；角色优先取 `X-OpenViking-Role: user|admin`（禁止 `root`），否则查已注册角色（默认 `USER`）。
- 出现的身份默认每 5 分钟异步登记到账号目录（设 `server.trusted_identity_flush_interval_seconds: 0` 关闭）。

## 自定义认证插件与角色

所有内置模式基于 `AuthPlugin` 实现，可继承并 `@register_auth_plugin` 扩展自定义身份源（支持 `resolve_identity`、`validate_config`、`initialize`、`get_request_context_checks`）；自定义角色通过 `Role.register("operator", allowed_token_roles={Role.ADMIN, Role.USER})` 显式声明令牌白名单。

## 故障排查

| 现象 | 原因与处理 |
| --- | --- |
| 监听 `0.0.0.0` 拒绝启动 | `dev` 模式仅限回环；显式配置 `api_key`/`oidc`/`ldap`/`trusted` |
| Root Key 调数据 API 失败 | `api_key` 模式下 `ROOT` 无租户绑定，改用 User/Admin Key |
| OIDC 返回 `401` | 核对 `issuer` 末尾 `/`、JWKS 连通性、过期时间与映射 ID 非法字符（如 `\|`） |
| LDAP 失败 | 用 `ldapsearch` 核对 `636` LDAPS / `389` StartTLS、`bind_dn` 与过滤条件 |
| CLI 调试 | 执行 `ov config validate` 或 `RUST_LOG=debug ov ls viking://` |

## 相关文档

- [租户、用户与 Peer 隔离](../../features/tenancy-and-peers.md) · [访问控制与知识共享](../../features/access-control.md)
- [MCP 客户端 OAuth 2.1](oauth.md) · [加密与公网访问](encryption-and-proxy.md) · [管理 API](../../reference/api/admin.md)
