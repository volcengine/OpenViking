# OVPack 导入、导出、备份和恢复

OVPack 是用于备份和迁移 OpenViking 资源树的 `.ovpack` 归档格式。这些操作需要 ROOT 或 ADMIN 权限。

## 导出（`ov export`）

将指定 URI 下的资源打包为 `.ovpack` 文件。

```bash
# 导出资源树
ov export viking://resources/my-project/ ./exports/my-project.ovpack

# 包含稠密向量快照
ov export viking://resources/my-project/ ./exports/my-project.ovpack --include-vectors
```

ZIP 包将用户内容存放在 `<root>/files/`，元数据存放在 `<root>/_ovpack/`：
- `manifest.json`：条目清单，包含 `path`、`size`、`sha256` 和 `content_sha256`。
- `index_records.jsonl`：可迁移的索引标量字段。
- `dense.f32`：纯稠密 float32 向量快照（使用 `--include-vectors` 时生成）。

混合索引不支持导出向量快照。

## 导入（`ov import`）

将 `.ovpack` 文件还原到指定目标位置。

```bash
# 基本导入
ov import ./exports/my-project.ovpack viking://resources/imported/

# 显式指定冲突处理策略
ov import ./exports/my-project.ovpack viking://resources/imported/ --on-conflict overwrite

# 要求提供兼容的稠密向量快照
ov import ./exports/my-project.ovpack viking://resources/imported/ --vector-mode require
```

冲突处理策略：`fail`（默认）、`overwrite`、`skip`。
向量模式：`auto`（默认）、`recompute`、`require`。

## 备份（`ov backup`）

将所有公共作用域根目录（`resources`、`user`、`agent`、`session`）备份为仅供恢复使用的 `.ovpack` 文件。

```bash
ov backup ./backups/openviking.ovpack
ov backup ./backups/openviking.ovpack --include-vectors
```

## 恢复（`ov restore`）

将 `ov backup` 生成的备份包恢复到原公共作用域根目录。

```bash
ov restore ./backups/openviking.ovpack --on-conflict overwrite
ov restore ./backups/openviking.ovpack --on-conflict overwrite --vector-mode require
```

普通导入命令不接受备份包。会话文件会恢复，但不进行向量化。

## 注意事项

- 缺少清单的包会被拒绝。
- 会校验文件大小、`sha256` 和 `content_sha256`，以确认内容完整性。
- 导入时会重新生成运行时字段（`id`、`uri`、`account_id`、`created_at`、`updated_at`）。
- 顶层作用域包（例如 `viking://resources/`）必须导入到 `viking://`。
