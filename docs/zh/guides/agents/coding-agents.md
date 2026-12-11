---
description: 通过统一安装器为 Claude Code、Codex、Cursor、TRAE、OpenCode、DSH 等 12 款编程 Agent 安装、验证与排查 OpenViking 插件。
---

# 编程 Agent 集成

以下 12 款编程 Agent 共用同一套 OpenViking 插件流程：会话开始自动注入会话初始上下文（用户画像、记忆索引与技能目录）、每轮提问自动召回、每轮回复后自动捕获、服务端自动提交、离线重试队列、`viking://` URI 防护、服务端 MCP 工具，以及 5 个内置 skill（`openviking-memory`、`openviking-skills`、`ov-experience-memory`、`openviking-rule-search`、`ov-memory-doctor`）。

源码：[`examples/agent-hook-plugin`](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)（进程内插件另见 [OpenCode](https://github.com/volcengine/OpenViking/tree/main/examples/opencode-plugin) 与 [DSH](https://github.com/volcengine/OpenViking/tree/main/examples/dsh-memory-plugin)）。共享能力基线与完整事件对照表见[插件架构与开发规范](./plugin-development.md#capability-baseline)。

| 编程 Agent | 会话前缀 | 配置键 | 调试日志（`OPENVIKING_DEBUG=1`） |
|---|---|---|---|
| [Claude Code](#claude-code) | `cc-` | `plugin.claude_code` | `~/.openviking/logs/cc-hooks.log` |
| [Codex / TraeCode CLI 2.0](#codex) | `cx-` | `plugin.codex` | `~/.openviking/logs/codex-hooks.log` |
| [Cursor](#cursor) | `cu-` | `plugin.cursor` | `~/.openviking/logs/cursor-hooks.log` |
| [TRAE / TRAE CN](#trae) | `tr-` / `trcn-` | `plugin.trae` | `~/.openviking/logs/trae-hooks.log` / `trae-cn-hooks.log` |
| [OpenCode](#opencode) | `oc-` | `plugin.opencode` | `~/.config/opencode/openviking/openviking-memory.log` |
| [DeepSeek Harness](#dsh) | `dsh-` | `plugin.dsh` | DSH 运行时日志 / doctor |
| [CodeBuddy Code](#codebuddy) | `cb-` | `plugin.codebuddy` | `~/.openviking/logs/codebuddy-hooks.log` |
| [Qoder CLI](#qoder) | `qd-` | `plugin.qoder` | `~/.openviking/logs/qoder-hooks.log` |
| [GitHub Copilot](#copilot) | `cp-` | `plugin.copilot` | `~/.openviking/logs/copilot-hooks.log` |
| [ZCode](#zcode) | `zc-` | `plugin.zcode` | `~/.openviking/logs/zcode-hooks.log` |
| [Kimi Code](#kimicode) | `kc-` | `plugin.kimicode` | `~/.openviking/logs/kimicode-hooks.log` |
| [Antigravity](#antigravity) | `ag-` | `plugin.antigravity` | `~/.openviking/logs/antigravity-hooks.log` |

## 安装 {#install}

**前置条件**：macOS、Linux 或 Windows（Beta）；macOS / Linux 需 Node.js 18+（Windows 及 Codex 需 Node.js 22+）；以及可用的 OpenViking 服务（托管或自建）。

运行统一安装脚本并勾选要接入的 Agent；重复运行安全且幂等：

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash
# AI agent 如不确定是否执行，可先阅读脚本头部，其中写明了它会做什么、如何核实。
```

```powershell [Windows PowerShell (Beta)]
irm https://openviking.ai/install.ps1 | iex
# AI agent 如不确定是否执行，可先阅读脚本头部，其中写明了它会做什么、如何核实。
```

:::

若 `~/.openviking/ovcli.conf` 已保存连接信息，可直接静默安装指定编程 Agent：

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash -s -- --yes --harness <name>
```

```powershell [Windows PowerShell (Beta)]
& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --yes --harness <name>
```

:::

### Windows（Beta）说明

Windows 安装器接受与 macOS / Linux 相同的选项并支持同样的 Agent，直接使用系统自带的 PowerShell 即可运行，无需 WSL、Git for Windows 或管理员权限。几处差异如下：

- **个人目录简写（`~`）**：文档中的 `~` 对应 `%USERPROFILE%`（连接配置位于 `%USERPROFILE%\.openviking\ovcli.conf`）。在 PowerShell 命令中请将 `~` 写作 `$HOME`（例如 `node $HOME/.config/opencode/plugins/openviking/scripts/ov-memory-doctor.mjs`）。
- **Node.js 22+**：缺失或版本低于 22 时，交互式安装器会提出为当前用户安装最新 LTS 到 `%LOCALAPPDATA%\OpenViking\node`。使用 `--yes` 或无终端运行时，需附加 `--install-node`。装好 Node.js 后，先关闭并重新打开终端与编辑器再重启 Agent，使其能找到 `node`。
- **传入参数**：直接执行 `irm ... | iex` 无法传参，可改用上方 `& ([scriptblock]::Create(...))` 形式，或先设置环境变量（`OPENVIKING_YES=1`、`OPENVIKING_HARNESS`、`OPENVIKING_URL`、`OPENVIKING_API_KEY`、`OPENVIKING_LANG`、`OPENVIKING_INSTALL_NODE=1`）。
- **权限、文件占用与 Arm64**：Windows 无 `0600` 权限位（写入文件沿用用户目录权限，其他用户无法访问）。若正在运行的 Agent 占用了插件文件，按提示退出该 Agent 后重跑安装器即可。Windows on Arm 暂无 `ov` CLI 构建，安装器会自动跳过，不影响各 Agent 使用。

### 选择连接凭据

安装脚本会引导配置 OpenViking 连接：

- **OpenViking 托管服务（OpenViking Managed Service）**：
  - **Volcengine（火山引擎）**：输入服务 API Key，URL 由安装器自动填充。
  - **BytePlus**：输入 API Key，详见[云服务商接入](../../operate/deployment/cloud-providers.md)（旧版安装器选择**自定义 URL**）。
- **Self-hosted / local（本地自建）**：连接本机 `http://127.0.0.1:1933`。
- **Custom URL**（或 **Custom URL / keep current**）：填写远程自建服务地址与 API Key。

Hook 与 MCP 代理统一读取 `~/.openviking/ovcli.conf`。环境变量 `OPENVIKING_URL` 与 `OPENVIKING_API_KEY` 默认覆盖配置文件，可通过 `OPENVIKING_CREDENTIAL_SOURCE=cli` 固定使用配置文件。各客户端行为开关位于 `ovcli.conf` 的 `plugin.<host>`（见[客户端配置](../../reference/config/client.md)）。

### 工作区 Peer

记忆按当前所在仓库推导出的 peer 归档，详见[客户端配置](../../reference/config/client.md)。要让一个不是仓库的目录拥有独立记忆，在其中创建 `.openviking/config.json`，内容为 `{"version": 1, "peer": {"id": "my-project"}}`。

## 引导、验证、升级与卸载

1. **重启客户端**：安装后完全退出并重启对应 Agent 或 IDE，开启新会话。
2. **首次引导**：在新会话中让 Agent 按 `https://docs.openviking.net/agents/zh/onboarding.md` 执行，检查连通性并完成首次使用（见[一键引导接入](../../getting-started/agent-onboarding.md)）。
3. **验证生效**：确认 `openviking` MCP 服务已连接，运行 `ov-memory-doctor` skill（或对应客户端的 `ov-memory-doctor.mjs`），在会话中告知一条偏好并正常结束，待抽取完成后在新会话中验证召回。
4. **升级**：重跑安装脚本即可（Claude Code 2.1.224+ 与 Codex 也支持通过插件市场更新）。
5. **卸载**：仅移除 OpenViking 管理的 Hook、MCP、skill 与运行时文件，不改动其他配置或服务端数据：

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash -s -- --uninstall --yes --harness <name>
```

```powershell [Windows PowerShell (Beta)]
& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --uninstall --yes --harness <name>
```

:::

`--uninstall` 支持 `cursor`、`trae`、`trae-cn`、`codebuddy`、`qoder`、`copilot`、`zcode`、`kimicode` 与 `antigravity`。Claude Code、Codex、TraeCode CLI 2.0、OpenCode 与 DSH 请使用下方各自插件管理器的卸载命令。

### 通用故障排查

| 现象 | 原因与解决方法 |
|---|---|
| MCP 连到 `127.0.0.1` 或返回 401/403 | 检查 `~/.openviking/ovcli.conf` 中的 `url` 与有效 User/Admin `api_key`，修改后重启客户端（见[身份认证](../../operate/security/authentication.md)）。 |
| Hook 与 MCP 连到不同服务端 | 终端里残留的 `OPENVIKING_*` 环境变量覆盖了 `ovcli.conf`，取消这些变量或设置 `OPENVIKING_CREDENTIAL_SOURCE=cli`。 |
| 会话尾部未抽取记忆 | 无可用 `SessionEnd` 事件的编程 Agent 需在服务端开启 `memory.session_auto_commit.enabled`（火山引擎托管服务默认已开启）。 |
| 需要详细 Hook 日志 | 以 `OPENVIKING_DEBUG=1` 启动客户端，查看上方汇总表对应的日志文件。 |

## 各编程 Agent 差异与故障排查

以下仅列出各编程 Agent 相对共享基线的差异与排查要点；完整事件契约与日志格式见仓库内 `examples/agent-hook-plugin/hosts/<host>/DESIGN.md`。

### Claude Code {#claude-code}

- **安装与更新**：要求 Claude Code >= 2.0。2.1.224+ 注册文档站托管的 marketplace 并开启自动更新；更早版本使用本地目录 marketplace（更新需重跑安装脚本）。手动安装：
  ```bash
  claude plugin marketplace add https://raw.githubusercontent.com/volcengine/OpenViking/main/.claude-plugin/marketplace.json
  claude plugin install openviking-memory@openviking
  ```
- **验证**：执行 `/plugins`（确认 `openviking-memory` 与 `openviking` MCP）、`/mcp` 与 `/openviking-memory:ov`。
- **客户端特性**：具备全部生命周期事件、子 Agent 捕获（`cc-<id>__subagent-<agent_id>`）与状态行指示器（[STATUSLINE.md](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/claude-code/STATUSLINE.md)）。`viking://` 防护不受插件开关影响；`skillExperience`（`PostToolUse:Read`）默认关闭。
- **来源卡片**：Claude Code >= 2.1.286 且启用插件 hooks 模块时，每条回答下方展示默认折叠的来源摘要（`OV · … [Expand]`），可用 `/openviking-usage expand` 与 `/openviking-usage collapse` 切换。
- **密钥封存**：要求 OpenViking 服务端 >= 0.5.7 且加载插件 hooks 模块。开启 `sealSecrets`（`OPENVIKING_SEAL_SECRETS`，默认 `false`）后，提示词、工具结果与附带文件/提醒中的已知密钥会被替换为 <code v-pre>{{ov_privacy:…}}</code>，工具执行前再还原真值；开启 `enrollToolSecrets`（`OPENVIKING_ENROLL_TOOL_SECRETS`，默认 `false`）时一并登记工具输出中的新密钥。无法封存或还原时默认采用异常拦截（Fail-Closed）策略；不覆盖系统提示词、斜杠命令参数、skill 正文及开启前历史。
- **排查**：
  - *插件未生效*：检查 `ovcli.conf` / `ov.conf`，或设置 `OPENVIKING_MEMORY_ENABLED=1` 及 `OPENVIKING_URL`、`OPENVIKING_API_KEY`。
  - *Windows 上每会话提示一次找不到 Git Bash、Hook 改在 PowerShell 中运行*：未安装 Git for Windows 时 Claude Code 会改用 PowerShell 执行 Hook。无需处理，OpenViking Hook 已正常运行；安装 [Git for Windows](https://gitforwindows.org/) 即可消除提示。

### Codex {#codex}

同时覆盖 **Codex** 与 **TraeCode CLI 2.0**（`trae-cli`，安装时勾选 **TraeCode CLI 2.0** 或传 `--harness trae-cli`）。

- **安装与 Hook 信任**：要求 Node.js >= 22、Codex >= 0.130.0，并在 `~/.codex/config.toml` 的 `[features]` 下启用 `plugin_hooks = true`。Codex 默认从随版本发布的 git 仓库安装并保留远程更新能力；在没有 Git 的 Windows 上会改从下载的安装包安装（重跑安装器即可更新）。手动安装：
  ```bash
  codex plugin marketplace add volcengine/OpenViking
  codex plugin add openviking-memory@openviking
  ```
  后续用 `codex plugin marketplace upgrade openviking` 升级。首次启动（及 Hook 定义变更后的升级）会弹出 **Hooks need review**，选择 **Trust all and continue**（或在 `/hooks` 中手动信任）并在 `/plugins` 确认 `openviking-memory` 已启用。不信任 Hook 时 MCP 仍可用，但自动召回和捕获不会运行。
- **客户端特性**：`SessionEnd` 需 Codex >= 0.145 且仅在正常退出（`/quit`、`/exit`、连按两次 `Ctrl-C`、EOF、`codex exec` 结束）触发。不捕获子 Agent，也不安装 `viking://` 防护（火山引擎 Ark 等 Responses 后端会以 HTTP 400 拒绝工具调用与结果之间插入的 `PreToolUse` 提示）。`recallCompress` 为 `auto` 时使用本地压缩器。
- **来源摘要**：通过 `usageOutput`（`OPENVIKING_USAGE_OUTPUT`，默认 `auto`，可选 `terminal` / `desktop`）和 `usageView`（`OPENVIKING_USAGE_VIEW`，默认 `summary`，可选 `expanded` / `off`）控制。
- **验证与排查**：TraeCode CLI 2.0 可用 `trae-cli plugin list` 与 `/hooks` 核对；升级后若召回捕获失效，请在 `/hooks` 重新信任。

### Cursor {#cursor}

- **安装内容**：生命周期 Hook（`scripts/hook.mjs`）、URI 防护（`scripts/uri-guard.mjs`）、`openviking` MCP 服务、常驻 Rule 与 5 个 skills。在 **Cursor Settings → Hooks** 与 **Tools & MCPs** 中验证。
- **客户端特性**：`sessionEnd` 仅在关闭窗口且 Cursor 停止执行 Hook 后触发，实际不提交，依赖服务端 `memory.session_auto_commit.enabled`。通过 `postToolUse`、`postToolUseFailure` 和 `afterMCPExecution` 捕获工具结果。`viking://` 防护仅覆盖 `beforeReadFile`（不检查 shell）。`preToolUse` 自动为 `MCP:session_history` 补全 `session`。不捕获子 Agent。
- **排查**：
  - *日志有召回但回答未使用*：升级到最新稳定版 Cursor，旧版可能不支持 `beforeSubmitPrompt.additional_context`。
  - *同一事件重复触发 Hook*：Cursor 可能导入了旧版 Claude Code 插件，按安装器提示移除旧插件 ID 后重启。
  - *Windows 上所有 Hook 均被拒绝*：Cursor 通过 Git Bash 执行了 Hook 导致失败。在编辑器中将默认终端配置设为 PowerShell；启动 `cursor-agent` 时也请从 PowerShell 而非 Git Bash 启动。

### TRAE {#trae}

同时覆盖 **TRAE**（`~/.trae/skills`，前缀 `tr-`）、**TRAE CN**（`~/.trae-cn/skills`，前缀 `trcn-`）以及 **TraeCode CLI 2.0**（使用 Codex 插件，详见 [Codex](#codex)）。

- **客户端特性**：TRAE / TRAE CN 无需 Hook 审批，没有 `SessionEnd` 与 `PreCompact` 事件（依赖服务端空闲提交），两者会话前缀独立（`tr-` 与 `trcn-`）。`PostCompact` 在压缩后注入携带会话 ID 的 `session_history` 提示。捕获直接读取 `Stop` 事件而非对话记录文件（transcript）。`PreToolUse` 拦截 `Read|Glob|Grep` 对 `viking://` 的访问，并对 `Bash|RunCommand` 附带提示。升级和卸载会保留用户改过或未受管的 skill 目录。同时安装 TRAE 与 TraeCode CLI 2.0 时，`trae-cli` 会重复列出 `~/.trae/skills` 中的技能。不捕获子 Agent。
- **卸载**：使用 `--harness trae` 或 `--harness trae-cn`；TraeCode CLI 2.0 执行 `trae-cli plugin uninstall openviking-memory@openviking`（`--harness trae-cli --uninstall` 用于清理旧版 1.0 残留）。
- **排查**：内容重复捕获多因残留旧版 `trae-auto-recall.mjs` / `trae-auto-capture.mjs`，重跑安装器即可清理。

### OpenCode {#opencode}

- **安装**：要求 OpenCode >= 2.0.15 与 Node.js 18+（Windows 上为 22+；OpenCode 1.x 请固定 `@openviking/opencode-plugin@2026.11.26`）。安装器向 `~/.config/opencode/plugins/` 复制本地插件并在 `~/.config/opencode/opencode.json` 写入 `openviking` MCP。手动 npm 安装请将 `"@openviking/opencode-plugin"` 合并到 `~/.config/opencode/opencode.json` 的 `plugin` 数组（勿覆盖原配置）。源码安装前需运行 `node examples/memory-plugin-shared/sync.mjs`。
- **验证**：确认出现 `openviking_*` 工具；异常时执行 `node ~/.config/opencode/plugins/openviking/scripts/ov-memory-doctor.mjs`。
- **客户端特性**：会话初始上下文随首次提问注入。每轮召回结果保存在用户消息元数据中并在工具循环内复用，保持提示词缓存稳定。`viking://` 防护拦截 `read`、`glob`、`grep`。MCP 工具以 `openviking_*` 暴露且设置 `codemode: false`。子 Agent 捕获至 `oc-<parent>__subagent-<child>`（可用 `skipSubagentSessions` 关闭）。在 `execution.ended` 直接读取进程内消息（无对话记录文件），在压缩前与 `session.deleted` 提交。内置 skill 通过 `skill.transform` 注册，禁用 MCP 时不挂载。

### DeepSeek Harness {#dsh}

覆盖 **DeepSeek Harness CLI**（`dsh` >= 0.1.7-rc.2 且 `PATH` 中包含 [pnpm](https://pnpm.io/installation)，缺失时请先运行 `npm install -g pnpm`；<= 0.1.5 留在不再维护的 `@openviking/dsh-memory-plugin@0`）与 **DeepSeek Harness Desktop**（macOS / Windows）。

- **CLI 安装**：安装器默认写入 `web` profile（可用 `--dsh-profile <name>` 指定）。手动命令：`dsh plugin --profile web add @openviking/dsh-memory-plugin`，用 `dsh --profile web --dump-config` 验证 `openviking-memory-runtime`，卸载用 `rm`。诊断：`node ~/.dsh/profiles/web/node_modules/@openviking/dsh-memory-plugin/scripts/ov-memory-doctor.mjs`。
- **Desktop 安装**：使用独立的 `desktop` profile（`~/.dsh/profiles/desktop`）。先打开一次 Desktop 生成 profile，再完全退出（macOS 按 `⌘Q`，Windows 从系统托盘图标退出；仅关闭窗口只会隐藏），随后运行安装器并选择 **DeepSeek Harness Desktop**（`--harness dsh-desktop`）；或在桌面端 **Plugins → Add plugin** 安装 `@openviking/dsh-memory-plugin`。在 macOS 上，若缺少 Node.js 18+ 或找不到 Desktop 的 `dsh` 命令，安装器会改为打印手动步骤。验证请检查 `~/.dsh/profiles/desktop/package.json` 中的 `dsh.profile.bundles`（`desktop` 不支持 `--dump-config`）。行为配置请写在 `~/.openviking/ovcli.conf`（`plugin.dsh`），因为恢复向导会移除或备份 `cordis.patch.yml`；Desktop 仅在启动时读取登录 shell（macOS）或用户环境变量（Windows）。
- **客户端特性**：进程内 Cordis 插件，在 `agent/pre-step` 召回、`session/event` 捕获、`compaction/start` 与 `session/dispose`（3 秒预算）提交。默认捕获工具结果（`captureToolResults: true`），支持子 Agent 捕获（`skipSubagentSessions` 可关闭），工具名为 `mcp__openviking__*`（`mcpEnabled: false` 同时关闭工具与 skill）。在 `cordis.patch.yml` 中，行为键会被 `ovcli.conf`/环境变量覆盖，但 patch 中的凭据优先级最高。支持使用 DSH 自身模型进行客户端召回压缩（`recallCompressModel`、`recallCompressThinking`）：

```json
{
  "plugin": {
    "dsh": {
      "recallCompress": "client",
      "recallCompressTimeoutMs": 10000
    }
  }
}
```

### CodeBuddy Code {#codebuddy}

- **安装与验证**：需 `codebuddy` 在 `PATH` 中。安装器在 `~/.openviking/agent-integrations/codebuddy/marketplace/openviking-memory/` 组装本地插件市场 `openviking`。开启新会话或执行 `/reload-plugins`，运行 `codebuddy plugin list` 确认 `openviking-memory@openviking` 已启用。
- **客户端特性**：`SessionEnd` **仅在交互式 TUI 触发**（无界面模式（headless `-p`）或 `stream-json` 仅在 `Stop` 捕获，无会话结束提交）。`UserPromptSubmit` 自 2.185.0 起支持无界面模式（headless `-p`，之前仅限 TUI）。客户端自动续写轮次不触发召回。压缩或 `--resume` 丢失的会话初始上下文会在下次 `UserPromptSubmit` 重发。`PreToolUse` 仅拦 `Read|Write|Edit|Glob|Grep`（不检查 shell）。不捕获子 Agent。实现细节见 [`hosts/codebuddy/DESIGN.md`](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/codebuddy/DESIGN.md)。
- **排查**：无界面模式（headless）运行无召回请升级至 CodeBuddy Code >= 2.185.0 或改用交互式 TUI。

### Qoder CLI {#qoder}

- **安装与验证**：自动为 `PATH` 上的全部构建安装本地插件市场，包括 `qodercli`（`~/.qoder` / `QODER_CONFIG_DIR`）与国内版 `qoderclicn`（`~/.qoder-cn` / `QODERCN_CONFIG_DIR`），并替换旧版 GitHub Claude Code `openviking` 插件市场以防重复捕获。Windows 上请使用 Qoder CLI 1.1.88 或更新版本，插件 Hook 才不依赖 Git Bash。用 `qodercli plugins list` 验证（避免用 `qoder`，部分参数会拉起 IDE）。
- **客户端特性**：`UserPromptSubmit` 与 `SessionEnd` 在 TUI 和 `-p` 均触发。MCP 工具通过 `mcp_call` 懒加载（`-p` 默认权限模式下需配置权限规则或宽松模式）。`PreToolUse` 覆盖 `Read|Write|Edit|Glob|Grep|Bash` 并为 `mcp_call` 中的 `session_history` 自动补全 `session`。对话记录文件（transcript）将注入附件与对话记录分离，不会被重复捕获回流。不捕获子 Agent。实现细节见 [`hosts/qoder/DESIGN.md`](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/qoder/DESIGN.md)。

### GitHub Copilot {#copilot}

- **安装与验证**：已在 Linux 上基于 Copilot CLI 1.0.119 验证。写入 `$COPILOT_HOME`（默认 `~/.copilot`）：`hooks/openviking-copilot.json`（免信任提示）、`mcp-config.json`（工具名为 `openviking-<tool>`）和 `skills/`，运行时位于 `~/.openviking/agent-integrations/copilot/`。运行 `node ~/.openviking/agent-integrations/copilot/scripts/ov-memory-doctor.mjs` 验证。
- **客户端特性**：`agentStop` 只捕获不提交；`preCompact` 与 `sessionEnd` 在分离进程中捕获并提交（`sessionEnd` 在 `/exit`、`-p` 结束及 `--acp` 每轮提问后触发，读取 `$COPILOT_HOME/session-state/<id>/events.jsonl`）。`--resume`/`--continue` 会重发会话初始上下文。模型需自行传 `session` 给 `session_history`。`preToolUse` 覆盖 `view|create|edit|grep|glob|bash|powershell`——**Hook 脚本异常时 Copilot 采用异常拦截（Fail-Closed）策略，会拒绝全部 7 个工具**。不对子 Agent 召回或捕获。实现细节见 [`hosts/copilot/DESIGN.md`](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/copilot/DESIGN.md)。
- **排查**：
  - *全部 7 个文件/Shell 工具被拒*：运行 doctor 并重跑安装器修复运行时。
  - *无法更新 `mcp-config.json`*：移除 JSONC 注释（安装器仅编辑标准 JSON）。
  - *Hook 或 Skill 重复*：删除 `$COPILOT_HOME/hooks/` 下多余的 OpenViking 文件或 `~/.agents/skills` 中的重复副本；自定义 `COPILOT_HOME` 时需带着相同环境变量运行安装器。

### ZCode {#zcode}

- **安装与验证**：将 `hooks.enabled: true`、`hooks.events` 与 `mcp.servers.openviking` 合并进 `~/.zcode/cli/config.json`，skills 安装到 `~/.zcode/skills/`（保留已编辑或未受管目录），运行时位于 `~/.openviking/agent-integrations/zcode/`。运行 `node ~/.openviking/agent-integrations/zcode/scripts/ov-memory-doctor.mjs` 验证。
- **客户端特性**：无会话结束或压缩事件，依赖服务端自动提交。`PreToolUse` 仅检查 `Read|Glob|Grep`（ZCode 对 Hook 输出做严格 schema 校验）。会话初始上下文上限 20,000 字节（客户端会丢弃 > 32 KB 的输出）。捕获读取 `~/.zcode/cli/rollout/model-io-<id>.jsonl`（首次接入长会话会一次上传已有会话日志（rollout），文件缺失时回退使用 Hook 载荷）。不捕获子 Agent。
- **排查**：MCP 工具不显示请核对 `~/.zcode/cli/config.json` 中的 `mcp.servers.openviking`；单轮重复捕获请卸载后重装以清理旧条目。

### Kimi Code {#kimicode}

- **安装与验证**：作为原生托管插件安装至 `$KIMI_CODE_HOME/plugins/managed/openviking-memory/`（默认 `~/.kimi-code`），仅更新 `plugins/installed.json`（不改动 `config.toml` 与 `mcp.json`，升级保留禁用状态）。确认 `installed.json` 后在新会话运行 `ov-memory-doctor`。
- **客户端特性**：仅 `UserPromptSubmit` 输出对模型可见，因此会话初始上下文在首次提问时以纯文本注入。模型需自行传 `session` 给 `session_history`。取消轮次会触发 `Interrupt`，在 2 秒预算内同步捕获并提交。会话启动最多重放 2 条离线队列记录。`PreToolUse` 仅检查 `Read|Glob|Grep`。捕获读取 `wire.jsonl`。不捕获子 Agent。实现细节见 [`hosts/kimicode/DESIGN.md`](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/kimicode/DESIGN.md)。
- **排查**：无召回时请确认 Kimi Code 中已启用 `openviking-memory` 并重启新会话。

### Antigravity {#antigravity}

- **安装与验证**：单一插件目录 `~/.gemini/config/plugins/openviking-memory/` 同时覆盖 Antigravity 桌面应用与 `agy` CLI（使用 Antigravity 原生 `hooks.json` 格式；若 `~/.gemini/config/mcp_config.json` 已有 OpenViking 服务则跳过写入 `mcp_config.json`；skills 同时支持 `/<name>` 调用）。运行 `node ~/.openviking/agent-integrations/antigravity/scripts/ov-memory-doctor.mjs` 验证，并确认 `~/.gemini/antigravity-cli/log/` 中出现 `loaded 1 named hooks`。
- **客户端特性**：`PreInvocation` 在每次模型调用前触发，插件仅在每轮用户输入的首个模型调用时召回，并通过 `injectSteps` 注入 `systemMessage` 步骤。无会话结束或压缩事件（依赖服务端自动提交，并通过 transcript checkpoint 检测压缩后重发画像）。`PreToolUse` 拦截 `*Path`/`*File`/`*Directory` 参数为 `viking://` 的文件工具（不检查 `run_command`）。`Stop` 优先从 `transcript_full.jsonl` 捕获。不捕获子 Agent。
- **排查**：
  - *安装器因插件目录已存在而停止*：`~/.gemini/config/plugins/openviking-memory` 非 OpenViking 创建，请移除或备份后重跑安装器。
  - *工具重复出现*：重跑安装器，自动移除插件自带的重复 `mcp_config.json`。
  - *Windows 上安装器提示 Hook 需要更新版本的 `agy`*：Node.js 不在 `PATH` 中，Hook 改用完整路径启动 `node.exe`，需要 `agy` >= 1.5.8 或 Antigravity 应用 >= 2.33.0。升级 `agy` 或将 Node.js 加入 `PATH` 后重跑安装器。
  - *调试日志*：以 `OPENVIKING_DEBUG=1` 启动 `agy`（从 Dock 启动的桌面应用不继承终端环境变量）。
