# DeepSeek Harness runtime

DSH runtime 用 OpenViking SuperAgent 的常驻会话、历史同步、Agent 工具和投递回执驱动本机的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)。它支持轮次中插话、原地打断、`/new`、`/model` 和 `/effort`。模型路由和密钥都在实例自己的 DSH home 里，由 `ovsa dsh model` 维护。

## 安装与选择

- 自行安装 `dsh`，装 npm 上的当前版本即可，建议用 Node 24.22.3：`npm i -g @deepseek-ai/dsh`。和 Claude Code、Codex 一样，`ovsa setup` 不下载 DSH。最低要求 `0.2.2-rc.5`，更老的版本会被拒绝；没有上限。实测通过的是 `0.2.2-rc.5`、`0.2.3-alpha.4`、`0.3.0-rc.4`，其他版本照常启动，setup 标成“未经测试”，daemon 日志记一条 `dsh_version_untested`。
- 如果新版 DSH 加载不了 OVSA 的宿主插件，启动会立刻失败，报错以 `DSH did not load the OVSA host plugin:` 开头，后面是 DSH 给出的原因和实测过的版本，不会再等满启动超时。遇到这种情况先换回其中一个，例如 `npm i -g @deepseek-ai/dsh@0.3.0-rc.4`。
- setup 在 PATH 里找 `dsh`，也可以用 `DSH_BIN` 指定（manifest 的 `env` 或 shell 导出，shell 优先）。找不到或握手不通过时不能选 DSH。选好后用 `/runtime dsh` 也能切换。
- 控制台保留一个独立的 DSH 配置 API（`/api/instances/<id>/dsh`），它会把固定版本下载到 `~/.ov-superagent/runtimes/dsh`，并在实例上写 `agents[].dshVersion`。之后再用 `ovsa setup` 保存这个实例会去掉 `dshVersion`，改用本机 dsh。
- 每个实例使用独立的 DSH home（`<dataDir>/dsh/home`）。启动或切换到 DSH 时，如果这个实例还没有任何 route 和密钥，会从 `~/.dsh` 抄一次：model route、默认 model 和 effort，以及这些 route 引用的密钥；登录凭据、插件和其他密钥不抄。之后两边互不影响，已有配置的实例不会被覆盖。daemon 日志记 `dsh_host_config_adopted`，抄失败记 `dsh_host_config_adopt_failed` 并照常启动。
- 以下情况不抄：进程环境里已有 `DEEPSEEK_API_KEY`；route 里用了 `!!js` 表达式。默认 model 只在 manifest 没有写明 model 时采用。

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

没有从 `~/.dsh` 抄到默认 model 时，默认模型是内置的 `deepseek-official/deepseek-flash`，需要 `DEEPSEEK_API_KEY`（进程环境、`~/.ov-superagent/secrets.env` 或 `ovsa dsh model key set`）。`OV_SUPERAGENT_DSH_EFFORT` 设置新实例的初始 effort，默认 `high`；`OV_SUPERAGENT_DSH_START_TIMEOUT_MS` 放宽启动超时（默认 30 秒）。两者都只从进程环境读取。

## 什么时候生效

`/model` 和 `/effort` 在当前会话里直接切换，不重启。改了模型路由后，router 在下一轮重连；如果还有 worker 在跑，会等它们结束再换新宿主，不会打断。改密钥不需要重启。

## 共享宿主与 Worker

每个实例最多一个 DSH 宿主进程，router 和 worker 各自通过通道连接，使用 `ovsa-router` 和 `ovsa-worker` 两个会话 preset。排队、任务状态、重试和消息投递仍由 SuperAgent 负责。取消一个任务只关闭它自己的通道，没有连接时宿主自动退出。

权限模式是 `danger-full-access`，不是 OS 沙箱：角色只限定可用工具，文件系统、外部 CLI 和模型凭据与运行账号相同。

## 技能目录

setup 里可勾选 6 个技能根：`<workspace>/.dsh/skills`、`<projectRoot>/.agents/skills`、`<dataDir>/dsh/home/skills`、`<dataDir>/dsh/agents/skills` 默认启用，`~/.agents/skills` 和 `~/.dsh/skills` 默认不启用。技能是 `<name>/SKILL.md` 或 `<name>.md`，新技能在新会话生效。

## 已知限制

- 聊天里没有 `/compact` 和 `/goal`。
- 工具结果里的图片只有在当前模型声明了 `image` 输入时才会交给模型。
- 会话日志没有自动归档或磁盘配额，长期运行请自己留意磁盘。
- 自检：`DSH_BIN=/path/to/dsh npm run check:dsh`，不需要真实 API key。
