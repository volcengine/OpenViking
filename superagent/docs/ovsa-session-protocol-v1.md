# OVSA session/turn 协议 schema v1（`ovsa-session/1`）

> RFC #9663 工作稿。文中 `task-*`、`dsh-rfc9663-*.md` 为团队内部工作项/审计稿，不随本文件入库；行号以文中基线 commit 为准（PR head 已含 a/b/c 修复与上游合并，部分行号可能位移）。

- 定位：Step 1 的协议契约（**一页 schema**，先于 S1）；daemon 只依赖本页，DSH 原生字段/方法/事件不出现在 daemon。基线 `feat/ovsa-dsh-v2 @ 890df184e`（`#9663` 继续 reference；当前 PR head `8a7788a1e`，docs 分支 `docs/ovsa-session-protocol-v1`）；审计细节见 `dsh-rfc9663-boundary.md` §2，不重复。**第三轮修订**：tool/* 转正（rc.3 抓包）、事件丢失口径（§2.4）、删除 v4 兼容窗口（§1.1）、错误码映射表（§5.1）。
- 引用约定：`daemon/src/...`、`cli/src/...`、`daemon/test/...` 相对 `[WT]/superagent/packages`；`fixture:N` = `daemon/test/fixtures/dsh-0.3.0-rc.1-turn.json:行`（rc.1 抓包）；`tool-fixture:N` = `daemon/test/fixtures/dsh-0.3.0-rc.3-tool-turn.json:行`（rc.3 带工具回合抓包，`events` 数组 27 条；报告 `dsh-tool-capture-report.md`）。DSH 源码缩写（本机 `dsh@0.3.0-rc.3` 安装包内文件，**不是仓库文件**）：`srv`=`dsh-sdk-jsonrpc-server/src/server.ts`、`idx`=`dsh-sdk-jsonrpc-server/src/index.ts`、`sess`=`dsh-session/src/types.ts`、`known`=`dsh-session/src/known-event-types.ts`、`sess-impl`=`dsh-session/src/session.ts`、`sess-idx`=`dsh-session/src/index.ts`、`sdk`=`dsh-sdk-protocol/src/types.ts`、`agent`=`dsh-agent/src/runtime-types.ts`、`persist`=`dsh-session-data-persisted/src/index.ts`、`perr`=`dsh-session-persistence/src/errors.ts`、`llm`=`dsh-llm/src/types.ts`。**未取证** = 仅在源码/测试桩推断，未在真实 DSH 观测。

## 0. 协议身份与分层

| 项 | v1 约定 | 现状 / 证据 |
|---|---|---|
| 协议标识 | `protocol: {name:'ovsa-session', version:1}`（简写 `ovsa-session/1`） | 现 `hello` 只回 `{bridge, version:4, methods}`（`protocol.mjs:272-276`；`dsh-contract.mjs:16`） |
| 传输 | JSON-RPC 2.0 over LF 分帧 stdio；`bridge` 是 stdout 唯一写者，stock 服务退居内部 | 现 stock 直写 `output`（`protocol.mjs:428`），入站未知帧 `forward(line)`（`protocol.mjs:388,393`） |
| 分层 | bridge=方法翻译/wire/帧/错误/版本；sessions 插件=会话语义+事件翻译；daemon=turn 归约/调度/持久化 | `dsh-rfc9663-boundary.md` §2.1；插件现只 `turn/start` 重置 budget（`dsh-plugin/index.mjs:234-236`） |
| 所有权 | bridge 拥有**全部** daemon-visible 方法：`DSH_METHOD_OWNER` 不再有 `stock`（20/20 `bridge`）；`DSH_STOCK_METHODS` 退役为内部 `DSH_UPSTREAM_METHODS` 绑定表 | `dsh-contract.mjs:123-144`（6 个 `stock` 在 `:138-143`）、`:172-175` |
| 状态/错误归类 | 只在 bridge+daemon 边界：bridge 把 stock 错误归一为 `data.code`；daemon 先查 `data.code`，文本仅兼容回退；turn 终态由 daemon 归约 | 现 `isDshSessionLost` 仅正则（`dsh-contract.mjs:303,323-325`）且匹配不了 `unknown SDK session:`（`srv:480`） |
| 上线形态 | `hello` 宣告 `methods`（全部 19 个非 hello 方法）与 `capabilities`；事件/`rawEvents` **默认关**（`hello` 请求 `{capabilities:{events:true}}` 才订阅）；**fail-fast**：`hello.version>=5` 且 `protocol` 匹配，无 v4/legacy 路径 | 现 `hello.methods` 仅 13 个 bridge handler（`protocol.mjs:272-276`）；bridge/plugin 随包（`dsh-contract.mjs:75-76,189-204`） |
| 事件连续性 | 每绑定 root 会话 OVSA 连续 `seq`（1,2,3,…，translate 白名单事件无论是否写出都占号）+ `sourceSeq`（仅诊断）；确知发不出且连接可用时 `ovsa/session/gap {fromSeq,toSeq,reason}`（闭集 `translate_failed`/`serialize_failed`/`oversized`）；写失败/溢出→断连不发 gap；daemon lease 级连续性校验失败 → turn 级 `eventsLost` 错误，不静默缺块 | 见 §2.4；`dsh-event-loss-policy.md`；DSH `event.seq` = log 长度（`sess-impl:116`），`session/event` post-commit fire-and-forget（`sess-idx:63-75`） |

## 1. 版本、hello 与能力

### 1.1 `superagent/hello`（目标名 `ovsa/hello`）

- 请求：`{capabilities?: {events?: boolean, rawEvents?: boolean}}`（两者默认 `false`；`events:true` 是订阅位；daemon 在 S1 起传 `{capabilities:{events:true}}`，现传 `{}`，`dsh-client.mjs:227`）。
- 响应：`{bridge:'superagent-dsh-bridge', version:5, protocol:{name:'ovsa-session',version:1}, methods:[19 个非 hello 方法], capabilities:{events:[已启用的 OVSA 事件 type 清单], rawEvents:false}}`（请求布尔位→响应清单；未订阅为 `[]`）。
- `capabilities.events`：本连接可收到的 OVSA 事件 type；未请求订阅时为 `[]`（**默认关**）。`rawEvents` 仅调试 tap，默认 `false`，daemon 不订阅；原始 DSH 帧另走私有文件 tap（`0600`、脱敏 bind/authority）（`dsh-rfc9663-boundary.md` §2.3）。
- **版本门（fail-fast，无 v4 兼容窗口/legacy 后门）**：新 daemon/CLI 要求 `hello.version >= 5` 且 `protocol` 为 `{name:'ovsa-session',version:1}`，否则 `PROTOCOL_UNSUPPORTED`（`bridgeHelloSupports` 现仅查 `>=4`+方法，`dsh-contract.mjs:292-297`；`dsh-client.mjs:232`）。bridge 与 sessions 插件随本包发布（`dsh-contract.mjs:75-76,189-204`）；daemon 启动时写 overlay 指向本包插件（`writeDshOverlay` `daemon.mjs:254`，launch `dshLaunchArgs` `:268`；overlay 路径与行 `dsh-profile.mjs:138-151`），线上不存在"新 daemon 配旧 bridge"。版本错配只来自升级时仍存活的旧 host 进程 → **启动时换掉旧 host**（daemon 以本包 overlay 起新 `DshSessionClient` 进程，`dsh-client.mjs:141-164`）；新 daemon/CLI 见旧 host 的 `hello`（`version<5` 或无 `protocol`）即以 `PROTOCOL_UNSUPPORTED` 拒绝，不降级。
- 过渡：未吸收的 stock 方法在 `FORWARDED_NATIVE_METHODS` 显式白名单（短命，吸收一个删一个）；全部吸收后清空；未知方法一律 `-32601`，不再转发（`dsh-rfc9663-boundary.md` §2.1）。

### 1.2 事件订阅

- 桥只在 `capabilities.events` 非空时发 `ovsa/session/event`/`ovsa/session/status`/`ovsa/session/gap`；未订阅时 bridge 不发任何 OVSA 事件（daemon 必须在 hello 订阅；S1 起始终传 `{capabilities:{events:true}}`）。订阅后 bridge **过滤所有无 id 的 stock 通知**（`session.event`/`session.status`/`subagent.*` 等，不只是已知 4 类）；带 id 的 server→client request 按 §3 过渡处理；未订阅时原生通知照旧。
- 事件只在**绑定表中的 root 会话**上线；子会话（`origin==='subagent'`）事件不上线（bind 表 `dsh-plugin/index.mjs:35,202-215`；现状 daemon 对子会话本无 lease 可路由，`dsh-client.mjs:287-291`→`drivers/dsh.mjs:218` 丢弃；`wait` 已等子树，`srv:487-489`）。
- `rawEvents` 默认关、仅调试/抓包用，不进 daemon 归约、不作契约保证。

## 2. 事件 schema（核心）

### 2.1 通知包络

`seq` 是 **OVSA 连续序号**：按绑定会话，由 sessions 插件为每个**通过 translate 白名单、本应进入 OVSA 流的事件**分配 `seq = ++counter`（1,2,3,…；无论该事件是否成功写出）；故意 drop 的类型（§2.2/§2.3）与 DSH 未发布的 seq 不占号。`sourceSeq` 是上游 DSH `event.seq`，仅诊断/追踪用，可不连续（`sess-impl:116`）。`ovsa/session/status` 不参与事件连续性序列（无 `seq`/`sourceSeq`）。

```jsonc
// ovsa/session/event（仅 subscribe 后；sessionId=绑定 root 会话）
{"jsonrpc":"2.0","method":"ovsa/session/event","params":{
  "sessionId":"<bound root session id>",
  "seq":1,                          // OVSA 连续号：本会话通过 translate 白名单、本应发出的事件 1,2,3,…（drop 类型/status 不占号）
  "sourceSeq":5,                    // DSH event.seq：仅诊断/追踪，可不连续
  "turnId":3,                       // 上游 data.turn；无则 null（如 user/message）
  "type":"assistant/message",       // OVSA 事件 type（见 §2.2）
  "payload":{ /* OVSA 归一字段，不是 DSH data.* */ }
}}
// ovsa/session/gap（丢事件标记；§2.4）
{"jsonrpc":"2.0","method":"ovsa/session/gap","params":{
  "sessionId":"<bound root session id>","fromSeq":7,"toSeq":9,"reason":"<translate_failed|serialize_failed|oversized>"
}}
// ovsa/session/status（仅 subscribe 后；不占事件 seq）
{"jsonrpc":"2.0","method":"ovsa/session/status","params":{"sessionId":"<bound root session id>","status":"idle"|"running"}}
```

- `turnId` 取 `data.turn`（`turn/end`/`assistant/message`/`tool/*` 有；`user/message` 无则 `null`）。
- `ovsa/session/status` 来源：DSH `agent/status` `{agent,status}`（`agent:310`；值域 `'idle'|'running'`，`agent:136`）→ stock `session.status`（`srv:249-252`）→ 插件只对 bind 表 root 会话发；driver 现映射 `running → host.modelWorking(true)`（`drivers/dsh.mjs:221-224`）。
- 不上线原生 `session.event`：daemon 归约只需 OVSA；保留原生会继续让 daemon 理解 DSH schema、双份流量/顺序难保证；trace `OV_SUPERAGENT_RUNTIME_TRACE` 记录 driver 可见帧（`runtime/engine.mjs:28-49,237,437`），切 OVSA 后自然记录 OVSA；原始帧用上述 tap/`rawEvents` 另开（`dsh-rfc9663-boundary.md` §2.3）。

### 2.2 抓包事件表（rc.1 15 类 + rc.3 新增 3 类 = 合并 18 类；keep/drop/translate）

口径：`translate`=发给 daemon 且 OVSA type 可同名、payload 归一（不是 DSH `data.*`）；`keep`=原样透传（本协议 **0 类**：daemon 不读 DSH 原生载荷）；`drop`=不上线（含插件内部消费）。`rc.1`=`fixture`（27 条 `session.event`）；`rc.3`=`tool-fixture`（27 条，真实工具回合；报告 `dsh-tool-capture-report.md`）。

| # | DSH 事件（抓包锚点） | 抓包 | 处置 | OVSA type | 归一 payload 与规则 |
|---|---|---|---|---|---|
| 1 | `permission/preset`（fixture:1978） | rc.1 | drop | — | 权限预设内部状态；插件自己设 `danger-full-access`（`dsh-plugin/index.mjs:196`），daemon 无消费者 |
| 2 | `sandbox/mode`（fixture:2000） | rc.1 | drop | — | 沙箱模式内部状态 |
| 3 | `approval/policy`（fixture:2022） | rc.1 | drop | — | 审批策略；审批请求由 bridge 直接拒绝（§3） |
| 4 | `model/selection`（fixture:2075） | rc.1（rc.3 未出现） | drop | — | 路由已由 `model/select` 显式设置；daemon 用响应回执（`drivers/dsh.mjs:309-311`） |
| 5 | `agent/inbox/spliced`（fixture:59） | rc.1 | drop | — | inbox 队列变更；consumed 证据以 `user/message.id` 为准（`dsh-turn.mjs:92-95,113-116`） |
| 6 | `turn/start`（fixture:113） | rc.1 | drop（**内部消费**） | — | 插件用于 router budget reset（`dsh-plugin/index.mjs:233-236`）；不上线、不占 seq |
| 7 | `step/start`（fixture:189） | rc.1 | drop | — | 步进内部事件；无消费者 |
| 8 | `step/end`（fixture:1267） | rc.1 | drop | — | 同上 |
| 9 | `system/message`（fixture:212） | rc.1 | drop | — | 系统提示文本（大）；无消费者 |
| 10 | `user/message`（fixture:397，抓包 5 条） | rc.1 | **translate** | `user/message` | `{id}`：`id=data.id`；所有 user/message 都发（含注入 context）；`id` 用于 `turn.seen`/accepted-input consumed 证据（`dsh-turn.mjs:92-95,167-172`） |
| 11 | `request/header`（fixture:571） | rc.1 | drop | — | 完整请求头（含工具 schema）；大且无消费者 |
| 12 | `request/context`（fixture:1082） | rc.1 | drop | — | 路由/上下文窗口元数据；daemon 不消费 |
| 13 | `session/title`（fixture:1106） | rc.1 | drop | — | 标题；当前无消费者（可未来 `ovsa/session/title`，本版 drop） |
| 14 | `assistant/message`（fixture:1134，抓包 2 条） | rc.1 | **translate** | `assistant/message` | `{text, reasoning, usage?}`：text/reasoning=对应 block 以 `\n` 拼接（`dsh-turn.mjs:29-35`）；usage 仅拷贝出现字段 `{inputTokens?,cacheReadTokens?,cacheWriteTokens?,outputTokens?,reasoningTokens?}`，**缺失 cache 保持缺失不补 0**；`inputTokens`=未缓存输入（`llm:177-196`；daemon `addInputUsage` 再加 cache，`dsh-turn.mjs:22-27`、`runtime/usage.mjs:9-15`） |
| 15 | `turn/end`（fixture:1290，抓包 2 条） | rc.1 | **translate** | `turn/end` | `{reason:{kind, error?:{message?,code?,status?}}}`：`completed`/`max-tokens` 原样；`aborted`→`cancelled`；`error`→`error`+`{message,code,status}`（`llm:48-66`）；`blocked`/`interrupted`/其它未知→`error`+`{message:'dsh turn ended: <kind>'}`；`forked` 原样（daemon 只累加、不算终态，`dsh-turn.mjs:99-102,119-138`；DSH 枚举 `sess:201-231`） |
| 16 | `tool/call`（tool-fixture:1131，`events[20]` L1130-1141，seq20） | rc.3 | **translate** | `tool/call` | `{id, name, input}`：`id=data.callId`；`name` 保留全名（抓包 `mcp__personal_agent__task_report`；`mcp__*` 由 daemon 拆 server/name，`dsh-turn.mjs:59-64`）；`input=JSON.parse(data.arguments)`，失败回退原串（抓包 `arguments:'{}'`→`input:{}`）；DSH data `{turn,step,callId,name,arguments}`（`sess:361`） |
| 17 | `tool/result`（tool-fixture:1143，`events[21]` L1142-1170，seq21） | rc.3 | **translate** | `tool/result` | `{id, failed, output}`：`id=message.toolCallId`；`failed = message.isError===true \|\| Boolean(data.error)`（抓包成功回合 `isError:false` 且 `data.error` 缺省 → `false`）；`output`=message.content 中 text block 以 `\n` 拼接（`dsh-turn.mjs:66-74`）；DSH `data` 为 `{turn,step,message:{role,source,toolCallId,content,isError,id}}`；**event 顶层** `sourceEventSeqs`/`surfaceOp` 与 `data` 同级、不进 payload（`sess:375-388`；顶层字段定义 `sess:470-478,498-518`） |
| 18 | `workspace-root/change`（tool-fixture:78，`events[3]` L77-84，seq3） | rc.3（rc.1 未出现） | drop | — | rc.3 抓包出现、rc.1 无；已知 DSH 0.3.0 类型（`known:86`）；工作区根变化内部事件，无消费者；不占 OVSA seq |

**计数（按抓包，不混算）**：
- **rc.1**（`fixture`，27 条 / 15 类）：**translate 3**（`user/message`、`assistant/message`、`turn/end`）/ **drop 12** / **keep 0**。
- **rc.3 工具回合**（`tool-fixture`，27 条 / 17 类）：**translate 5**（上列 3 + `tool/call`、`tool/result`）/ **drop 12**（含新 `workspace-root/change`；不含 `model/selection`）/ **keep 0**。
- **合并去重**（rc.1 15 类 + rc.3 新增 3 类 = **18 类**）：**translate 5 / drop 13 / keep 0**。

### 2.3 unsupported（非 DSH 0.3.0 类型）与其它已知事件 drop 规则

| 事件 | 状态 | OVSA 处理 | 说明 |
|---|---|---|---|
| `error` | **unsupported** | OVSA 预留 type `error`：`{message}`；当前插件不产出 | DSH 0.3.0 无此 session event（`known:22-88` 无 `error`；`sess:282-428` 无）；reducer 分支 `dsh-turn.mjs:106-109` 来源未取证；DSH 失败经 `turn/end.reason.kind==='error'` 或 JSON-RPC 错误表达；daemon 保留 `streamError` 兜底（无 `turn/end` 时，`dsh-turn.mjs:119-126`） |

其余 DSH 0.3.0 已知事件一律 **drop**（白名单只有 §2.2 的 5 个 translate；插件不解析、不上线）：
- `KNOWN_SESSION_EVENT_TYPES`/`SessionEventMap` 其它：`developer/message`、`assistant/attempt`、`compaction/{start,end,prune,summary}`、`image/offload`、`llm/retry`、`llm/retry-started`、`todo/write`、`subagent/{catalog,descriptor,model-selection-policy}`、`team/*`、`approval/{asked,decided}`、`plan/mode`、`agent-preset/selected`、`command/{run,done}`、`deliverables/presented`、`feedback/*`、`goal/change`、`hook/*`、`job/*`、`schedule/change`、`session/end-seed`、`session/title-llm-request`、`tool-workflow/*`、`tool/ptc-dispatch*`、`action-cards/decision`、`web/*`、`working-directory/change`、`workspace-root/change`（rc.3 已见）、`workspace/changes`（`known:22-88`；`sess:282-428`）。
- `plugin:*` 扩展记录与未知 type：drop，并计数（诊断/漂移测试用；`sess:524-540`）。
- 子会话事件：即使 type 命中白名单也不上线（§1.2）；`subagent.*` 通知见 §3。
- `turn/start` 虽 drop，但插件内部保留：budget reset（§2.2 #6）。

### 2.4 事件丢失与连续性（发送端保证 + daemon 失败优先）

裁决：**不允许静默缺块**——要么发送端保证不丢，要么丢时显式标记；daemon 遇无法解释的跳号/重复或 `gap` 必须以明确错误结束当前 turn（**不新增 `data.code`**；turn 级错误）。细则来源 `dsh-event-loss-policy.md`，以下为协议条款（如与该报告冲突，以报告为准并回写本节）。

**seq 分配（硬规则，`dsh-event-loss-policy.md` §3.1）**
- 作用域：一条已绑定 root 会话 × 一次 bind 在其 bridge 进程内的生命周期；`seq` 从 1 起，同一绑定跨 turn 连续（不按 turn 重置）；release/abandon/新 bind 或新 DSH 进程重置为 1。子会话/未绑定会话不占号。
- 时机：插件在 `session/event` 处理中，当 `capabilities.events` 已订阅、会话为已绑定未封存 root、且 `event.type` 属 translate 白名单（`user/message`、`assistant/message`、`tool/call`、`tool/result`、`turn/end`；`error` reserved）时，**在映射/序列化/写出之前**执行 `seq = ++counter[sessionId]`；分配与写出结果无关。
- 不占号：drop 类型（§2.2/§2.3）、DSH 未发布 seq（seed/marker/repair/fork seed）、subagent/未绑定会话、`ovsa/session/status`、`ovsa/session/gap` 本身。
- 订阅位：`capabilities.events` 为 false 时插件不发 event/status/gap、不分配 seq；daemon 未订阅不做连续性校验（旧行为）。
- 失败不逃逸：插件监听器必须自行捕获映射异常；已占号后发 gap，不得让异常冒到 DSH 的 contained observer（否则事件与 gap 一起消失，daemon 只能靠跳号兜底）。映射与 notify 同步完成、按序立即写，不排异步回调。
- `sourceSeq` 只用于 trace/日志与抓包对账，**不得**用于缺失判定或 baseline。

**`ovsa/session/gap`（`dsh-event-loss-policy.md` §3.3）**
- `{sessionId, fromSeq, toSeq, reason}`；`fromSeq`/`toSeq` 为**闭区间**端点（1-based，`fromSeq<=toSeq`；单事件 `fromSeq=toSeq=seq`），指已占号但确定不会以 event 交付的连续 seq 区间。
- `reason` 闭集：`translate_failed`（映射抛错/无效 payload）| `serialize_failed`（`JSON.stringify` 失败）| `oversized`（整帧超过 `DSH_FRAME_LIMIT_BYTES`，不得写出超限帧）；未知 reason 按区间丢失处理、不报协议错。`write_failed`/`backpressure_overflow`/连接断开**不是** gap reason（走断连）。
- gap 不占号、不推进分配；须在任何 `seq > toSeq` 的 event/gap 之前写出；连续失败可合并为区间、不得重叠已交付 seq；gap 自身写不出 → 断连。

**发送端保证（插件 + bridge）**
1. bridge 是唯一 stdout 写者（响应/event/status/gap/代理响应经同一有序写路径；`session/wait` 响应在其前所有事件/gap 之后、`turn/end` 事件在 wait 响应之前）；stock 输出进 tap 转发，不直写。
2. 不静默丢：确知单事件无法交付且连接可写 → gap 后继续；传输级失败（`output.write` 抛错/写回调 error/stdout error/close/有界待写缓冲溢出）→ **断连**（终止 DSH 进程或关闭 stdout 使进程非 0 退出 → daemon `DshConnectionLostError`），**不发 gap**；待写缓冲有界（如 `2×DSH_FRAME_LIMIT_BYTES`），超限即断连，不无限缓冲/丢帧；不得在 `session/event` 同步监听器里阻塞等待 stdout drain（DSH post-commit，`sess-idx:63-75`），超出即断连。
3. 写 event 前检查整帧字节长度；超限走 `oversized` gap。

**daemon 接收端（lease 级 tracker，创建即挂；`dsh-event-loss-policy.md` §3.5）**
- 状态：`expectedSeq`、`lost:[{fromSeq,toSeq,reason}]`、当前 turn `eventsLost`；跟踪器属于 lease/流，在 lease 创建时建立（覆盖 open/resume 前与无 turn listener 阶段），不在每 turn 临时建 baseline。
- **baseline（strict，已定）**：每个新 lease/新绑定流 `expectedSeq=1`（首项必须 event seq=1 或 gap 从 1 开始）；首项 event `S>1` 且无 gap 覆盖 `1..S-1` → 记丢失 `[1,S-1]`；首项 gap `{F>1}` → 丢失 `[1,F-1]+[F,T]`；首项 gap `{F=1}` → 已解释 `[1,T]`、`expected=T+1`。理由：插件 counter 按 bind 从 0 起、首个应发事件恒为 1，tracker 在 lease 创建时先于 bind/open 挂上（open/resume 不发布 translate 事件）；宽容版（首项即 baseline）会让首事件+gap 双丢不可由 seq 检出。
- 连续性（按到达序，先更新 tracker 再送 reducer）：event `{seq:S}`——未 baseline 按上建立；`S==expected` 正常；`S>expected` 缺 `[expected,S-1]` 记 lost、`expected=S+1`；`S<expected` 重复/乱序 → 记异常、不改变 `expected`、**不再送 reducer**（避免重复文本/工具效果）。gap `{F,T}`——`F>expected` 先记未解释 `[expected,F-1]` 再记 `[F,T]`；`F<=expected<=T` 记 `[expected,T]`；`T<expected` 迟到/重叠 gap 记异常；均 `expected=T+1`（不倒退）；gap 不送 reducer。
- 无活动 turn 的跳号/重复/gap：记 `lease.pendingLost`，该 lease **下一个 turn** 启动即继承并按错误失败（报后清）；不得丢弃或只记日志。
- 重置：新 lease（open/resume、router 重连、worker 新 lease）重建 baseline（插件 counter 从 1 起）；同 lease 跨 turn/steer 多 DSH turn 不重置；connection lost 后 lease 重建按新 lease。`status` 不参与连续性、丢失容忍。
- **turn 终态（失败优先）**：`eventsLost` 非空 → 终态 `kind:'error'`，覆盖 `completed`/`max-tokens`；错误措辞：缺失区间 `dsh event stream gap: seq <ranges>`（升序合并闭区间，多段 `, ` 分隔，如 `seq 3..4, 9..9`）；重复/乱序 `dsh event stream out of order: seq S (expected E)`；`truncated=false`、`failure=null`（不是模型失败，不触发 fallback/自动重试）。**分类器豁免**：gap 文案内嵌原始 seq 数字，daemon 失败分类器必须对 `^dsh event stream (?:gap: seq |out of order: seq )` 前缀短路，不得把 seq 读作 HTTP/配额/瞬时码（否则 seq 402/429/500–599/3003/3083 会误触发 quota/重试/fallback；S1 在 `notices.mjs` 单一定义谓词，`classifyRuntimeFailure`/`classifyWorkerFailure`/`isTransient`/`tryModelFallback` 短路）；非 gap 错误（真实 429/402/3003/3083）分类不变。**元数据形状**：router 终态 `error.eventsLost` 为数组；worker 结果 `eventsLost:true` + `eventsLostRanges`（数组；内部 loss reason 可含 `unannounced`/`invalid_gap`/`invalid_event`/`stale_gap`/`processing_failed`，不经过 wire gap 闭集）。无 lost 且无 `turn/end` → 保留 `dsh turn ended: missing terminal event`（error）。取消/停止控制流保持 `cancelled`/`stopped`（非成功）并落日志/元数据（`eventsLost`）；不强制改 error（router 取消+lost：终态仍 cancelled，`eventsLost` 落 `dsh_turn_events_lost` 日志；worker stopped 结果带元数据）。
- router：活动 turn 内 lost 标 `eventsLost`、继续等 `session/wait`（plain gap 不杀连接、不因单事件丢失 `host.fatal`，避免影响共享 DSH 进程上的 worker）；`wait` failed/unconfirmed 维持现有 `host.fatal`（unconfirmed 且 `eventsLost` 时文案用 gap；`wait` failed 保持 `waited.error`，不被 gap 覆盖）；idle 时 `turn.handle.ended({error: gap})`；连接保持；下一 turn 继续 `expected`。
- worker：活动 turn 内 lost 标 `eventsLost`、仍等 `waitForDshTurn` 收束；结束时 `finish(gapError, {eventsLost:true})` 走现有非 connectionLost 失败分支（清 ledger + `close(entry)` 封存 lease，下一轮新会话；`unconfirmed` 且 `eventsLost` 文案优先 gap；`wait` failed 且 `eventsLost` 也以 gap 文案为准，failure-first）；**`transient=false`、TaskManager 不自动重试/不 `markUnavailable`/不 `moveOff`**（gap 可能发生在 DSH 已执行工具/副作用之后，自动重跑有重复副作用风险）。
- 不可观测：DSH `session/event` post-commit fire-and-forget、contained observer 吞错（`sess-idx:63-75`）→ 插件不可见的事件无从发 gap；故 daemon 必须做连续性校验、不依赖 gap 必达；gap 自身丢失由后续跳号或 missing-terminal/unconfirmed 兜底。
- `turn/start` drop 不影响边界：daemon 以自己发送 `prompt`/`steer` 开 turn、以非 `forked` 的 `turn/end` 收束；`turnId` 仅诊断（可 `null`；steer 竞争可使同一 daemon turn 跨 DSH turnId，不能按 turnId 变化判错）。

## 3. 服务端请求与通知（server→client / 出站）

| 条目 | DSH 行为/证据 | daemon 现状 | v1 规则（bridge 拥有） |
|---|---|---|---|
| `approval/request`（server→client **request**，带 id） | stock 在 `approvalRequests:true` 时发 `{sessionId,toolName,callId?,reason?}`（`srv:182-198`；`sdk:246-248`；`srv:334`） | client 自动回 `{result:{outcome:'rejected'}}` 并日志 `dsh_server_request_declined`（`dsh-client.mjs:276-284`；`daemon.mjs:494-496`） | **已确认（差异 6）**：bridge 直接回 `{result:{outcome:'rejected'}}` + bridge 本地 stderr 日志（保留现状语义）；**不向 daemon 发请求**；不定义 OVSA 通知（`ovsa/session/approval` 留待有审计需求时，`dsh-rfc9663-boundary.md` §2.3）。**S1 过渡**：订阅后带 id 的 `approval/request`/`user-question/ask` 仍透传给 daemon 自动拒绝（行为等价、用户不可见）；bridge 内直拒在 S2 下沉 |
| `subagent.started` / `subagent.finished` | stock 在子会话创建/结束时发（`srv:253-279`；payload `sdk:173-192`） | client 按 `parentSessionId` 路由到 lease（`dsh-client.mjs:287-291`）→ driver 要求 `params.sessionId===attached.sessionId` 丢弃（`drivers/dsh.mjs:218`）；worker 只认 `session.event`（`dsh-worker.mjs:211-213`） | **已确认（差异 6）**：**默认 drop/filter**（无消费者；`wait` 已等子树 `srv:487-489`）；`ovsa/session/subagent/*` 不进 v1 |
| 其它 server→client request（`user-question/ask` 等） | 仅 `initialize.capabilities.userQuestions===true` 时启用（`srv:335`）；daemon 不传（`dsh-client.mjs:233` 只 `approvalRequests:true`） | 非 `approval/request` 一律回 `-32601 Unsupported unattended request`（`dsh-client.mjs:278-280`） | 保持 `userQuestions` 未启用；bridge 对非 `approval/request` 的 server→client request 回 `-32601`；`user-question.cancelled`/`session.query.completed` 仅在对应能力开启时出现（`sdk:201-213`），未启用即 drop |
| `session.status` | stock 由 `agent/status` 映射 `{sessionId,status}`（`srv:249-252`；`sdk:166-171`；`agent:136`） | driver 用 `status==='running'`→`host.modelWorking`（`drivers/dsh.mjs:221-224`）；worker 忽略 | bridge 过滤原生 `session.status`；sessions 插件改发 `ovsa/session/status`（仅 root 绑定会话，§2.1） |

## 4. 方法表（20 个 daemon-visible；过渡同名，改名另起）

约定：`线上名（过渡）→ 目标名`；`现状`=`bridge`（已自有）或 `stock→吸收`（bridge 代理后归一）；`hello.methods` 广告全部 **19** 个非 hello 方法（现 13 个，`protocol.mjs:272-276`）。改名 `ovsa/*` 另起一笔并保留一个 bridge 版本旧名别名（Q2）。

| 线上名 → 目标名 | 现状 | 入参 → 出参（归一） | 上游绑定 / 语义 | 缺省 / 错误语义 |
|---|---|---|---|---|
| `superagent/hello` → `ovsa/hello` | bridge | `{capabilities?}` → `{bridge,version:5,protocol,methods,capabilities}` | 自有（`protocol.mjs:272-276`） | 版本/protocol/必含方法不满足 → `PROTOCOL_UNSUPPORTED`；无 v4 后门（§1.1） |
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

错误帧：`{code:<JSON-RPC 数值>, message, data:{code:<OVSA data.code>, ...}}`（`bridgeErrorFrame`，`protocol.mjs:61-79`）；`data.code` 由 bridge 翻译层产出。daemon 先查 `data.code`（`dshErrorCode`，`dsh-contract.mjs:306-310`）；`isDshSessionLost` 等文本正则仅作防御性兜底（非协议路径；新 daemon 对旧 v4 bridge 已在 hello fail-fast，不构成 v4 兼容窗口）。

> **S1 期间 `data.code` 保持现值（`DSH_*`）**；下表是 **OVSA 目标名**，改名另起一笔（§5.1 映射表）。新码（`SESSION_*`、`NOT_INITIALIZED`、`PROTOCOL_UNSUPPORTED`、`INVALID_PARAMS`）直接按目标名上线。

| `data.code`（目标） | 触发 / 归一来源 | 产生方 | 现状 / 备注 |
|---|---|---|---|
| `SESSION_NOT_FOUND` | `unknown SDK session: <id>`（`srv:480`）、`session "<id>" not found`（`perr:16`）、`session is not loaded`（`protocol.mjs:92`）、`is not bound`（`index.mjs:91,104`） | bridge 归一 | 新增；闭合正则漏 `unknown SDK session:` 的缺口；旧文本正则 `dsh-contract.mjs:303,323-325` 仅回退 |
| `SESSION_EXISTS` | `SDK session is already open or opening`（`srv:464`）、`already bound`/`already exists`（`index.mjs:70,77`）、`session "<id>" already exists`（`perr:22-27`） | bridge/plugin 归一 | 新增；**已打开/已绑定**（差异 5 已确认） |
| `SESSION_BUSY` | `is sealed`（`index.mjs:63,92,216`）、`bind attempt ... was abandoned`（`index.mjs:73`）、`sealed while opening`（`dsh-client.mjs:516`） | bridge/plugin 归一 | 新增；**sealed/放弃 attempt**（差异 5 已确认）；需 recycle/换会话 |
| `SESSION_NOT_OPEN` | lease 非 open 时 `setAuthority`/`request`（`dsh-client.mjs:517,565,582`） | daemon client | S1 现值 `DSH_SESSION_NOT_OPEN`（`dsh-contract.mjs:88`）；目标名见 §5.1 |
| `NOT_INITIALIZED` | stock `SDK server is not initialized`（`srv:364,394,450,478,579`） | bridge 归一 | 新增 |
| `NOT_READY` | bridge 服务未挂载，JSON-RPC `-32002`（`protocol.mjs:43-45,81-85`）；退避 100/200/400ms、上限 3s（`dsh-contract.mjs:299-300,331-346`） | bridge | 现有；唯一可重试码 |
| `PROTOCOL_UNSUPPORTED` | hello 版本/protocol/必含方法不满足（`dsh-contract.mjs:292-297`；`dsh-client.mjs:232`）；请求不支持的协议能力 | daemon/CLI 握手 | 新增；fail-fast，无 v4 后门（§1.1）；`BRIDGE_INCOMPATIBLE` 仅 settings loopback 端点沿用 |
| `INVALID_PARAMS` | bridge 校验 `-32602`（`protocol.mjs:42,88-113,165-170,182-194,233,250,256,266`）；stock 参数 TypeError/未知 resume 参数（`srv:669-677`）；subagent resume（`srv:733`）；非 text contentBlocks | bridge | 新增 `data.code`（现有 `-32602` 无 `data.code`） |
| `CONNECTION_LOST` | 进程 exit/error/EOF/overflow（`dsh-client.mjs:34-44,220-222,294-306`） | daemon client | S1 现值 `DSH_CONNECTION_LOST`（`dsh-contract.mjs:86`）；正则回退 `:301,317-321`、`dshExitCode` `:304,327-329` |
| `CLIENT_NOT_RUNNING` | client 非 running 时 request/lease（`dsh-client.mjs:46-50,241,255,261`） | daemon client | S1 现值 `DSH_CLIENT_NOT_RUNNING`（`dsh-contract.mjs:87`） |
| `BRIDGE_INCOMPATIBLE` | settings loopback 端点 hello 不兼容（`dsh-settings-api.mjs:155-166`） | daemon settings | 现有（`dsh-contract.mjs:90`）；不改名 |
| `SETTINGS_INVALID` | settings 错误未匹配（`protocol.mjs:55-58`） | bridge | 现有；不改名 |
| `SETTINGS_CONFLICT` | `changed since it was read` 等；带 `expected`/`actual`（`protocol.mjs:52,71-74`） | bridge | 现有；不改名 |
| `SETTINGS_OVERRIDDEN` | `overridden by a home patch`（`protocol.mjs:50`） | bridge | 现有；不改名 |
| `SETTINGS_NOT_CONFIGURABLE` | `no configurable...` 等（`protocol.mjs:51`） | bridge | 现有；不改名 |
| `BRIDGE_TIMEOUT` | `llm/models`、`llm/model/info` 每 route 10s 超时（`protocol.mjs:19-20,126,211,225`） | bridge | 现有 string code；错误帧/`entry.error`；不改名 |
| `BRIDGE_ERROR` | 无 string code 的 provider 错误（`protocol.mjs:115-118`） | bridge | 现有；主要出现在 `models[].error`；不改名 |

**数值码**：`-32601` 未知方法（目标：bridge 直接回，不再 `forward`；现会转 stock 抛 `unknown DeepSeek Harness SDK runtime method`，`srv:702`；`dsh-client.mjs:280` 亦用 `-32601` 拒绝未启用 server request）；`-32602` 入参非法（`INVALID_PARAMS`）；`-32603` 内部错误（`protocol.mjs:78`）；`-32002` 即 `NOT_READY`（`dsh-contract.mjs:82`）。

### 5.1 现值 → 目标值映射表（改名另起一笔；S1 不改值）

第三轮反馈：S1 不改值、改名单独一笔；本表进同一页，避免 `contract`/`runtime-catalog`/`dsh-control` 三处各改各的。

| 现值（S1 线上保持） | 目标值 | 产出点 | 消费 / 判断点（改名 PR 必须同步） |
|---|---|---|---|
| `DSH_CONNECTION_LOST` | `CONNECTION_LOST` | `dsh-contract.mjs:86`（`DSH_ERROR_CODES.connectionLost`）、`dsh-client.mjs:38`（`DshConnectionLostError`） | `dsh-contract.mjs:317-321`（`isDshConnectionLost`）、`:301` 正则；`dsh-client.mjs:499,538`；`dsh-control.mjs:148,152`；`runtime-catalog.mjs:525`；`drivers/dsh.mjs:100-104`；`dsh-worker.mjs:187,191,305` |
| `DSH_CLIENT_NOT_RUNNING` | `CLIENT_NOT_RUNNING` | `dsh-contract.mjs:87`、`dsh-client.mjs:48`（`closedError`） | `dsh-control.mjs:153`；`drivers/dsh.mjs:102`；`isDshConnectionLost` 不覆盖此码（`dsh-contract.mjs:317-321`） |
| `DSH_SESSION_NOT_OPEN` | `SESSION_NOT_OPEN` | `dsh-contract.mjs:88`、`dsh-client.mjs:517,565,582` | 无其它 src 读取点（仅 `dshErrorCode` 透传 + 测试）；改名 PR 同步测试字面量 |
| `DSH_RPC_TIMEOUT` | `RPC_TIMEOUT`（无线上产出；过渡保留旧键一版或同笔删） | 仅 `runtime-catalog.mjs:524`（`MODEL_ERROR_KINDS` 表键）+ `test/real-dsh.mjs:353`（测试 helper）；**src 无产出点**：超时以 `error.rpcTimeout=true` 表达（`jsonrpc-peer.mjs:145`） | `runtime-catalog.mjs:524`（transient 分类）；`rpcTimeout` 布尔读取：`dsh-client.mjs:248,495,505,530`、`dsh-control.mjs:144` |
| `DSH_SETTINGS_UNREADABLE` | `SETTINGS_UNREADABLE`（本地 `error.code`，非 wire `data.code`） | `dsh-settings-migrate.mjs:19-22`（`DshSettingsError`；throw 于 `:31,38,82,123,139`） | 无 `data.code` 读取点：由 daemon 启动迁移直接抛出（`daemon.mjs:301`）→ 启动失败；CLI 经 `readDshRoutes`（`cli/src/dsh-model.mjs:1213`）；测试 `dsh-settings-migrate.test.mjs:95,165` |

**daemon 判断现值的三处落点（lead 指定）**：
1. `dsh-contract.mjs`：`DSH_ERROR_CODES`（`:85-95`）、`isDshConnectionLost`（`:317-321`）、`isDshSessionLost`（`:323-325`，S1 起应先查 `data.code==='SESSION_NOT_FOUND'`）、`dshErrorCode`（`:306-310`）、`dshExitCode`（`:327-329`）。
2. `runtime-catalog.mjs:524-525`：`MODEL_ERROR_KINDS` 的 transient 表（`DSH_RPC_TIMEOUT`、`DSH_CONNECTION_LOST`）。
3. `dsh-control.mjs:147-153`：`_refusal` 按 `connectionLost`/`clientNotRunning` 映射 `DshControlError`。

**其它读取 `data.code` / 比较 code 的位置（改名 PR 同步清单）**：`dsh-settings-api.mjs:126-127`（`stringCode`→`data.code`）、`:166`（`bridgeIncompatible`）；`drivers/dsh.mjs:100-104`（`relaunch:'fresh'` 判 `connectionLost`/`clientNotRunning`）；`dsh-worker.mjs:139-144`（`isDshSessionLost`→`SESSION_NOT_FOUND`）、`:187,191,305`（`isDshConnectionLost`）；`dsh-settings-migrate.mjs:93`（`settingsConflict` 重试）；`cli/src/dsh-model-store.mjs:173,188-196,631`（CLI settings 分类）；`cli/src/dsh-model.mjs:797`（`data.code`→`refused`）；`cli/src/dsh-model-store.mjs:619-631`。

**别名策略**：S1 保持现值；改名 PR 同一笔改 bridge 产出与 daemon/CLI 判断；过渡期（一个 bridge 版本）读取侧同时接受旧 `DSH_*` 与新名（`dshErrorCode`/`isDsh*`/各读取点双读），下个 bridge 版本删别名。`DSH_RPC_TIMEOUT` 键与 `DSH_SETTINGS_UNREADABLE` 本地码同笔改，无 wire 兼容负担。

## 6. 未取证 / 待实现清单

1. **已取证（rc.3 抓包）**：`tool/call`（seq20）、`tool/result`（seq21）真实 wire 载荷见 `daemon/test/fixtures/dsh-0.3.0-rc.3-tool-turn.json` 与 `dsh-tool-capture-report.md`（`tool-fixture`）；reducer 映射见 §2.2 #16/#17。**真实失败 tool 分支未抓到**：`isError:true`/`data.error` 非空（`dsh-turn.mjs:71`）只有类型定义（`sess:375-388`）与合成 payload 测试（`dsh-tool-capture.test.mjs:190`；`data.error` 真实形状未知），未在真实 DSH 观测；`arguments` 非 JSON 回退（`dsh-tool-capture.test.mjs:168`）、非 MCP 名、多 text block/非 text/空 content 亦仅合成测试（`dsh-tool-capture-report.md` §10）。
2. `error` 事件来源：DSH 0.3.0 无此类型；`dsh-turn.mjs:106-109` 分支来源未取证（无需实现，保留兜底）。
3. `resume` repair 是否产生可观察事件：源码推断否（`sess-impl:49-54`；`persist:82-86` closers），未真实抓包；若发出，插件按统一映射转发、daemon 当前无 turn 会丢弃。
4. `approval/request` 真实触发/往返与 bridge 直接拒绝的 live 行为（`srv:182-198`；现仅 fake/client 覆盖）。
5. `subagent.started/finished` 真实产生、父子路由与 bridge 过滤 live 行为（`srv:253-279`；无抓包）。
6. `session/wait` 真实失败文本与 `unknown SDK session:` 线上文本（仅源码 `srv:480,489-491`）。
7. rc.1 vs rc.3 差异：事件类差异已由两次抓包给出（15 vs 17 类：rc.1 有 `model/selection`；rc.3 有 `workspace-root/change`、`tool/call`、`tool/result`）；**stock 方法集双版本 diff 仍未抓**（`DSH_TESTED` 仅 rc.1/rc.3）。
8. `rawEvents`/私有文件 tap 未实现；`capabilities.events` 订阅参数未实现（S1）。
9. v4 旧 host：协议无 legacy 后门；fail-fast 后仅需在 daemon 启动时换掉升级前仍存活的旧 host 进程（不再有兼容项）；该启动替换路径的 live 验证待做。
10. 事件丢失实现项（口径已按 `dsh-event-loss-policy.md` 写进 §2.4）：lease 级 tracker（创建即挂）尚未实现；resume 后首事件 seq=1/`sourceSeq` 起跳与 repair 不发布事件未真实抓包；真实 DSH 下 contained observer 吞错、stdout 写失败/EPIPE 表现未实测；strict baseline（`expected=1`）与取消/停止保持 `cancelled`/`stopped`（非成功）已由 lead 定；实现时 tracker 放 lease 级（创建即挂），不依赖 worker 每轮 `_run` 才挂 listener。

## 7. 与 `dsh-rfc9663-boundary.md` 的差异 / 第三轮状态

| 项 | 第三轮状态 | 结论 / 落点 |
|---|---|---|
| 差异 1：事件分类（tool/*、error） | **已确认 / 已关闭** | rc.3 真实抓包转正：`tool/call`、`tool/result` 从 reserved 移入 translate（§2.2 #16/#17）；`error` 仍 unsupported、`streamError` 兜底保留（§2.3）；计数 3/12/0（rc.1）、5/12/0（rc.3）、5/13/0（合并 18 类）；S1 不再需要原生 `session.event` 兜底（抓包已先于 S1） |
| 差异 2：错误码前缀 | **已确认 / 已关闭** | S1 不改值（`DSH_*`）；改名另起一笔；映射表 + daemon 三处判断点 + 其它读取点见 §5.1 |
| 差异 3：v4 兼容方向 | **已确认 / 已关闭（后门删除）** | fail-fast：`hello.version>=5` + `protocol` 匹配，`PROTOCOL_UNSUPPORTED`；无 opt-in legacy；bridge/plugin 随包、daemon 启动写 overlay 指向本包（`daemon.mjs:254,268`）；旧 host 进程启动时换掉（§1.1） |
| 差异 4：hello 订阅位 | **已确认 / 已关闭** | `{capabilities:{events:true}}` 放 hello、默认关；响应 `capabilities.events` 为已启用清单（未订阅 `[]`）；`rawEvents` 默认 false（§1.1/§1.2） |
| 差异 5：错误细分 | **已确认 / 已关闭** | `SESSION_EXISTS`=已打开/已绑定；`SESSION_BUSY`=sealed/放弃 attempt；subagent resume 选 `INVALID_PARAMS`（§5） |
| 差异 6：approval/subagent 默认 | **已确认 / 已关闭** | 两者默认 drop；`approval/request` 仅 bridge 直接回 rejected + 本地日志；不定义 `ovsa/session/approval`；`subagent.*` 不预留 v1（§3） |
| 新口子：事件丢失口径 | **已确认（第三轮裁决；细则已按 `dsh-event-loss-policy.md` 落 §2.4，含 lead 裁决：strict baseline `expected=1`、无活动 turn lost→pending 给下一 turn、取消/停止保持 cancelled/stopped）** | 不允许静默缺块：连续 OVSA `seq`（白名单事件无论是否写出都占号）+ `sourceSeq` + `ovsa/session/gap {fromSeq,toSeq,reason}`（闭集 3 个 reason）+ daemon lease 级连续性与 `eventsLost`/turn 级错误；写失败/溢出断连不发 gap；gap 丢→后续跳号/缺 terminal 兜底 |
| 未定项 | 不阻塞 schema 定稿 | 仅 ① `RPC_TIMEOUT`/`SETTINGS_UNREADABLE` 改名取值与别名表随改名 PR 定（§5.1）；② 真实失败 tool 分支等 §6 未取证项不阻塞 schema。baseline strict、取消/停止语义已由 lead 定（见 §2.4）。 |

## 8. 背景与下一步

维护者第三轮已核验：事件/方法/错误码计数与代码一致；S1 前待定两条（tool/* 抓包转正、事件丢失口径）现已关闭——rc.3 带工具回合已抓包（`tool-fixture`、`dsh-tool-capture-report.md`），事件丢失按"连续 `seq` + `gap` + daemon 失败优先"裁决（`dsh-event-loss-policy.md`）。顺序不变：**本页 schema → `session/wait` 最小探针（同名吸收，验证代理+归一+hello v5）→ S1 事件垂直切片**（插件 `session/event`/`agent/status`→`ovsa/session/event|status`、bridge 输出 tap 并过滤原生通知、daemon 只读 OVSA；`dsh-rfc9663-boundary.md` §4.1、`dsh-rfc9663-scope.md` §2）。本页所有行号以 `890df184e` 为准（`feat/ovsa-dsh-v2` 在研分支，`#9663` 继续 reference）；实现落地后由契约测试（`dsh-contract.test.mjs`/`dsh-bridge.test.mjs`/`dsh-plugin.test.mjs` + 新 `dsh-session-wire.test.mjs`）钉住。
