---
description: 使用 OpenViking 内置编译 Skill 将资源与会话编译为 LLM Wiki、知识图谱（含可视化脚本）、日报与跨库知识蒸馏结论。
---

# 知识编译场景

配置好 Compile Runtime 与沙箱后（见[上下文编译](context-compilation.md)），更换内置或自定义 Skill 即可产出不同形态的结构化知识库。以下示例中的 `examples/...` 与 `openviking/...` 路径默认在 [OpenViking 仓库](https://github.com/volcengine/OpenViking)根目录运行；可视化脚本需要 Python 3（`wiki_graph.py` 另需 `openviking` Python 包）。

| 内置 Skill | 产物形态 | 适用场景 |
| --- | --- | --- |
| **LLM Wiki** | 互相链接的 Markdown 页面（`entity/`、`concept/`、`method/`…）+ `index.md` | 人与 Agent 均可检索、溯源的团队知识库 |
| **Knowledge Graph** | `entities/*.md` 节点 + `relations.jsonl` 或 `relations/*.md` 有向边表 | 按实体类型与关系遍历的结构化知识图谱 |
| **日报（Daily Report）** | 每天一页 `<YYYY-MM-DD>.md` | 从日志、会话与会议纪要还原每日产出与决策 |
| **知识蒸馏（Knowledge Distillation）** | 按主题组织的 `<topic>/<conclusion>.md`（默认无 `index.md`） | 跨来源提炼高层发现、趋势与结构性对比 |

## 1. LLM Wiki

将分散资料整理为以 `index.md` 为导航的互联 Markdown 知识库。默认生成 `entity` 和 `concept` 页，也按条件支持 `method`、`comparison`、`analysis` 及 `summary`（仅在指令明确要求时生成）。

- Skill 源码：[llm-wiki](https://github.com/volcengine/OpenViking/tree/main/openviking/system_assets/compile/example-skills/llm-wiki)（也可下载独立 [Wiki Skill v1](/quickstart/llm-wiki-v1.zip) 配合[资源导入](resources.md)中的灯塔资料体验，并对照 [Wiki 正文示例](/quickstart/wiki-output-zh-v1.txt)）。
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

## 2. Knowledge Graph（知识图谱）

抽取带类型的 `entities/<entity-id>.md` 节点与有向边，增量重跑时保留既有节点并合并证据：

```json
{"from": "孙悟空", "relation": "member_of", "label": "属于", "to": "取经队伍", "evidence": ["viking://resources/source.md"]}
```

默认将边写入 `relations.jsonl`。大图谱可选择新目标目录，在 `--instruction` 中加入 `按源实体对边分片`。仅支持 Markdown 的工作节点也使用这种布局。每个 `relations/<from-id>.md` 用一个 `jsonl` 代码块保存该实体的出边。刷新时沿用原布局，同一目标不要混用两种格式。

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

`knowledge_graph.py` 读取本地目录并在渲染前校验 JSON 格式、实体 ID 与边端点有效性。先下载 `entities/*.md` 以及 `relations.jsonl` 或 `relations/*.md` 到新目录（`ov get` 不会覆盖已有本地文件），再生成 HTML：

```bash
SRC="viking://resources/journal-kg"
DST="./journal-kg"
mkdir -p "$DST"
ov ls -r -s "$SRC" | while read -r uri; do
  case "$uri" in
    "$SRC"/entities/*.md|"$SRC"/relations.jsonl|"$SRC"/relations/*.md) ;;
    *) continue ;;
  esac
  rel="${uri#$SRC/}"
  mkdir -p "$DST/$(dirname "$rel")"
  ov get "$uri" "$DST/$rel"
done

python examples/compile/graph-show/knowledge-graph/knowledge_graph.py \
  ./journal-kg -o journal-kg.html --title "西游知识图谱"
```

## 3. 日报（Daily Report）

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

## 4. 知识蒸馏（Knowledge Distillation）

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

## 相关文档

- [上下文编译](context-compilation.md) — 命名配置、增量基线、Direct/OpenSandbox 沙箱与排障
- [记忆整理](memory-consolidation.md) — 使用 `ov compile memory` 就地去重合并已有记忆
- [技能管理](skills.md) — 编写自定义编译 Skill
- [资源导入与组织](resources.md) — 准备待编译的来源目录
