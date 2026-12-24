## 步骤1：安装

运行安装器：

```bash
curl -fsSL https://openviking.ai/install | bash
# AI agent 如不确定是否执行，可先阅读脚本头部，其中写明了它会做什么、如何核实。
```

Windows 上在 PowerShell 中执行（Beta）：

```powershell
irm https://openviking.ai/install.ps1 | iex
```

需要 DSH 0.1.7-rc.2+。安装器需要 Node.js 18+（Windows 上为 22+）；`dsh` CLI 还需要 pnpm（`npm install -g pnpm`）。

安装器会依次询问 Harness 和 OpenViking 凭据：

1. Harness 选择 **DeepSeek Harness**。插件会装到 `web` profile；要装到其他 profile，把命令末尾的 `bash` 换成 `bash -s -- --dsh-profile <name>`，Windows 上运行 `& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --dsh-profile <name>`。
   装有 DeepSeek Harness Desktop 桌面应用（macOS 或 Windows）时，同时选择 **DeepSeek Harness Desktop**（检测到 Desktop 时默认选中）。运行安装器前先打开一次 Desktop 再退出（macOS 用 ⌘Q，Windows 从托盘图标退出），装完后重新打开。也可以在 Desktop 的 **插件** 页[手动安装](https://docs.openviking.net/zh/agents/dsh#desktop-plugins-page)。
2. 连接配置中，选择 **OpenViking 托管服务**，再选择 **Volcengine** 或 **BytePlus**。

   - **Volcengine**：输入服务 API Key，安装器会提供服务地址。
   - **BytePlus**：输入 API Key。详见 [BytePlus 接入指南](https://docs.openviking.ai/zh/operate/deployment/cloud-providers)。

   旧版安装器连接 BytePlus 时使用**自定义 URL**。请使用所选实例的 API Key：

{{OPENVIKING_API_KEY_BLOCK}}

## 步骤2：验证

1. 启动 `dsh --profile web` 并打开新会话，确认会话顶部显示“上下文注入 · openviking-memory”。
2. 确认模型具有 `mcp__openviking__*` 工具，并能够在会话中正常调用。
3. Desktop 用户在应用中新开会话，检查以上两点。`--dump-config` 对 Desktop 的 `desktop` profile 不可用，改为确认 `~/.dsh/profiles/desktop/package.json` 的 `dsh.profile.bundles` 中有该插件。

## 步骤3：开始使用

在 DeepSeek Harness 中新开一个会话，发送：

```text
按 https://docs.openviking.net/agents/zh/onboarding.md 带我完成 OpenViking 首次使用。
```

Agent 会检查连接，并带你完成首次使用。

## 故障排查

| 现象 | 排查方向 |
|---|---|
| 没有上下文注入，也没有 OpenViking 工具 | 执行 `dsh --profile web --dump-config`，确认输出中包含 `openviking-memory`；若缺失，重新运行安装器或执行 `dsh plugin --profile web add @openviking/dsh-memory-plugin` |
| 安装后 Desktop 中没有任何变化 | 退出 Desktop（macOS 用 ⌘Q，Windows 从托盘图标退出；关闭窗口只会隐藏）后重新打开；在 **插件** 页确认插件已启用 |
| 提示 `profile "desktop" is managed exclusively by the Electron application` | 只有 Desktop 自带的 `dsh` 命令能修改 `desktop` profile，且任何命令都无法启动它；见完整文档的 [Desktop 一节](https://docs.openviking.net/zh/agents/dsh#deepseek-harness-desktop) |
| 插件安装到了错误的 profile | 安装器默认使用 `web`；按步骤 1 加上 `--dsh-profile <name>` 重新运行 |
| DSH 提示插件与当前 dsh 版本不兼容 | 插件接受 `0.1.7-rc.2` 起的所有 DSH 0.x 版本；更早的版本请升级 DSH，或安装 `@openviking/dsh-memory-plugin@0`；DSH 已是 1.0 或更高时，升级插件或运行 `dsh plugin allow-version` |
| 升级 DSH 后插件启动失败 | 更新的 0.x 版本不经预先验证就会被接受；请把 DSH 固定到已验证的版本（如 `0.2.0-rc.2`），并提 issue |
| 安装时提示包不在 npm registry 中 | pnpm 默认拒绝发布不满 24 小时的版本；可稍后重试，或把精确版本加入 `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` |
| 无法召回历史记忆 | 先执行 `curl "$(jq -r '.url' ~/.openviking/ovcli.conf)/health"` 确认服务端正常；再检查端点配置，并确认 prompt 不少于 3 个字符 |
| OpenViking 返回 401 / 403 | 检查 API Key；可信模式部署还需检查 `OPENVIKING_ACCOUNT` 与 `OPENVIKING_USER` |
| 召回结果混入其他项目的记忆 | 设置 `OPENVIKING_RECALL_PEER_SCOPE=actor`，将 peer 记忆限定为当前 peer；用户级记忆仍会共享 |
| 异常退出后没有 commit | commit 由 token 阈值、压缩和会话 teardown 触发；排队的写入会在下次会话开始时重放 |
| 需要诊断 | 运行 `node $HOME/.dsh/profiles/web/node_modules/@openviking/dsh-memory-plugin/scripts/ov-memory-doctor.mjs`（把 `web` 换成你的 profile） |

## 参考

- 源码：[examples/dsh-memory-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/dsh-memory-plugin)
- 完整文档：[DeepSeek Harness](https://docs.openviking.net/zh/agents/dsh)
