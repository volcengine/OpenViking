---
description: 理解 OpenViking 的多租户身份模型（账号、用户、Peer 与角色）、认证模式以及层次化资源访问控制（ACL）。
---

# 多租户与访问控制

单个 OpenViking Server 通过账号（`account`）与用户（`user`）两层身份边界隔离与共享数据，并在 `viking://resources/` 共享区提供可选的**资源访问控制（ACL）**，满足多团队隔离与团队内精细授权需求。

## 身份模型与角色

### 身份层级

- **`account_id`（租户边界）**：最外层隔离单元，对应工作区、团队或客户。不同账号之间的全部数据（`resources`、`user`、`agent`、`sessions`）默认严格隔离，底层存储路径自动带有 `/local/{account_id}/...` 前缀。
- **`user_id`（用户边界）**：账号内的用户隔离边界，隔离记忆、私有资源、私有技能与会话。即便是 `ADMIN`，调用数据接口时也只能访问自己的用户空间。
- **`peer_id`（用户内子范围）**：标识当前用户下的交互对象（`viking://user/{user_id}/peers/{peer_id}/...`），绝不创建新租户也不改变用户身份。设置 `X-OpenViking-Actor-Peer: <peer_id>`（或 SDK/CLI 的 `actor_peer_id`）可将 `peers/` 目录的文件操作与检索限定到该单个 Peer，但不改变用户自有记忆、私有/共享资源、技能与会话归属。身份路径段须为合法的单段标识（如 `web-visitor-alice`）。

### 角色

| 角色 | 作用域 | 核心权限 |
| --- | --- | --- |
| `ROOT` | 全局 | 创建/删除账号、管理用户与系统运维；在 `api_key` 模式下未绑定租户用户，**不能**调用租户级数据 API |
| `ADMIN` | 单个账号 | 管理本账号内的用户与密钥；对 `viking://resources/...` 隐式拥有 `manage`；以自身用户身份调用数据 API |
| `USER` | 单个账号 | 访问本人 user/peer/session 数据及本账号内被授权的共享资源与共享技能 |

## 认证模式

| 模式 | 配置 | 身份来源 | 说明 |
| --- | --- | --- | --- |
| `api_key` | `server.auth_mode = "api_key"` + `root_api_key` | Root Key 或 User/Admin Key | 服务端直接从密钥解析出 `account_id`、`user_id` 与角色；该模式下不要传递 `X-OpenViking-Account` / `X-OpenViking-User` |
| `trusted` | `server.auth_mode = "trusted"` | 上游受信网关注入 `X-OpenViking-Account` 与 `X-OpenViking-User` | 配置并校验通过 `root_api_key` 时，上游可通过 `X-OpenViking-Role` 声明 `user` 或 `admin` 角色；声明 `X-OpenViking-Role: root` 会被拒绝 |
| 开发模式 | `auth_mode = "api_key"` 且未设 `root_api_key` | 固定为 `default/default`（`ROOT`） | 仅允许绑定 localhost，**不能**当作正式单租户生产模式 |

### 常见集成选型

| 场景 | 推荐模式 |
| --- | --- |
| 单实例绑定单一用户（如 OpenClaw 插件） | User API Key（由服务端从密钥解析出身份，可选配置 `peer_prefix` 作为运行时标签） |
| 多用户网关或机器人服务（如 VikingBot） | 按用户配置独立连接（`api_key_type: "user"`）或由受信入口走 `trusted` 身份透传（`api_key_type: "root"`） |
| 上游统一认证 / API 网关 | `trusted` 模式并由网关注入身份头 |
| 本机单人快速体验 | 本机开发模式 |

共享同一个 User Key 的多名聊天参与者仍属于同一个 OpenViking 用户；`actor_peer_id` 只限定 `peers/` 目录的访问范围，不会将该用户的个人记忆或共享资源按参与者彼此隔离。

## 共享与隔离边界

<TenantHierarchyDiagram />

| 数据空间 | 跨账号共享 | 账号内共享 | 默认隔离边界 |
| --- | --- | --- | --- |
| 共享资源（`viking://resources`） | 否 | 默认共享，可通过 ACL 收紧 | 账号 / ACL |
| 用户资源（`viking://user/{user_id}/resources`） | 否 | 否（需移入 `viking://resources` 才能共享） | 用户 |
| Peer 资源（`viking://user/{user_id}/peers/{peer_id}/resources`） | 否 | 否 | 用户 / Peer |
| 记忆（`~/memories`、`peers/.../memories`） | 否 | 否 | 用户 / Peer |
| 私有技能（`viking://user/{user_id}/skills`） | 否 | 否 | 用户 |
| 共享技能（`viking://agent/skills`） | 否 | 是（受权限约束） | 账号 |
| 会话（`viking://user/{user_id}/sessions`） | 否 | 否 | 用户 / 会话 |

文件系统操作与语义检索共享同一套租户、属主、Actor Peer 与 ACL 过滤规则，保证 **“能搜到什么”与“能读到什么”始终一致**。

## 资源访问控制（ACL）

ACL 采用协作文档式继承模型，用于在单个账号内按目录或文件授权。ACL 永远不跨越账号边界，且**仅作用于 `viking://resources/...`**（私有目录 `viking://user/{user_id}/resources/...` 不接受 ACL）。

### 账号开关、根规则与隐式管理权

- **账号总开关（`acl.enabled`）**：默认关闭。关闭时不执行 ACL 鉴权和检索过滤，但索引写入仍按规则维护 ACL 元数据，后续开启无需迁移历史数据。
- **不可变根规则**：`viking://resources` 固定为 `user:* = manage`，子节点默认继承直至遇到 `restricted` 边界。
- **隐式管理权**：账号的 `ADMIN` 对所有 `viking://resources/...` 隐式拥有 `manage` 权限（不写入 ACL 条目，也无法被撤销），确保权限配置失误时始终能够由管理员恢复。

### 授权主体（Principal）与权限级别

| 授权主体（Principal） | 含义 |
| --- | --- |
| `user:{user_id}` | 当前账号内的特定用户 |
| `group:{group_id}` | 调用方声明的账号内用户组 ID（非嵌套分组；成员变动在下次请求传入 `RequestContext.group_ids` 时即时生效，无需重写存量记录） |
| `user:*` | 当前账号内任意用户（不支持 `group:*`） |

权限级别逐级包含（索引中编码为 `{mask}:{principal}`）：

| 级别 | 位掩码 | 允许操作 |
| --- | --- | --- |
| `read` | `1` | `read`、`stat`、`ls`、`tree`、`find`、`search`、`grep`、`glob` |
| `write` | `3` | 包含 `read` + 写入、创建、`mkdir`、修改 tags |
| `manage` | `7` | 包含 `write` + 删除/移动文件或目录、管理 ACL |

写入请求鉴权通过后，其派生的异步解析与语义任务会保留原调用者的用户组身份，并仅在系统内部维护派生语义文件时显式绕过 ACL 检查，而不会将调用者提权为 `ADMIN`。

### 继承规则与 `acl_mode`

每个共享资源节点的有效权限由下式决定：

```text
effective(node) = direct(node) + (acl_mode(node) == "restricted" ? empty : inherited(node))
```

| `acl_mode` | 行为语义 |
| --- | --- |
| `none` | 尚未写入显式 ACL 字段；开启 `acl.enabled` 后按根目录的默认规则继承计算 |
| `inherit` | 合并当前节点直接授权与父节点有效权限 |
| `restricted` | 仅应用直接授权；但仍后台保留并持续刷新 `inherited(node)`，退出 `restricted` 时立即恢复最新父级权限 |

核心继承约束：

- 后代节点继承的是父节点的**有效权限**，无法绕过中间节点的 `restricted` 边界。
- 拥有 `manage` 权限的用户可在 `inherit` 与 `restricted` 间切换，但不能设置 `none` 绕过父级权限。
- 创建内容不会自动赋予创建者额外权限；未显式传入 ACL 时，新节点的直接授权为空，仅继承父目录有效权限。
- 复制与移动**不携带源 ACL**：已有目标保留原 ACL，新建目标继承目标父目录 ACL，移入个人私有区则清空 ACL。

### 文件操作与检索过滤

- **子树校验与逐项校验**：删除或移动目录只需验证该目录本身的 `manage` 权限（覆盖整棵子树，包括其中的 `restricted` 子节点）。`copy` 会先检查源目录下是否存在调用者无权读取的节点，若存在则拒绝整个复制操作。`ls`、`tree` 与批量列举则会逐项核验有效 ACL，因为开放目录下可能嵌套受限子目录；目录的 `stat.count` 仅统计当前用户可见的记录。
- **索引原生标量过滤**：ACL 字段（`acl_mode`、`acl_direct_grants`、`acl_inherited_grants`，空列表编码为 `["none"]`）直接存储在上下文向量集合中，无需维护独立的 ACL 集合。重新向量化与普通内容覆盖写均会保留已有的直接授权。
- **支持深层定向共享检索**：检索参数 `target_uri` 仅用于限定搜索范围；即使调用者没有中间目录的读取权限，依然可以搜到深层单独授权给自己的文件。
- **最终一致性**：ACL 随索引更新，每次读取基于索引返回的单份快照生效，不跨副本阻塞，不保证强一致。

## 相关文档

- [Viking URI](viking-uri.md) — 账号、用户、Peer 与共享区规范路径
- [身份认证指南](../operate/security/authentication.md) — 配置 `api_key`、`trusted` 模式、账号与密钥管理
- [租户、用户与 Peer 隔离](../features/tenancy-and-peers.md) — 管理账号、用户、角色与 Peer 作用域
- [访问控制指南](../features/access-control.md) — 管理用户组、目录授权与受限边界
- [管理与 ACL API](../reference/api/acl.md) — HTTP、SDK 与 CLI 完整接口
- [安全与隐私](security-and-privacy.md) — 多租户下的静态加密与隐私脱敏机制
