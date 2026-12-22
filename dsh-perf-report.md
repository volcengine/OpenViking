# DSH 适配层 v2 性能基线、优化与验收报告

- 分支：`feat/ovsa-dsh-v2-perf`（worktree `.agents/worktrees/dsh-perf`）
- 基线：`fe4229372`（task-9 之后的 DSH worker 并发由 scheduler 统一门控的版本）
- 代码提交：见文末「提交」一节；本报告单独一个提交
- 性能测试代码：`superagent/benchmark/dsh-adapter/`（新增，可复现）
- 新增测试：`superagent/packages/daemon/test/dsh-structured-frames.test.mjs`

## 1. 结论摘要

| 目标 | 结果 |
| --- | --- |
| 大帧 inbound 的 O(n²) → O(n) | **已证明**：12 MiB 单帧 / 16 KiB chunk，**6005.7 ms → 41.5 ms（144.7x）**；8 MiB 为 80.9x，2/4 MiB 为 25.3x/54.4x。基线 ns/byte 随帧大小线性增长（77→171→304→467 ns/B，即时间二次方），优化后平直（3.07→3.76 ns/B，线性） |
| 100x 是否达成 | **是，仅限上述可达热点**（DSH 帧上限 16,000,000 B 内的合法大帧）。per-turn 适配层**不可能** 100x：单次 `JSON.parse` floor 就是 183.5 µs/turn，100x 意味着 8.3 µs/turn |
| per-turn 生产路径（client peer → lease → transport → driver → reducer） | 828.05 → 317.30 µs/turn（**2.61x**）；扣除不可消除的 parse floor 后，适配层自增开销 644.6 → 133.8 µs/turn（**4.82x**）；若适配层开销为零的理论上限为 4.51x |
| 双份 JSON 编解码 | 旧路径每帧 `stringify`（149.3 µs/turn）+ 第二次 `parse`（183.5 µs/turn）；结构化 seam 后消失（516.4 → 183.5 µs/turn 的纯 JSON 地板） |
| driver→transport 写出 | 2.72 → 1.28 µs/frame（**2.12x**，省掉写出方向的 `JSON.parse`） |
| 小帧/客户端/worker/engine 微基准 | 无显著变化（≥ ±10–15% 视为噪声，见负控制 `turn/reducer` 0.89x） |
| 行为 | Buffer/pipe 文本路径逐字节一致（1200 条随机流差分模糊测试 0 差异）；结构化路径为可选参数，等价测试 16 项。两处已知差异：手工切分 string chunk 落在代理对中间时字节计数偏大 2 字节（整合分支已修并加回归测试，见 §11），以及 lease 的文本模式通知会带 `jsonrpc` 成员（仅文本模式消费者/测试可见，生产走结构化路径） |
| 测试 | DSH 套件 311（310 pass / 1 skip / 0 fail）；daemon 全量 2336（2324 pass / 12 skip / 0 fail）；`npm run check` 通过 |

> 合并四条支线后的整合分支 `feat/ovsa-dsh-v2-final` 最终 HEAD 复跑：daemon 全量 **2419 tests / 2407 pass / 0 fail / 12 skip**（修复前合并树为 2416 / 2404；整合修正新增 3 个测试）。整合后的最终数字与遗留风险见 `dsh-clean-final-report.md`。

## 2. 环境与测量方法

- 机器：Intel Xeon Gold 6330 @ 2.00 GHz，112 逻辑核（共享机器，测试窗口 load average 约 5–7）
- Node 24.22.1，V8 13.6.233.17-node.58，linux-x64
- 计数方式：`harness.mjs` 用 `process.cpuUsage()` 计 **CPU user+system**（不是 wall），每样本至少 40 ms，样本数 ≥15，输出 median 与 p95；每场景预热后再采样；随机输入固定 seed `20261220`
- 对照方式：两份 checkout（基线 `/tmp/dsh-perf-base` = `fe4229372` 的干净树；优化树 = 本 worktree）**交错**各跑 3 轮，取 3 轮的中位数；同树不同时间的漂移可达 ±30%，因此跨时间对比不可信
- 不启动真实 `dsh`、不调用模型、不跑工具：所有场景都是适配层代码 + 内存 fake（fake child / fake lease / fake store）
- 复现命令与原始 JSON 见第 7 节

**负控制**：`turn/reducer` 场景不经过任何本次改动的代码（`dsh-turn.mjs` 属于 shrink 范围，未改），交错 3 轮结果为 7.37 → 8.28 µs（**0.89x**）。说明本机噪声下限约 ±11%，因此表中 <1.2x 的差异一律按「无显著变化」解读。

## 3. 结果总表（基线 vs 优化，交错 3 轮中位数）

<!-- TABLE -->
| scenario | unit | baseline µs/op | after µs/op | speedup | baseline p95 | after p95 | samples | iterations |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `peer/request-roundtrip` | request | 3.93 | 3.78 | 1.04x | 9.18 | 9.32 | 90 | 828,975 |
| `peer/inbound-burst` | frame | 2.13 | 2.20 | 0.97x | 2.28 | 2.74 | 90 | 1,432,635 |
| `peer/large-frame-chunked` | frame | 6005655.00 | 41506.00 | 144.69x | 6281916.00 | 57105.00 | 90 | 90 |
| `client/handshake` | handshake | 123.17 | 115.26 | 1.07x | 277.42 | 232.14 | 90 | 35,910 |
| `client/request-roundtrip` | request | 13.12 | 12.41 | 1.06x | 19.58 | 19.11 | 90 | 318,720 |
| `client/inbound-dispatch` | frame | 3.34 | 3.41 | 0.98x | 4.13 | 4.52 | 90 | 1,114,905 |
| `client/lease-cycle` | lease | 42.01 | 46.93 | 0.90x | 71.71 | 118.50 | 90 | 111,315 |
| `transport/write-roundtrip` | frame | 2.72 | 1.28 | 2.12x | 7.76 | 4.69 | 90 | 2,164,725 |
| `driver/turn-replay` | turn | 245.98 | 40.98 | 6.00x | 516.48 | 62.35 | 90 | 100,545 |
| `stack/turn-replay` | turn | 828.05 | 317.30 | 2.61x | 953.24 | 523.37 | 90 | 18,000 |
| `worker/turn-replay` | turn | 37.31 | 39.91 | 0.93x | 94.10 | 86.05 | 90 | 138,225 |
| `turn/reducer` | turn | 7.37 | 8.28 | 0.89x | 7.63 | 9.53 | 90 | 430,755 |
| `engine/turn` | turn | 12.77 | 13.03 | 0.98x | 31.88 | 31.34 | 90 | 547,995 |

> `peer/large-frame-chunked` 的基线是二次方慢路径，单次 op 约 6 s，故 `fixedBatch=1`，样本数按 op 计（每样本 1 个 frame）。
>
> 表中 `samples` / `iterations` 是 **基线 + 优化两侧合计**（每侧 45 样本 = 3 轮 × 15），不是每侧 90；`iterations` 同理。
>
> 本表由两批交错实验拼成：8 个 `micro-*` 场景（16:22:52–16:23:24）与 5 个 `heavy-*` 场景（16:23:35–16:28:50），目的是不让 90 s 级的大帧基线干扰客户端场景。它不是单次 13 场景全量运行的结果；仓库里的两次全量运行（`base-1/2`、`after-1/2`）是 base,base,after,after 的非交错顺序，数字会不同（如 `stack` 2.25x、`driver` 9.32x、`client/handshake` 0.83x）。按 §7 命令跑全量得到的是全量行为，不是本表。

## 4. 100x：唯一的真实可达热点是大帧 inbound 的 O(n²)

旧 `_readLines` 每个 chunk 都 `this.text += decoded` 再把整行 `slice` 出来，同时每 chunk 对整段 buffer 做一次 `Buffer.byteLength`；一个 N 字节的帧按 C 个 chunk 到达就是 O(N×C)（C 随 N 线性增长 → O(N²)）。DSH 的 NDJSON 帧上限是 16,000,000 B，即该路径完全在协议合法输入内可达。

`scaling.mjs`（16 KiB chunk，逐帧喂入真实的 `JsonRpcPeer.read`）：

| 帧大小 | 行字节 | 基线 ms | 基线 ns/byte | 优化后 ms | 优化后 ns/byte | speedup |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 MiB | 2,097,281 | 162.1 | 77.29 | 6.4 | 3.07 | 25.3x |
| 4 MiB | 4,194,433 | 718.6 | 171.33 | 13.2 | 3.14 | 54.4x |
| 8 MiB | 8,388,737 | 2546.8 | 303.60 | 31.5 | 3.76 | 80.9x |
| 12 MiB | 12,583,041 | 5881.5 | 467.42 | 39.2 | 3.12 | **150.0x** |

- 基线 ns/byte 逐列增长（约每翻倍 2.1x）→ 时间二次方；优化后平直（约 3.1–3.8 ns/B）→ 线性。
- 100x 阈值在 8–12 MiB 之间越过；正式套件中的 12 MiB 场景（两侧合计 90 样本）为 **144.7x**。
- 上限附近的**合法帧**独立实测（留 100 B 余量）：15,999,900 B 行、977 个 16 KiB chunk，基线 **9334–9786 ms**、优化后 **47–48 ms** → **约 198–205x**，未纳入正式套件以免基线单轮过长。注意 16,777,345 B 的行**超过** 16,000,000 B 上限，两侧都会丢弃（frames seen: 0），不能当作「接近上限的合法帧」；本报告早期版本写作「~10.3 s → ~42 ms（约 245x）」有误（42 ms 甚至低于按其自身 12 MiB 结果线性外推的 ~52 ms，应是漏算了更大帧的 JSON.parse），已按此实测更正。
- 优化后剩余成本主要是 `JSON.parse`（8 MiB 约 12 ms、12 MiB 约 18–20 ms）与一次 join，属 DSH 原生编解码地板，不再有二次方项。

## 5. per-turn 的物理上限与实测

`floor.mjs` 对真实抓取的一轮 DSH turn（27 个 `session.event`，35,621 B NDJSON）测纯 JSON 成本：

| 项目 | µs/turn |
| --- | ---: |
| `JSON.parse`（一次入站解析） | 183.5 |
| `JSON.stringify`（旧路径第二次编码） | 149.3 |
| 行切分本身（不含 parse） | 12.0 |
| 旧路径 `parse + stringify + parse` | **516.4** |

因此：

- 一轮 turn 若包含入站帧，其下限就是 **183.5 µs**；100x 需要 8.3 µs/turn，物理不可能。
- 生产栈场景（真实 client peer 解析一次 → lease 通知 → transport → driver → reducer）：
  - 基线 **828.05 µs/turn**，优化后 **317.30 µs/turn**，总 **2.61x**（本报告交错 3 轮中位数；独立复核 2.57x、本报告自己的两次全量运行为 2.25x，诚实区间是 **2.2–2.6x**）
  - 适配层自增开销（总时间 − parse floor）：**644.6 → 133.8 µs/turn（4.82x）**；这是派生比值而非直接测量场景（也计入了省掉的二次 parse/stringify 收益），独立复核为 4.88–5.11x
  - 若适配层开销为零，总加速上限 = 828.05 / 183.5 = **4.51x**；实测 2.61x，即剩余 133.8 µs 是真实的路由/归约/请求等待成本
- driver 侧 hop（transport 已把 value 交过来，driver 直接路由）：基线 245.98 → 40.98 µs/turn（**6.00x**）；基线这一跳同时付了 parse（183.5）+ reducer，优化后只付 reducer。
- 写出方向：`transport.write` 在结构化 seam 下不再 `JSON.parse` 文本（2.72 → 1.28 µs/frame，**2.12x**）；driver 的 peer 也不再为 transport 生成用不到的 text（`structuredWrite`）。

## 6. 改动清单（行为保持）

1. `runtime/jsonrpc-peer.mjs`（lead 已批准的 perf-equivalent 范围）
   - `_readLines`：未完成行改为 chunk 列表 + 增量字节计数，完成时只 join 一次 → O(bytes) 而非 O(bytes×chunks)；`partial` 取代 `this.text`。
   - 帧字节上限改为随数据到达增量累计：ASCII chunk 的 byte 长度即 length，仅含非 ASCII 时编码；不再对整行二次 `Buffer.byteLength`。
   - `hasContent()` 取代 `line.trim()`（首字符 ASCII 非空白直接判定，否则回退 `/\S/`）。
   - 新增 `accept(message)`/`_route(message)`：结构化帧与文本帧走完全相同的路由；trace 开启时按与文本路径相同的 JSON 文本记录，未开启（`NO_TRACE`）时不发生 stringify。`NO_TRACE` 导出。
   - `_send` 把 enveloped 值作为 write 的第三个参数交给 transport（文本路径不变）；`structuredWrite` 选项（仅 DSH driver 的 peer 打开）省掉写出方向无用的 `JSON.stringify`，trace 开启时仍生成文本。
2. `runtime/engine.mjs`
   - `transport.onStdout = (chunk, frame)`：把 transport 已解析的帧转发给 driver；`driver.attach({ write(text, timeoutMs, frame), trace, structured })`；`driver.structuredFrames === true` 时设置 `transport.structured = true`。
   - `frameTrace` 未配置 trace 文件时返回共享 `NO_TRACE`（peer 据此跳过 stringify）。
   - 去掉每轮重复工作：`_reportTurn`/`_failInputs` 只算一次 `inboundSeqsOf` 并传给 `outcomeOf`；`_steer` 只算一次 `promptsOf`；`hasTurnInput` 不再为每个排队输入生成数组；`_stop` 只算一次 `promptsOf`。
3. `runtime/drivers/dsh.mjs`
   - `DshLeaseTransport.write(text, timeoutMs, structured)`：有结构化帧时不再 `JSON.parse(text)`；文本路径（含 malformed 抛错）不变。
   - `_emit(frame)`：`structured` 时传 `('', frame)`（不 stringify），否则保持 `(text)` 文本。
   - `receive(chunk, frame)`：有帧时 `peer.accept(frame)`，否则 `peer.read(chunk)`；`structuredFrames: true` 声明；`attach` 把 `io.structured` 传给 peer 作 `structuredWrite`。
4. `dsh-client.mjs`
   - `SessionLease._notify` 直接转发已解析帧（不再每次分配 `{method, params}`），缺 `params` 时补 `{}`；文档改为「共享的已解析 notification」。
   - `stop()` 仅在确有待失败 lease/请求时构造 `DshConnectionLostError`（其构造捕获 stack，约 5 µs）。
   - `_waitForExit` 在退出先到时会 `clearTimeout`，不再每次 stop 留下一个未触发的 grace timer。
   - `_sealed` 先在同步条件满足时才调用 async `_recycleIfIdle`。
5. `runtime/contract.mjs`：文档化可选 `onStdout(chunk, frame?)`、`write(text, timeoutMs?, frame?)`、driver 的 `structuredFrames` 与 `attach` 的 `io.structured`。不加入必需成员列表。
6. `dsh-worker.mjs`：成功路径的 `dshTurnOutcome` 只算一次（传给 `finish`），不再重复计算。
7. 新增 `test/dsh-structured-frames.test.mjs`（16 项，整合分支 +3 见 §11）：结构化帧与文本帧的路由/onFrame/settle/notification 等价；trace 文本一致、NO_TRACE 不 stringify；文本路径跨 chunk、LF/CRLF、UTF-8 多字节逐字节切分；超长帧只报一次并继续读；恰好边界/超 1 字节；timeout 与 close；write 第三参；`structuredWrite`；transport 结构化读写/回包/通知；大帧按 chunk 到达的缩放回归（§11）。

> 未删除任何测试或覆盖；`dsh-turn.mjs`、`dsh-session-book.mjs`、`dsh-settings*`、`dsh-profile.mjs`、`dsh-control.mjs`、`dsh-config.mjs`、`dsh-bridge/*`、`dsh-plugin/index.mjs`、`dsh-contract.mjs`、`dsh-runtime.mjs` 未改动。

## 7. 复现

```sh
cd <checkout>/superagent

# 基线树（fe4229372 的干净 worktree）与本树各一套 benchmark 目录；交错运行
node benchmark/dsh-adapter/run.mjs --samples 15 --json /tmp/dsh-perf/results/base-1.json
node benchmark/dsh-adapter/run.mjs --samples 15 --json /tmp/dsh-perf/results/after-1.json
# … 共 3 轮，然后用「每场景 3 轮中位数」对比（本报告用的脚本见下一行说明）

# 单场景对照（自带 speedup 列）
node benchmark/dsh-adapter/run.mjs --samples 15 \
  --json /tmp/after.json --compare /tmp/before.json

# 大帧 O(n²)→O(n) 证据
node benchmark/dsh-adapter/scaling.mjs --sizes 2,4,8,12 --chunk 16384

# DSH 原生 JSON 地板
node benchmark/dsh-adapter/floor.mjs
```

原始 JSON 与三轮交错结果保存在本机 `/tmp/dsh-perf/results/`（`base-*.json`、`after-*.json`、`heavy-*.json`、`micro-*.json`、`floor.json`、`table.md`）；该目录不在仓库内，如需长期保留可复制到 artifacts。基线树 `/tmp/dsh-perf-base` 是 `fe4229372` 的 detached worktree，benchmark 目录从本树复制过去即可。

## 8. 验证

| 项 | 结果 |
| --- | --- |
| DSH 测试套件（`node --test packages/daemon/test/dsh-*.test.mjs`） | 311 tests，310 pass，**0 fail**，1 skip |
| daemon 全量（`node --test packages/daemon/test/*.test.mjs`） | 2336 tests，2324 pass，**0 fail**，12 skip |
| `npm run check`（superagent） | 通过（exit 0） |
| 新增结构化帧测试 | 16/16 pass |

> 上表是 perf 分支自身（整合前）的数字。整合后 daemon 全量为 **2419 / 2407 pass / 0 fail / 12 skip**（见 §1 注与 `dsh-clean-final-report.md`）。

## 9. 未做 / 后续

- `_readFramed`（Content-Length 分帧，Copilot 等非 DSH 驱动使用）仍是每 chunk `Buffer.concat` 的 O(n²)。DSH 只用 NDJSON，不在本任务范围；如要修，需要单独的 `jsonrpc-peer` 变更与对应大帧证据。
- `turn/reducer`（`dsh-turn.mjs` 的 `applyDshTurnEvent`/`assistantBlocks`/`dshSessionEvent`）属于 shrink 的写入范围，本次未动；它是 `worker/turn-replay` 的主要成本，因此 worker 路径无显著变化。
- `engine/turn` 的其余成本在 telemetry / session-ledger / runtime-input（不在本任务写入范围），本次只去掉了 engine 内重复的 `inboundSeqsOf`/`promptsOf` 计算，效果低于噪声。
- 没有跳过解析、没有伪造单位：`stack/turn-replay` 走真实 client peer 解析真实抓包字节、真实 lease 通知、真实 transport 与 driver；`peer/large-frame-chunked` 逐 chunk 喂真实 `JsonRpcPeer.read`；所有 per-op 都是 CPU user+system。

## 10. 提交

- 分支 `feat/ovsa-dsh-v2-perf`，基线 `fe4229372`；未 push。
- 代码 + benchmark + 测试：`71a4b63b7`
- 本报告：紧随 `71a4b63b7` 之后的一个独立提交（仅新增本文件）。

## 11. 整合分支上的修正（feat/ovsa-dsh-v2-final）

合并（shrink → perf → props → invariants）后，由整合者按 perf-verifier 的 4 条「合并前应修」执行；改动只落在自研适配层/测试/报告，不涉及 DSH 原生代码：

1. **大帧回归测试真正防回归**：原测试只断言 2 MiB / 4 KiB 帧 `ms < 2000`，而基线在该负载下只要 ~0.6 s，删掉优化也照样绿。现改为同一进程内测 2 MiB 与 4 MiB 的 ns/byte 比值并断言 < 1.6（机器无关），另保留 4 MiB < 1500 ms 的常量级兜底。实测：基线在本机反复测量为 **1.77–2.69**（共享机 load 影响；4 MiB 耗时 2.4–3.2 s），全部 > 1.6 且超过 1.5 s 兜底（基线为红）；整合树 8.9 ms → 17.4 ms，比值 **0.974**（复测 0.94–0.98，绿），「基线红 / 整合绿」的结论稳定。
2. **string chunk 代理对字节计数**：`_readLines` 把跨 chunk 的高位代理扣留到下一个 chunk，凑成对后按 4 字节计；与字节生产者病态混用时按旧文本路径的 3 字节计。新增精确复现测试（恰好等于上限不误报溢出、少 1 字节仍然溢出）。
3. **`accept()` 大小上限**：以文档明确「结构化帧的字节上限由生产方（共享 client 的 peer，同一 `DSH_FRAME_LIMIT_BYTES`）保证；在此重新编码只为测量会加回 O(bytes) 成本」，并加对照测试（`accept()` 不做本地再检查，`read()` 仍执行）。未加运行时守卫，避免抵消结构化 seam 省掉的二次编码。
4. **报告与 provenance**：§3 / §4 / §5 已按独立复核更正；`harness.mjs` 的 `environmentMeta()` 新增 `dirty`（`git status --porcelain --untracked-files=no` 的条目数，`run.mjs` 本来就会打印它），使 before/after 产物能自证测的是提交还是工作区。
5. **`_readLines` 的代理对 carry 也在整合 commit 里**：为修「string chunk 切断代理对时按 3+3 字节计」，`_readLines` 增加了跨 chunk 高位代理扣留。该分支只在「string chunk 末尾是高位代理」时命中；benchmark 用 ASCII string chunk 与 Buffer 生产形态都走不到，HEAD 上 `scaling.mjs` 复跑为 6.5 / 13.3 / 32.3 / 38.9 ms，与报告的 6.4 / 13.2 / 31.5 / 39.2 ms 一致，本报告数字不受影响。

测试：`dsh-structured-frames.test.mjs` 19/19 通过（+3：代理对、`accept()` 契约、transport 失败帧；并按 verifier nit 删除一处与前面 deepEqual 重复的死断言）。档案中的最终整合 commit 见 `dsh-clean-final-report.md`。
