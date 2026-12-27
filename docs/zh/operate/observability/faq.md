---
description: 关于 OpenViking 基础概念、安装配置、检索调优、会话与记忆提取及常见故障排查的高频问答。
---

# 常见问题（FAQ）

## 基础概念

### OpenViking 是什么？解决什么问题？

OpenViking 用文件系统组织 Agent 的资源、记忆和技能，支持按路径浏览、语义检索与按需分层读取，并将从会话中提取的偏好与经验沉淀下来供后续任务复用。

它主要解决构建 Agent 时的四个痛点：

- **上下文碎片化**：记忆、资源、技能分散在不同位置，难以统一治理
- **检索效果不佳**：平铺式切块丢失目录结构与上下文语境
- **检索过程黑盒**：召回异常时缺乏可观测手段定位原因
- **记忆迭代受限**：缺少跨会话持续演进的任务记忆

应用需要将检索与会话提交接入自己的执行链路；单纯部署服务端并不会自动为 Agent 注入上下文。建议先通过[快速开始](../../getting-started/quickstart.md)导入并检索一份资料，再按需参考 [Agent 集成概览](../../agents/overview.md)。

### OpenViking 和传统向量数据库有什么本质区别？

传统向量数据库聚焦向量存储和相似度检索；OpenViking 在此之上提供上下文目录、分层摘要、资源导入、会话管理与记忆提取能力。

| 需求 | OpenViking 提供的能力 |
| --- | --- |
| 组织上下文 | 通过 `viking://` 路径统一管理资源、记忆与技能 |
| 检索内容 | 在目录与权限范围内执行向量检索，可选意图分析与 Rerank |
| 控制读取量 | 先读目录摘要（L0）或概览（L1），再按需加载全文（L2） |
| 复用会话经验 | 提交会话后按记忆策略提取并更新长期记忆 |
| 排查检索问题 | 通过日志、Operation Telemetry 与指标追踪检索链路 |

若应用只需对已有向量做相似度查询，应先评估现有向量库是否已够用；建议用真实业务数据与代表性问题对比召回质量、读取量、延迟与成本后再选型。

### 什么是 L0/L1/L2 分层模型？

Agent 先读取简短摘要定位目标，再按需加载正文，减少无关内容挤占上下文窗口：

| 层级 | 内容 | 默认目标长度 | 用途 |
| --- | --- | --- | --- |
| L0 | 目录摘要（`.abstract.md`） | 256 字符 | 检索与快速筛选 |
| L1 | 目录概览（`.overview.md`） | 4,000 字符 | 导航与精排 |
| L2 | 原始文件或解析正文 | 无统一上限 | 按需读取细节 |

L0/L1 为目录级伴随文件，是否可用取决于处理状态和配置。资源目录的 L1 开头为生成摘要（按 `semantic.overview_max_chars` 截断），末尾为导航指引；自动生成的 L0 尽量从 L1 取完整句子直至 `semantic.abstract_max_chars`（首句超限时保留完整首句）。详见[上下文模型](../../concepts/context-model.md)。

### Viking URI 是什么？

Viking URI（`viking://{scope}/{path}`）是 OpenViking 的统一资源标识符，用于精确定位任意上下文：

```text
viking://
├── resources/              # 共享知识库：文档、代码、网页等
│   └── my_project/
├── user/
│   └── {user_id}/          # 用户私有上下文（别名：viking://~/）
│       ├── memories/       # 用户记忆
│       ├── resources/      # 用户私有资料
│       ├── skills/         # 用户私有技能（默认）
│       ├── peers/{peer_id}/
│       │   ├── memories/   # Peer 记忆
│       │   └── resources/  # Peer 资料
│       └── sessions/       # 会话与归档历史
└── agent/                  # 可选的账号级共享 Agent 能力
    └── skills/             # 共享技能
```

## 安装与配置

### 环境要求是什么？

- **Python**：3.10 及以上
- **编译工具**（仅从源码安装或无预编译包平台需要）：Rust/Cargo、GCC 9+ 或 Clang 11+
- **必需模型**：Embedding 提供方（火山引擎 Doubao、OpenAI、VikingDB、Jina 或本地 Ollama）
- **可选模型**：VLM（多模态解析、摘要与记忆提取）和 Rerank（提升检索精度）

### OpenViking 如何访问 AGFS/RAGFS 文件系统？

OpenViking 通过 Rust 绑定（`ragfs_python` / `RAGFSBindingClient`）在 Python 进程内直接执行 RAGFS 逻辑，共享库随预编译 wheel 分发（使用远程存储后端时仍会发起网络请求）。

::: warning 注意
OpenViking 已移除废弃的 AGFS HTTP 客户端模式。服务端文件系统访问仅通过进程内 Rust 绑定完成；这不影响 OpenViking Server HTTP API、`ov` CLI 或 `SyncHTTPClient` / `AsyncHTTPClient`。
:::

### 遇到 `"AGFS binding library not found"` 怎么办？

通常表示 RAGFS 共享库缺失或加载失败。先确认当前 Python 版本与平台存在预编译 wheel 并重新安装（`pip install openviking --upgrade --force-reinstall`）；仅在无对应 wheel 或需改动原生代码时[从源码构建](https://github.com/volcengine/OpenViking/blob/main/docs/repository/CONTRIBUTING_CN.md)。

### 如何配置 OpenViking？

创建 `~/.openviking/ov.conf`（默认自动加载，也可通过 `OPENVIKING_CONFIG_FILE` 或 `--config` 指定路径），替换下方示例模型与凭据；完整字段见[服务端配置参考](../../reference/config/server.md)：

```json
{
  "embedding": {
    "dense": {
      "provider": "volcengine",
      "api_key": "your-api-key",
      "model": "doubao-embedding-vision-251215",
      "dimension": 1024,
      "input": "multimodal"
    }
  },
  "vlm": {
    "provider": "volcengine",
    "api_key": "your-api-key",
    "model": "doubao-seed-2-0-lite-260428",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3"
  },
  "rerank": {
    "provider": "vikingdb",
    "ak": "your-access-key",
    "sk": "your-secret-key",
    "model_name": "doubao-seed-rerank",
    "model_version": "251028"
  },
  "storage": {
    "workspace": "./data",
    "agfs": { "backend": "local" },
    "vectordb": { "backend": "local" }
  }
}
```

### 支持哪些 Embedding 提供方和文件格式？

- **Embedding 提供方**（支持 Dense、Sparse、Hybrid 模式）：`volcengine`、`openai`、`vikingdb`、`jina`、`ollama`（本地 OpenAI 兼容服务，无需 API Key）。
- **文件格式**：文本（`.txt`、`.md`、`.json`、`.yaml`）、代码（`.py`、`.js`、`.ts`、`.go`、`.java`、`.cpp` 等）、文档（`.pdf`、`.docx`）、图片（`.png`、`.jpg`、`.jpeg`、`.gif`、`.webp`）、视频（`.mp4`、`.mov`、`.avi`）与音频（`.mp3`、`.wav`、`.m4a`）。

## 核心功能

### 如何初始化 Python SDK 并操作文件系统、资源与会话？

模型与存储配置统一由服务端 `ov.conf` 管理，客户端通过 HTTP 连接：

```python
from openviking_sdk import SyncHTTPClient, TextPart

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

# 添加资源并等待处理完成
client.add_resource(
    path="./document.pdf",
    parent="viking://resources",
    options={"reason": "项目技术文档"},
)
client.wait_processed()

# 类 Unix 文件浏览与分层读取
items = client.ls(uri="viking://resources/")
abstract = client.abstract(uri="viking://resources")
overview = client.overview(uri="viking://resources")
content = client.read(uri="viking://resources/doc.md")

# 会话与记忆提取
session_info = client.create_session()
session = client.session(session_id=session_info["session_id"])
session.add_message(role="user", parts=[TextPart(text="帮我分析这段代码的性能问题")])
session.add_message(role="assistant", parts=[TextPart(text="我来检查一下...")])
session.commit()
```

### 添加资源时 `to` 和 `parent` 有什么区别？

| 维度 | `to` | `parent` |
| --- | --- | --- |
| 传入内容 | 完整最终 URI，**含叶子名** | **已存在的父目录**，叶子名由来源推导 |
| 同名冲突处理 | 原地同步目标目录（删除新来源中不存在的可见条目；保留 `.abstract.md`、`.overview.md`、`.search_tags.json` 等以点号开头的隐藏元数据文件） | 不覆盖，自动重命名为 `name_1`、`name_2`…… 并返回 warning |
| 适用场景 | 路径名确定或原地更新已有资源 | 叶子名由服务端派生（URL/仓库/大文件切分）或不可触碰目标已有内容 |

同时传 `to` 和 `parent` 会报错；两者都留空时行为同 `parent`。`to` 指向 `viking://resources` 等命名空间根时按父目录处理（其他不存在的父目录可传 `options={"create_parent": True}`）。注意 `processing_mode="vectors_only"` 会跳过语义处理，导致保留下来的 `.abstract.md`/`.overview.md` 仍描述旧内容；需同步更新摘要时使用默认 `semantic_and_vectors`。

### `find()` 和 `search()` 有什么区别？

| 特性 | `find()` | `search()` |
| --- | --- | --- |
| 会话上下文与意图分析 | 不使用 | 可选；传入有内容的 `session_id` 且开启 `retrieval.enable_intent` 时调用 LLM |
| 延迟 | Embedding + 检索（+ 可选 Rerank） | 触发意图分析时增加一次 LLM 调用 |
| 适用场景 | 明确的语义直查 | 需要理解上下文的复杂任务 |

### 支持哪些记忆类型？

内置 `profile`、`preferences`、`entities`、`events`、`cases`、`trajectories`、`experiences`（可按策略扩展）。记忆均存储在当前 User 或 Peer 命名空间下，不存在可写的 `viking://agent/memories` 目录，详见[上下文模型](../../concepts/context-model.md)。

## 检索优化

### 如何提升检索质量？分数如何计算？

1. **检查 L0/L1 摘要：** 若 `.abstract.md`/`.overview.md` 偏差较大，可调整导入 `instruction` 或摘要模板。
2. **合理组织目录：** 检索时配合 `target_uri` 缩小范围。
3. **利用会话上下文：** 保持 `retrieval.enable_intent` 开启并向 `search()` 传入 `session_id`。
4. **匹配 Embedding 模态：** 多模态内容使用 `input: "multimodal"`。
5. **评估 Rerank：** 对比启用前后的排序结果（支持 VikingDB、Jev / TypeSafe System One 等，见[服务端配置参考](../../reference/config/server.md)）。

**分数与全局检索机制：** 未启用 Rerank 时直接按向量分数排序并返回最多 `limit` 条（访问频次、更新时间与父目录分数不额外加权）。启用可用 Rerank 时，THINKING 模式在目录、权限与 level 过滤条件下执行一次全局检索召回最多 `2 × limit` 条候选，统一精排后返回最多 `limit` 条（Rerank 失败则回退向量分数）；不会逐层递归目录，也不在精排后发起二次召回。

## 故障排查

### 资源添加后没有被索引

1. **确认异步任务状态：** 新导入可传 `wait=True`，已提交任务通过 `client.get_task(task_id)` 查询而勿重复导入（`pending`/`running` 需继续等待，`failed`/`cancelled` 查看错误详情，见[系统与运维 API](../../reference/api/system-and-ops.md)）。
2. **核对 Embedding 配置：** 检查 `ov.conf` 中的 `api_key`、`model`、`api_base` 与 `dimension`。
3. **检查文件格式与服务端日志：** 确认扩展名在支持列表中并查看服务端日志（客户端 Python 日志设置不会影响远端服务端）。

### 搜索未返回预期结果

1. 确认资源已落库（`client.ls(uri="viking://resources/")`）且导入任务为 `completed`。
2. 检查 `target_uri` 是否范围过窄，尝试放宽目录范围。
3. 用 `client.abstract(uri=...)` 检查 L0 摘要质量，并对比 `find()` 与 `search()`。

### 记忆提取未生效

1. 确认已调用 `session.commit()`（异步模式下检查 commit 任务状态）。
2. 确认 `ov.conf` 已配置可用的 `vlm`。
3. 确认对话包含可提取事实或偏好而非纯闲聊，随后检查 `client.ls(uri="viking://~/memories/")`。

### 性能排查

1. 先通过[监控与排障](monitoring.md)定位瓶颈（队列、模型延迟或存储 I/O），再调整并发。
2. 合理设置 Embedding `batch_size`；本地开发使用 `local` 后端；在 FastAPI 或 Agent 框架等异步事件循环中优先使用 `AsyncHTTPClient`，脚本和 Notebook 使用 `SyncHTTPClient`。

## 开源协议

核心服务端、Web Studio 前端与 VikingBot 采用 **AGPLv3** 协议；SDK、CLI、插件及大多数示例采用 **Apache 2.0** 协议。详见仓库 [LICENSING.md](https://github.com/volcengine/OpenViking/blob/main/LICENSING.md)。

## 相关文档

- [产品概览](../../getting-started/overview.md) 与 [快速开始](../../getting-started/quickstart.md)
- [架构与存储](../../concepts/architecture.md)、[上下文提取](../../concepts/extraction.md) 与 [检索机制](../../concepts/retrieval.md)
- [监控与排障](monitoring.md) 与 [服务端配置参考](../../reference/config/server.md)
