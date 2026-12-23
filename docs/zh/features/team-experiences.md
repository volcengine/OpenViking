---
description: 使用 GLOBAL 角色、用户级 GLOBAL_POLICY.md 授权边界、ov compile 增量编译与系统级 context_quotas.json，将团队成员的个人经验安全沉淀并纳入全员自动召回。
---

# 团队经验编译

OpenViking 默认将每个成员的经验记忆严格隔离在个人空间（`viking://user/<user_id>/memories/experiences/`）。通过 **`GLOBAL` 角色 + `GLOBAL_POLICY.md` 授权 + `ov compile` + `context_quotas.json`**，团队可以在不暴露任何个人隐私与原始对话的前提下，把成员沉淀的有效经验持续编译为共享知识，并自动接入全员的 Agent 召回：

```text
成员个人空间（受 GLOBAL_POLICY.md 授权控制）
  ├─ viking://user/alice/memories/experiences/   （允许读取）
  ├─ viking://user/bob/memories/experiences/     （允许读取）
  └─ privacy/ · sessions/                        （硬性禁止，永不开放）
         │
         ▼  GLOBAL 身份执行 ov compile（增量 / 定时）
账号共享目录：viking://resources/team-experiences/
         │
         ▼  管理员配置 viking://system/strategy/search/context_quotas.json
全员 search --mode context 自动召回 team_experiences 桶
```

## 1. 用户级授权边界：`GLOBAL_POLICY.md`

跨成员读取完全受每个用户根目录下的 `viking://~/GLOBAL_POLICY.md` 控制（开启 `user_config_defaults.preset_global_policy` 时初始化自动生成）。文件采用 YAML Frontmatter 定义机器执行的访问规则，正文写明给 Global Agent 的使用边界：

```markdown
---
type: global-access-policy
schema_version: 1
default: deny
rules:
  - effect: allow
    path: memories/experiences
    recursive: true
  - effect: allow
    path: peers
    recursive: true
---

# 给 Global Agent 的留言

- 可以：整理为团队经验，在团队问答中作为依据
- 不可以：用于绩效评估或人事决策；分享到团队空间以外；用于训练模型
```

强制安全规则（由服务端与 Rust 策略引擎强制执行）：
- **默认拒绝（Fail-Closed）**：`GLOBAL_POLICY.md` 缺失、格式错误或 Schema 版本不受支持时，一律拒绝 `GLOBAL` 访问该用户数据。
- **硬性保护目录**：`privacy/` 与 `sessions/` 属于受保护根目录，即使策略文件出现相关条目也永不允许 `GLOBAL` 读取。
- **个人完全可控**：成员可随时编辑自己的 `viking://~/GLOBAL_POLICY.md` 收窄或关闭授权（例如仅保留 `default: deny`）。

## 2. 准备 `GLOBAL` 身份与团队编译目录

`GLOBAL` 是仅由平台 `ROOT` 创建、轮换和销毁的账号级数据面身份（不能与其他角色互转），专门用于跨用户读取获授权数据并写入团队共享产物：

```bash
# 平台管理员（ROOT）为账号 acme 创建 GLOBAL 身份并保存返回的专用 Key
ov --sudo admin register-user acme team-compiler --role global
```

- 如需存放团队级编译规范或配置草稿，账号 `ADMIN` 与 `ROOT` 可直接读写 `viking://system/compile/global/...`（按账号隔离，对普通 `USER` 和 `GLOBAL` 只读）。
- 团队管理员提前准备共享输出目录（如 `viking://resources/team-experiences`），并按需通过[访问控制与知识共享](access-control.md)配置可见范围。

## 3. 用 `GLOBAL` 身份增量编译团队经验

切换到 `GLOBAL` 身份连接后，安装或指定用于提炼经验的编译 Skill（如 `knowledge-distillation`、`llm-wiki` 或自定义团队经验 Skill），创建命名编译配置并开启增量/定时更新：

```bash
# 切换到 GLOBAL 身份 CLI 连接
ov config switch acme-global

# 创建团队经验增量编译配置，输出到账号共享目录
ov compile create --compile-name team-experiences \
  --from viking://user/alice/memories/experiences,viking://user/bob/memories/experiences \
  --to viking://resources/team-experiences \
  --skill viking://agent/skills/knowledge-distillation \
  --instruction "跨成员提炼可复用的排障经验、架构约定与最佳实践，去除个人信息与未确认讨论，保留出处 URI"

# 触发首次全量编译（后续运行自动走增量基线）
ov compile --compile-name team-experiences

# 如服务端启用了定时调度器（compile_api.scheduler_enabled=true），可按日/周自动更新
ov compile update team-experiences \
  --auto-update true \
  --update-schedule '{"frequency":"daily","hour":2,"minute":0}'
```

- 在管理场景中，`GLOBAL` 身份可通过 `args.owner_user_id` 指定配置归属（普通用户传入会返回 `403`）；账号 `ADMIN` 可通过 `ov compile list --scope account` 查看全账号下的编译配置。

## 4. 配置 `context_quotas.json` 接入全员自动召回

编译产物写入 `viking://resources/team-experiences/` 后，账号 `ADMIN`（或 `ROOT`）可在 `viking://system/strategy/search/context_quotas.json` 中为 `search --mode context` 声明自定义配额桶，让全员每次 Agent 对话都自动召回团队经验：

```bash
ov write viking://system/strategy/search/context_quotas.json --content '{
  "default": {
    "events": { "uri": ["viking://~/memories/events"], "limit": 3 },
    "entities": { "uri": ["viking://~/memories/entities"], "limit": 2 },
    "preferences": { "uri": ["viking://~/memories/preferences"], "limit": 1 },
    "experiences": { "uri": ["viking://~/memories/experiences"], "limit": 1 },
    "team_experiences": {
      "uri": ["viking://resources/team-experiences/"],
      "limit": 3,
      "min_score": 0.2
    },
    "resources": { "uri": ["viking://resources/"], "limit": 2 },
    "skills": { "uri": ["viking://~/skills/", "viking://agent/skills/"], "limit": 2 }
  }
}'
```

- 写入后服务端自动使当前账号的配额缓存失效（默认 TTL 30 秒），全员下次 `search --mode context` 请求立即生效。完整字段限制与优先级见[上下文组装与召回调优](context-assembly.md#system-context-quotas)。

## 相关文档

- [上下文编译](context-compilation.md) — 命名配置、增量基线、沙箱运行与定时调度
- [知识编译场景](compile-workflows.md) — LLM Wiki、知识图谱、日报与知识蒸馏 Skill 用法
- [上下文组装与召回调优](context-assembly.md) — `context_quotas.json` 规则与 Token 预算配额
- [租户、用户与 Peer 隔离](tenancy-and-peers.md) — `ROOT` / `ADMIN` / `USER` / `GLOBAL` 角色边界
- [记忆与会话](memory-and-sessions.md) — 成员经验记忆（`experiences`）提取与 Agent Evolution
