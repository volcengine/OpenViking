# v2 DSH 属性测试报告（feat/ovsa-dsh-v2-props）

- 工作目录：`/home/bennett/data/github/OpenViking-vika/.agents/worktrees/dsh-props`
- 基线：`fe4229372`（父 `e8714b1b0`，worker 并发口径为“调度器控制，可选上限 16”）
- 分支：`feat/ovsa-dsh-v2-props`（未 push）
- 范围：只新增属性测试/生成器/报告，不改产品源码
- 运行方式：`cd superagent && node --test packages/daemon/test/dsh-property-*.test.mjs`
  （`npm test` 的默认 glob `packages/daemon/test/*.test.mjs` 已覆盖，无需改脚本）

## 1. 方法

- 只用 `node:test`；生成器是自写的 `test/fixtures/dsh-property-gen.mjs`（mulberry32，确定性 seed）。
- 每个属性由 `checkProperty({ name, seed, runs, gen, check, shrink })` 驱动：
  - 每个 run 的 seed 由 base seed 派生，失败信息包含 `seed=...` 与 `minimal counterexample: {...}`；
  - `shrink` 用删除步骤/简化字段的方式贪心最小化反例；
  - `check` 每个 case 都建一个全新的世界（内存 sqlite / 临时目录 / 新 fake client），不共享状态。
- 不启动真实 dsh；驱动的是真实产品模块（`dsh-client.mjs`、`dsh-session-book.mjs`、`dsh-worker.mjs`、`dsh-turn.mjs`、`dsh-plugin`、`dsh-settings-api.mjs` 等），外部进程用 fake client / fake child 替代。

## 2. bug → 属性映射（12 类必覆盖 + 44 提交里的其余修复）

图例：状态 `PASS`=已落测试并绿；`TODO`=本报告后续补齐；每条都写“回退旧修复后为什么应该变红”。

| # | 修复提交 | bug（旧行为） | 属性（不变量） | 测试文件 | 状态 |
|---|---|---|---|---|---|
| 1 | `4af797f9f` | 失败的 create/resume 留下 bind 占位，重试永远回答 “already bound”；bind 超时后无法确认是否已 apply | 只要 bind 可能已 apply（成功或超时）、进程仍在、失败不是 connection lost，就必须恰好发一次 abandon（带同一 attempt）；bind 被拒（非超时）不得 abandon；connection lost 不得 abandon；失败 lease 在 `client.leases` 里不残留；release 失败 lease 会再补一次 abandon | `dsh-property-core.test.mjs`（bind rollback） | PASS |
| 2 | `459c4f0c8` / `f8def060f` | 旧轮次的 publish/clear/advance 能覆盖新轮次写下的 session（没有 owner CAS） | 同一 scope 的任意 claim/publish/clear/advance/mark 序列里：只有当前 owner 写入成功；stale owner 全部返回 false 且行不变；generation 每次 claim +1；`created` 只在建行时为 true | `dsh-property-core.test.mjs`（ledger owner compare-and-set） | PASS |
| 3 | `1b75bde2c` | 复用 worker session 的第 2 轮起仍带第 1 轮已吊销的 authority，工具调用 authority_revoked | 任意 token 序列、同一 task 连续 N 轮：每个 prompt 携带本轮 token；第 i 轮 token 变化时恰有一次 setAuthority 且在本轮 prompt 之前；token 不变不重复发；lease 只有 1 个、成功轮不 release | `dsh-property-core.test.mjs`（authority refresh per turn） | PASS |
| 4 | `d89b2d0ee` | worker session 建在共享进程 cwd，而不是 task workdir | 任意 task workdir / bind cwd：`dshWorkerSpec.cwd === path.resolve(task.workdir)`；plugin decorate 在首个 turn 前把 session 移到 spec.cwd，且先于 skills/prompt/tools 注册；缺 workingDirectory 服务时拒绝 decorate | `dsh-property-plugin.test.mjs` | TODO |
| 5 | `459c4f0c8` / `d1aad6864` / `f8def060f` | 缺失 session 被当成普通失败：不清 ledger、不返回 sessionLost，任务无法重建；或反过来任何失败都清 checkpoint | 任意 resume 错误：命中 session-lost 词表→`sessionLost:true`、ledger 清空、lease 关闭、下一轮开新 session；非命中→`sessionLost` 假、checkpoint 保留、下一轮 resume 原 id；pre-ledger 任务的“未跑过 claim”不得留下空行遮住 projection | `dsh-property-core.test.mjs`（missing session sessionLost） | PASS |
| 6 | `5fc7aa323` / `b745777aa` / `5ad134f33` | max-tokens 截断没有往上传播：router 当完整答案、task report 不带 truncated；failed/cancelled 被误标 truncated | 任意 turn 事件序列：truncated 当且仅当终态是 `max-tokens`；error/cancelled 永不 truncated；max-tokens 的 error 为 null；cancelled 无 failure；usage 的 cache 子集按 addInputUsage 规则逐轮失效（任一步没报 cache read 则整个 turn 的 cachedInputTokens 不可知） | `dsh-property-core.test.mjs`（turn truncation）；task report/engine 传播在 `dsh-property-turn.test.mjs` | PASS（reducer）/TODO（向上传播） |
| 7 | `c289a297b` / `d1aad6864` / `48aff86c4` / `e9a25bb3a` | 崩溃窗口里旧 projection 复活；空 ledger 行不权威；router 重启后 publish/accept/demote 全 false；降级只写 meta 时 ledger 不 reconcile；native handle 配错 session | ledger 行存在（含 sessionId=null）时它就是 resume 目标，projection 只对 pre-ledger 任务生效；重启后新 generation 必须能 publish/accept/demote 且旧 token 不能写回；meta-only 降级在 reopen 时 reconcile；getNativeSessionId 只返回与当前 ledger session 配对的 handle；forgetTask 后 generation 归零 | `dsh-property-ledger.test.mjs` | TODO |
| 8 | `4af797f9f` | DSH 崩溃时 settings endpoint 被关闭/不重建：CLI 回退到一次性进程，写到实例不读的文档 | 同一 client 存活时复用同一 endpoint；client 被替换时关旧开新；并发 ensure 只起一个 server；client 连接丢失期间 endpoint 文件仍在且仍可 `hello`；readDshSettingsEndpoint 对死 pid/坏文档返回 null；endpoint 文档只在 token 匹配时删除 | `dsh-property-settings.test.mjs` | TODO |
| 9 | `3fefbd64e` / `2f88c9524` / 合并基线 | 版本门过窄（只认精确 0.3.0-rc.1）拒绝 0.3.0-rc.3/更新；或过宽接受更老版本；版本文本把 Chromium 尾巴当 dsh 版本 | 对随机 semver：`assertSupportedDshVersion` 接受 iff compare >= 0.3.0-rc.1；无上限；tested 列表外但 >= min 只 warn；非法版本拒绝；compare 满足全序（反对称/传递/预发布 < 正式）；`dshVersionText` 只从 stderr 抽独立 0.x 版本，不吃 `Chrome/130.x` 尾巴 | `dsh-property-version.test.mjs` | TODO |
| 10 | `5cbb0441d` / `fe4229372` | 默认 6 并发把调度器挤掉；上限口径混乱；排队/准入泄漏 | 新口径：absent/0/负数/非整数→无上限（Infinity），正数→min(n,16)；随机 limit+任务数下 running 从不超过有效上限、queued+active==未完成、所有 turn 最终完成且不丢、Infinity 时全部并发启动 | `dsh-property-worker.test.mjs` | TODO |
| 11 | `9e7dc3875`（daemon） | 连接丢失后无限重启或永不恢复 | 任意“未预期丢失”序列：只有第一次触发一次 restart（`dshRestarts=1`，client.start 恰好多 1 次）；后续丢失不重启；shuttingDown 期间不重启 | `dsh-property-restart.test.mjs` | TODO |
| 12 | `0cdd057ab`（v2 驱动沿用） | 其它 session 的 frame 混入当前 turn：文本/usage/turn-end 串台 | 任意 sessionId 的随机 frame 流：只有 `params.sessionId === attached.sessionId` 的 frame 产生 host 效果/推进 turn；subagent 通知按 `parentSessionId` 路由；未知 session 丢弃 | `dsh-property-driver.test.mjs` | TODO |
| 13 | `f8def060f` / `d1aad6864` | transient resume/open/setAuthority 失败把 checkpoint 永久清掉；pre-ledger 任务被空行遮住 | 随机 turn 结果序列（success / transient / sessionLost / stopped）：resume 目标始终等于“最后一次成功 publish 或 projection（仅 pre-ledger）”；只有 sessionLost 清行；stopped 保留；失败 turn 只清自己的 claim | 并入 #5/#7 文件 | 部分 PASS（#5） |
| 14 | `c2c6dc30b` | plugin 注册工具时丢掉 MCP tools/list 的 `timeoutMs`，DSH 无法按工具超时 | 任意工具列表：注册定义带 `timeoutMs` 当且仅当源工具带；其余字段原样；调用仍走同一 MCP closure | `dsh-property-plugin.test.mjs` | TODO |
| 15 | `387e5cc1e` | lease transport 丢请求 deadline，>30s 的模型步被当连接丢失 | 任意 timeout（含 Infinity）：`write(text, timeoutMs)` 原样传到 `lease.request`；`session/wait` 用 Infinity，steer/select 用 control timeout | `dsh-property-driver.test.mjs` | TODO |
| 16 | `1cc50bed4` | OVSA authority/task 输入经 env 泄漏进 DSH 进程（`PERSONAL_AGENT_*` 未被剥掉） | 任意 env 输入：输出无 `PERSONAL_AGENT_*`/继承 `DSH_*`，只保留 sanitizer 固定的 4 个 DSH 键；DSH_HOME/AGENTS 在 dataDir 下；PATH 首项是 node 目录；真实 secret 不出现在输出 | `dsh-property-version.test.mjs`（env sanitize） | TODO |
| 17 | `1904b1777` | 恢复一个没有 preset 记录的 session 被当成普通 mismatch 或错误修复 | resume：recorded 为 null 或与 role 不匹配都必须拒绝且不再 select；fresh：不匹配才 select 期望 preset；subagent 继承 parent | `dsh-property-plugin.test.mjs` | TODO |
| 18 | `69919ea9e` / `71c3f5ad7` / `e85aa8aed` | 固定目录里旧版本让 install 永远失败；interrupted swap 留下 `node_modules.replaced-*`；运行中宿主导致 rename EPERM 只报裸 errno | 任意目录布局：managedDshBin 只在 fixed 版本匹配时用 fixed，否则 versioned 存在则回退，否则报 mismatch/not installed；install 成功后 fixed 只剩目标版本、无 replaced 备份；EBUSY/EPERM/EACCES 给可执行提示且旧树不动；check:dsh 解析顺序 DSH_BIN→managed→PATH 并带 skip 原因 | `dsh-property-managed.test.mjs` | TODO |
| 19 | `df19082c2` | check:dsh 没有 DSH_BIN 时无法自检 | `resolveCheckDshBin` 永远返回可检查的 bin：DSH_BIN 优先，managed 失败则回退 `dsh` 并附原因；不因 managed 目录坏掉而中止 | 并入 #18 | TODO |
| 20 | `d7be777ea` | 任务切走再切回 dsh 时恢复已退役的旧 session | handOver 离开 dsh 时 forgetTask；handover 行仍记录离开前的 session；切回后从 projection/新 session 开始，不 resume 旧 id | 并入 #7 | TODO |
| 21 | `9fe82a3f5` | lost process 的 router registry entry 不清理；stopped turn 丢 ledger session；forgetTask 后 generation 不归零 | lost 后 book 不再有 router entry 且不 release（进程已带走）；stopped turn 保留 ledger session；forgetTask 后下一 claim generation=1 | 并入 #7/#11 | TODO |

## 3. 反向检查（旧修复回退后属性应变红）

方式：从当前分支新建临时 git worktree（含本报告与测试），只对对应产品文件做最小回退，再跑该属性文件；记录 seed/最小反例，然后删除临时 worktree。正式分支不保留产品源码改动。

| 回退的修复 | 回退内容 | 对应属性 | 结果 |
|---|---|---|---|
| `4af797f9f` | 删除 `_begin` 里的 rollback（不 abandon） | #1 bind rollback | TODO（待跑） |
| `1b75bde2c` | 删除 worker `_turn` 里的 `lease.setAuthority` | #3 authority | TODO（待跑） |
| `d1aad6864` | `_leaseFor` 任意失败都 `clearTask`（旧行为） | #5 missing session | TODO（待跑） |
| `5fc7aa323` | 去掉 max-tokens 的 truncated 传播 | #6 truncated | TODO（待跑） |
| `459c4f0c8` | publish/clear 的 UPDATE 去掉 `AND owner = ?` | #2 ledger CAS | TODO（待跑） |
| `e9a25bb3a` | 删除 `initializeCognition` 里的 `_claimRouter` | #7 router boot re-own | TODO（待跑） |
| `fe4229372` | 并发默认回退为 6/16 | #10 worker 并发 | TODO（待跑） |
| `9e7dc3875` | 删除 `dshRestarts >= 1` 守卫 | #11 restart once | TODO（待跑） |
| `0cdd057ab`（等价） | 去掉 driver 的 sessionId 比较 | #12 sessionId 过滤 | TODO（待跑） |

## 4. 耗时

- `dsh-property-core.test.mjs`：约 0.55s（5 属性 / node --test 单文件）
- 其余文件：补齐后更新

## 5. 覆盖统计

- 已落盘属性：5（对应 bug 1、2、3、5、6-reducer）
- 已覆盖 12 类必覆盖项：bind 回滚、claim 防旧轮次、authority、missing session、turn 截断（reducer）共 5 类；cwd、ledger 崩溃窗口、settings endpoint、version gate、并发、connection lost、sessionId 过滤待补
- 待补：见 §2 TODO 行
