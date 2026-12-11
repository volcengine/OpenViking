---
description: 理解 OpenViking 的多租户身份模型（Account、User、Peer 与角色）、认证模式以及层次化资源访问控制（ACL）。
---

# 多租户与访问控制

单个 OpenViking Server 通过 `account` 与 `user` 两层身份边界隔离与共享数据，并在 `viking://resources/` 共享区提供可选的**资源访问控制（ACL）**，满足多团队隔离与团队内精细授权需求。

## 身份模型与角色

### 身份层级

- **`account_id`（租户边界）**：最外层隔离单元，对应工作区、团队或客户。不同 account 之间的全部数据（`resources`、`user`、`agent`、`sessions`）默认严格隔离，底层存储路径自动带有 `/local/{account_id}/...` 前缀。
- **`user_id`（用户边界）**：account 内的用户隔离边界，隔离记忆、私有资源、私有技能与会话。即便是 `ADMIN`，调用数据接口时也只能访问自己的用户空间。
- **`peer_id`（用户内子范围）**：标识当前用户下的交互对象（`viking://user/{user_id}/peers/{peer_id}/...`），绝不创建新租户也不改变用户身份。设置 `X-OpenViking-Actor-Peer: <peer_id>`（或 SDK/CLI 的 `actor_peer_id`）可将 `peers/` 目录的文件操作与检索限定到该单个 Peer，但不改变用户自有记忆、私有/共享资源、技能与会话归属。身份路径段须为安全单段标识（如 `web-visitor-alice`）。

### 角色

| 角色 | 作用域 | 核心权限 |
| --- | --- | --- |
| `ROOT` | 全局 | 创建/删除 account、管理用户与系统运维；在 `api_key` 模式下未绑定租户用户，**不能**调用租户级数据 API |
| `ADMIN` | 单个 account | 管理本账号内的用户与密钥；对 `viking://resources/...` 隐式拥有 `manage`；以自身用户身份调用数据 API |
| `USER` | 单个 account | 访问本人 user/peer/session 数据及本账号内被授权的共享资源与共享技能 |

## 认证模式

| 模式 | 配置 | 身份来源 | 说明 |
| --- | --- | --- | --- |
| `api_key` | `server.auth_mode = "api_key"` + `root_api_key` | Root Key 或 User/Admin Key | 服务端从密钥反解 `account_id`、`user_id` 与角色；该模式下不要传递 `X-OpenViking-Account` / `X-OpenViking-User` |
| `trusted` | `server.auth_mode = "trusted"` | 上游受信网关注入 `X-OpenViking-Account` 与 `X-OpenViking-User` | 已配置且匹配 `root_api_key` 时，上游可断言 `X-OpenViking-Role: user` 或 `admin`；`X-OpenViking-Role: root` 会被拒绝 |
| 开发模式 | `auth_mode = "api_key"` 且未设 `root_api_key` | 固定为 `default/default`（`ROOT`） | 仅允许绑定 localhost，**不能**当作正式单租户生产模式 |

### 常见集成选型

| 场景 | 推荐模式 |
| --- | --- |
| 单实例绑定单一用户（如 OpenClaw 插件） | User API Key（服务端从密钥反解身份，可选 `peer_prefix` 做运行时标签） |
| 多用户网关或机器人服务（如 VikingBot） | 按用户配置独立连接（`api_key_type: "user"`）或由受信入口走 `trusted` 身份透传（`api_key_type: "root"`） |
| 上游统一认证 / API 网关 | `trusted` 模式并由网关注入身份头 |
| 本机单人快速体验 | 本机开发模式 |

共享同一个 User Key 的多名聊天参与者仍处于同一 OpenViking 用户边界内；`actor_peer_id` 仅限制 `peers` 集合视图，不会将该用户的个人记忆或共享资源变成逐参与者隔离。

## 共享与隔离边界

| 数据空间 | 跨 account 共享 | account 内共享 | 默认隔离边界 |
| --- | --- | --- | --- |
| 共享资源（`viking://resources`） | 否 | 默认共享，可通过 ACL 收紧 | account / ACL |
| 用户资源（`viking://user/{user_id}/resources`） | 否 | 否（需移入 `viking://resources` 才能共享） | user |
| Peer 资源（`viking://user/{user_id}/peers/{peer_id}/resources`） | 否 | 否 | user / peer |
| 记忆（`~/memories`、`peers/.../memories`） | 否 | 否 | user / peer |
| 私有技能（`viking://user/{user_id}/skills`） | 否 | 否 | user |
| 共享技能（`viking://agent/skills`） | 否 | 是（受权限约束） | account |
| 会话（`viking://user/{user_id}/sessions`） | 否 | 否 | user / session |

文件系统操作与语义检索共享同一套租户、属主、Actor Peer 与 ACL 过滤规则，保证**“能搜到什么”与“能读到什么”始终一致**。

## 资源访问控制（ACL）

ACL 采用协作文档式继承模型，用于在单个 account 内按目录或文件授权。ACL 永远不跨越 account 边界，且**仅作用于 `viking://resources/...`**（私有目录 `viking://user/{user_id}/resources/...` 不接受 ACL）。

### 账号开关、根规则与隐式管理权

- **账号总开关（`acl.enabled`）**：默认关闭。关闭时不执行 ACL 鉴权和检索过滤，但索引写入仍按规则维护 ACL 元数据，后续开启无需迁移历史数据。
- **不可变根规则**：`viking://resources` 固定为 `user:* = manage`，子节点默认继承直至遇到 `restricted` 边界。
- **隐式管理权**：account `ADMIN` 对所有 `viking://resources/...` 隐式拥有 `manage`（不写入 ACL 条目且无法被撤销），确保权限总有恢复兜底。

### Principal 与权限级别

| Principal | 含义 |
| --- | --- |
| `user:{user_id}` | 当前 account 内的特定用户 |
| `group:{group_id}` | 调用方声明的账号内平铺用户组 ID（成员变动在下次请求构建 `RequestContext.group_ids` 时生效，不重写存量记录） |
| `user:*` | 当前 account 内任意用户（不支持 `group:*`） |

权限级别逐级包含（索引中编码为 `{mask}:{principal}`）：

| 级别 | 位掩码 | 允许操作 |
| --- | --- | --- |
| `read` | `1` | `read`、`stat`、`ls`、`tree`、`find`、`search`、`grep`、`glob` |
| `write` | `3` | 包含 `read` + 写入、创建、`mkdir`、修改 tags |
| `manage` | `7` | 包含 `write` + 删除/移动文件或目录、管理 ACL |

鉴权通过后的写入所派生的异步解析和语义任务会保留原调用者的 group 身份，并在派生语义维护中使用显式内部 ACL bypass，不会将调用者提权为 `ADMIN`。

### 继承规则与 `acl_mode`

每个共享资源节点的有效权限由下式决定：

```text
effective(node) = direct(node) + (acl_mode(node) == "restricted" ? empty : inherited(node))
```

| `acl_mode` | 行为语义 |
| --- | --- |
| `none` | 尚未物化 ACL 字段；开启 `acl.enabled` 后按根目录默认继承计算 |
| `inherit` | 合并当前节点直接授权与父节点有效权限 |
| `restricted` | 仅应用直接授权；但仍后台保留并持续刷新 `inherited(node)`，退出 `restricted` 时立即恢复最新父级权限 |

核心继承约束：

- 后代节点继承的是父节点的**有效权限**，无法绕过中间节点的 `restricted` 边界。
- 拥有 `manage` 权限的用户可在 `inherit` 与 `restricted` 间切换，但不能设置 `none` 绕过父级权限。
- 创建内容不会自动赋予创建者额外权限；未显式传入 ACL 时，新节点的直接授权为空，仅继承父目录有效权限。
- 复制与移动**不携带源 ACL**：已有目标保留原 ACL，新建目标继承目标父目录 ACL，移入个人私有区则清空 ACL。

### 文件操作与检索过滤

- **子树与逐项校验**：删除或移动目录只需该目录的 `manage`（覆盖整棵子树，包括其中的 `restricted` 后代）。`copy` 会先检查源目录内是否存在不可读节点并据此整次拒绝。`ls`、`tree` 与批量列举会逐项核验有效 ACL，因为开放目录下可能嵌套受限子目录；目录 `stat.count` 仅统计当前用户可见记录。
- **索引原生标量过滤**：ACL 字段（`acl_mode`、`acl_direct_grants`、`acl_inherited_grants`，空列表存为 `["none"]`）直接存在 context 向量集合中，不维护独立 ACL 集合。重新向量化与普通覆盖写不会重置已有直接 ACL。
- **深层共享可发现**：检索的 `target_uri` 仅限定搜索范围，即使调用者无权读取中间目录，仍可检索到深层单独授权给自己的文件。
- **最终一致性**：ACL 随索引更新，每次读取基于索引返回的单份快照生效，不跨副本阻塞，不保证强一致。

## 相关文档

- [Viking URI](viking-uri.md) — 账号、用户、Peer 与共享区规范路径
- [身份认证指南](../operate/security/authentication.md) — 配置 `api_key`、`trusted` 模式、账号与密钥管理
- [访问控制指南](../operate/security/access-control.md) — 管理用户组、目录授权与受限边界
- [管理与 ACL API](../reference/api/admin-and-acl.md) — HTTP、SDK 与 CLI 完整接口
- [安全与隐私](security-and-privacy.md) — 多租户下的静态加密与隐私脱敏机制
