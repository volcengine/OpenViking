---
description: "为 DeepSeek Harness（dsh）及 DeepSeek Harness Desktop 应用提供跨项目、跨会话的持久上下文。bundle 作为 Cordis 插件运行在 DSH 进程内：每次提问时召回相关上下文（记忆、资源与技能），把每一轮对话捕获进 OpenViking session，并…"
---

# DeepSeek Harness

为 [DeepSeek Harness](https://www.npmjs.com/package/@deepseek-ai/dsh)（`dsh`）及 DeepSeek Harness Desktop 应用提供跨项目、跨会话的持久上下文，需要 DSH 0.1.7-rc.2 或更新版本。bundle 作为 Cordis 插件运行在 DSH 进程内：每次提问时召回相关上下文（记忆、资源与技能），把每一轮对话捕获进 OpenViking session，并向模型提供 OpenViking MCP 工具和自带的 skills。

## 安装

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

安装脚本会询问要安装的 harness 和 OpenViking 凭据；重复运行是安全的。

连接托管实例时，选择 **OpenViking 托管服务**，再选择服务商：

- **Volcengine**：输入服务 API Key，安装器会提供服务地址。
- **BytePlus**：输入 API Key。详见 [BytePlus 接入指南](../operate/deployment/cloud-providers.md)。

服务运行在本机时选择 **自建 / 本地**（`http://127.0.0.1:1933`）。远程自建服务选择**自定义 URL**并填写其地址；已有连接时，此选项显示为**自定义 URL / 保持当前**。

安装器会把插件装到 `web` profile。要装到其他 profile，在安装命令后加上 `--dsh-profile <name>`，例如 `curl -fsSL https://openviking.ai/install | bash -s -- --dsh-profile <name>`；Windows 上为 `& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --dsh-profile <name>`。使用桌面应用？见 [DeepSeek Harness Desktop](#deepseek-harness-desktop)。

前置条件：使用 `dsh` CLI 时 `PATH` 中需有 [pnpm](https://pnpm.io/installation)，`dsh plugin add` 通过它安装插件。没有的话，先运行 `npm install -g pnpm`。

> **从 DSH 0.1.5 或更早版本升级：** 当前 bundle 需要 DSH 0.1.7-rc.2 或更新版本，请升级 DSH。继续使用旧版 DSH 的用户可以保留 `@openviking/dsh-memory-plugin@0`，该版本不再获得修复。

<details>
<summary><b>手动安装</b></summary>

1. **配置连接** —— 写 `~/.openviking/ovcli.conf`（`url`、`api_key`，可选 `account`/`user`），或设置 `OPENVIKING_URL` 和 `OPENVIKING_API_KEY`。本地无鉴权服务（`http://127.0.0.1:1933`）可跳过。
2. **把 bundle 加到 profile：** `dsh plugin --profile web add @openviking/dsh-memory-plugin`。除 `desktop`（属于桌面应用）外任何 profile 名都可以。
3. **检查：** `dsh --profile web --dump-config` 的输出中应有 `openviking-memory-runtime` 条目。

卸载：`dsh plugin --profile web rm @openviking/dsh-memory-plugin`。

</details>

## 验证

启动 `dsh --profile web` 并打开对话。会话顶部应出现 OpenViking 上下文注入，模型应有 `mcp__openviking__*` 工具。问一件之前会话里提过的事，确认召回生效。

出现问题时，让 agent 运行 `ov-memory-doctor` skill，或运行 `node ~/.dsh/profiles/web/node_modules/@openviking/dsh-memory-plugin/scripts/ov-memory-doctor.mjs`（把 `web` 换成你的 profile）。

## DeepSeek Harness Desktop {#deepseek-harness-desktop}

bundle 也能在 macOS 和 Windows 上的桌面应用中运行。Desktop 把插件放在自己的 `desktop` profile（`~/.dsh/profiles/desktop`），与 CLI 的 `web` profile 分开；两者读取同一个 `~/.openviking/ovcli.conf`。

### 用安装器安装 {#desktop-installer}

1. 先打开一次 Desktop 让它创建 profile，然后退出：macOS 上用 ⌘Q，Windows 上从托盘图标退出。关闭窗口只会把它隐藏起来。
2. 运行安装器并选择 **DeepSeek Harness Desktop**（`dsh-desktop`）。在安装命令后加上 `--harness dsh-desktop`，就只安装 Desktop。
3. 重新打开 Desktop，开始新对话。

安装器需要 Node.js，Desktop 不自带，[安装器可以代为安装](overview.md#missing-dependencies)。在 macOS 上，仍然没有 Node.js，或找不到 Desktop 的 `dsh` 命令时，安装器会改为打印手动步骤。

### 手动安装 {#desktop-plugins-page}

1. **配置连接**，写入 `~/.openviking/ovcli.conf`（Windows 上为 `%USERPROFILE%\.openviking\ovcli.conf`）：`{ "url": "https://<your-openviking-server>", "api_key": "<your-api-key>" }`。
2. **添加 bundle：** 在 Desktop 中打开 **Plugins** → **Add plugin**，输入 `@openviking/dsh-memory-plugin`，点击 **Install**，确认开关已打开。macOS 上也可以退出 Desktop 后运行 `"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add @openviking/dsh-memory-plugin`。
3. 打开新对话。

### 在 Desktop 中验证 {#verify-in-desktop}

`desktop` profile 不能用 `--dump-config`。在 `~/.dsh/profiles/desktop/package.json` 的 `dsh.profile.bundles` 下查找 `@openviking/dsh-memory-plugin`，然后在新对话中检查上下文注入和 `mcp__openviking__*` 工具。

### 配置 Desktop {#configure-desktop}

- 设置放在 `~/.openviking/ovcli.conf`（行为键放在 `plugin.dsh` 下）。Desktop 的恢复对话框会把 `cordis.patch.yml` 移走，只写在那里的设置在恢复后会丢失。
- Desktop 看不到终端里 export 的变量。macOS 上它在应用启动时读取一次登录 shell 的环境；Windows 上读取用户环境变量。修改 `OPENVIKING_*` 变量后需退出并重新打开 Desktop。

## DSH 上的不同之处

- **版本：** DSH 0.1.7-rc.2 及以后。
- **Cordis patch：** 除 `ovcli.conf`（`plugin.dsh` 覆盖 `plugin`）外，行为键也可以写在 profile 的 `cordis.patch.yml` 中 `openviking-memory-runtime` 条目的 `config` 下；`ovcli.conf` 和环境变量优先于 patch。凭据相反：patch 中写明的凭据优先于其他所有来源。
- **事件：** 在 `agent/pre-step` 召回，在 `session/event` 捕获，在 `compaction/start` 和 `session/dispose` 时提交，`session/dispose` 的预算为 3 秒。压缩把 session-start 块摘要掉后，下一步会重新发送。
- **注入方式：** 注入的上下文是一条插件消息：会话开始时是指引，step 之前是召回。Agent 忙碌时，会话开始的上下文随下一个 step 发送。
- **默认捕获工具结果**（`captureToolResults: true`），所以 `ov-experience-memory` 能完整运行；关闭后只能检索和应用 Experience。
- **`mcpEnabled: false`**（写在 `ovcli.conf` 的 `plugin` 或 `plugin.dsh` 中，或写在 Cordis patch 中）既不挂载 MCP 工具，也不挂载内置 skill。
- **子 agent** 被标记为子会话；`skipSubagentSessions` 可跳过。
- **工具** 通过共享 MCP 代理以 `mcp__openviking__*` 发布，该代理每个 profile 运行一份。
- **客户端召回压缩：** `recallCompress: "client"`（放在 `plugin.dsh` 下）用 DSH 自己配置的模型、通过一次不带工具的调用压缩召回结果，而不是交给服务端；`recallCompressModel` 选择同一 provider 下的其他模型，`recallCompressThinking` 设置推理强度。`auto` 在可用时使用它，否则使用服务端 rewrite。压缩默认关闭。

```json
{"plugin":{"dsh":{"recallCompress":"client","recallCompressTimeoutMs":10000}}}
```

召回、捕获、提交、离线重试等与其他集成共用：见 [集成能力参考](plugin-development.md)。

## 升级与卸载

重新运行安装命令即可升级。卸载：

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash -s -- --uninstall --yes --harness dsh
```

```powershell [Windows PowerShell (Beta)]
& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --uninstall --yes --harness dsh
```

:::

插件装在 `web` 以外的 profile 时，加上 `--dsh-profile <name>`。卸载 Desktop 中的插件时，先退出 Desktop，再把 `dsh` 换成 `dsh-desktop`。卸载只从 profile 中移除 `@openviking/dsh-memory-plugin`；profile 的其他内容和 `~/.openviking/ovcli.conf` 保持不变。

## 延伸阅读

- [集成能力参考](plugin-development.md)
- [Bundle README](https://github.com/volcengine/OpenViking/tree/main/examples/dsh-memory-plugin)
