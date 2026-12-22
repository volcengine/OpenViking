# v2 DSH 属性测试报告（feat/ovsa-dsh-v2-props）

- 工作目录：`/home/bennett/data/github/OpenViking-vika/.agents/worktrees/dsh-props`
- 基线：`fe4229372`（“let the scheduler gate DSH worker concurrency”，父 `e8714b1b0`）
- 分支：`feat/ovsa-dsh-v2-props`（未 push）
- 交付：10 个属性测试文件（29 条属性）+ 共享生成器 + 反向检查脚本 + 本报告；**不改产品源码**
- 运行方式：`cd superagent && node --test packages/daemon/test/dsh-property-*.test.mjs`
  （`package.json` 的 `npm test` glob 为 `packages/daemon/test/*.test.mjs`，新文件自动被拾取，无需改脚本）

## 1. 方法

- 只用 `node:test`；生成器自写（`test/fixtures/dsh-property-gen.mjs`，mulberry32），确定性 seed、无新依赖。
- 每个属性由 `checkProperty({ name, seed, runs, gen, check, shrink })` 驱动：
  - 每个 case 的 seed 由 base seed 派生；失败信息固定包含 `seed=...` 与 `minimal counterexample: {...}`；
  - `shrink` 用删步骤/简化字段的方式贪心最小化反例，最小化过程本身也重跑同一不变量；
  - `check` 每个 case 建全新世界（内存 sqlite / 新临时目录 / 新 fake client），不共享可变状态。
- **不启动真实 dsh**。驱动的是真实产品模块：`dsh-client.mjs`、`dsh-session-book.mjs`、`dsh-worker.mjs`、`store.mjs`、`dsh-turn.mjs`、`dsh-plugin/index.mjs`、`runtime/drivers/dsh.mjs`、`runtime/engine.mjs`、`runtime/telemetry.mjs`、`tasks.mjs`、`dsh-settings-api.mjs`、`dsh-runtime.mjs`、`dsh-contract.mjs`、`managed-dsh.cjs`、`console/src/downloader/dsh.mjs`、`scripts/dsh-check-bin.mjs`。外部进程一律 fake（fake client / fake lease / scripted driver / 临时 fake dsh 版本脚本 / 一次性 connector fixture）。
- 目标 `node --test` 单文件 <5s，实测见 §5（最慢 `dsh-property-restart.test.mjs` ≈4.5s，其余 ≤1.5s）。

## 2. bug → 属性映射（12 类必覆盖 + 44 提交里的其余修复）

状态全部为 PASS（测试与反向检查均通过）。

| # | 修复提交 | bug（修复前） | 属性（不变量） | 测试文件 / 属性名 |
|---|---|---|---|---|
| 1 | `4af797f9f` | 失败的 create/resume 留下 bind 占位，重试永远 “already bound”；bind 超时后无法确认是否已 apply | 只要 bind 可能已 apply（成功或超时）、进程仍在、失败不是 connection lost，就必须恰好发一次 abandon（带同一 attempt）；被拒 bind 不 abandon；connection lost 不 abandon；失败 lease 不残留；release 失败 lease 补一次 abandon；只有超时 bind 会以同 attempt 重试 | `dsh-property-core.test.mjs` / bind rollback |
| 2 | `459c4f0c8` / `f8def060f` | 旧轮次 publish/clear/advance 能覆盖新轮次写下的 session（无 owner CAS） | 任意 claim/publish/clear/advance/mark 序列：只有当前 owner 写入成功；stale owner 全返回 false 且行不变；generation 每次 claim +1；`created` 仅建行时为 true | `dsh-property-core.test.mjs` / ledger owner compare-and-set |
| 3 | `1b75bde2c` | 复用 worker session 从第 2 轮起仍带上一轮已吊销 authority | 任意 token 序列：每个 prompt 携带本轮 token；token 变化时恰有一次 `setAuthority` 且在本轮 prompt 前；token 不变不重发；lease 只 1 个、成功轮不 release | `dsh-property-core.test.mjs` / authority refresh per turn |
| 4 | `d89b2d0ee` | worker session 建在共享进程 cwd，不在 task workdir | 任意 workdir：`dshWorkerSpec.cwd === path.resolve(task.workdir)`；plugin 把 session 移入 spec.cwd，且先于 skill/prompt/tool 注册；无 workingDirectory 服务时拒绝 decorate | `dsh-property-plugin.test.mjs` / worker cwd |
| 5 | `459c4f0c8` / `d1aad6864` / `f8def060f` | 缺失 session 当普通失败：不清 ledger、不返回 sessionLost；或反过来任何失败都清 checkpoint | 任意 resume 错误：命中 session-lost 词表 → `sessionLost:true`、ledger 清空、lease 关闭、下一轮开新 session；非命中 → checkpoint 保留、下一轮 resume 原 id；pre-ledger 的“未跑过 claim”不留空行遮 projection | `dsh-property-core.test.mjs` / missing session sessionLost |
| 6 | `5fc7aa323` / `b745777aa` / `5ad134f33` | max-tokens 截断不向上传播；failed/cancelled 被误标 truncated | 任意 turn 事件序列：truncated iff 终态 max-tokens；error/cancelled 永不 truncated；max-tokens 的 error 为 null；cancelled 无 failure；usage cache 子集按 addInputUsage 逐轮失效（任一步没报 cache read 则整轮不可知） | `dsh-property-core.test.mjs` / turn truncation |
| 7 | `c289a297b` / `d1aad6864` / `48aff86c4` / `e9a25bb3a` | 崩溃窗口旧 projection 复活；空 ledger 不权威；router 重启后不能 publish/accept/demote；仅写 meta 的降级不 reconcile | 任意 turn 结果序列：resume 目标恒等于 book 的答案（空行 → 开新 session，绝不 resume 旧 projection；pre-ledger 才有 projection）；重启后新 generation 能 publish/accept/demote，旧 token 不能写回；meta-only 降级 reopen 时 reconcile；forgetTask 后 generation 归零 | `dsh-property-ledger.test.mjs`（pre-ledger checkpoint across failures / router boot re-own and downgrade reconcile / forgetTask retirement） |
| 8 | `4af797f9f` | DSH 崩溃时 settings endpoint 被关闭/不重建 | 同一 client 复用同一 endpoint；client 替换时关旧开新；并发 ensure 只起一个 server；连接丢失期间 endpoint 文件仍在；死 pid/坏文档/错 token 视为不存在；token 不匹配不删 endpoint | `dsh-property-settings.test.mjs` / settings endpoint lifetime、settings endpoint concurrency and discovery |
| 9 | `3fefbd64e` / `2f88c9524` | 版本门过窄只认精确 tested 版本；或过宽接受更老；版本文本吃 Chromium 尾巴 | 随机 semver：接受 iff compare ≥ 0.3.0-rc.1；无上限；tested 外但 ≥min 只 warn；非法版本拒绝；compare 满足全序（与独立 semver 参考实现一致、反对称、传递）；`dshVersionText` 只抽独立 0.x 版本，不吃 `Chrome/130.x` | `dsh-property-version.test.mjs` / version gate、malformed version text |
| 10 | `5cbb0441d` / `fe4229372` | 默认 6 并发挤掉调度器；上限口径混乱；排队/准入泄漏 | 新口径：absent/0/负/非整数 → Infinity，正数 → min(n,16)；随机 limit+任务数：running ≤ 有效上限、running+queued==总数、Infinity 时全并发、所有 turn 恰好跑一次、stop 释放槽位不泄漏等待者 | `dsh-property-worker.test.mjs` / worker concurrency and queue、worker stop releases admission |
| 11 | `9e7dc3875`（daemon） | 连接丢失后无限重启或永不恢复 | 任意丢失序列：只有第一次触发一次 restart（`dshRestarts=1`，client.start 恰好多 1 次）；后续不重启；shuttingDown 不重启；重启期间 settings endpoint 仍发布；lost process 的 router registry entry 被丢弃且不 release | `dsh-property-restart.test.mjs` / connection lost restart once、router registry on loss |
| 12 | `0cdd057ab`（v2 驱动沿用） | 其它 session 的 frame 混入当前 turn（文本/usage/turn-end 串台） | 任意 sessionId 随机 frame 流：只有 attached sessionId 的 frame 影响 root turn；foreign text/usage/tool 不达 host；foreign turn/end 不能让 root 以 completed 结束（无 root 终态则 missing terminal event）；绝无 fatal | `dsh-property-driver.test.mjs` / sessionId filter |
| 13 | `f8def060f` / `d1aad6864` | transient resume/open 失败把 checkpoint 永久清掉；pre-ledger 任务被空行遮住 | 随机 turn 结果（success/transient/sessionLost/connectionLost/stopped）：resume 目标恒为最后成功 publish 或 pre-ledger projection；只有 sessionLost 清行；stopped 不清；失败只清自己的 claim | `dsh-property-ledger.test.mjs` / pre-ledger checkpoint across failures（同 #7） |
| 14 | `c2c6dc30b` | plugin 注册工具时丢 MCP tools/list 的 `timeoutMs` | 任意工具列表：注册定义带 `timeoutMs` 当且仅当源工具带；其余字段原样；调用仍走同一 MCP closure | `dsh-property-plugin.test.mjs` / authority and tool budget |
| 15 | `387e5cc1e` | lease transport 丢请求 deadline，长模型步被当连接丢失 | 任意 timeout（含 Infinity/0）：`write(text, timeoutMs)` 原样到 `lease.request`；request/notification 都保留；`session/wait` 用 Infinity、steer/model-select 用 control timeout | `dsh-property-driver.test.mjs` / deadline through the lease transport |
| 16 | `1cc50bed4` | OVSA authority/task 输入经 env 泄漏进 DSH 进程（`PERSONAL_AGENT_*` 未剥掉） | 任意 env：输出无 `PERSONAL_AGENT_*`/继承 `DSH_*`，只保留 sanitizer 固定的 4 个 DSH 键；DSH_HOME/AGENTS 在 dataDir 下；PATH 首项是 node 目录且只出现一次；host 的 secret 值不出现在输出 | `dsh-property-version.test.mjs` / private DSH environment |
| 17 | `1904b1777` | 恢复没有 preset 记录的 session 被当普通 mismatch 或错误修复 | resume：recorded 为 null 或与 role 不匹配必须拒绝且不 select；fresh：不匹配才 select 期望 preset；缺 working directory 时拒绝 decorate 且不注册工具 | `dsh-property-plugin.test.mjs` / resume preset refusal、worker cwd |
| 18 | `69919ea9e` / `71c3f5ad7` / `e85aa8aed` | 固定目录旧版本让 install 永远失败；interrupted swap 留 `node_modules.replaced-*`；运行中宿主导致 rename EBUSY 只报裸 errno | 任意布局：fixed 匹配 → fixed；fixed stale/incomplete + versioned 匹配 → versioned；都不行才报错；install 成功后 fixed 只剩目标版本、无 replaced 备份、lock/stage 清理；EBUSY 给“Stop the instances…”提示且旧树不动；其它失败旧树回滚 | `dsh-property-managed.test.mjs`（managed dsh resolution / managed dsh install swap） |
| 19 | `df19082c2` | check:dsh 没有 DSH_BIN 时无法自检 | `resolveCheckDshBin`：DSH_BIN 优先；managed 成功用之；managed 失败回退 PATH `dsh` 并带 skipped 原因 | `dsh-property-managed.test.mjs` / check:dsh resolution |
| 20 | `d7be777ea` | 任务切走再切回 dsh 时恢复已退役旧 session | forgetTask 后 taskSession 为 null；再次 claim generation=1（新会话），不 resume 旧 id | `dsh-property-ledger.test.mjs` / forgetTask retirement |
| 21 | `9fe82a3f5` | stopped turn 丢 ledger session；lost process registry 不清理 | 失败/停止语义并入 #7/#11：stopped 不清 checkpoint；lost 丢弃 registry entry 且不 release（进程已带走） | `dsh-property-ledger.test.mjs` / `dsh-property-restart.test.mjs` |

## 3. 属性清单（生成器 / 不变量 / 规模）

| 文件 | 属性数 | 生成输入 | 核心不变量 |
|---|---|---|---|
| `dsh-property-core.test.mjs` | 5 | bind 失败场景（op/bind/run/abandon/running）、ledger 操作序列、token 序列、sessionLost 消息+ledger 形态、turn 事件序列 | 见 §2 #1/#2/#3/#5/#6 |
| `dsh-property-plugin.test.mjs` | 4 | role/cwd、recorded preset+source、token 序列+工具 timeout、bind/abandon/release 操作序列 | cwd 先于其它装饰；resume 不 select；每轮 authority 与工具 budget；bind fence/tombstone/stale abandon |
| `dsh-property-ledger.test.mjs` | 3 | turn 结果序列 × preLedger、epochs/downgrade、claim 次数+retire | 空行权威；崩溃窗口 resume 目标；restart re-own/reconcile；forgetTask 归零 |
| `dsh-property-worker.test.mjs` | 2 | concurrency 配置 × 任务数、limit/tasks/stopFirst | Infinity 默认、min(n,16) 上限、准入/排队/停止不泄漏 |
| `dsh-property-driver.test.mjs` | 2 | 随机 frame 流（kind/foreign/text/session）、timeout 集合 | 只接受 attached session；foreign 不影响 root；deadline 原样透传；malformed frame 拒绝 |
| `dsh-property-turn.test.mjs` | 3 | turn verdict 序列、task case 序列、error/truncated/seqs | 截断只标在成功 turn；task report/relay/activity 各一次；telemetry 同规则 |
| `dsh-property-settings.test.mjs` | 2 | ensure 步骤序列（same/other/current/lose）、并发 ensure + 坏 endpoint 文档 | endpoint 复用/替换/存活；并发只起一个；坏文档=不存在；发现与 hello |
| `dsh-property-version.test.mjs` | 3 | 随机 semver 三元组、stderr 文本、环境键值 | 版本偏序与门；version text 抽取；env 剥离与固定键 |
| `dsh-property-managed.test.mjs` | 3 | fixed/versioned 布局 × backups × 失败模式 | 解析优先级；install 替换/清理/回滚/EBUSY；check 回退 |
| `dsh-property-restart.test.mjs` | 2 | 丢失次数/关闭时机、registry entries/lose | 只重启一次；shutdown 不重启；lost entry 丢弃不 release |

## 4. 反向检查（旧修复回退 → 属性变红）

脚本：`superagent/packages/daemon/test/fixtures/dsh-property-reverse-check.mjs`
做法：把当前 worktree 的 `superagent` 树复制到临时目录（node_modules 用 symlink），先确认基线全绿；再逐个只回退一处旧行为，跑对应属性文件，记录 seed 与最小反例，最后还原/删除临时树。正式分支不保留任何产品源码改动。

**结果：20/20 个变异全部让对应属性变红**（完整原始输出：`/tmp/reverse-check-final.txt` 为运行产物，命令可复现）：

```bash
cd superagent/packages/daemon
node test/fixtures/dsh-property-reverse-check.mjs            # 全量
node test/fixtures/dsh-property-reverse-check.mjs --only restart-once --json
```

| 变异（回退的修复） | 属性 | seed | minimal counterexample |
|---|---|---|---|
| `4af797f9f` 删除 `_begin` 的 rollback | bind rollback | 1905147762 (run 17) | `{"op":"open","bind":"timeout-twice","run":"ok","abandon":"ok","running":true}` |
| `459c4f0c8` update SQL 去掉 owner CAS | ledger owner compare-and-set | 3171834289 (run 0) | `{"ops":[{"kind":"publish","owner":"turn-2","sessionId":"s1","seq":1}]}` |
| `1b75bde2c` 删除 worker `lease.setAuthority` | authority refresh per turn | 1051191729 (run 0) | `{"tokens":["c3","d"]}` |
| `459c4f0c8`/`d1aad6864` sessionLost 不清 ledger | missing session sessionLost | 2301846809 (run 3) | `{"message":"session \"wanted\" does not exist","ledger":"post"}` |
| `c289a297b` 空 ledger 回退 projection | pre-ledger checkpoint across failures | 1663269297 (run 0) | `{"preLedger":true,"outcomes":["sessionLost","success"]}` |
| `d1aad6864` transient 失败清 checkpoint | pre-ledger checkpoint across failures | 2677173523 (run 2) | `{"preLedger":true,"outcomes":["transientResume"]}` |
| `e9a25bb3a` 删除 boot `_claimRouter` | router boot re-own | 3967152994 (run 1) | `{"epochs":4,"downgrade":false,"clearOnDowngrade":false}` |
| `5fc7aa323` engine 丢 `{truncated}` | engine truncation propagation | 1487301907 (run 2) | `{"turns":["truncated"]}` |
| `b745777aa`/`5ad134f33` 失败 turn 也标 truncated | task truncation propagation | 412318129 (run 0) | `{"cases":["failedTruncated"]}` |
| `3fefbd64e` 精确 tested 版本门 | version gate | 4238703025 (run 0) | `{"left":"0.3.0-rc.1","right":"0.3.0-rc.1","extra":"0.0.3-rc.2"}` |
| `1cc50bed4` 不剥 `PERSONAL_AGENT_*` | private DSH environment | 2141682097 (run 0) | `{"env":{}}` |
| `d89b2d0ee` 删除 `workingDirectory.set` | worker cwd | 1595242929 (run 0) | `{"role":"worker","cwd":"/tmp/ovsa/a"}` |
| `1904b1777` 缺失 preset 时 select 修复 | resume preset refusal | 3044266101 (run 4) | `{"role":"worker","recorded":null,"source":"resume"}` |
| `c2c6dc30b` 删除 `timeoutMs` 透传 | authority and tool budget | 1051167153 (run 0) | `{"tokens":["tok-1-aad"],"toolList":[...]}` |
| `fe4229372`/`5cbb0441d` 默认返回 6 | worker concurrency and queue | 3621134453 (run 4) | `{"configured":0,"tasks":1}` |
| `4af797f9f` ensure 总是重建 endpoint | settings endpoint lifetime | 4239292849 (run 0) | `{"steps":["ensureSame","ensureSame"]}` |
| `0cdd057ab` 删除 `sessionId` 过滤 | sessionId filter | 2596540514 (run 1) | `{"frames":[{"kind":"tool-call","foreign":true,"text":"b","session":"foreign-2"}]}` |
| `387e5cc1e` transport 丢 timeoutMs | deadline through the lease transport | 2095348145 (run 0) | `{"timeout":null}`（JSON 序列化 Infinity） |
| `9e7dc3875` 删除 `dshRestarts >= 1` 守卫 | connection lost restart once | 3431889329 (run 0) | `{"losses":2,"shutdownAt":null}` |
| `69919ea9e` 删除 versioned fallback | managed dsh resolution | 2310992738 (run 1) | `{"fixed":"stale","versioned":"matching"}` |

代表性原始输出（节选）：

```
## bind-rollback (4af797f9f)
result: RED (expected)
Error: property "bind rollback" failed
  seed=1905147762 (base=1369944320 run=17)
  minimal counterexample: {"op":"open","bind":"timeout-twice","run":"ok","abandon":"ok","running":true}
  the uncommitted bind is rolled back exactly once

## sessionid-filter (0cdd057ab)
result: RED (expected)
Error: property "sessionId filter" failed
  seed=2596540514 (base=1582636288 run=1)
  minimal counterexample: {"frames":[{"kind":"tool-call","foreign":true,"text":"b","session":"foreign-2"}]}
  foreign frame text "a" must not reach the root turn

## worker-concurrency-default (fe4229372 / 5cbb0441d)
result: RED (expected)
Error: property "worker concurrency and queue" failed
  seed=3621134453 (base=3233857536 run=4)
  minimal counterexample: {"configured":0,"tasks":1}
  0 leaves concurrency to the scheduler
```

## 5. 耗时与回归

| 文件 | 单文件耗时（node --test） | pass |
|---|---|---|
| `dsh-property-core.test.mjs` | 0.63s | 5 |
| `dsh-property-driver.test.mjs` | 0.30s | 2 |
| `dsh-property-ledger.test.mjs` | 1.40s | 3 |
| `dsh-property-managed.test.mjs` | 0.41s | 3 |
| `dsh-property-plugin.test.mjs` | 0.39s | 4 |
| `dsh-property-restart.test.mjs` | 4.49s | 2 |
| `dsh-property-settings.test.mjs` | 0.46s | 2 |
| `dsh-property-turn.test.mjs` | 0.90s | 3 |
| `dsh-property-version.test.mjs` | 0.24s | 3 |
| `dsh-property-worker.test.mjs` | 0.30s | 2 |
| **合计** | **≈9.6s（10 文件 / 29 属性）** | **29** |

- DSH 专项（contract/session-book/runtime/settings-api/worker-lease/turn/plugin/driver/lifecycle/check-bin）：**161 tests / 161 pass / 0 fail，0.94s**。
- 全量 `npm test`（daemon+console+cli）：**3305 tests / 3288 pass / 0 fail / 17 skipped，105.7s**。
- `npm run check`：通过（20.4s）。
- `dsh-property-restart.test.mjs` 需要真实 boot 一次 daemon（fake DSH client + 一次性 connector fixture + 本地 fake `dsh --version`），≈0.65s boot + 小型属性循环；已把 connector 子进程句柄在 teardown 释放，单文件稳定 ≈4.4–4.5s。

## 6. 说明与边界

- **没有真实 DSH 进程**：所有 lease/client/driver/进程均为 in-process fake 或临时脚本；restart 属性的 daemon boot 也用注入的 fake client。
- **确定性**：同一 seed 重现同一组输入；失败信息含派生 seed 与最小反例，`--only <id>` 可单跑一个回退。生成器不读时钟/随机源；产品侧随机 UUID 不进断言。
- **`npm test` 自动拾取**：daemon 默认 glob `packages/daemon/test/*.test.mjs` 已覆盖全部 10 个文件；fixtures 目录（`test/fixtures/dsh-property-*`）不会被当成测试执行。
- **worker 并发口径**：按基线 `fe4229372` 断言 —— 未配置/0/负/非整数 = 由调度器控制（Infinity），正数 = `min(n, 16)`；不写旧 6/16 的行为。
- **未覆盖/受限**：
  - `pre-ledger checkpoint` 属性在回归语料里显式固定了 2 个 seed case（run 0/1），因为纯随机 30 例不保证出现 “pre-ledger + sessionLost 后还有下一轮” 的组合；其余 case 仍随机。
  - `dsh-property-restart.test.mjs` 为避免 12s 的 connector 停止宽限期，测试内显式回收 fixture 子进程句柄；这是测试夹具行为，不改产品逻辑。
  - `minutes/lark` 等非 DSH 逻辑不在本套属性范围内（仍由既有测试覆盖）。
