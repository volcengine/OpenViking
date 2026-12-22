# RFC #9663 Phase 1 公平对比基准设计：v1 channel 对照臂 vs v2 native lease 臂

> RFC #9663 工作稿。文中 `task-*`、`dsh-rfc9663-*.md` 为团队内部工作项/审计稿，不随本文件入库；行号以文中基线 commit 为准（PR head 已含 a/b/c 修复与上游合并，部分行号可能位移）。


- 任务：`task-30`；产出为设计文档，**不改产品代码/测试、不 commit、不 push**；原型验证只在 `/tmp`（已清理）。
- 对象：v1 = 上游 `origin/feat/vika @ 78d4fef319`（2026-12-22 取值；`dsh-host/*`、`dsh-bridge/*`、`runtime/drivers/dsh.mjs`、`runtime/jsonrpc-peer.mjs` 与 `dsh-rfc9663-perf.md` 的 `cf67c9ada` **逐字节相同**，`git diff --stat cf67c9ada..78d4fef319 -- <这些路径>` 为空）；v2 = `feat/ovsa-dsh-v2-final @ 890df184e`（PR #9663 参考树（`feat/vika-dsh-v2-final`），下文 `V2:` 均指该树）。
- 本机（原型时）：Node `v24.22.1`，linux-x64，112 逻辑核，共享机 loadavg 25–40；`taskset`/`pidstat`/`ps`/`/usr/bin/time` 可用，**`strace`/`perf` 未安装，`/sys/fs/cgroup` 只读且无 systemd user bus（不能建 cgroup）**。
- 一句话：**两臂各自运行本树真实的 daemon 侧适配层与进程/IPC 拓扑；DSH 内核 + 插件（v1 的 `dsh-host/plugin.mjs` 或 v2 的 bridge/sessions plugin）+ 模型/工具统一由 fake DSH 进程替代，且两臂共用同一事件流、任务集、prompt 与（零延迟）时钟边界。** 测的是框架开销，不是模型延迟；真实模型只做 smoke、不作证据。
- 原型已证明两臂**可执行**（详见 §8）：v1 臂用真实 `DshHost`+`channel.mjs`+driver+engine、v2 臂用真实 `DshSessionClient`/`SessionLease`/`DshLeaseTransport`/driver/engine，均在本机跑通冷启动、热 turn、worker 多轮、并发与进程丢失恢复。原型中发现的**最大公平性陷阱**：stock v1 的 router 热 turn 有 ~40 ms/轮的 Nagle/delayed-ACK 停顿（加一行 `setNoDelay` 诊断后 ~1.5 ms），这会让“lease 快 20 倍”成为 TCP 选项伪影；预注册必须 stock 与归一化诊断双报（§5、§7-R1）。

---

## 1. 两臂精确定义

### 1.1 共用不变项（两臂强制相同）

| 项 | 约定 |
| --- | --- |
| 机器/Node | 同机、同一 Node 二进制（`process.execPath` = v24.22.1）；所有被 spawn 的 Node 子进程（channel、fake DSH）都用它；记录 CPU 型号、loadavg、taskset 核列表 |
| 任务/prompt | 同一任务集（`task-1..k`，字段 `{id, runtime:'dsh', workdir, prompt}`）、同一 prompt 文本（含 worker 的 policy/preferences 合成文本，两臂都走各自真实 `WorkerExecutor` 的同名路径）、同一模型串（`deepseek-official/deepseek-flash`）与 effort |
| 事件流/fixture | 同一份 `fixtures/turn-events.json`：由 `V2:superagent/packages/daemon/test/fixtures/dsh-0.3.0-rc.1-turn.json` 抽取的一轮事件（27 个 `session.event` / 35,621 B；`dsh-rfc9663-perf.md` §1.2），回放时按实际 `sessionId`/`messageId`/递增 `seq` 重写。每轮事件数、顺序、字节数两臂一致，并做逐轮哈希校验 |
| fake DSH 语义 | 同一份 `fakes/backend.mjs`：会话注册表、bind/attempt、open/resume、turn 回放（`session.status running` → `user/message` → `assistant/message` → `turn/end completed` → `status idle`，含 fixture 内全部事件）、`session/wait` 在 `turn/end` **之后**才 resolve、`channel/close` 语义可配（`resume`/`seal`）、可选持久化会话文件（重启恢复场景）、`--version` 应答。**不含模型、工具、真实 DSH、sleep**（主矩阵零人工延迟；`FAKE_DSH_TURN_DELAY_MS` 仅用于单独敏感性行，不进主判据） |
| 时钟边界 | 单轮 wall：从 runner 内调用 `runtime.submit()`（router）或 `executor.start()`（worker）到对应 terminal（`onTurnSucceeded/onTurnFailed` 或 `.done` resolve）；不含 orchestrator 启停、不含 warmup；fake 无 sleep，故 wall = 框架开销（含所有进程/IPC/解析/账本/调度） |
| 启动边界 | `cold-start`：fresh runner 进程 + fresh dataDir/workspace，从 `t0`（runner 收到 start 命令）到 `runtime.start()` resolve（ready）与第一轮 terminal，分别记 `ready`/`first-turn`；`--version` 探针、host/DSH 进程 spawn、channel spawn、stability 窗口单独打点（§3） |
| 版本语义 | fake DSH `--version` 两臂同一字符串，建议 `0.3.0-rc.4`（v1 `DSH_TESTED` 含 rc.4；v2 最低 `0.3.0-rc.1`、rc.4 仅打 `dsh_version_untested` 告警；`UP:.../dsh-runtime.mjs:22-25`、`V2:.../dsh-contract.mjs:206-208`）。该串只影响一条日志告警，不影响协议/行为；两臂告警差异如实记入 `meta.json` |
| 数据目录 | 每次 run 独立 `dataDir`/`workspace`（`mkdtemp` + chmod 0700；v2 `assertPrivateDirectory` 要求 0700，原型踩过）；v2 `Store` SQLite 每 run 新建；两臂都在 warmup 后测稳态 |
| 隔离 | 每个 arm×round 是独立 runner 进程；A/B 交错（§3）；`taskset` 固定同一核组；不复用上一 run 的进程/临时目录/Store |

### 1.2 v1 对照臂（真实上游 `origin/feat/vika @ 78d4fef319`）

**真实执行（被测）：**

- `dsh-host/manager.mjs` 的 `DshHost`（daemon 进程内）：`net.createServer` loopback 监听、一次性 ticket 文件（`issue()` 写 `dataDir/dsh-channel-<ticket>.json`，`UP:.../manager.mjs:54-58`）、`startHost()` 用 `dshCommand`/`spawnHost` 启动 DSH 宿主进程（`:66-87`）、`accept()` 读 ticket→`bind` 下发→帧双向转发（`:131-155`）、3 s 无客户端回收宿主、host 退出/超时 `failHost`。
- `dsh-host/channel.mjs` 子进程（**每 router 会话 1 个、worker 每轮 1 个**，由 `WorkerExecutor` 用 `process.execPath` spawn，`UP:.../worker-executor.mjs:570-595`；`dshWorkerCommand` 走 `dshHost(config).issue()`，`UP:.../dsh-worker.mjs:9-13`）：Node 启动+模块加载、读/删 ticket 文件、`net.connect` 回连 loopback（`:14-16`）、`DshBridgeFramer`、worker 模式下自带 `JsonRpcPeer`（`:21-31`）执行 `initialize → session/resume|working-directory/get → session/steer → session/wait → channel/close`（`:46-56`）并把 `session.event` 折叠成 `status/final` NDJSON；router 模式把 stdin/stdout 与 socket 对接。
- `dsh-bridge/framer.mjs`（manager 与 channel 两端）、`dsh-bridge` v2 协议常量（`UP:.../dsh-runtime.mjs:72`；hello v2 见 `plugin.mjs:155` 一带）、`runtime/jsonrpc-peer.mjs`（driver、worker channel 各自一份）。
- `runtime/drivers/dsh.mjs`：`launch()` 调 `dshHost(config).issue(...)`（`UP:.../drivers/dsh.mjs:191-199`）、`attach()` 建 `JsonRpcPeer`（maxFrame 16 MB，`:200-204`）、`connect()`（hello/model info/initialize）、`open()/resume()`、`prompt/steer/cancel`、`settle` 的 `session/wait` 循环（`:111-113`、`:292`）。
- `runtime/engine.mjs` 的 `SessionRuntime` + `RuntimeProcessTransport`（默认 transport，`:358-367`）；`startStabilityMs` 默认 250 ms（`:14,167`）、重连 base 1 s（`:16,169`）。
- `worker-executor.mjs` 的 `WorkerExecutor` + `dshWorkerReader` + `jsonLines`（`:253,570,587`）。
- 真实 `Store`（SQLite）与 router 的 `SessionLedger`/`Telemetry`。

**fake（且仅 fake 这些）：**

- **DSH 宿主进程本身（含 `dsh-host/plugin.mjs`、stock DSH 会话/LLM/工具）**：`config.dshBin` 指向 `fakes/fake-dsh-host-v1.mjs`；真实 `DshHost.startHost()` 以 `--profile sdk --patch <patch>` spawn 它（`dshInvocation` 对 `.mjs` 自动包 `process.execPath`，原型已验证真实 `startHost`+`issue` 全链路）。fake host 在 stdin 读 `{channel, method:'bind'|'release'|'frame'}`、stdout 写 `{channel, frame}`，实现 `bind→host/bound`、`superagent/hello`（bridge v2 + v1 方法表）、`llm/model/info`、`initialize`、`session/working-directory/get`、`session/resume`、`session/steer`、`session/wait`、`session/cancel`、`channel/close` 及 `session.event/session.status` 通知。
- **为什么 plugin 不可加载**：`plugin.mjs` 是 DSH Cordis 插件，顶层按 DSH 安装解析 `@deepseek-ai/dsh-sdk-app` 并动态 import `dsh-llm`/`dsh-scope`/`dsh-mcp-client`/`dsh-skill-filesystem`，且 `apply(ctx, config)` 依赖 `ctx.agents/agentPresets/llm/loader/skills`（`UP:.../dsh-host/plugin.mjs:9-17,22-25,96-110`）；无真实 DSH 运行时无法加载。fake host 以**同一 host 线协议**替代它（含 `DshBridgeFramer` 的分帧语义，可复用上游 `framer.mjs` 做 fake 侧编解码）。
- **替代了什么**：插件侧 `decorate`/preset 挂载/agent create-resume/MCP 闭包/工具面、stock server、模型/工具；即 v1 的 DSH 内部业务。**没有替代**：manager、channel 子进程、ticket 文件、loopback TCP、两端 framer、JsonRpcPeer、driver、engine、WorkerExecutor —— 这些正是被测的框架/拓扑开销。

### 1.3 v2 臂（`feat/ovsa-dsh-v2-final @ 890df184e`）

**真实执行（被测）：**

- `dsh-client.mjs`：`DshSessionClient`（单 `dsh --profile sdk-preset` 进程；`start`/`_spawn`/`_handshake`/`lease()`/`onConnectionLost`；`V2:.../dsh-client.mjs:141,166,226,260`）、`SessionLease`（`new/opening/open/failed/lost/sealed`、bind/attempt、abandon 回滚、`setAuthority`、`release`；`:428,473,619`）。
- `dsh-session-book.mjs`：`DshSessionBook`（owner CAS + ledger，接真实 `Store`）；`runtime/drivers/dsh.mjs`：`DshLeaseTransport`（`V2:.../drivers/dsh.mjs:32,59,87,113,167`，`structuredFrames: true` 在 `:344`）+ `createDshDriver`（model info/select、`waitForDshTurn`、reducer）。
- `runtime/engine.mjs` 的 `SessionRuntime`（`_launch`/`_handshake`/`_processExited`/`_reconnect`；`V2:.../engine.mjs:409,431,890,929`）。
- `dsh-worker.mjs` 的 `DshWorkerPool`（账本优先的 `_leaseFor`、每轮 `setAuthority`、连接丢失 `book.lost`；`V2:.../dsh-worker.mjs:38,97,113,156,209`）+ `worker-executor.mjs`（`dshPool` 分支，`V2:.../worker-executor.mjs:454,572`）。
- daemon 语义的接线（runner 内镜像 `V2:.../daemon.mjs:290-316,500-520`）：`ensureDshClient()`（首次 start + 迁移/校验）、`onConnectionLost` 只自动重启一次、`createRuntimeFactories(..., { dshClient, dshClientReady, dshSessions })` 注入 `DshLeaseTransport`（`V2:.../runtime-factory.mjs:52`）、`WorkerExecutor` 传 `dshClient/sessionBook`。**注意：必须带真实 `Store`+`DshSessionBook`**，否则低估 v2 每轮账本开销（原型早期用内存 book；正式 harness 用真实 Store，并把“无账本”当单独诊断）。

**fake（且仅 fake 这些）：**

- DSH 子进程（stock server + `dsh-bridge` v4 + `dsh-plugin/index.mjs` sessions 插件 + 模型/工具）：`fakes/fake-dsh-v2.mjs`，由真实 `DshSessionClient` 用 `launch.bin` 包装器 spawn，通过 stdio JSON-RPC 实现：`superagent/hello`（bridge v4）、`initialize`、`ovsa/session/bind|authority|release|abandon`、`session/working-directory/get`、`session/resume`、`session/steer`、`session/wait`、`session/cancel`、`superagent/llm/model/info`、`superagent/session/model/select`、`session.event`/`session.status` 通知。语义与 v1 fake 共用 `fakes/backend.mjs`。
- **替代了什么**：与 v1 对称——DSH 内部插件/桥/会话运行时/模型/工具。**没有替代**：client/lease/book/transport/driver/engine/pool/executor 这些 daemon 侧真实代码与进程/stdio 边界。

### 1.4 对称性与“同一 fake DSH”的准确表述

- 两臂各自把 **DSH 进程内部**（内核+OVSA 插件/桥+模型+工具）换成 fake 脚本；**daemon 侧真实代码 + 进程/IPC 边界**全部保留。差别正是待测架构：v1 多一个每会话/每轮 channel Node 子进程 + daemon↔channel pipe + channel↔host loopback TCP（manager 中继、ticket）；v2 是 daemon↔单个共享 DSH 的 stdio（lease RPC、账本、authority 刷新、连接丢失恢复）。
- 线上协议不完全相同（v1：`{channel,method,frame}` 宿主包络 + bridge v2 方法；v2：纯 stdio JSON-RPC + bridge v4 方法），**但不能因此说“不是同一个 fake DSH”**：两侧 fake 都只做“同一会话状态机 + 同一 27 事件流 + 同一应答时序/字节”，各自只套一层薄适配（v1 host 包络 vs v2 bridge 方法）。会话事件载荷、prompt、任务、turn 数、`messageId`/`seq` 规则、零延迟一致。
- **不测**：真实 DSH 内核/插件 CPU、真实模型/工具延迟、真实发现/权限/凭据；结论只覆盖“daemon 侧适配层 + 进程/IPC/序列化/账本/调度”的框架开销。两臂都不含 v1 真 `plugin.mjs` 的 decorate 与 v2 真 sessions plugin 的 decorate，**对称省略**；报告必须声明这是下限/拓扑对比，不是端到端 turn 延迟。
- **真实模型**：只做 smoke，不进主矩阵、不作证据（v2 已有 `dsh-engine.e2e.test.mjs` 真实 0.3.0-rc.3 + `startFakeProvider`；v1 在真实 DSH 0.3.0 上未复测，见 §7-R5）。

### 1.5 v1 worker 的 0.3.0 `channel/close` 语义（必须显式建模）

- 上游 v1 worker 每轮结束发 `channel/close`（`UP:.../channel.mjs:55`）；在 0.3.0 seal 语义下等价于每轮封会话，下一轮 `session/resume` 会失败，v1 无法做“同任务多轮 resume”。
- fake 侧两档（`FAKE_V1_CLOSE=resume|seal`）：
  - `resume`（**主对比**，v1 设计意图/上游 host 插件语义）：`channel/close` 只结束 channel，session 可被下一轮 `session/resume` 恢复 → 两臂“同一任务多轮”可比，差异只落在拓扑/进程/握手/账本。
  - `seal`（**单独行，语义限制**）：`channel/close` 封会话；v1 worker 下一轮 resume 失败，按真实 0.3.0 只能新开会话或报错 → 记录为“语义能力差异”，不与 v2 warm turn 混作纯性能数字。
- 真实 0.3.0 上 v1 属于哪档**未取证**（架构文档 §2.2 的推断未在真 DSH 复测）；标 §7-R5，Phase 2 用真 DSH 冒烟确认。

---

## 2. 场景矩阵

| # | 场景 | 臂/变体 | 初始状态 | 操作 | 主测 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| S1 | `router/cold-start` | v1 / v2 | fresh runner + fresh dataDir | 从 t0 到 `runtime.start()` ready + 首 turn terminal | ready 分解（probe/host or client spawn/bind/channel spawn/stability/handshake/open）、first-turn wall、spawns、peak proc/RSS、tree CPU | v2 先 `ensureDshClient()` 再 `runtime.start()`（镜像 daemon boot）；v1 `start()` 内含 probe+host/channel+250 ms stability |
| S2 | `router/cold-session` | v1 / v2 | 共享后端已起（v1 新 channel；v2 新 lease） | 新建 router 会话（v1 新 channel+bind+new session；v2 lease bind+open）→ 首 turn | per-session 固定成本：channel spawn vs lease bind/open | 可在同 runner 内用第二个 engine/新 lease；或复用 S1 后重建 session |
| S3 | `router/warm-turn` | v1 / v2 | S2 后会话热 | 2 warmup + N=30 turn（同会话） | p50/p95 wall、tree CPU/turn、spawns=0、frames/bytes | v1 同一 channel 复用；v2 同 lease；**含 Nagle 诊断（§5/§7-R1）** |
| S4 | `worker/first-turn` | v1 / v2 | 共享后端已起（同 S2 后）；新 task | 新 task 第 1 turn | first-turn wall/tree CPU、spawns（v1 +1 channel，v2 0）、session 创建成本 | 两臂都用真实 `WorkerExecutor`（v1 无 pool；v2 带 dshClient/sessionBook/Store） |
| S5 | `worker/warm-turn` | v1 / v2 | 同 task 已 1 轮；2 warmup + N=30 | 同 task 连续轮（v1 每轮 resume+新 channel；v2 复用 lease+每轮 setAuthority） | **核心**：per-turn wall/CPU、spawns/turn（1 vs 0）、固定/每轮斜率、peak proc/RSS | 主行用 `v1-resume`；另加 `v1-seal` 行（S5b）单列 |
| S5b | `worker/warm-turn-seal` | v1(seal) | 同上 | `channel/close` 封会话 → 下一轮 resume 失败 | 失败率/新会话回退；仅说明语义限制 | 不作 lease 优势判据；可只 N=10 |
| S6 | `worker/concurrent-2` / `concurrent-4` | v1 / v2 | 共享后端已起；k 个 task 各 2 warmup + 8–10 turn，`Promise.all` 并发 | 同 S5 | peak 进程数（v1: k channel+host+runner；v2: runner+fake DSH）、peak RSS、p95 wall、总 tree CPU | v1 并发时 host 单进程多 channel；v2 单 DSH 多 lease（`setAuthority` 并发） |
| S7 | `restart/shared-backend-loss` | v1 / v2 | S3/S5 warm 后 | `SIGKILL` fake 宿主/DSH 进程 → 等下一 turn 成功；重复 5 次 | 注入→下一 turn terminal 的恢复时间（分解 1 s reconnect backoff 与重启/恢复）、成功率、spawns | v1 kill `host.child`（fake dsh 进程）；v2 kill `client.child`（fake DSH）；两臂 engine 都有 1 s base backoff（`UP:engine:16` / `V2:engine:17`） |
| S8 | `restart/transport-loss` | v1 / v2 | 同上 | v1 kill channel 子进程（router）或 channel 每轮本就退出（worker 无 transport 可杀）；v2 等价=client 丢失 | 同 S7 | 仅 router 对等；worker 的 v1 无“丢失的持久 transport”，用 S7 即可 |
| S9 | `restart/daemon-restart` | v1 / v2 | S3/S5 后停 runner（graceful stop 或 SIGKILL），新 runner 同 dataDir/任务记录 | 新进程 `start()`/`executor.start()` 从 task.native_session/ledger resume | 恢复时间、成功/失败、spawns | v1 resume 依赖 task.native_session；v2 依赖 `Store` ledger/task 投影 |
| S10 | `control/aa` | v1-vs-v1、v2-vs-v2（两次） | 同场景 | 同臂重复两轮 | 噪声底/CI 覆盖 | 用于判定“差异是否超过同臂噪声”；不进主表结论 |
| S11 | `control/null` | v1 / v2 | 同 S5，但 fake 回放最小事件（1 user + 1 assistant + turn/end） | N=30 | 纯 IPC/握手底噪、harness 自身 | 负控制；证明差异不是事件体量造成 |
| S12 | `wire/large-frame`（**单独，不混入主矩阵**） | v1 stock / v1+W1 / v2 | 单轮注入 2/4/12 MiB `session.event`，16 KiB chunk | 单独 benchmark | W1 O(n²) 与 v1 framer/jsonLines 成本 | 见 §6；不参与架构判据 |

- 每场景默认 `N≥30` measured turns（并发场景 4×10=40）；每 arm 先 2 warmup；每 round 独立 runner；每场景 5 rounds A/B 交错（§3）。
- 固定 vs 每轮：S1/S2/S4 为固定，S3/S5 为每轮；用 `warm = (T(N2)−T(N1))/(N2−N1)` 与 `cold` 对照，报告斜率与截距，避免只看首轮。
- 所有场景都报告**每轮事件/帧/字节数与输出哈希**，确认两臂同一工作量。

---

## 3. 指标与测量

### 3.1 指标定义

| 指标 | 定义 | 单位/口径 |
| --- | --- | --- |
| `turn.wall` | runner 内 `hrtime`：submit/start → terminal（成功或失败都记；失败单列） | ms；报 per-round median、p50、p95、mean |
| `turn.cpu.daemon` | runner 进程自身 `process.cpuUsage()` 每轮 delta | µs/turn；聚合 N 轮均值/中位 |
| `tree.cpu` | 整个 arm 进程树（runner+channel+host/DSH fake）user+system：`/usr/bin/time -v` 或 Python `resource.getrusage(RUSAGE_CHILDREN)` 包 runner；**要求 arm 正常 stop 并 wait 所有子进程**（否则 detached 子进程 CPU 丢失） | 每 run 总 CPU；除以 N 得 per-turn；cold 与 warm 分别报；报 `tree.cpu = runner + children` 差值 |
| `spawns` | 通过可注入 seam 精确计数（**不依赖 strace**）：v1 router channel=engine `options.spawn`、v1 host=`DshHost` 的 `spawnHost`、v1 worker channel=`WorkerExecutor.spawn`；v2 fake DSH=`DshSessionClient.spawnChild`；另由 fake 的 spawn 日志交叉校验；`--version` 探针单独计 | 次/turn、次/run、按角色（probe/channel/host/DSH） |
| `procs.peak` / `procs.idle` | `/proc/<pid>/stat` 的 ppid 树从 orchestrator（或 sampler 子进程）每 20–50 ms 采样 runner 后代；记录峰值进程数、warmup 后稳态进程数 | 个（runner 计入并单列） |
| `rss.peak` / `rss.idle` | 同一采样对树内各进程 `VmRSS` 求和；记录峰值之和与稳态值；另记 fake 进程自报 `process.memoryUsage().rss` | KB/MB；声明 RSS 含共享库页、非 PSS，仅作相对比较 |
| `start.*` | S1 打点：`t0`、`probe`、`host/DSH spawn`、`ready`、`first-turn`；v1 另记 `stability`（是否命中 250 ms） | ms |
| `recovery.*` | 注入时刻→下一 turn terminal 的 wall；分解“注入→进程重建开始”“backoff 等待”“握手/resume”“turn”；成功率 = 成功次数/注入次数 | ms、成功率 |
| `wire.frames` / `wire.bytes` | fake 侧（v1 host stdin/stdout、v2 DSH stdin/stdout）每轮收到/发出的 JSON 帧数与字节数；独立计数 pass（不在计时 run 里开 trace，避免扰动）；`OV_SUPERAGENT_RUNTIME_TRACE` 仅用于 daemon 侧对照 | 帧/turn、B/turn；v1 额外 loopback/中继流量按“host 边界×2 + bind/release 控制帧”统计并注明推导 |
| `parity` | 每轮事件序列哈希、assistant 文本、usage、session 复用/新建标记、错误数 | 必须两臂一致（除 S5b 语义行） |

- **不采单 turn 抖动**：CPU 用 N 轮聚合/均值；wall 报 N≥30 的中位与 p95。CPU 以 N 轮总量/斜率为准，jiffy/采样不可用于单轮。
- **不使用内存 fake 的 144.7x/2.61x/4.82x 作本设计输入/结果**；本设计结果全部来自上述真实进程拓扑 + fake DSH。

### 3.2 采样与统计

- **A/B 交错**：每 round 独立 runner；round 内顺序由种子随机/交替（v1→v2、v2→v1），共 R=5 rounds；同一场景两臂都在同一时间窗内完成，记录每 round 的 `loadavg`、开始/结束 UTC。
- **绑核**：`taskset -c 8-15` 启动 runner（子进程继承亲和性）；记录 CPU 型号与核列表；若被共享机占用/负载 >60，标注并考虑加轮。
- **bootstrap CI**：对 round 级配对差（v2−v1）做 percentile bootstrap（10k 重采样；R=5 时同时给 turn 级层次 bootstrap，按 round 聚类重采样）；报告差值、ratio 与 95% CI。样本数不足/CI 过宽时如实写“无结论”，不外推。
- **负控制**：`control/aa`（同臂两轮差）给出噪声底；`control/null` 给出最小工作量下的固定成本；若 A/A 差异 ≥ A/B 效应，判“无显著差异”。
- **原始输出**：`superagent/benchmark/dsh-phase1/results/<UTC-timestamp>/`：`meta.json`（revisions/dirty、Node/V8、CPU、loadavg、taskset、版本串、告警、seed、criterion 版本）、`raw/<scenario>.<arm>.r<k>.jsonl`（逐 turn 记录：t0、terminal、wall、cpu、spawns、事件哈希、frames/bytes）、`runs/<...>.log`、`report.md`；跑完自动做 parity 断言与最小样本检查；**raw 保留，不删异常点**（异常单独列出并标原因）。
- **负控制/环境检查**：期望 `S3` 两臂 spawns=0；`S5` v1 spawns/turn=1、v2=0；`S6` v1 peak procs ≥ k+2（runner+host+k channel，含 v1 router/worker）、v2 ≥2（runner+fake DSH）。这些确定性事实用来校验 harness 没走错路径。

---

## 4. 可执行落点

### 4.1 目录与文件（新增 `superagent/benchmark/dsh-phase1/`，不改产品/测试）

放在 v2 分支树 `superagent/benchmark/dsh-phase1/`（与现有 `benchmark/dsh-adapter/` 并列；只新增 benchmark 文件，不动 `packages/`）。

| 文件 | 估算 LOC | 内容 |
| --- | --- | --- |
| `README.md` | 80 | 范围/口径（框架开销、非模型延迟）、入口命令、已知 confound、判据指针、环境要求 |
| `prepare-v1-tree.sh` | 30 | `git archive origin/feat/vika superagent/managed-dsh.cjs superagent/dsh-versions.json superagent/packages/daemon | tar -x -C ${TMP}/ovsa-phase1-v1`；`ln -s <repo>/superagent/node_modules ...`（或 `cp -a`）；校验 `dsh-host/manager.mjs` 可 import；v1 文件不进产品树 |
| `fixtures/turn-events.json` + `fixtures.mjs` | 100 | 从 `test/fixtures/dsh-0.3.0-rc.1-turn.json` 固化本轮 27 事件（或运行时读取并复制）；重写 `sessionId/messageId/seq`；任务/prompt 集；事件哈希 |
| `fakes/backend.mjs` | 130 | 共用会话状态机：sessions、bind/attempt、open/resume、steer/prompt、wait 队列、事件回放、status、`channel/close`（resume/seal）、可选持久化会话文件、spawn/帧计数日志、`--version` 文本 |
| `fakes/fake-dsh-host-v1.mjs` | 140 | v1 宿主线协议薄适配：读 `{channel,method:'bind'|'release'|'frame'}`、写 `{channel,frame}`；`host/bound`；hello v2；working-dir/resume/steer/wait/close；转发 `backend` 事件 |
| `fakes/fake-dsh-v2.mjs` | 130 | v2 stdio JSON-RPC + bridge v4 薄适配：hello/initialize/ovsa session/*/stock session/*/model info/select；由 `test/fake-dsh.mjs` 的 session 半段裁剪而来 |
| `arms/common.mjs` | 110 | runner 公共：每 turn 计时、事件哈希、输出 JSONL、spawn 计数包装、fake 日志解析、`--version` 探针 |
| `arms/v1.mjs` | 160 | 真实 `DshHost` + 真实 `channel`（经 `dshHost(config).issue`）+ 真实 `createRuntimeFactories(...).dsh`/`SessionRuntime`（S1–S3/S5）或 `WorkerExecutor`（S4–S6）；`config.dshBin=fake-dsh-host-v1.mjs`；故障注入（kill host/channel）；Stop 清理 |
| `arms/v2.mjs` | 160 | 真实 `DshSessionClient` + `DshSessionBook` + `DshLeaseTransport`（经 `createRuntimeFactories` overrides）或 `WorkerExecutor({dshClient, sessionBook})`；镜像 daemon 的 `ensureDshClient`/`onConnectionLost` 重启一次；故障注入（kill client child）；Stop 清理 |
| `scenarios.mjs` | 150 | S1–S12 声明与参数（turns、warmup、concurrency、fault、variant） |
| `orchestrator.mjs` (+ `sampler.mjs` 可合并) | 230 | 每 round 启 runner（taskset）、A/B 交错、`/usr/bin/time -v` 或 Python rusage 包装、/proc 树采样、bootstrap CI、parity 检查、输出目录 |
| `run.mjs` | 100 | CLI：`--scenario`、`--rounds`、`--turns`、`--out`、`--seed`、`--taskset`、`--v1-tree`、`--variant`、`--quick` |
| `report.mjs` | 120 | 汇总 JSON→Markdown 表（含 CI、meta、负控制、判据勾选、限制声明） |
| **合计** | **~1,300–1,600** | 全部 benchmark 新增；0 产品/测试改动 |

**复用：**

- `superagent/benchmark/dsh-adapter/harness.mjs`：统计/环境元数据思路（bootstrap 需新增）；`fakes.mjs` 的 scripted answers 逻辑（但不要内存 fake 跑分路径）；`scenarios.mjs` 的 `engine/turn` 的 `Store`/ledger 接线参考。
- `superagent/packages/daemon/test/fake-dsh.mjs`：v2 fake 的桥方法/会话语义起点（739 行含 settings/credentials；benchmark 版只留 session 半段 + fixture 回放 + 持久化 + 日志）。
- `test/fake-executable.mjs` 的 `installNodeCommand`：生成 `dsh` 包装（v2 `launch.bin`；v1 用 `config.dshBin` 指向 fake `.mjs` 即可，`dshInvocation` 自动 `process.execPath`）。
- `test/dsh-client-fixture.mjs` 的 0700 私有目录/client 起法；`test/fixtures/dsh-0.3.0-rc.1-turn.json`；`test/dsh-engine.e2e.test.mjs`（Phase 2 smoke 模式）。
- 上游 `dsh-host/{manager,channel}.mjs`、`dsh-bridge/framer.mjs`、`runtime/drivers/dsh.mjs`、`runtime/engine.mjs`、`worker-executor.mjs`、`dsh-worker.mjs`：从 `/tmp` 的 `git archive` 树导入/执行；**绝不把上游 v1 文件拷进 v2 产品树**。
- v2 真实代码从当前 worktree/仓库导入（与 `dsh-adapter` 的 `../../packages/...` 做法一致）。

### 4.2 环境准备与入口

```sh
# 1) 一次性：导出 v1 对照树（不污染产品树）
bash superagent/benchmark/dsh-phase1/prepare-v1-tree.sh   # 默认 origin/feat/vika@78d4fef319 → /tmp/ovsa-phase1-v1

# 2) 最小拓扑版（P0）
node superagent/benchmark/dsh-phase1/run.mjs \
  --scenario router/cold-start,router/warm-turn,worker/first-turn,worker/warm-turn,restart/shared-backend-loss,control/aa \
  --rounds 5 --turns 30 --v1-tree /tmp/ovsa-phase1-v1 --out /tmp/phase1-p0

# 3) 完整版（P1：并发/变体/大帧单列）
node superagent/benchmark/dsh-phase1/run.mjs --scenario all --rounds 5 --turns 30 \
  --v1-tree /tmp/ovsa-phase1-v1 --out /tmp/phase1-full

# 4) 汇总
node superagent/benchmark/dsh-phase1/report.mjs --in /tmp/phase1-full --out /tmp/phase1-full/report.md
```

- 依赖：Node v24.22.1、`taskset`、`/usr/bin/time` 或 python3（任选其一做 rusage 包装）；无需真实 `dsh`/网络/模型；`strace`/cgroup 不需要（见 §7-R12）。
- 临时目录：每次 run `mkdtemp` + chmod 0700；`dataDir/dsh`、`run` 子目录必须 0700（v2 `assertPrivateDirectory` 会拒绝 755；原型踩坑）。
- v1 树 node_modules：实测 `symlink superagent/node_modules` 即可跑通 manager/channel/driver/engine/WorkerExecutor（v1 这条链只用内置模块 + 相对导入；若正式跑遇到版本差异，`prepare-v1-tree.sh` 退化为 `cp -a` 或 `npm ci --offline` 并记录）。
- 运行资产：`meta.json` 记录 v1/v2 commit、dirty、Node/V8、CPU、loadavg、taskset、fake 版本串、`--version` 告警、seed、`pre-registered criteria` 版本。

### 4.3 分阶段与工作量（对照 task-23 的 2.5–4 人日）

| 阶段 | 内容 | 人日 | 机时 |
| --- | --- | --- | --- |
| **P0 最小拓扑版** | 导出/接线两臂；fake host v1 + fake dsh v2（共享 backend/fixture）；S1/S3/S4/S5/S7/control-AA；真实 Store/book；spawn/进程/RSS 采样；tree CPU（rusage）；bootstrap CI；报告模板 | **1.5–2.5** | 0.5–1 h |
| **P1 完整版** | S2/S5b/S6/S8/S9/S10/S11；`v1+nodelay`、`v1+W1`、`v2-W2off` 诊断变体；S12 大帧单列；R=5–7 轮；报告与判据核对 | **1.5–2.5** | 0.5–1 h |
| **合计** | | **3–5 人日** | **1–2 h**（共享机高负载 ×2） |

- task-23 原估 2.5–4 人日（无 v1 臂实机）。新增 v1 臂的增量主要是 `fake-dsh-host-v1.mjs`（host 线协议 + plugin 语义）、v1 engine/WorkerExecutor 接线、两档 `channel/close` 语义、恢复注入；但原估里 v1 fake host + 运行/校验也要 0.5–1 人日，故上调到 **3–5 人日**（+0.5–1 天诊断/语义变体与统计复核）。
- 原型实测：单场景每 turn v1 worker ~0.17 s、v2 ~0.002–0.01 s；30 turns × 5 rounds × 两臂 ≈ 1–2 分钟/场景；恢复场景每次 ~1.5 s × 5 次 ≈ 10 s；P0 实测预计 10–20 分钟机时；P1 + 大帧/并发/诊断约 30–60 分钟；共享机 load 高时 ×2。
- 原型脚本已清理（`/tmp/phase1-proto` 删除），不依赖原型产物；`/tmp` 原型结果仅作可行性证据（§8）。

---

## 5. 预注册判据（先定后跑，禁止事后挑指标）

### 5.1 指标优先级（预注册顺序）

1. **Primary**：
   - P-A `worker/warm-turn`（S5, v1-resume）：per-turn wall（中位）与 tree CPU/turn；spawns/turn；S6 并发 4 的 peak procs 与 peak RSS。
   - P-B `router/warm-turn`（S3）：per-turn wall 与 tree CPU/turn。
   - P-C 冷启动（S1）：`ready` 与 first-turn wall/tree CPU（分解 probe/stability/channel/spawn）。
   - P-D 恢复（S7/S8）：恢复时间与成功率。
2. **Secondary**：并发 p95 wall、S6 总 tree CPU、S9 daemon 重启恢复、frames/bytes、ledger（v2 带 Store vs 无 Store 诊断）。
3. **Exploratory**：S12 大帧、W1/W2 消融、人工延迟敏感性、最小事件流。

所有进入 P-A..P-D 的场景与指标**无论结果好坏全部报告**；不得只报显著项。

### 5.2 支持“native lease 架构在框架开销上优于 channel”

至少同时满足（且**诊断变体下仍成立**才可归因架构）：

- **worker warm（核心）**：v2 中位 wall 比 v1 低 ≥20% 且 tree CPU/turn 低 ≥20%，配对 bootstrap 95% CI 排除 0（≥4/5 rounds 方向一致）；且 v1 spawns/turn ≥1、v2 = 0；且 `v1+nodelay` 诊断格中该差异仍成立（worker 以进程 spawn 为主，Nagle 影响有限）。
- **并发/资源**：S6 并发 4 时 v2 peak procs 比 v1 少 ≥3（确定性：v1 ≥ 4 channel+host+runner，v2 = runner+fake DSH，容差见 §7-R12 采样），peak RSS 低 ≥20% 且 CI 排除 0；p95 wall 不劣于 v1。
- **冷启动**：v2 `ready`+first-turn 中位比 v1 低 ≥20% 且 CI 排除 0；分解显示差异不是仅来自 probe 或 250 ms stability（若只在包含 stability 时显著，须写明是 v1 engine 策略/稳定性窗口，不是 channel 拓扑本身）。
- **恢复**：v2 成功率 ≥ v1 且恢复时间不劣（CI 比值上界 ≤1.2 或差 ≤+100 ms，取较宽者）；若 v2 更快则支持。
- **router warm**：若 v2 比 v1 stock 低 ≥20% 但 `v1+nodelay` 诊断后差异消失，则**不得**据此声称 lease 架构优势，报告为“Nagle/TCP 选项伪影”；只有 `v1+nodelay` 下仍低 ≥20% 且 CI 排除 0 才计入支持。

### 5.3 视为“无显著差异”

- 配对差 bootstrap 95% CI 含 0，或 |中位差| 小于实际阈值（wall：<10% 且 <1 ms；CPU：<20%；RSS：<10%；恢复：<10% 且 <50 ms）——以较宽者为准。
- 预期（来自原型，仅作先验）：router warm 在 `v1+nodelay` 下约 1–2 ms 量级，可能与 v2 ~2 ms **无显著差异**；若如此，结论为“router 热轮框架开销无差异，架构选择应看会话归属/协议/恢复/能力（非性能）”。不拿 stock v1 的 ~44 ms 当 lease 优势。

### 5.4 对 v2 不利/持平的诚实报告

- 若并发下 v2 的共享进程争用使 p95 更差、lease RPC/`setAuthority` 使 warm 更慢、或恢复比 v1 慢：CI 排除 0 时明确写“native lease 在该指标不优/更差”，不撤回预注册指标。
- 若所有指标持平：写“框架开销无可辨差异；性能不构成迁移/保留理由”，架构讨论回到语义/边界。
- 若 v1 在某些场景更快（例如 v1 router 无 lease RPC）：如实列出并解释。

### 5.5 不可声称 / 非合并前置

- **性能不作合并前置条件**：Phase 1 只作 RFC 架构讨论证据；W1 可独立先合；v2 是否默认/兜底由语义/边界（schema、Step 1/2、dsh-host 默认）决定，不由本基准 gate。
- 不得把结果写成“真实 turn 延迟/用户感知提速”；每张表标题须含“fake DSH 框架开销，不含模型/工具/真实 DSH 业务逻辑”。
- 不得用本设计数字覆盖/替代 `dsh-rfc9663-perf.md` 的诚实口径；内存 fake 的 144.7x/2.61x/4.82x 不进入两臂对比结论。
- 不得把 `v1-seal` 的失败当 v1 性能数字；它是语义限制。
- 任何偏离预注册（删场景、改指标、挑轮次、去异常）必须显式写在报告开头；否则视为无效。

---

## 6. 与 W1/W2 的关系

- **W1（共享 peer O(n²) 读帧器）独立先合**：v1 router 的 driver peer 用同源 `JsonRpcPeer._readLines`（`UP:.../jsonrpc-peer.mjs:153-164` 的 `this.text += chunk; slice`），确受 O(n²) 影响；v1 worker channel 的 peer 整帧单 chunk 不受；v1 另有 framer/`jsonLines` 超线性（`dsh-rfc9663-perf.md` §5.3）。
  - 主矩阵（S1–S9）每轮 ~35 KB、单帧小，W1 影响可忽略；**S12 大帧单列**，不混入 S1–S9。
  - 公平性处理：v2 final 已含 W1+W2；v1 上游未含。主对比报告 **stock v1 vs 已合入 W1 的 v2**（如实反映当前两树）；同时跑诊断格 `v1+W1`（仅把 W1 的 `_readLines` 修复移植到 `/tmp` 导出树，单独记录 patch）以确认正常帧下 W1 不改变结论；同时跑 `v1+nodelay` 以剥离 Nagle 伪影。**推荐最终报告呈现 2×2 网格**：`v1-stock`、`v1+nodelay`、`v1+W1(+nodelay)`、`v2`（另加 `v2-W2off`），让读者区分“W1/W2/ TCP 选项/架构”四类贡献。
- **W2（结构化 seam）v2-only**：`structuredFrames: true` 写死在 v2 driver（`V2:.../drivers/dsh.mjs:344`），engine 据此设置 `transport.structured`（`V2:.../engine.mjs:431`）；v1 无同进程对象交接，跨进程多跳编码仍在，不能声称“W2 两边受益”。
  - v2 主行 = as-shipped（W2 on）；另加 **v2-W2off 诊断**：仅在 harness 层包装 transport（`_emit` 改回文本 JSON + `receive(chunk)` 单参；driver 的 `structuredFrames` 以基准专属 wrapper 置 false；不改产品代码），单列其与 W2-on 的差值，作为“v2 自身线缆优化”的独立证据（与 `dsh-adapter` 的 2.61x/0.5 ms microbench 分开，后者是纯内存）。
- **引用**：`dsh-rfc9663-perf.md` §4（Phase 1 初稿、4.8 判读）、§5（W1/W2 边界与 v1 收益评估）；`dsh-rfc9663-boundary.md`（稳定协议边界与 Step 1/2，不作为本基准输入）；`dsh-architecture-v2-vs-upstream.md` §2.2（0.3.0 seal 语义，未在真 DSH 复测）。不重复审计内容。

---

## 7. 公平性风险、未取证与不可行点

| # | 风险/限制 | 证据/原型 | 影响 | 对策/预注册 |
| --- | --- | --- | --- | --- |
| R1 | **stock v1 loopback Nagle/delayed-ACK ~40 ms/轮** | 原型：v1 router warm stock 44–48 ms；仅在 manager `accept` 加 `socket.setNoDelay(true)`（诊断，不改产品树）降到 1–5 ms（中位 ~1.4）；worker 175→107–130 ms | 若只报 stock，v2 warm 看起来快 20×，实为 TCP 选项伪影；维护者会质疑不公 | 预注册双报：主表 stock 值 + 分解行 `v1+nodelay`；router 架构优势必须在该诊断下仍成立（§5.2）；建议报告顺带提 W4（一行 `setNoDelay`）可独立修 v1 wire |
| R2 | v1 worker 每轮新 channel（Node 启动+模块加载 ≈ 100 ms+）是真实架构固定成本 | 原型：v1 worker 5 轮→5 spawns；turn2+ ~165–175 ms（`nodelay` 后 ~110–130）；v2 worker warm ~1.5–8 ms、0 spawn | 这是核心效应，勿与 Nagle 混淆；也是 v1 真实成本 | 主判据 P-A；spawn 计数确定性校验；`v1+nodelay` 下仍应显著 |
| R3 | v1 `startStabilityMs=250`（`UP:engine:14,167`）vs v2 lease transport 无稳定性等待；v1 engine start ~510–570 ms，v2 client.start ~55–70 ms + runtime.start ~99 ms | 原型打点 | 冷启动差异部分来自 engine 策略，非 channel 拓扑 | S1 分解报告 probe/host spawn/channel spawn/stability/handshake；增加 `v1 startStabilityMs=0` 诊断（engine 构造选项，不改产品）来分离；结论按 §5.2 |
| R4 | 两臂 DSH 内部插件/桥均 fake；v1 `plugin.mjs` 因需 DSH 运行时不可加载 | `UP:.../plugin.mjs:9-17`；原型用 host 线协议 fake | 不测 v1 真 plugin 的 decorate/MCP/preset 成本，也不测 v2 真 sessions plugin；对称省略 | 每张表声明“框架开销下限/拓扑对比”；Phase 2 可选真实 DSH + fake provider smoke（v2 已有 e2e；v1 兼容性未取证） |
| R5 | 0.3.0 `channel/close` seal 语义：v1 worker 在真 0.3.0 下可能无法跨轮 resume（未取证） | 架构文档 §2.2 推断；上游 #9584 自述 host 在 rc.4“unchanged” | 决定 v1 worker warm 是否可比 | 主对比 `v1-resume`（上游设计意图）；`v1-seal` 单列；Phase 2 真 DSH 冒烟确认；**不把 seal 失败当性能数字** |
| R6 | W1/W2/TCP 选项混杂 | 见 §6 | 归因错误 | 2×2 诊断格；W1 大帧单列；W2-off 仅 harness 包装；主判据要求诊断格成立 |
| R7 | fake 零延迟放大固定成本；真实模型轮里 ~40 ms 或 channel spawn 占比不同 | 设计性质 | 结果不能外推用户端到端 | 标题/摘要强制口径；可选 `FAKE_DSH_TURN_DELAY_MS` 敏感性行单列、不进主判据 |
| R8 | 共享机 load 25–40、噪声大；v1 warm 对 Nagle 极敏感 | 原型时 loadavg 25–40；v1 stock 44–48 ms 稳定但 worker spawn 有抖动 | CI 过宽/偶发离群 | A/B 交错、R=5、绑核、A/A 负控制、bootstrap、原始数据保留、记录 loadavg；异常单列不删 |
| R9 | 两臂 fake 协议适配器不同（host 包络 vs stdio bridge v4），近似程度不一 | 设计 | fake 自身成本不等 | 共用 `backend.mjs`；两适配器只做最小分帧/方法映射；记录 fake 自报 CPU/RSS 与 frames/bytes；主指标另报“daemon 侧 CPU（runner 自报）+ 真实 channel”口径，tree CPU 与 fake 成本对照 |
| R10 | v2 账本：若不接真实 Store 会低估 v2 每轮成本 | 原型早期内存 book；`V2:dsh-worker:113-154` 每轮 claim/publish | 偏向 v2 | 正式 harness 用真实 `Store`（SQLite）+ `DshSessionBook`；另跑“无 Store 诊断”分离账本开销；v1 engine 也带真实 Store ledger，对称 |
| R11 | 恢复语义/backoff 不一致：两臂 engine 重连 1 s；v2 daemon 只自动重启 client 一次；v1 host 下次 bind 自动重启 | `V2:daemon.mjs:500-510`；`V2:engine.mjs:929`；`UP:engine.mjs:16,801-820`；原型 v1 host 恢复 ~1.5 s、channel 恢复 ~1.4 s、v2 client 恢复 ~1.0 s | 恢复时间受 backoff 主导 | harness 镜像 daemon 的“一次重启”；报告分解 backoff/重启/恢复；S7/S8/S9 区分故障类；故障注入点写死在场景定义 |
| R12 | 测量工具限制：cgroup 只读、无 strace/perf；RUSAGE_CHILDREN 只统计被 wait 的子进程；/proc 采样 20–50 ms 可能漏短峰；RSS 求和含共享页 | 本机实测（§8） | CPU/RSS 口径误差 | spawn 用注入 seam 精确计数 + fake 日志；CPU 用 rusage 包 runner 并确保优雅 stop/wait（原型验证嵌套与 detached 均计入）；RSS 报采样峰值+稳态并声明局限；v1 channel 存活 ≥100 ms 可被 20 ms 采样捕获 |
| R13 | 首轮 JIT/GC、Node 模块加载、SQLite 首次建表污染 | 设计 | 首轮偏慢 | 2 warmup + 报 warm 中位；cold 与 warm 分开；raw 保留首轮 |
| R14 | 版本串告警差异（rc.4：v1 tested / v2 untested warn） | 设计 | 仅一条日志 | 两臂同串，记录告警，断言不影响结果 |
| R15 | 真实 DSH / 真实模型未验证；v1 真 plugin 在 0.3.0 行为未取证 | 本机有 DSH 0.3.0-rc.3，但 Phase 1 不依赖 | 结论边界 | 明确 Phase 1 = fake-DSH 框架对比；Phase 2 可选（1–2 人日）；真实模型只 smoke |
| R16 | 两臂测试 harness 本身代码量/行为不同（v1 runner 手写 engine 接线 vs v2 daemon 镜像） | 原型 | 引入 harness 自身偏差 | 同一 orchestrator + 同一采样/统计；两臂 runner 代码评审；harness 自身 CPU 另报；`control/null` 量底噪 |

**未取证/不可行点**：
- v1 `plugin.mjs` 在 fake 环境**不可加载**（需 DSH 运行时 ctx 与 `@deepseek-ai/dsh-sdk-app` 等）；只能 fake 到 host 协议层。
- v1 真 DSH 0.3.0 下的 `channel/close` seal 行为、v1 resume 可行性、真实 host plugin 成本：未取证（Phase 2）。
- `strace`/`perf`/cgroup 不可用（本机）；若换机可用，可把 spawn/RSS 作为交叉校验，不进主判据。
- 真实模型/工具/网络不测（按题设）。
- 两臂的 DSH 内部（bridge/sessions plugin/stock server/模型）均不测；不能外推 DSH 侧插件性能。

---

## 8. 原型可行性验证记录（`/tmp`，2026-12-22 08:20–08:45 UTC，已清理）

**目的**：证明“带 v1 对照臂”的两臂确实可执行、找出公平性陷阱、校准工作量；**单次原型数字不是基准结果**（共享机 loadavg 25–40，无 A/B，无统计）。脚本均在 `/tmp/phase1-proto`，已删除。

| 验证项 | 做法 | 原型观察（单次/小样本，仅可行性） |
| --- | --- | --- |
| v1 导出可运行 | `git archive origin/feat/vika superagent/{managed-dsh.cjs,dsh-versions.json,packages/daemon}` → `/tmp`；symlink node_modules；真实 `DshHost` 用 `dshBin=fake-dsh-host-v1.mjs` 经 `dshCommand` spawn | 真实 `DshHost`+`issue`+`accept`+`channel.mjs`+`DshBridgeFramer` 全链路跑通；manager 正确写 ticket、bind、转发帧、3 s idle 回收 |
| v1 router | 真实 `DshHost`+`createDshDriver`；后改为真实 `createRuntimeFactories().dsh` + `SessionRuntime` + 真实 `Store` | connect+open ~156–187 ms；**stock warm 44–48 ms/turn**；`manager.accept` 加 `setNoDelay(true)` 诊断后 warm 1–5 ms；engine start ~510–570 ms（含 probe+host+channel+250 ms stability） |
| v1 worker | 真实 `WorkerExecutor` + `dshWorkerCommand`/`dshWorkerReader` + 真实 channel；`spawn` 包装计数 | turn1 ~240 ms（含 host 首次 spawn）；turn2+ ~165–175 ms；5 turns→**5 channel spawns**；`nodelay` 诊断后 warm ~107–140 ms；并发 4×3 turn 总 ~670 ms、12 channel spawns；channel RSS ~55 MB、fake host ~47 MB |
| v1 恢复 | kill fake host（router）；kill channel（router） | host loss→下轮成功 ~1.5 s；channel loss ~1.4 s（含 1 s reconnect backoff） |
| v2 router | 真实 `DshSessionClient`+`SessionLease`+`DshLeaseTransport`+`SessionRuntime`+真实 `Store`；fake-dsh 由 `installNodeCommand` 生成 `dsh` 包装 | `client.start()` ~55–70 ms；`runtime.start()` ~99 ms（`config.dshBin` 指向 fake 时；未配时真实 `dsh --version` 探针使 ~240 ms）；turn1 ~10–19 ms；warm ~2–2.5 ms |
| v2 worker | 真实 `WorkerExecutor({dshClient,sessionBook,store})`；另用 `DshWorkerPool` 直连 | WorkerExecutor：49/8/5 ms；**fake DSH spawn 共 1 次**；pool 直连 turn1 ~11 ms、warm 1.5–2 ms；并发 2 总 18.8 ms、并发 4 总 11.8 ms（受 warm 顺序影响，仅说明可跑） |
| v2 恢复/回收 | kill fake DSH → 按 daemon 语义 `onConnectionLost→client.start()` 一次；2 个 sealed lease 触发空闲回收 | 恢复 ~1.0 s（含 1 s backoff）；回收后 pid 变化、state running |
| fake DSH 探测 | `dsh --version` 走 fake 包装 | ~55–65 ms/次（两臂 cold 都含一次，必须同报/同扣） |
| 测量可行性 | Python `resource.getrusage(RUSAGE_CHILDREN)` 包 runner；嵌套/detached 子进程 CPU 计入（实测 node 嵌套 0.44 s user 覆盖 300 ms 燃烧+启动）；/proc 树采样脚本可用；cgroup 建目录被拒 | 方案可行；注意必须 wait 子进程 |
| 工具/权限 | `which`/`ls -ld` | 有 `taskset`、`pidstat`、`ps`、`/usr/bin/time`；无 `strace`/`perf`；`/sys/fs/cgroup` 只读、无 systemd user bus；uid 1027 |

原型暴露的、已写入设计的关键点：Nagle 伪影（R1，最重要）、v1 worker 每轮 spawn（R2）、v1 stability 250 ms（R3）、0700 私有目录（v2 assertPrivateDirectory）、`config.dshBin` 对 `--version` 探针的影响、`dshHost(config)` 单例必须与 harness 共用（否则 driver 会自建第二个 host）、`WorkerExecutor` 必须接真实 `Store`（R10）。

---

## 9. 需 lead / 维护者拍板的点

1. **主对比口径（最要紧）**：报告采用 2×2 诊断网格——`v1-stock`、`v1+TCP_NODELAY`、`v1+W1(+NODELAY)`、`v2 as-shipped`（+`v2-W2off`）；“架构优势”判据要求归一化格仍成立（§5.2），stock 格如实展示。是否同意？（备选：只报 stock，结论会更有利于 v2 但有 R1 伪影风险。）
2. **v1 固定版本**：`origin/feat/vika @ 78d4fef319`（当前；wire 相关文件与 `cf67c9ada` 相同）。是否以 `78d4fef319` 为准并在报告中注明明细相同？
3. **fake 版本串**：`0.3.0-rc.4`（v1 tested、v2 告警）vs `0.3.0-rc.3`（v2 tested、v1 告警）——二选一或接受两者都跑一次对照；建议 rc.4。
4. **W2-off 仅 harness 层包装**（不改产品代码）与 **W1 移植到 `/tmp` v1 导出树**（不改上游仓库）是否可接受为“诊断格”？
5. **v1-seal 行**是否纳入 P1（建议纳入，仅 N=10，单列语义限制）；Phase 2 真 DSH 冒烟（v1 0.3.0 兼容性/真实 host plugin）是否排期（可选 1–2 人日）？
6. **落点与排期**：benchmark 目录 `superagent/benchmark/dsh-phase1/` 新增在 `feat/ovsa-dsh-v2-final`（只新增 benchmark 文件）还是单独分支？P0（1.5–2.5 人日）先落、P1 补齐；总 3–5 人日、1–2 机时。与 W1 独立先合并行是否可行？
7. **性能定位**：确认本基准只作 RFC 架构讨论证据、不作合并前置；即使结果对 v2 不利（如 router warm 在归一化后无差异、并发尾延迟更差）也按预注册如实写入 RFC 回复。
