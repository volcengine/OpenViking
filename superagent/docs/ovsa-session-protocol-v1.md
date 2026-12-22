# OVSA session/turn 协议 schema v1（`ovsa-session/1`）

> RFC #9663 工作稿。文中 `task-*`、`dsh-rfc9663-*.md` 为团队内部工作项/审计稿，不随本文件入库；行号以文中基线 commit 为准（PR head 已含 a/b/c 修复与上游合并，部分行号可能位移）。


- 定位：Step 1 的协议契约（**一页 schema**，先于 S1）；daemon 只依赖本页，DSH 原生字段/方法/事件不出现在 daemon。基线 `feat/ovsa-dsh-v2-final @ 890df184e`（PR #9663 参考树（`feat/vika-dsh-v2-final`））；审计细节见 `dsh-rfc9663-boundary.md` §2，不重复。
- 引用约定：`daemon/src/...`、`cli/src/...`、`daemon/test/...` 相对 `superagent/packages`；`fixture:N` = `daemon/test/fixtures/dsh-0.3.0-rc.1-turn.json:行`。DSH 源码缩写（本机 `dsh@0.3.0-rc.3` 安装包内文件，**不是仓库文件**）：`srv`=`dsh-sdk-jsonrpc-server/src/server.ts`、`idx`=`dsh-sdk-jsonrpc-server/src/index.ts`、`sess`=`dsh-session/src/types.ts`、`known`=`dsh-session/src/known-event-types.ts`、`sess-impl`=`dsh-session/src/session.ts`、`sdk`=`dsh-sdk-protocol/src/types.ts`、`agent`=`dsh-agent/src/runtime-types.ts`、`persist`=`dsh-session-data-persisted/src/index.ts`、`perr`=`dsh-session-persistence/src/errors.ts`、`llm`=`dsh-llm/src/types.ts`。**未取证** = 仅在源码/测试桩推断，未在真实 DSH 观测。

## 0. 协议身份与分层

| 项 | v1 约定 | 现状 / 证据 |
|---|---|---|
| 协议标识 | `protocol: {name:'ovsa-session', version:1}`（简写 `ovsa-session/1`） | 现 `hello` 只回 `{bridge, version:4, methods}`（`protocol.mjs:272-276`；`dsh-contract.mjs:16`） |
| 传输 | JSON-RPC 2.0 over LF 分帧 stdio；`bridge` 是 stdout 唯一写者，stock 服务退居内部 | 现 stock 直写 `output`（`protocol.mjs:428`），入站未知帧 `forward(line)`（`protocol.mjs:388,393`） |
| 分层 | bridge=方法翻译/wire/帧/错误/版本；sessions 插件=会话语义+事件翻译；daemon=turn 归约/调度/持久化 | `dsh-rfc9663-boundary.md` §2.1；插件现只 `turn/start` 重置 budget（`dsh-plugin/index.mjs:234-236`） |
| 所有权 | bridge 拥有**全部** daemon-visible 方法：`DSH_METHOD_OWNER` 不再有 `stock`（20/20 `bridge`）；`DSH_STOCK_METHODS` 退役为内部 `DSH_UPSTREAM_METHODS` 绑定表 | `dsh-contract.mjs:123-144`（6 个 `stock` 在 `:138-143`）、`:172-175` |
| 状态/错误归类 | 只在 bridge+daemon 边界：bridge 把 stock 错误归一为 `data.code`；daemon 先查 `data.code`，文本仅兼容回退；turn 终态由 daemon 归约 | 现 `isDshSessionLost` 仅正则（`dsh-contract.mjs:303,323-325`）且匹配不了 `unknown SDK session:`（`srv:480`） |
| 上线形态 | `hello` 宣告 `methods`（全部 19 个非 hello 方法）与 `capabilities`；事件/`rawEvents` **默认关**（见 §1.2） | 现 `hello.methods` 仅 13 个 bridge handler（`protocol.mjs:272-276`） |

## 1. 版本、hello 与能力

### 1.1 `superagent/hello`（目标名 `ovsa/hello`）

- 请求：`{capabilities?: {events?: boolean, rawEvents?: boolean}}`（两者默认 `false`；`events:true` 是订阅位；daemon 在 S1 起传 `{capabilities:{events:true}}`，现传 `{}`，`dsh-client.mjs:227`）。
- 响应：`{bridge:'superagent-dsh-bridge', version:5, protocol:{name:'ovsa-session',version:1}, methods:[19 个非 hello 方法], capabilities:{events:[已启用的 OVSA 事件 type 清单], rawEvents:false}}`（请求布尔位→响应清单；未订阅为 `[]`）。
- `capabilities.events`：本连接可收到的 OVSA 事件 type；未请求订阅时为 `[]`（**默认关**，兼容旧客户端/原生直通）。`rawEvents` 仅调试 tap，默认 `false`，daemon 不订阅；原始 DSH 帧另走私有文件 tap（`0600`、脱敏 bind/authority）或 hello 协商（`dsh-rfc9663-boundary.md` §2.3）。
- 版本门：新 daemon/CLI 要求 `hello.version >= 5` 且必含方法与 `protocol` 匹配，否则 `PROTOCOL_UNSUPPORTED`（`bridgeHelloSupports` 现仅查 `>=4`+方法，`dsh-contract.mjs:292-297`；`dsh-client.mjs:232`）。
- **v4 兼容窗口（一版）**：默认 fail-fast（旧 v4 bridge 在新 daemon/CLI 上握手失败，保持 boundary §4.2 反向检查）；"旧 v4 兼容一版"按**显式 opt-in 的 legacy 模式**保留：`hello.version===4` 且调用方显式允许时，只走旧原生方法/`session.event` 路径（无 `protocol`、无 `capabilities.events`、无归一事件），一版后移除。是否保留该后门见 §7 待拍板。
- 过渡：未吸收的 stock 方法在 `FORWARDED_NATIVE_METHODS` 显式白名单（短命，吸收一个删一个）；全部吸收后清空；未知方法一律 `-32601`，不再转发（`dsh-rfc9663-boundary.md` §2.1）。

### 1.2 事件订阅

- 桥只在 `capabilities.events` 非空时发 `ovsa/session/event`/`ovsa/session/status`；未订阅时保持旧行为（不经过 OVSA schema），因此 `events` 是默认关的协商位，不是静态清单。
- 事件只在**绑定表中的 root 会话**上线；子会话（`origin==='subagent'`）事件不上线（bind 表 `dsh-plugin/index.mjs:35,202-215`；现状 daemon 对子会话本无 lease 可路由，`dsh-client.mjs:287-291`→`drivers/dsh.mjs:218` 丢弃；`wait` 已等子树，`srv:487-489`）。

## 2. 事件 schema（核心）

### 2.1 通知包络

```jsonc
// ovsa/session/event（仅 subscribe 后；sessionId=绑定 root 会话）
{"jsonrpc":"2.0","method":"ovsa/session/event","params":{
  "sessionId":"<bound root session id>",
  "seq":123,                       // 上游 session event seq，单调；排序/去重；不保证连续
  "turnId":3,                      // 上游 data.turn；无则 null（如 user/message）
  "type":"assistant/message",      // OVSA 事件 type（见 §2.2）
  "payload":{ /* OVSA 归一字段，不是 DSH data.* */ }
}}
// ovsa/session/status（仅 subscribe 后）
{"jsonrpc":"2.0","method":"ovsa/session/status","params":{"sessionId":"<bound root session id>","status":"idle"|"running"}}
```

- `seq` 沿用上游 `event.seq`（`sess:549`）；`turnId` 取 `data.turn`（`turn/end`/`assistant/message`/`tool/*` 有；`user/message` 无则 `null`）。
- `ovsa/session/status` 来源：DSH `agent/status` `{agent,status}`（`agent:310`；值域 `'idle'|'running'`，`agent:136`）→ stock `session.status`（`srv:249-252`）→ 插件只对 bind 表 root 会话发；driver 现映射 `running → host.modelWorking(true)`（`drivers/dsh.mjs:221-224`）。
- 不上线原生 `session.event`：daemon 归约只需 OVSA；保留原生会继续让 daemon 理解 DSH schema、双份流量/顺序难保证；trace `OV_SUPERAGENT_RUNTIME_TRACE` 记录 driver 可见帧（`runtime/engine.mjs:28-49,237,437`），切 OVSA 后自然记录 OVSA；原始帧用上述 tap/`rawEvents` 另开（`dsh-rfc9663-boundary.md` §2.3）。

### 2.2 15 类 rc.1 抓包事件（全部列出；keep/drop/translate）

口径：`translate`=发给 daemon 且 OVSA type 可同名、payload 归一（不是 DSH `data.*`）；`keep`=原样透传（本协议 **0 类**：daemon 不读 DSH 原生载荷）；`drop`=不上线（含插件内部消费）。抓包 27 条 `session.event` / 15 类（`fixture`；`dsh-rfc9663-boundary.md` §1.2）。

| # | DSH 事件（抓包锚点） | 处置 | OVSA type | 归一 payload 与规则 |
|---|---|---|---|---|
| 1 | `permission/preset`（fixture:1978） | drop | — | 权限预设内部状态；插件自己设 `danger-full-access`（`dsh-plugin/index.mjs:196`），daemon 无消费者 |
| 2 | `sandbox/mode`（fixture:2000） | drop | — | 沙箱模式内部状态 |
| 3 | `approval/policy`（fixture:2022） | drop | — | 审批策略；审批请求由 bridge 直接拒绝（§3） |
| 4 | `model/selection`（fixture:2075） | drop | — | 路由已由 `model/select` 显式设置；daemon 用响应回执（`drivers/dsh.mjs:309-311`） |
| 5 | `agent/inbox/spliced`（fixture:59） | drop | — | inbox 队列变更；consumed 证据以 `user/message.id` 为准（`dsh-turn.mjs:92-95,113-116`） |
| 6 | `turn/start`（fixture:113） | drop（**内部消费**） | — | 插件用于 router budget reset（`dsh-plugin/index.mjs:233-236`）；不上线 |
| 7 | `step/start`（fixture:189） | drop | — | 步进内部事件；无消费者 |
| 8 | `step/end`（fixture:1267） | drop | — | 同上 |
| 9 | `system/message`（fixture:212） | drop | — | 系统提示文本（大）；无消费者 |
| 10 | `user/message`（fixture:397，抓包 5 条） | **translate** | `user/message` | `{id}`：`id=data.id`；所有 user/message 都发（含注入 context）；`id` 用于 `turn.seen`/accepted-input consumed 证据（`dsh-turn.mjs:92-95,167-172`） |
| 11 | `request/header`（fixture:571） | drop | — | 完整请求头（含工具 schema）；大且无消费者 |
| 12 | `request/context`（fixture:1082） | drop | — | 路由/上下文窗口元数据；daemon 不消费 |
| 13 | `session/title`（fixture:1106） | drop | — | 标题；当前无消费者（可未来 `ovsa/session/title`，本版 drop） |
| 14 | `assistant/message`（fixture:1134，抓包 2 条） | **translate** | `assistant/message` | `{text, reasoning, usage?}`：text/reasoning=对应 block 以 `\n` 拼接（`dsh-turn.mjs:29-35`）；usage 仅拷贝出现字段 `{inputTokens?,cacheReadTokens?,cacheWriteTokens?,outputTokens?,reasoningTokens?}`，**缺失 cache 保持缺失不补 0**；`inputTokens`=未缓存输入（`llm:177-196`；daemon `addInputUsage` 再加 cache，`dsh-turn.mjs:22-27`、`runtime/usage.mjs:9-15`） |
| 15 | `turn/end`（fixture:1290，抓包 2 条） | **translate** | `turn/end` | `{reason:{kind, error?:{message?,code?,status?}}}`：`completed`/`max-tokens` 原样；`aborted`→`cancelled`；`error`→`error`+`{message,code,status}`（`llm:48-66`）；`blocked`/`interrupted`/其它未知→`error`+`{message:'dsh turn ended: <kind>'}`；`forked` 原样（daemon 只累加、不算终态，`dsh-turn.mjs:99-102,119-138`；DSH 枚举 `sess:201-231`） |

**计数**：`keep 0 / translate 3（#10、#14、#15）/ drop 12`（其中 `turn/start` 插件内部消费）；合计 15。抓包 27 条中仅 `assistant/message`、`user/message`、`turn/end` 上线，其余 12 类不上线。

### 2.3 抓包外 / 预留（reserved）与不支持（unsupported）

| DSH 事件 | 状态 | OVSA type / payload（若保留） | 说明 |
|---|---|---|---|
| `tool/call` | **reserved（translate，未取证）** | `tool/call`：`{id, name, input}`；`id=callId`，`name` 原样（`mcp__*` 由 daemon 拆 server/name），`input=JSON.parse(arguments)` 失败回退原串 | DSH 0.3.0 有定义（`sess:361`；`known:77`）但 rc.1 抓包无 tool 回合；现有 reducer 分支 `dsh-turn.mjs:59-64,96` 只是代码，不当协议证据；**不广告、不作契约保证**，rc.3 含工具抓包后转正 |
| `tool/result` | **reserved（translate，未取证）** | `tool/result`：`{id, failed, output}`；`id=toolCallId`，`failed=isError===true\|\|Boolean(error)`，`output`=text block 拼接 | DSH 定义 `sess:375-388`、`known:80`；reducer `dsh-turn.mjs:66-74,97`；同上未取证 |
| `error` | **unsupported** | OVSA 预留 type `error`：`{message}` | DSH 0.3.0 无此 session event（`KNOWN_SESSION_EVENT_TYPES` 列表 `known:22-88` 无 `error`；`SessionEventMap` `sess:282-428` 无）；reducer 分支 `dsh-turn.mjs:106-109` 来源未取证；失败经 `turn/end.reason.kind==='error'` 或 JSON-RPC 错误表达；daemon 保留 `streamError` 兜底（无 `turn/end` 时，`dsh-turn.mjs:119-126`） |

### 2.4 其它 DSH 0.3.0 已知事件（drop 规则）

白名单只有 `#10/#14/#15`（以及预留的 `tool/call`、`tool/result`）；其余一律 drop，插件不解析、不上线：

- `KNOWN_SESSION_EVENT_TYPES`/`SessionEventMap` 其余全部：`developer/message`、`assistant/attempt`、`compaction/{start,end,prune,summary}`、`image/offload`、`llm/retry`、`llm/retry-started`、`todo/write`、`subagent/{catalog,descriptor,model-selection-policy}`、`team/*`、`approval/{asked,decided}`、`plan/mode`、`agent-preset/selected`、`command/{run,done}`、`deliverables/presented`、`feedback/*`、`goal/change`、`hook/*`、`job/*`、`schedule/change`、`session/end-seed`、`session/title-llm-request`、`tool-workflow/*`、`tool/ptc-dispatch*`、`action-cards/decision`、`web/*`、`working-directory/change`、`workspace*/*`（`known:22-88`；`sess:282-428`）。
- `plugin:*` 扩展记录与未知 type：drop，并计数（诊断/漂移测试用；`sess:524-540`）。
- 子会话事件：即使 type 命中白名单也不上线（§1.2）；`subagent.*` 通知见 §3。
- `turn/start` 虽 drop，但插件内部保留：budget reset（§2.2 #6）。

## 3. 服务端请求与通知（server→client / 出站）

| 条目 | DSH 行为/证据 | daemon 现状 | v1 规则（bridge 拥有） |
|---|---|---|---|
| `approval/request`（server→client **request**，带 id） | stock 在 `approvalRequests:true` 时发 `{sessionId,toolName,callId?,reason?}`（`srv:182-198`；`sdk:246-248`；`srv:334`） | client 自动回 `{result:{outcome:'rejected'}}` 并日志 `dsh_server_request_declined`（`dsh-client.mjs:276-284`；`daemon.mjs:494-496`） | bridge 直接回 `{result:{outcome:'rejected'}}` + bridge 本地 stderr 日志（保留现状语义）；**不向 daemon 发请求**；不定义 OVSA 通知（`ovsa/session/approval` 留待有审计需求时，`dsh-rfc9663-boundary.md` §2.3） |
| `subagent.started` / `subagent.finished` | stock 在子会话创建/结束时发（`srv:253-279`；payload `sdk:173-192`） | client 按 `parentSessionId` 路由到 lease（`dsh-client.mjs:287-291`）→ driver 要求 `params.sessionId===attached.sessionId` 丢弃（`drivers/dsh.mjs:218`）；worker 只认 `session.event`（`dsh-worker.mjs:211-213`） | **默认 drop/filter**（无消费者；`wait` 已等子树 `srv:487-489`）；`ovsa/session/subagent/*` 预留、不进 v1 |
| 其它 server→client request（`user-question/ask` 等） | 仅 `initialize.capabilities.userQuestions===true` 时启用（`srv:335`）；daemon 不传（`dsh-client.mjs:233` 只 `approvalRequests:true`） | 非 `approval/request` 一律回 `-32601 Unsupported unattended request`（`dsh-client.mjs:278-280`） | 保持 `userQuestions` 未启用；bridge 对非 `approval/request` 的 server→client request 回 `-32601`；`user-question.cancelled`/`session.query.completed` 仅在对应能力开启时出现（`sdk:201-213`），未启用即 drop |
| `session.status` | stock 由 `agent/status` 映射 `{sessionId,status}`（`srv:249-252`；`sdk:166-171`；`agent:136`） | driver 用 `status==='running'`→`host.modelWorking`（`drivers/dsh.mjs:221-224`）；worker 忽略 | bridge 过滤原生 `session.status`；sessions 插件改发 `ovsa/session/status`（仅 root 绑定会话，§2.1） |

## 4. 方法表（20 个 daemon-visible；过渡同名，改名另起）

约定：`线上名（过渡）→ 目标名`；`现状`=`bridge`（已自有）或 `stock→吸收`（bridge 代理后归一）；`hello.methods` 广告全部 **19** 个非 hello 方法（现 13 个，`protocol.mjs:272-276`）。改名 `ovsa/*` 另起一笔并保留一个 bridge 版本旧名别名（Q2）。

| 线上名 → 目标名 | 现状 | 入参 → 出参（归一） | 上游绑定 / 语义 | 缺省 / 错误语义 |
|---|---|---|---|---|
| `superagent/hello` → `ovsa/hello` | bridge | `{capabilities?}` → `{bridge,version:5,protocol,methods,capabilities}` | 自有（`protocol.mjs:272-276`） | 版本/必含方法不满足 → `PROTOCOL_UNSUPPORTED`；v4 见 §1.1 |
| `ovsa/session/bind` → 同名 | bridge | `{sessionId,attempt?,spec:{role,owner,policy,cwd,socketPath,authority,skillDirs?}}` → `{sessionId,role,reused?}` | sessions 插件 bind 表（`dsh-plugin/index.mjs:56-85`；spec 校验 `dsh-contract.mjs:30-47`） | 已绑定/已存在 → `SESSION_EXISTS`；sealed/放弃的 attempt → `SESSION_BUSY`；spec/attempt 非法 → `INVALID_PARAMS` |
| `ovsa/session/abandon` → 同名 | bridge | `{sessionId,attempt?}` → `{sessionId,abandoned,sealed?,stale?}` | 插件（`index.mjs:122-144`） | 幂等；已存在 agent → `sealed:true`；旧 attempt 不删新 bind |
| `ovsa/session/authority` → 同名 | bridge | `{sessionId,authority}` → `{sessionId,authority:'current'}` | 插件（`index.mjs:87-98`） | 未绑定 → `SESSION_NOT_FOUND`；sealed → `SESSION_BUSY` |
| `ovsa/session/release` → 同名 | bridge | `{sessionId}` → `{sealed:true}` | 插件（`index.mjs:102-118`） | 幂等；drain descendants；未绑定 → `SESSION_NOT_FOUND` |
| `session/steer` → `ovsa/session/steer` | bridge | `{sessionId,contentBlocks:[{type:'text',text}]}` → `{messageId}` | bridge `createUserMessage`+`agent.steer`（`protocol.mjs:179-190`；`agent:261`） | 非 text/空 → `INVALID_PARAMS`；session 未加载 → `SESSION_NOT_FOUND` |
| `session/cancel` → `ovsa/session/cancel` | bridge | `{sessionId,keepInbox?:boolean}` → `{cancelled:boolean}` | bridge `agent.cancel`（`protocol.mjs:191-199`） | `keepInbox` 缺省 `false`；非布尔 → `INVALID_PARAMS` |
| `session/prompt` → `ovsa/session/prompt` | stock→吸收 | `{sessionId,contentBlocks:[{type:'text',text}],timeZone?}` → `{messageId}` | stock `session/prompt` → `agent.followup`（`srv:363-383,651-655`）；`getOrCreateSession`（`srv:366`） | 契约先收窄 text（image → `INVALID_PARAMS`，除非同步扩）；未初始化 → `NOT_INITIALIZED` |
| `session/wait` → `ovsa/session/wait` | stock→吸收 | `{sessionId}` → `{idle:true}`（stock 回 `{}`） | stock `session/wait`（`srv:477-494`）；不创建会话 | `unknown SDK session: <id>`（`srv:480`）→ `SESSION_NOT_FOUND`；agent 失败上抛（`srv:489-491`），**不翻成 idle**；调用方超时 `Infinity`（`dsh-turn.mjs:149,162`） |
| `session/resume` → `ovsa/session/resume` | stock→吸收 | `{sessionId,permissionMode?}` → `{sessionId,resumed:true}`（stock 回 `{}`） | stock `session/resume`（`srv:449-468`）→ `openSession`→`createSession`→`agents.resume`；repair 留 stock（`persist:76-112`） | missing（`perr:16`）→ `SESSION_NOT_FOUND`；`already open or opening`（`srv:464`）→ `SESSION_EXISTS`；subagent（`srv:733`）→ `INVALID_PARAMS`；不发送输入 |
| `session/working-directory/get` → `ovsa/session/open` | stock→吸收 | `{sessionId}` → `{sessionId,cwd}` | stock `getWorkingDirectory`（`srv:547-560`）→ `workingDirectoryAgent`（`srv:578-583`）→ `getOrCreateSession`（`srv:706-714`）：**名为读 cwd，实为建会话** | 未知 id 新建、已存在返回现有；无 `cwd` 入参（由 bind spec+插件装饰决定，`dsh-plugin/index.mjs:191`；client 回退 `spec.cwd` `dsh-client.mjs:452`） |
| `initialize` → `ovsa/initialize` | stock→吸收（留 bridge） | `{cwd,provider,model,reasoningEffort?,maxTokens?,approvalRequests?,capabilities?}` → `{serverInfo:{name,version},protocol:{name:'ovsa-session',version:1},capabilities}` | 校验后代理 stock `initialize`（`srv:288-339`）；保留 side effects（approvalRequests、fallback adapter、cwd/provider/model 默认、等 startup） | 连接级、先于会话方法；`userQuestions` 默认不启用（`srv:335`）；`initialize:false` 的 control（`dsh-control.mjs:81`）与 CLI 探针（`runtime-probe.mjs:47`）保持可用 |
| `shutdown` → `ovsa/shutdown` | stock→吸收（留 bridge） | `{}` → `{ok:true}` | 代理 stock `shutdown`（`srv:591-638`）；stock `disposeAndExit` 先 flush 再 dispose 再 `exit(0)`（`idx:80-105`） | bridge **先写响应并 drain/flush stdout，再触发 stock shutdown**；不得先退进程；control/probe 纳入回归（`dsh-control.mjs:107-111`；`runtime-probe.mjs:105`） |
| `superagent/session/model/select` → `ovsa/session/model/select` | bridge | `{sessionId,provider,model,reasoningEffort?}` → `{provider,model,reasoningEffort:string\|null}` | bridge `llm.resolveCallConfig`+`agent.model.select`（`protocol.mjs:228-242`） | 仅 root 会话（subagent → `INVALID_PARAMS`，`protocol.mjs:109-113`）；provider/model 空/effort 空 → `INVALID_PARAMS` |
| `superagent/llm/models` → `ovsa/llm/models` | bridge | `{}` → `{providers:[{provider,name,models:[{id,name,inputModalities}],error,credential}]}` | bridge 读 `llm`/`settings`/`credentials` 服务（`protocol.mjs:200-222`） | 每 route 10s 超时（`protocol.mjs:19,211`）；错误进 `entry.error`，不使整表失败；缺服务 → `NOT_READY` |
| `superagent/llm/model/info` → `ovsa/llm/model/info` | bridge | `{provider,model}` → `{reasoning:{efforts:[...]}}`（当前为 `resolveModelInfo` 原样，S1 冻结所需字段） | bridge `resolveModelInfo`（`protocol.mjs:223-227`） | 10s 超时；provider/model 空 → `INVALID_PARAMS` |
| `superagent/settings/describe` → `ovsa/settings/describe` | bridge | `{ns?}` → `{ns,descriptor}` | bridge `settings.describe`（`protocol.mjs:243-247`） | `ns` 仅 `llm-pi-ai`（`protocol.mjs:103-107`），否则 `INVALID_PARAMS`；settings 错 → `SETTINGS_*` |
| `superagent/settings/mutate` → `ovsa/settings/mutate` | bridge | `{ns?,ops:[{op,path,value?}],expectedRevision?}` → `{ok:true}` | bridge `settings.mutate`（`protocol.mjs:248-253`） | `ops` 空 → `INVALID_PARAMS`；`SETTINGS_CONFLICT` 带 `data.expected/actual`（`protocol.mjs:71-74`） |
| `superagent/credentials/set` → `ovsa/credentials/set` | bridge | `{ref,value}` → `{ok:true}` | bridge `credentials.set`（`protocol.mjs:254-263`） | `ref` 须 POSIX 标识符；`value` 非空且**不回显**；否则 `INVALID_PARAMS` |
| `superagent/credentials/unset` → `ovsa/credentials/unset` | bridge | `{ref}` → `{ok:true}` | bridge `credentials.unset`（`protocol.mjs:264-269`） | `ref` 非法 → `INVALID_PARAMS` |

**方法要点**：
- **steer ≠ prompt，不合并**：router 首输入与轮中插话走 `session/steer`（`drivers/dsh.mjs:274-294,454-462`）；worker 走 `session/prompt`（`dsh-worker.mjs:286`）。`steer`=注入最近步（空闲时开轮，`agent:254-261`），`prompt`=排队普通 follow-up turn（`agent:248-252`）。
- **working-directory/get 实为建会话**（§4 表）；改名 `ovsa/session/open` 消隐式语义；过渡期 bridge 同名代理并接受 `ovsa/session/open`。
- **initialize/shutdown 留 bridge**（连接级握手/退出，代理 stock 不重写语义；`shutdown` 响应 flush 顺序见上）。
- **resume 的 DSH repair 留 stock**（`persist:76-112` 追加 interrupted-turn closers；`sess-impl:49-54` 推断 seed 不发事件，未抓包），bridge 只归一响应 `{sessionId,resumed:true}` 与错误；daemon `relaunch:'fresh'`（`drivers/dsh.mjs:100-104`）与 worker `sessionLost`（`dsh-worker.mjs:139-144`）改按 `data.code`。
- **`SessionLease.request` 自动补 `sessionId` 的前缀约束**：现只对 `session/` 与 `superagent/session/` 前缀注入（`dsh-client.mjs:585-586`）；改名 `ovsa/session/*` 必须同步扩展前缀，否则 `lease.request('ovsa/session/prompt',{contentBlocks})`（`dsh-worker.mjs:286`）会缺 `sessionId`。`bind/abandon/authority/release` 走 `client._call`/显式 sessionId（`dsh-client.mjs:528,540,569,626,634`），不经 `lease.request`。
- **非协议方法**：`session/query`、`session/working-directory/set` 为 stock 支持（`srv:656-668,688-698`）但 daemon 不调用、不在 `DSH_METHODS`；不进 v1，未知方法回 `-32601`。

## 5. 错误码（`data.code` 优先；文本正则仅兼容回退）

错误帧：`{code:<JSON-RPC 数值>, message, data:{code:<OVSA data.code>, ...}}`（`bridgeErrorFrame`，`protocol.mjs:61-79`）；`data.code` 由 bridge 翻译层产出。daemon 先查 `data.code`（`dshErrorCode`，`dsh-contract.mjs:306-310`），`isDshSessionLost` 等文本正则只留作旧 bridge/legacy 回退。

| `data.code`（目标） | 触发 / 归一来源 | 产生方 | 现状 / 备注 |
|---|---|---|---|
| `SESSION_NOT_FOUND` | `unknown SDK session: <id>`（`srv:480`）、`session "<id>" not found`（`perr:16`）、`session is not loaded`（`protocol.mjs:92`）、`is not bound`（`index.mjs:91,104`） | bridge 归一 | 新增；闭合正则漏 `unknown SDK session:` 的缺口；旧文本正则 `dsh-contract.mjs:303,323-325` 仅回退 |
| `SESSION_EXISTS` | `SDK session is already open or opening`（`srv:464`）、`already bound`/`already exists`（`index.mjs:70,77`）、`session "<id>" already exists`（`perr:22-27`） | bridge/plugin 归一 | 新增 |
| `SESSION_BUSY` | `is sealed`（`index.mjs:63,92,216`）、`bind attempt ... was abandoned`（`index.mjs:73`）、`sealed while opening`（`dsh-client.mjs:516`） | bridge/plugin 归一 | 新增；需 recycle/换会话 |
| `SESSION_NOT_OPEN` | lease 非 open 时 `setAuthority`/`request`（`dsh-client.mjs:517,565,582`） | daemon client | 现值 `DSH_SESSION_NOT_OPEN`（`dsh-contract.mjs:88`） |
| `NOT_INITIALIZED` | stock `SDK server is not initialized`（`srv:364,394,450,478,579`） | bridge 归一 | 新增 |
| `NOT_READY` | bridge 服务未挂载，JSON-RPC `-32002`（`protocol.mjs:43-45,81-85`）；退避 100/200/400ms、上限 3s（`dsh-contract.mjs:299-300,331-346`） | bridge | 现有；唯一可重试码 |
| `PROTOCOL_UNSUPPORTED` | hello 版本/protocol/必含方法不满足（`dsh-contract.mjs:292-297`；`dsh-client.mjs:232`）；请求不支持的协议能力 | daemon/CLI 握手 | 新增；与 `BRIDGE_INCOMPATIBLE` 关系待拍板（§7） |
| `INVALID_PARAMS` | bridge 校验 `-32602`（`protocol.mjs:42,88-113,165-170,182-194,233,250,256,266`）；stock 参数 TypeError/未知 resume 参数（`srv:669-677`）；subagent resume（`srv:733`）；非 text contentBlocks | bridge | 新增 `data.code`（现有 `-32602` 无 `data.code`） |
| `CONNECTION_LOST` | 进程 exit/error/EOF/overflow（`dsh-client.mjs:34-44,220-222,294-306`） | daemon client | 现值 `DSH_CONNECTION_LOST`（`dsh-contract.mjs:86`）；正则回退 `:301,317-321`、`dshExitCode` `:304,327-329` |
| `CLIENT_NOT_RUNNING` | client 非 running 时 request/lease（`dsh-client.mjs:46-50,241,255,261`） | daemon client | 现值 `DSH_CLIENT_NOT_RUNNING`（`dsh-contract.mjs:87`） |
| `BRIDGE_INCOMPATIBLE` | settings loopback 端点 hello 不兼容（`dsh-settings-api.mjs:155-166`） | daemon settings | 现有（`dsh-contract.mjs:90`） |
| `SETTINGS_INVALID` | settings 错误未匹配（`protocol.mjs:55-58`） | bridge | 现有 |
| `SETTINGS_CONFLICT` | `changed since it was read` 等；带 `expected`/`actual`（`protocol.mjs:52,71-74`） | bridge | 现有 |
| `SETTINGS_OVERRIDDEN` | `overridden by a home patch`（`protocol.mjs:50`） | bridge | 现有 |
| `SETTINGS_NOT_CONFIGURABLE` | `no configurable...` 等（`protocol.mjs:51`） | bridge | 现有 |
| `BRIDGE_TIMEOUT` | `llm/models`、`llm/model/info` 每 route 10s 超时（`protocol.mjs:19-20,126,211,225`） | bridge | 现有 string code；错误帧/`entry.error` |
| `BRIDGE_ERROR` | 无 string code 的 provider 错误（`protocol.mjs:115-118`） | bridge | 现有；主要出现在 `models[].error` |

**数值码**：`-32601` 未知方法（目标：bridge 直接回，不再 `forward`；现会转 stock 抛 `unknown DeepSeek Harness SDK runtime method`，`srv:702`；`dsh-client.mjs:280` 亦用 `-32601` 拒绝未启用 server request）；`-32602` 入参非法（`INVALID_PARAMS`）；`-32603` 内部错误（`protocol.mjs:78`）；`-32002` 即 `NOT_READY`（`dsh-contract.mjs:82`）。

**命名待拍板**：`CONNECTION_LOST`/`CLIENT_NOT_RUNNING`/`SESSION_NOT_OPEN` 现值为 `DSH_*` 前缀（`dsh-contract.mjs:86-88`；`runtime-catalog.mjs:525`、`dsh-control.mjs:148-153` 依赖）；schema 用 OVSA 名，改名应与旧值别名一起、并入改名那笔（不与 S1 混）。

## 6. 未取证 / 待实现清单

1. `tool/call`、`tool/result` 的真实 wire 载荷：rc.1 抓包无 tool 回合；DSH 类型定义（`sess:361,375`）与 reducer 映射（`dsh-turn.mjs:59-74`）为推断；需 rc.3 含工具抓包转正（现标 reserved/translate，不广告）。
2. `error` 事件来源：DSH 0.3.0 无此类型；`dsh-turn.mjs:106-109` 分支来源未取证（无需实现，保留兜底）。
3. `resume` repair 是否产生可观察事件：源码推断否（`sess-impl:49-54`；`persist:82-86` closers），未真实抓包；若发出，插件按统一映射转发、daemon 当前无 turn 会丢弃。
4. `approval/request` 真实触发/往返与 bridge 直接拒绝的 live 行为（`srv:182-198`；现仅 fake/client 覆盖）。
5. `subagent.started/finished` 真实产生、父子路由与 bridge 过滤 live 行为（`srv:253-279`；无抓包）。
6. `session/wait` 真实失败文本与 `unknown SDK session:` 线上文本（仅源码 `srv:480,489-491`）。
7. rc.3 与 rc.1 双版本抓包 diff（fixture 为 rc.1；本文 DSH 行号取本机 rc.3；`DSH_TESTED` 仅 rc.1/rc.3）。
8. `rawEvents`/私有文件 tap 未实现；`capabilities.events` 协商参数未实现。
9. v4 兼容窗口的代码落点（bridge 侧旧客户端兼容 vs daemon 侧旧 bridge legacy 路径）与移除时点未定。

## 7. 与 `dsh-rfc9663-boundary.md` 的差异 / 需拍板

- **差异 1（事件分类）**：boundary §2.3 把 `tool/call`、`tool/result`、`error` 与已确认事件并列；本 schema 将 15 类抓包定 3 类 translate + 12 类 drop，`tool/call`/`tool/result` 移出确认集（reserved/translate，未取证），`error` 标 unsupported（DSH 无上游）。**拍板**：是否接受先标 reserved/unsupported，还是先重抓 rc.3 含 tool 回合再定（`dsh-rfc9663-pr-update.md` §3.1/§6 已列）。
- **差异 2（错误码前缀）**：boundary §2.2 写作 `CONNECTION_LOST`/`CLIENT_NOT_RUNNING`；代码现值为 `DSH_CONNECTION_LOST`/`DSH_CLIENT_NOT_RUNNING`/`DSH_SESSION_NOT_OPEN`（`dsh-contract.mjs:86-88`）。本 schema 用 OVSA 名 + 过渡别名；**拍板**：S1 不改值（保留 `DSH_*` 一版）还是在改名那笔统一切。
- **差异 3（v4 兼容方向）**：boundary §4.2 反向检查要求旧 v4 bridge 在新 daemon/CLI 上 fail-fast；lead 要求"旧 v4 兼容一版"。本 schema：默认 fail-fast；兼容仅作**显式 opt-in legacy 模式**（一版后移除）。**拍板**：是否保留后门及其方向（新 bridge 兼容旧 daemon vs 新 daemon 兼容旧 bridge）。
- **差异 4（hello 事件开关）**：boundary §2.2 示例 `capabilities:{events:[...]}` 为静态能力清单；按"events/rawEvents 默认关"，本 schema 把 `events` 定义为**协商后启用清单**（`hello` 带 `{capabilities:{events:true}}` 才发事件；默认 `[]`），`rawEvents` 默认 false。**拍板**：订阅位放 `hello` 参数（本 schema）还是 `initialize.capabilities`；默认关是否接受。
- **差异 5（错误细分）**：boundary §2.4 对 `subagent session ... cannot be resumed` 给 `SESSION_NOT_FOUND` 或 `INVALID_PARAMS`；本 schema 选 `INVALID_PARAMS`。`SESSION_EXISTS`/`SESSION_BUSY` 的切分（已打开/已绑定 vs sealed/放弃 attempt）也在本节固化，**拍板**确认。
- **差异 6（approval/subagent 默认）**：boundary §5.4 备选 `subagent.*` 预留；本 schema 默认 drop + 预留 `ovsa/session/subagent/*`（不进 v1）；`approval/request` 仅保留 bridge 本地日志，不定义 `ovsa/session/approval`。**拍板**确认无审计通知需求。

## 8. 背景与下一步

维护者第二轮明确要求"schema 必须先于 S1"：先让 15 类事件、server→client 请求、方法所有权、错误码与缺省语义可审，再写实现。顺序：**本页 schema → `session/wait` 最小探针（同名吸收，验证代理+归一+hello v5）→ S1 事件垂直切片**（插件 `session/event`/`agent/status`→`ovsa/session/event|status`、bridge 输出 tap 并过滤原生通知、daemon 只读 OVSA；`dsh-rfc9663-boundary.md` §4.1、`dsh-rfc9663-scope.md` §2）。本页所有行号以 `890df184e` 为准；实现落地后由契约测试（`dsh-contract.test.mjs`/`dsh-bridge.test.mjs`/`dsh-plugin.test.mjs` + 新 `dsh-session-wire.test.mjs`）钉住。
