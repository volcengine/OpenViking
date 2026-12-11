---
description: 配置 OpenViking 认证模式（API Key、OIDC、LDAP、Trusted、Dev），管理 Account、User、角色与 Peer 范围，或注册自定义认证插件。
---

# 身份认证与租户管理

OpenViking Server 负责验证调用方凭据，并将每个请求解析为租户身份（`account_id`、`user_id`、`role`）。大多数自建部署推荐使用 API Key 模式；已有企业 SSO 或目录服务时可选 OIDC / LDAP；位于可信网关之后时可选 Trusted 模式。

## 认证模式总览

| 模式 | `server.auth_mode` | 身份来源 | 适用场景 |
| --- | --- | --- | --- |
| **API Key** | `api_key` | Root Key + 三段式 User/Admin Key | 标准自建多租户部署 |
| **OIDC** | `oidc` | 外部身份提供方签发的 JWT（Okta、Auth0、Keycloak、Azure AD） | 企业 SSO 集成 |
| **LDAP** | `ldap` | 企业 LDAP / Active Directory（Basic Auth） | 现有企业用户目录 |
| **Trusted** | `trusted` | `X-OpenViking-Account` / `X-OpenViking-User` + `root_api_key` | 位于受信任网关或内网边界之后 |
| **Dev** | `dev` | 无认证（固定为 `ROOT`、`default`/`default`） | 仅限本机回环开发 |

未显式设置 `server.auth_mode` 时，配置非空 `root_api_key` 会自动启用 `api_key`，未配置则进入 `dev`。将 `root_api_key` 设为 `""` 属于无效配置。`dev` 模式仅允许监听回环地址（`127.0.0.1`、`localhost`、`::1`），绑定其他地址会拒绝启动。

所有模式下匿名 `GET /health` 均无需凭据；若请求携带凭据或完整 Trusted 身份头，则会触发认证检查。

## 角色与租户边界

| 概念 | 作用域 | 隔离方式与能力 |
| --- | --- | --- |
| **Account** | 团队或租户空间 | 严格逻辑隔离；不同 Account 可使用相同的 `viking://resources/...` 路径而互不可见 |
| **User** | Account 内的数据所有者 | 个人空间位于 `viking://user/<user>/`（别名 `viking://~/`），含 `memories/`、`resources/`、`skills/`、`peers/`、`sessions/` |
| **Peer** | 当前用户下的稳定交互对象 | 位于 `viking://user/<user>/peers/<peer_id>/`，不会创建独立 User 或签发凭据 |

| 角色 | 范围 | 权限 |
| --- | --- | --- |
| `ROOT` | 平台级 | 账号管理与部分系统操作；`api_key` 模式下不可访问租户数据 API |
| `ADMIN` | 所属 Account | 个人空间、本 Account 成员与用户组管理、共享目录 `viking://resources/` 隐式管理权 |
| `USER` | 所属 Account | 个人空间与经 ACL 授权的共享资料 |
| `GLOBAL` | 所属 Account | 仅由 `ROOT` 创建、轮换和销毁的账号级数据面身份（不可与其他角色互转） |

完整多租户模型与 ACL 继承规则见[多租户与访问控制概念](../../concepts/multi-tenant-and-access.md)。

## API Key 模式（推荐）

### 1. 启用 API Key 认证

生成强随机 Root Key 并合并至 `ov.conf`：

```bash
python3 -c 'import secrets; print("ovrk_" + secrets.token_hex(32))'
```

```json
{
  "server": {
    "host": "127.0.0.1",
    "auth_mode": "api_key",
    "root_api_key": "your-secret-root-key"
  }
}
```

重启 `openviking-server`。User/Admin Key 固定为三段式 `base64url(account).base64url(user).base64url(secret)`（格式不符一律返回 `401 Invalid API key`）。通过 Admin API 创建时可传入可选 `seed`，按 `sha256(user_id + "\0" + seed)` 派生可预测密钥（服务端仍与已存密钥或哈希比对校验）。

### 2. 创建 Account 与用户

平台管理员用 Root Key 创建 Account 及首个 `ADMIN`，随后由团队管理员注册普通用户（用户组、角色变更与密钥轮换见[管理与 ACL API](../../reference/api/admin-and-acl.md)）：

```bash
export OV_URL="http://127.0.0.1:1933"
read -r -s ROOT_KEY

# 创建团队 acme 及首个管理员 team-admin
curl -sS -X POST "$OV_URL/api/v1/admin/accounts" \
  -H "X-API-Key: $ROOT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"account_id":"acme","admin_user_id":"team-admin"}'
# 保存响应中的 result.user_key 并安全交付给 team-admin

unset ROOT_KEY
```

团队管理员用 `ov config` 保存 `acme-admin` 连接后注册普通用户：

```bash
ov admin register-user acme alice --role user
ov admin register-user acme bob --role user
```

将各自的 `user_key` 交付对应成员。在 `api_key` 模式下，服务端严格从 Key 解析 `account`、`user` 和 `role`——不接受 `X-OpenViking-Account` / `X-OpenViking-User` 覆盖身份，`ADMIN` 的日常数据访问也以其自身 User 身份执行。ACL 用户组成员由服务端在每次请求时从组注册表解析到 `RequestContext.group_ids`，调整成员无需重签 Key。

### 3. 客户端调用与 `--sudo`

支持通过 `X-API-Key: <user-key>` 或 `Authorization: Bearer <user-key>` 传参，或在 `~/.openviking/ovcli.conf` 中同时配置普通 Key 与 Root Key：

```json
{
  "url": "http://127.0.0.1:1933",
  "api_key": "<user-key>",
  "root_api_key": "<root-key>"
}
```

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(url="http://127.0.0.1:1933", api_key="<user-key>")
```

核对当前身份与隔离效果：

```bash
ov config switch acme-alice
ov health -o json                         # 确认 account_id=acme, user_id=alice, role=user
ov ls viking://~/                         # 解析到 viking://user/alice/
ov --sudo admin list-accounts             # 使用 root_api_key（仅支持 admin、system、reindex）
```

Alice 无法读取 `viking://user/bob/...`，其他 Account（如 `beta`）也无法访问 `acme` 的 `viking://resources/...`。

## 用户下的 Peer 范围隔离

Peer 用于在同一用户空间内组织特定协作对象（如 `review-agent`）的资料与记忆（`viking://user/alice/peers/review-agent/`）。`peer_id` 应保持为不含 `/` 的稳定单段标识。

- **请求级视图限定（`actor_peer_id`）：** 将本次请求可访问的 Peer 集合限制到指定对象（访问其他 Peer 将被拒绝；用户自身记忆与共享资料仍按原权限可见）：
  ```bash
  ov --actor-peer-id review-agent ls viking://~/peers
  ov --actor-peer-id review-agent find "评审建议使用什么格式？" --uri viking://~/peers/review-agent/resources
  ```
- **消息级 Peer 记忆（`peer_id`）：** 创建启用 Peer 提取策略的会话，并在写入消息时附带 `--peer-id`：
  ```bash
  curl -sS -X POST "$OV_URL/api/v1/sessions" \
    -H "X-API-Key: $ALICE_KEY" \
    -H "Content-Type: application/json" \
    -d '{"session_id":"peer-review-a","auto_commit_policy":null,"memory_policy":{"self":{"enabled":false},"peer":{"enabled":true},"memory_types":["preferences"]}}'

  ov session add-message peer-review-a --role user --peer-id review-agent \
    --content "评审建议请按问题、影响、建议三列表格整理。"
  ov session commit peer-review-a
  ```

面向外部参与者时，应由可信入口强制注入 `actor_peer_id`——持有 Alice 完整 User Key 的客户端可以省略或改写该参数；需要硬权限边界时应使用独立 User。

## OIDC 认证

先在服务端环境中安装可选认证依赖：

```bash
uv pip install "openviking[auth]"
```

在 `ov.conf` 中配置 `server.auth_mode: "oidc"`（`issuer` 必须与 JWT 中的 `iss` 完全一致，包括末尾 `/`；`jwks_uri` 默认自动发现）：

```json
{
  "server": {
    "auth_mode": "oidc",
    "oidc": {
      "issuer": "https://your-oidc-provider.com/",
      "client_id": "your-client-id",
      "audience": "openviking",
      "jwks_uri": "https://your-oidc-provider.com/.well-known/jwks.json",
      "token_location": "header",
      "token_header_name": "Authorization",
      "token_header_prefix": "Bearer ",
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

### 身份映射与严格 ID 校验

- `account_id.mode` 支持 `"organization"`（共享同一账号）或 `"team"`（按团队隔离）。高级来源支持 `"composite"`（拼接多个 claim 与字面量）、`"regex"` + `"regex_group"` 正则提取、以及 `"claims": ["username", "email", "sub"]` 多字段回退。切勿在 `user_id` 全部缺失时回退到共用用户。
- OpenViking 对映射结果**原样校验，不再自动替换非法字符**：ID 须非空、仅含 `a-zA-Z0-9_.@-`、不得为 `.` 或 `..`、最多含一个 `@`，且 `account_id` 不得以 `_` 开头；不符合规则返回 `401 UNAUTHENTICATED`。
- 若身份源的 `sub` 含特殊字符（如 Auth0 的 `auth0|123`），需让登录系统签发不可由用户编辑的专用 claim（如 `openviking_user_id: "u_1001"`）并映射该字段。变更映射结果会改变数据命名空间，系统不会自动迁移旧数据。

客户端携带 `Authorization: Bearer <token>` 请求服务端。

## LDAP 认证

需安装 `openviking[auth]`。推荐使用搜索绑定（Search Bind，配置服务 `bind_dn`）；直接绑定（Direct Bind）则配置 `user_dn_pattern`（如 `"uid=%s,ou=users,dc=example,dc=com"`）：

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

客户端使用 HTTP Basic Auth（`curl -u alice https://...`）。`ov` CLI 可在 `~/.openviking/ovcli.conf` 中配置（限制文件权限为 `0600` 并在生产环境启用 HTTPS）：

```json
{
  "url": "https://openviking.example.com",
  "auth_mode": "ldap",
  "ldap_username": "alice",
  "ldap_password": "your-ldap-password"
}
```

## Trusted 模式

Trusted 模式将终端用户认证委托给上游网关或反向代理。无论是否绑定 `127.0.0.1`，都**必须**配置非空 `server.root_api_key` 以验证受信任上游。

```json
{
  "server": {
    "auth_mode": "trusted",
    "root_api_key": "your-secret-root-key",
    "host": "127.0.0.1"
  }
}
```

Trusted 模式行为规则：

- 创建账号或用户**不会**生成个人 API Key；调用重置个人密钥返回 HTTP `412 FAILED_PRECONDITION`。
- 租户数据请求必须同时提供 `X-API-Key: <root_api_key>`、`X-OpenViking-Account` 和 `X-OpenViking-User`。
- 角色优先采用上游断言的 `X-OpenViking-Role: user|admin`（禁止 `root`），否则查询已注册用户的角色（未注册时默认为 `USER`）。
- `/api/v1/admin/*` 校验 `root_api_key` 后按 `ROOT` 授权；若同时携带 `X-OpenViking-Account` / `X-OpenViking-User`，必须与目标 URL 匹配。
- 数据面请求中出现的身份默认每 5 分钟异步批量注册到账号目录（不生成 Key、不覆盖现有角色与用户组）；设 `server.trusted_identity_flush_interval_seconds: 0` 可关闭。

客户端示例（`ovcli.conf` 与 `curl`）：

```json
{
  "url": "http://127.0.0.1:1933",
  "auth_mode": "trusted",
  "api_key": "your-secret-root-key",
  "account": "acme",
  "user": "alice"
}
```

```bash
curl http://127.0.0.1:1933/api/v1/fs/ls?uri=viking:// \
  -H "X-API-Key: your-secret-root-key" \
  -H "X-OpenViking-Account: acme" \
  -H "X-OpenViking-User: alice"
```

仅在受信任内网边界或身份注入网关之后使用 Trusted 模式。

## 自定义认证插件与角色

所有内置模式均基于 `AuthPlugin` 实现。如需对接其他身份源，可在启动前注册自定义插件：

```python
from openviking.server.auth.plugin import AuthPlugin
from openviking.server.auth.registry import register_auth_plugin
from openviking.server.identity import ResolvedIdentity, Role

@register_auth_plugin
class CustomAuthPlugin(AuthPlugin):
    auth_mode = "custom"

    async def resolve_identity(self, request, *, api_key=None, x_openviking_account=None, x_openviking_user=None):
        return ResolvedIdentity(role=Role.USER, account_id="acme", user_id="alice")

    def validate_config(self, config):
        pass

    async def initialize(self, app, service, config):
        pass
```

插件还可实现 `get_request_context_checks(path, identity)` 与 `can_skip_api_key_for_bot_proxy()`。动态注册自定义角色时通过显式允许表控制 token 降权（已不再按数值 rank 继承 `ADMIN` 权限）：

```python
Role.register("reviewer")
Role.register("operator", allowed_token_roles={Role.ADMIN, Role.USER})
```

## 故障排查

| 现象 | 原因与处理 |
| --- | --- |
| 监听 `0.0.0.0` 时拒绝启动 | `dev` 模式仅允许回环地址；请显式配置 `api_key`、`oidc`、`ldap` 或 `trusted` |
| Root Key 调用 `ls` / `find` / `sessions` 失败 | `api_key` 模式下 `ROOT` 未绑定租户用户；请改用 User 或 Admin Key |
| OIDC 返回 `401 UNAUTHENTICATED` | 核对 `issuer` 末尾 `/`、JWKS 连通性、Token 是否过期，以及映射后 ID 是否含非法字符（如 `\|`） |
| LDAP 连接/绑定失败或查不到用户 | 用 `ldapsearch` 验证端口（`636` LDAPS / `389` StartTLS）、`bind_dn`/`bind_password`、`base_dn` 与 `user_search_filter` |
| CLI 调试 | 执行 `ov config validate` 或 `RUST_LOG=debug ov ls viking://` |

## 相关文档

- [访问控制与知识共享](access-control.md)
- [MCP 客户端 OAuth 2.1](oauth.md)
- [加密与公网访问](encryption-and-proxy.md)
- [多租户与访问控制概念](../../concepts/multi-tenant-and-access.md)
- [管理与 ACL API 参考](../../reference/api/admin-and-acl.md)
