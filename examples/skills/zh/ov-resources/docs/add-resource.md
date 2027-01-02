# 导入资源（`ov add-resource`）

`ov add-resource` 将外部资源导入 OpenViking 的上下文数据库。默认写入账号共享资源目录 `viking://resources/`，也可以指定当前用户或特定交互对象（peer）的资源根目录。

## 支持的来源

| 类型 | 示例 |
|---|---|
| 本地文件 | `./docs/api.md`、`./team_building.jpg`、`/User/volcengine/Documents/profile.pdf` |
| 本地目录 | `/User/volcengine/Photo/Travels/2026/` |
| ZIP 压缩包 | `./docs-of-project.zip`（在服务端解压） |
| URL | `https://example.com/guide.md`、`https://arxiv.org/pdf/2602.09540` |
| Git 仓库 | `https://github.com/volcengine/OpenViking`、`git@code.xxxx.org:viking/viking.git` |

## 基本用法

```bash
# 从 URL 导入
ov add-resource https://github.com/volcengine/OpenViking
ov add-resource https://arxiv.org/pdf/2602.09540

# 从本地文件导入
ov add-resource ./docs/api-spec.md
ov add-resource ./team_building.jpg
ov add-resource /User/volcengine/Documents/project.docx

# 从本地目录导入
ov add-resource /User/volcengine/Photo/Travels/2026/ --include "*.jpg,*.jpeg,*.png"

# 从 ZIP 压缩包导入
ov add-resource ./docs-of-project.zip
```

## 目标位置

资源默认写入共享目录 `viking://resources/`。可以用 `--to` 或 `--parent` 指定其他位置：

```bash
# 指定完整目标 URI（目标须不存在）
ov add-resource ./docs --to "viking://resources/2026/2026-01-01/"

# 放入已有父目录
ov add-resource ./docs --parent "viking://resources/docs/"

# 放入当前用户的私有资源目录
ov add-resource ./docs --parent "viking://~/resources/docs/"

# 放入指定交互对象的私有资源目录
ov add-resource ./docs --parent "viking://user/alice/peers/web-visitor-alice/resources/docs/"

# 父目录不存在时自动创建
ov add-resource ./docs --parent-auto-create "viking://resources/docs/2026/05/07"
ov add-resource ./docs -p "viking://resources/docs/{calendar:today}"
```

`viking://~/resources/...` 是主目录别名，会根据当前认证用户展开为 `viking://user/{user_id}/resources/...`。不再接受省略用户 ID 的写法 `viking://user/resources/...`；错误信息会提示改用 `viking://~/...`。`peer_id` 必须是 `web-visitor-alice` 这样的安全单段标识符；包含 `:`、`+`、`.`、`..` 或路径分隔符的值会被拒绝。

## 控制异步处理

语义处理异步执行。要等待处理完成，请使用 `--wait`：

```bash
# 等待完成
ov add-resource ./docs --wait

# 提交后直接返回（默认）
ov add-resource ./docs
```

`wait=false` 时，非 Git 来源在上传、解析和收尾完成后返回；Git 来源则在预检后返回。可用返回的 `task_id` 调用 `GET /api/v1/tasks/{task_id}`，或使用 `ov observer queue` 跟踪进度。

## 定时刷新（`--watch-interval`）

创建监视任务，定期重新导入资源：

```bash
# 每 60 分钟刷新一次，绑定到固定 URI
ov add-resource https://github.com/volcengine/OpenViking \
  --to "viking://resources/repos/OpenViking" \
  --watch-interval 60

# 每 30 分钟刷新一次，绑定到导入时返回的 root_uri
ov add-resource https://example.com/spec.md --watch-interval 30

# 取消对同一目标的监视
ov add-resource https://github.com/volcengine/OpenViking \
  --to "viking://resources/repos/OpenViking" \
  --watch-interval 0
```

`--watch-interval` 的单位为分钟。`> 0` 表示创建或更新；`<= 0` 表示取消。长期监视建议用 `--to` 指定稳定的目标 URI。

## 过滤选项

```bash
# 仅导入匹配的文件
ov add-resource ./project --include "*.py,*.md"

# 排除匹配的文件
ov add-resource ./project --exclude "*.tmp,*.log"

# 忽略指定名称的目录
ov add-resource ./project --ignore-dirs "node_modules,target,.git"

# 保留目录结构
ov add-resource ./project --preserve-structure
```

扫描本地目录时，会按标准 Git 语义应用 `.gitignore` 规则。还可通过 `ignore_dirs`、`include` 和 `exclude` 进一步限定导入范围。

## CLI 输出

默认表格格式：

```
Note: Resource is being processed in the background.
Use 'ov wait' to wait for completion, or 'ov observer queue' to check status.
status       success
root_uri     viking://resources/01-overview
task_id      uuid-xxx
```

JSON 格式（`-o json`）：

```json
{
  "status": "success",
  "root_uri": "viking://resources/01-overview",
  "task_id": "uuid-xxx"
}
```

使用 `--wait` 时，响应包含 `queue_status`，列出 `pending`、`processing` 和 `completed` 的数量。

## 主要参数

| 参数 | 说明 |
|---|---|
| `--to` | 完整目标 URI（与 `--parent` 互斥） |
| `--parent` / `-p` | 父目录 URI |
| `--parent-auto-create` | 父目录不存在时自动创建 |
| `--reason` | 添加资源的原因（实验性） |
| `--instruction` | 处理指令（实验性） |
| `--wait` | 等待语义处理完成再返回 |
| `--strict` | 使用严格模式 |
| `--ignore-dirs` | 要忽略的目录名，以逗号分隔 |
| `--include` | 要包含的文件模式（glob） |
| `--exclude` | 要排除的文件模式（glob） |
| `--watch-interval` | 定时刷新间隔，单位为分钟 |

## 注意事项

- `path` 与 `temp_file_id` 互斥。
- `to` 与 `parent` 互斥。
- `to` 指向已有资源时，会触发增量更新。
- 对于 `wait=false` 的 Git 仓库，OpenViking 会验证仓库、解析目标 URI、预留 `root_uri` 后立即返回。克隆、解析和收尾在后台继续进行。
- 如需直接创建或更新纯文本，使用 `ov write`，而不是 `add_resource`。
