# 认证

OpenViking 服务端支持五种内置认证模式与基于角色的访问控制，并支持通过自定义 `AuthPlugin` 接入任意身份源。大多数独立部署推荐使用 API Key 模式；已有企业单点登录或目录服务时选择 OIDC 或 LDAP；部署在受信任身份网关后时选择 Trusted 模式。

## 认证模式概览

| 模式 | `server.auth_mode` | 身份来源 | 典型场景 |
| --- | --- | --- | --- |
| **API Key** | `api_key` | Root Key + 三段式 User/Admin Key | 标准多租户部署 |
| **OIDC** | `oidc` | 外部身份提供方签发的 JWT（Okta/Auth0/Keycloak/Azure AD） | 企业 SSO 集成 |
| **LDAP** | `ldap` | 企业 LDAP / Active Directory（Basic Auth） | 已有企业用户目录 |
| **Trusted** | `trusted` | `X-OpenViking-Account` / `X-OpenViking-User` + `root_api_key` | 受信任网关或私网边界后 |
| **Dev** | `dev` | 无认证（始终为 `ROOT`，默认 `default` / `default`） | 仅限本地回环开发 |

未显式配置 `server.auth_mode` 时，配置了非空 `root_api_key` 会自动选择 `api_key`，未配置则自动选择 `dev`。将 `root_api_key` 设为空字符串 `""` 属于无效配置，应填写非空值或移除该字段。

任意模式下匿名 `GET /health` 均无需凭据，供负载均衡与健康检查使用；若请求携带了凭据或完整的 Trusted 身份请求头，则会触发认证校验。

## 角色与权限

| 角色 | 范围 | 能力 |
| --- | --- | --- |
| `ROOT` | 全部署 | Admin API 与部分系统/监控操作；`api_key` 模式下不可访问租户数据接口 |
| `ADMIN` | 本账号 | 日常数据操作 + 管理本账号内的用户、角色（`USER`/`ADMIN` 切换）和用户组 |
| `USER` | 本账号 | 日常数据操作（`ls`、`read`、`find`、`sessions` 等）；仅能使用个人 API Key 认证轮换自身密钥 |
| `GLOBAL` | 本账号（Agent 身份） | 账号级数据面身份，仅可由 `ROOT` 创建、修改、轮换和销毁；不能与其他角色相互转换（需销毁后重建）。`ADMIN`/`USER` 仅能感知其存在，不能对其进行管理操作 |

日常资源操作仍受 [资源访问控制（ACL）](../concepts/15-acl.md) 约束。账号角色决定身份管理权限及公共资源的隐式管理权，ACL 决定单个文件与目录的 `read`/`write`/`manage` 权限。

ACL 用户组和成员通过 [Admin API](../api/08-admin.md#用户组) 维护，成员必须是当前账号的已注册用户。客户端不能通过请求头或 token claim 声明用户组；服务端在认证后查询组注册表并写入本次请求的 `RequestContext.group_ids`，成员变更自下一次请求生效，无需重新签发 API Key 或修改资源 ACL。

## API Key 模式（推荐） {#方案一-api-key}

API Key 模式采用两层密钥体系：

| 密钥类型 | 来源 | 角色 | 用途 |
| --- | --- | --- | --- |
| Root Key | 服务端配置（`root_api_key`） | `ROOT` | 账号管理与部分系统/监控操作 |
| User Key | Admin API | `ADMIN` 或 `USER` | 账号内数据访问；`ADMIN` 还可管理本账号用户 |

配置 `ov.conf` 并启动 `openviking-server`：

```json
{
  "server": {
    "auth_mode": "api_key",
    "root_api_key": "your-secret-root-key"
  }
}
```

User Key 严格采用三段式格式 `base64url(account).base64url(user).base64url(secret)`，裸密钥或其他格式一律以 `401 Invalid API key` 拒绝。默认使用随机密钥材料；调用 Admin API 时也可传入 `seed`，按 `sha256(user_id + "\0" + seed)` 派生可预测密钥，服务端仍会与存储的密钥或哈希进行核验。

### 管理账号与用户

使用 Root Key 创建账号和首个管理员，再以 `ROOT` 或账号 `ADMIN` 身份注册普通用户。完整管理接口（列举/删除账号、列举/移除用户、调整角色、轮换密钥、管理用户组）见 [Admin API](../api/08-admin.md)。

```bash
# 创建账号与首个管理员（保存返回的 result.user_key）
curl -X POST http://localhost:1933/api/v1/admin/accounts \
  -H "X-API-Key: your-secret-root-key" \
  -H "Content-Type: application/json" \
  -d '{"account_id": "acme", "admin_user_id": "alice"}'

# 注册普通用户（ROOT 或本账号 ADMIN）
curl -X POST http://localhost:1933/api/v1/admin/accounts/acme/users \
  -H "X-API-Key: your-secret-root-key" \
  -H "Content-Type: application/json" \
  -d '{"user_id": "bob", "role": "user"}'
```

### 客户端使用与 `--sudo`

支持通过 `X-API-Key: <user-key>` 或 `Authorization: Bearer <user-key>` 传递 User/Admin Key：

```bash
curl http://localhost:1933/api/v1/fs/ls?uri=viking:// \
  -H "X-API-Key: <user-key>"
```

Python SDK 通过 `openviking_sdk.SyncHTTPClient(url=..., api_key="<user-key>")` 连接（详见 [客户端配置](../configuration/02-client.md)）。CLI 可在 `~/.openviking/ovcli.conf` 中同时配置日常 `api_key` 和供 `--sudo` 使用的 `root_api_key`：

```json
{
  "url": "http://localhost:1933",
  "api_key": "<user-key>",
  "root_api_key": "<root-key>"
}
```

```bash
ov ls viking://                     # 使用 api_key
ov --sudo admin list-accounts       # 使用 root_api_key
ov --sudo reindex viking://
ov --sudo system status
```

`--sudo` 仅适用于 `admin`、`system` 和 `reindex` 命令；用于其他命令或 `ovcli.conf` 未配置 `root_api_key` 时会报错。

**租户数据访问规则：**
- 租户数据 API（`ls`、`find`、resources、sessions 等）必须使用绑定了账号和用户的 `USER` 或 `ADMIN` Key。
- 服务端从 Key 解析 `account` 与 `user`，`api_key` 模式拒绝 `X-OpenViking-Account` / `X-OpenViking-User` 请求头。`ADMIN` Key 以自身用户身份访问数据，无法冒充其他用户。
- `ROOT` Key 未绑定租户用户，在 `api_key` 模式下不能访问租户数据接口。需要由上游网关断言身份时，请使用 [Trusted 模式](#trusted-模式)。

## Trusted 模式

Trusted 模式面向受信任网关或私网边界后的部署，只管理用户身份和角色，不使用个人密钥：

```json
{
  "server": {
    "auth_mode": "trusted",
    "root_api_key": "your-secret-root-key",
    "host": "127.0.0.1"
  }
}
```

`server.root_api_key` 缺失、为空或仅含空白字符时服务端拒绝启动，监听 localhost 也不例外。

**Trusted 模式规则：**
- **无个人密钥**：创建账号（含首个管理员）和用户不生成个人密钥、哈希或密钥索引；重置个人密钥返回 HTTP 412（`FAILED_PRECONDITION`）。已有个人密钥不会被自动删除，也不会用于 Trusted 认证。Studio 可直接选择无个人密钥的用户；Bot 使用部署 Root Key 认证并单独传递用户身份。
- **必需凭据与请求头**：所有认证请求都必须携带匹配的 `root_api_key`（含 localhost）。租户数据请求必须提供 `X-OpenViking-Account` 和 `X-OpenViking-User`，无需预先注册用户。
- **角色判定**：数据接口中，携带有效 `root_api_key` 的受信任上游可通过 `X-OpenViking-Role: user` 或 `admin` 断言角色（不接受 `root`）；未传递时从 `APIKeyManager` 查询已注册角色，未注册则默认为 `USER`。
- **Admin API（`/api/v1/admin/*`）**：携带有效 `root_api_key` 即直接以 `ROOT` 授权，无需切换模式或预注册网关用户。面向特定账号/用户的管理路由可同时携带完整的 `X-OpenViking-Account` + `X-OpenViking-User`，且必须与目标 URL 一致，授权仍来自 `root_api_key`。
- **异步身份注册**：数据面身份会按批异步注册（默认每 5 分钟刷盘），使其出现在账号/用户管理接口中，但不会生成 API Key，也不会修改已有角色或用户组。将 `server.trusted_identity_flush_interval_seconds` 设为 `0` 可关闭；`/api/v1/admin/*` 请求不会被注册。
- **网络边界**：仅在受信任内网边界或可信身份注入网关后启用该模式。

**客户端配置（`ovcli.conf`）与请求示例：**

```json
{
  "url": "http://localhost:1933",
  "auth_mode": "trusted",
  "api_key": "your-secret-root-key",
  "account": "acme",
  "user": "alice"
}
```

```bash
curl http://localhost:1933/api/v1/fs/ls?uri=viking:// \
  -H "X-API-Key: your-secret-root-key" \
  -H "X-OpenViking-Account: acme" \
  -H "X-OpenViking-User: alice"
```

Python SDK 连接时在 `SyncHTTPClient(...)` 中同时传入 `api_key`、`account` 和 `user`。

## OIDC 认证

OIDC 使用外部身份提供方（Okta、Auth0、Keycloak、Azure AD 等）签发的 JWT 令牌进行认证。先在服务端 Python 环境中安装可选认证依赖：

```bash
uv pip install "openviking[auth]"
```

在 `ov.conf` 中配置 `server.oidc`：

```json
{
  "server": {
    "auth_mode": "oidc",
    "oidc": {
      "issuer": "https://your-oidc-provider.com/",
      "client_id": "your-client-id",
      "audience": "openviking",
      "jwks_uri": "https://your-oidc-provider.com/.well-known/jwks.json",
      "identity": {
        "account_id": {
          "mode": "organization",
          "source": "claim",
          "claim": "tenant_id",
          "prefix": "org-",
          "fallback": "default-org"
        },
        "user_id": {
          "source": "claim",
          "claim": "sub",
          "prefix": "user-"
        },
        "role": {
          "source": "claim",
          "claim": "openviking_role",
          "mapping": {
            "admin": "admin",
            "developer": "user"
          },
          "default": "user"
        }
      }
    }
  }
}
```

省略 `identity` 时，默认将 `account_id` 映射为 `"default"`、`user_id` 取 `sub`、`role` 设为 `"user"`。客户端通过 `Authorization: Bearer <jwt>` 携带令牌（启动后请用有效令牌请求数据接口验证映射与权限，匿名 `/health` 不会校验令牌）。

### OIDC 配置项与身份映射

| 配置项 | 说明 |
| --- | --- |
| `issuer` | 身份提供方 Issuer URL（必填）；必须与令牌中的 `iss` 完全一致，包括末尾 `/` |
| `client_id` / `client_secret` | OIDC 客户端 ID 与密钥（可选，支持 `${ENV_VAR}`） |
| `audience` | 校验目标受众（可选） |
| `jwks_uri` | JWKS 密钥集地址（默认从 `issuer` 自动发现） |
| `token_location` | 令牌位置：`header`（默认）或 `query` |
| `token_header_name` / `token_header_prefix` | 请求头名（默认 `Authorization`）与前缀（默认 `Bearer `） |

`account_id.mode` 支持 `organization`（全组织共享同一账号）或 `team`（按部门/团队隔离）。高级映射支持组合字段、正则提取与多字段回退：

```json
{
  "account_id": {
    "source": "composite",
    "parts": [
      {"source": "claim", "claim": "tenant_id"},
      {"literal": "-"},
      {"source": "claim", "claim": "department"}
    ]
  },
  "user_id": {
    "source": "claim",
    "claim": "email",
    "regex": "^([^@]+)@",
    "regex_group": 1
  },
  "fallback_example": {
    "source": "claim",
    "claims": ["department", "team", "organization"],
    "fallback": "default"
  }
}
```

不要为 `user_id` 配置共用的 `fallback`（例如 `guest`），所有用户字段均缺失时应拒绝认证。

### 身份校验与特殊字符

映射完成后，OpenViking **原样校验** `account_id` 和 `user_id`，不再自动替换字符：
- 不能为空，仅允许英文字母、数字、`_`、`.`、`@` 和 `-`，不能为 `.` 或 `..`。
- 最多包含一个 `@`；`account_id` 不能以 `_` 开头。
- 不符合规则时返回 HTTP 401（`UNAUTHENTICATED`）。例如 `sub=alice_prod` 合法，而 `sub=alice|prod` 会被直接拒绝，不会改写为 `alice_prod`。

若身份提供方的 `sub` 包含非法字符（如 Auth0 的 `auth0|123`），需在登录系统中为每位用户签发稳定、唯一的专用字段（如 `"openviking_user_id": "u_1001"`），并在 `ov.conf` 中将 `server.oidc.identity.user_id` 设为 `{"source": "claim", "claim": "openviking_user_id"}`。仅修改 `ov.conf` 不会生成该字段，字段缺失时认证失败，客户端也无法篡改签名字段或用请求头指定身份。

所选用户字段不能由普通用户自行修改，且管理员须保证它在对应账号内唯一；小写归一化、正则截取或共用回退值都可能把不同用户合并为同一身份。

> **升级影响：** 已移除将不支持的字符自动替换为 `_` 的行为。原本合法的 ID 保留原有数据路径；曾依赖自动替换的用户，须由管理员核验数据归属后再将专用字段映射到原本地 ID。改变映射后的 ID 会切换数据命名空间，OpenViking 不会自动重命名或迁移旧数据。

## LDAP 认证

LDAP 通过 Basic Auth 对接 Active Directory 或 OpenLDAP。需先安装 `uv pip install "openviking[auth]"`。

**搜索绑定（Search Bind，推荐）：**

```json
{
  "server": {
    "auth_mode": "ldap",
    "ldap": {
      "host": "ldap.example.com",
      "port": 636,
      "use_ssl": true,
      "use_starttls": false,
      "bind_dn": "cn=openviking,dc=example,dc=com",
      "bind_password": "${LDAP_BIND_PASSWORD}",
      "base_dn": "dc=example,dc=com",
      "user_search_filter": "(uid=%s)",
      "username_attribute": "uid",
      "email_attribute": "mail",
      "name_attribute": "cn",
      "identity": {
        "account_id": {
          "mode": "team",
          "source": "dn_attribute",
          "attribute": "ou",
          "prefix": "team-",
          "fallback": "default"
        },
        "user_id": {
          "source": "attribute",
          "attribute": "uid",
          "normalize": "lowercase"
        },
        "role": {
          "source": "group_membership",
          "group_mapping": {
            "cn=openviking-admins,ou=groups,dc=example,dc=com": "admin",
            "cn=openviking-users,ou=groups,dc=example,dc=com": "user"
          },
          "default": "user"
        }
      }
    }
  }
}
```

若采用**直接绑定（Direct Bind，无需服务 `bind_dn`）**，可配置 `user_dn_pattern`（如 `"uid=%s,ou=users,dc=example,dc=com"`）并按需在 `389` 端口启用 `use_starttls: true`。`identity` 同样支持 `source: "fixed"`（配合 `"value"`）以及带 `"mapping"` 的 `source: "attribute"`。省略 `identity` 时，默认 `account_id` 为 `"default"`、`user_id` 取 `uid`、`role` 为 `"user"`。

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `host` / `port` | 必填 / `389` | LDAP 服务端地址与端口（LDAPS 通常为 `636`） |
| `use_ssl` / `use_starttls` | `false` / `false` | 是否启用 LDAPS 或 StartTLS |
| `bind_dn` / `bind_password` | 可选 | 搜索绑定使用的服务凭据（`bind_password` 支持 `${ENV_VAR}`） |
| `base_dn` / `user_search_base` | 必填 / `base_dn` | 搜索根 DN 与可选用户搜索根 DN |
| `user_search_filter` | `(uid=%s)` | 按登录用户名匹配用户的过滤器 |
| `username_attribute` / `email_attribute` / `name_attribute` | `uid` / `mail` / `cn` | 目录属性字段名 |
| `user_dn_pattern` | 可选 | 直接绑定使用的用户 DN 模板 |

### LDAP 客户端与 CLI 使用

HTTP 客户端使用 Basic Auth 提交凭据（`curl https://openviking.example.com/api/v1/fs/ls?uri=viking:// -u alice`）。`ov` CLI 在 `~/.openviking/ovcli.conf` 中配置：

```json
{
  "url": "https://openviking.example.com",
  "auth_mode": "ldap",
  "ldap_username": "alice",
  "ldap_password": "your-ldap-password"
}
```

以上四个字段均为必填（缺少 `ldap_password` 时 CLI 不会发送 Basic Auth）。可通过 `OPENVIKING_CLI_CONFIG_FILE` 指定其他完整配置文件；`ov` 不使用 `OPENVIKING_URL` 或 `OPENVIKING_ACCOUNT` 覆盖连接（`ov chat` 例外，它根据 `OPENVIKING_URL` 拼出 Bot 地址）。将 `auth_mode` 改为 `"api_key"` 或删除该字段即可切回 API Key 模式。

**安全建议：** 仅允许当前用户读取 `ovcli.conf`（文件内含明文 LDAP 密码，切勿提交到仓库或写入共享日志），生产环境务必启用 HTTPS，遵循最小权限并定期轮换密码。

### OIDC 与 LDAP 常见排障

| 现象 | 排查要点 |
| --- | --- |
| `oidc_issuer_configured` / 无法获取 JWKS | 检查 `https://` 协议、`{issuer}/.well-known/openid-configuration` 连通性与防火墙，或显式配置 `jwks_uri` |
| OIDC 令牌校验失败 | 检查令牌格式、`iss` 是否完全匹配（含末尾 `/`）、令牌是否过期以及映射后的 ID 字符规则 |
| LDAP 连接或 Bind 失败 | 检查 `host`、`port`（LDAPS 用 `636`、LDAP/StartTLS 用 `389`）、`bind_dn`/`bind_password`，可用 `ldapsearch` 验证 |
| LDAP 找不到用户或 CLI 报错 | 检查 `base_dn` 与 `user_search_filter`；运行 `ov config validate` 与 `RUST_LOG=debug ov ls viking://`，并核对 LDAP 组到角色的映射 |

## Dev 模式

当 `auth_mode` 设为 `"dev"`（或未配置 `root_api_key` 时自动推导）时，认证关闭：所有请求均以 `ROOT` 身份处理，未传身份请求头时 `account` 与 `user` 默认为 `default`。

```json
{
  "server": {
    "auth_mode": "dev",
    "host": "127.0.0.1",
    "port": 1933
  }
}
```

`dev` 模式**仅允许绑定本地回环地址**（`127.0.0.1`、`localhost`、`::1`）。若 `host` 配置为 `0.0.0.0` 等非回环地址，服务端会拒绝启动。监听网络地址前，请先配置 `api_key`、`oidc`、`ldap` 或受保护的 `trusted` 模式。

## 自定义认证插件

服务端采用插件化认证架构，每种 `auth_mode` 对应一个 `AuthPlugin` 实现。内置插件（`dev`、`api_key`、`trusted`、`oidc`、`ldap`）自动注册；第三方插件可继承 `openviking.server.auth.plugin.AuthPlugin` 并在启动前注册。

| `AuthPlugin` 方法 | 用途 |
| --- | --- |
| `resolve_identity(request, api_key, x_openviking_account, x_openviking_user)` | 将请求凭据解析为 `ResolvedIdentity` |
| `validate_config(config)` | 启动时校验 `ServerConfig`（致命错误应调用 `sys.exit(1)`） |
| `initialize(app, service, config)` | 在 `app.state` 初始化运行时状态（如 `APIKeyManager`） |
| `get_request_context_checks(path, identity)` | 可选的认证后路径/身份校验 |
| `can_skip_api_key_for_bot_proxy()` | Bot 代理是否可跳过 API Key 校验（如 `dev` 模式） |

```python
from openviking.server.auth.plugin import AuthPlugin
from openviking.server.auth.registry import register_auth_plugin
from openviking.server.identity import ResolvedIdentity, Role

@register_auth_plugin
class CustomAuthPlugin(AuthPlugin):
    auth_mode = "custom"

    async def resolve_identity(self, request, *, api_key=None, x_openviking_account=None, x_openviking_user=None):
        return ResolvedIdentity(role=Role.USER, account_id="...", user_id="...")

    def validate_config(self, config):
        pass

    async def initialize(self, app, service, config):
        pass
```

随后在 `ov.conf` 的 `server` 下设置 `"auth_mode": "custom"`。

**自定义角色：** 可通过显式允许表动态注册角色（`Role.register("reviewer")` 仅接受自身角色令牌；`Role.register("operator", allowed_token_roles={Role.ADMIN, Role.USER})` 扩大允许范围）。降权检查基于允许表而不再比较数值 `rank`（仅为调用兼容保留），因此自定义角色不会继承 `ADMIN` 权限，路由必须在 `require_role()` / `require_auth_role()` 中显式声明该角色。

## 相关文档

- [Admin API](../api/08-admin.md) — 账号、用户、角色、密钥与用户组完整接口
- [服务端配置](../configuration/01-server.md) — `ov.conf` 完整配置项
- [客户端配置](../configuration/02-client.md) — `ovcli.conf` 与 SDK 连接配置
- [多租户](../concepts/11-multi-tenant.md) — 账号、用户与共享边界
- [资源访问控制（ACL）](../concepts/15-acl.md) — 账号内资源权限
- [服务部署](03-deployment.md) — 服务端部署说明
- [API 概览](../api/01-overview.md) — 请求头、响应结构与 SDK 初始化
