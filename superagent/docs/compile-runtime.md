# Compile 执行端（coding-agent CLI）

OpenViking 的 Compile 把“跑 agent”这一步交给外部执行端：OV 校验请求、冻结来源快照、管任务生命周期，执行端负责读来源、按 Skill 产出、写进目标目录。`packages/daemon/src/compile-runtime/` 是这样一个执行端，用 Claude Code 或 Codex 跑每个任务。它实现 OpenViking [Agent Runtime API](https://github.com/volcengine/OpenViking/blob/main/docs/zh/api/23-agent-runtime.md) 里的执行接口，OV 不用改代码，只把 `compile_api.base_url` 指过来。

## 启动

```bash
node packages/daemon/src/compile-runtime/main.mjs --ov-url http://127.0.0.1:1933 --port 8790
```

OpenViking 的 `ov.conf`：

```json
{ "compile_api": { "base_url": "http://127.0.0.1:8790" } }
```

- `--ov-url`：agent 读写的 OpenViking 地址，必填。OV 转发的用户 API key 用在这个地址上。
- `--runtime`：`claude`（默认）或 `codex`。单个任务可以在 Compile 的 `args.runtime` 里另选，`args.model`、`args.effort` 同理。
- `--max-concurrent`：同时跑的 CLI 数，默认 2，多出的任务排队。`--max-run-minutes`：单个任务上限，默认 120，超时记为 `DEADLINE_EXCEEDED`。
- `--data-dir`：任务记录和工作目录，默认 `~/.ov-superagent/compile-runtime`。结束的任务保留 24 小时。
- `--ov-bin`、`--claude-bin`、`--codex-bin`：可执行文件，默认在 PATH 里找。
- `OV_COMPILE_RUNTIME_GATEWAY_TOKEN`：设置后要求请求带同值的 `X-Gateway-Token`，对应 OV 的 `compile_api.gateway_token`。
- 每个选项都有同名环境变量，例如 `OV_COMPILE_RUNTIME_OV_URL`、`OV_COMPILE_RUNTIME_PORT`。

## 一个任务怎么跑

1. `POST /runtime/v1/tasks` 受理后立刻返回 `session_id`。同一用户、同一 `Idempotency-Key`（OV 的 task_id）只建一个任务。
2. 用请求带来的 `X-API-Key` 和身份头读 Skill：`SKILL.md` 原文放进 prompt，其余文件复制到工作目录的 `skill/` 下。限额沿用 VikingBot：最多 32 个文件，单个 256 KiB，合计 1 MiB；超出的只在 prompt 里列 URI。
3. 在任务目录写一份只属于这个用户的 `ov` CLI 配置，CLI 的环境里去掉主机所有 `OPENVIKING_*` 变量，只留 `OPENVIKING_CLI_CONFIG_FILE` 指向这份配置。任务结束就删掉这份配置。
4. 起一次 CLI，prompt 走 stdin。agent 用 `ov ls/read/grep` 读来源，在本地起草，再用 `ov write --from-file` 写进目标目录。增量任务（`args.changes` 里有 `diff_dirs`）会在 prompt 里给出 `ov snapshot diff-paths` 和 `ov snapshot diff` 的完整命令。
5. CLI 退出后，状态变为 `completed` 或 `failed`。`meta.token_usage` 给出 `input_tokens`（含缓存命中）、`cached_input_tokens`、`output_tokens`、`total_tokens`；Claude Code 还给 `meta.cost_usd`。任务被取消或超时，按已经完成的模型调用计数。

OV 收到 `completed` 后自己对比目标快照，算出新增、修改、删除了几个文件；取消和失败由 OV 回滚目标目录。

## 隔离

- CLI 不挂任何 MCP 服务器（Claude Code 用 `--strict-mcp-config`）。用户自己装的 OpenViking 插件和 MCP 服务器按 `ov-isolation.mjs` 关掉，agent 只能通过 `ov` 命令行碰 OpenViking。
- 状态、取消和归档只回答同一用户：任务记录保存的是转发凭据的哈希，不保存 key。
- CLI 以跳过权限确认的方式直接跑在执行端主机上。agent 拿着提交者的 OV 凭据，不写来源目录、只写目标目录是 prompt 里的要求，不是权限限制。适合本地或单租户部署；多租户要放进任务沙箱。
- 执行端重启时，还没结束的任务记为失败（凭据只在内存里，无法续跑），OV 会按失败处理并回滚。
