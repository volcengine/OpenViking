# 语义搜索（`ov find` / `ov search`）

OpenViking 提供两条语义搜索命令，可从资源、记忆和技能中检索上下文。

## `ov find`：纯向量相似度搜索

按层级进行向量相似度搜索，不使用会话上下文，适合简单、直接的查询。

```bash
# 在全部上下文中搜索
ov find "how to handle API rate limits"

# 在指定 URI 范围内搜索
ov find "authentication flow" --uri "viking://resources/my-project"

# 限制结果数量并设置相关性阈值
ov find "error handling" --node-limit 5 --threshold 0.3

# 按时间过滤
ov find "invoice" --after 7d --time-field created_at

# 按层级过滤（仅 L0）
ov find "overview" --level 0

# 指定多个层级
ov find "details" -L 1,2
```

## `ov search`：结合上下文和意图分析进行搜索

在 `find()` 的基础上加入会话上下文理解和意图分析，更适合对话式查询。

```bash
# 结合会话上下文搜索
ov search "best practices" --session-id abc123

# 设置时间范围
ov search "watch vs scheduled" --after 2026-03-15 --before 2026-03-20

# 不指定会话也会进行意图分析
ov search "how to implement OAuth 2.0 authorization code flow"

# 按层级过滤
ov search "best practices" --level 0
ov search "how to implement OAuth" -L 1,2
```

## 如何选择搜索命令

| 对比项 | `find` | `search` |
|--------|--------|----------|
| 意图分析 | 不支持 | 支持 |
| 会话上下文 | 不使用 | 使用 |
| 查询扩展 | 不支持 | 支持 |
| 默认结果上限 | 10 | 10 |
| 适用场景 | 简单查询 | 对话式搜索 |

## 常用参数

| 参数 | 说明 |
|---|---|
| `--uri` | 只搜索指定 URI 前缀下的内容 |
| `--node-limit` / `--limit` | 返回的最大结果数 |
| `--threshold` / `--score-threshold` | 最低相关性得分（0–1） |
| `--after` | 起始时间（`2h`、`7d` 或 ISO 8601 时间） |
| `--before` | 截止时间（`30m` 或 ISO 8601 时间） |
| `--time-field` | `updated_at`（默认）或 `created_at` |
| `--level` / `-L` | 限定层级：`0`、`1`、`2`、`0,1,2` |
| `--peer-id` | 交互对象的稳定 ID |
| `--session-id` | 用于上下文搜索的会话 ID（仅 `search` 支持） |

## 搜索结果结构

结果按 `context_type` 分组：

```json
{
  "memories": [],
  "resources": [
    {
      "uri": "viking://resources/docs/auth.md",
      "context_type": "resource",
      "level": 2,
      "score": 0.95,
      "abstract": "OAuth 2.0 best practices...",
      "overview": "This guide covers...",
      "match_reason": "Context-aware match: OAuth login best practices"
    }
  ],
  "skills": [],
  "total": 1,
  "query_plan": {
    "reasoning": "User is asking about OAuth implementation...",
    "queries": [...]
  }
}
```

只有 `search` 的结果包含 `query_plan`。

## 用 URI 限定搜索范围

```bash
# 只搜索资源
ov find "authentication" --uri "viking://resources"

# 只搜索记忆
ov find "preferences" --uri "viking://~/memories"

# 只搜索技能
ov find "web search" --uri "viking://~/skills"

# 搜索指定项目
ov find "API endpoints" --uri "viking://resources/my-project"
```

## 结合搜索与浏览

```bash
# 第一步：通过语义搜索找到相关目录
ov find "authentication" --uri "viking://resources/project-A"

# 第二步：读取概览，了解上下文
ov overview viking://resources/project-A/backend

# 第三步：读取具体文件内容
ov read viking://resources/project-A/backend/auth.md
```
