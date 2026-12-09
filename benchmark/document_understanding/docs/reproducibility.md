# 评测口径与复现依据

[English version](reproducibility_en.md)

复现需要固定输入、解析结果和评分条件。重新请求远程服务可能得到不同结果；使用同一批已保存的 Markdown 重算分数，则用于核验评分过程。两种操作应分别记录。

## 版本锁定

以下值来自当前 `scripts/score.py`，变更时应同步更新本说明。

| 项目 | 固定版本 |
| --- | --- |
| OmniDocBench 评测代码 | `f133a71e9e91c3621c7ce8994200a7b394a06eb3` |
| OmniDocBench ModelScope 数据 | `297ee5063d6ecc36fe14f3eb4f456607cc895f4a` |
| PureDocBench 导出代码 | `83b9782066e4e837b4cc1d93dd37b685f477b3bf` |
| PureDocBench ModelScope 图片版本 | `b5bb2a04f7e2232e75658812d658c8deaab7dfb1` |
| PureDocBench Hugging Face 标注版本 | `a062ddb8ac38909b9817ac9df735572b6da454f1` |
| 评分镜像 | `ghcr.io/zeng-weijun/omnidocbench-eval@sha256:6116ad72172e763b5c43e963d5efebf2093f2362b975f58156ce4f6c9142e617` |

标注下载后使用 SHA-256 校验。代码入口分别为 `scripts/score.py` 和 `scripts/evaluate.py`。固定 URL 本身不能证明远程服务实际收到的图片字节；严格审计还需要原图文件哈希与服务侧输入记录。

## 评分输入与对齐

解析脚本逐页下载服务返回的 Markdown，不在客户端进行内容修订、bbox 映射或 JSON 转 Markdown。评测器负责将 Markdown 中的内容与官方标注匹配。

OmniDocBench 使用 `quick_match`。匹配超时与回退参数写入本次 `eval.yaml`，不能仅凭“使用官方评测器”认定所有配置与另一份报告完全相同。PureDocBench 使用官方导出工具生成配置，实际配置位于各组运行目录。

## OmniDocBench 指标

| 输出字段 | 含义 | 方向 |
| --- | --- | --- |
| `text_edit` | 文本归一化编辑距离 | 越低越好 |
| `table_teds` | 表格 TEDS，乘以 100 | 越高越好 |
| `table_teds_s` | 表格结构 TEDS，乘以 100 | 越高越好 |
| `formula_cdm` | 公式 CDM，乘以 100 | 越高越好 |
| `reading_order_edit` | 阅读顺序编辑距离 | 越低越好 |

本仓库 OmniDocBench 的计算口径为：

```text
Overall = ((1 - text_edit) × 100 + table_teds + formula_cdm) / 3
```

阅读顺序和结构 TEDS 单独报告，不加入上述 Overall。脚本将 Overall 与官方运行摘要中的值核对。PureDocBench 使用官方运行摘要中的指标与 Overall，三组均分为三个完整组 Overall 的算术平均值。

## 如何核验一次结果

1. 核对输入组别、版本与页数，确认没有排除失败页。
2. 保留逐页 Markdown，核对文件名与官方图片对应关系。
3. 保留完整评分目录，检查实际配置与评分器版本。
4. 对 OmniDocBench 检查 `manifest.json` 的 `status` 为 `complete`，以及标注、预测文件、评分代码的哈希记录。
5. 使用相同的 Markdown 重新执行 `python run.py score`，对照 Overall、分项和原始评测输出。

PureDocBench 当前没有与 OmniDocBench 完全一致的评分审计清单。解析阶段 `.events.jsonl` 会记录逐页任务与结果哈希；发布结果时仍需保存服务版本、输入清单和完整评分产物。

## 公布分数时应提供什么

| 记录 | 必须说明的内容 |
| --- | --- |
| 测试身份 | 日期、本仓库提交版本、接口地址、可追溯的解析服务版本 |
| 输入 | 数据版本、完整清单、组别、页数、文件哈希 |
| 调用 | 请求参数、并发、成功数、失败页、重试次数与最终选用任务 |
| 产物 | 逐页 Markdown、原始评分输出、配置和版本记录 |
| 指标 | Overall、分项、完整样本数；多轮时列出各轮分数和均值 |

## 2026-12-09 参考结果

以下两张图是按本仓库默认配置在火山引擎公网 Understanding API 端点跑出的当次结果，对应提交 `HEAD` 与版本见上节“版本锁定”表。分数以重新运行结果为准。

| OmniDocBench v1.6 Full · Overall 98.58 | PureDocBench · Overall 80.45 |
| :-: | :-: |
| ![OmniDocBench 分数](images/scores/omnidocbench.png) | ![PureDocBench 分数](images/scores/puredocbench.png) |

公布结果时请参照上节“公布分数时应提供什么”列出测试身份、输入、调用参数、产物和指标，并保留完整评分目录供审计。报告中不要包含 API Key、授权头或仍有效的预签名 URL。
