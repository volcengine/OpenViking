## 步骤1：安装

Antigravity 桌面应用和 `agy` CLI 共用一套插件，安装一次即可。macOS 和 Linux 需要 Node.js 18+，Windows 需要 Node.js 22+。

1. 在 macOS 或 Linux 终端执行以下命令。

   ```bash
   curl -fsSL https://openviking.ai/install | bash
   ```

   在 Windows 上，使用 PowerShell 执行以下命令（Beta）。

   ```powershell
   irm https://openviking.ai/install.ps1 | iex
   ```

2. 勾选 **Antigravity**。如果 `PATH` 中有 `agy` 或存在 `~/.gemini/config` 目录，安装器会默认勾选。脚本安装时使用 `--harness antigravity`。
3. 连接托管实例时，选择 **OpenViking 托管服务**，再选择 **Volcengine** 或 [BytePlus](https://docs.openviking.ai/zh/guides/27-byteplus-setup)，在安装器中输入所选实例的 API Key。

   ```text
   {{OPENVIKING_API_KEY}}
   ```

   连接本机服务时，选择**自建 / 本地**。连接远程自建服务时，选择**自定义 URL**。

## 步骤2：验证

1. 重启 Antigravity 桌面应用，或新开一个 `agy` 会话。
2. 运行诊断命令，检查是否有失败项。

   ```bash
   node ~/.openviking/agent-integrations/antigravity/scripts/ov-memory-doctor.mjs
   ```

3. 告诉 Antigravity 一条偏好。等 OpenViking 处理完对话后，在新会话中询问这条偏好，确认召回生效。

## 步骤3：开始使用

在 Antigravity 新会话中发送以下消息。

```text
按 https://docs.openviking.net/agents/zh/onboarding.md 带我完成 OpenViking 首次使用。
```

## 故障排查

| 问题 | 处理 |
|---|---|
| 插件没加载 | 检查 `~/.gemini/config/plugins/openviking-memory/` 是否存在。若不存在，重新安装并新开会话。 |
| 连错服务或出现 401 | 检查 `~/.openviking/ovcli.conf` 中的 URL 和 API Key。 |
| 需要 Hook 日志 | 启动 `agy` 前设置 `OPENVIKING_DEBUG=1`，查看 `~/.openviking/logs/antigravity-hooks.log`。 |
| 在 macOS 或 Linux 上单独卸载插件 | `curl -fsSL https://openviking.ai/install \| bash -s -- --uninstall --yes --harness antigravity` |

## 参考

- [Antigravity 配置与卸载](https://docs.openviking.net/zh/agent-integrations/25-antigravity)
- [Antigravity Hook 源码](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin/hosts/antigravity)
