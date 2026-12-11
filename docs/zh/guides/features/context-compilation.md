---
description: 使用 ov compile 将 OpenViking 中的资源与会话编译为 LLM Wiki、知识图谱、日报和知识蒸馏结论，或就地整理已有记忆。
---

# 上下文编译

`ov compile` 读取 OpenViking 中的文档、笔记、网页或会话归档，按指定 Skill 生成结构化、可检索的产物并写回 OpenViking。更换 Skill 即可得到不同产物形态；使用 `memory` 模式则可在不经过外部 Runtime 的情况下就地整理已有记忆。

| 模式 / Skill | 产物形态 | 适用场景 |
| --- | --- | --- |
| **LLM Wiki** | 互相链接的 Markdown 页面（`entity/`、`concept/`、`method/`…）+ `index.md` | 人与 Agent 均可检索、溯源的团队知识库 |
| **Knowledge Graph** | `entities/*.md` 节点 + `relations.jsonl` 有向边表 | 按实体类型与关系遍历的结构化知识图谱 |
| **日报（Daily Report）** | 每天一页 `<YYYY-MM-DD>.md` | 从日志、会话与会议纪要还原每日产出与决策 |
| **知识蒸馏（Knowledge Distillation）** | 按主题组织的 `<topic>/<conclusion>.md`（默认无 `index.md`） | 跨来源提炼高层发现、趋势与结构性对比 |
| **记忆整理（`memory`）** | 就地对 `memories/` 执行去重、合并、拆分与精简 | 清理长期累积的重复、碎片或冗长记忆 |

完整 HTTP 接口、定时计划与任务字段见[Agent 与 Bot API](../../reference/api/agents-and-bot.md) 和[系统与运维 API](../../reference/api/system-and-ops.md)。

## 前置条件

- **Skill 编译模式**：需要已配置 Compile Runtime 的 OpenViking 服务（本地安装 `openviking[bot]` 并通过 `--with-bot` 启动，详见[快速开始](../../getting-started/quickstart.md)与 [VikingBot](../vikingbot.md)）。
- **记忆整理模式**：直接在服务端进程内执行，无需启用 VikingBot。
- **CLI 与仓库**：`ov` CLI 已配置连接（`~/.openviking/ovcli.conf` 或 `OPENVIKING_CLI_CONFIG_FILE`）。示例中的 `examples/...` 与 `openviking/...` 路径默认在 [OpenViking 仓库](https://github.com/volcengine/OpenViking)根目录运行；可视化脚本需要 Python 3（`wiki_graph.py` 还需 `openviking` Python 包）。

## 命名配置、增量执行与运行环境

### 一次创建，按名增量运行

通过 `--from`（可重复或逗号分隔）、`--to`（不存在时自动创建）、`--skill` 与可选 `--instruction` / `--args` 创建命名配置，后续按名称重复触发：

```bash
ov compile create --compile-name research-summary \
  --from viking://resources/research \
  --to viking://resources/research-wiki \
  --skill viking://agent/skills/llm-wiki \
  --instruction "面向团队检索整理成 Wiki，保留每条结论的完整 viking:// 出处"

ov compile --compile-name research-summary
```

提交后立即返回 `cmp_...` 任务 ID：

```bash
ov task status <cmp_task_id>
ov task cancel <cmp_task_id>
```

关键运行机制：
- **增量基线**：首次执行全量编译，后续成功运行推进手动与定时共享的增量基线；定时计划通过 `/api/v1/compile/create` 的 `args` 配置。
- **命名规则**：`compile_name` 必填、区分大小写、在同一账号的当前用户内唯一，支持汉字、ASCII 字母、数字、`_` 和 `-`（纯 ASCII 最长 64 字符，含汉字最长 32 字符，首字符不能为 `-`）。创建配置时，`compile_name` 中的空格会转换为下划线（`_`）并返回规范化后的名称，同时准备并标记输出目录但不执行编译。直接传 `--from/--to/--skill` 的一次性写法已弃用，仍执行单次全量编译。
- **图片来源限制**：送给模型的临时图长边上限 2,048 px、内联大小上限 3.75 MiB（大图按需缩放/压缩，引用仍指原 URI）；下载预检上限 20 MiB，超过 2,400 万像素的图片在解码前拒绝。
- **Studio 与幂等重试**：Web Studio 提供 `/compile`、`/compile/new` 与 `/compile/tasks/<task_id>`。列表游标由进程内密钥签名（重启失效，跨副本不可复用）。HTTP 重试复用相同 `Idempotency-Key` 与参数（参数变化返回 `409`；完成/取消记录保留 24 小时，失败记录保留 7 天）。更换 Compile 存储后端见[服务端配置](../../reference/config/server.md)。

### 在 VikingBot 上运行包含脚本的 Skill

`llm-wiki` 等 Skill 在编译时会调用配套脚本（如 `scripts/write_wiki.py`）。按脚本执行位置将以下任一配置合并到 `ov.conf` 并重启 VikingBot：

**宿主机运行（Direct，默认后端）**——对可信 Skill 开启 `allow_compile_exec`（如曾关闭 `allow_exec` 需恢复为 `true`）：

```json
{
  "bot": {
    "sandbox": {
      "backends": {
        "direct": {
          "allow_compile_exec": true
        }
      }
    }
  }
}
```

**容器运行（OpenSandbox）**——启动 Docker 并确保容器内具备脚本所需解释器与 `ov` 命令：

```json
{
  "bot": {
    "sandbox": {
      "backend": "opensandbox"
    }
  }
}
```

## 常用编译场景

### 1. LLM Wiki

将分散资料整理为以 `index.md` 为导航的互联 Markdown 知识库。默认生成 `entity` 和 `concept` 页，也按条件支持 `method`、`comparison`、`analysis` 及 `summary`（仅在指令明确要求时生成）。

- Skill 源码：[llm-wiki](https://github.com/volcengine/OpenViking/tree/main/openviking/system_assets/compile/example-skills/llm-wiki)（也可下载独立 [Wiki Skill v1](/quickstart/llm-wiki-v1.zip) 配合[资源导入](./resources.md)中的灯塔资料体验，并对照 [Wiki 正文示例](/quickstart/wiki-output-zh-v1.txt)）。
- 配套脚本 `scripts/write_wiki.py` 要求执行环境中可用 `python3` 与 `ov write`。

```bash
ov add-skill openviking/system_assets/compile/example-skills/llm-wiki -p viking://agent/skills --wait

ov compile create --compile-name research-wiki \
  --from viking://resources/research \
  --to viking://resources/research-wiki \
  --skill viking://agent/skills/llm-wiki \
  --instruction "面向团队检索整理成 Wiki，保留完整 viking:// 出处并标明待确认事项"
ov compile --compile-name research-wiki

# 任务完成后查看产物
ov tree viking://resources/research-wiki
ov read viking://resources/research-wiki/index.md
```

直接连接 OpenViking 生成交互式 HTML 图谱（支持同时传入多个 Wiki URI 并排对照）：

```bash
python examples/compile/graph-show/llm-wiki/wiki_graph.py \
  viking://resources/research-wiki \
  -o research-wiki-graph.html --title "研究知识库"
```

### 2. Knowledge Graph（知识图谱）

抽取带类型的 `entities/<entity-id>.md` 节点与 `relations.jsonl` 有向边，增量重跑时保留既有节点并合并证据：

```json
{"from": "孙悟空", "relation": "member_of", "label": "属于", "to": "取经队伍", "evidence": ["viking://resources/source.md"]}
```

- Skill 源码：[knowledge-graph](https://github.com/volcengine/OpenViking/tree/main/examples/compile/ov-compile-skills/knowledge-graph)

```bash
ov add-skill examples/compile/ov-compile-skills/knowledge-graph -p viking://agent/skills --wait

ov compile create --compile-name research-graph \
  --from viking://resources/journal \
  --to viking://resources/journal-kg \
  --skill viking://agent/skills/knowledge-graph \
  --instruction "抽取人物、地点、法宝及其关系，构建可遍历的知识图谱"
ov compile --compile-name research-graph
```

`knowledge_graph.py` 读取本地目录并在渲染前校验 JSON 格式、实体 ID 与边端点有效性。先下载 `entities/*.md` 和 `relations.jsonl` 到新目录（`ov get` 不会覆盖已有本地文件），再生成 HTML：

```bash
SRC="viking://resources/journal-kg"
DST="./journal-kg"
mkdir -p "$DST"
ov ls -r -s "$SRC" | while read -r uri; do
  case "$uri" in
    "$SRC"/entities/*.md|"$SRC"/relations.jsonl) ;;
    *) continue ;;
  esac
  rel="${uri#$SRC/}"
  mkdir -p "$DST/$(dirname "$rel")"
  ov get "$uri" "$DST/$rel"
done

python examples/compile/graph-show/knowledge-graph/knowledge_graph.py \
  ./journal-kg -o journal-kg.html --title "西游知识图谱"
```

### 3. 日报（Daily Report）

将带时间戳的日志、会话、IM 消息与会议纪要编译为每天一页的 `<YYYY-MM-DD>.md`。在 `--instruction` 中写明**日期（或范围）、时区、对象与侧重点**。

- Skill 源码：[daily-report](https://github.com/volcengine/OpenViking/tree/main/openviking/system_assets/compile/example-skills/daily-report)

```bash
ov add-skill openviking/system_assets/compile/example-skills/daily-report -p viking://agent/skills --wait

ov compile create --compile-name daily-report \
  --from viking://resources/work-logs \
  --to viking://resources/daily-report \
  --skill viking://agent/skills/daily-report \
  --instruction "按 Asia/Shanghai 时区生成 2026-08-18 至 2026-08-20 每天一份日报，聚焦工作产出与决策"
ov compile --compile-name daily-report

ov read viking://resources/daily-report/2026-08-20.md
```

### 4. 知识蒸馏（Knowledge Distillation）

跨一个或多个知识库提炼按主题组织的结论页（`<topic>/<conclusion>.md`），保留出处与不确定性。默认不生成 `index.md`（除非指令显式要求）；可用逗号分隔多个 `--from` 做跨库对比。

- Skill 源码：[knowledge-distillation](https://github.com/volcengine/OpenViking/tree/main/openviking/system_assets/compile/example-skills/knowledge-distillation)

```bash
ov add-skill openviking/system_assets/compile/example-skills/knowledge-distillation -p viking://agent/skills --wait

ov compile create --compile-name finance-comparison \
  --from viking://resources/finance-2024,viking://resources/finance-2025 \
  --to viking://resources/finance-insights \
  --skill viking://agent/skills/knowledge-distillation \
  --instruction "对比两个年度知识库，找出营收质量、盈利能力和风险的关键变化与驱动因素"
ov compile --compile-name finance-comparison

ov tree viking://resources/finance-insights
```

### 5. 记忆整理（`ov compile memory`）

在 OpenViking 进程内就地对**已有记忆**去重、合并、拆分与精简（无需 VikingBot）。`compile create` 不支持 `skill="memory"`——该模式仅支持一次性执行，且不接受 `--from`。

```bash
# 整理当前用户 memories 根目录下全部已启用类型（--to 默认 viking://~/memories）
ov compile memory \
  --instruction "整理已有记忆，保留独立事实，不要合并不同对象"

# 或限定到单个记忆类型目录（如 entities、preferences）
ov compile memory \
  --to viking://user/<user_id>/memories/entities \
  --instruction "阿珍就是陈静娴，请合并并保留所有独立事实"
```

关键行为与安全边界：
- **范围**：`--to` 接受 memories 根目录（存在时包含 `profile.md`）或单个记忆类型目录（如 `.../memories/entities`）。`soul.md`、禁用/未注册类型以及 `peers/*/memories` 默认不纳入（整理 peer 记忆需显式指定其根目录）。
- **严格写入边界**：所有显式新建、更新、改名、删除、替换和显式链接都必须在 `--to` 内，越界将在落盘前整批拒绝（为维护引用完整性自动更新相邻类型的 links/backlinks 仍被允许）。
- **保守合并与保留事实**：不凭空新增事实，仅合并明显同一身份的对象；模型无法自行推断的别名需通过 `--instruction` 明确指出。改名会先写新 URI、迁移 links/backlinks 再删旧 URI（体现为 `adds` + `deletes`）；目标已存在时报冲突而不覆盖。
- **依赖原始消息的类型**：整理过程没有原始会话消息，因此不能新建依赖消息的记忆类型（包括内置 `events`、`trajectories`），但允许在有合法替换时删除既有条目。
- **检查结果**：返回文件 URI 变更清单（`adds`/`updates`/`deletes`）、计数、`memory_types`、`trace_id` 与 `errors`。部分成功仍会标记为 `completed` 并将失败记录在 `errors` 中，调用方务必同时检查 `errors`。

```json
{
  "memory_type": "entities",
  "trace_id": "tr_01abc",
  "adds": [],
  "updates": ["viking://user/xiaomei/memories/entities/person/陈静娴.md"],
  "deletes": ["viking://user/xiaomei/memories/entities/person/阿珍.md"],
  "total_adds": 0,
  "total_updates": 1,
  "total_deletes": 1,
  "errors": []
}
```

## 常见问题

| 现象 | 排查方向 |
| --- | --- |
| Compile Runtime 不可用 | 确认已安装 `openviking[bot]` 并启用 `--with-bot` / Compile Runtime 配置 |
| 找不到来源或 Skill | 检查 URI 拼写、读权限及前置导入任务是否已完成 |
| Skill 脚本无法执行 | 检查 `ov.conf` 中的 `allow_compile_exec`（Direct）或 Docker 与容器工具（`opensandbox`） |
| 正文缺少引用或遗漏要点 | 检查读取记录，在 `--instruction` 中明确引用要求，更换输出目录（`--to`）后重跑 |

## 相关文档

- [Agent 与 Bot API](../../reference/api/agents-and-bot.md) — Compile 创建、运行与定时计划接口
- [技能管理与 Agent 演进](./skills.md) — 编写与安装自定义编译 Skill
- [VikingBot](../vikingbot.md) — 内置 Compile Runtime 配置
- [服务端配置](../../reference/config/server.md) — Compile 存储与沙箱配置
- [资源导入与组织](./resources.md) — 准备来源目录与 `wiki/` 输出路径
