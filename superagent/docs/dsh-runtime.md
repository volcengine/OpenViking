# DeepSeek Harness runtime

DSH runtime 用 OpenViking SuperAgent 的常驻会话、历史同步、Agent 工具和投递回执驱动本机的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)。它支持轮次中插话、原地打断、`/new`、`/model` 和 `/effort`。模型路由和密钥都在实例自己的 DSH home 里，由 `ovsa dsh model` 维护。

## 安装与选择

- 自行安装 `dsh`，建议用 Node 24.22.3：`npm i -g @deepseek-ai/dsh@0.2.2-rc.5`。和 Claude Code、Codex 一样，`ovsa setup` 不下载 DSH。二进制版本必须是 `0.2.2-rc.5`、`0.2.3-alpha.4` 或 `0.3.0-rc.2` 之一，其他版本会在启动或握手时被拒绝；控制台固定下载的仍是 `0.2.2-rc.5`。
- setup 在 PATH 里找 `dsh`，也可以用 `DSH_BIN` 指定（manifest 的 `env` 或 shell 导出，shell 优先）。找不到或握手不通过时不能选 DSH。选好后用 `/runtime dsh` 也能切换。
- 控制台保留一个独立的 DSH 配置 API（`/api/instances/<id>/dsh`），它会把固定版本下载到 `~/.ov-superagent/runtimes/dsh`，并在实例上写 `agents[].dshVersion`。之后再用 `ovsa setup` 保存这个实例会去掉 `dshVersion`，改用本机 dsh。
- 每个实例使用独立的 DSH home（`<dataDir>/dsh/home`），不读 `~/.dsh` 里的路由和凭据。

## 配置模型

```sh
ovsa dsh model --instance <实例>
```

菜单可以添加、修改、删除 model 或 route，设置或删除 credential。添加 model 依次问网关地址、protocol（`openai-completions`、`openai-responses`、`anthropic-messages`，默认按地址推断）、model id 和密钥，写入前先在临时 DSH home 里验证一次。setup 选 DSH 时如果没有可用 model，会进入同一个向导。

- `list`：看 route、model 和 credential 是否就绪；`/model` 菜单里没出现的 route 在这里能看到原因。
- `key set` / `key unset`：存或删密钥，值从标准输入或隐藏输入读，不接受命令行明文。
- `repair`：设置文档被改坏时恢复成最小文档，原文件先备份。
- `import <models.json>`：一次性迁移旧版 `models.json`。

模型设置写在 `<dataDir>/dsh/home/profiles/sdk/cordis.patch.yml`，密钥在同目录的 `.credentials.yaml`，都不写进 manifest。manifest 里的 model 写成 `dsh:<route>/<model>`。

默认模型是内置的 `deepseek-official/deepseek-flash`，需要 `DEEPSEEK_API_KEY`（进程环境、`~/.ov-superagent/secrets.env` 或 `ovsa dsh model key set`）。`OV_SUPERAGENT_DSH_EFFORT` 设置新实例的初始 effort，默认 `high`；`OV_SUPERAGENT_DSH_START_TIMEOUT_MS` 放宽启动超时（默认 30 秒）。两者都只从进程环境读取。

## 什么时候生效

`/model` 和 `/effort` 在当前会话里直接切换，不重启。改了模型路由后，router 在下一轮重连；如果还有 worker 在跑，会等它们结束再换新宿主，不会打断。改密钥不需要重启。

## 共享宿主与 Worker

每个实例最多一个 DSH 宿主进程，router 和 worker 各自通过通道连接，使用 `ovsa-router` 和 `ovsa-worker` 两个会话 preset。排队、任务状态、重试和消息投递仍由 SuperAgent 负责。取消一个任务只关闭它自己的通道，没有连接时宿主自动退出。

权限模式是 `danger-full-access`，不是 OS 沙箱：角色只限定可用工具，文件系统、外部 CLI 和模型凭据与运行账号相同。

## 桌面操控（Computer Use）

默认关闭。在实例的 manifest 里写 `"dshComputerUse": true` 才给 worker 开桌面操控；setup 没有这个开关，改实例时会保留手写的值，切走 DSH 时清掉。

打开后，每个顶层 worker 会话会另起一个 `dsh --profile cua-mcp` 子进程，通过 MCP 暴露 `cua_get_api_reference`、`cua_run_code`、`cua_reset` 三个工具。router 和 worker 派出的子 agent 都拿不到这组工具。程序的工作目录就是该任务的 workdir。

开之前先对三条：

- DSH 版本必须是 `0.3.0-rc.2` 或更新，`cua-mcp` profile 从这一版才有。旧版本即使打开也不会挂上，宿主启动日志里会写 `OVSA computer use is off`。
- 宿主必须是 macOS 14+ 或 Windows 11 x64，Linux、WSL 没有 provider。WSL 里打开也只是空转。
- 模型要能读图。CU 每一步都是截图回来判断的，文本模型上 `cua_run_code` 拿到图也用不上。

权限模型和 DSH 自己的“无人值守”一致：`DSH_CUA_CONSENT=allow`，连接期间应用访问不再逐次问人，OVSA 的宿主本来也没有可回答问题的界面。程序的文件边界跟宿主一样是 `danger-full-access`，程序工作目录是任务 workdir。也就是说，开着这个开关的实例，桌面上的应用对它没有弹窗保护；不接受这一点就不要开。

DSH 在 Linux 上会给出空壳：只有 `cua_get_api_reference` 和 `cua_reset`，参考文本里写明「Computer Use is not available on this Host」。这条路径不会让会话失败，只是没有任何桌面动作。

## 技能目录

setup 里可勾选 6 个技能根：`<workspace>/.dsh/skills`、`<projectRoot>/.agents/skills`、`<dataDir>/dsh/home/skills`、`<dataDir>/dsh/agents/skills` 默认启用，`~/.agents/skills` 和 `~/.dsh/skills` 默认不启用。技能是 `<name>/SKILL.md` 或 `<name>.md`，新技能在新会话生效。

## 已知限制

- 聊天里没有 `/compact` 和 `/goal`。
- 工具结果里的图片只有在当前模型声明了 `image` 输入时才会交给模型。
- 会话日志没有自动归档或磁盘配额，长期运行请自己留意磁盘。
- 自检：`DSH_BIN=/path/to/dsh npm run check:dsh`，不需要真实 API key。
