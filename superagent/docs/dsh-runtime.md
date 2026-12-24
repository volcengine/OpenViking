# DeepSeek Harness runtime

DSH runtime 用 OpenViking SuperAgent 的常驻会话、历史同步、Agent 工具和投递回执驱动本机的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)。它支持轮次中插话、原地打断、`/new`、`/model` 和 `/effort`。模型路由和密钥都在实例自己的 DSH home 里，由 `ovsa dsh model` 维护。

## 安装与选择

- 自行安装 `dsh`，装 npm 上的当前版本即可，建议用 Node 24.22.3：`npm i -g @deepseek-ai/dsh`（用官方 registry：镜像源可能滞后，装新版本时报 `notarget`）。和 Claude Code、Codex 一样，`ovsa setup` 不下载 DSH。最低要求 `0.3.0-rc.1`，更老的版本会被拒绝；没有上限。实测通过的是 `0.3.0-rc.1`、`0.3.0-rc.3`、`0.3.0-rc.4`、`0.4.0-alpha.1`，其他版本照常启动，setup 标成“未经测试”，daemon 日志记一条 `dsh_version_untested`。
- 如果新版 DSH 的 SDK 桥接握手对不上（`superagent/hello` 缺少本次发布需要的方法或版本），启动会立刻失败并给出 DSH 的原因，不会等满启动超时。遇到这种情况先换回其中一个实测过的版本，例如 `npm i -g @deepseek-ai/dsh@0.4.0-alpha.1`。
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

模型设置写在 `<dataDir>/dsh/home/profiles/sdk-preset/cordis.patch.yml`（DSH 按 profile 存文档，现在用的 profile 是 `sdk-preset`），密钥在 `<DSH_HOME>/.credentials.yaml`，按 home 共享、与 profile 无关，都不写进 manifest。manifest 里的 model 写成 `dsh:<route>/<model>`。

从 0.2.x 升级的实例：旧的 `<DSH_HOME>/profiles/sdk/cordis.patch.yml` 不删不改，留作回滚；daemon 首次建立 DSH 连接时（DSH 启动路径为 boot 握手后、接受第一个会话前；worker-only 实例为第一个 DSH worker turn 前），如果 `sdk-preset` 里还没有任何路由，就通过 DSH 自己的 settings 服务把旧路由写过去，再用 `describe` 和 `llm/models` 校验。写入前先在 `<dataDir>/dsh/settings-migration.json` 记一条待校验记录；校验失败则拒绝启动并提示修复，下一次启动（或同进程下一次 DSH worker turn）会继续校验这些路由（不再把写进去但未通过校验的路由当作 current），校验通过后才清掉记录；新 profile 已有路由且没有待校验记录时跳过，重复启动不会重复写。`dshHomeMode=shared`（用户自己的 `~/.dsh`）不自动迁移，只在启动日志和 `ovsa dsh model` 里提示执行一次 `ovsa dsh model migrate`。

默认模型是内置的 `deepseek-official/deepseek-flash`，需要 `DEEPSEEK_API_KEY`（进程环境、`~/.ov-superagent/secrets.env` 或 `ovsa dsh model key set`）。`OV_SUPERAGENT_DSH_EFFORT` 设置新实例的初始 effort，默认 `high`；`OV_SUPERAGENT_DSH_START_TIMEOUT_MS` 放宽启动超时（默认 30 秒）。两者都只从进程环境读取。

## 什么时候生效

`/model` 和 `/effort` 在当前会话里直接切换，不重启。改了模型路由后，改动写进 daemon 正在持有的 DSH 进程，下一轮生效；没有 daemon 应答时由临时 DSH 进程写盘，实例下次启动生效。改密钥不需要重启。

## 会话、回收与 Worker

每个实例最多一个 DSH 进程（`dsh --profile sdk-preset --patch <dataDir>/dsh/run/ovsa-overlay.json`），router 和 worker 都在这个进程里开会话，`ovsa-router` 和 `ovsa-worker` 两个 preset 由 overlay 声明。建会话和 resume 之前先 `ovsa/session/bind`，插件据此决定角色；会话 id 由 daemon 指定，resume 时 preset 从会话日志里恢复。worker 的会话会被后续轮次复用，但 authority token 只在一轮内有效：daemon 在每轮 `session/prompt` 前用 `ovsa/session/authority` 把会话里 MCP 闭包的 token 换成该轮新 token，避免第二轮起工具调用带着已作废的旧 token。

DSH 的 release 只能封存：会话被 `tools.guard` 拒绝、子会话排空，但仍留在进程的表里，同进程也不能 resume。所以封存数达到阈值（`OV_SUPERAGENT_DSH_RECYCLE_SEALED_SESSIONS`，默认 64）时 daemon 换一个新进程。边界是"没有正在跑的轮次"，不要求所有会话都已释放：换下来的会话 id 记在 ledger 里，下一轮在新进程上按 id resume；随进程一起结束的租约按丢失处理，正在飞行的控制请求以连接丢失结束，由调用方重试（worker 本来就按瞬态错误重试）。进程只要还活着又闲置超过 `OV_SUPERAGENT_DSH_RECYCLE_IDLE_MS`（默认 10 分钟），也会被换掉，长寿进程不会一直攒旧会话。任务离开 dsh（切换 runtime）时它的租约当场封存，不留常驻会话。

排队、任务状态、重试和消息投递仍由 SuperAgent 负责。崩溃时连接丢失会上报给 Engine，由它归类并重建会话。

权限模式是 `danger-full-access`，不是 OS 沙箱：角色只限定可用工具，文件系统、外部 CLI 和模型凭据与运行账号相同。

## 技能目录

setup 里可勾选 6 个技能根：`<workspace>/.dsh/skills`、`<projectRoot>/.agents/skills`、`<dataDir>/dsh/home/skills`、`<dataDir>/dsh/agents/skills` 默认启用，`~/.agents/skills` 和 `~/.dsh/skills` 默认不启用。技能是 `<name>/SKILL.md` 或 `<name>.md`，新技能在新会话生效。

## 已知限制

- 聊天里没有 `/compact` 和 `/goal`。
- 工具结果里的图片只有在当前模型声明了 `image` 输入时才会交给模型。
- 会话日志没有自动归档或磁盘配额，长期运行请自己留意磁盘。
- 自检：`npm run check:dsh`，不需要真实 API key。依次用 `DSH_BIN`、托管安装、PATH 上的 `dsh`；托管目录版本不符时会打印原因并回退到 PATH，版本门仍会在实际 binary 上执行。要指定某个安装就用 `DSH_BIN=/path/to/dsh npm run check:dsh`。
