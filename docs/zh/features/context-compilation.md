---
description: 使用 ov compile 创建命名编译配置、推进增量基线、配置 Direct 或 OpenSandbox 运行环境，并将资源与会话持续编译为结构化知识或就地整理记忆。
---

# 上下文编译

`ov compile` 读取 OpenViking 中的文档、笔记、网页或会话归档，按指定 Skill 将零散资料编译为结构化、可检索、可溯源的产物并写回 OpenViking；也可以不经过外部 Runtime，直接在进程内就地整理已有记忆。

<CompileOverviewDiagram />

| 编译路径 | 运行方式 | 典型产物 | 详情指南 |
| --- | --- | --- | --- |
| **Skill 知识编译** | Compile Runtime（VikingBot）+ 命名配置 + 增量基线 | LLM Wiki、知识图谱、日报、跨库知识蒸馏 | [知识编译场景](compile-workflows.md) |
| **团队经验编译** | `GLOBAL` 角色 + `GLOBAL_POLICY.md` 授权 + `context_quotas.json` | 账号共享团队经验（`viking://resources/team-experiences/`） | [团队经验编译](team-experiences.md) |
| **记忆整理（`memory`）** | 服务端进程内一次性就地执行（无需 VikingBot） | `memories/` 去重、合并、拆分与精简 | [记忆整理](memory-consolidation.md) |

完整 HTTP 接口、定时计划与任务字段见[Agent 与 Bot API](../reference/api/agents-and-bot.md) 和[系统与运维 API](../reference/api/system-and-ops.md)。

## 前置条件

- **Skill 编译模式**：需要已配置 Compile Runtime 的 OpenViking 服务（本地安装 `openviking[bot]` 并通过 `--with-bot` 启动，详见[快速开始](../getting-started/quickstart.md)与 [VikingBot](../agents/vikingbot.md)）。
- **记忆整理模式**：直接在服务端进程内执行，无需启用 VikingBot。
- **CLI 与连接**：`ov` CLI 已配置连接（`~/.openviking/ovcli.conf` 或 `OPENVIKING_CLI_CONFIG_FILE`）。

## 命名配置与增量执行

通过 `--from`（可重复或逗号分隔）、`--to`（不存在时自动创建）、`--skill` 与可选 `--instruction` / `--args` 创建命名配置，后续按名称增量触发或配置定时运行：

```bash
ov compile create --compile-name research-summary \
  --from viking://resources/research \
  --to viking://resources/research-wiki \
  --skill viking://agent/skills/llm-wiki \
  --instruction "面向团队检索整理成 Wiki，保留每条结论的完整 viking:// 出处"

ov compile --compile-name research-summary
```

在 `--args` 中设置 `is_full_mode` 为 `true`，可强制本次执行全量编译。

```bash
ov compile --compile-name research-summary --args '{"is_full_mode":true}'
```

提交后立即返回 `cmp_...` 任务 ID，可查询状态、更新配置或取消任务：

```bash
ov task status <cmp_task_id>
ov task cancel <cmp_task_id>
ov compile list
ov compile update research-summary --auto-update true
```

关键运行机制：
- **增量基线**：首次执行全量编译，后续成功运行推进手动与定时共享的增量基线；定时计划可通过 `ov compile update --update-schedule` 或 `/api/v1/compile/create` 的 `args` 配置。
- **命名规则**：`compile_name` 必填、区分大小写、在同一账号的当前用户内唯一，支持汉字、ASCII 字母、数字、`_` 和 `-`（纯 ASCII 最长 64 字符，含汉字最长 32 字符，首字符不能为 `-`）。创建配置时，`compile_name` 中的空格会转换为下划线（`_`）并返回规范化后的名称，同时准备并标记输出目录但不立即执行编译。直接传 `--from/--to/--skill` 的一次性写法已弃用，仍执行单次全量编译。
- **并发修改保护**：`ov compile update` 自动携带 `revision`（`expected_revision`），防止并发修改互相覆盖。
- **图片来源限制**：送给模型的临时图长边上限 2,048 px、内联大小上限 3.75 MiB（大图按需缩放/压缩，引用仍指原 URI）；下载预检上限 20 MiB，超过 2,400 万像素的图片在解码前拒绝。
- **Studio 与幂等重试**：Web Studio 提供 `/compile`、`/compile/new` 与 `/compile/tasks/<task_id>`。列表游标由进程内密钥签名（重启失效，跨副本不可复用）。HTTP 重试复用相同 `Idempotency-Key` 与参数（参数变化返回 `409`；完成/取消记录保留 24 小时，失败记录保留 7 天）。更换 Compile 存储后端或调整 `bot.compile.worker_concurrency` 见[服务端配置](../reference/config/server.md)。

## 向管线声明 Skill 的工作方式

内置管线把每个来源分片交给一个 worker；分片多于一个时，管线先给草稿分组，再把讲同一主题的草稿合并。默认由一个规划模型读取 Skill 并写出各阶段的指令。Skill 也可以在 `SKILL.md` 的 frontmatter 里声明自己的 worker 流程：

```yaml
compile:
  map: [references/write-pages.md, references/conflict-spec.md]
  reduce: [references/write-pages.md, references/merge-pages.md, references/conflict-spec.md]
  root_index: true
  cite_markers: true
```

- `map` 和 `reduce` 列出该阶段 worker 要遵循的 Skill 文件，文件正文就是该 worker 的阶段任务。
- 声明了 `map` 就不再调用规划模型。只有一个分片的编译从 Map 直接进入发布。
- `root_index: true` 时，管线根据实际产出的页面写出根索引 `index.md`（页面带子目录时按目录分组，平铺在根目录时按 `type` 分组），worker 不写它。
- `cite_markers: true` 时，worker 使用短标记 `[[sN]]` 引用来源，由管线在进程内解析为链接并生成 `## Sources` 节。
- 规划阶段只对原始文档做主题聚类，尽量把讲同一主题的文档打包进同一个分片，不预设目标目录、文件名或页面类型。目标 Wiki 的目录结构、拆分粒度和页面类型完全由 Skill 决定。
- 若自定义 Skill 需要指定业务产出目录，把目录规范文件（如 `references/OKF_CONFIG.yaml` 或 `OKF_CONFIG.yaml`）放进 Skill 包，并直接列在 `SKILL.md` frontmatter 的 `compile.map` 与 `compile.reduce` 中即可。管线会将其正文拼进 worker 的阶段任务，由 worker 读完原文后自行判断应产出哪些页面以及落到哪个目录。

```yaml
# Skill 内的目录规范文件示例（例如 references/OKF_CONFIG.yaml）
domain_scopes:
  engineering:
    description: 权限准入、技术架构、研发质量保障、发布变更管控
  model:
    description: 模型相关的技术文档
business_domains:
  engineering:
    - name: access
      description: 权限准入
    - name: release
      description: 发布变更管控
  model:
    - name: training
      description: 推荐系统模型训练的问题排查
      exclude: 推理服务的故障归 model/serving
```

管线不解析这个文件的格式，也不对输出路径或 `type` 做硬编码限制；格式与落盘规则完全由 Skill 自行约定。

worker 可以在页面旁写一个 `result.json`，管线会把其中 `skipped` 记录到任务告警里，且不会发布它。

对 Wiki 目标，每个来源都必须被最终页面引用。worker 的页面没有引用某个分到的来源时，管线会要求它再引用该来源，或在 `skipped` 里给出原因；合并 worker 也受同样的检查，必须保留草稿引用的每一个来源。被跳过的来源会列在结果的告警里。worker 默认没有 shell；若自定义 Skill 需要执行脚本，需开启 `bot.sandbox.allow_compile_exec = true`（Direct 同时保持 `allow_exec = true`）。内置 LLM Wiki Skill 只有在提供 shell 的运行时里由单个 agent 执行整个编译时，才会用到 `scripts/write_wiki.py`。

## 常见问题

| 现象 | 排查方向 |
| --- | --- |
| Compile Runtime 不可用 | 确认已安装 `openviking[bot]` 并启用 `--with-bot` / Compile Runtime 配置 |
| 找不到来源或 Skill | 检查 URI 拼写、读权限及前置导入任务是否已完成 |
| Skill 脚本无法执行 | 开启 `bot.sandbox.allow_compile_exec`（Direct 还需开启 `bot.sandbox.backends.direct.allow_exec`）才会给 worker 提供 `exec` 工具；单个 agent 执行整个编译时，检查运行时是否提供 shell |
| 正文缺少引用或遗漏要点 | 检查读取记录，更新配置中的 `--instruction`，明确引用要求。按名称运行时传入 `--args '{"is_full_mode":true}'`，重新处理全部来源。 |

## 相关文档

- [知识编译场景](compile-workflows.md) — LLM Wiki、知识图谱、日报与跨库知识蒸馏实操
- [团队经验编译](team-experiences.md) — `GLOBAL` 角色、`GLOBAL_POLICY.md` 与 `context_quotas.json` 全员召回闭环
- [记忆整理](memory-consolidation.md) — 使用 `ov compile memory` 进程内就地整理已有记忆
- [技能管理](skills.md) — 编写与安装自定义编译 Skill
- [Agent 与 Bot API](../reference/api/agents-and-bot.md) — Compile 创建、运行与定时计划接口
- [服务端配置](../reference/config/server.md) — Compile 存储、并发与沙箱配置
