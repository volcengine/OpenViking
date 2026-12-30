---
description: ovcli.conf 文件查找顺序、ov config 多环境管理、凭据与选项优先级以及 CLI 环境变量完整参考。
---

# CLI 配置与多环境管理

本页说明 `ov` CLI 如何定位 `ovcli.conf`、如何通过 `ov config` 管理多套服务端连接配置，以及凭据、显示语言和环境变量的生效优先级。`ovcli.conf` 完整字段表、`plugin` 插件段和仓库级工作区配置请见[客户端配置](../config/client.md)。

## 配置文件一览

| 文件 | 默认路径 | 用途 |
|---|---|---|
| 当前 CLI 配置 | `~/.openviking/ovcli.conf` | 服务地址、凭据、身份头、命令默认行为、上传过滤及可选 `plugin` 段 |
| 命名配置 | `~/.openviking/ovcli.conf.<name>` | 保存在当前配置文件同目录下的多套环境配置 |
| CLI 界面设置 | `~/.openviking/ovcli.settings.conf` | `ov language` 保存的显示语言（`{"language": "en"}` 或 `{"language": "zh-CN"}`） |
| Assets 凭据文件 | `~/.openviking/openviking_assets_credentials.yaml` | `ov add-resource -m <manifest.yaml>` 使用的可选凭据别名 YAML |

连接远程 API Key 服务端的最小 `ovcli.conf` 示例：

```json
{
  "url": "https://openviking.example.com",
  "api_key": "<user-or-admin-key>",
  "timeout": 120,
  "output": "table"
}
```

## 配置文件解析顺序

### `ov` CLI

`ov` 按两级顺序定位当前生效的配置文件：

1. 环境变量 `OPENVIKING_CLI_CONFIG_FILE`（非空时具有最高优先级；值为空会报配置错误；指向不存在的文件时，需要连接服务端的命令会直接报错）。
2. 默认路径 `~/.openviking/ovcli.conf`。

以下本地命令无需预先存在 `ovcli.conf` 即可运行：`ov config`（交互向导）、`ov config add`、`ov config edit`、`ov config delete`、`ov config list`、`ov config switch`、`ov skills validate`、`ov language` 和 `ov version`。其余命令均要求目标 `ovcli.conf` 存在。

> Python HTTP SDK（`SyncHTTPClient` / `AsyncHTTPClient`）采用四级查找链（构造函数 `config_path` → `OPENVIKING_CLI_CONFIG_FILE` → `~/.openviking/ovcli.conf` → `/etc/openviking/ovcli.conf`），且显式构造参数覆盖文件中的对应字段。

### 命名配置存放位置

`ov config list`、`switch`、`add`、`edit` 与 `delete` 均在与当前生效文件相同的目录下管理命名配置：

```text
<active-config-dir>/ovcli.conf.<name>
```

未设置 `OPENVIKING_CLI_CONFIG_FILE` 时，命名配置位于 `~/.openviking/ovcli.conf.<name>`。

## 使用 `ov config` 管理多套配置

不带参数运行 `ov config` 打开交互式管理界面；脚本与 Agent 自动化请使用子命令：

| 子命令 | 语法 | 用途 |
|---|---|---|
| `ov config` | `ov config` | 打开交互式配置管理器（新增、编辑、切换、删除） |
| `ov config show` | `ov config show` | 打印脱敏后的当前生效配置 |
| `ov config validate` | `ov config validate` | 校验 JSON 语法、运行时参数、服务连通性与鉴权 |
| `ov config list` | `ov config list` | 列出全部已保存配置并标记当前激活项 |
| `ov config switch` | `ov config switch [name]` | 激活 `<name>`（省略名称时进入交互选择器） |
| `ov config add ov-service` | `ov config add ov-service [选项]` | 非交互新增 OpenViking 托管服务配置 |
| `ov config add custom` | `ov config add custom [选项]` | 非交互新增自托管 / 自定义地址配置 |
| `ov config edit` | `ov config edit <name> [选项]` | 非交互修改或重命名已保存配置 |
| `ov config delete` | `ov config delete <name> [--force]` | 删除已保存配置（`--force` 可删除无法解析的损坏文件） |

### `ov config add` 与 `ov config edit` 选项

| 选项 | 适用子命令 | 说明 |
|---|---|---|
| `--name <name>` | `add ov-service`、`add custom` | 命名配置名称（Agent 重试建议显式指定以保证幂等；省略时自动生成） |
| `--new-name <name>` | `edit` | 重命名已有配置 |
| `--provider <volcengine\|byteplus>` | `add ov-service` | 托管服务提供方，决定服务地址（默认 `volcengine`；使用 BytePlus 的 API Key 时填 `byteplus`） |
| `--url <url>` | `add custom`、`edit` | 服务端地址 |
| `--api-key-env <ENV>` | `add`、`edit` | 从环境变量 `<ENV>` 读取 `api_key` 并写入配置 |
| `--api-key-stdin` | `add`、`edit` | 从标准输入读取 `api_key`（与 `--api-key-env`、`--root-api-key-stdin` 互斥） |
| `--clear-api-key` | `edit` | 清除配置中的 `api_key` |
| `--root-api-key-env <ENV>` | `add custom`、`edit` | 从环境变量 `<ENV>` 读取 `root_api_key` 并写入配置 |
| `--root-api-key-stdin` | `add custom`、`edit` | 从标准输入读取 `root_api_key` |
| `--clear-root-api-key` | `edit` | 清除配置中的 `root_api_key` |
| `--account <account>` | `add`、`edit` | 设置 `account`（`X-OpenViking-Account`） |
| `--user <user>` | `add`、`edit` | 设置 `user`（`X-OpenViking-User`） |
| `--activate` | `add`、`edit` | 校验通过后立即激活为当前配置 |
| `--force` | `add`、`edit`、`delete` | 覆盖同名配置（或强制删除损坏配置） |

### 切换与字段保留规则

- `ov config switch <name>` 会把 `ovcli.conf.<name>` 复制覆盖到**当前生效文件**（包括 `OPENVIKING_CLI_CONFIG_FILE` 指向的路径）。如需切换默认 `~/.openviking/ovcli.conf`，请先取消该环境变量。
- 当 `OPENVIKING_CLI_CONFIG_FILE` 直接指向某个命名文件 `ovcli.conf.<name>` 时，该配置会显示为当前激活项，选中期间无法删除或重命名。
- 编辑或重命名配置会保留 `plugin` 等额外顶层键；切换配置时，若新配置省略 `plugin`，则保留当前生效文件中已有的 `plugin` 段；若新配置显式包含 `plugin`，则以新配置为准。
- 新的 `ov` 命令立即读取变更后的文件；已在运行的 Agent 记忆插件需重启后才会重新加载。

### 脚本化配置示例

避免将密钥留在 shell 历史中，通过环境变量写入并激活配置：

```bash
export OPENVIKING_API_KEY="your-user-or-admin-key"
ov config add custom \
  --name prod \
  --url https://openviking.example.com \
  --api-key-env OPENVIKING_API_KEY \
  --activate

ov config validate
ov health
```

或从标准输入传入密钥：

```bash
printf '%s' "$MY_SECRET_KEY" | ov config add custom \
  --name staging \
  --url https://staging.openviking.example.com \
  --api-key-stdin \
  --activate
```

新增托管服务配置时用 `--provider` 指定提供方，例如 BytePlus：

```bash
ov config add ov-service \
  --provider byteplus \
  --name byteplus \
  --api-key-env OPENVIKING_API_KEY \
  --activate
```

## 凭据、身份与选项优先级

### API Key 选择

| 调用方式 | 优先级（从高到低） |
|---|---|
| `ov --sudo <命令>` | 仅使用 `ovcli.conf` 中的 `root_api_key`（未配置则以退出码 `2` 报错；`--sudo` 仅支持 `admin`、`system`、`reindex`、`task status`、`task list`） |
| 普通 `ov <命令>` | `ovcli.conf` `api_key` → 回退 `ovcli.conf` `root_api_key` → 无鉴权（仅本地 `dev` 模式） |
| Python HTTP SDK | 构造函数 `api_key` → `ovcli.conf` `api_key`（**不会**回退到 `root_api_key`） |

### 请求头与命令选项

| 配置项 | 优先级（从高到低） |
|---|---|
| `X-OpenViking-Account` | `--account` 参数 → `ovcli.conf` `account` |
| `X-OpenViking-User` | `--user` 参数 → `ovcli.conf` `user` |
| `X-OpenViking-Actor-Peer` | `--actor-peer-id` 参数 → `ovcli.conf` `actor_peer_id` → 旧字段 `agent_id`（文件中不可同时配置两者） |
| `X-Gateway-Token` | `ovcli.conf` `gateway_token` → `ovcli.conf` `extra_headers["X-Gateway-Token"]`（大小写不敏感；会从常规附加头中剥离，专用于网关鉴权挑战重试） |
| 输出格式 | `-o` / `--output` 参数 → `ovcli.conf` `output` → `"table"` |
| 性能分析 / 上传交互 | `--profile`、`--progress` / `--no-progress`、`-v` / `--verbose` → `ovcli.conf` 对应布尔项 |
| 上传过滤（`add-resource`） | 命令行 `--ignore-dirs`、`--include`、`--exclude` 与 `ovcli.conf` `upload.*` 及 `.gitignore` **累加合并** |

### 显示语言优先级

1. `~/.openviking/ovcli.settings.conf` 中保存的语言（由 `ov language en` 或 `ov language zh-CN` 写入）
2. 环境变量 `OPENVIKING_LANG`（`en`、`zh`、`zh-CN` 等）
3. POSIX locale 变量：`LC_ALL` → `LC_MESSAGES` → `LANG`
4. 默认回退：`en`

在 CI、容器或 Agent Shell 等非交互环境中，若尚未生成 `ovcli.settings.conf`，请设置 `OPENVIKING_LANG=zh-CN`（或 `en`）或先执行一次 `ov language zh-CN` 以通过首次运行的语言检查。

## CLI 环境变量

| 环境变量 | 读取方 | 作用 |
|---|---|---|
| `OPENVIKING_CLI_CONFIG_FILE` | `ov`、Python HTTP SDK | 指定 `ovcli.conf` 路径（覆盖默认 `~/.openviking/ovcli.conf`） |
| `OPENVIKING_LANG` | `ov` | 未在 `ovcli.settings.conf` 保存语言时指定显示语言（`en` / `zh-CN`），并满足非交互语言检查 |
| `OPENVIKING_UPLOAD_MODE` | `ov` | 指定本地文件临时上传模式：`local` 或 `shared`（Rust `ov` CLI 不读取 `ovcli.conf` 中的 `upload.mode`） |
| `OPENVIKING_PRIVACY_RUN_STRICT` | `ov privacy run` | 设为 `1` 时禁止展开命令参数中的 <code v-pre>{{ov_privacy:...}}</code> 占位符（`--env`/`--env-file` 环境变量注入仍生效） |
| `OPENVIKING_ASSETS_CREDENTIALS_FILE` | `ov add-resource -m` | 覆盖 OpenViking Assets 凭据 YAML 路径（默认 `~/.openviking/openviking_assets_credentials.yaml`） |
| `VIKINGBOT_ENDPOINT` | `ov chat` | 直接覆盖 VikingBot 对话端点 |
| `OPENVIKING_URL` | `ov chat`（及 Agent 插件） | 未设 `VIKINGBOT_ENDPOINT` 时作为 `ov chat` 回退地址（`<OPENVIKING_URL>/bot/v1`）。普通 `ov` 命令仅从 `ovcli.conf` 读取 `url` |
| `VIKINGBOT_API_KEY` | `ov chat` | `ov chat` 可选 API Key 覆盖 |
| `OPENVIKING_API_KEY`（或自定义 `<ENV>`） | Agent 插件、SDK 脚本、`ov config add/edit --api-key-env` | 普通 `ov` 命令不会隐式读取该变量；可通过 `--api-key-env OPENVIKING_API_KEY` 写入配置，或直接供记忆插件使用 |

## 相关文档

- [`ov` CLI 命令参考](./ov.md)
- [客户端配置（`ovcli.conf`）](../config/client.md)
- [`openviking-server` CLI 参考](./openviking-server.md)
- [CLI 入门](../../getting-started/cli.md)
