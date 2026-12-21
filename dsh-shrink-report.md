# v2 DSH 适配层删减报告（shrink-architect / task-4）

- 分支：`feat/ovsa-dsh-v2-shrink`（worktree `.agents/worktrees/dsh-shrink`）
- 基线：`fe4229372`（= `e8714b1b0` + task-9 并发裁决）
- 交付 commit：`42b3c00be`（1 个提交，未 push）
- 未改动：DSH 原生安装/`managed-dsh.cjs`；`dsh-client.mjs`、`runtime/drivers/dsh.mjs`、`dsh-worker.mjs`、`runtime/engine.mjs`（perf 范围）；CLI/console 源码；邮箱相关文件。

## 1. 结论（先说口径）

| 指标 | 基线 | 现在 | 变化 |
|---|---|---|---|
| B 组 raw 行（16 文件 → 12 文件） | 3164 | **2558** | **−606 / −19.2%** |
| B 组 code 行（非注释非空） | 2285 | **2102** | **−183 / −8.0%** |
| A 组 raw 行（11 个新增文件） | 2589 | **2200** | −389 / **−15.0%** |
| 未动的 `dsh-client.mjs` | 550 | 550 | 0 |
| B 组“被重写 7 文件” raw | 1157 | **953** | −204 / −17.6% |

**「删除 50% raw / 50% code」在“行为不变 + 测试全绿”约束下不可达。** 证据：B 组当前 **纯代码行 = 2102**，即使把 203 行注释和 253 行空行全部删掉，代码行 floor 仍是 2102，远高于 raw 目标 1582。要再减 ~520 行代码，只能删被测试钉住的行为（见 §6 的 a/b/c 三条路径）。

本轮交付按 lead 裁决的“可达 floor”口径：**raw 2558 / code 2102**（对应全局目标下 B 组的分账上限）。

## 2. 逐文件 before/after

raw = `wc -l`（含注释/空行）；code = 非注释非空行。

| 文件 | 基线 raw | 基线 code | 现在 raw | 现在 code | 说明 |
|---|---:|---:|---:|---:|---|
| `dsh-contract.mjs` | 429 | 285 | 391 | 316 | 吸收 `dsh-settings.mjs`（+60 raw/+37 code）后仍净减 |
| `dsh-settings-api.mjs` | 485 | 386 | 372 | 325 | 端点/客户端/发现文档压缩，`fail()` 统一错误信封 |
| `dsh-plugin/index.mjs` | 282 | 213 | 240 | 196 | bind/abandon/release 校验与日志合并 |
| `dsh-turn.mjs` | 250 | 163 | 176 | 148 | 事件归约器字面量合并 |
| `dsh-session-book.mjs` | 174 | 100 | 132 | 100 | 方法单行化、注释压缩 |
| `dsh-profile.mjs` | 160 | 116 | 151 | 116 | 注释压缩，行为未变 |
| `dsh-settings-migrate.mjs` | 154 | 121 | 143 | 122 | 注释压缩 |
| `dsh-bridge.mjs` | 107 | 60 | 77 | 47 | 删死分支：0.2.2 无 `loader.internal` 的 fallback（minimum 已 0.3.0-rc.1） |
| `dsh-bridge/protocol.mjs` | 130 | 96 | 429 | 370 | **吸收** framer(92/66) + handlers(340/277) + specifier(13/4) |
| `dsh-bridge/framer.mjs` | 92 | 66 | — | — | 删除（并入 protocol） |
| `dsh-bridge/handlers.mjs` | 340 | 277 | — | — | 删除（并入 protocol） |
| `dsh-bridge/specifier.mjs` | 13 | 4 | — | — | 删除（并入 protocol，导出 `importableModuleUrl`） |
| `dsh-control.mjs` | 185 | 136 | 170 | 137 | `_settings/_refusal` 合并、注释压缩 |
| `dsh-config.mjs` | 97 | 75 | 94 | 75 | 仅注释压缩 |
| `dsh-runtime.mjs` | 206 | 150 | 183 | 150 | 注释压缩；导出面完全保留 |
| `dsh-settings.mjs` | 60 | 37 | — | — | 删除（并入 contract） |
| **合计** | **3164** | **2285** | **2558** | **2102** | raw −19.2%，code −8.0% |

bundle 口径（合并前后）：framer+handlers+specifier+protocol = 575 raw / 443 code → protocol 429 / 370（−146 / −73）；settings + contract = 489 / 322 → contract 391 / 316（−98 / −6）。

## 3. 删除/合并清单与理由

消失的文件（4 个，均为“同层耦合过细/重复宿主”）：

1. **`dsh-settings.mjs` → `dsh-contract.mjs`**。它只依赖 contract，是 contract 中 `DSH_SETTINGS_OPERATIONS` 的薄封装（错误类、请求映射、session 基类）。合并后 bridge/plugin 侧的“只依赖 contract”约束不变，import 方（`dsh-control`/`dsh-settings-api`/`dsh-settings-migrate`/`dsh-contract.test.mjs`）同步改一行 import。
2. **`dsh-bridge/framer.mjs` + `handlers.mjs` + `specifier.mjs` → `dsh-bridge/protocol.mjs`**。三个文件都只在 bridge 进程内使用，彼此是“framing / 方法处理 / 路径→file URL”三件套；`protocol.mjs` 是 `check-dsh.mjs`、`real-dsh.mjs`、`dsh-tool-surface`、`dsh-bridge.test` 的既有入口。合并后导出面完整保留（`DshBridgeFramer`、`MAX_FRAME_BYTES`、`createBridgeHandlers`、`bridgeErrorFrame`、`NOT_READY_CODE`、`DshBridgeError`、`BRIDGE_ID`、`BRIDGE_VERSION`、`importableModuleUrl`、`wireDshBridge`），`check-dsh.mjs` 未改。
3. **`dsh-bridge.mjs` 的死兼容分支**。0.2.2 不装 loader 的 `internal` 包，v2 的 minimum 已是 0.3.0-rc.1（rc.1/rc.3 均有 `loader.internal`），且该函数不带 `loader` 调用，分支不可达；改为单一 `bundleRequire` 路径。

真实代码压缩（非注释）：
- `dsh-settings-api.mjs`：`fail(status,message)` 统一 HTTP 错误信封；发现文档校验合并；`processIsAlive`/`readName` 收紧。
- `dsh-bridge/protocol.mjs`：`rawId/trimId` 统一 4 个 session 方法的 id 校验；`writeFrame/forward` 合并 try/catch；JSON-RPC 错误映射保持逐字不变。
- `dsh-plugin/index.mjs`：`sessionIdOf`/`refuse` 辅助；bind 记录字面量合并。
- `dsh-control.mjs`：`_settings` 直接承担 `_bridge`，`_startError` 复用 `_refusal`。
- `dsh-turn.mjs` / `dsh-session-book.mjs`：对象字面量/单行方法合并。
- 注释压缩单独列出：601 → 203 行（−398）、空行 278 → 253（−25）。**这部分不计入“删架构代码”**，只是把复述 SPEC 的段落收敛成一行“why”，关键不变量（U+2028 帧、CRLF、multibyte、0600 token、loopback、Windows `.cmd`、settings conflict 重试、fence/tombstone 语义）全部保留。

## 4. 测试与校验（全绿）

| 套件 | 结果 |
|---|---|
| daemon 全量 `node --test packages/daemon/test/*.test.mjs` | **2320 tests / 2308 pass / 0 fail / 12 skipped**（= 基线） |
| DSH 专项 `packages/daemon/test/dsh-*.test.mjs` | 295 / 294 pass / 0 fail / 1 skipped |
| CLI 全量 `packages/cli/test/*.test.mjs` | 605 / 602 pass / 0 fail / 3 skipped |
| `npm run check` | exit 0 |
| 导出面审计 | 12 个保留文件与 4 个被并文件的所有基线 export 均存在 |

live DSH 套件（`dsh-tool-surface`、`real-dsh` 等）在 dsh 0.3.0-rc.3 上实际运行通过；bridge 文件合并后 `check-dsh` 的 `new DshBridgeFramer(` 路径不变。

## 5. 与 perf 分支的接口

- `dsh-client.mjs`、`runtime/drivers/dsh.mjs`、`dsh-worker.mjs`、`runtime/engine.mjs` 零改动。
- `dsh-runtime.mjs` 的 re-export 块逐项保留（`buildDshPatch`、`sanitizeDshEnv`、`prepareDshEnvironment`、`dshProfilePatchHash`、`parseDshModel`、`dshModelSelection`、`dshLaunchArgs`、`dshCommand`、`writeDshPatch` 及 contract 的 22 个符号），perf 侧 import 不需要任何改动。
- `dsh-bridge/protocol.mjs` 的导出面是 `check-dsh.mjs` 与全部既有测试的入口，保持兼容。

## 6. 50% 不可达的证据，以及三条会破坏行为的路径

**证据**：B 组当前纯代码行 2102 > 1582（raw 目标）。raw 行里能再压的只有 203 注释 + 253 空行 = 456 行；全部压掉仍剩 2102 code。要到达 1582 需再删 ~520 行**行为代码**，而 B 组行为被 2320 个 daemon 测试（其中 295 个 DSH 测试直接覆盖本组模块）钉住。

| 路径 | 要删什么 | 直接影响的测试 |
|---|---|---|
| a | live settings 端点：`dsh-settings-api.mjs` 的 `createDshSettingsApi`/`startDshSettingsApi`/`ensureDshSettingsApi`/`DshSettingsClient`（~372 raw / 325 code） | `dsh-settings-api.test.mjs`(12)、`dsh-session-lifecycle.test.mjs`(12)、`dsh-contract.test.mjs` 的 HTTP envelope 用例 |
| b | 0.2.x 迁移：`dsh-settings-migrate.mjs`（143 raw / 122 code） | `dsh-settings-migrate.test.mjs`(9)、daemon 启动路径 |
| c | model catalogue/credentials bridge handlers（protocol 内 `models`/`modelInfo`/`modelSelect`/`settings*`/`credentials*`，~200 raw） | `dsh-bridge.test.mjs` 的 v2 用例（~15）、`dsh-tool-surface`、`check-dsh` |

三条都改变对外行为（a 断开运行中 daemon 的 live 设置；b 让 0.2.x 升级实例丢 model 路由；c 让 `ovsa dsh model` 无法列模型/写凭据）。按要求**未执行**。

## 7. 风险与后续

1. **文档密度下降**：注释 601→203，SPEC 引用仍在但散文减少；设计细节以 `superagent/docs` 与 SPEC 为准。
2. **模块边界变化**：`dsh-bridge/protocol.mjs` 现同时承载 framing/handlers/路由；`dsh-contract.mjs` 现含 settings 封装。二者仍是“DSH 进程内、只依赖 contract + Node builtins”的自洽边界，`dsh-contract.test.mjs` 的 import 白名单测试通过。
3. **全局目标**：按 lead 公式（A 2589 + B-rewritten 1157 + driver/worker 719 = 4465），本分支后约 2200 + 953 + 719 = 3872（−13.3%）；即使 perf 把 driver/worker 减半（360），全局约 3513（−21.3%），距 2230 仍需特性删减，建议在最终报告里沿用本报告 §6 的口径说明。
4. 未提交任何测试删除或断言弱化；`DSH_WIRE_FILES` 随被并文件同步缩减（协议文件本身仍在名单内，literal 检查覆盖未降）。
