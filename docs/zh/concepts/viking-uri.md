---
description: 理解 Viking URI 语法、公开与内部作用域、个人目录别名（~）、目录结构、确定性文件 ID 与日历路径变量。
---

# Viking URI

OpenViking 中的所有文件与目录均通过 `viking://` URI 统一寻址。一致的 URI 规范让 Agent、CLI、SDK 和权限规则能够用同一套路径引用资源、记忆、技能与会话。

## 格式与作用域

```text
viking://{scope}/{path}
```

- **scheme**：固定为 `viking`
- **scope**：顶级命名空间（`resources`、`user`、`agent` 为公开作用域；`queue`、`temp`、`upload` 为内部作用域）
- **path**：作用域内的层级路径

| 作用域 | 用途 | 生命周期 | 可见性 |
| --- | --- | --- | --- |
| `resources` | 账号共享参考资源与客观知识 | 长期 | 账号全局（支持[资源 ACL](multi-tenant-and-access.md) 细化） |
| `user` | 用户私有的记忆、资源、技能、Peer 与会话 | 长期 / 会话周期 | 当前用户 |
| `agent` | 账号共享的技能与工具定义（`endpoints`、`payments` 为规划目录） | 长期 | 账号全局 |
| `queue`、`temp`、`upload` | 处理队列、解析临时空间与上传暂存 | 临时 | 仅内部使用 |

公开 API 与 CLI 操作接受 `resources`、`user`、`agent` 三个公开作用域以及根路径 `viking://`。内部作用域（`queue`、`temp`、`upload`）不能作为公开 URI 参数直接访问。

## 个人目录别名（`~`）

`~` 是由服务端解析的当前认证用户个人目录别名：`viking://~` 会展开为 `viking://user/{user_id}`，`viking://~/memories/note.md` 会展开为 `viking://user/{user_id}/memories/note.md`。

核心解析规则：

- **各接入入口通用**：REST API、`ov` CLI、SDK 和 MCP 中所有接受公开作用域 URI 的入口均支持。
- **仅在路径首段生效**：只有位于路径首段的 `~` 会被展开；`viking://resources/~/x` 和 `viking://user/alice/~/x` 中的 `~` 均按普通路径名处理。
- **输出与持久化始终使用规范 URI**：接口响应始终返回展开后的规范 URI，向量记录和 Watch 键等持久化数据也仅保存规范 URI。
- **依赖请求身份**：包括 `root` 在内的所有角色均使用当前请求的有效 `user_id` 展开；缺乏请求上下文的场景（内部存储路径、后台任务）会直接拒绝 `~` 而不会猜测用户。
- **取代已移除的旧版简写**：不再接受省略 `user_id` 的旧版路径（`viking://user/memories/...`、`resources`、`skills`、`peers`、`privacy`、`sessions`）及 `viking://session/{session_id}`。请求命中旧版简写时会在接口边界被拒绝，并提示改用 `viking://~/...`；`viking://user/` 本身表示所有用户空间的容器（使用 User Key 列出时仅可见自己的空间）。

`{user_id}` 和 `{peer_id}` 等身份路径段必须是合法的单段标识（如 `alice` 或 `web-visitor-alice`）。

## 规范目录结构

```text
viking://
├── resources/                          # 账号共享资源（支持 ACL）
│   └── {project}/
│       ├── .abstract.md                # L0 目录摘要
│       ├── .overview.md                # L1 目录概览
│       └── {files...}                  # L2 完整正文
│
├── user/
│   └── {user_id}/                      # 个人目录简写：viking://~/
│       ├── memories/                   # 用户记忆
│       │   ├── profile.md
│       │   ├── preferences/
│       │   ├── entities/
│       │   ├── events/
│       │   ├── cases/
│       │   ├── trajectories/
│       │   └── experiences/
│       ├── resources/                  # 用户私有资源
│       ├── skills/                     # 用户私有技能
│       ├── peers/
│       │   └── {peer_id}/
│       │       ├── memories/           # 针对特定 Peer 的记忆
│       │       └── resources/          # 归属该 Peer 的资源
│       └── sessions/
│           └── {session_id}/
│               ├── .abstract.md
│               ├── .overview.md
│               ├── .meta.json
│               ├── messages.jsonl
│               ├── tools/
│               └── history/
│
└── agent/                              # 账号共享能力目录（无 Agent ID 身份层）
    ├── skills/                         # 共享技能定义
    ├── tools/                          # 共享 MCP 工具定义
    ├── endpoints/                      # 规划中（A2A、ANP 等）
    └── payments/                       # 规划中（AP2 等）
```

### 命名空间边界

- **共享与私有资源**：`viking://resources/...` 为账号共享区，支持按目录或文件配置 [ACL](multi-tenant-and-access.md)；`viking://user/{user_id}/resources/...` 为个人私有区，需移动到共享区才能对外分享。
- **用户路径访问边界**：即使持有 `ADMIN` 密钥，也只能访问自己的 `viking://user/{user_id}/...`；`ROOT` 可跨用户读取，但 `api_key` 模式下 `ROOT` 密钥不能直接调用数据 API。
- **`agent` 共享语义**：`viking://agent/...` 是账号级公共目录，不包含 Agent ID 身份层，也不受 `actor_peer_id` 过滤，跨账号保持严格隔离；Peer 专属数据统一放在 `viking://user/{user_id}/peers/{peer_id}/...`。
- **资源与技能分离**：把 `SKILL.md` 作为普通文件上传到 `viking://resources/` 不会注册为技能，必须通过 Skill API 或 CLI 安装至 `viking://~/skills/` 或 `viking://agent/skills/`。

## 确定性文件 ID 与特殊文件

每个常规文件（L2）都会自动生成确定性 `id`（计算规则为 `md5(f"{account_id}:{uri}")`），作为向量索引记录的主键并在 `stat()` 中返回：

- 调用方可凭 `id` 直接关联对应的向量记录，无需额外查询。
- 移动或重命名文件会改变 `id`（URI 迁移时向量记录同步重建主键）。
- 目录不暴露单一 `id`，因为一个目录在 L0/L1 语义层可能对应多条记录。

目录中可能包含三类系统特殊文件：

| 特殊文件 | 用途 |
| --- | --- |
| `.abstract.md` | L0 目录摘要（默认正文上限 256 字符） |
| `.overview.md` | L1 目录概览（默认正文上限 4,000 字符） |
| `.meta.json` | 结构化元数据（例如会话元信息） |

## 服务端路径变量

Viking URI 支持 `{namespace:key}` 模板语法，由**服务端**在请求执行时动态渲染（CLI/SDK 原样透传）。内置的 `calendar` 命名空间适合按时间归档日志、邮件、日报和快照：

| 变量 | 说明 | 示例（`2026-05-07`） |
| --- | --- | --- |
| `{calendar:today}` | 当天日期路径 | `2026/05/07` |
| `{calendar:yesterday}` | 昨天日期路径 | `2026/05/06` |
| `{calendar:tomorrow}` | 明天日期路径 | `2026/05/08` |
| `{calendar:year}` | 四位年份 | `2026` |
| `{calendar:month}` | 补零月份 | `05` |
| `{calendar:day}` | 补零日期 | `07` |
| `{calendar:ym}` | 年/月 | `2026/05` |
| `{calendar:quarter}` | 季度（`Q1`–`Q4`） | `Q2` |
| `{calendar:yq}` | 年/季度 | `2026/Q2` |
| `{calendar:week}` | 补零 ISO 周数 | `19` |
| `{calendar:yw}` | 年/ISO 周 | `2026/w19` |

服务端渲染示例：

```text
viking://resources/emails/{calendar:today}/inbox      → viking://resources/emails/2026/05/07/inbox
viking://resources/logs/{calendar:yesterday}/app.log  → viking://resources/logs/2026/05/06/app.log
viking://resources/reports/{calendar:ym}/summary.pdf  → viking://resources/reports/2026/05/summary.pdf
```

习惯上目录 URI 使用尾部斜杠（`viking://resources/docs/`），文件 URI 不加尾部斜杠（`viking://resources/docs/api.md`）。具体的文件系统读写与检索接口见[文件系统 API](../reference/api/filesystem.md)。

## 相关文档

- [上下文模型](context-model.md) — 四类上下文与 L0/L1/L2 目录伴随文件
- [架构与存储](architecture.md) — VikingFS 到 RAGFS 与向量索引的映射
- [多租户与访问控制](multi-tenant-and-access.md) — 账号（Account）、用户（User）、Peer 隔离与资源 ACL
- [记忆与会话指南](../features/memory-and-sessions.md) — 会话目录结构与记忆审计记录
