# 为 OpenClaw 安装 OpenViking

OpenViking 通过 `@openviking/openclaw-plugin` 插件为 OpenClaw 提供长期记忆、知识库检索、语义搜索和 RAG 上下文能力。

这份文档同时面向用户和自动化 agent：用户可以按步骤执行，agent 可以按命令和 JSON 结果判断下一步。

## 收束版本升级

自动召回需要 `plugins.entries.openviking.hooks.allowConversationAccess=true`。setup 会补授权，但保留显式拒绝；`assemble` 不再补召回。配置仍来自 OpenClaw 配置及插件环境变量，不读取共享 `ovcli.conf` 或工作区覆盖。

`peer_role` 默认改为 `sender`，主人消息也按发送人归属；显式 `none` 保留。不同渠道的发送人 ID 不自动合并。`assistant` 模式的召回、采集继续使用 agent peer，但 MCP 工具不带 agent peer。

工具由服务端提供，名称为 `openviking__*`，属于宿主工具策略 `bundle-mcp` / `group:plugins`，还受沙箱限制。没有 requester 的运行和 CLI 后端没有此组工具。插件会接管已有的 `mcp.servers.openviking`，独立连接应先改名。本地文件打包上传不再支持。

托管上下文、trace、运行时查询覆盖和旧手写工具已经删除，旧配置键仍接受并提示。普通提交由服务端会话策略控制；空闲提交需开启 `memory.session_auto_commit.enabled`，结束和压缩仍主动提交。`openviking__remember` 提交后台抽取，不代表已生成记忆。采集为至少一次，确认丢失时可能重复消息。

退役字段与接口见[迁移参考](./docs/openviking-plugin-reference.md#upgrade-from-the-legacy-plugin)。排查可为 Gateway 进程设置 `OPENVIKING_DEBUG=1`。

## 不要把插件和 Skill 装混

`@openviking/openclaw-plugin` 是 OpenClaw 插件。

不要用下面这个命令安装本插件：

```bash
clawhub install openviking
```

这个命令安装的是名为 `openviking` 的 AgentSkill，不是 OpenClaw 插件。

安装插件应使用：

```bash
openclaw plugins install clawhub:@openviking/openclaw-plugin
```

## 前置要求

| 组件 | 要求 |
| --- | --- |
| Node.js | Compatible with your OpenClaw release; 22.22.3+ for 2026.8.1 |
| OpenClaw | >= 2026.8.1 |

插件以远程模式连接到已有的 OpenViking 服务。它不会帮你启动 OpenViking server。需要先启动 OpenViking，并保持服务运行，再把插件的 `baseUrl` 指向这个 HTTP 服务。默认本地地址是 `http://127.0.0.1:1933`。

OpenClaw 插件包版本边界：

- `2026.8.1` 是当前插件支持的最低 OpenClaw 版本。按请求者连接 MCP 需要此版本。
- `2026.5.3` 开始，OpenClaw 在安装包时会校验 TypeScript 插件入口是否有编译后的 JavaScript 产物。
- `2026.5.4` 及之后，已安装/全局插件如果缺少编译后的 JavaScript，运行时不再回退加载 `.ts` 源码，插件可能被跳过。
- 推荐的 `openclaw plugins install clawhub:@openviking/openclaw-plugin` 会安装已经发布并包含 `dist/*.js` 的插件包，普通用户不需要本地编译。
- `ov-install` 是备用/源码安装路径。当 ClawHub 或 OpenClaw 插件管理器路径不可用、被限流，或者明确需要测试源码 ref 时才使用。目标 OpenClaw `>= 2026.5.3` 时，它会在安装过程中编译插件。

快速检查：

```bash
node -v
openclaw --version
```

## 火山 OpenViking Service 一键接入

如果你使用的是火山控制台创建的 OpenViking Service 库，不需要启动本地 `openviking-server`。从控制台复制 OpenViking Service 的 server url、API Key，并按需配置 peer 标识：

```bash
OPENVIKING_BASE_URL="https://api.vikingdb.cn-beijing.volces.com/openviking" \
OPENVIKING_API_KEY="<your-openviking-service-api-key>" \
bash scripts/install.sh --json
```

这条命令会完成：

- 默认从 TOS `latest` 安装 OpenViking 插件。
- 写入 `$OPENCLAW_STATE_DIR/openviking.env`，默认是 `~/.openclaw/openviking.env`，权限为 `0600`。
- 调用 `openclaw openviking setup --base-url ... --api-key ...` 写入插件配置。
- 重启 `openclaw gateway`。
- 执行 `openclaw openviking status --json` 和 `openclaw config get plugins.slots.contextEngine` 验证。

如果需要把 OpenClaw assistant 说话人写成独立 `peer_id`，并让数据面 recall/search 使用对应 actor peer 视图，可以额外传：

```bash
OPENVIKING_BASE_URL="https://api.vikingdb.cn-beijing.volces.com/openviking" \
OPENVIKING_API_KEY="<your-openviking-service-api-key>" \
OPENVIKING_PEER_ROLE="assistant" \
OPENVIKING_PEER_PREFIX="openclaw-prod" \
bash scripts/install.sh --json
```

如果使用 root key 或可信服务身份，补充租户信息：

```bash
OPENVIKING_BASE_URL="https://api.vikingdb.cn-beijing.volces.com/openviking" \
OPENVIKING_API_KEY="<root-key>" \
OPENVIKING_ACCOUNT_ID="<account-id>" \
OPENVIKING_USER_ID="<user-id>" \
bash scripts/install.sh --json
```

离线下载包安装：

```bash
sh build.sh
OPENVIKING_BASE_URL="https://api.vikingdb.cn-beijing.volces.com/openviking" \
OPENVIKING_API_KEY="<your-openviking-service-api-key>" \
OPENVIKING_PEER_ROLE="assistant" \
OPENVIKING_PEER_PREFIX="openclaw-prod" \
bash output/install.sh --source tarball --tarball output/openviking.tgz --json
```

接入后，在火山 OpenViking Service 控制台检查：

- 发送一轮 OpenClaw 对话后，`Session` 下出现原始会话。
- 触发 `/compact` 或等待 commit 后，`User/memories` 出现长期记忆。
- 如果配置了 `peer_role=assistant`，数据面 recall/search 会携带对应 `X-OpenViking-Actor-Peer`，session message 仍用 body `peer_id` 做消息归因。
- 通过手动 `/add-resource` 导入文档、URL 或目录后，`Resources` 下出现对应知识，并可做目录递归检索。Agent 可见的 `add_resource` 工具默认禁用，只有显式设置 `enableAddResourceTool=true` 后才暴露。

## 启动 OpenViking Server

如果 OpenViking 和 OpenClaw 在同一台机器上，最短流程是：

```bash
pip install openviking --upgrade --force-reinstall
openviking-server init
openviking-server doctor
openviking-server
```

`openviking-server init` 用来生成服务端配置，`openviking-server doctor` 用来检查本地模型和 provider 鉴权是否可用，`openviking-server` 才是真正启动 HTTP API 的命令。OpenClaw 使用插件期间，这个服务进程需要一直运行。

后台启动可以用：

```bash
mkdir -p ~/.openviking/data/log
nohup openviking-server > ~/.openviking/data/log/openviking.log 2>&1 &
```

如果 OpenViking 跑在另一台机器上，需要监听可访问的地址和端口，例如：

```bash
openviking-server --host 0.0.0.0 --port 1933
```

然后把 OpenClaw 插件的 `baseUrl` 配成对应地址，例如 `http://your-server:1933`。

安装或重启插件前，先确认服务能访问：

```bash
curl http://127.0.0.1:1933/health
```

## 推荐安装方式

普通用户、正式环境和 agent 自动安装都优先使用这条路径。

### 1. 安装插件

```bash
openclaw plugins install clawhub:@openviking/openclaw-plugin
```

如果你的 OpenClaw 环境需要显式 registry 前缀，使用：

```bash
openclaw plugins install clawhub:@openviking/openclaw-plugin
```

### 2. 配置插件

用户交互式配置：

```bash
openclaw openviking setup
```

Agent 非交互配置：

```bash
openclaw openviking setup --base-url <OPENVIKING_URL> --api-key <API_KEY> --json
```

示例：

```bash
openclaw openviking setup --base-url http://127.0.0.1:1933 --api-key sk-xxx --json
```

`setup` 会写入 `plugins.entries.openviking.config`，并激活 `plugins.slots.contextEngine=openviking`。

如果 OpenViking 服务暂时不可达，但你仍希望先保存配置：

```bash
openclaw openviking setup --base-url <OPENVIKING_URL> --api-key <API_KEY> --allow-offline --json
```

如果使用 root API key，可能还需要租户上下文：

```bash
openclaw openviking setup \
  --base-url <OPENVIKING_URL> \
  --api-key <ROOT_API_KEY> \
  --account-id <ACCOUNT_ID> \
  --user-id <USER_ID> \
  --json
```

如果已有其他 context engine 占用 slot，setup 默认不会替换。确认要替换时再使用：

```bash
openclaw openviking setup --base-url <OPENVIKING_URL> --api-key <API_KEY> --force-slot --json
```

根据 OpenViking user 代表谁来选择 `--peer-role`：

| 值 | 存储示例 | 适用场景 |
| --- | --- | --- |
| `none`（显式设置） | `viking://user/alice/memories/...` | 该 OpenViking 用户下的所有对话共享 user-level 记忆，不使用具体 peer 的记忆子树。 |
| `assistant` | `viking://user/alice/peers/main/memories/...` | OpenViking user 代表人，并希望把 assistant 归因的 peer 记忆按不同 OpenClaw 助手分开。 |
| `sender`（默认） | `viking://user/support-agent/peers/customer-42/memories/...` | OpenViking user 代表 agent，并希望把 sender 归因的 peer 记忆按不同发送者分开。 |

发送人模式在安装和 setup 中使用 `sender`，不使用旧别名 `person`；`none` 和 `assistant` 仍可选。已有配置里的 `person` 仍按 `sender` 生效。

例如，让每个助手使用独立的 peer 记忆，并可选给 assistant id 加前缀：

```bash
openclaw openviking setup --base-url <OPENVIKING_URL> --api-key <API_KEY> --peer-role assistant --peer-prefix <PREFIX> --json
```

如果 OpenViking user 是 agent，按给它发消息的 sender 分开 peer 记忆：

```bash
openclaw openviking setup --base-url <OPENVIKING_URL> --api-key <API_KEY> --peer-role sender --json
```

OpenViking 会为每个用户初始化受管的 `peers/` 容器。`none` 表示插件不创建、也不路由到具体的 `peers/<peer_id>/memories` 子树。Actor-peer 召回同时包含用户共享记忆和当前 peer 记忆；切换配置不会搬迁已有记忆。

#### 无法执行 CLI 时直接配置文件

如果容器内无法执行 `openclaw` CLI，可以把以下字段合并到 OpenClaw 实际读取的配置文件。设置了 `OPENCLAW_CONFIG_PATH` 时使用该路径；否则通常是 `$OPENCLAW_STATE_DIR/openclaw.json`（默认 `~/.openclaw/openclaw.json`）。

```json
{
  "plugins": {
    "entries": {
      "openviking": {
        "enabled": true,
        "hooks": { "allowConversationAccess": true },
        "config": {
          "mode": "remote",
          "baseUrl": "http://openviking:1933",
          "apiKey": "<API_KEY>",
          "peer_role": "assistant"
        }
      }
    },
    "slots": {
      "contextEngine": "openviking"
    }
  }
}
```

- 插件必须已经安装；编辑前请备份配置，并把以上字段合并到现有 `plugins` 配置。
- 如果配置中已有 `plugins.allow`，把 `openviking` 追加进去；如果没有，不要仅为本插件新建 allowlist。
- `contextEngine` 是独占 slot；若已有其他 context engine，只有确认替换后再修改该字段。使用 root API key 时，还需在 `config` 中设置 `accountId` 和 `userId`。
- 容器连接其他服务时，`baseUrl` 应使用容器内可访问的服务地址，而不是 `127.0.0.1`。
- 推荐使用 `SecretRef` 对象作为 `apiKey`（而不是明文字符串），避免密钥直接落盘写入 `openclaw.json`。支持的形式与 OpenClaw 核心中 LLM/TTS/MCP 等 provider 配置使用的标准 `SecretRef` 一致：

  | 类型 | 示例 | 说明 |
  | --- | --- | --- |
  | `env` | `{ "source": "env", "id": "OPENVIKING_API_KEY" }` | 启动时读取同名环境变量。 |
  | `file` | `{ "source": "file", "id": "/etc/secrets/openviking.key" }` | 以 UTF-8 读取并去除首尾空白；`~` 可展开，适配 Kubernetes `secretKeyRef` 卷挂载、0600 权限文件。 |
  | `exec` | 打包版插件不支持（应用市场安装扫描会拦截子进程执行） | 改用命令包一层环境变量：`OPENVIKING_API_KEY=$(op read op://vault/openviking/credential)`，然后配 `env`。 |

  仍可使用纯字符串形式（含 `${ENV_VAR}` 插值）作为向后兼容路径；此时请限制文件权限或通过受控 Secret 卷提供，并在修改后重启 Gateway、容器或 Pod。

### 3. 重启 OpenClaw Gateway

```bash
openclaw gateway restart
```

如果你的 OpenClaw 版本使用不同的重启命令，请使用对应的 gateway 重启方式。

### 4. 验证

```bash
openclaw openviking status --json
```

期望结果：

| JSON 字段 | 期望值 |
| --- | --- |
| `configured` | `true` |
| `slotActive` | `true` |
| `health.ok` | 服务可达时应为 `true` |

也可以直接查看 OpenClaw 配置：

```bash
openclaw config get plugins.entries.openviking.config
openclaw config get plugins.slots.contextEngine
```

`plugins.slots.contextEngine` 应输出 `openviking`。

## Agent 判断规则

Agent 应优先使用 `--json`，并根据这些字段判断下一步：

| 结果 | 含义 | 建议动作 |
| --- | --- | --- |
| `success: true` | 配置已保存，setup 完成 | 重启 gateway，然后执行 status |
| `success: false`, `action: "slot_blocked"` | 配置可能已保存，但其他插件占用 `contextEngine` | 询问用户后再用 `--force-slot` |
| `success: false`, `action: "error"` | 校验失败 | 展示 `error`，不要宣称安装成功 |
| `health.ok: false` | 服务不可达 | 检查 URL/服务状态；只有用户接受时才用 `--allow-offline` |
| `keyProbe.keyType: "root_key"` | root key 需要租户上下文 | 追加 `--account-id` 和 `--user-id` |

## 配置说明

插件配置位于：

```text
plugins.entries.openviking.config
```

核心字段：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `mode` | `remote` | 兼容旧配置的字段。当前只支持 remote。 |
| `baseUrl` | `http://127.0.0.1:1933` | OpenViking HTTP 地址 |
| `apiKey` | 空 | OpenViking API key |
| `peer_role` | `sender`（默认） | 记忆归属：`none`（共享 `viking://user/<user_id>/memories`）、`assistant`（`.../peers/<assistant_id>/memories`）或 `sender`（`.../peers/<sender_id>/memories`）。旧值 `person` 作为 `sender` 的别名兼容。采集和召回使用所选 peer；MCP 工具仅在 sender 模式带 actor peer，assistant 模式工具不带 agent peer。 |
| `peer_prefix` | 空 | `peer_role=assistant` 时 assistant `peer_id` / actor peer 值的可选前缀。 |
| `accountId` | 空 | 使用 root API key 时需要 |
| `userId` | 空 | 使用 root API key 时需要 |

普通修改优先使用 setup：

```bash
openclaw openviking setup --reconfigure
```

查看当前配置：

```bash
openclaw config get plugins.entries.openviking.config
```

### 配置参数

插件连接到已有的远端 OpenViking 服务。

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| `baseUrl` | `http://127.0.0.1:1933` | 远端 OpenViking 服务地址 |
| `apiKey` | 空 | 远端 OpenViking API Key；服务端未开启认证时可不填 |
| `peer_role` | `sender`（默认） | 记忆归属：`none`、`assistant` 或 `sender`；旧值 `person` 作为 `sender` 的别名兼容。采集、召回使用所选 peer；MCP 工具仅在 sender 模式带 actor peer |
| `peer_prefix` | 空 | `peer_role=assistant` 时 assistant `peer_id` / actor peer 值的可选前缀 |

常见设置：

```bash
openclaw config set plugins.entries.openviking.config.baseUrl http://your-server:1933
openclaw config set plugins.entries.openviking.config.apiKey your-api-key
openclaw config set plugins.entries.openviking.config.peer_role assistant
openclaw config set plugins.entries.openviking.config.peer_prefix your-prefix
```

## 升级

```bash
openclaw plugins update openviking
openclaw gateway restart
openclaw openviking status --json
```

确认 `configured` 和 `slotActive` 都是 `true`。

## 卸载

```bash
openclaw plugins uninstall openviking
openclaw config set plugins.slots.contextEngine legacy
openclaw gateway restart
```

当前 OpenClaw 原生卸载不一定会把 `plugins.slots.contextEngine` 恢复为 `legacy`。显式执行 `config set` 可以避免 slot 继续指向已卸载插件。

## 可选链路健康检查

如果 status 已通过，还想验证 Gateway 到 OpenViking 的完整链路，可以在仓库 checkout 中运行：

```bash
python examples/openclaw-plugin/health_check_tools/ov-healthcheck.py
```

该脚本会注入一次真实对话，并在 OpenViking 侧验证会话捕获、提交、归档和记忆提取。详见 [health_check_tools/HEALTHCHECK-ZH.md](./health_check_tools/HEALTHCHECK-ZH.md)。

## 备用路径：ov-install

`ov-install` 是备用路径，不是主安装方式。仅当 `openclaw plugins install clawhub:@openviking/openclaw-plugin` 无法访问 ClawHub、被限流，或者你明确需要从 Git 分支/源码 ref 安装测试时使用。

先尝试 OpenClaw 插件管理器。如果该路径不可用，再执行：

```bash
npm install -g openclaw-openviking-setup-helper
ov-install
```

常用备用/源码参数：

| 参数 | 含义 |
| --- | --- |
| `--workdir PATH` | 指定 OpenClaw state 目录 |
| `--plugin-version=REF` | 指定插件版本：npm 版本、npm dist-tag 或 Git ref（插件版本 2026.12.4 及之后的 Git ref 需要 `openclaw-openviking-setup-helper` 2026.12.4 或更高版本） |
| `--current-version` | 查看 helper 记录的当前版本 |
| `--base-url URL` | OpenViking 服务器地址（启用非交互模式） |
| `--api-key KEY` | OpenViking API key |
| `--peer-role ROLE` | 记忆归属：`none`、`assistant` 或 `sender` |
| `--peer-prefix PREFIX` | assistant `peer_id` / actor peer 值的前缀 |
| `--update` | 更新 helper 管理的安装 |

面向用户的安装，请先使用 `openclaw plugins install clawhub:@openviking/openclaw-plugin`。只有作为备用路径时才选择 `ov-install`。

## 从 ov-install 迁移到 openclaw plugin install

如果之前通过 `ov-install` 安装了 OpenViking，切换到推荐的 `openclaw plugins install` 安装方式前需要清理。

### 同一插件 ID（openviking，版本 >= 0.3.x）

ov-install 的 context-engine 部署会将文件写入 `~/.openclaw/extensions/openviking/`。通过 npm 安装后，OpenClaw 可能仍从旧目录加载。清理步骤：

```bash
# 删除 ov-install 部署的文件
rm -rf ~/.openclaw/extensions/openviking/

# 通过 OpenClaw 插件管理器安装
openclaw plugins install clawhub:@openviking/openclaw-plugin

# 重新配置（openclaw.json 中的已有配置会保留）
openclaw openviking setup --reconfigure
openclaw gateway restart
openclaw openviking status --json
```

已有的配置字段（`baseUrl`、`apiKey`、`peer_role`、`peer_prefix` 等）会保留。

### 旧插件 ID（memory-openviking，版本 < 0.3.x）

旧版 memory 插件使用了不同的插件 ID 和 slot：

```bash
# 卸载旧插件
openclaw plugins uninstall memory-openviking 2>/dev/null || true

# 清理旧 slot 和文件
openclaw config set plugins.slots.memory none
rm -rf ~/.openclaw/extensions/memory-openviking/

# 安装新插件
openclaw plugins install clawhub:@openviking/openclaw-plugin
openclaw openviking setup --base-url <OPENVIKING_URL> --api-key <API_KEY> --json
openclaw gateway restart
openclaw openviking status --json
```

或使用清理脚本：

```bash
bash examples/openclaw-plugin/upgrade_scripts/cleanup-memory-openviking.sh
```

另见：[INSTALL.md](./INSTALL.md)、[INSTALL-AGENT.md](./INSTALL-AGENT.md) 和 [docs/openviking-tos-install-guide.md](./docs/openviking-tos-install-guide.md)。

开启 debug 后，共享 flow 的诊断日志位于 `$OPENCLAW_STATE_DIR/openviking/debug.log`（默认 `~/.openclaw/openviking/debug.log`）；同时检查 Gateway 日志中的插件提示。
