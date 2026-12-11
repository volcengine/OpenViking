---
description: 在 find、search 与 grep/glob 之间做出选择，按目录与元数据限定检索范围，用真实任务评估检索与记忆效果，并调优插件召回延迟。
---

# 检索、效果评估与召回调优

OpenViking 将快速向量检索（`find`）、会话感知检索（`search`）与精确匹配（`grep` / `glob`）分开设计。本指南介绍如何选用合适的检索路径、缩小查询范围、基于自己的任务评估效果，以及调整 Agent 插件的自动召回延迟。

完整 HTTP/SDK 参数、Item Search 与多模态以图搜图见[检索 API](../../reference/api/retrieval.md)；分层索引与检索机制见[提取与检索机制](../../concepts/extraction-and-retrieval.md)。

## 选择检索方式

| 方式 | 意图分析与查询扩展 | 重排（Rerank） | 默认上限 | 适用场景 |
| --- | --- | --- | --- | --- |
| `find` | 否 | 不重排（仅向量分数） | 10 | 简单、可预期的快速语义查询与目录内查找 |
| `search`（`mode="list"`） | 存在会话内容且 `retrieval.enable_intent=true` 时启用 | 配置了可用 Reranker 时对文本查询重排 | 每个规划查询 10 条 | 多轮对话检索、关键词检索（`--search-type keywords`） |
| `search`（`mode="context"`） | 支持结合会话上下文 | 仅当服务端 `retrieval.apply_rerank_to_context=true`（默认 `false`）时启用 | 按 Token 预算组装 | 直接注入模型的上下文块及可选服务端召回摘要 |
| `grep` / `glob` | 否 | 否 | 路径/正则扫描 | 精确标识符、正则匹配与文件路径通配 |

分数阈值按路径生效：未显式传 `score_threshold` 时，走重排的路径默认使用 `rerank.threshold`（`0.1`），纯向量路径（`find` 或重排回退）默认为 `0`。

## 限定范围的检索用法

在增大 `limit` 之前，先用目录（`--uri`）、上下文类型、层级（`L0`/`L1`/`L2`）或时间范围过滤噪音：

```bash
# 限定在单个项目目录下做语义检索
ov find "试点反馈的导出时间与交接流程" --uri viking://resources/onboarding-zh-v1

# 按上下文类型、层级（L1 概览 + L2 正文）与时间过滤
ov find "身份认证" --context-type memory,resource -L 1,2 --after 7d --limit 20

# 结合会话上下文检索
ov search "最佳实践" --session-id abc123

# 在文档目录内执行关键词检索
ov search "SearchByKeywords" --search-type keywords --uri viking://resources/docs

# 按 Token 预算组装上下文，并为事件记忆开启时间衰减保护
ov search "近期决策" --mode context --events-time-decay-protection 7d

# 在多个目录内执行正则匹配
ov grep "authentication" --uri viking://resources/docs --uri viking://resources/sdk
```

范围控制要点：
- 未指定 `target_uri` 时，非 ROOT 身份默认检索当前用户空间（`viking://user/{user}`）与共享 `viking://resources`；需显式限定当前身份空间时使用 `viking://~/memories` 或 `viking://~/resources`。
- 在支持 Item 的商业版 VikingDB 上，用 `as_item=true` 声明实体目录后，可通过 `--search-as-item`（及 `--aggregation max|sum`）按单个实体聚合返回。
- `ov search --mode context` 默认直接输出组装后的 `rendered` 文本（或非空 `digest`）；传入 `-o json` 可获取完整 `entries` 与 `stats`。Context 模式不接受 `--uri` 和 `--read-content`，并会忽略 `--level`（由组装逻辑自动选择层级）。

## 用自己的任务评估效果

在调整配置或升级模型前，用你熟悉的小任务做可复现的基线对照。下载[评估表 CSV](/quickstart/evaluation-v1.csv)记录首次体验、调参和升级后的变化。

文档中的 v1 样例已在隔离本机服务中基于 OpenViking、CLI 与 VikingBot 0.5.2 验证，模型、执行范围与已知注意点见[样例验证记录](/quickstart/verification-v1.txt)。

### 1. 固定评估条件

记录服务端、CLI、Agent/插件版本、Embedding/VLM 模型、部署方式、身份与项目范围。使用独立演示目录存放输入资料；横向对比不同配置时尽量保持问题、资料与模型一致。首次验证可先用[资源导入与组织](./resources.md)的样例，再替换为业务文档。

### 2. 核心评估用例

用三类问题验证检索表现：

| 用例 | 问题类型 | 通过标准 |
| --- | --- | --- |
| R1 | 单一来源有直接答案 | 回答准确，且引用的 URI 可正常打开核对 |
| R2 | 依据分散在多份来源 | 关键事实齐全，结论忠于原文 |
| R3 | 资料中尚未给出答案 | 清楚说明未知或缺失，不臆造结论 |

按[记忆与会话](./memory-and-sessions.md)保存一条测试约定，再用同一身份新开会话验证跨会话记忆：

| 用例 | 任务 | 通过标准 |
| --- | --- | --- |
| M1 | 新会话需要既有约定 | 无需重复说明即可召回并应用约定 |
| M2 | 新会话提出无关问题 | 回答聚焦当前问题，不被无关记忆干扰 |

如需扩展评估覆盖，可按[技能管理](./skills.md)用两组输入比对输出结构，按[上下文编译](./context-compilation.md)打开至少一篇编译正文核对来源，并按[快照与版本恢复](./snapshots.md)、[OVPack 导入导出](./ovpack.md)验证恢复与迁移结果。

### 3. 填写记录并逐级定位

每次测试记录以下字段：

| 字段 | 记录内容 |
| --- | --- |
| 问题与输入 | 完整提示词、资料版本或测试会话 |
| 预期事实与来源 | 执行前写明的标准答案与依据 URI |
| 实际答案与来源 | 原始回复与实际引用 URI |
| 阶段与结果 | 导入、索引、检索、读取、回答、捕获或召回；通过/失败/待验证 |
| 耗时 | 从提交到获得可核对结果的实际用时 |
| 环境与备注 | 版本、模型、身份、配置差异与人工修订 |

排查时从最早出现偏差的阶段入手：
- **文件缺失** → 检查资源导入结果与后台任务状态。
- **文件存在但检索为空** → 检查后台索引进度、`target_uri` 与 ACL 范围。
- **命中准确但回答偏离** → 检查 Agent 实际读取了哪些原文 URI 及综合方式。
- **记忆缺失或串扰** → 按 `捕获 → 提取 → 召回 → 使用` 依次排查。

更多诊断手段见[监控与排障](../../operate/observability/monitoring.md)。

## 调优插件召回延迟

本节面向已接入 Agent 插件的环境（首次安装见[Agent 集成总览](../agents/overview.md)）。

自动召回最多会增加两次额外模型调用：**查询扩展（query expansion）**与**召回压缩（recall digest）**。如果优先保证响应速度，可以同时关闭两项，检索、Token 预算控制和跨轮去重仍保持生效：

```bash
export OPENVIKING_RECALL_QUERY_EXPANSION=off
export OPENVIKING_RECALL_COMPRESS=off
```

或在 `~/.openviking/ovcli.conf` 中持久化配置：

```json
{
  "plugin": {
    "recallQueryExpansion": "off",
    "recallCompress": "off"
  }
}
```

### 选择压缩模式

| 取值 | 行为 |
| --- | --- |
| `off` | 不压缩召回结果（所有集成的默认值） |
| `server` | 请求 OpenViking 服务端压缩为摘要 |
| `client` | 仅使用本地压缩器（Claude Code 的 `claude -p`、Codex 的 `codex exec`） |
| `auto` | 有本地压缩器时优先本地，否则请求服务端压缩 |

兼容与优先级说明：
- 服务端压缩支持 Claude Code、Codex、OpenCode、DSH、pi、Cursor、TRAE、TRAE CN、ZCode、OpenClaw 和 Hermes 外部插件（要求服务端支持 context-search rewrite）；Hermes 内置 provider 不支持召回摘要。
- 以上配置仅控制 **Hook 自动召回**；模型主动调用 MCP `search` 时遵循该次调用参数。
- 共享插件读取 `ovcli.conf` 的 `plugin` 段，`plugin.<harness>` 可覆盖单个客户端；环境变量优先级更高，旧变量 `OPENVIKING_RECALL_REWRITE` 仍作为 `OPENVIKING_RECALL_COMPRESS` 的别名生效。
- 这些均为插件客户端配置，无需修改服务端 `ov.conf`；修改后重启对应 Agent 使 Hook 重新加载。详见[客户端配置](../../reference/config/client.md)与[共享插件文档](https://github.com/volcengine/OpenViking/blob/main/examples/memory-plugin-shared/README.md#cloud-recall-compression)。

### 请求超时设置

查询扩展、检索与摘要重写按顺序执行。服务端默认超时为：查询扩展 `5` 秒（`retrieval.recall_intent_timeout_s`），摘要重写 `30` 秒（`retrieval.recall_rewrite_timeout_s`）。

可通过 `OPENVIKING_RECALL_CONTEXT_TIMEOUT_MS` 或 `plugin.recallContextTimeoutMs` 设置客户端等待整个 context 请求的超时上限。未设置时沿用插件普通超时，但在带会话且开启查询扩展（非 `off`）时自动不低于 `15` 秒，请求摘要时不低于 `45` 秒。自定义上限应大于该次请求在服务端可能消耗的超时之和，同时低于宿主 Agent 的 Hook 超时；客户端提前超时会丢弃整份响应。

## 相关文档

- [检索 API](../../reference/api/retrieval.md) — `find`、`search`、`grep`、`glob` 与 Item Search
- [提取与检索机制](../../concepts/extraction-and-retrieval.md) — L0/L1/L2 分层与检索管线
- [客户端配置](../../reference/config/client.md) — `ovcli.conf` 与插件参数
- [Agent 集成总览](../agents/overview.md) — 接入各类编码 Agent 与框架
- [插件开发与能力对照](../agents/plugin-development.md) — 召回摘要与各集成能力说明
- [监控与排障](../../operate/observability/monitoring.md) — 索引与检索排障入口
