# 形式化经验（Experience）导读

本文是 `experience-dag.md` 的概览版：讲清楚 exp 怎么组织、运行时怎么用、怎么用形式化方式定义和更新。
实现细节、API 字段和边界条件以 `experience-dag.md` 和代码为准。

## 1. 一句话概括

一条 Experience 是一个 **无量词 SMT-LIB 2.6 程序**：声明"运行时可观察的状态变量"，
用逻辑公式写"在什么条件下该提醒什么"。运行时由 LLM 只负责**判断变量取值**，
**是否触发哪条提醒由 Z3 确定性推出**；学习时由 LLM 改写这个程序，
系统用 Z3 校验、用反馈统计和回测把关。

```text
           学习（离线）                              使用（在线）
Session ─► Trajectory ─► Case 收件箱 ─► 改写 exp ─► 写入库 ─► advice 检索 ─► 判断变量 ─► Z3 推出提醒 ─► 注入 agent
   ▲                                   │  Z3 校验 / 回测门                                              │
   └────────── action_scores（提醒是否有用）◄──────────────────────────────────────────────────────────────┘
```

## 预备知识：SMT-LIB 与 Z3 是怎么运作的

后文的"校验""推导""等价判断"都只用到 Z3 的一个能力。这一章用几个小例子讲清楚，所有例子都在本地 Z3 上实际跑过。

### 两句话说明

- **SMT-LIB** 是一种写逻辑约束的标准文本格式：用 `declare-const` 声明变量，用 `assert` 写约束。它是 S-表达式，运算符写在最前面：`(> x 2)` 就是 x > 2，`(=> A B)` 就是"A 蕴含 B"。
- **Z3** 是一个开源求解器，读入 SMT-LIB 后只回答一个问题：**这些约束能不能同时成立？** 能，就返回 `sat`，并给出一组取值（model）；不能，就返回 `unsat`。

### 例 1：sat 与 unsat

```lisp
(declare-const x Int)
(assert (> x 2))
(assert (< x 5))
```

Z3 返回 sat，取值 x = 3。再加一条 `(assert (> x 10))`，就变成 unsat。

关键思路：我们从不直接问 Z3"这条规则对不对"，而是问"**能不能找到一个反例**"。找不到反例（unsat），就说明某件事必然成立。后面所有用法都是这个套路。

### 例 2：为什么要用三值的 Kleene

如果用 Bool 声明"邮编是否重复"，那么在还没观察到时，Z3 会自己挑 true 或 false 来凑出一个解，"不知道"就被悄悄当成了"知道"。所以我们声明一个三值类型：

```lisp
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const dup Kleene)
```

运行时没有证据，就显式写入 `(= dup KUnknown)`，这样条件 `(= dup KTrue)` 就不可能成立。

### 例 3：一条规则怎么"触发"

规则写成蕴含：条件成立 → `_ack`（必须提醒）。

```lisp
(declare-const _ack Bool)
(assert (=> (= dup KTrue) _ack))
```

运行时的做法是：先假设"不提醒"（`_ack = false`），再代入观察到的值，问 Z3 这样是否矛盾。

| dup 的取值 | Z3 结果 | 含义 |
|---|---|---|
| KTrue | unsat | 不提醒就违反规则，所以**触发** |
| KFalse | sat | 不提醒也没问题，不触发 |
| KUnknown | sat | 证据不足，不触发 |

也就是说：**一条规则触发，当且仅当"不提醒"与它矛盾**。`_ack` 就是这个"提醒"开关，所有规则共用同一个。

### 例 4：规则很多时，用 unsat core 找出是哪几条

给每条规则配一个开关变量（代码里叫 `__track_i`），t1 等价于规则 1，t2 等价于规则 2：

```lisp
(assert (= t1 (=> (= dup KTrue) _ack)))
(assert (= t2 (=> (and (= dup KTrue) (= has_name KTrue)) _ack)))
; 观察到：dup = KTrue，has_name = KUnknown；假设 _ack = false
```

带着 t1、t2 一起问 Z3，结果是 unsat，**unsat core = [t1]**。unsat core 就是"导致矛盾的最小那几条假设"，也就是此刻必须触发的规则。t2 因为 has_name 还未知，不在 core 里。
代码 `advance_smt_instance` 会把 core 里的规则记为已触发并移出，然后再问一次，直到剩下的规则不再产生矛盾。

### 例 5：最小触发条件

规则是 `(=> (or (= a KTrue) (= b KTrue)) _ack)`，观察到 a、b、c 都是 KTrue。给 agent 看的"适用条件"应该只保留必要的那一条。
做法：每个观察值也配一个开关（fa、fb、fc），从后往前逐个去掉；去掉某个开关后如果仍然矛盾，说明它是多余的。

| 去掉 | 剩余 | Z3 | 结论 |
|---|---|---|---|
| fc | fa、fb | unsat | c 与规则无关，删掉 |
| fb | fa | unsat | b 多余，删掉 |
| fa | （空） | sat | a 必需，保留 |

最终适用条件只有 a。这就是"1-最小"：剩下的每一条都不能再去掉。

### 例 6：非空性检查，拒绝永远不会触发的死规则

领域公理说"有 a 就一定没有 b"，规则却要求 a 和 b 同时成立：

```lisp
(assert (=> (= a KTrue) (= b KFalse)))                         ; 领域公理
(assert (! (=> (and (= a KTrue) (= b KTrue)) _ack) :named r))
```

编译时问 Z3：在公理成立的前提下，是否存在某个状态能让 r 触发（公理 ∧ 不提醒 ∧ 违反 r）？Z3 返回 unsat，说明不存在。r 是一条死规则，系统拒绝写入，并让模型修复。

### 例 7：判断两版规则是不是只换了个说法

- v0：`(=> (and (= a KTrue) (= b KTrue)) _ack)`
- v1：`(=> (not (or (not (= a KTrue)) (not (= b KTrue)))) _ack)`

问 Z3"是否存在一种状态，让一版触发而另一版不触发"（把两版的触发条件做异或）。结果是 unsat，说明两版逻辑等价，这次改写算作没有变化。
如果把 v1 换成只看 a 的 `(=> (= a KTrue) _ack)`，Z3 会返回 sat，并给出反例 a = KTrue、b = KUnknown：在这个状态下，两版的行为不同。
实际的 `smt_rules_equivalent` 在比较之前，还会先把两版中改了名的变量和枚举对齐。

### 小结

| 我们想知道 | 交给 Z3 的问题 | 结果为 unsat 表示 |
|---|---|---|
| 某条规则此刻是否触发 | 观察值 ∧ 不提醒 ∧ 规则 | 必须提醒 |
| 哪些规则触发 | 带上各规则的开关一起问，取 unsat core | core 里的规则就是 |
| 最小适用条件 | 逐个去掉观察值再问 | 去掉后仍矛盾的观察值是多余的 |
| 规则是不是死规则 | 公理 ∧ 不提醒 ∧ 违反规则 | 永远不会触发，拒绝写入 |
| 两版规则是否等价 | 两版触发条件做异或 | 逻辑等价 |

Z3 不做任何"判断事实"的工作，事实由 LLM 判断；Z3 只负责从这些事实出发，确定性地推出结论。

## 2. 组织方式

### 2.1 三类记忆

| 记忆 | 路径 | 作用 |
|---|---|---|
| Case | `memories/cases/{case_name}.md` | 一个**业务领域**（不是一道题）：domain、description、rubric |
| Trajectory | `memories/trajectories/{case_name}/...` | 一次执行的事实记录：上下文规则、步骤、评测结果、`action_scores`；不可变 |
| Experience | `memories/experiences/{case_name}.md` | 该 Case 唯一的形式化经验，名字与 Case 一一对应 |

一个 Case 只拥有一条同名 Experience；同一领域内不同任务的差异，用 exp 内部的条件分支表达，而不是拆成多条 exp。

### 2.2 Experience 文件的组成

`content` 字段是一段完整、独立的 SMT-LIB 程序；系统字段 `action_feedback` 存反馈统计（模型不可写）。
程序内按职责分为六块：

| 块 | 语法 | 含义 |
|---|---|---|
| 适用范围 | `(set-info :applicability "...")` | 这条 exp 什么时候相关，用于检索排序 |
| 领域类型 | `Kleene`、自定义枚举 + `:choices-<Sort>` | 三值布尔（真/假/未知）与互斥分类 |
| 状态变量 | `declare-const` + 一条取值来源 | 运行时要判断的事实 |
| 规则 | `(assert (! 公式 :named 规则名))` + 动作 | 条件成立时做什么 |
| 失败路线 | `define-fun` + `:refuted-<名>` | 试过但被判无用的旧指令，不下发 |
| 足迹 | `:trace-<名>` | 系统生成的 useful / not_useful / unscored 统计与证据，只读 |

### 2.3 状态变量与取值来源

每个状态变量（`_ack` 除外）**必须恰好有一条**取值来源（grounding）：

| 来源 | 写法 | 取值方式 |
|---|---|---|
| 观察 | `:check-<var> "一个原子事实"` | 从对话/工具结果中判断 |
| 询问用户 | `:ask-<var> "问题"` | 需要用户回答后才知道 |
| 调用工具 | `:call-<var> "{tool_name, param_suggest, result_question}"` | 需要工具结果后才知道 |
| 探针 | `:probe-<var> "pending_tool:x / tool_called:x / checkpoint:..."` | 确定性规则判断，零 LLM |

布尔事实用 `Kleene`：没有证据时是 `KUnknown`，所以 `(= x KTrue)`、`(= x KFalse)` 这类条件在证据不足时**不会误触发**。
枚举同理，保留一个"未知"构造子。

### 2.4 两种规则

- **Mode A：直接动作。** `(assert (! (=> 条件 _ack) :named r))`，并绑定 `:tell-r`（提醒）、
  `:ask_action-r`（让 agent 问用户）或 `:call_action-r`（建议调用工具）。
  `_ack` 是统一的"动作汇点"：运行时假设 `_ack=false`，若此时规则被违反，就说明它该触发。
- **Mode B：分阶段取值。** `(assert (! (=> 条件 (not (= var KUnknown))) :named r))` 加上
  `(set-info :resolves-r "var")`：条件成立但 `var` 仍未知时，下发 `var` 对应的 ask/call 建议；
  拿到值后，依赖 `var` 的下游规则自动生效。

`slot_name`（Mode A 是规则名，Mode B 是变量名）是动作的稳定身份，反馈统计按它累计。

### 2.5 真实例子（SpreadsheetBench 数据整合 Case，节选）

```lisp
(set-logic ALL)
(set-info :applicability "多来源学校表格整合，按清洗后邮编从 URN lookup 匹配 ESTAB ...")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)

; 状态变量 + 取值来源
(declare-const duplicate_postcode Kleene)
(set-info :check-duplicate_postcode "当前规范化邮编在 URN lookup 中对应多于一行 ESTAB")

; 现行规则（Mode A）
(set-info :tell-remind_duplicate_postcode_name "邮编重复时，按原 MATCH 语义返回首条 ESTAB；不要用校名或 DfE Number 覆盖 ...")
(assert (! (=> (= duplicate_postcode KTrue) _ack) :named remind_duplicate_postcode_name))

; 失败路线：条件 + 旧指令，不下发
(define-fun remind_duplicate_postcode_name_refuted () Bool (= duplicate_postcode KTrue))
(set-info :refuted-remind_duplicate_postcode_name_refuted "邮编重复时，不要直接取 MATCH 首条；用校名匹配 ...")

; 足迹（系统生成）
(set-info :trace-remind_duplicate_postcode_name_refuted "useful 0 / not_useful 4 / unscored 1 | not_useful: ...")
```

## 3. 使用方式（运行时）

### 3.1 调用入口

agent 侧通过 `POST /api/v1/search/search`，`mode="advice"`，传入当前对话 `state`。
服务端无状态：每次请求都读取最新 exp、重新判断。

### 3.2 一次 advice 的计算过程

1. **召回**：向量检索最多 10 个 exp 候选。
2. **相关性 + 变量判断（一次批量调用）**：决策器（`jev` 或 `vlm`）同时回答
   "每个候选 exp 与当前需求的相关度（0–4 分）"和"各状态变量的取值"。
   相关度 ≥ `relevance_threshold`（默认 0.7）的 exp 才会被选中，最多 `limit` 条。
   `:probe-` 变量不调用模型，直接按规则判断。
3. **Z3 推导**：把已知变量代入，未知变量置为 `KUnknown`，假设 `_ack=false`，
   对尚未完成的 `:named` 断言做 unsat core 提取；落在 core 里的断言就是"现在必须触发"的规则。
4. **最小触发条件**：对每条触发的规则，Z3 求出 1-最小的充分条件集合，作为提醒的"适用条件"一起返回。
   `or` 只保留一个实际成立的分支；未赋值或无关变量不出现。
5. **下发与去重**：客户端按 `(exp URI, slot_name, 指令文本)` 去重，只在真正插入上下文后登记。

agent 看到的样子：

```markdown
[Experience Reminder]

### 建议 1
**适用条件**
- 当前规范化邮编在 URN lookup 中对应多于一行 ESTAB。
**建议**
邮编重复时，按原 MATCH 语义返回首条 ESTAB；……
```

agent 只看到"适用条件 + 建议"，看不到 exp 源码、`:refuted-` 或 `:trace-`。

### 3.3 关键性质

- **模型只判断事实，不决定行为**：哪条规则触发由 Z3 确定，同样的变量取值总是得到同样的提醒。
- **证据不足就不触发**：未知值不会满足 `(= x KTrue)`。
- **下发不等于执行**：下发 ask/call 建议不代表用户已经确认、工具已经调用；后续依赖要靠新的状态变量或探针来判断。

## 4. 形式化定义：编译期校验

每次写入前，`openviking/session/memory/experience/smt.py` 用受限 S-表达式解析器加 Z3 做全量校验，不通过就拒绝写入，并把错误交给模型修复：

| 检查 | 内容 |
|---|---|
| 语法白名单 | 只允许 `set-logic / set-option / set-info / declare-datatypes / declare-const / define-fun / assert`；禁止 `forall/exists`、递归定义、`check-sat` 等 |
| 命名空间 | 所有 sort、构造子、变量、函数、规则名共享一个全局命名空间，不可重名；不得以 `__` 开头 |
| 一一绑定 | 每个状态变量恰好一条 `:check-/:ask-/:call-/:probe-` |
| 动作绑定 | 每条 `:tell-/:ask_action-/:call_action-` 对应一条同名 `:named` 断言；`:resolves-` 指向 ask/call 变量 |
| 领域可满足 | 不带 `_ack` 的公理集合 `__dom` 在 Z3 中可满足 |
| **非空性（Non-Vacuity）** | 对每条规则 φ，`__dom ∧ ¬_ack ∧ ¬φ` 必须可满足，即存在一种状态会触发它，杜绝永远不触发的死规则 |
| 失败路线 | `:refuted-<名>` 必须指向一个无参、返回 Bool 的 `define-fun` |
| 规模 | 变量数 + 规则数 ≤ 256，总大小 ≤ 256 KiB |
| 失败路线重叠 | 某条 `:tell-` 的文字与某条 `:refuted-` 相同（忽略空白）时，`__dom ∧ ¬_ack ∧ ¬φ ∧ 失败条件` 必须不可满足，否则拒绝并给出反例 |
| 控制面隔离 | `:call-` 中不得出现 `search_advice` / `read_experience` 等记忆检索工具 |

另外有两个形式化工具：

- `smt_rules_equivalent(d0, d1)`：在变量/枚举改名的意义下，判断两版规则是否逻辑等价，用于拒绝"换个说法但逻辑不变"的改写。
- `solve_delivery_witness`：从已下发的提醒反推当时必然成立的条件，用于回测。

## 5. 更新经验

### 5.1 学习流水线

```text
Phase 1  Session commit
  └─ 每个 (Case, Session) 抽取一条 Trajectory：context_rules / steps / evaluation_criteria / action_scores
     └─ 标记 experience_update.state = pending，进入该 Case 的收件箱
Phase 2  experiences/learn
  ├─ 按 Case 认领收件箱，按批（默认最多 16 条）串行更新
  ├─ 对每条失败轨迹，向量检索最多 1 条同 Case 的历史成功轨迹作为对照
  ├─ 先记录反馈：action_scores 累加到 exp 的 action_feedback
  ├─ LLM 对比成功/失败轨迹，输出 Python SDK 程序：create / 编辑 content / 不改
  ├─ Z3 编译校验（第 4 节），失败则让模型修复
  ├─ 更新门（gate）回测，决定接受 / 保留 / 拒绝
  └─ 写入：sync_experience_history 处理失败路线和足迹，轨迹标记 applied / no_op / failed
```

### 5.2 提醒有用性反馈（action_scores）

抽取 Trajectory 时，模型对本次**实际下发**的每条提醒按 `exp URI + slot_name` 打分：

- `score: 1`：有证据表明它带来了目标收益（纠正决策、补充必要信息、推进任务）。
- `score: -1`：有证据表明它带来副作用，或者它规定的写法恰好就是评测判错的那一处。
- 省略 score：不适用、未采纳或证据不足，计入 unscored。

打分前先锚定评测指出的错误点，再回溯是哪条提醒导致的；整题成败本身不能直接决定某条提醒的分数。
结果累加到 exp 的 `action_feedback`（`useful_count / not_useful_count / unscored_count` + 最新证据）。

更新 prompt 里会把统计压缩成两组展示给学习模型：

- **unchanged**：≥10 次评分且正向比例 ≥90%，本轮不许改写或删除，也不许改变触发条件。
- **revise**：≥10 次评分且负向比例 ≥30%，需核对证据后修正或删除。

阈值在 `ov.conf` 的 `memory.action_feedback` 中配置。

### 5.3 失败路线：把"试过但没用的做法"写进经验本身

**要解决的问题。** 学习模型每轮只能看到经验的当前版本。如果某条提醒被证明有害后改写了，旧写法连同它的负面反馈就一起消失；
下一轮模型看到同样的失败，很可能又想出那条旧写法，于是在几个方案之间来回改。
SpreadsheetBench 的邮编匹配任务就是这样：对"邮编重复时选哪一行"，模型先后试过"按校名挑""先校名再首条""直接取首条"，每一种都被评测判过错。

**什么时候自动保存。** 每次写入经验时，`feedback.sync_experience_history` 比较新旧两版。某条 `:tell-` 提醒
**有过至少一次 not_useful 反馈**，并且这次**文字被改了或规则被删了**，就会被转成一条失败路线。只有正面反馈的提醒被改写时不生成。

**保存成什么样。** 以第一次失败为例，旧规则是：

```lisp
(set-info :tell-remind_duplicate_postcode_name "邮编重复时，不要直接取首条；按校名匹配 ……")
(assert (! (=> (= duplicate_postcode KTrue) _ack) :named remind_duplicate_postcode_name))
```

模型把它改写之后，系统在新版末尾追加了三样东西：

```lisp
; ① 旧规则的触发条件，原样保留成一个命名公式
(define-fun remind_duplicate_postcode_name_refuted () Bool (= duplicate_postcode KTrue))
; ② 当时下发的旧指令原文
(set-info :refuted-remind_duplicate_postcode_name_refuted "邮编重复时，不要直接取首条；按校名匹配 ……")
; ③ 足迹：这条路线累计的反馈和证据（系统生成，每次保存都重写）
(set-info :trace-remind_duplicate_postcode_name_refuted "useful 0 / not_useful 4 / unscored 1 | not_useful: …该子句排除了简单首条匹配这一合法选项，导致重复邮编行可能选错 ESTAB")
```

- 触发条件的提取：规则是 `(=> A _ack)` 时直接取 A；其他形式取"不提醒时规则被违反"的条件 `¬φ[_ack:=false]`。
- **依赖的变量一起带上**：旧条件用到、但新版已删除的变量，会连同它的观察说明一起复制过来，保证这段记录单独看也读得懂、也能编译通过。
  追加后整条经验会重新编译一遍，不合法就放弃这条记录。
- **反馈统计跟着迁移**：旧提醒累计的 useful / not_useful 次数和证据转到失败路线名下，不会因为改写而清零。
- **同一指令再次失败时复用记录**：如果后来又有提醒用了一模一样的旧指令并再次失败，计数累加到原记录上，而不是新建一条。
- 每条经验最多保留 8 条失败路线。
- 足迹 `:trace-` 对现行规则和失败路线都会生成，格式为 `useful u / not_useful n / unscored s | not_useful: 证据 | useful: 证据`。
  编译器忽略这些行，模型改了也会在下次保存时被覆盖。

**保存后怎么用上。**

- **对 agent 完全不可见。** 运行时只有现行规则参与 Z3 推导；失败路线只是一个命名公式，不会触发，agent 也看不到。
- **对学习模型每次可见。** 学习时，整条经验（包括失败路线和足迹）作为当前版本放进 prompt。写作契约（`experiences.yaml`）要求：
  - 在条件重叠时，不要再提出与失败路线等价的做法；要么换做法，要么把条件收窄到证据确实不同的地方；
  - 同一路线既有 useful 又有 not_useful 时，拆开它的条件；
  - 新证据表明某条失败路线其实是对的，可以把它恢复成规则；也可以合并或删除失败路线。

**实际效果：邮编任务的路线演化。**

| 顺序 | 做法 | 条件 | 结局 |
|---|---|---|---|
| 1 | 不取首条，按校名挑 | 邮编重复 | 有害 4 次，转为 `_refuted` |
| 2 | 先按校名挑，失败再取首条 | 邮编重复 且 有校名（条件被收窄） | 有害 2 次，转为 `_refuted_2` |
| 3 | 按原 MATCH 语义取首条 | 邮编重复 | 有害 1 次，转为 `_refuted_3` |
| 4 | 先看在营状态（SCHSTATUS），再看校名，最后才取首条 | 邮编重复 且 有状态列 | 现行规则 |

每次新提出的做法都没有回到已经失败的方向；第 2 条在第 1 条的基础上收窄了条件，正是契约要求的"换条件或换做法"。

**SMT 在这里起了什么作用。** 只是"把条件取出来存下"的话，旧 Python 图也做得到：从根走到某个提醒的那条路径就是它的条件。
SMT 多出来的有两点：一是存下后整条经验会重新编译，Z3 保证这段记录合法、不矛盾；
二是 Z3 会判断"新规则的条件与某条失败路线在**某个可能状态下**是否同时成立"，把"不要重复失败做法"从靠模型自觉变成系统检查。
这一检查已在编译期实现（第 4 节"失败路线重叠"），第二点才是形式化真正能带来的，见第 6 节。

**目前的局限。**

- "不要重复失败做法"现在由编译器强制，但只能拦住指令文字完全相同的情形（忽略空白差异）；同义改写仍靠学习模型自觉。
- 判断依据可能只有一两次反馈：第 3 条路线只有 1 次有害反馈就被转成失败路线，证据很薄，可能把对的做法误判为失败。

### 5.4 更新门（gate）：写入前回测

`openviking/session/train/gates/update_gate.py` 只对本批轨迹回测，不重放整条执行：

1. 对每条轨迹，用旧版 d0 和新版 d1 在**轨迹记录的变量取值**上推导下发集合 a0、a1。
   已下发的提醒能证明其祖先条件当时成立，所以会补充"强制这些祖先为真"的推导。
2. 以轨迹当时实际所用版本校准：去掉历史上从未下发的、补回实际下发但推导漏掉的。
3. 只有 a0 与 a1 不同的轨迹才需要评判；新增或改写的信息节点，每条轨迹统一问一次决策器。
4. 评判模型只看评测证据、轨迹和结果，不看标准答案，给出收益和损失。
   `score = (α·Σgain − β·Σloss) / N`：>0 接受写入，=0 保留不写，<0 拒绝。
5. 若 d0 与 d1 经 Z3 证明逻辑等价，直接视为无变化；若不等价但没有任何轨迹体现下发差异，保留不写（见 6.5 方向 2）。
6. 回测前先做冲突筛查：新增、改写或新近变得可同时触发的规则对，统一问一次评判模型，判定指令矛盾就拒绝写入（见 6.5 方向 3）。

### 5.5 其他写入期保护

- **实体 ID 门**（`gates/identifiers.py`）：提醒中出现会话里的具体订单号、用户号等实体 ID 时，拒绝写入并要求修复。
- **补丁合并**：同一目标的并发写入，走 `patch_merge_context_provider` 合并；合并时保留 `:refuted-`，`:trace-` 由系统重建。
- **slot 稳定**：指令不变时保留 slot 名，反馈历史才能延续。

## 6. 与旧 Python DSL 方案的真正区别

### 6.1 旧方案是什么样

旧版经验是一段 Python 程序，用 `dag = workflow("...")` 建一张图：节点有 check / ask / call / choose / tell，
边用 `.then`、`.if_true`、`.if_false`、`.case("标签", 目标)` 连接；多条 `.then` 汇到同一个提醒，表示"这些条件都满足"。
运行时同样由模型判断各节点的取值，再沿图确定性地走到 tell 节点。

### 6.2 两种方案都能做到的（不是 SMT 带来的）

| 能力 | 说明 |
|---|---|
| 结构化表示 | 都是"条件 + 动作"的显式结构，不是一段自由文字 |
| 确定性推出提醒 | 给定一组变量取值，都能确定地算出该下发哪些提醒 |
| 按 slot 记账 | 每个提醒都有稳定身份，反馈统计都能按它累计 |
| 在记录值上回放 | 拿轨迹记录的取值，新旧两版各算一遍，比较下发集合 |
| 取出提醒的条件 | Python 里是从根到 tell 的路径，SMT 里是 `=>` 左边的公式 |

所以"让什么时候提醒变成可计算、可比较、可记账的对象"并不是 SMT 独有的，旧方案也做到了。

### 6.3 SMT 真正多出来的：对"所有可能状态"提问

旧方案只能回答"**在这一组取值下**会发生什么"。SMT 加 Z3 能回答"**是否存在某个状态**使得……"或"**所有状态下**都……"，
而且未知（`KUnknown`）也算一种状态。下面这些功能都属于这一类：

| 功能 | 要回答的问题 | 本次实验中的情况 |
|---|---|---|
| 等价判断 `smt_rules_equivalent` | 是否存在一个状态，让新旧两版下发不同 | 调用 9 次，0 次判定等价，没起到拦截作用 |
| 死规则检查（非空性） | 是否存在一个状态能触发这条规则 | 每次写入都校验；当前日志级别看不到拒绝记录，无法确认是否拦截过 |
| 下发反推 `solve_delivery_witness` | 已知实际下发了哪些提醒，当时哪些条件必然成立 | **实际在用**：更新门每次校准都靠它补全轨迹没记下的条件 |
| 最小触发条件 | 去掉哪些观察值后规则仍然必然触发 | 在用，但现有规则全是 `and`，结果基本等于路径本身，增益很小 |
| 失败路线重叠检查 | 是否存在一个状态，新规则与某条失败路线同时成立且指令相同 | 已实现，现有经验库中没有触发过 |
| 规则冲突筛查 | 是否存在一个状态，让两条共享变量的规则同时触发 | 已实现（学习 prompt 列出 + 更新门批量判断矛盾），尚无实验数据 |
| 分离条件合成 `separating_condition` | 在已记录的变量取值上，是否存在 ≤3 项的 DNF 覆盖全部 useful 轨迹、排除全部 not_useful 轨迹；不存在且有取值完全相同的正反例时，提示新增变量 | 已实现（学习 prompt 只读提示，样例取本批加最近 50 条归档轨迹，不调 LLM），尚无实验数据 |

**为什么旧方案很难做这些。** 要回答"是否存在某个状态"，Python 只能枚举：每个三值变量 3 种取值，n 个变量就是 3ⁿ 种状态。
现有经验有 26 个变量，3²⁶ ≈ 2.5 万亿；Int 变量更是无法枚举。Z3 不枚举，而是用约束求解直接给出 sat / unsat 和反例。

### 6.4 结论与代价

- 本次实验里，**真正发挥作用的 SMT 专属能力只有更新门的下发反推**；等价判断和死规则检查在跑，但没有触发过拦截。
  目前也没有"同样流程下 Python DSL vs SMT"的准确率对照，不能说 SMT 带来了分数提升。
- 失败路线重叠检查已经把写作契约里"不要重复失败做法"变成系统约束（见 6.5 方向 1）；其余潜在价值在还没做的检查上。
- 代价：SMT-LIB 对模型更难写，需要编译-修复循环；表达能力限于无量词逻辑，复杂的流程顺序要靠 Mode B 和探针间接表达。

### 6.5 下一步：把"对所有状态提问"变成实际收益

下面三个方向都只用到第 6.3 节那一个能力，例子沿用邮编任务的变量：`dup`（邮编重复）、`name`（有校名）、`status`（有在营状态列），均为 Kleene。
所有例子都在本地 Z3 上实际跑过。

**方向 1：失败路线重叠检查（写入时拒绝，已实现）。**
现在"不要重复失败做法"只靠模型自觉。改成系统检查：新规则的条件与某条失败路线的条件**可能同时成立**，且指令文字相同，就拒绝写入，并把反例状态交给模型修复。

| 失败路线条件 | 新规则条件（指令与失败路线相同） | Z3 | 结论 |
|---|---|---|---|
| `dup=KTrue` | `dup=KTrue ∧ name=KTrue` | sat，反例 dup=KTrue、name=KTrue | 只是把条件收窄，仍落在失败区域内，拒绝 |
| `dup=KTrue ∧ status=KFalse` | `dup=KTrue ∧ status=KTrue` | unsat | 两个区域不相交，允许：同样的做法换到证据确实不同的地方 |

第一行是"只收窄条件、不换做法"：所有满足新条件的状态都满足旧的失败条件。邮编任务第 2 条路线的条件也是这样收窄的，但它换了做法（先校名再首条），所以这个检查会放行它。
局限：Z3 只比较条件，"指令相同"只能按文字精确比较，换个说法就能绕过；要拦住同义改写，还需要模型判断。

**方向 2：改动影响区域检查（更新门）。**
更新门现在只在本批轨迹记录的取值上回测。新旧两版不等价时，Z3 给出的反例就是"两版行为不同的状态"；如果这些状态没有任何轨迹覆盖，说明改动影响了从没验证过的情形。

- 旧版 d0：`dup=KTrue` 时提醒；新版 d1：`dup=KTrue ∧ status=KTrue` 时提醒。
- 问"是否存在一个状态让两版不同"：sat，反例 dup=KTrue、status=**KUnknown**。即新版在"还不知道有没有状态列"时不再提醒，这是改写者很容易忽略的副作用。
- 本批轨迹的 status 全是 KTrue，排除这些状态后再问：仍然 sat（反例 status=KFalse）。所以这次改动对"无状态列"的情形没有任何证据支持。
- 原先的更新门在这里会出错：本批轨迹上两版下发完全相同（status=KTrue 时两版都提醒），回测看不出差异，于是**不评判直接接受**，改动的真实影响一次都没验证过。

已实现的规则（`update_gate.py`）：新旧两版**不等价**，但本批没有任何轨迹体现下发差异时，判为"保留不写"（neutral），候选版本照常记入报告的 `candidate_content`，等以后有轨迹覆盖到差异区域再评。
没有任何可回测轨迹（例如首次创建后的第一次改写）时仍然直接接受，否则经验永远无法起步。
目前只用"本批有没有体现差异"这个粗判据；用 Z3 反例精确判断"差异状态是否被轨迹覆盖"尚未实现。

**方向 3：规则冲突筛查（同一经验内已实现，跨经验未做）。**
Z3 判断不了两条指令文字是否矛盾，但能先找出"哪些规则可能在同一状态下一起触发"，只把这些规则对交给模型判断，调用量很小。

| 规则对 | Z3 | 结论 |
|---|---|---|
| A：`dup ∧ status=KTrue`（按在营状态筛选）；B：`dup ∧ name=KTrue`（按校名挑） | sat，dup、name、status 都为 KTrue | 会同时下发，交给模型判断是否矛盾 |
| A；C：`dup ∧ status=KFalse`（直接取首条） | unsat | 永远不会同时下发，无需检查 |

已实现，分两处：
- **学习 prompt**（`experience_context.py`）：展示当前经验时，附上"可同时触发的规则对"列表（最多 20 对），提醒学习模型检查指令是否矛盾，不增加模型调用。
- **更新门**（`update_gate.py`）：只检查新增、改写，或者旧版不会同时触发而新版会的规则对，一次模型调用批量判断，有矛盾就拒绝写入，矛盾原因进入拒绝证据，下一轮学习可见。模型调用失败时放行，照常回测。
- 两处都只看**共享至少一个变量**的规则对：变量完全不相交的规则对应独立关注点，跳过以免噪声；如果以后发现跨关注点的矛盾，再去掉这个过滤。
- **跨经验不做筛查**：不同 Case 的变量取值来源几乎不会相同，Z3 无法对齐，共享变量过滤下找不到规则对；去掉过滤又会让所有规则对都"可同时触发"，筛查失效。两条经验是否同时下发由 advice 的相关度判断决定，一个 Case 只有一条经验，阈值也会过滤掉不相关的经验，同时选中且指令矛盾的情况很少。目前由相关度判断兜底；如果实验中出现跨经验的矛盾提醒，再在 advice 运行时对同时下发的提醒做一次模型检查。

方向 1 已在 `smt.py` 的编译校验中实现（非空性检查之后），拒绝信息里带反例状态，交给模型修复；方向 2 已实现粗粒度版本（不等价但无差异轨迹则保留不写）；方向 3 已实现（学习 prompt 提示 + 更新门拒绝）。

## 7. 设计取舍与已知限制

- **LLM 判断事实，Z3 决定行为**：可解释、可回测，也能做等价性和非空性检查。代价是变量判断的准确率决定了上限。
- **反馈是模型的观察性判断，不是因果证明**：not_useful 也可能只是冗余或不适用，学习模型需要核对证据。
- **失败路线上限 8 条，不自动淘汰**：后续可以用 Z3 做区域分析，合并相邻的失败区域、发现与现行规则冲突的区域、标出混合足迹的区域。
- **评测只报告第一处不一致时**，反馈只能锚定这一处，其余错误需要多轮才能逐步暴露。
- **跨 exp 的冲突与路由**不做系统检查，由 advice 相关度判断兜底（原因见 6.5 方向 3）；同名 slot 在不同 exp 中独立计数。

## 8. 代码索引

| 模块 | 职责 |
|---|---|
| `prompts/templates/memory/experiences.yaml` | exp 的 schema 与写作规范（学习模型看到的契约） |
| `session/memory/experience/smt.py` | 解析、Z3 校验、运行时推导、最小触发条件、失败路线片段生成 |
| `session/memory/experience/dag.py` | 编译产物 `Dag`：变量、动作、`refuted` |
| `session/memory/experience/feedback.py` | `action_feedback` 累计、`sync_experience_history`（失败路线 + 足迹） |
| `session/memory/experience/trajectory_context.py` | 轨迹抽取与 `action_scores` 打分 prompt |
| `session/memory/experience/experience_context.py` | exp 更新 prompt |
| `service/experience_runtime.py`、`service/experience_dag_decider.py` | advice 检索、相关性与变量判断 |
| `session/train/gates/update_gate.py`、`experience_replay.py` | 写入前回测门 |
| `session/memory/memory_updater.py`、`session/train/components/policy_updater.py` | 写入路径，调用 `sync_experience_history` |
