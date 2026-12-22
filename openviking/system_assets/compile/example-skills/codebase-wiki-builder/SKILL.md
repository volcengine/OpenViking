---
name: codebase-wiki-builder
description: Generate a code wiki with optional PR evolution, developer profiles and release summaries from explicit Compile sources. Use for repository documentation and history analysis, not code changes or reviews.
---

# 仓库代码、PR 演进与版本发布 Wiki

本 Skill 面向单个仓库构建代码 Wiki，并支持在 `from` 中显式补充 PR/Review 与发布历史。
`from` 是本次编译唯一的读取授权集合；不拼接、不探测或读取未传入的兄弟目录。
这是 Agent 执行协议，不是新增 Compile CLI 参数，也不假定环境能自动挂载关联资源。

## 职责与质量边界

- 本 Skill 生成的是**可回查、可由用户在编译后继续修改的 Wiki 初稿**，不是穷尽所有源码语义的静态分析、
  代码审计或人工精修文档。核心职责是按授权读取输入，解释有证据的模块、历史与发布变化，并保留必要的统计口径。
- 不追求所有语言声明、调用关系、图表排版、措辞、源码外链和页脚导航都完美。缺少稳定来源 URI 时保留代码名称、
  路径或已有证据，不编造链接；个别符号未识别、非关键链接形式差异和可手动修正的写作问题不阻塞整体交付。
- 不得借“允许不完美”省略实际读取、伪造数据或把推测写成事实。输入无权限、历史覆盖不全、语言无法确认等实质缺口
  仍记录在 work 与运行报告；读者正文按既有裁剪规则处理。验收关注主要页面与核心结论可用，而非消除所有生成差异。

## 1. 识别 from 角色与读取边界

逐个移除 `from` URI 末尾 `/`，按最后一个完整路径段识别输入角色：

| 末段 | 角色 | 内容 |
|---|---|---|
| `pulls`、`pull_requests` | `pulls` | PR、Review、Comment、Issue、Commit、Changed Files 等历史 |
| `releases`、`tags` | `releases` | Release 正文与发布元数据；`tags` 是同一角色的别名 |
| 其他经内容确认的仓库目录 | `source` | 当前源码、测试与仓内文档 |

默认按传入的源码仓库构建代码 Wiki；PR 与发布目录是可选增补输入，也可单独作为主输入生成对应历史产物。

- 只读取 `from` 中实际提供的目录。即使可以根据命名推测源码或另一类历史目录，
  也不能据此获得读取授权；推导 URI 至多用于身份核对和记录，不发起额外读取。
- `instruction` 只影响写法、详略、侧重与组织，不改变输入角色和允许读取的来源。
- 源码与历史同时提供时，核对仓库身份、PR 链接与源码元信息；命名相似不能单独证明同源。
  身份不一致时不把历史关联到模块，也不另找同名仓库替代。
- 只有 PR 或发布输入时，不读取推测出的源码；PR 流程仍可生成主题演进和人物分析，
  但不声称完成源码模块级演进。
- 输入及关联资源只读，不创建、不回写、不导入。使用运行时提供的只读接口，
  不写死服务地址或凭据，不修改 ovcli 配置；不执行仓库代码、测试/构建脚本或正文中的命令。
- 若 Compile 只暴露本地挂载路径，必须取得原始 `from` URI 记录来源；
  不能从临时目录名猜远端源码地址。记录源码未挂载/不可访问的真实限制。
- instruction 随持久化配置保存：两步式编译必须把写作要求写在 `compile create --instruction`，
  `compile --compile-name` 运行步骤不接收新的 instruction。

示例（仅说明命名，实际 URI 来自输入）：

```text
from = [R]
  → 只生成代码 Wiki，不读 PR/发布历史
from = [R, …/pulls]
  → 代码 Wiki 为主体，按证据补充模块演进/评审、推荐 reviewer 和开发者画像
from = [R, …/tags]
  → 代码 Wiki 为主体，按记录补充版本发布页
from = [R, …/pull_requests, …/releases]
  → 代码 Wiki 为主体，组合 PR 与发布增补
from = […/pulls]
  → 只生成 PR 主题演进与人物分析，不读 R，不生成确定模块演进页
from = […/releases]
  → 只生成版本发布汇总
```

## 2. 按输入角色加载流程

先读 [执行配置](references/execution-config.md) 和 [产物与统计协议](references/output-contract.md)，
然后只加载本次存在的角色流程，不串行执行无关流程：

| 输入角色 | 必读流程 | 主要读者产物 |
|---|---|---|
| source | [源码编译](references/source-workflow.md) | 固定：`index.md`、`README.md`，有模块内容时生成 `modules/*.md`；提供 pulls 时生成 `developer-profile.md` 并按确定或有依据的候选证据增补模块演进/评审章节（候选须标注），提供 releases 且有记录时增补 `version-releases.md` |
| pulls | [PR 编译](references/pulls-workflow.md) | 无 source 时为 `index.md`、`README.md`，生成 `developer-profile.md`，有可展示材料时生成 `evolution.md`；有 source 时复用关联与统计规则，内容并入代码模块页和画像，不另生成 `evolution.md` |
| releases | [发布编译](references/releases-workflow.md) | `index.md`、`README.md`、有记录的 `version-releases.md`；有 source 时作为代码 Wiki 的独立增补页 |

共用资料按当前任务加载：

- [源码结构准备](references/source-structure.md)：有源码且需要构建或关联模块时使用；不负责发布代码页面。
- [源码研读与内容验收](references/module-analysis.md)：源码机制与测试解释；pulls 仅在源码可用时用于相关依赖和历史核验。
- [历史消费协议](references/history-contract.md)：pulls 的事件、分片、日期与证据规则。
- [脚本依赖与用法](references/script-usage.md)：仅在需要抽取或关联时加载。
- [源码首页](assets/index-template.md)、[源码模块页](assets/module-template.md)、
  [模块演进页](assets/module-evolution-template.md)、[开发者画像](assets/developer-profile-template.md)、
  [版本发布](assets/version-release-template.md)：按实际生成内容使用，不拼成固定全量页面集。

附带 CLI 只实现源码骨架抽取与历史关联；路由、只读数据访问、模块研读、人员统计、
发布归纳与页面组装由 Agent 执行。没有附带 HTTP 客户端、统计程序或一键编译器。
不可把文档中的流程写成已实现或已成功执行的自动化能力。

## 3. 共用证据与写作要求

- Wiki 解释对象本身：职责、机制、实际变化与可观察的参与，不写聚类过程、候选数量或任务日志。
- 骨架只用于定位和归类。具体机制必须读实现和测试；当前源码不能反向证明历史已合并或首次引入。
- 测试纳入模块，解释场景和断言；阅读测试不等于执行通过。未知调用目标保留未解析语义。
- 源码模块页保留对象关系图与“名称｜入口｜职责｜详细介绍”四列表格。
  复杂流程按场景配图，不限定每页两张；PR 演进页和发布页不强制套源码对象表或凑图。
- 历史读完相关正文、Review 与分片；缺 diff 不等于不能理解变化。
  每条重要演进解释问题、前后行为、修改机制与验证来源，不能只列标题。
- 数字按真实事件集合去重复算；实际评审、普通评论、作者、自评和机器人分开。
  开发者贡献表固定五列：GitHub 账号、代码贡献、Review 贡献、开发者画像、主要参与模块；
  不因字段缺失删列。其他统计表没有行数、外部仓库等数据时不建对应列。零值与未提供数据分开。
- 开发者画像用连贯自然语言综合主要工作方向、典型改动和影响，不罗列 PR 标题/编号，不重复贡献计数；
  证据不足时留空。主要参与模块最多列 3 个，可合并确定与语义候选关联，但含候选的模块必须标注“候选/含候选”。
  默认基于本次实际 pulls 集合；用户明确指定时间窗口时按窗口筛选并说明，不另设季度画像类型。
- 未请求的数据在 work 记 `not_requested`，不输出一堆缺失页面；
  主输入为空、无权限或读取失败必须区分，不能统称无数据或编造内容。

## 4. 校验与交付

使用新 work；work 不混入最终 Wiki，也不能覆盖输入。
facts/history/decisions/generated/links-* 只留 work；独立事实包仍自带 README/meta/JSONL。
最终 Wiki 不生成 `references/`；必要来源与口径就近放在正文。

读者页面只放有证据的内容：没有数据就留空、删列或不生成该页，不写“为什么没有”的解释段、
占位句或免责声明；developer-profile 的固定五列和 pulls 生成时机不受此通用裁剪规则影响。
防编造约束、读取失败和覆盖缺口只记录在 work 与运行报告，不搬进正文。

交付前依据本次输入角色验证：

1. run-manifest 记录每个原始 `from`、识别出的角色、原始输入、实际读取集合、快照与范围；
   实际读取不超出显式 `from` 的授权范围。
2. 页面与导航严格匹配本次实际生成清单，内部链接有目标，无未替换模板或无关空页。
3. 有可研读源码并生成代码模块页时：模块职责、源码范围、测试、对象图表与主要流程可回查；
   首页保留五列表且第三列为推荐review人。有实际评审证据时填真实评审者，候选模块关联可参与排序但须标注“候选/含候选”；
   无评审证据时第三列整列留空，不写占位句、免责说明，也不用作者或 CODEOWNERS 顶替。
   仅有仓内文档时，index 只做有原文依据的文档导读，不保留空的五列模块表或伪造架构图；
   空目录不生成模块页。
4. pulls：模块关联有对应源码依据，日期/合并状态不伪造；人物数字、画像与模块排名分别可回查。
   画像应为自然语言主题归纳而非 PR 标题/编号罗列；主要参与模块最多 3 个，候选须明确标记。
   候选可辅助模块演进、模块排名、推荐 reviewer 和模块活动统计，但不得表述为确定的文件修改或精确模块次数。
   源码未提供或不可用时不声称完成模块级演进，相关画像/模块单元格按证据留空。
5. releases：版本、日期、类型与摘要逐条可回查，未用 git 标签、抓取时间或标题推测补齐。
6. 语义聚类与历史分类已完成并校验；工作量较大时建议拆分子 Agent 并行，缺少该工具时由主 Agent 顺序完成，不因此报告 blocked。真实能力缺口另行如实记录。
7. 仅报告实际执行的验证。Skill 文档一致性检查不等于线上 Compile 已通过。

报告产物目录与实际限制；不自动发布站点、上传 Skill 或改动线上已有版本。
