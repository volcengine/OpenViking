---
description: 使用 OpenViking 的 BM25 全文关键词检索、Rust 正则 grep（索引加速与 strict 文件系统直扫）以及多根路径通配 glob 精确查找代码、标识符、错误码与文件。
---

# 关键词、正则与路径搜索

向量语义检索擅长理解意图与同义表达，但在查找**精确函数名、错误码、配置键、日志片段或文件路径**时，词面与模式匹配更直接可靠。OpenViking 提供三档精确检索工具，全部原生支持路径前缀、显式标签（`--tags k=v`）和 ACL / Peer 权限隔离：

| 工具 | 匹配方式 | 适用场景 | 依赖条件 |
| --- | --- | --- | --- |
| **`search --search-type keywords`** | BM25 全文相关性打分 | 术语、错误码、标识符、长文档词面相关性排序 | 远程 VikingDB 后端 |
| **`search --search-type hybrid`** | ANN 向量 + BM25 全文双路召回后融合重排 | 既有精确术语/错误码又有语义描述的混合查询 | 支持全文索引的后端（VikingDB / openGauss 等） |
| **`grep`** | Rust `regex` 逐行正则匹配 | 精确代码符号、配置项、带上下文行的全文查找 | 所有部署模式（有全文索引时自动加速，支持 `strict` 直扫） |
| **`glob`** | Shell 路径通配（`*`、`**`、`?`、`[]`） | 按文件名或目录层级定位文件与目录 | 所有部署模式 |

完整 HTTP 与多语言 SDK 参数见[检索 API](../reference/api/retrieval.md)。

## BM25 全文关键词检索

将 `ov search` 的 `--search-type` 设为 `keywords`，即可使用 BM25 全文召回替代向量检索。支持叠加 `--uri` 路径前缀、`--tags` 标签过滤、时间窗口与重排，并可通过 `--args` 调节 BM25 参数：

```bash
# 按错误码或精确符号在文档目录内执行 BM25 检索
ov search "ERR_PATH_LOCK_TIMEOUT" --search-type keywords \
  --uri viking://resources/docs

# 结合标签过滤并自定义 BM25 参数（bm25_k1 > 0, bm25_b ∈ [0, 1]）
ov search "SessionCompressorV3" --search-type keywords \
  --uri viking://resources/codebase \
  --tags team=core \
  --args '{"bm25_k1":1.5,"bm25_b":0.75}'
```

使用边界：
- 须提供非空 `query`，不接受 `--image`（多模态图片仅用于语义检索）。
- `--args` 支持 `bm25_k1`（词频饱和度，`> 0`）、`bm25_b`（文档长度归一化，`[0, 1]`）与 `post_process_input_limit`（`limit`–`2000000`）；传入未知键会直接报错。
- 适合与[语义检索与多维过滤](retrieval.md)搭配：先用 `keywords` 查专有名词/错误码，再用 `semantic` 查概念与设计方案。

## 混合检索（`hybrid`）

将 `--search-type` 设为 `hybrid` 时，OpenViking 会并发执行 ANN 向量召回与 BM25 全文召回，按 URI 去重后用归一化 RRF 融合候选，再交给现有重排流程统一打分；未配置重排或重排失败时使用融合分数：

```bash
ov search "ERR_PATH_LOCK_TIMEOUT 路径锁超时处理" --search-type hybrid \
  --uri viking://resources/docs
```

使用边界：须提供非空 `query`，不支持 `--image` 和 `--search-as-item`；需要支持全文索引的后端；`--args` 的 BM25 参数同样适用。

## 正则内容搜索（`grep`）

`grep` 基于 Rust `regex` 引擎逐行匹配文件内容（不支持环视与反向引用），支持一次传入 1–10 条 `-u/--uri` 根路径、`-x/--exclude-uri` 排除前缀、`-i` 忽略大小写、`-b`/`-a` 上下文行和 `--tags` 预过滤：

```bash
# 在多个目录内搜索配置项并显示前后 2 行上下文，排除归档目录
ov grep "recall_rewrite_timeout_s" \
  -u viking://resources/docs -u viking://resources/codebase \
  -x viking://resources/docs/archive \
  -b 2 -a 2 --tags env=prod

# 忽略大小写并输出命中文件标签
ov grep "token_header_prefix" -u viking://resources/docs -i -f tags
```

### 索引候选加速 vs `strict` 严格直扫

| 模式 | 行为 | 适用场景 |
| --- | --- | --- |
| **默认（`strict=false`）** | 存在全文索引时先通过索引快速召回候选文件，再对候选执行正则匹配；响应中会附带 `notice` 提示结果来自索引候选 | 大规模仓库下的日常快速搜索 |
| **严格直扫（`strict=true`）** | 跳过全文索引候选，直接遍历扫描文件系统原文（仍受 `node_limit`、`level_limit` 和 ACL 约束） | 审计、迁移核查或要求 100% 不漏检的精确扫描 |

HTTP / SDK 中启用严格直扫示例：

```bash
curl -sS -X POST "http://127.0.0.1:1933/api/v1/search/grep" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: $API_KEY" \
  -d '{
    "uri": "viking://resources/docs",
    "pattern": "ov_privacy:[a-z0-9_-]+:",
    "before_context": 1,
    "after_context": 1,
    "strict": true
  }'
```

返回结果包含 `matches[]`（含 `uri`、`line`、`size`、`content` 及可选上下文行）与 `count`；当命中数达到 `node_limit`（默认 `256`）或 BM25 候选达上限时，响应会显式标记 `limit_reached` / `candidate_limit_reached`。

## 通配符路径匹配（`glob`）

`glob` 按标准通配符（`*`、`**`、`?`、`[]`）相对 1–10 条起始根 URI 匹配文件与目录，结果按 URI 顺序合并去重：

```bash
# 查找用户私有和账号共享目录下的全部 SKILL.md
ov glob "**/SKILL.md" -u viking://~/skills -u viking://agent/skills

# 结合标签过滤，并附加元数据字段（返回结构化条目对象）
ov glob "**/*.md" -u viking://resources/docs \
  --tags team=security \
  -f uri,size,mtime,tags
```

- 默认返回匹配 URI 字符串列表；传入 `--tags` 或 `-f/--fields` / `extra_fields`（支持 `name,uri,path,type,size,mode,mtime,locked,id,tags,metadata`）后返回包含所请求字段的条目对象数组。

## 相关文档

- [语义检索与多维过滤](retrieval.md) — `find`、`search`、路径前缀、Tag、时间衰减与多模态检索
- [上下文组装与召回调优](context-assembly.md) — `search --mode context` 预算组装与插件延迟调优
- [文件系统](filesystem.md) — `ov ls`、`ov tree`、`ov read` 与 `ov attrs set-tags`
- [检索 API](../reference/api/retrieval.md) — BM25、`grep` 与 `glob` 完整参数与错误码
