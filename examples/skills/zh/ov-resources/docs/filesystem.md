# 文件系统操作

OpenViking 为 `viking://resources/` 命名空间提供类似 Unix 的文件系统操作。

## 读取操作

### `ov read`：读取 L2 全文

```bash
ov read viking://resources/docs/api.md
```

只接受文件 URI。传入目录时返回 `INVALID_ARGUMENT`（400），并附带结构化字段 `details.expected="file"` 和 `details.actual="directory"`，便于客户端改用 `ov ls`。

参数：`uri`（必填）、`offset`（起始行号，从 0 开始）、`limit`（读取行数，-1 表示全部）。

### `ov abstract`：读取 L0 摘要（约 100 个 token）

```bash
ov abstract viking://resources/docs/
```

仅适用于目录。

### `ov overview`：读取 L1 概览

```bash
ov overview viking://resources/docs/
```

仅适用于目录。

### `ov ls`：列出目录内容

```bash
# 列出目录条目
ov ls viking://resources/

# 只显示路径
ov ls viking://resources/ --simple

# 递归列举
ov ls viking://resources/ --recursive
```

参数：`uri`（必填）、`--simple`、`--recursive`、`--show-all-hidden`、`--node-limit`。

条目字段：`name`、`size`、`mode`、`modTime`、`isDir`、`uri`、`meta`。

### `ov tree`：查看目录树

```bash
ov tree viking://resources/my-project/
```

参数：`uri`（必填）、`--show-all-hidden`、`--node-limit`、`--level-limit`。

### `ov stat`：查看文件或目录状态

```bash
ov stat viking://resources/docs/api.md
ov stat viking://resources/docs
```

对于目录，返回 `count`（估算的条目数）。`isLocked` 表示该路径上是否持有路径锁，或其祖先目录上是否持有 TreeLock。

## 写入操作

### `ov write`：更新或创建文件

```bash
ov write viking://resources/docs/api.md \
  --content "# Updated API\n\nFresh content." \
  --wait
```

写入模式：
- `replace`（默认）：覆盖已有文件；文件不存在时创建。
- `append`：向已有文件追加内容；文件不存在时，使用所给内容创建文件。
- `create`：仅在文件不存在时创建；文件已存在则返回 `409 ALREADY_EXISTS`。

无论采用哪种模式，新建文件都支持 `.md`、`.txt`、`.json`、`.yaml`、`.yml`、`.toml`、`.py`、`.js` 或 `.ts` 后缀。`--wait` 等待语义和向量更新完成再返回。缺少的父目录会自动创建。

不能直接写入自动生成的语义文件：`.abstract.md` 和 `.overview.md`。

### `ov mkdir`：创建目录

```bash
ov mkdir viking://resources/new-project/
ov mkdir viking://resources/new-project/ --description "API docs directory"
```

`--description` 会将说明写入 `.abstract.md` 并加入 L0 向量化队列。

## 删除和移动操作

### `ov rm`：删除文件或目录

```bash
# 删除单个文件
ov rm viking://resources/docs/old.md

# 递归删除目录
ov rm viking://resources/old-project/ --recursive
```

`rm` 是幂等操作：URI 格式正确但路径不存在时，删除仍然成功。无效的 URI 格式会返回 `INVALID_URI`。递归删除会返回 `estimated_deleted_count`。

### `ov mv`：移动文件或目录

```bash
ov mv viking://resources/old-name/ viking://resources/new-name/
```

## 搜索操作

### `ov grep`：用正则表达式搜索内容

```bash
ov grep "authentication" --uri viking://resources/ --ignore-case
```

参数：`uri`、`pattern`（必填）、`--ignore-case`、`--exclude-uri`、`--node-limit`、`--level-limit`。

响应中的 `matches` 包含 `uri`、`line` 和 `content`。

### `ov glob`：用 glob 模式匹配文件

```bash
ov glob "**/*.md" --uri viking://resources/
ov glob "**/*.py" --uri viking://resources/
```

参数：`pattern`（必填）、`--uri`、`--node-limit`。

## WebDAV

OpenViking 在 `/webdav/resources` 提供基本的 WebDAV 接口：

- 只开放资源，不开放记忆、技能或会话。
- `PUT` 只接受 UTF-8 文本。
- 支持的方法：`OPTIONS`、`PROPFIND`、`GET`、`HEAD`、`PUT`、`DELETE`、`MKCOL`、`MOVE`。
- 自动生成的语义文件和内部文件不可见。
- `PUT` 不会自动创建父集合；请先使用 `MKCOL`。
- 创建或替换文件会触发语义内容生成。
