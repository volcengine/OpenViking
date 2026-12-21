---
description: openviking-server 与 openviking-gateway 的完整命令、子命令、启动参数、服务角色与环境变量参考。
---

# `openviking-server` CLI 命令参考

`openviking-server` 是 OpenViking 服务端可执行入口，用于启动 HTTP/MCP 服务、运行配置向导、执行离线诊断以及导入本地对话日志。独立网关部署另提供 `openviking-gateway` 命令。客户端 CLI 请见[`ov` CLI 参考](./ov.md)，`ov.conf` 字段说明请见[服务端配置](../config/server.md)。

## 可执行入口总览

| 命令 | 用途 | 配置文件 |
|---|---|---|
| `openviking-server [选项]` | 启动 OpenViking 服务端 | `ov.conf`（`--config` → `OPENVIKING_CONFIG_FILE` → `~/.openviking/ov.conf` → `/etc/openviking/ov.conf`） |
| `openviking-server init` | 交互式创建或更新 `ov.conf` | `ov.conf` |
| `openviking-server doctor` | 离线与启动前检查（无需服务端运行） | `ov.conf` |
| `openviking-server ingest <子命令>` | 将本地 Agent 宿主对话日志回放到 OpenViking | `ov.conf` 的 `ingest` 段（或环境变量） |
| `openviking-gateway [init]` | 初始化或启动独立 OpenViking 网关 | `gateway.conf`（`--config` → `OPENVIKING_GATEWAY_CONFIG_FILE` → `~/.openviking/gateway.conf` → `/etc/openviking/gateway.conf`） |

`--config <path>`（或 `--config=<path>`）会在导入 `openviking` 之前预解析并写入 `OPENVIKING_CONFIG_FILE`，对 `init`、`doctor`、`ingest` 和启动服务统一生效。

## 启动服务端（`openviking-server`）

```bash
openviking-server [选项]
```

在交互式终端下且四级查找链均未找到 `ov.conf` 时，`openviking-server` 会提示是否立即运行 `openviking-server init`。非交互环境（Docker、CI、systemd）会跳过提示并以退出码 `1` 终止。

### 启动参数

| 参数 | 类型 / 可选值 | 默认值 | 说明 |
|---|---|---|---|
| `--config` | `<path>` | 四级查找链 | 指定 `ov.conf` 路径（同步设置 `OPENVIKING_CONFIG_FILE`） |
| `--host` | `<host>` | `ov.conf` `server.host`（`127.0.0.1`） | 监听地址（传 `all` 取消监听地址覆盖） |
| `--port` | `<int>` | `ov.conf` `server.port`（`1933`） | 监听端口 |
| `--workers` | `<int>`（`>= 1`） | `ov.conf` `server.workers`（`1`） | Uvicorn worker 进程数，各 worker 加载相同角色 |
| `--roles` | `api`、`queue_worker`、`scheduler` 的逗号分隔组合 | `ov.conf` `server.roles`（全部三个） | 可组合的服务角色（覆盖 `server.roles`） |
| `--with-bot`, `--bot` | 开关 | `ov.conf` `server.with_bot`（`false`） | 启用 VikingBot 代理并拉起托管 VikingBot 网关（要求包含 `api` 角色） |
| `--bot-port` | `<int>` | `18790` | 托管 VikingBot 网关监听端口 |
| `--enable-bot-logging` | 开关 | 启用 bot 时默认 `true` | 将托管 VikingBot 输出写入日志文件 |
| `--disable-bot-logging` | 开关 | `false` | 禁用 VikingBot 日志文件 |
| `--bot-log-dir` | `<dir>` | `{storage.workspace 或 ~/.openviking/data}/bot/logs` | 托管 VikingBot 日志目录 |
| `--version` | 开关 | — | 打印 `openviking-server <version>` 并退出 |
| `-h`, `--help` | 开关 | — | 显示帮助并退出 |

### 可组合服务角色（`--roles`）

配合共享存储后端扩展时，可将不同职责拆分到独立进程：

```bash
# HTTP / MCP / Studio 接口层
openviking-server --config /etc/openviking/ov.conf --roles api --workers 4

# QueueFS 后台任务消费层
openviking-server --config /etc/openviking/ov.conf --roles queue_worker --workers 2

# Watch、Compile、Session 空闲与分布式到期调度层
openviking-server --config /etc/openviking/ov.conf --roles scheduler
```

| 角色 | 运行内容 |
|---|---|
| `api` | 业务 HTTP/MCP 路由；按配置挂载 Studio、OAuth 与内嵌网关 |
| `queue_worker` | QueueFS 队列任务消费与分布式到期回调 |
| `scheduler` | Watch、Compile、Session 空闲与归档规则清理扫描；启用 Redis 到期时托管独立到期发布进程（Expiry publisher） |

所有节点均暴露 `/health`、`/ready` 及需鉴权的 `/api/v1/system/{status,wait,consistency}`（`/metrics` 按配置开启）。OAuth 和内嵌网关要求三个角色同进程运行；使用内置 VikingBot 的 Skill Compile 要求 `api` 与 `queue_worker` 同进程（除非配置 `compile_api.base_url` 指向共享 Compile Runtime）。完整生命周期与排空顺序见[服务端配置](../config/server.md)。

## 配置向导（`openviking-server init`）

```bash
openviking-server init [--config /path/to/ov.conf]
```

交互式引导完成首次配置并写入 `ov.conf`：

- Embedding 与 VLM 提供商及凭据（支持 OpenAI Codex OAuth 登录/导入）
- 可选拉取并配置本地 Ollama `query_planner` 轻量模型
- 本地工作目录与服务监听/鉴权参数
- 可选开启内嵌网关

按 `Ctrl+C` 取消时会以退出码 `130` 退出，不会写入半成品配置。

## 环境与配置诊断（`openviking-server doctor`）

```bash
openviking-server doctor [--config /path/to/ov.conf]
```

与探测运行中服务的 `ov health` 不同，`openviking-server doctor` 在无需启动服务的情况下逐项校验本地依赖与配置：

| 检查项 | 校验内容 |
|---|---|
| `Config` | 文件存在、`${NAME}` 变量已解析、JSON 合法并通过服务端配置 schema 校验 |
| `Python` | Python 运行时版本是否受支持 |
| `Native Engine` | 本地向量引擎与原生库可用性 |
| `AGFS` | RAGFS 原生绑定可用性 |
| `Authentication` | 鉴权模式与必需凭据配置 |
| `Embedding` | 所配 Embedding 提供商连通性与凭据 |
| `VLM` | 所配 VLM 提供商连通性与凭据 |
| `Ollama` | 配置了 Ollama 时检查本地服务可达性 |
| `VikingBot` | 启用时检查 VikingBot 可用性与认证 |
| `Disk` | `storage.workspace` 所在磁盘至少剩余 1 GB 可用空间 |

**退出码**：全部通过（含仅有警告）返回 `0`，任一项失败返回 `1`。

## 对话日志导入（`openviking-server ingest`）

客户端命令，将本地 Agent 宿主的对话日志按游标增量回放到 OpenViking 服务端，游标默认存于 `~/.openviking/ingest`（或 `ov.conf` 的 `ingest.state_dir`）。宿主配置见[日志导入指南](../../agents/log-ingestion.md)。

```bash
openviking-server ingest <子命令> [选项]
```

| 子命令 | 选项 | 说明 |
|---|---|---|
| `list-sources` | — | 列出已注册的宿主适配器及当前 `ingest` 配置 |
| `status` | `-H`, `--harness <name>`（可重复） | 查看游标库中各会话已导入消息数与最近提交时间 |
| `backfill` | `-H`, `--harness <name>`（可重复）<br>`--since <ISO 日期>`（如 `2026-06-01`）<br>`--dry-run`<br>`--reset` | 一次性回放历史日志（`--dry-run` 只统计不连服务端；`--reset` 删除并重建对应 OV 会话） |
| `watch` | `-H`, `--harness <name>`（可重复） | 增量轮询新增或变更的日志并回放 |
| `run` | — | 按各宿主配置的 `mode`（`backfill` / `watch` / `both`）依次执行 |

## 独立网关（`openviking-gateway`）

独立运行 OpenViking 网关进程，完全不读取 `ov.conf` 或 `OPENVIKING_CONFIG_FILE`。

```bash
openviking-gateway init [--config /path/to/gateway.conf]
openviking-gateway [--config /path/to/gateway.conf]
```

| 子命令 / 参数 | 说明 |
|---|---|
| `init` | 交互式创建或更新 `gateway.conf`（探测 OpenViking `/health`、配置监听地址与端口，并可选生成 `ovgm_*` 管理密钥） |
| `--config <path>` | 指定配置文件路径（同步写入 `OPENVIKING_GATEWAY_CONFIG_FILE`；默认依次查找 `~/.openviking/gateway.conf` 和 `/etc/openviking/gateway.conf`） |

`openviking-gateway` 不接受 `--host`、`--port` 等其他启动参数（传入会报错提示）。运行配置请写入 `gateway.conf` 或使用 `OPENVIKING_GATEWAY_<字段>` 环境变量，详见[网关配置](../config/gateway.md)。

## 环境变量

| 环境变量 | 适用入口 | 说明 |
|---|---|---|
| `OPENVIKING_CONFIG_FILE` | `openviking-server`（全部子命令） | 指定 `ov.conf` 路径（`--config` 优先） |
| `OPENVIKING_PUBLIC_BASE_URL` | `openviking-server` | 对外可达的服务基准地址，用于 MCP 上传/下载链接（覆盖 `server.public_base_url`） |
| `OPENVIKING_PROMPT_TEMPLATES_DIR` | `openviking-server` | 覆盖自定义 Prompt 模板目录 |
| `OV_RESOURCE_ID` | `openviking-server` | 部署资源标识，用于外部 `parser_api` 的 `X-OpenViking-Resource-Id` 与 `usage_reporter` |
| `FEISHU_APP_ID`、`FEISHU_APP_SECRET` | `openviking-server` | `parsers.feishu` 的飞书/Lark 应用凭据回退环境变量 |
| `OPENVIKING_INGEST_ENABLED` | `openviking-server ingest` | 通过环境变量开启日志导入 |
| `OPENVIKING_INGEST_SERVER_URL` | `openviking-server ingest` | 日志回放目标 OpenViking 服务端地址 |
| `OPENVIKING_INGEST_API_KEY` | `openviking-server ingest` | 日志回放使用的 API Key |
| `OPENVIKING_GATEWAY_CONFIG_FILE` | `openviking-gateway` | 指定 `gateway.conf` 路径（`--config` 优先） |
| `OPENVIKING_GATEWAY_<字段>` | 嵌入与独立网关 | 覆盖网关任意标量或 JSON 对象配置项 |

`ov.conf` 中的 `${NAME}` 占位符会在加载时展开为对应环境变量值；若变量未设置，服务会列出变量名与配置键路径并中止启动。

资源操作已绑定账号时，OpenViking 会通过 `X-OpenViking-Account` 请求头将该账号 ID 发送给配置的 Understanding API（`parser_api`）。此请求头不依赖 `OV_RESOURCE_ID`，下载结果 ZIP 时也不会携带。

## 相关文档

- [服务端配置（`ov.conf`）](../config/server.md)
- [网关配置](../config/gateway.md)
- [`ov` CLI 参考](./ov.md)
- [自托管部署](../../operate/deployment/self-hosted.md)
- [VikingBot 使用指南](../../agents/vikingbot.md)
