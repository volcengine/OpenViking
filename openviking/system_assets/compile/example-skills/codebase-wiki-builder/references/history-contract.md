# 已导入历史的消费协议

本协议供显式提供 pulls 或 pull_requests 输入的编译使用；pulls_uri 直接取对应的 `from` 目录。
源码只在 `from` 同时显式提供时读取和关联，未提供 pulls 时不加载历史，releases 不读取本集合。
不根据目录命名拼接或探测源码地址，也不规定 pulls 内部组织、导入排期、切分或向量化方式。
使用环境已有只读接口访问本次 pulls，不能虚构 HTTP 路径或鉴权方式，也不回写该目录。
下列协议是导出给本包脚本的本地格式，不声称 OpenViking 原始记录已经使用这些字段。

## 读取与覆盖

读取 Commit、PR、Review、Comment、Issue，以及各自 Changed Files。
逐类使用实际可得数据，缺失的 Changed Files/diff 跳过，不阻塞源码研读或演进总结。
一个事件可能分成多个文件：先列出其分片，再按序读完整正文、讨论、Review。
仅取 `_1.md` 不能称为完整 PR；后续分片未读不能判定作者、Review 或 Commit 记录缺失。
相关重点事件必须读完可用分片后进入模块正文；大集合分批续读，记录实际读取范围。
先按稳定仓库身份、事件 ID 与实际清单读取，检索用于补充线索。
固定快照或保存读取内容哈希，避免把滚动更新中的不同版本混为一次统计。
在 `<work>/history/manifest.json` 保存：

- 实际 root URI、snapshot ID（若有）、repo_id、读取时间、历史窗口、知识截点。
- 每种事件和 Changed Files/子事件的 complete/partial/unavailable/not_requested。
- 已读页数、平台声明总量（若有）、has_more、截断/权限缺失原因。
- 源 URI、标准化事件 ID、内容哈希映射；模型提示/决策不得覆盖原文。
- 每事件分片清单、已读分片、缺片/截断状态。PR 数量、已列举数量与正文读取完整性分别记录。

top-k 检索不能证明完整；读取失败不等于无历史，未提供 Review 不等于没人评审。
数组未知时使用 `[]` 并另写 coverage，不能用空数组冒充 complete；CLI 数组字段不接受 null。
时间缺失不得以抓取时间冒充活动时间。
用于演进时间线的 PR 日期优先取已确认的合并时间；仅有创建时间时明确是“提出”该变化。
Review/Comment 时间只用于相应评审或讨论，不能代作 PR 的创建/合并时间。
保留原始时间及其字段来源，统一时区后再排序和显示日期；时间不可得的事件单列“日期未提供”。

## 事件字段

`events.jsonl` 每行一个 JSON 对象：

| 字段 | 约束与用途 |
|---|---|
| `event_id` | 必填、稳定唯一；建议 provider/repo/kind/source_id 组合，勿用标题作 ID |
| `repo_id` | 必填；运行源码关联时必须与骨架/模块相同，没有源码时仍保留事件所属仓库身份 |
| `kind` | 使用 commit / pull_request / review / comment / issue |
| `title`、`body` | 原始文本或明确标记的截断文本，供语义分类 |
| `source_uri`、`source_url`、`evidence_refs` | 原数据可追溯引用；候选决策引用须来自此事件或 event_id |
| `actor`、`author`、`committer` | 保留平台稳定人员 ID，角色不得混同 |
| `occurred_at` 及原始时间字段 | 事件排序与对应统计时间 |
| `state`、`merged_at`、版本字段 | 区分提案/合并/撤回和当前代码 |
| `changed_files_status` | complete / partial / unavailable / not_requested；未知不能缺省伪装完整 |
| `changed_files` | 文件及差异数组；无可用数据为 []，配合覆盖状态 |
| `symbols` | 可选精确符号数组，每项 `{symbol_id, revision}`，名称不等于 ID |
| `parent_event_ids` | 已有系统证据的父事件数组，不从标题猜测 |
| `coverage`、`content_hash` | 补充各类字段缺口与冻结内容版本；CLI 保留但不代替 Agent 的覆盖核对 |

只有 event_id/repo_id 由 CLI 做最小必填检查；业务字段的存在性与语义由 Agent 核实。
`changed_files_status` 缺省按 unknown 处理，不得视为 complete；已有文件命中也不能消除该覆盖缺口。
同 ID 内容相同可去重，内容冲突报错；不同类型即使平台编号相同也必须使用不同 ID。

各类型需要额外保留：

| 类型 | 需要消费的信息 |
|---|---|
| Commit | SHA、parents、message、author、committer、authored_at/committed_at、目标版本可达性、已证实 PR 关联 |
| PR | author、base/head/merge SHA、state、created_at、merged_at、Commit 清单/完整性、合并策略、显式 Issue 关联 |
| Review | PR ID、reviewer、state、submitted_at、reviewed commit；被请求评审名单不能替代实际 Review |
| Comment | parent、作者、正文、comment_kind、创建时间；内联意见保留路径、范围、侧与 reviewed/original revision |
| Issue | 作者、正文、状态、创建/关闭时间、显式 PR/Commit 关联；关闭不自动表示实现完成 |

PR 的关联 Commit、评论的父 PR 等只能按已知系统关系填 `parent_event_ids`。
选定传递方向，避免为了关联而构造无意义双向循环。
普通评论可继承父事件的模块，但不证明评论者逐个评审了所有文件。

## 路径和 diff 字段

```json
{
  "event_id": "example/repo-123/pull_request/42",
  "repo_id": "repo-123",
  "kind": "pull_request",
  "title": "统一资源创建与更新校验",
  "body": "两个入口共用资源约束。",
  "source_uri": "<actual-event-uri>",
  "changed_files_status": "complete",
  "changed_files": [
    {
      "old_path": "src/resource.py",
      "new_path": "src/resource.py",
      "before_revision": "<base-sha>",
      "after_revision": "<head-sha>",
      "diff_status": "complete",
      "hunks": [{"old_start": 40, "old_count": 6, "new_start": 40, "new_count": 12}]
    }
  ],
  "symbols": [],
  "parent_event_ids": []
}
```

这里是合成示例；source_uri/revision 必须换成真实数据，不能原样关联生产仓库。
路径相对源码根，用 `/`，不含 `..` 或绝对路径。
新增/删除文件不存在的一侧省略路径；hunk 两侧均保留非负 start/count，count=0 不产生相交区间。
仅有路径也可关联，不生成伪造 diff。内联评论自身定位可规范化为该 reviewed revision 的单侧 hunk，
另一侧 count=0；标明 `comment_kind=inline`，不要复制整个 PR 的 Changed Files。

本脚本只有当前骨架：

- 已有 `parent_event_ids`、至少一个父事件在本次输入中，且自身没有 `changed_files`、`symbols` 的事件不单独创建 LLM 分类任务；
  等待父事件分类后通过 `explicit-parent` 继承模块关联，状态记为 awaiting-parent/inherited-from-parent。
  父事件均不在本次输入中时，该事件仍创建分类任务。
  自身有文件或符号证据的内联评论、Commit 等仍独立处理。
- 同 revision 的 symbol_id 可形成符号级证据；Changed Files 路径命中形成文件级证据，不根据 hunk 与模块行范围生成精确行级归属。
- 符号版本不一致时不采用该 symbol-id；diff 不完整或 hunk 缺失不影响已有路径证据，但相应覆盖缺口仍需记录。
- 不切换历史版本或推导多版本重命名链；找不到路径/符号时进入候选归类，可由子 Agent 或主 Agent 完成。

## 语义候选与版本结论

缺定位/截断/匹配失败事件保留原文和模块描述，进入分类任务；可并行分给子 Agent，也可由主 Agent 顺序处理。
LLM 只能提出模块候选或 abstain，不能创造 PR↔Commit 系统关联、人物身份或已合并状态。
未合并 PR、目标版本之后的讨论、非祖先 Commit 分开呈现。
历史关联仅提供演进线索；是否影响当前代码需要源码与版本证据复核。
候选关联可用于模块演进正文、主要参与模块、推荐 reviewer 和模块活动统计，但必须保留“候选/含候选”标记；
同一 PR/模块的确定证据优先且不重复计数，confirmed/candidate 数量分别保存，候选不得升级为确定文件修改关系。

## 进入 Wiki 前的内容分析

分类决策只是导航。源码可读时撰写者必须回读事件原文和对应源码、测试，回答问题场景、前后行为、
改动机制、设计取舍、验证与剩余问题。只列 PR 标题不能通过验收。
正文中的明确陈述可以用“PR 描述……”准确转述；源码说明当前行为；
两者相符不自动证明精确行级变更或合并状态。推理说明依据，不伪造 diff。
候选标签和任务 ID 留在 work，正文对具体不确定结论作简洁说明。
实际审批和评论从完整分片中提取，机器人总结与人工评审分开。
源码不可用时只交付基于 PR 原文的主题演进与开发者画像，明确其证据边界；
不制造确定模块归属、不声称已核实当前实现。此时跳过需要 facts/modules 的关联 CLI。
