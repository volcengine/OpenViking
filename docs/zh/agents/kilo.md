---
description: "为 Kilo Code 安装 OpenViking，验证自动召回、会话采集和项目记忆。"
---

# Kilo Code

插件把用户画像与 OpenViking 召回的相关上下文加入 Kilo 发给模型的请求。Kilo 进入空闲状态后，插件会采集新增对话。你也可以直接调用 OpenViking MCP 工具。

已在 Linux 上使用 Kilo CLI 7.10.0 和本地测试服务验证。尚未验证 VS Code 扩展、macOS 和 Windows。其他版本的实验性钩子可能有差异，详见[宿主接口说明](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/hosts/kilo/DESIGN.md)。

## 安装

确保 Kilo 的 `PATH` 中可找到 Node.js 18+（Windows 需要 22+）。在包含此接入的仓库根目录执行以下命令，按提示配置连接。

```bash
node examples/memory-plugin-shared/installer/install.mjs --source dev --harness kilo
```

[正式发布的安装器](overview.md#install-the-plugins) 包含此接入后，也可直接选择 **Kilo Code**。安装完成后重启 Kilo。

安装器把加载脚本写入 `~/.config/kilo/plugin/openviking.js`，把技能安装到 `~/.config/kilo/skills/`。设置了 `XDG_CONFIG_HOME` 时使用它代替 `~/.config`。运行时位于 `~/.openviking/agent-integrations/kilo/`。安装器会保留原有的 `kilo.json` 和 `kilo.jsonc`。

## 验证会话

1. 运行 `kilo mcp list` 检查 `openviking` 服务。已配置的同名服务优先。
2. 在 Git 仓库里向 Kilo 提问。收到回复后，先保持会话打开。将 `ov session get-session-context kilo-<session-id>` 中的占位符换成实际会话 ID，检查活跃消息中是否包含原始问题和回答。
3. 运行 `node ~/.openviking/agent-integrations/kilo/scripts/ov-memory-doctor.mjs` 检查安装与连接状态。

插件根据 Kilo 的项目目录推导[工作区 peer](plugin-development.md)。按 actor 限定召回范围时，插件会把同一个 peer 传给内置 MCP 代理。`~/.openviking/ovcli.conf` 中的 `plugin.kilo` 设置会覆盖共享设置。将其中的 `mcpEnabled` 设为 `false` 可以关闭内置 MCP 服务注册，保留自动召回和采集。

Kilo 将召回结果存放在用户消息的元数据中，以便续接会话。分享会话前请检查内容。插件采集时会过滤这些元数据、推理过程和压缩摘要。压缩前、删除会话或正常退出时，插件会提交已采集的内容。强制退出可能导致最后一轮采集中断。

## 卸载

运行安装器时加上 `--uninstall --harness kilo`，然后重启 Kilo。安装器会保留用户修改过的技能和加载脚本。如果你自行修改了加载脚本，请手动移除其中对已卸载运行时的引用。
