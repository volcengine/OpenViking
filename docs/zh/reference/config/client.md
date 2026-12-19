---
description: 客户端配置文件（ovcli.conf）、Agent 记忆插件配置、工作区配置层与工作区 Peer 规则的完整字段参考。
---

# 客户端配置（`ovcli.conf`）

`ovcli.conf` 是 `ov` CLI 与 Python HTTP SDK 共用的客户端配置文件，用于保存服务端连接、鉴权身份、命令默认行为和上传过滤规则。

> **完整 JSON Schema**：[`ovcli.conf.schema.json`](/schemas/ovcli.conf.schema.json)（由 `OVCLIConfig` 自动导出并受 CI 校验）。请通过编辑器的 `json.schemas` 关联，不要在 `ovcli.conf` 内联写入 `"$schema"`（严格校验器会拒绝未知顶层字段）。

采用共享配置加载器的 Agent 记忆插件也会读取 `ovcli.conf` 中的 `plugin` 段、仓库级工作区配置文件以及 `OPENVIKING_*` 环境变量，以控制召回、会话捕获和诊断。各宿主支持范围见[Agent 集成](../../agents/overview.md)。

可使用 `ov config` 管理 CLI 连接配置，使用 `ov config show` 查看脱敏后的当前配置。编辑或重命名配置时会保留 `plugin` 等额外顶层字段；切换配置时，若目标配置未定义 `plugin`，则保留当前生效文件中已有的插件配置。多环境管理与环境变量优先级详见[CLI 配置与多环境管理](../cli/cli-config.md)。

默认路径：

```text
~/.openviking/ovcli.conf
```

通过环境变量指定其他文件：

```bash
export OPENVIKING_CLI_CONFIG_FILE=/path/to/ovcli.conf
```

## 完整示例

```json
{
  "url": "https://openviking.example.com",
  "api_key": "<user-or-admin-key>",
  "root_api_key": "<root-key>",
  "actor_peer_id": "agent:research-assistant",
  "timeout": 60,
  "output": "table",
  "echo_command": true,
  "show_progress": false,
  "verbose": false,
  "profile": false,
  "upload": {
    "ignore_dirs": "node_modules,.cache,dist",
    "include": "*.md,*.pdf",
    "exclude": "*.tmp,*.log"
  },
  "extra_headers": {
    "X-Tenant": "acme"
  },
  "gateway_token": "<gateway-token>",
  "plugin": {
    "recallCompress": "off"
  }
}
```

按需填写即可；本地 `dev` 模式通常只需要 `url`。trusted 部署另按[身份认证](../../operate/security/authentication.md)配置 `account`、`user` 及对应凭据；在 `api_key` 模式下，服务端按密钥推断身份并忽略 `account` 和 `user`。

## 连接与鉴权

<table class="ov-grouped-table">
  <thead>
    <tr><th>分组</th><th>字段</th><th>默认值</th><th>作用</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-group" rowspan="3">连接与路由</td>
      <td class="ov-key"><code>url</code></td>
      <td class="ov-def"><code>127.0.0.1:1933</code></td>
      <td>OpenViking 服务端 HTTP(S) 地址</td>
    </tr>
    <tr>
      <td class="ov-key"><code>extra_headers</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>每个请求附加的自定义 HTTP 请求头（兼容旧别名 <code>extra_header</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>gateway_token</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>网关鉴权挑战重试时发送的 <code>X-Gateway-Token</code></td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="6">密钥与身份</td>
      <td class="ov-key"><code>api_key</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>普通数据操作使用的 user/admin key</td>
    </tr>
    <tr>
      <td class="ov-key"><code>root_api_key</code></td>
      <td class="ov-def"><code>null</code></td>
      <td><code>ov --sudo</code> 管理操作使用的 root key（须与 <code>ov.conf</code> 中 <code>server.root_api_key</code> 一致）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>account</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>trusted 部署使用的账号身份头（<code>X-OpenViking-Account</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>user</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>trusted 部署使用的用户身份头（<code>X-OpenViking-User</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>actor_peer_id</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>默认 Actor Peer 标识头（<code>X-OpenViking-Actor-Peer</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>agent_id</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>旧版兼容别名；新配置请用 <code>actor_peer_id</code>，不可同时设置</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="4">LDAP / OIDC</td>
      <td class="ov-key"><code>auth_mode</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>可选客户端认证模式：<code>"api_key"</code>、<code>"ldap"</code>、<code>"oidc"</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>ldap_username</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>LDAP 认证用户名</td>
    </tr>
    <tr>
      <td class="ov-key"><code>ldap_password</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>LDAP 认证密码</td>
    </tr>
    <tr>
      <td class="ov-key"><code>oidc_token</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>OIDC Bearer 令牌</td>
    </tr>
  </tbody>
</table>

### API Key 选择

| 配置方式 | 普通命令 | `ov --sudo` |
|---|---|---|
| 仅配置 `api_key` | 使用 user/admin key | 不可用 |
| 仅配置 `root_api_key` 并配 `account`、`user` | trusted 模式使用 root key 与显式身份；`api_key` 模式拒绝访问租户数据 | 使用 root key |
| 同时配置 `api_key` 和 `root_api_key` | 使用 `api_key` | 使用 `root_api_key` |
| 均未配置 | 仅适用于未鉴权的本地 `dev` 服务 | 不可用 |

[服务端配置](./server.md) 中的 `server.root_api_key` 是服务端校验的根凭据；CLI 管理该服务时，`ovcli.conf` 中的 `root_api_key` 须与之保持一致。

## 命令行为

<table class="ov-grouped-table">
  <thead>
    <tr><th>字段</th><th>默认值</th><th>作用</th></tr>
  </thead>
  <tbody>
    <tr><td class="ov-key"><code>timeout</code></td><td class="ov-def"><code>60</code>（秒）</td><td>HTTP 请求超时（<code>&gt; 0</code>）</td></tr>
    <tr><td class="ov-key"><code>output</code></td><td class="ov-def"><code>"table"</code></td><td>默认 CLI 输出格式（<code>"table"</code> / <code>"json"</code>），<code>-o</code> 可单次覆盖</td></tr>
    <tr><td class="ov-key"><code>echo_command</code></td><td class="ov-def"><code>true</code></td><td>是否回显 <code>find</code>、<code>search</code>、<code>ls</code> 等命令的实际请求参数</td></tr>
    <tr><td class="ov-key"><code>show_progress</code></td><td class="ov-def"><code>false</code></td><td>上传时是否默认显示进度条</td></tr>
    <tr><td class="ov-key"><code>verbose</code></td><td class="ov-def"><code>false</code></td><td>上传时是否默认打印诊断信息</td></tr>
    <tr><td class="ov-key"><code>profile</code></td><td class="ov-def"><code>false</code></td><td>是否默认附带 <code>profile=1</code> 参数（需服务端启用 <code>server.profile_enabled</code>）</td></tr>
  </tbody>
</table>

命令行选项（`-o/--output`、`--profile`、`--progress`、`--no-progress`、`-v/--verbose`）在本次执行时优先于配置文件。

## 上传过滤

```json
{
  "upload": {
    "ignore_dirs": "node_modules,.cache,dist",
    "include": "*.md,*.pdf",
    "exclude": "*.tmp,*.log"
  }
}
```

<table class="ov-grouped-table">
  <thead>
    <tr><th>模块</th><th>字段</th><th>默认值</th><th>作用</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-group" rowspan="4"><code>upload</code></td>
      <td class="ov-key"><code>ignore_dirs</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>逗号分隔目录名，本地目录上传时忽略</td>
    </tr>
    <tr>
      <td class="ov-key"><code>include</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>逗号分隔 glob，仅上传匹配的文件</td>
    </tr>
    <tr>
      <td class="ov-key"><code>exclude</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>逗号分隔 glob，排除匹配的文件</td>
    </tr>
    <tr>
      <td class="ov-key"><code>mode</code></td>
      <td class="ov-def"><code>null</code></td>
      <td><code>"local"</code> / <code>"shared"</code>（仅 Python HTTP SDK；Rust <code>ov</code> CLI 需设 <code>OPENVIKING_UPLOAD_MODE=shared</code>）</td>
    </tr>
  </tbody>
</table>

本地目录上传同样遵循 `.gitignore`。命令行 `--ignore-dirs`、`--include`、`--exclude` 会与配置文件中的规则累加合并。

## 插件配置

记忆插件的默认项写在 `plugin` 段下。直接挂在 `plugin` 下的键对所有采用共享加载器的插件生效；以宿主名命名的嵌套对象（如 `claude_code`、`codex`、`opencode`）只覆盖对应宿主。

```json
{
  "url": "https://openviking.example.com",
  "api_key": "<user-or-admin-key>",
  "plugin": {
    "recallCompress": "off",
    "bypassSessionPatterns": ["/tmp/**", "**/scratch/**"],
    "claude_code": {
      "captureAssistantTurns": false
    }
  }
}
```

许多插件项都有对应的 `OPENVIKING_*` 环境变量（例如 `OPENVIKING_RECALL_LIMIT` 对应 `recallLimit`、`OPENVIKING_CAPTURE_ASSISTANT_TURNS` 对应 `captureAssistantTurns`、`OPENVIKING_BYPASS_SESSION` 对应 `plugin.bypassSession`）。请勿将环境变量名直接写成 JSON 键。列表类选项（`bypassSessionPatterns`、`recallQueryFilters`、`captureFilters`）在 JSON 中为数组、在环境变量中为逗号分隔字符串，含字面逗号的值必须写在 JSON 数组中。

优先级从高到低：环境变量 → [工作区各层](#工作区配置) → `plugin.<harness>` → `plugin` → `ov.conf` 旧版按宿主分块 → 内置默认值。独立启动的 hook 每次触发都会重新读盘；常驻插件和环境变量改动需重启宿主 Agent。运行 `ov-memory-doctor` 可查看最终解析值并提示拼写错误的键名。各宿主支持项见[插件开发与能力参考](../../agents/plugin-development.md)。

### 提交配置

基于共享加载器的记忆插件在宿主压缩上下文前和会话结束时提交会话；中间过程由服务端在会话首次写入后按自动提交策略触发：

| 配置项 | 环境变量 | 默认值 | 作用 |
|---|---|---|---|
| `commitTokenThreshold` | `OPENVIKING_COMMIT_TOKEN_THRESHOLD` | `100000` | 待提交 token 达到该阈值时由服务端提交 |
| `commitIdleSeconds` | `OPENVIKING_COMMIT_IDLE_SECONDS` | `1800` | 会话空闲达到该秒数后由服务端提交（`0` 关闭；小于 `300` 按 `300` 计；需服务端开启 `memory.session_auto_commit.enabled`） |
| `autoCommitOnCompact` | `OPENVIKING_AUTO_COMMIT_ON_COMPACT` | `true` | 宿主压缩上下文前提交 |

阈值与空闲自动提交需要 OpenViking 服务端 `0.4.14+`（更低版本仅在压缩前与会话结束时提交）。共享加载器插件不再读取 `commitTurnThreshold` 和 `commitKeepRecentCount`（OpenClaw 保留各自的 `commitKeepRecentCount`）。所有插件的 `recallCompress` 默认均为 `"off"`，需启用召回摘要时设为 `"auto"`。

## 工作区配置

仓库可自带插件配置，使项目的记忆行为随代码签出流转。工作区根目录下可放两个文件，另有一层本机注册表：

```text
<repo-root>/.openviking/config.json         # 提交到仓库，团队共享
<repo-root>/.openviking/config.local.json   # 本地私有，不提交
~/.openviking/workspaces/<slot>.json        # 本机注册表，每个工作区一个文件
```

工作区根目录为向上查找最先命中的含 `.git`、`.openviking/config.json` 或 `.openviking/config.local.json` 的目录；`$HOME` 与文件系统根目录永不被视作工作区根。三者皆无的目录不是工作区，没有配置层、没有注册表条目，也不派生专属 peer。注册表 `<slot>` 名由根目录名与完整路径哈希拼接而成，同一机器上的多份 clone 互不冲突。仅采用共享加载器的记忆插件读取这些层，`ov` 命令不读取。

### 优先级

从高到低：

| 层 | 生效范围 |
|---|---|
| `OPENVIKING_*` 环境变量 | 当前进程 |
| `~/.openviking/workspaces/<slot>.json` | 本机上的该工作区 |
| `<repo-root>/.openviking/config.local.json` | 本地这份签出，私有 |
| `<repo-root>/.openviking/config.json` | 整个仓库，随代码提交 |
| `ovcli.conf` [`plugin.<harness>`](#插件配置) | 本机的单个宿主 |
| `ovcli.conf` `plugin` | 本机的全部宿主 |
| `ov.conf` 宿主段 | 旧部署兼容层 |
| 内置默认值 | 兜底默认 |

高层标量覆盖低层；列表跨层取并集，若首元素为 `"!reset"` 则清空低层配置项（例如 `["!reset", "*/scratch/*"]`）。注册表文件不通过命令写入，可按 `ov-memory-doctor` 打印的路径手工创建，使用相同 schema（`version: 1`）。

### Schema

必须声明 `version: 1`，其他版本号的文件会被跳过并告警。

```json
{
  "version": 1,
  "peer": { "source": "git" },
  "recall": { "peer_scope": "actor", "max_items": 20 },
  "capture": { "commit_token_threshold": 100000 },
  "labels": { "team": "search" }
}
```

<table class="ov-grouped-table">
  <thead>
    <tr><th>模块</th><th>配置项</th><th>取值与说明</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-group" rowspan="2"><code>peer</code></td>
      <td class="ov-key"><code>source</code></td>
      <td><code>"git"</code> / <code>"cwd"</code> / <code>"none"</code> / 模板或模板列表：工作区 peer 推导规则（默认仅 Git 仓库生成）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>id</code></td>
      <td>字符串：显式固定 peer，优先于 <code>peer.source</code></td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="6"><code>recall</code></td>
      <td class="ov-key"><code>enabled</code></td>
      <td>boolean：是否启用召回</td>
    </tr>
    <tr>
      <td class="ov-key"><code>peer_scope</code></td>
      <td><code>"all"</code>（扫描其他 peer 并按类降分）或 <code>"actor"</code>（仅用户级与当前工作区 peer）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>dedup_turns</code></td>
      <td>integer（<code>0</code>–<code>20</code>）：召回结果与最近多少轮对话去重</td>
    </tr>
    <tr>
      <td class="ov-key"><code>max_items</code></td>
      <td>integer（<code>1</code>–<code>50</code>）：召回最大条数</td>
    </tr>
    <tr>
      <td class="ov-key"><code>quotas</code></td>
      <td>仅用于 <code>mode="context"</code> 自动召回。设置 <code>ovcli.conf</code> 的 <code>plugin.recallQuotas</code> 或工作区的 <code>recall.quotas</code>，例如 <code>{"preferences": 3, "resources": 0}</code>。优先于 <code>max_items</code> 分配，各项为非负整数，上限 50。停用服务端配置中保留的类别请设为 0。回退到旧版 <code>/recall</code> 或原始搜索时配额不生效。主动 MCP 搜索不受影响。</td>
    </tr>
    <tr>
      <td class="ov-key"><code>score_threshold</code></td>
      <td>number（<code>0</code>–<code>1</code>）：召回最低相关度分数</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="2"><code>capture</code></td>
      <td class="ov-key"><code>enabled</code></td>
      <td>boolean：是否启用会话捕获</td>
    </tr>
    <tr>
      <td class="ov-key"><code>commit_token_threshold</code></td>
      <td>integer（<code>1000</code>–<code>1000000</code>）：服务端提交会话的待提交 token 阈值</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="3">其他</td>
      <td class="ov-key"><code>bypass.session_patterns</code></td>
      <td>glob 数组：命中会话 ID 或工作目录时跳过召回与捕获</td>
    </tr>
    <tr>
      <td class="ov-key"><code>usage.view</code> / <code>output</code></td>
      <td>Codex OV-Usage 摘要栏：<code>summary</code>/<code>expanded</code>/<code>off</code> 及 <code>auto</code>/<code>terminal</code>/<code>desktop</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>labels</code></td>
      <td>object：供人阅读的元数据，插件不读取</td>
    </tr>
  </tbody>
</table>

越界数值会被限制到最近边界并告警，无法识别的枚举值与未知键会被忽略。

### 工作区 Peer

peer 是用户空间下的路径前缀——`viking://user/<you>/peers/<peer>/memories`——用于聚合单个项目的记忆。默认仅 Git 仓库生成 peer：优先使用归一化后的 `origin` URL，其次为仓库根路径。非 Git 目录不发送 peer，记忆直接落入用户级空间 `viking://user/<you>/memories`，避免一次性任务目录产生大量空 peer。

规则由 `peer.source` 控制（环境变量写作 `OPENVIKING_PEER_SOURCE`，`ovcli.conf` 中写作 `plugin.peerSource` 或 `plugin.<harness>.peerSource`）。

远端身份仅取 `origin`（不回退到 `upstream`，也不使用 root-commit SHA，以免 fork 冲突或浅克隆漂移）。无 `origin` 的本地 Git 仓库使用仓库根路径；若需跨仓库共享记忆或在移动目录后保持身份不变，请显式设置 `peer.id`。

#### 让一个目录拥有独立记忆

在该目录下创建 `.openviking/config.json`：

```json
{"version": 1, "peer": {"id": "my-project"}}
```

若无更高优先级的 peer 设置或嵌套工作区覆盖，无论该目录是否为 Git 仓库，其下及子目录捕获的记忆均写入 peer `my-project`。该 ID 与路径无关，移动目录、改名或换机后仍保持一致；连接同一服务端、同一账号和用户的多个目录填写相同 `peer.id` 即可有意共享记忆。

其他设置方式（优先级从高到低）：

| 位置 | 效果 |
|---|---|
| `OPENVIKING_PEER_ID=my-project` | 单进程指定 peer；凭据固定读取 `ovcli.conf` 时忽略，宿主显式传入的 peer 优先 |
| `.openviking/config.json` 的 `peer.id` | 指定当前工作区 peer（推荐；私有设置写进 `config.local.json`） |
| 同文件的 `peer.source` | 按规则推导（`"cwd"` 用路径，`"team-{dir}"` 用模板） |
| `ovcli.conf` 的 `plugin.peerSource` 或 `OPENVIKING_PEER_SOURCE` | 本机全局默认；设为 `"cwd"` 可全局恢复旧版路径行为 |

| `peer.source` | 含义 |
|---|---|
| `"git"` | 默认值。归一化后的 `origin` URL，否则取仓库根路径，等价于 `["{git_remote}", "{git_root}"]`。仓库外不发送任何 peer，也不加前缀。 |
| `"cwd"` | 工作目录中所有非字母数字字符替换为 `-`，与早期版本逐字节一致 |
| `"none"` | 不发送任何 peer（等同于 `OPENVIKING_WORKSPACE_PEER=0`） |
| 模板 / 模板列表 | 如 `"git-{git_remote}"` 或 `["{git_remote}", "team-{dir}"]`，按顺序尝试，变量为空时顺延至下一项 |

| 变量 | 取值 | 何时为空 |
|---|---|---|
| `{git_remote}` | 归一化后的 `origin`，形如 `github.com-org-repo` | 不在 Git 仓库中，或仓库没有 `origin` |
| `{git_root}` | 仓库根路径，所有非字母数字字符替换为 `-` | 不在 Git 仓库中（子目录放 `.openviking/config.json` 仍保持仓库根路径） |
| `{cwd}` | 工作目录路径，所有非字母数字字符替换为 `-` | 不会为空，但不在任何默认推导链中，仅显式指定时使用 |
| `{dir}` | 工作区根目录名（仓库根或包含 `.openviking/config.json` 的目录） | 目录不是工作区 |
| `{harness}` | 当前 Agent 名称（`claude-code`、`codebuddy`、`codex`、`dsh`、`opencode`、`pi`、`cursor`、`trae`、`trae-cn`、`zcode`、`qoder`、`copilot`、`mcode`、`antigravity`） | 不会为空，但 MCP 代理不参与推导，纯代理读路径无法解析该变量 |

推导过程直接读取 Git 元数据文件（不依赖 `PATH` 中的 `git` 命令），将同一仓库的 SSH 与 HTTPS 地址归一化为同一标识，且不会把 URL 中的内嵌 token 带入 peer ID。

#### 按场景选择

| 场景 | 做法 |
|---|---|
| 带 `origin` 的仓库 | 无需配置；所有 clone、worktree 与子目录自动共享一个 peer |
| Fork 仓库 | 因 `origin` 不同默认与上游隔离；如需合并，在两边写相同 `peer.id` |
| 无 remote 的本地仓库 | 默认用仓库根路径（换机即变）；长期项目建议显式设置 `peer.id` |
| 长期使用的非 Git 目录 | 创建 `.openviking/config.json` 并写入 `peer.id` |
| Monorepo 中子项目独立记忆 | 在子项目放 `.openviking/config.json` 并设 `peer.source: "{git_remote}-{dir}"` |
| 一次性任务目录 | 无需配置，记忆写入用户级空间 |
| 同一仓库下按 Agent 隔离记忆 | 显式设置 `peer.source: "{git_remote}-{harness}"` |
| 多个目录共享一份记忆 | 各目录写入相同 `peer.id` |
| 不做项目隔离 | 设置 `peer.source: "none"`（或 `OPENVIKING_WORKSPACE_PEER=0`） |

### 召回隔离

`peer.source` 决定写入位置，`recall.peer_scope` 决定召回范围（`ovcli.conf` 中写作 `plugin.recallPeerScope`，环境变量为 `OPENVIKING_RECALL_PEER_SCOPE`）。peer 仅是路径前缀，并非租户边界。

| `recall.peer_scope` | 召回行为 |
|---|---|
| `"all"`（默认） | 用户级记忆与本工作区 peer 全权重参与，同时扫描同用户的其他 peer 并按服务端 `other_peer_penalty` 降分（默认 events/entities 扣 `0.1`，preferences/experiences/resources/skills 扣 `0.02`） |
| `"actor"` | 仅读用户级记忆和本工作区 peer，并额外查一次按旧版 cwd 规则推导的 peer，确保升级前记忆不丢失 |

切换至 `"git"` 默认规则无需迁移数据。若服务端版本过旧不识别 `peer_scope`，插件会记录一次降级并发出告警，而非静默放宽范围。

### 工作区文件不能设置的内容

由于 hook 非交互执行，工作区文件在结构上限制以下内容：

- 无论出现在哪一层，连接与凭据类键（`url`、`api_key`、`root_api_key`、`account`、`user`、`extra_headers` 等）都会被剥离并告警；数据发往哪个服务端始终仅由 `ovcli.conf` 与环境变量决定。
- 工作区文件不会展开 `${VAR}`。

请收窄 `.gitignore`，确保 `.openviking/config.json` 可以提交而临时目录和私有文件被忽略：

```text
.openviking/media/
.openviking/downloads/
.openviking/config.local.json
```

`ov-memory-doctor` 会列出所有工作区级覆盖项，并在检测到整目录 `.openviking/` 忽略规则时发出警告。

## 环境变量与多环境配置

在容器或云环境中，`ovcli.conf` 支持在 `url`、`api_key` 与 `root_api_key` 中使用整字段环境变量引用：

```json
{
  "url": "${OPENVIKING_URL}",
  "api_key": "${OPENVIKING_API_KEY}"
}
```

引用必须占据整个字段值（`url` 须解析为不含凭据、查询参数和 fragment 的 HTTP(S) 基础地址；密钥不能含首尾空白）。CLI 仅按当前命令所需字段惰性解析，缺失或为空时按变量名报错并保留文件中的引用（可用 `ov config validate` 校验；若其他客户端共用默认 `~/.openviking/ovcli.conf`，建议放入独立文件并通过 `OPENVIKING_CLI_CONFIG_FILE` 指定）。

常用 Agent 插件环境变量覆盖项（优先级最高，修改后须重启宿主）：`OPENVIKING_AUTO_RECALL`（`1`/`0`，默认 `1`，开关每轮自动召回）、`OPENVIKING_AUTO_CAPTURE`（`1`/`0`，默认 `1`，开关自动捕获）与 `OPENVIKING_DEBUG_LOG`（调试日志文件路径，排查插件不生效时配合 `ov-memory-doctor` 使用）。

CLI 环境变量全表、命名配置文件（`~/.openviking/ovcli.conf.<name>`）以及脚本化 `ov config` 命令见[CLI 配置与多环境管理](../cli/cli-config.md)。交互式入门流程见[CLI 入门](../../getting-started/cli.md)。
