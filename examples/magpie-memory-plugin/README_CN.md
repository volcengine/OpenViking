# Magpie 的 OpenViking 插件

`@openviking/magpie-plugin` 在模型请求前召回上下文，采集完整对话轮次，并桥接
OpenViking 服务端的 MCP 工具。插件同时在 **Agents → OpenViking** 提供独立开关
控制的 OV/VikingBot 模型管理。

[English](README.md) · [模型管理](models/README_CN.md)

## 安装

使用支持异步网关钩子和宿主来源识别的 Magpie；识别 `magpie-key` 来源需要
v0.1.2208 或更新版本。插件运行在 Magpie 的 Bun 宿主中，旧宿主的未知来源会跳过。

```sh
magpie plugin add @openviking/magpie-plugin
```

从源码目录安装时先生成共享模块：

```sh
node examples/memory-plugin-shared/sync.mjs
magpie plugin add ./examples/magpie-memory-plugin
```

`npm pack` 会自动生成共享模块。源码目录与 npm 安装的工具前缀可能不同。
直接添加整个 OpenViking 仓库不会选中这个插件子目录。服务端需支持 MCP 和会话
自动提交策略（OpenViking 0.4.14 或更新版本），无需启用 OV Gateway。

## 连接和开关

插件读取 `~/.openviking/ovcli.conf`，也可以通过 **Magpie 进程环境**中的
`OPENVIKING_CLI_CONFIG_FILE` 指定文件。远程宿主读取远程文件；文件修改在后续
钩子生效，进程环境修改后需重启 Magpie。

```json
{
  "url": "http://127.0.0.1:1933",
  "api_key": "<your-user-api-key>",
  "plugin": {
    "magpie": {
      "autoRecall": true,
      "autoCapture": true,
      "mcpEnabled": true,
      "recallTrackUsage": false,
      "recallPeerScope": "all",
      "recallContextTimeoutMs": 2000
    }
  }
}
```

连接字段包括 `url`、`api_key`、`account`/`account_id`、`user`/`user_id`、
`actor_peer_id`/`peer_id`、秒单位的 `timeout`、`extra_headers`（别名
`extra_header`）。LDAP 使用 `auth_mode: "ldap"`、`ldap_username`（或 `user`）和
`ldap_password`；OIDC 使用 `auth_mode: "oidc"` 和 `oidc_token`（或 `api_key`）。
LDAP/OIDC 的 Authorization 优先于 API key，不发送断言账号/用户身份的头。
额外头不能覆盖认证、身份或传输头。其他环境变量、`ov.conf`、`root_api_key` 和
`gateway_token` 不用于上下文钩子和工具连接。客户端文件只读，HTTP 重定向被拒绝。

Magpie Options 的 `memoryEnabled` 和 `modelsEnabled` 分别控制上下文与模型管理，
默认均为 true。全局 `plugin.enabled: false` 禁用钩子、工具和自动模型同步/重启。
移除模型 Agent 前应断开连接，恢复原模型；显式恢复 CLI 仍可使用。Root 凭证仅用于
模型管理。旧独立模型插件的迁移、权限和恢复参见[模型管理](models/README_CN.md)。

Options 可覆盖 `autoRecall`、`autoCapture`、`mcpEnabled`、
`captureWithoutSession`、`recallMaxTokens`、`recallContextTimeoutMs`、`recallTrackUsage` 和
`nativeAgents`，优先级为宿主 Options → `plugin.magpie` → 共享 `plugin`。
连接身份始终由文件决定。升级保留显式关闭项；工具和采集默认开启。

`recallTrackUsage` 默认 `false`。在 Options 或 `plugin.magpie` 中设为 `true`，
可为自动召回和服务端 MCP 工具最终交付的 URI 内容增加使用计数。Magpie 进程环境的
`OPENVIKING_RECALL_TRACK_USAGE=true` 或 `false` 覆盖宿主选项和文件配置。
只有保留的非空 Profile、摘要、读取正文和规则正文计数，URI 指针、失败结果和
丢弃的内容不计数。召回账本保存来源 URI、保留片段及锚点计数预留；同一用户轮次
的重试和历史重放只计一次，无宿主会话 ID 的完整历史也按锚点去重。
工具回调没有稳定的用户轮次 ID，因此每次工具调用单独计数。

通过最终交付/取消检查后，上报复用 `POST /api/v1/content/batch_set_tags`，
传 `tags: ["use_count+=1"]`、`mode: "append"` 和 `recursive: false`，
每批最多 50 个 URI，HTTP 超时 1 秒且不重试。发请求前预留 URI，响应不确定时
同轮不会再次尝试。上报失败仍交付原有模型请求或工具结果；接口检查写权限，
服务端只更新已有索引记录的 URI。

## 召回与位置重放

只有 Magpie 分类为 `local` 或 `magpie-key` 的请求使用文件身份。共享/远程来源、
未知来源、标题/压缩辅助请求、显式子 agent 请求和旁路会话跳过钩子。
`bypassSession`、`bypassSessionPatterns` 可以按会话 ID 或 cwd 旁路。

每个新用户轮次由共享 flow 并发获取 profile 和相关上下文，追加到当前用户消息的
`<openviking-context source="magpie-recall">` 块。返回请求前，私有账本持久化消息
历史前缀的哈希和完整注入块。后续请求按原位置重放，相同文字在不同历史中有不同
锚点。历史未知、账本缺失或损坏时跳过注入。工具续轮只重放；`autoRecall: false`
停止新搜索并保留已记录的重放。profile 受 `profileTokenBudget` 限制，召回受
`recallMaxTokens` 限制，与共享 flow 对其他宿主使用的预算相同。

支持 Chat Completions、Anthropic Messages、Gemini，保留 system、图片/工具、
模型与流式字段。Responses 要求 `store: false` 和完整 input，不支持
`previous_response_id`、`conversation`、`background`、`item_reference`。
Anthropic 缓存标记不影响锚点。请求历史限制为 2 MiB、2,000 条消息。

Magpie 默认钩子预算为 1,000 毫秒。适配器扣除已用时间，预留 200 毫秒用于组装、
状态写入和序列化，共享 flow 的单次请求下限为 100 毫秒。远程服务可在 Options 保存：

```json
{ "recallContextTimeoutMs": 2000, "gatewayTimeoutMs": 3000 }
```

包内只是 Options 示例，升级不会覆盖已有配置。宿主允许 100–30,000 毫秒。
网关预算应大于召回预算，并确保客户端 `timeout` 足够。宿主整条请求链的期限可能
更早到达；召回失败仍会放行模型请求。

## 采集、peer 和提交

首个请求把对话绑定到连接身份、Magpie agent/会话/cwd、协议和首条用户消息。
未知的已有历史，包括凭证切换后的旧历史，不会拷到新身份。完整轮次交由共享 flow
采集；不完整工具交换与失败的完成回调不算完整轮次。共享采集逻辑清洗系统指令、
注入上下文和私有推理。下一次完整历史请求可补采漏掉的 `onResponse`，进程重启后
同样适用。

同一会话按 **prompt → start/离线重放 → 补采集** 串行执行。先等待召回结果并保存
注入账本，写入在请求钩子返回后继续使用同一会话队列，回复采集也经过该队列。
不再有独立采集 worker，也不再每轮提交。

采集的工作区 peer 由共享库从客户端 `ctx.cwd` 推导；显式 `actor_peer_id` 优先。
目录为空或本机不可读时没有工作区 peer。Git 身份直接读取本地仓库文件，不启动
Git 子进程。默认 `recallPeerScope: "all"` 搜索用户共享和 peer 上下文，`"actor"`
限制为当前有效 peer。actor 范围召回出错时返回空、没有有效 peer 时跳过，不会回退
到不限定范围的搜索。工具回调拿不到客户端 cwd，只使用配置 peer，因此工具写入
与采集可能使用不同 peer。

flow 向服务端设置会话策略：默认待处理 100,000 token，或空闲 1,800 秒。
可用 `commitTokenThreshold` / `commitIdleSeconds` 调整。**空闲提交要求服务端开启
`memory.session_auto_commit.enabled: true`，默认是关闭的。** 未开启时短对话需等待
token 阈值。Magpie 没有会话结束事件。提交只表示安排了抽取，不证明上下文已经生成。

没有宿主会话 ID 时，flow 状态和重放账本按连接作用域加首条消息锚点区分；重复请求
重放相同块，不同开头有独立 profile 和召回状态。采集仍默认关闭，
需显式 `captureWithoutSession: true`。该选项沿用旧派生身份（agent、cwd、协议、
首条归一化用户消息）。相同开头的独立对话可能合并，已投递前缀不同则跳过。
启用采集后应新建会话。若进程崩溃后再无完整历史请求，无法恢复从未收到的回复。

## 原生插件归属与 Library 工具

与 OV Gateway 一样，请求中出现完整、非空的原生插件上下文块时，Magpie 避让自动
召回与采集。标签名单由共享库提供：`openviking-context`、`relevant-memories`、
`relevant-memory`、`memory-context`。自己的 `source="magpie-recall"` 块、代码围栏、
引用、行内例子、不完整标签和 assistant/tool 输出不算归属信号。未引用且格式完全
相同的示例无法区分。已知装了原生插件的 agent 可设 `nativeAgents`，例如
`["pi", "codex", "claude"]`，名称须匹配 Magpie ID。`openviking-models` 始终避让。

归属对整个会话保持生效，后续标签消失也不会恢复。接管会取消活动写入，阻止后续批次
发出；写入结束后只清理该作用域的待发队列。已发送到服务端的消息无法撤销。移除原生插件后请新建会话。Magpie 无法读取
`X-OpenViking-Plugin` 请求头；原生插件尚未注入任何内容时，两边可能采集前几轮。

**只有 MCP 工具不触发整段避让。** 仅挂载 OpenViking MCP 的客户端仍有自动召回与
采集。Magpie 插件工具名单加载后固定，无法按请求或 agent 自动过滤。与原生插件并用
时，请到 **Magpie Library** 关闭该 agent 上本插件服务器的开关，以免两套工具重复。
按 agent 和按工具的开关归宿主管理。

## 服务端 MCP 工具

工具默认开启。加载时通过共享 MCP proxy 完成初始化、读取服务端工具清单，并原样
注册描述和参数 schema；执行时转发 `tools/call`，插件不手写工具定义。
发现过程受配置 timeout 和最多 15 秒总时限约束。失败时钩子和模型管理继续可用；
服务端恢复后重载插件才会重新填充固定名单。

`find`、`read`、`rule_search`、`remember` 基础名不变，参数遵循服务端；`status` 和
`ls` 分别变为 `health` 和 `list`。其余服务端工具（含写入工具）自动出现。
Magpie 按安装方式加前缀。`session_history` 必须显式传 session。每次执行重新检查
全局开关和 `mcpEnabled`，认证/会话恢复交给共享 proxy。媒体内容块通过 Magpie 的
JSON/文本工具结果接口返回。

启用 Library 服务器会把配置文件身份的访问权限授予 Magpie 允许的调用方，服务端
ACL 仍生效，工具参数不能更改连接身份。不希望开放时关闭 `mcpEnabled` 或 Library
开关。加载时关闭的工具名单，之后启用需要重载。

## 状态与 0.3 升级

状态放在 `~/.openviking/magpie/`，可用 `plugin.magpie.dataDir` 修改。
`recall/` 账本格式不变；`flow-state/` 保存 flow 状态；`state/<scope>/` 保存召回
缓存；`pending/<scope>/` 保存离线写入。作用域包含连接身份，凭证变化不会把旧队列
发到新连接。队列在同一对话下次请求时重放。归属和首消息绑定仍在 `capture/`。
私有状态可能包含召回上下文、对话和工具输出，不含连接凭证；活跃对话应保留账本。
账本目录/文件权限为 0700/0600，原子更新，每个账本上限 1 MiB。

旧 `capture/state/<scope>.json` 的已投递哈希通过 `legacyCursor` 接管，已确认消息
不会重发。新游标持久化后删除该作用域旧 pending 快照。升级后再无请求的会话会丢失
最后一轮旧排队数据；活跃会话请继续一次完整历史请求。旧的确认不明写入可能重复。
新投递保证为**至少一次**：确认丢失时可重复一条消息，服务端 `turn_id` 是来源信息，
不会对追加消息去重。这替代旧 worker 的回执核对和逐轮提交。

## 开发与市场

```sh
node examples/memory-plugin-shared/sync.mjs
npm run check --prefix examples/magpie-memory-plugin
npm test --prefix examples/magpie-memory-plugin
npm pack ./examples/magpie-memory-plugin
```

单元/集成测试使用临时配置和本地 HTTP fixture。可选 `test:host` 脚本运行真实 Magpie
Bun 插件宿主；`test:cli` 通过 Magpie 运行 Claude Code，环境变量见对应脚本。
设置 `NATIVE_PLUGIN_DIR` 指向 `examples/agent-hook-plugin` 可额外验收实际原生钩子
生命周期；未设置时使用归属标记场景。记录型 OpenViking fixture 不是真实 OpenViking
部署，验收报告应分别说明宿主与服务端的真实性。

[marketplace.json](marketplace.json) 提供建议的 middleware 分类条目；包同时声明
Agent、hooks 和图标。npm 发布不会自动加入 [Magpie 社区列表](https://github.com/magpie-community/plugins/blob/main/registry.json)。
