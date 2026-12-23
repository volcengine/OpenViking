# 产物与统计协议

骨架与关联目录由附带 CLI 生成；模块定义、历史导出、人员明细、Wiki 和最终校验由执行 Agent 完成。
正文与 Mermaid 不能替代原始证据，数字必须可从明细重算。

## 工作目录与读者交付目录

`work` 和 `output` 是两个不互相包含的目录，均在目标源码仓库之外。
`work` 保存可追溯的分析过程；`output`（远端 Compile 的 `--to`）只接收读者需要的文档。
不能把工作目录整体同步到 Wiki，也不能仅把中间目录改名隐藏后继续上传。
这里是 Agent 组装协议，不改变两个已有 CLI 的参数或产物格式。

```text
<work>/                          # 不作为 Wiki 上传
  run-manifest.json              # Agent：参数、版本、阶段状态、模型/提示版本
  facts/                         # extract_facts.py，含 docs-only 情况
    README.md
    meta.json
    files.jsonl
    skeleton.jsonl
    module-candidates.jsonl
    directory-paths.jsonl
    readmes.jsonl                # 原路径、哈希、范围和 README 内容
    excluded.jsonl
    gaps.jsonl
  modules.json                   # LLM 聚类，主 Agent 冻结
  history/
    manifest.json                # Agent：来源、快照、窗口、各类覆盖/内容哈希
    events.jsonl                 # 标准化历史，保留源事件与正文
  links-initial/                 # link_history.py 首轮，保留任务供追溯
    meta.json
    module-catalog.json
    module-event-links.jsonl
    unlinked-events.jsonl
    accepted-decisions.jsonl
    task-manifest.json
    tasks/<task-id>.json
  decisions/
    <task-id>.jsonl              # 每个任务执行者独立写入
    decisions.jsonl              # 主 Agent 合并
    manifest.json               # Agent：模型/提示、任务结果文件与状态
  links-final/                   # 带 --decisions 重跑；结构与首轮相同
  generated/
    contributor-details.jsonl    # Agent：计数事件集合、角色、身份及窗口
    evidence-index.jsonl         # Agent：源码范围/快照/历史 URI 的引用映射
    unassigned-files.jsonl       # Agent：未进入模块的源码
    coverage.json               # Agent：解析、模块、历史、人员与页面缺口
    validation.json             # Agent：真实执行的检查及失败
  analysis/<module-id>.json       # 已读源码/测试/事件与问答证据
  drafts/<module-id>.md           # 草稿，验收后才进入 output

<output>/                        # 唯一的读者发布目录
  README.md                      # 阅读入口和导航
  index.md                       # 仅汇总本次实际生成的页面
  modules/<module-id>.md          # 有 source 时为代码页（可含 pulls 增补章节）；仅 pulls 且有源码依据时为演进页
  evolution.md                   # 仅无 source 的 pulls 主流程：跨模块/主题的 PR 演进
  developer-profile.md           # 只要 from 显式提供 pulls 就生成
  version-releases.md            # 提供 releases/tags 且有可读记录时生成
```

上表是所有输入组合的产物并集，不是每次都生成的固定目录。实际白名单：

| 显式输入角色 | 页面 | 不生成 |
|---|---|---|
| 仅 source | README、index、代码 modules（有模块内容时）、必要图表 | evolution、developer-profile、version-releases 及模块页历史章节 |
| source + pulls 和/或 releases | README、index、代码 modules（有模块内容时）与必要图表；提供 pulls 时生成 developer-profile，按实际数据追加模块页演进/评审章节，提供 releases 且有可读记录时生成 version-releases | 无数据支撑的演进/评审章节或版本页不留空壳；有 pulls 时也不另生成 evolution.md |
| 仅 pulls（无 source） | README、index、developer-profile；有可展示材料时生成 evolution | 完整代码模块页；未提供 releases 时不生成版本页 |
| pulls + source | 固定代码产物、developer-profile；按实际数据追加模块内演进/评审章节 | 独立 evolution、完整代码 Wiki 之外的第二套模块页；无数据时不生成空章节 |
| pulls + releases（无 source） | README、index、developer-profile；按实际数据生成 evolution、version-releases | modules、源码图表、完整代码模块页 |
| 仅 releases | README、index；有可读记录时生成 version-releases | modules、evolution、developer-profile、源码图表 |

每类输入独立判空：某一类为空只跳过它对应的页面、表格或章节，不影响其他有数据的输入；developer-profile 是例外，显式提供 pulls 时即使为空也生成，并保留固定五列。
只有全部已提供的主输入均确认为空时，不生成其他数据表、缺失页或解释为什么缺数据的段落；显式提供 pulls 时仍按前述例外生成 developer-profile；
读取失败在 work 与运行报告记录，不能冒充空数据或成功完成。
有部分材料时仅生成可支撑的目标页，缺口记入 work 与运行报告，不在正文解释；
所有入口、页脚与相对链接随实际页面裁剪。
work 中也只建立所运行阶段的目录；releases 不造空 facts/modules/history/links。
未提供的历史角色记 not_requested；已提供但未读到的历史记 unavailable 与原因，
不把未读取误写成 unavailable，也不把读取失败伪装成空数据。
最终 Wiki 不含 references/；Skill 自身 references/ 方法文件保留。

无候选任务时可直接将首轮关联作为最终关联，工作 manifest 指明实际目录。
只交付 facts 时，其内自带 README/meta 即可独立使用。
最终 Wiki 引用的源码需保留版本/哈希和范围；若不随包带源码，引用真实源码浏览地址，
不能仅留下本机临时路径。私有数据沿用原权限，不自动发布。
有稳定源码/PR URI 时直接引用；源码快照的行范围与读取内容哈希登记在 work 的 evidence-index，
不要把 snapshot ID 复制到每页页头。历史陈述链接事件正文，不只链接候选关联 JSONL。
来源与统计口径就近写在对应页面（模块页、开发者画像、版本发布），不再生成集中的 references/sources.md；
无稳定来源链接时必要证据片段保存在 work，不向读者目录倾倒过程文件。
若用户需要分析包，单独交付完整 work（事实包保持自包含）；默认 Wiki 不携带它。

发布前按允许目录逐个复制验收通过的页面并检查链接，禁止递归复制 work 到 output。
平台若自动同步某目录，就把该目录仅作为 output，分析工作另选沙箱位置。

## 骨架字段

`meta.json` 的实际 schema 为 `repository-outline-v1`：
`repo_id`、`repo`、`revision`、`source_sha256`、`status`、
`analysis_mode`、`counts`、`engines`、`versions`、`scope`、`warnings`。

- `analysis_mode` 为 outline/docs-only，`status` 为 complete/partial。
- `engines` 为实际使用的 python-ast/unparsed/header-unresolved；只有 Python 生成 AST symbol，其他语言保留文件级证据。
- complete 表示已登记源码的抽取未记 gap，不代表调用图或业务语义完整。
- `skeleton.jsonl` 记录声明路径、闭区间行号、行数、符号与原始来源；resolution 固定 syntax。
- `source_sha256` 汇总所有未排除文件的内容哈希与完整路径清单；`files.jsonl` 记录已登记源码及保守降级 `.h` 的哈希/总行数/前端。
  `.h` 为 `header-unknown` / `language_detection=unspecified`，提取器为 `header-unresolved`，
  只保留文件级候选并记录 `header-language-unspecified` gap；`.c` 按 unsupported/unparsed 保留文件级证据。
- `directory-paths.jsonl` 保留文件及目录路径。
- `module-candidates.jsonl` 含文件与声明候选，无识别源码时含 README 候选。
- 默认过滤和不可解析范围分别写 excluded/gaps；未知后缀在 `files.jsonl` 中没有逐文件记录，但仍保留路径并纳入 `source_sha256`。

## 模块定义

`modules.json` 是关联 CLI 直接读取的对象；以下为合成示例：

```json
{
  "repo_id": "repo-123",
  "revision": "<facts-meta-revision>",
  "modules": [
    {
      "module_id": "resource-lifecycle",
      "name": "资源生命周期",
      "description": "资源创建、查询、修改与删除",
      "reason": "四个入口围绕同一业务对象及校验、存储边界",
      "basis": "source-and-facts",
      "members": [
        {"symbol_id": "<actual-symbol-id>"},
        {"path": "src/resource.py", "start_line": 40, "end_line": 72}
      ]
    }
  ]
}
```

仓库与 revision 必须匹配骨架。每模块要求唯一非空 ID、名称、聚类理由和非空 members。
member 可以是现存符号 ID、文件/目录路径、文件中的有效行范围。
目录成员展开为当前快照的下属文件；`.` 或 `./` 表示仓库根目录并展开全部文件，不能附带单个文件的行范围；文件无范围代表文件级归属。
声明成员自动取得路径与行范围；若同时填 path 必须一致。
使用粗粒度目录成员时在工作记录说明；正文仍需通过源码阅读解释实际业务函数和对象。
空仓库没有任何成员时不运行关联 CLI，在 work/coverage.json 记录无可组织内容；
读者目录不生成空模块页或“无可组织内容”说明。只有 README/文档时可保存文档成员供盘点，
但不得把文档路径伪装成实现模块或代码调用证据。

同一文件/符号可属于多个模块。测试按被测功能加入 members，跨模块测试允许多归属。
实现、测试、支撑文件的角色另存 analysis 记录，保留现有 CLI schema 不变。
主 Agent 保存聚类决策和未分配范围；不能把 tests 或未解析语言整体作为非核心丢弃。
模块改名优先保留 module_id；拆分/合并记录沿革，并重建关联。

## 关联结果

`module-event-links.jsonl` 实际字段为：

```json
{
  "event_id": "example/repo-123/pull_request/42",
  "module_id": "resource-lifecycle",
  "method": "path",
  "resolution": "evidence-backed",
  "evidence": {
    "path": "src/resource.py",
    "side": "new",
    "event_revision": "<event-after-revision>",
    "module_revision": "<facts-meta-revision>",
    "granularity": "file",
    "reason": "path-hit"
  },
  "input_fingerprint": "<actual-input-fingerprint>"
}
```

| method | 含义 |
|---|---|
| symbol-id | 同 revision 的精确符号 ID |
| path | 文件路径归属，不宣称符号精度 |
| explicit-parent | 继承已有系统父事件的模块，evidence 保存 parent_event_id |
| llm-inferred | 子 Agent 或主 Agent 的候选归类，evidence 保存 reason/evidence_refs/task_id |

多条证据可指向同一 event/module pair，`link_records` 不等于关联事件数。
父关系继承 candidate 时仍为 candidate；不因传播升级。
`unlinked-events.jsonl` 包括 pending / abstained / classified-as-candidate / awaiting-parent / inherited-from-parent，
因此文件非空不一定表示还有未执行任务；`meta.pending_events` 只统计尚未回收的分类任务，
candidate/abstain 即使已处理，整体仍 partial。
实际任务/decisions 格式见 [脚本用法](script-usage.md)。

当前 matcher 按文件是否有命中判断缺口，不对每个 hunk 的未归属片段做完整审计；
主 Agent 仍须核对模块覆盖，不能将关联成功率等同于全 diff 的语义覆盖。

## 贡献者与评审员口径

Compile/Agent 计算并保存原始事件 ID 集合，不能接受模型直接自报累计数量。

| 角色/维度 | 统计单位 | 注意事项 |
|---|---|---|
| 已落地代码贡献 | 去重 merged PR 或未归属 PR 的可达 Commit | 同一 PR 的 Commit 不另加顶层贡献；squash 需合并证据 |
| 代码作者 | Commit author / 已明确的共同作者 | PR 作者单列；无 Commit 作者信息时只能称 PR 贡献者 |
| 提交执行者 | Commit committer | 不默认与 author 同一人 |
| 方案贡献者 | 未合并 PR | 单列，不加入已落地代码贡献 |
| 实际评审员 | 有 Review/评审内联意见的不同 PR 数 | 请求评审不计；自评、机器人及系统事件单列 |
| 评审活动量 | Review 次数、内联意见数 | 与已评审 PR 数分开 |
| 问题/讨论贡献者 | Issue、普通 Comment | 不默认视为代码作者或评审员 |

发生时间分别用 merged_at、独立 Commit committed_at、Review submitted_at、Comment/Issue created_at。
updated_at 不因编辑正文增加一次活动；缺时间单列。
缺 PR 数据只展示 Commit 维度；缺 Review 数据可展示实际可识别的内联意见，注明覆盖范围。
普通评论从 PR 继承模块仅表示该 PR 涉及该模块，不证明评论者逐个评审了相关文件。

默认不计算综合分。代码贡献名单按有确定证据的已落地贡献单元数排序，
评审名单按实际已评审 PR 数排序；并列按最近活动时间、稳定 actor ID。
候选关联数量单列，跨模块总数取事件集合并集。
默认展示全部符合条件人员，首页可按已记录的 Top N 截取。
同名不合并账号；身份映射需确认。历史参与不推断绩效、个人背景或当前正式职责。

首页模块表第三列“推荐review人”使用每模块的实际已评审 PR 数，取最高者、并列全部列出。
同一 reviewer 对同一 PR 的多次评审/行内意见去重；排除自评、机器人和仅受邀未评审者。
不将全仓评审频次直接套到各模块。确定关联的 reviewer 优先；候选模块关联也可参与排序，
但含候选的结果必须标注“候选/含候选”，人数写成“N 个 PR（含候选）”，不得称为精确模块评审次数。
缺少实际评审记录时该单元格留空，不写占位文字。推荐只说明历史参与线索，不授予 Owner 身份。

明细至少保存 module_id、actor_id、role、metric、count、event_ids、window、
resolution、identity_basis；count 必须等于其去重计数集合大小，另保留贡献单元去重映射。
“主要参与模块”只统计本人 authored 且 merged 的 PR，最多 3 个，可合并 evidence-backed 确定关联与 llm-inferred 候选；
默认按去重 PR 数排序，同一 PR/模块同时有确定和候选证据时只计一次并优先视为确定。
只有文件级或 hunk 级增删行可按模块归属时，才用模块行数作为次级排序依据；PR 级总行数不得分摊到模块。
含候选的模块必须标注“候选”或“含候选”。无 source、模块未冻结或无任何有依据的关联时留空。
模块级活动统计可使用候选，但必须分别保存 confirmed_pr_count 与 candidate_pr_count，页面不得把候选数表述为精确模块次数；
全仓 PR、Review 与增删行统计仍按原始事件精确计算，不需要模块关联。

## 输入组合与独立页

输入角色与授权规则以 execution-config 为准：from 显式提供源码、pulls 和/或 releases。
只有 source 时只编译源码；同时提供历史时，以代码为主体并按存在性并入增补。
pulls 只读取显式输入，源码也必须显式提供才可用于模块关联；releases 只读取发布记录。
读者页面目标与依赖读取是两个维度，不因为 pulls 需要源码就额外生成代码 Wiki。

`developer-profile.md`：只要 `from` 显式提供 pulls（包括 `[pulls]` 和 `[source, pulls]`）就生成；未提供 pulls 时不生成。
贡献表固定五列，开发者画像使用自然语言归纳，不在单元格堆叠 PR 标题、编号或评审计数；
代表 event IDs、正文依据和模块聚合明细保存在 work，不要求在画像单元格中罗列 PR 链接。

`version-releases.md`（消费 releases/tags；提供 releases 且有可读记录时生成）：

- 仅收录所提供 release 记录中可核验的版本、日期、类型、摘要；字段缺失单元格留空，不用文件/抓取时间替代。
- 未提供 releases 或记录为空时不生成本页、导航不出现，不造版本表；不以 git 标签临时拼版本页。

## 演进、图表与覆盖

每个演进主题包括时间/适用版本、问题背景、讨论方案、实际改动、验证状态、事件引用和参与者。
对没有 diff 的事件仍需读完正文及讨论，解释明确描述的变化；精确行级归属未知不能替代内容分析。
Issue→PR→Commit 链条必须有显式关系；语义相似只作候选解释。
图表中的调用关系需要回读源码或丰富事实证明，声明骨架不能直接支持运行流程图。

工作目录中的 `coverage.json` 分开记录：

- execution_status：complete/partial/blocked，表示流程是否执行完。
- analysis_mode：原样记录本包 meta 模式与 engines；外部语义事实另列，不覆盖原值。
- history_coverage：每种集合的 complete/partial/unavailable/not_requested。
- 模块成员与未分配文件、页面完成状态、候选/未关联事件、身份缺口及统计窗口。

validation 只记录已实际执行的检查，按所选流程应用相应门槛：
source 使用 module-analysis 的现状要求，pulls 使用其历史/证据要求及模块演进模板，
releases 核对完整发布记录，不套源码图表或历史关联门槛；未提供的输入不设验收项。
所有脚本成功不代表页面合格；不把“需回读核心逻辑”的占位页标记 complete。
依赖不可用时按本次输入角色缩小有证据的交付范围，不读取未授权输入或冒充完成。
