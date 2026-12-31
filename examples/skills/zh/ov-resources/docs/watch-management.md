# 监视任务管理（`ov task watch`）

通过 `ov add-resource --watch-interval` 导入资源时，可以创建监视任务，让资源定时刷新。使用 `ov task watch` 的 CLI 子命令管理这些任务。

## 核心概念

- **创建**：执行 `ov add-resource` 时设置 `watch_interval > 0`，可创建或更新监视任务。
- **绑定目标**：指定 `--to` 时，任务绑定到该 URI；否则绑定到导入后返回的 `root_uri`。
- **调度**：`WatchScheduler` 每 60 秒检查一次到期任务。
- **暂停与恢复**：`is_active` 和 `watch_interval` 相互独立；暂停任务不会丢失刷新间隔。

## 子命令

### `ov task watch ls`：列出监视任务

```bash
# 只列出启用的任务
ov task watch ls --active-only

# 列出全部任务，包括已暂停的任务
ov task watch ls
```

### `ov task watch show`：查看单个任务

```bash
ov task watch show viking://resources/guide.md
ov task watch show <task_id>
```

命令会自动判断查询参数的类型：以 `viking://` 开头时按 URI 查询，否则按任务 ID 查询。

### `ov task watch pause`：暂停任务，保留刷新间隔

```bash
ov task watch pause viking://resources/guide.md
```

将 `is_active=false`，保留 `watch_interval`。

### `ov task watch resume`：恢复已暂停的任务

```bash
ov task watch resume viking://resources/guide.md
```

设置 `is_active=true`。

### `ov task watch update`：更新任务参数

```bash
# 修改刷新间隔
ov task watch update viking://resources/guide.md --interval 30

# 更新添加原因和处理指令
ov task watch update viking://resources/guide.md \
  --reason "Updated docs" \
  --instruction "Focus on API changes"
```

可更新的选项：`--interval`、`--active` / `--no-active`、`--reason`、`--instruction`。

### `ov task watch trigger`：立即触发刷新

```bash
ov task watch trigger viking://resources/guide.md
```

命令立即返回，资源在后台重新导入。

### `ov task watch rm`：移除监视任务

```bash
ov task watch rm viking://resources/guide.md
```

## 任务生命周期速查

| 操作 | 命令 |
|---|---|
| 创建或更新 | `ov add-resource <source> --to <uri> --watch-interval <minutes>` |
| 列出任务 | `ov task watch ls [--active-only]` |
| 查看任务 | `ov task watch show <key>` |
| 暂停 | `ov task watch pause <key>` |
| 恢复 | `ov task watch resume <key>` |
| 调整刷新间隔 | `ov task watch update <key> --interval <minutes>` |
| 立即触发 | `ov task watch trigger <key>` |
| 移除 | `ov task watch rm <key>` |
| 通过 add-resource 取消 | `ov add-resource <source> --to <uri> --watch-interval 0` |

`key` 可以是 `viking://` URI 或任务 ID。
