# DeepSeek Harness runtime

DSH runtime 用 OpenViking SuperAgent 的常驻会话、历史同步、Agent 工具和投递回执，驱动本机安装的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) SDK profile。它支持轮次中插话、原地打断、`/new`、`/model` 和 `/effort`。DSH 是 Agent runtime，不增加单独的顶层管理命令。

## 安装与选择

- 安装 `dsh`，支持版本为 `>=0.2.2-rc.1 <0.3.0`，Node 至少 24.9。DSH 不随 OpenViking SuperAgent 打包。
- 默认从 PATH 查找 `dsh`，也可以用 `DSH_BIN` 指定裸命令名或绝对路径。它可以来自 manifest 的 `env`，也可以来自启动 setup 的 shell，后者优先。
- `ov-superagent setup` 用 `dsh --version` 和一次 `initialize → superagent/hello → superagent/llm/models → shutdown` 握手探测 DSH，不创建会话，也不调用模型。
- setup 中选择 DSH；实例运行后也可以在主人私聊里发 `/runtime dsh`。用 `/model` 查看和切换 DSH 当前真正可用的模型，用 `/effort` 调整推理档位。
- `OV_SUPERAGENT_DSH_EFFORT` 只设置新实例的初始 effort，支持 `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`，默认 `high`。之后由 `/effort` 和持久化设置决定。
- 一次启动默认最多 30 秒。机器负载高或同时启动多个实例时，可用 `OV_SUPERAGENT_DSH_START_TIMEOUT_MS` 放宽。

## 模型路由与凭据

模型配置只有一个事实来源：实例 DSH_HOME 下 `profiles/sdk/cordis.patch.yml` 的 `llm-pi-ai` 段。凭据值存在同一 DSH_HOME 的 `.credentials.yaml`。这两份文件都不写进 SuperAgent 的 `config.json`。

默认独立模式使用 `<dataDir>/dsh/home`；共享模式使用 `~/.dsh`。独立模式不会读取宿主 `~/.dsh` 里的 route 或凭据。setup 选择 DSH 后会先让用户选模式；如果这个 DSH_HOME 没有可用 route，setup 会引导填写网关地址、protocol、model id 和 credential，在一次性 DSH_HOME 中验证后再保存实例。

route 文档的基本形状如下：

```yaml
- id: llm-pi-ai
  config:
    providers:
      deepseek:
        api: openai-completions
        baseURL: https://api.deepseek.com/v1
        apiKeyEnv: DEEPSEEK_API_KEY
        models:
          - id: deepseek-chat
            name: deepseek
```

- provider 键是 `/model` 中 `provider/model` 的前半段，不能包含 `/`；model id 可以包含 `/`。
- `api` 支持 `openai-completions`、`openai-responses`、`anthropic-messages`。
- `apiKeyEnv` 是引用名，不是密钥本身。DSH 依次从 `.credentials.yaml`、子进程同名环境变量和 DSH 读取的 `.env` 层解析它。三处都没有时，route 不会出现在 `/model`，请求会报 `MISSING_CREDENTIAL`。
- 默认内置 route 是 `deepseek-official/deepseek-flash`，需要 `DEEPSEEK_API_KEY`。这个值可以来自 daemon 进程环境，包括 `~/.ov-superagent/secrets.env`。
- `input` 只支持 `text` 和 `image`。未声明时按 route 的 `defaultInput`；只有当前模型声明了 `image`，MCP 工具结果中的图片才会交给模型。
- 不要在 `<DSH_HOME>/cordis.patch.yml` 或启动时的 `--patch` overlay 中覆盖 `llm-pi-ai`；否则 DSH settings 服务会拒绝 route 写入。

`/model` 只显示 DSH 目录实际返回的可用模型：缺凭据、未登录或目录查询失败的 route 不会出现。切换在下一轮开始前的空闲边界生效，不重启 DSH，也不打断在途轮次。配置文档内容变化会在轮次边界或 `/model` 刷新时被发现；daemon 在空闲时重启一次 DSH，因为 DSH 只在启动时读 profile 文档。凭据文件由 DSH 热加载，不需要重启。

## 目录与启动方式

每个实例运行一个 DSH 子进程，工作目录为实例 workspace：

```text
<dataDir>/dsh/home/     DSH_HOME：会话、附件、缓存、模型设置与凭据
<dataDir>/dsh/agents/   DSH_AGENTS_HOME：实例自有 skills 与 AGENTS.md
<dataDir>/dsh/run/      daemon 生成的运行 patch 和 setup 探测用的 control patch
```

启动命令是 `dsh --profile sdk --patch <dataDir>/dsh/run/patch.yml`。patch 禁用原版 `sdk-jsonrpc-server`，换入 OpenViking SuperAgent bridge，挂载 `personal_agent` stdio MCP，并关闭无人值守场景不需要的提问、定时器、插件管理和 Web 交付工具。`subagent` 保留，`subagent_fork` 禁用。权限模式为 `danger-full-access`，本机进程没有额外安全边界；服务端如果请求审批，SuperAgent 拒绝并记录。

配置分层顺序是 bundle → profile → home → `--patch` overlay。home patch 可以改 `requestTimeoutMs` 一类 SuperAgent 不管理的键，但 `llm-pi-ai` 应只存在于 profile 层。

## 技能目录

setup 选择 DSH 后会列出技能根供勾选。默认独立模式启用 workspace、project root 和实例数据目录下的技能根，不启用宿主的 `~/.agents/skills` 与 `~/.dsh/skills`；共享模式默认启用列出的四个根。已有实例可以在“修改实例 → DSH 配置与技能”中调整模式和选择。

| 模式 | DSH_HOME / DSH_AGENTS_HOME | 可选技能根 |
|---|---|---|
| 独立 `isolated` | `<dataDir>/dsh/home`、`<dataDir>/dsh/agents` | `<workspace>/.dsh/skills`、`<projectRoot>/.agents/skills`、`~/.agents/skills`、`~/.dsh/skills`、实例 home 与 agents 下的 skills |
| 共享 `shared` | `~/.dsh`、`~/.agents` | `<workspace>/.dsh/skills`、`<projectRoot>/.agents/skills`、`~/.agents/skills`、`~/.dsh/skills` |

技能可以是目录包 `<name>/SKILL.md` 或平铺 `<name>.md`；`name` 必须是 kebab-case，frontmatter 至少包含 `name` 和 `description`。目录只扫描一层。运行中新建技能可以被发现，不用重启。

## 会话与恢复

OpenViking SuperAgent session id 就是 DSH session id。`session/working-directory/get` 建立会话，实际输入经 `session/steer`，轮次用 `session/wait` 结算。轮次中的新消息立即 steer，在下一个步骤边界生效；`cancelTurn` 清掉 DSH 未消费的 inbox，但保留会话。

输入只有在 ack 且被模型看见后才算完成。未 ack 的输入在进程崩溃后放回队列并用新会话重放；已经 ack 的输入不重放，避免重复工具调用或回复。崩溃后按 1 秒起步、30 秒上限退避重连；连续 20 次仍失败就停止自动重连。队列上限为 100 批、500 条，超限输入会收到失败通知。

## 自检与限制

```sh
# 可选：非默认 dsh 路径
DSH_BIN=/path/to/dsh npm run check:dsh
```

`check:dsh` 使用本地不应答的 HTTP 端点，不需要真实 API key；它覆盖 bridge 握手、settings、credentials、模型目录、模型选择、两轮 steer、取消与 shutdown。

已知限制：

- DSH 的 `sdk` profile 自带 `/compact` 和 `/goal`，但 SuperAgent 目前不转发这两个命令。
- 上游 SDK 没有 `session/close`；`/new` 后旧会话会在进程存活期间保留。
- 子 agent 的细粒度活动不投影为根会话活动。
- 明文 HTTP 网关的链路安全由部署方负责，daemon 不强制 TLS。
