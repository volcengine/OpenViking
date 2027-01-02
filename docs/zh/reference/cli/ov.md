---
description: ov CLI 客户端的全部命令、子命令与选项速查参考。
---

# ov 命令参考

`ov` 是 OpenViking 的 Rust 命令行客户端（通过 Python 包安装时同时提供 `openviking` 别名，也可通过 `npm install -g @openviking/cli` 独立安装）。HTTP 接口与各语言 SDK 请见[API 概览](../api/overview.md)，`ovcli.conf` 多环境配置与环境变量请见[CLI 配置与多环境管理](./cli-config.md)。

## 调用语法与全局选项

```bash
ov [全局选项] <命令> [参数] [命令选项]
```

首次运行前需确定显示语言（执行 `ov language en` / `ov language zh-CN`，或在非交互环境中设置 `OPENVIKING_LANG`）。`ov` 不提供 `--config` 参数，如需指定其他配置文件请设置环境变量 `OPENVIKING_CLI_CONFIG_FILE`。

| 选项 | 可选值 | 默认值 | 说明 |
|---|---|---|---|
| `-o`, `--output` | `table`、`json` | `ovcli.conf` `output`（`table`） | 人类可读表格或机器可读 JSON 输出 |
| `-c`, `--compact` | `true`、`false`（`--compact=false`） | `true` | 紧凑表格/JSON 渲染 |
| `--account` | `<account>` | `ovcli.conf` `account` | 本次命令覆盖 `X-OpenViking-Account` 请求头 |
| `--user` | `<user>` | `ovcli.conf` `user` | 本次命令覆盖 `X-OpenViking-User` 请求头 |
| `--actor-peer-id` | `<id>` | `ovcli.conf` `actor_peer_id` | 指定 `X-OpenViking-Actor-Peer` 作用域请求头 |
| `--view` | `<name>` | `ovcli.conf` `view` | 本次命令选择视图（`X-OpenViking-View`），见[视图](../../features/views.md) |
| `--sudo` | 开关 | `false` | 使用 `ovcli.conf` 中的 `root_api_key`；**仅支持** `admin`、`system`、`reindex`、`task status`、`task list` |
| `--profile` | 开关 | `false` | 请求服务端返回 cProfile 性能数据（`profile=1`，需服务端开启 `server.profile_enabled`） |
| `-V`, `--version` | 开关 | — | 打印 CLI 版本 |
| `-h`, `--help` | 开关 | — | 查看帮助（请用 `ov <命令> --help`，不要用 `ov help`） |

旧版前置上传选项（`--progress`、`--no-progress`、`-v`/`--verbose`）仅兼容 `add-resource`、`add-skill` 与 `skills add`，建议写在子命令之后。

**退出码**：`0` 成功、`1` 运行时或接口错误、`2` 用法/语言检查/配置错误、`130` 收到中断信号（`SIGINT`）。

## 本地与交互命令

| 命令 | 语法与主要选项 | 用途 |
|---|---|---|
| `ov config` | `ov config [show \| validate \| list \| switch [name] \| add ov-service\|custom \| edit <name> \| delete <name>]` | 管理 `ovcli.conf` 多套连接（不带子命令进入交互向导）。完整参数见[CLI 配置与多环境管理](./cli-config.md) |
| `ov language`（`lang`） | `ov language [en\|zh-CN]` | 将 CLI 显示语言写入 `~/.openviking/ovcli.settings.conf`（终端下省略参数弹出交互选择器） |
| `ov version` | `ov version` | 显示 CLI 版本（不要求存在 `ovcli.conf`） |
| `ov tui` | `ov tui [uri]`（默认 `/`） | 启动终端交互式文件浏览器 |
| `ov chat` | `ov chat [-m <text>] [-s <session-id>] [--sender <id>] [--stream <bool>] [--no-format] [--no-history]` | 与服务端 VikingBot 对话（可选读取 `VIKINGBOT_ENDPOINT`、`OPENVIKING_URL`、`VIKINGBOT_API_KEY`） |

## 资源与文件系统

### `ov add-resource`

导入本地文件/目录、远程 URL、Connector 数据源或 OpenViking Assets 清单。

```bash
ov add-resource <path-or-url> [选项]
ov add-resource -m <manifest.yaml> [--args <k:v|json>] [--wait]
```

| 选项 | 取值 / 默认值 | 说明 |
|---|---|---|
| `-m`, `--manifest` | `<file>` | 应用 `openviking-assets/1` 清单（`--args` 接受本地运行参数 `catalog`、`dry_run`、`skip_failed`；与目标路径/过滤/ACL 选项互斥） |
| `--add-type` | `<type>`（如 `tos`、`git`） | 原样交由服务端 Connector 处理（须搭配 `--to`；与 `--manifest`、`--parent`、`--parent-auto-create` 互斥） |
| `--to` | `<uri>` | 精确目标 URI（不可已存在） |
| `--parent` | `<uri>` | 已存在的目标父目录 URI |
| `-p`, `--parent-auto-create` | `<uri>` | 目标父目录 URI，不存在时自动创建 |
| `--wait` | 开关 | 等待异步导入与语义处理完成 |
| `--processing-mode` | `semantic_and_vectors`（默认）、`vectors_only` | 导入后处理模式 |
| `--include` / `--exclude` / `--ignore-dirs` | 逗号分隔模式或目录名 | 本地目录上传过滤（与 `ovcli.conf` `upload.*` 及 `.gitignore` 累加合并） |
| `--strict` | 开关 | 目录扫描遇到不支持文件时直接失败 |
| `--no-directly-upload-media` | 开关 | 禁用媒体文件直传 |
| `--watch-interval` | `<minutes>` | 注册自动刷新 Watch 间隔分钟数（`0` 不监控） |
| `--args` | `k:v` 或 JSON 对象 | 解析器参数（如 `feishu_access_token:u-xxx`）或清单运行参数 |
| `--tags` / `--tag-mode` | `k=v,...` / `replace`（默认）、`append`、`clear` | 导入后写入的显式检索标签 |
| `--as-item` / `--item-attrs` | 开关 / 扁平 JSON 字符串映射 | 将导入根目录声明为 Item 并附带不可变属性（仅商业版 VikingDB） |
| `--acl` | JSON 对象 | 初始 ACL，如 `'{"acl_mode":"restricted","entries":[]}'` |
| `--reason` / `--instruction` | `<text>` | 导入原因与附加处理指令 |
| `--progress` / `--no-progress` / `-v`, `--verbose` | 开关 | 覆盖本地上传进度条与诊断输出 |

### 目录、文件与内容命令

| 命令 | 语法与主要选项 | 用途 |
|---|---|---|
| `ov ls`（`list`） | `ov ls [uri]`（默认 `viking://`） `[-s/--simple] [-r/--recursive] [-a/--all] [-n/--node-limit 256] [--offset 0] [--limit <n>] [--sort-by name\|mtime] [--sort-order asc\|desc] [--include-abstract[=bool]] [--include-overview[=bool]] [-l/--abs-limit 256] [--overview-limit 4000] [-f/--fields <FIELDS>] [--tags k=v,...]` | 列出目录条目（`FIELDS`：`name,uri,path,type,size,mode,mtime,locked,id,count,tags,abstract,overview`） |
| `ov tree` | `ov tree <uri> [-L/--level-limit 3] [--directories-only] [-s/--simple] [-a/--all] [-n/--node-limit 256] [--offset 0] [--limit <n>] [--include-abstract[=bool]] [--include-overview[=bool]] [-l/--abs-limit 128] [--overview-limit 4000] [-f/--fields <FIELDS>] [--tags k=v,...]` | 查看目录树结构 |
| `ov stat` | `ov stat <uri>` | 查看资源元信息 |
| `ov read` | `ov read <uri> [--offset 0] [--limit -1]` | 读取 L2 文件正文（`--offset` 为 0 起始行偏移；`--limit -1` 读至末尾） |
| `ov abstract` | `ov abstract <directory-uri>` | 读取 L0 摘要 |
| `ov overview` | `ov overview <directory-uri>` | 读取 L1 目录概览 |
| `ov get` | `ov get <uri> <local-path>` | 下载文件（支持图片/二进制）至尚不存在的本地路径 |
| `ov write` | `ov write <uri> (--content <text> \| --from-file <path>) [--append \| --mode replace\|append\|create] [--wait] [--use-snapshot] [--processing-mode semantic_and_vectors\|vectors_only] [--defer-processing] [--tags k=v,...] [--tag-mode replace\|append\|clear] [--acl <json>]` | 写入或追加文本内容到文件 URI |
| `ov mkdir` | `ov mkdir <uri> [--description <text>] [--as-item] [--item-attrs <json>] [--acl <json>]` | 创建目录 |
| `ov rm`（`del`、`delete`） | `ov rm <uri> [-r/--recursive] [--wait]` | 删除文件或目录 |
| `ov cp` | `ov cp <source> <target> [-r/--recursive]` | 复制文件或目录 |
| `ov mv`（`rename`） | `ov mv <from-uri> <to-uri>` | 移动或重命名资源 |
| `ov attrs` | `ov attrs get <uri> [key]`<br>`ov attrs set-tags <uri> --tags <k=v,...> [--mode replace\|append\|clear] [--recursive]`<br>`ov attrs batch-set-tags <uri>... --tags <k=v,...> [--mode ...] [--recursive]` | 读取扩展属性或更新显式检索标签（`append` 支持 `k=v`、`k+=n`、`k-=n`；隐藏快捷命令 `ov set-tags` 同 `attrs set-tags`） |
| `ov reindex` | `ov reindex <uri> [--mode vectors_only\|semantic_and_vectors] [--wait <bool>] [--force] [--tags k=v,...] [--tag-mode replace\|append\|clear] [--recursive <bool>]` | 重建向量或语义+向量产物（`--mode` 默认 `vectors_only`，`--wait` 与 `--recursive` 默认 `true`；支持 `--sudo`） |

## 检索与搜索

### `ov find` 与 `ov search`

```bash
ov find [query] [选项]
ov search [query] [--search-type semantic|keywords] [--mode list|context] [--session-id <id>] [选项]
```

| 选项 | 适用命令 | 取值 / 默认值 | 说明 |
|---|---|---|---|
| `--image` | `find`、`search` | `<path\|uri>` | 多模态图片查询（本地路径、data URI、HTTP URL 或 `viking://` URI） |
| `-u`, `--uri` | `find`、`search` | `<uri>`（默认 `""`） | 限定检索目标目录（`search` 仅在 `list` 模式生效） |
| `-n`, `--node-limit`（`--limit`） | `find`、`search` | 整数（默认 `10`） | 结果上限（`find` 为最终条数，`search` 为单轮条数） |
| `-t`, `--threshold` | `find`、`search` | 浮点数 | 最低相关度分数阈值 |
| `--after` / `--before` | `find`、`search` | `48h`、`7d`、`2026-03-10`、ISO-8601 | 时间范围过滤 |
| `-L`, `--level` | `find`、`search` | `0,1,2` | 按层级过滤（`0`=摘要、`1`=概览、`2`=原文；`search --mode context` 忽略） |
| `--context-type` | `find`、`search` | `memory,resource,skill` | 按上下文类型过滤 |
| `--tags` | `find`、`search` | `k=v,...` | 要求同时命中全部显式标签 |
| `--read-content` | `find`、`search` | 开关 | 为命中 URI 一并返回完整可见正文（仅 `list` 模式） |
| `--events-time-decay-protection` | `find`、`search` | `0` 或 `<n>m\|h\|d` | 事件时间衰减保护窗口 |
| `--filter` | `find`、`search` | JSON 对象 | 元数据过滤 JSON（Item 属性使用 `field=item_attrs`） |
| `--search-as-item` / `--aggregation` | `find`、`search` | 开关 / `max`、`sum` | 按 Item 根聚合分块（仅商业版 VikingDB；与 `--read-content` 及衰减保护互斥） |
| `--search-type` | `search` | `semantic`（默认）、`keywords` | 语义向量检索或 BM25 关键词检索 |
| `--mode` | `search` | `list`（默认）、`context` | 返回排序列表或拼装好的上下文负载 |
| `--session-id` | `search` | `<id>` | 传入会话 ID 启用意图分析与查询扩展 |
| `--args` | `find`、`search` | JSON 字符串 | 高级后端参数（如 BM25 `bm25_k1`/`bm25_b` 或 Item 聚合） |

### `ov grep` 与 `ov glob`

| 命令 | 语法与主要选项 | 用途 |
|---|---|---|
| `ov grep` | `ov grep <pattern> -u <uri> [-u <uri>]... [-x/--exclude-uri <uri>] [-i/--ignore-case] [-l/--files-with-matches] [-a/--after-context 0] [-b/--before-context 0] [-n/--node-limit 256] [-L/--level-limit 10] [--tags k=v,...] [-f/--fields tags] [--strict]` | 用 `-u` 指定非根起点。省略起点或指定 `viking://`、`viking:///` 时，CLI 会直接拒绝。`-u` 可以重复使用。`-l` 仅输出匹配文件的 URI。 |
| `ov glob` | `ov glob <pattern> [-u/--uri <uri>]... [-n/--node-limit 256] [-s/--simple] [--tags k=v,...] [-f/--fields <FIELDS>]` | 路径通配匹配（`FIELDS`：`name,uri,path,type,size,mode,mtime,locked,id,tags`） |

## 会话与记忆

| 命令 | 语法与主要选项 | 用途 |
|---|---|---|
| `ov session new` | `ov session new [--session-id <id>] [--event-tags k=v,...] [--auto-commit-policy-json <json> \| --no-auto-commit]` | 创建新会话 |
| `ov session list` | `ov session list` | 列出会话 |
| `ov session get` | `ov session get <session-id>` | 查看会话详情与生效策略 |
| `ov session get-session-context` | `ov session get-session-context <session-id> [--token-budget 128000]` | 获取合并后的活跃消息与归档概览 |
| `ov session get-session-archive` | `ov session get-session-archive <session-id> <archive-id>` | 查看指定已完成归档 |
| `ov session add-message` | `ov session add-message <session-id> --role <role> --content <text> [--peer-id <id>]` | 追加单条消息 |
| `ov session add-messages` | `ov session add-messages <session-id> <messages-json>` | 批量追加 `{"role","content"}` JSON 数组 |
| `ov session config set` | `ov session config set <session-id> [--event-tags k=v,... \| --no-event-tags] [--auto-commit-policy-json <json> \| --no-auto-commit]` | 更新可变会话配置 |
| `ov session commit` | `ov session commit <session-id> [--event-tags k=v,... \| --no-event-tags]` | 归档消息并触发长期记忆提取 |
| `ov session delete` | `ov session delete <session-id>` | 删除会话 |
| `ov add-memory` | `ov add-memory <content>` | 一次性创建会话、写入消息并提交（支持纯文本、单条 JSON 消息对象或消息数组） |

## 技能、MCP 与编译

### `ov skills`（及 `ov add-skill`）

| 命令 | 语法与主要选项 | 用途 |
|---|---|---|
| `ov skills add`（`ov add-skill`） | `ov skills add <source> [-s/--skill <NAME,...>\|'*'] [-l/--list] [-w/--wait] [-y/--yes] [-p/--parent-auto-create <uri>] [--progress\|--no-progress\|-v]` | 从本地文件/目录、Git 仓库、GitHub 目录链接或原始内容安装技能（默认写入用户私有技能空间） |
| `ov skills list`（`ls`） | `ov skills list [-n/--node-limit 1000] [-p/--uri <uri>]` | 列出已安装技能（默认合并用户与 Agent 空间） |
| `ov skills find` | `ov skills find <query> [-n/--node-limit 10] [-t/--threshold <score>] [-L/--level 0,1,2] [-p/--uri <uri>]` | 语义检索已安装技能 |
| `ov skills show` | `ov skills show <name> [-L/--level 0\|1\|2] [-f/--files] [--source] [--format table\|json] [-p/--uri <uri>]` | 查看技能元信息、文件列表或 `SKILL.md` 正文 |
| `ov skills update` | `ov skills update [skill]... [-w/--wait] [-y/--yes] [-p/--parent-auto-create <uri>]` | 按记录的来源重新同步技能 |
| `ov skills remove`（`rm`、`delete`） | `ov skills remove [skill]... [--all] [-y/--yes] [-p/--parent-auto-create <uri>]` | 删除指定或全部已安装技能 |
| `ov skills validate` | `ov skills validate <path> [--strict]` | 离线校验本地 `SKILL.md` 或技能目录（不要求存在 `ovcli.conf`） |

### `ov mcps`

管理 Streamable HTTP MCP 服务端、工具目录与实时上下文挂载（详见[实时上下文](../../features/live-context.md)）。

| 命令 | 语法与主要选项 | 用途 |
|---|---|---|
| `ov mcps add` | `ov mcps add <json> [-w/--wait] [-p/--uri <uri>]` | 使用 `{"mcpServers": {...}}` JSON 注册 MCP 服务端 |
| `ov mcps validate` | `ov mcps validate <json>` | 校验连通性与工具发现而不入库 |
| `ov mcps list` / `show` / `status` | `ov mcps list [-p <uri>]`<br>`ov mcps show\|status <name> [-p <uri>]` | 列出、查看或探活已注册的 MCP 服务端 |
| `ov mcps remove` | `ov mcps remove <name> [-p/--uri <uri>] [--unmount]` | 存在关联挂载时返回 `CONFLICT`，拒绝删除；`--unmount` 先删除关联节点和挂载记录，再移除服务端 |
| `ov mcps sync` | `ov mcps sync <name> [-w/--wait] [-p/--uri <uri>]` | 刷新已注册 MCP 服务端的工具目录 |
| `ov mcps find` | `ov mcps find <query> [-n/--limit 10] [-p/--uri <uri>]` | 检索已注册 MCP 工具（`limit` 范围 `1`–`100`） |
| `ov mcps invoke` | `ov mcps invoke <tool-uri> [--args <json>] [--timeout-seconds <sec>]` | 调用已注册 MCP 工具 |
| `ov mcps mount` | `ov mcps mount <mcp-tool-uri> <live-context-node-uri> --title <title> [--description <text>] [--timeout-seconds 60] [--args <json>] [-w/--wait]` | 将 MCP 工具挂载为实时上下文 Markdown 节点 |
| `ov mcps unmount` | `ov mcps unmount <live-context-node-uri> [-w/--wait]` | 卸载实时上下文节点 |
| `ov mcps mounts` | `ov mcps mounts [--mcp <name>] [--tool <tool>] [--status VALID,REVIEW,INVALID,REMOVED,UNKNOWN] [-p/--uri <uri>] [--offset <N>] [--limit <N>]` | 查询私有和共享空间的实时上下文挂载；`--uri` 按节点 URI 或目录过滤；默认从第 0 条开始，返回最多 100 条，单页上限 1000 条 |

### `ov compile`

运行或保存 VikingBot 技能编译任务（详见[上下文编译](../../features/context-compilation.md)）。

| 命令 | 语法与主要选项 | 用途 |
|---|---|---|
| `ov compile`（一次性运行） | `ov compile --from <uri,...> --to <uri> --skill <uri\|memory> [--instruction <text>] [--args <json>]` | 提交一次性编译任务（使用 `--skill memory` 时省略 `--from` 对 `--to` 原地整理） |
| `ov compile --compile-name` | `ov compile --compile-name <name> [--idempotency-key <key>] [--args <json>]` | 运行已保存的配置。传入 `--args '{"is_full_mode":true}'` 可强制本次全量编译。超时重试请复用同一 `--idempotency-key`。按名称运行时不可同时传入 `--from`、`--to`、`--skill`、`--instruction`。 |
| `ov compile create` | `ov compile create --compile-name <name> --from <uri,...> --to <uri> --skill <uri> [--instruction <text>] [--args <json>]` | 保存命名编译配置但不立即执行 |
| `ov compile list` / `get` / `update` | `ov compile list [--compile-name <name>] [--scope account] [--limit 20] [--cursor <c>]`；`ov compile get <name>`；`ov compile update <name> [--auto-update true\|false] [--update-schedule <json>] [--args <json>] [--unset-arg <key>]` | 列出、查看与增量更新已保存配置（自动携带 `revision` 检测并发修改，`--unset-arg` 移除顶层参数键） |
| `ov compile runs` | `ov compile runs list <name> [--limit 5] [--cursor <c>]`；`ov compile runs get <name> <task_id>`；`ov compile runs outputs <name> <task_id> [--limit 20] [--cursor <c>]` | 查看运行历史、任务状态与生成产物列表 |
| `ov compile memory` | `ov compile memory [--to viking://~/memories] [--instruction <text>] [--args <json>]` | 原地整理已有记忆 |
| `ov compile rules` | `ov compile rules [--instruction <text>] [--from <uri,...>]` | 编译规则到当前用户的规则目录。`--instruction` 和 `--from` 至少提供一项。 |

## 快照与 OVPack 迁移

### `ov snapshot`

| 命令 | 语法与主要选项 | 用途 |
|---|---|---|
| `ov snapshot commit` | `ov snapshot commit -m <msg> [--paths <uri,...>] [--branch main] [--author-name <name>] [--author-email <email>]` | 创建快照提交（USER/ADMIN 必须传 `--paths`；仅本地 ROOT 可省略以提交整账号目录树） |
| `ov snapshot restore` | `ov snapshot restore <source-commit> [project-dir] [--file <uri> [--current-commit-id <oid>]] [--branch main] [--dry-run] [-m <msg>] [--author-name <name>] [--author-email <email>]` | 恢复单文件（`--file` 需 40 位完整提交 ID）、目录或整棵树 |
| `ov snapshot show` | `ov snapshot show <ref> [--path <uri>] [--out-file <file>]` | 查看提交元信息或导出单个文件快照 |
| `ov snapshot log` | `ov snapshot log [--branch main] [--limit 20] [--offset 0] [--paths <uri,...>]` | 按时间倒序查看提交历史 |
| `ov snapshot diff` | `ov snapshot diff <uri> [--from <ref>] --to <ref>` | 对比单文件在两个快照间的差异 |
| `ov snapshot diff-paths` | `ov snapshot diff-paths --paths <dir-uri,...> [--from <ref>] --to <ref> [--offset 0] [--limit 100]` | 列出目录下两快照间变更的源文件（`limit` `1`–`1000`） |
| `ov snapshot ignore-get` / `ignore-set` / `ignore-delete` | `ov snapshot ignore-get`<br>`ov snapshot ignore-set (--content <text> \| --file <path>)`<br>`ov snapshot ignore-delete` | 管理账号 `.ovgitignore` 规则 |

### `ov export`、`ov backup`、`ov import` 与 `ov restore`

| 命令 | 语法与主要选项 | 用途 |
|---|---|---|
| `ov export` | `ov export <uri> [output] [--include-vectors] [--max-part-size [256MB]] [--max-download-mbps 20] [--wait true\|false]` | 将指定 URI 导出为 `.ovpack` 单文件或分片目录（`--wait true` 时须传 `output`） |
| `ov backup` | `ov backup [output] [--include-vectors] [--max-part-size [256MB]] [--max-download-mbps 20] [--wait true\|false]` | 将所有公开作用域备份为仅用于恢复的 `.ovpack` |
| `ov import` | `ov import <path> <target-uri> [--on-conflict fail\|overwrite\|skip] [--vector-mode auto\|recompute\|require] [--wait true\|false]` | 将 `.ovpack`、分片目录或 `manifest.json` 导入 `<target-uri>` |
| `ov restore` | `ov restore <path> [--on-conflict fail\|overwrite\|skip] [--vector-mode auto\|recompute\|require] [--wait true\|false]` | 将备份 `.ovpack` 恢复至原始公开作用域根目录 |

## 任务与 Watch 订阅

| 命令 | 语法与主要选项 | 用途 |
|---|---|---|
| `ov wait` | `ov wait` | 等待所有队列中的异步处理完成 |
| `ov task status` | `ov task status <task-id>` | 查询异步任务状态与结果（支持 `--sudo`） |
| `ov task cancel` | `ov task cancel <task-id>` | 请求取消运行中或排队中的任务 |
| `ov task list` | `ov task list [--task-type <type>] [--status pending\|running\|cancelling\|completed\|failed\|cancelled]` | 列出跟踪中的任务（支持 `--sudo`） |
| `ov task watch ls` | `ov task watch ls [--active-only]` | 列出自动刷新 Watch 订阅 |
| `ov task watch show` / `rm` / `pause` / `resume` / `trigger` | `ov task watch <action> <task-id\|to-uri>` | 查看、删除、暂停、恢复或立即触发 Watch |
| `ov task watch update` | `ov task watch update <task-id\|to-uri> [--interval <min>] [--active true\|false] [--reason <text>] [--instruction <text>]` | 更新 Watch 可变字段（至少传一个选项） |

## 访问控制、隐私与租户管理

### `ov acl`

| 命令 | 语法与主要选项 | 用途 |
|---|---|---|
| `ov acl get` | `ov acl get <uri>` | 查看 URI 的生效 ACL 与模式 |
| `ov acl set` | `ov acl set <uri> [--entry <spec>]... [--acl-mode inherit\|restricted]` | 整体设置 ACL 条目与模式 |
| `ov acl grant` | `ov acl grant <uri> --principal <principal> --level <level>` | 为主体授予权限 |
| `ov acl revoke` | `ov acl revoke <uri> --principal <principal>` | 撤销主体的直接授权 |
| `ov acl rm` | `ov acl rm <uri>` | 移除 URI 上的显式 ACL 覆盖 |

### `ov view`

管理当前用户的视图定义，无需选择视图。定义格式见[视图](../../features/views.md)。

| 命令 | 语法与主要选项 | 用途 |
|---|---|---|
| `ov view create` | `ov view create -f <file> [--source-key-env <NAME>]...` | 从 JSON 定义创建或替换视图；`--source-key-env` 指定存放来源用户 API Key 的环境变量，每个来源用户传一次 |
| `ov view list` | `ov view list` | 列出视图名称 |
| `ov view get` | `ov view get <name>` | 查看视图定义 |
| `ov view delete` | `ov view delete <name>` | 删除视图定义，保留来源数据 |

### `ov privacy`

管理带版本的隐私凭据，并在执行本地命令时自动对输出脱敏。

| 命令 | 语法与主要选项 | 用途 |
|---|---|---|
| `ov privacy categories` / `list` | `ov privacy categories`<br>`ov privacy list <category>` | 列出隐私分类或分类下的目标 |
| `ov privacy tree` | `ov privacy tree [--category <cat>] [--references]` | 树形展示当前目标与字段名（不暴露值） |
| `ov privacy get` | `ov privacy get <category> <target-key>` | 查看当前生效目标元数据 |
| `ov privacy reference` | `ov privacy reference <category> <target-key> [field]` | 输出绑定归属者的 <code v-pre>{{ov_privacy:...}}</code> 引用（不暴露值） |
| `ov privacy resolve` | `ov privacy resolve (<reference\|uri> \| <category> <target-key> <field>)` | 解析并返回单个生效字段的值供即时使用 |
| `ov privacy run` | `ov privacy run [--env NAME=ref]... [--env-file <path>]... -- <command> [args...]` | 解析 <code v-pre>{{ov_privacy:...}}</code> 注入子进程并脱敏 stdout/stderr（设 `OPENVIKING_PRIVACY_RUN_STRICT=1` 禁用参数展开） |
| `ov privacy upsert` | `ov privacy upsert <category> <target-key> (--values-json <json> \| --values-file <path> \| --field k=v...) [--change-reason <text>] [--labels-json <json>]` | 新增或更新带版本的隐私目标（`--key` 为 `--field` 兼容别名） |
| `ov privacy versions` / `version` / `activate` | `ov privacy versions <cat> <key>`<br>`ov privacy version\|activate <cat> <key> <ver>` | 列出版本、查看指定版本或激活历史版本 |
| `ov privacy delete` | `ov privacy delete (<ref\|uri> \| <cat> <key> [field]) [--yes]` | 删除目标或删除单个当前生效字段 |
| `ov privacy scan` | `ov privacy scan --uri <uri> [--fix] [--node-limit 1000]` | 扫描已持久化内容中的已登记隐私值（`--fix` 改写无歧义命中） |

### `ov admin`

按权限要求使用 ROOT（`ov --sudo admin ...`）或本账号 ADMIN 凭据。

| 分组 | 命令 |
|---|---|
| 账号（ROOT） | `ov admin create-account <account-id> --admin <user-id> [--seed <seed>] [--user-config-json <json>]`<br>`ov admin list-accounts [--name <pattern>] [--limit <n>] [--page 1]`<br>`ov admin delete-account <account-id>`<br>`ov admin set-account-settings <account-id> --acl-enabled <true\|false>` |
| 用户 | `ov admin register-user <account-id> <user-id> [--role admin\|user\|global] [--seed <seed>] [--user-config-json <json>]`<br>`ov admin list-users <account-id> [--name <pattern>] [--role <role>] [--limit <n>] [--page 1] [--reveal-api-keys]`<br>`ov admin set-role <account-id> <user-id> <admin\|user>`<br>`ov admin regenerate-key <account-id> <user-id> [--seed <seed>]`（轮换自身密钥时同步更新当前 `ovcli.conf`）<br>`ov admin remove-user <account-id> <user-id>` |
| 用户组 | `ov admin create-group <account-id> <group-id>`<br>`ov admin list-groups <account-id>`<br>`ov admin list-group-members <account-id> <group-id>`<br>`ov admin add-group-member <account-id> <group-id> <user-id>`<br>`ov admin remove-group-member <account-id> <group-id> <user-id>`<br>`ov admin delete-group <account-id> <group-id>` |
| 文件冻结 | `ov admin freeze-file <account-id> <user-id> <path>`（每账号最多 10 个路径）<br>`ov admin unfreeze-file <account-id> <user-id> <path>`<br>`ov admin frozen-file-status <account-id> <user-id> <path>` |

## 健康检查、系统与观测

| 命令 | 语法与主要选项 | 用途 |
|---|---|---|
| `ov health` | `ov health` | 快速健康检查 |
| `ov status` | `ov status [--verbose]` | 查看服务端各组件状态（`--verbose` 展开完整表格） |
| `ov system` | `ov system health \| status \| wait`<br>`ov system consistency <uri>`<br>`ov system crypto init-key [-f/--output-file ~/.openviking/master.key]` | 系统状态、文件系统与向量库一致性校验、本地 32 字节加密根密钥初始化（支持 `--sudo`） |
| `ov observer` | `ov observer queue \| vikingdb \| models \| retrieval \| filesystem (fs) \| system` | 查看队列、向量库、模型、检索、文件系统与系统运行指标 |

## 相关文档

- [CLI 配置与多环境管理](./cli-config.md)
- [`openviking-server` CLI 参考](./openviking-server.md)
- [客户端配置（ovcli.conf）](../config/client.md)
- [CLI 入门](../../getting-started/cli.md)
