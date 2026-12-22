# 执行输入、角色、快照与恢复

本文件约束 Agent 编排，不给现有 CLI 增加参数。先识别 `from` 中实际提供的角色，再检查需要的依赖。
extract_facts.py 与 link_history.py 的接口和 schema 保持不变。

## 1. from 角色与授权

`from` 是一个或多个显式来源目录。逐个移除末尾 `/`，只按最后一个完整路径段识别：

| 末段 | 角色 | 实际可读取内容 |
|---|---|---|
| `pulls`、`pull_requests` | pulls | 该目录中的 PR/Review 等历史事件及分片 |
| `releases`、`tags` | releases | 该目录中的 Release 正文与发布元数据；两种名称同义 |
| 其他目录 | source | 经内容确认的源码、测试与仓内文档 |

`instruction` 不参与角色判定，也不能扩大读取范围；它只调整写法、详略与组织。

- 只读取 `from` 显式列出的目录及其内部文件。
- 不根据父目录或仓库命名拼接新的来源，不探测兄弟目录。
- 根据命名推测出的仓库或关联 URI 只用于身份核对、来源记录和证据引用，不构成读取授权。
- 同时提供源码和历史时，核对仓库标识、PR 链接与源码元信息；身份不一致时不做模块关联。
- 仅提供历史目录时，即使能推测源码地址，也不读取源码；按对应历史流程的无源码降级执行。
- 本地挂载名不代替远端 URI；缺少原始 `from` 时不能记录真实来源。
- 带 query/fragment 或 `.`/`..` 路径段的输入先规范化为明确目录 URI，并保留原始值。
- 两步式编译的 instruction 只在 `compile create` 生效；`compile --compile-name` 不接收 instruction。

常见组合：

| 显式 from | 执行范围 |
|---|---|
| `[R]` | 只做源码现状与代码 Wiki，不读任何历史 |
| `[R, pulls]` | 代码 Wiki + PR 历史关联、模块增补与开发者画像 |
| `[R, releases]` | 代码 Wiki + Release 归纳与版本发布页 |
| `[R, pulls, releases]` | 上述内容按实际数据组合 |
| `[pulls]` | PR 主题演进、人物统计与开发者画像，不读 R |
| `[releases]` | 只读取并归纳 Release 记录 |

## 2. 输入与工作记录

| 输入/记录 | 适用范围 | 约束 |
|---|---|---|
| input_uris、roles | 全部 | 保存原始 from、规范化 URI、末段识别出的角色与路由依据 |
| instruction | 全部 | 保存原文，仅用于写作要求；不记录“是否允许读历史”的语义判定 |
| source_uri | 显式提供 source 时 | 源码主输入；未提供时为空，不能通过推导补读 |
| pulls_uri | 显式提供 pulls 时 | pulls 主输入及可选源码增补的历史输入 |
| releases_uri | 显式提供 releases 时 | releases 主输入及可选源码增补的发布输入 |
| repo_id | 全部 | 可核验稳定仓库身份；未知时不与其他数据合并 |
| repo、revision | 读取源码时 | repo 为可读本地快照或记录远端映射；只有本地 repo 才运行抽取脚本 |
| work、output | 全部 | 本地 work 与 CLI 中间输出使用新建空目录且互不包含、均在输入之外；Compile 的远端 to 可复用并由平台增量更新，Skill 不清空；to 只接收正文 |
| revision、exclude | 执行抽取时 | 仅作为脚本内部选项，不是 Compile 请求参数；不因不生成 symbol 而排除语言或测试；非 Python 与 `.h` 保留文件级降级，由 Agent 回读源码 |
| 窗口/时区/知识截点/身份映射 | pulls、releases 按需 | 记录真实来源；凭据只在运行时注入 |

Agent 在 `work/run-manifest.json` 记录每个 input URI、角色、instruction 原文、
source/pulls/releases URI、requested_reads、actual_reads、快照/内容哈希和各阶段状态。
未提供或未使用的 URI 可为空；推导得到但未读取的 URI 必须与 actual_reads 区分。
未提供的历史角色记 `not_requested`；已提供但读取失败记 `unavailable` 与原因，
不能伪装成空数据。这些是编排记录，不是对 facts/meta.json 或现有 CLI schema 的改动。

## 3. 版本与目录隔离

- 源码：revision 采用调用方显式提供的值，缺省按全部未排除文件的内容生成 snapshot ID；
  源码文件哈希变化时停止使用混合快照。
- 历史：保存实际事件字段、版本、分片及哈希；不能用当前行号套不同 revision 的 diff。
  当前源码与历史提交分开。目标版本之后的讨论不能回填为当时事实。
- releases：保存原始发布字段及来源，不需要伪造源码 revision。
- work 不在 output 内；CLI out 为 work/facts 或 work/links-*，不能指向最终发布目录。
  每次使用新空目录，禁止增量覆盖旧事实。独立事实包保留 README/meta/JSONL。
- 事实、modules、events 改变后旧 input_fingerprint 与分类决策失效；重新关联并统计。
  机械步骤与已冻结决策可重放；首次 LLM 结论不保证字节级一致。

## 4. 分角色执行与恢复

```text
有 source → 准备源码结构 → 研读实现/测试 → 代码模块页与首页
         → 若显式提供 pulls：并行读取事件，模块冻结后关联并按需增补演进/评审
         → 若显式提供 releases：读取完整发布记录并归纳版本变化
有 pulls 无 source → 读取完整事件 → 主题演进 + 人物统计/开发者画像
有 releases → 读取完整发布记录 → 去重/分组/日期核验 → 版本发布页
```

- 历史读取与源码准备可并行；关联必须等待模块冻结，模块变更后下游增补和统计重建。
- 某类已提供的历史为空或不可读，只跳过对应增补，不影响代码主体和另一类输入的处理。
- 补交分类任务保持 facts/modules/events 与 batch-size 不变，合并已接受和新决策，
  在新目录重跑；过期指纹、越界事件、重复决策和不合法引用必须修正。
- status=partial 不是免除源码回读或历史解释的理由；未读完分片仍是未完成。
  工作记录标记受限阶段，不把过程状态搬进正文。
- 各类输入独立判空，空的一类只跳过对应产物；全部已提供主输入均确认为空时才只生成 README/index，不写缺失说明。
  主输入不可读则报告实际读取失败，不把失败称为空集合；不使用其他输入的产物填补空白，不为未提供的输入生成缺失页。

## 5. 按需检查依赖

- 需要运行源码抽取时检查 Python ≥ 3.10；脚本仅使用标准库，不检查或安装外部语言工具链。
  Python 不可用时保留真实源码阅读与手工证据，不暗装业务依赖。
- 未提供 pulls 时不运行 link_history.py，不读取任何评审或事件数据。
- 提供 pulls、可读源码且有合法骨架/模块/事件时运行 link_history.py 关联历史；
  无源码或缺少合法 facts/modules 时跳过关联，保留有证据的 PR 主题与人物分析。
- releases 只需要发布数据只读能力与页面写作，不检查解析器或子 Agent 分类工具。
- LLM 聚类/待关联事件归类可按对应流程拆子 Agent 并行；无该能力或任务量较小时由主 Agent 顺序完成，
  不因此报告 blocked。只有实际缺少读取、写入或其他必需能力时才报告对应受阻范围。
- 远端接口与鉴权由执行环境提供，不修改 ovcli 配置，不切换实例，不自动抓取外部网站。
  Key 不写日志、manifest 或 Wiki。读取返回 401/403/404 时核实连接目标，不改用其他实例猜数据。
