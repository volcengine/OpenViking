---
description: 理解 OpenViking 的模块化系统架构、Service 分层、核心数据流与双层存储引擎设计。
---

# 架构与存储

OpenViking 是面向 AI Agent 的上下文数据库，将资源、记忆、技能和规则统一抽象为虚拟文件系统，并提供语义检索与渐进式加载能力。本页说明各模块如何协作、写入/检索/会话三条核心数据流如何运转，以及双层存储引擎如何分离内容与索引。

如果你尚未实际运行过 OpenViking，建议先完成[快速开始](../getting-started/quickstart.md)，再回到这里理解结果是如何产生的。

## 系统概览

<ArchitectureDiagram />

<details>
<summary>纯文本架构图</summary>

```text
CLI / SDK / HTTP client
          |
      HTTP Server
          |
      Service Layer
          |
   +------+------+----------------+
   |             |                |
Retrieval     Sessions       Resource / Skill import
   |             |                |
   |       Memory extraction  Parse / Semantic queues
   |             |                |
   +-------------+----------------+
                 |
             VikingFS
           /          \
      RAGFS         Vector index
```

</details>

所有客户端（`ov` CLI、Python/TypeScript/Go SDK、Agent 插件、Studio 与网关）均通过 HTTP 连接独立运行的 `openviking-server` 进程。部署与接入细节见[自建部署指南](../operate/deployment/self-hosted.md)与 [API 概览](../reference/api/overview.md)。

### 核心模块与 Service 层

Service 层将业务逻辑与 HTTP 传输解耦：

| Service / 模块 | 职责 | 关键能力 |
| --- | --- | --- |
| **FSService** | 文件系统操作 | `ls`、`mkdir`、`rm`、`mv`、`tree`、`stat`、`read`、`abstract`、`overview`、`grep`、`glob` |
| **SearchService / Retrieve** | 上下文检索 | 意图分析（`IntentAnalyzer`）、目录范围全局检索（`HierarchicalRetriever`）、可选重排（Rerank） |
| **SessionService / Memory** | 会话与记忆 | 消息记录、使用追踪、会话归档、按 `MemoryType` Schema 提取记忆（`ExtractLoop`）并以增量补丁合并写回（`MemoryUpdater`），由 `SessionCompressorV3` 编排 |
| **ResourceService / Parse** | 上下文提取 | 文档解析（PDF/Markdown/HTML/代码）、目录树构建（`TreeBuilder`）、异步 L0/L1 语义生成 |
| **PackService** | 迁移与备份 | `export_ovpack`、`import_ovpack`、`backup_ovpack`、`restore_ovpack` |
| **DebugService** | 运行诊断 | 通过 `ObserverService` 查看队列、存储和模型状态 |
| **Storage（VikingFS）** | 统一存储层 | 封装 RAGFS 内容存储与向量索引的虚拟 URI 文件系统 |

## 核心数据流

### 1. 上下文导入

```text
输入 → Parser → TreeBuilder → ResourceProcessor → RAGFS → SemanticQueue → 向量库
```

Parser 将原始资源解析为文件与目录树（是否调用模型取决于所选 Parser），`TreeBuilder` 确定目标 URI，`ResourceProcessor` 将文件写入 RAGFS 并将语义处理任务加入队列，`SemanticQueue` 随后异步自底向上生成 L0/L1 摘要并建立向量索引。

### 2. 上下文检索

```text
查询 → 意图分析 → 全局检索 → 可选重排（Rerank）→ 排序结果
```

`search` 通过意图分析生成 0–5 条带上下文类型的查询（`TypedQuery`；`find` 直接执行检索），在权限允许的范围内执行向量搜索，按需对召回候选统一执行一次重排（Rerank），最终按相关性返回上下文。

### 3. 会话提交

```text
消息 → 归档边界 → 归档（L0/L1）→ 记忆提取 → RAGFS + 向量库
```

提交会话时，系统按提交参数划分归档边界（默认归档当前全部消息），为历史片段生成 L0/L1 归档，再按记忆策略与 `MemoryType` Schema 提取记忆并写入双层存储。

## 双层存储架构

OpenViking 将完整文件内容与语义检索索引分离，使文件读取和向量查询可以独立配置与扩展。

<StorageLayersDiagram />

| 存储层 | 职责 | 存储内容 |
| --- | --- | --- |
| **RAGFS**（AGFS 的 Rust 重写实现） | 内容存储 | L0/L1/L2 文件（`.abstract.md`、`.overview.md`、源文件）及多媒体资产 |
| **向量库** | 语义与标量索引 | URI、父目录 URI、密集/稀疏向量、元数据及检索文本（摘要；记忆记录的正文存入 `abstract` 字段，上限 50,000 字节） |

双层分离后，文件 API 直接从 RAGFS 读取完整原文，检索接口则可直接返回索引中的摘要文本，无需逐一读取源文件。备份与访问控制需同时覆盖两层存储。

### VikingFS 虚拟文件系统

VikingFS 将 `viking://` URI 映射到 RAGFS 中的多租户物理路径，并协调双层变更：

```text
viking://resources/docs/auth  →  /local/{account_id}/resources/docs/auth
viking://~/memories           →  /local/{account_id}/user/{user_id}/memories
viking://~/skills             →  /local/{account_id}/user/{user_id}/skills
```

完成语义处理的目录通常包含以下结构：

```text
viking://resources/docs/auth/
├── .abstract.md   # L0 摘要（语义处理完成前可能不存在）
├── .overview.md   # L1 概览（仅生成 L0 时可能不存在）
└── *.md           # L2 完整正文
```

文件系统变更会同步协调索引：`rm` 会递归删除向量库中匹配该 URI 前缀的记录，`mv` 会更新向量库中的 `uri` 和 `parent_uri`。目录摘要刷新可能异步继续执行，异常中断时可能出现短暂不一致（详见[文件系统 API](../reference/api/filesystem.md)与[可靠性与恢复](reliability.md)）。

### 内容存储后端（RAGFS / AGFS）

RAGFS 提供 POSIX 风格接口并支持多种底层存储：

- `localfs`：本地文件系统（`path`）
- `s3fs`：S3 兼容对象存储（`bucket`、`endpoint`）
- `memory`：内存存储（测试用）

默认采用单后端模式。配置 `storage.agfs.backups` 后进入**主备多写模式**：顶层 `storage.agfs.backend` 仍是唯一直接读取来源并独占分区 V2 元数据，`storage.agfs.backups.items[]` 在后台异步备份写入，客户端接口保持不变。详见[存储与缓存](../operate/storage/storage-and-cache.md)。

### 向量库后端与本地记录格式

支持的向量后端包括 `local`（本地持久化）、`http`（远程服务）、`volcengine`（支持中国大陆服务的火山引擎 VikingDB 与全球服务的 BytePlus VikingDB；连接 BytePlus 时需将 `console_host` 与 `data_host` 设置为 BytePlus 主机名）与 PostgreSQL `pgvector`（见[向量后端](../operate/storage/vector-backends.md)）。每条上下文记录包含 `id`、`uri`、`parent_uri`、`context_type`、`is_leaf`、`vector`、`sparse_vector`、`abstract`、`name`、`description`、`created_at` 与 `active_count`。

**本地记录格式兼容性**：本地向量后端会将非向量字段打包为 JSON。当前写入的记录和 Delta 日志改用带 32 位长度前缀的 `text` 字段存储该 JSON，解除了原有 65,535 字节上限，不再截断内容。历史未分版本记录仍可直接读取，并在后续更新时按需升级，无需全库重写或重新计算向量（Embedding）。但该格式仅为**单向兼容**：旧版 OpenViking 无法读取新版记录，如需降级，必须恢复首次写入新格式之前的备份。

## 设计原则与边界

- **存储层职责单一**：存储层只负责 RAGFS 读写与基础向量/标量过滤，意图分析与重排（Rerank）均位于检索层。
- **渐进式加载**：借助 L0/L1/L2 分层，Agent 可先筛选目录再按需加载 L2 原文。
- **异步一致性边界**：摘要生成与主备备份写入均为异步流程，在判断新导入内容已完全可检索前应检查任务完成状态。

## 概念阅读地图

| 主题 | 核心内容 |
| --- | --- |
| [上下文模型](context-model.md) | 四类上下文（资源、记忆、技能、规则）与 L0/L1/L2 分层加载 |
| [Viking URI](viking-uri.md) | URI 寻址规范、空间划分（`resources`、`user`、`agent` 及内部作用域）与解析规则 |
| [提取与检索](extraction-and-retrieval.md) | 文档解析与异步语义流水线、`find` 与 `search` 区别及目录范围检索 |
| [会话与记忆](sessions-and-memory.md) | 会话生命周期、归档边界与结构化记忆提取/去重机制 |
| [可靠性与恢复](reliability.md) | 路径锁、崩溃恢复、队列状态与任务完成语义 |
| [多租户与访问控制](multi-tenant-and-access.md) | 账号（Account）、用户（User）、Peer 隔离模型与层次化资源 ACL |
| [安全与隐私](security-and-privacy.md) | 基于信封加密的静态数据加密、密钥层次与隐私自动脱敏/还原 |
| [监控与观测](../operate/observability/monitoring.md) | Prometheus `/metrics`、遥测与队列/存储观测 |
| [规则（Beta）](../guides/features/rules.md) 与 [VikingBot](../guides/vikingbot.md) | 编译式强约束规则与内置多渠道 Agent |
