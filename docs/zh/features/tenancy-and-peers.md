---
description: 使用账号（Account）、用户（User）、角色与 Peer 作用域在多团队和多协作对象之间隔离资料、会话与记忆。
---

# 租户、用户与 Peer 隔离

OpenViking 原生按 **账号（Account）→ 用户（User）→ Peer** 三层划分数据边界，既支持多团队共享同一套服务部署，也支持同一用户在面对不同协作对象或子 Agent 时隔离记忆与资料。

服务端认证模式（API Key、OIDC、LDAP、Trusted）配置见[身份认证配置](../operate/security/authentication.md)；账号内目录共享授权见[访问控制与知识共享](access-control.md)；隔离架构细节见[多租户与访问控制](../concepts/multi-tenant-and-access.md)。

## 三层隔离与角色模型

<TenantHierarchyDiagram />

| 概念 | 作用域 | 隔离方式与典型路径 |
| --- | --- | --- |
| **账号（Account）** | 团队或业务租户 | 严格逻辑隔离；不同账号可使用相同 `viking://resources/...` 路径而互不可见 |
| **用户（User）** | 账号内的数据所有者 | 个人空间位于 `viking://user/<user>/`（别名 `viking://~/`），含 `memories/`、`resources/`、`skills/`、`peers/`、`sessions/` |
| **Peer** | 当前用户下的稳定协作对象 | 位于 `viking://user/<user>/peers/<peer_id>/`（别名 `viking://~/peers/<peer_id>/`），不创建独立用户或凭据 |

| 角色 | 作用范围 | 权限 |
| --- | --- | --- |
| `ROOT` | 平台级 | 账号生命周期管理与系统运维操作；`api_key` 模式下不可访问租户数据 API |
| `ADMIN` | 所属账号 | 个人空间、本账号用户与用户组管理、共享区 `viking://resources/` 隐式管理权 |
| `USER` | 所属账号 | 个人空间与经 ACL 授权的共享资源 |
| `GLOBAL` | 所属账号 | 仅由 `ROOT` 创建、轮换与销毁的账号级数据面身份（不可与其他角色互转） |

## 创建账号、用户与用户组

开启服务端认证后（见[身份认证配置](../operate/security/authentication.md)），平台管理员通过 Root Key 创建团队账号及首个 `ADMIN`，再由团队管理员注册普通成员与用户组：

```bash
# 平台管理员（ROOT）创建账号 acme 与首个管理员 team-admin
ov --sudo admin create-account acme --admin team-admin

# 团队管理员（ADMIN）注册普通用户并创建用户组
ov admin register-user acme alice --role user
ov admin register-user acme bob --role user
ov admin create-group acme eng
ov admin add-group-member acme eng alice
```

切换不同身份连接后验证隔离效果：

```bash
ov config switch acme-alice
ov health -o json       # 核对 account_id=acme, user_id=alice, role=user
ov ls viking://~/       # 展开为 viking://user/alice/
```

隔离效果：
- `alice` 无法访问 `viking://user/bob/...`，也看不到其他账号（如 `beta`）的 `viking://resources/...`。
- ACL 用户组成员在服务端按次实时解析到 `RequestContext.group_ids`，增减成员无需重签 API Key。

## 用户下的 Peer 作用域隔离

**Peer** 适合在同一用户空间内区分多个稳定的协作对象（例如群聊中的不同同事、外部客户或特定评审 Agent）。`peer_id` 应保持为不含 `/` 的稳定单段标识。

### 1. 请求级视图限定（`actor_peer_id`）

通过 `--actor-peer-id`（或 SDK / HTTP 对应参数）可将本次请求的 Peer 视图严格限定到单个对象：

```bash
ov --actor-peer-id review-agent ls viking://~/peers
ov --actor-peer-id review-agent find "评审建议使用什么格式？" \
  --uri viking://~/peers/review-agent/resources
```

限定后，该请求访问 `viking://~/peers/` 下其他 Peer 路径会被直接拒绝；用户自身记忆与获授权的共享资料仍按原权限可见。

### 2. 消息级 Peer 记忆提取（`peer_id`）

在会话策略中开启 `peer` 记忆提取，并在追加消息时标记 `--peer-id`，即可将对话中的偏好与事实定向沉淀到 `viking://~/peers/<peer_id>/memories/`：

```bash
curl -sS -X POST "$OV_URL/api/v1/sessions" \
  -H "X-API-Key: $ALICE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"session_id":"peer-review-a","auto_commit_policy":null,"memory_policy":{"self":{"enabled":false},"peer":{"enabled":true},"memory_types":["preferences"]}}'

ov session add-message peer-review-a --role user --peer-id review-agent \
  --content "评审建议请按问题、影响、建议三列表格整理。"
ov session commit peer-review-a
```

> **安全边界**：Peer 用于同一用户下的逻辑分组与受控视图。面向外部参与者时，必须由可信后端或网关强制注入 `actor_peer_id`——持有完整 User Key 的客户端可以省略或改写该参数；如需不可绕过的强隔离，请分配独立 User。

## 相关文档

- [记忆与会话](memory-and-sessions.md) — User 与 Peer 记忆提取、召回与审计
- [访问控制与知识共享](access-control.md) — 账号内共享目录 ACL 与用户组授权
- [身份认证配置](../operate/security/authentication.md) — 启用 API Key、OIDC、LDAP 与 Trusted 模式
- [多租户与访问控制](../concepts/multi-tenant-and-access.md) — 身份解析、路径重写与继承模型
- [管理 API](../reference/api/admin.md) — 账号、用户、用户组与密钥轮换接口
