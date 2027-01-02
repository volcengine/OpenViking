# DeepSeek Harness runtime

DSH runtime 用 OpenViking SuperAgent 的常驻会话、历史同步、Agent 工具和投递回执驱动本机的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)。它支持轮次中插话、原地打断、`/new`、`/model` 和 `/effort`。模型路由和密钥都在实例自己的 DSH home 里。

## 安装与选择

- 自行安装 `dsh`，装 npm 上的当前版本即可，建议用 Node 24.22.3：`npm i -g @deepseek-ai/dsh`。和 Claude Code、Codex 一样，`ovsa setup` 不下载 DSH。最低要求 `0.3.0-rc.4`（更老的版本没有宿主需要的 `sdk-preset` profile），会被拒绝；没有上限。实测通过的是 `0.3.0-rc.4`、`0.3.0-rc.5`、`0.4.0-alpha.1`、`0.4.0-rc.2`、`0.4.1-alpha.1`，其他版本照常启动，setup 标成“未经测试”，daemon 日志记一条 `dsh_version_untested`。
- 如果新版 DSH 加载不了 OVSA 的宿主插件，启动会立刻失败，报错以 `DSH did not load the OVSA host plugin:` 开头，后面是 DSH 给出的原因和实测过的版本，不会再等满启动超时。遇到这种情况先换回其中一个，例如 `npm i -g @deepseek-ai/dsh@0.4.0-rc.2`。
- setup 在 PATH 里找 `dsh`，也可以用 `DSH_BIN` 指定（manifest 的 `env` 或 shell 导出，shell 优先）。找不到或握手不通过时不能选 DSH。选好后用 `/runtime dsh` 也能切换。
- 控制台保留一个独立的 DSH 配置 API（`/api/instances/<id>/dsh`），它会把固定版本下载到 `~/.ov-superagent/runtimes/dsh`，并在实例上写 `agents[].dshVersion`。之后再用 `ovsa setup` 保存这个实例会去掉 `dshVersion`，改用本机 dsh。固定版本现在是 `0.4.0-rc.2`；仍写着 `0.2.2-rc.5` 的实例能读取配置，但 DSH 启动时会提示版本过低，在控制台重新选一次版本或用 `ovsa setup` 改成本机 dsh 即可。
- 每个实例默认使用独立的 DSH home（`<dataDir>/dsh/home`），不读 `~/.dsh` 里的路由和凭据。

## 配置模型

`ovsa setup` 选 DSH 时，如果没有可用 model，会依次问网关地址、protocol（`openai-completions`、`openai-responses`、`anthropic-messages`，默认按地址推断）、model id 和 credential，先在临时 DSH home 里验证一次，保存实例时写入。

模型设置写在 `<dataDir>/dsh/home/profiles/sdk-preset/cordis.patch.yml`，密钥在 `<dataDir>/dsh/home/.credentials.yaml`，都不写进 manifest。manifest 里的 model 写成 `dsh:<route>/<model>`。旧版写在 `profiles/sdk/cordis.patch.yml`，升级后第一次启动 DSH 会自动带过来一次，原文件留作备份。

沿用本机共享 DSH 配置的实例（manifest 里 `dshHomeMode` 是 `shared`），这两个文件在 `~/.dsh` 下的同样位置，本机的 DSH 也在用它们。

实例已有可用 model 时，setup 不再问这些问题。要再加 model、改网关地址或换密钥，直接编辑这两个文件，保留里面已有的其他条目：

```yaml
# cordis.patch.yml
- id: llm-pi-ai
  config:
    providers:
      example:
        api: openai-completions
        baseURL: https://api.example.com/v1
        apiKeyEnv: EXAMPLE_API_KEY
        models:
          - id: model-a
```

```yaml
# .credentials.yaml
version: 1
refs:
  EXAMPLE_API_KEY: "sk-..."
```

默认模型是内置的 `deepseek-official/deepseek-flash`，需要 `DEEPSEEK_API_KEY`（进程环境、`~/.ov-superagent/secrets.env` 或 `.credentials.yaml`）。`OV_SUPERAGENT_DSH_EFFORT` 设置新实例的初始 effort，默认 `high`；`OV_SUPERAGENT_DSH_START_TIMEOUT_MS` 放宽启动超时（默认 30 秒）。两者都只从进程环境读取。

## 什么时候生效

`/model` 和 `/effort` 在当前会话里直接切换，不重启。改了模型路由后，router 在下一轮重连；如果还有 worker 在跑，会等它们结束再换新宿主，不会打断。改密钥不需要重启。

## 共享宿主与 Worker

每个实例最多一个 DSH 宿主进程，router 和 worker 各用一条本机 socket 连接（`<dataDir>/dsh.sock`，仅运行账号可读写），一条连接对应一个会话。排队、任务状态、重试和消息投递仍由 SuperAgent 负责。取消任务只结束它自己的会话，连接出错也只影响自己；没有连接时宿主自动退出。

- **Router** 用 `ovsa-router` preset：只读文件、搜索和 shell。`workers` 调度下和其他 runtime 一样受每轮工具次数限制，shell 里不能 sleep。命令超过 30 秒转成后台 job。
- **Worker** 用 `ovsa-worker` preset：可读写，能派子 agent。命令默认 5 分钟后转成后台 job，单条最长可设 60 分钟。任务运行中追加的要求会直接进入当前轮；接续另一个 DSH 任务时，会从那个会话的副本开始。子 agent 的用量计入该任务。
- 任务从 DSH 换到其他 runtime 时，新 worker 读 `<dataDir>/workers/<任务>/dsh-<会话>.jsonl`。它每轮结束后更新，DSH 本身不可用时也能读。

宿主插件在 `packages/dsh-plugin`，协议见其中的 `src/protocol.ts`。会话身份、权限和工具范围由 daemon 通过宿主的标准输入登记，换来一次性 token；连接只出示 token，token 不写入文件、参数或环境变量。修改模型设置和密钥只能走标准输入，会话连接没有这些方法。`ovsa setup` 写入初始模型配置时会另起一个短时进程加载同一个插件，不会改动正在运行的宿主。

权限模式是 `danger-full-access`，不是 OS 沙箱：角色只限定可用工具，文件系统、外部 CLI 和模型凭据与运行账号相同。

## 技能目录

setup 里可勾选 6 个技能根：`<workspace>/.dsh/skills`、`<projectRoot>/.agents/skills`、`<dataDir>/dsh/home/skills`、`<dataDir>/dsh/agents/skills` 默认启用，`~/.agents/skills` 和 `~/.dsh/skills` 默认不启用。技能是 `<name>/SKILL.md` 或 `<name>.md`，新技能在新会话生效。

## 已知限制

- 聊天里没有 `/compact` 和 `/goal`。
- 工具结果里的图片只有在当前模型声明了 `image` 输入时才会交给模型。
- 会话日志没有自动归档或磁盘配额，长期运行请自己留意磁盘。
- 自检：`DSH_BIN=/path/to/dsh npm run check:dsh`，不需要真实 API key。
