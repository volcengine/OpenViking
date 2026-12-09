# 文档理解评测

[English](README.md) | 简体中文

评测 OpenViking Understanding API 在 **OmniDocBench** 与 **PureDocBench** 两个公开文档理解数据集上的得分：脚本将文档图片/PDF 提交到 API、取回 Markdown，并使用固定版本的官方评测器打分。仓库已内置两个评测集的完整图片地址清单，也支持解析任意单个文档。

**相关链接**：[API 文档](https://docs.volcengine.com/docs/vector-database-vikingdb/api-description?lang=zh) · [申请使用](https://openviking.ai/understanding-api) · [典型案例](docs/showcase.md) · [复现依据](docs/reproducibility.md) · [失败处理](docs/troubleshooting.md)

## 结果速览

Understanding API 当前版本实测结果：

**OmniDocBench v1.6 Full · Overall 98.58**

![OmniDocBench 分数](docs/images/scores/omnidocbench.png)

**PureDocBench · Overall 80.45**

![PureDocBench 分数](docs/images/scores/puredocbench.png)

- 想看并排模型输出对比和易错细节？打开 [典型案例](docs/showcase.md)。
- 想自己跑一遍？跳转到 [快速开始](#快速开始)。
- 想了解版本、镜像摘要和评分公式？见 [复现口径](docs/reproducibility.md)。

> 分数会随模型升级与数据集更新而变化。以上为公开服务 2026-12-09 按默认参数跑出的参考结果，请以你自己重新运行的结果为准。

## 项目结构

```
benchmark/document_understanding/
├── run.py                       # 主入口（解析 / 评分调度）
├── scripts/
│   ├── parse.py                 # 提交文档、轮询、下载 Markdown
│   ├── score.py                 # 拉取固定版本评测器并运行评分
│   ├── evaluate.py              # OmniDocBench 四指标统一执行器
│   ├── fetch_results.py         # 已完成任务批量下载（内部工具）
│   └── cdm_preflight.py         # 公式渲染环境自检
├── examples/                    # 内置评测集图片地址清单
│   ├── omnidocbench.jsonl
│   ├── pages.jsonl              # 单页示例
│   ├── cases/                   # 典型案例原图
│   └── puredocbench/{clean,digital,real}.jsonl
├── docs/                        # 详细说明
```

## 评测集一览

| 评测集 | 页数 | 内置清单 |
| --- | ---: | --- |
| OmniDocBench | 1,651 | [omnidocbench.jsonl](examples/omnidocbench.jsonl) |
| PureDocBench Clean | 1,475 | [clean.jsonl](examples/puredocbench/clean.jsonl) |
| PureDocBench Digital | 1,475 | [digital.jsonl](examples/puredocbench/digital.jsonl) |
| PureDocBench Real | 1,475 | [real.jsonl](examples/puredocbench/real.jsonl) |
| 单页示例 | 1 | [pages.jsonl](examples/pages.jsonl) |
| 典型案例原图 | 7 | [examples/cases/](examples/cases/) · 配合 [典型案例页](docs/showcase.md) 对比展示 |

## 快速开始

```bash
cd benchmark/document_understanding
docker info            # 确认 Docker 已安装并运行

# OmniDocBench：解析 1,651 页，再计算分数
python run.py parse examples/omnidocbench.jsonl predictions/omni --concurrency 2
python run.py score omni predictions/omni
```

按提示输入 API Key（输入不回显）。详细步骤见下方各节。

## 准备环境和 API Key

在 macOS 或 Linux 上运行。完成一次全量评测，需要以下本机工具和服务凭据。

| 项目 | 用途 | 说明 |
| --- | --- | --- |
| Python 3.9+ | 入口脚本 | 仅使用标准库；确保 `python3` 可用 |
| Git | 拉取官方评测代码 | 确保 `git` 可用 |
| curl / tar | 下载并解压标注 | 确保命令可用 |
| Docker | 运行评分容器 | 提前安装并启动，当前用户执行 `docker info` 成功 |
| API Key | 调用 Understanding API | 在 [产品页](https://openviking.ai/understanding-api) 申请开通；权限、配额与计费以火山引擎页面为准。接口调用见 [API 文档](https://docs.volcengine.com/docs/vector-database-vikingdb/api-description?lang=zh) |

**脚本自动准备的内容**

| 内容 | 获取方式 |
| --- | --- |
| 测试图片地址 | 仓库内置清单；服务端按链接读取图片 |
| 官方评测代码 | 首次评分时从 GitHub 拉取固定提交 |
| 官方标注 | 首次评分时自动下载并校验 SHA-256 |
| 评分镜像 | 首次评分时通过 Docker 从 `ghcr.io` 拉取固定摘要镜像 |

Docker 需预先安装；其余内容由脚本在首次运行时拉取并缓存（代码与标注缓存在 `.cache/`，镜像由 Docker 缓存）。

OmniDocBench 标注来自 ModelScope，PureDocBench 标注来自 Hugging Face，评分镜像托管在 `ghcr.io`。评分机器需能访问这三个来源和 GitHub；Understanding API 服务端需能访问清单中的 ModelScope 图片链接。

自动化方式设置环境变量 `UNDERSTANDING_API_KEY`；交互运行按提示输入即可（不回显）。

## 运行 OmniDocBench

**1. 解析**

```bash
python run.py parse examples/omnidocbench.jsonl predictions/omni --concurrency 2
```

按提示输入 API Key。脚本并发逐页保存 Markdown 至 `predictions/omni/`（默认并发 2，可根据配额调整）。

失败或中断时重跑同一命令即可续跑：已保存的页面会跳过，已有任务 ID 的页面继续轮询。重试边界见 [失败处理](docs/troubleshooting.md)。

**2. 打分**

```bash
python run.py score omni predictions/omni
```

脚本校验页数和文件名，拉取固定版本的评测代码与标注，启动 Docker 评分。缺少 Markdown 时会停止，请先补齐解析结果。

## 运行 PureDocBench

仓库内置 Clean、Digital、Real 三组清单（每组 1,475 页）。感谢 [PureDocBench 原作者](https://huggingface.co/datasets/zhihengli-casia/puredocbench)在 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 下开放数据；内置清单指向一份用于评测的 [ModelScope 镜像](https://modelscope.cn/datasets/sourandspicyhotpot/PureDocBench)，评分标注仍从 Hugging Face 原始版本拉取并校验 SHA-256。固定版本见 [复现依据](docs/reproducibility.md)。

分别执行三组命令，每组解析完成并补齐全部 Markdown 后再打分。

**Clean**

```bash
python run.py parse examples/puredocbench/clean.jsonl predictions/clean --concurrency 2
python run.py score clean predictions/clean
```

**Digital**

```bash
python run.py parse examples/puredocbench/digital.jsonl predictions/digital --concurrency 2
python run.py score digital predictions/digital
```

**Real**

```bash
python run.py parse examples/puredocbench/real.jsonl predictions/real --concurrency 2
python run.py score real predictions/real
```

三组分数取 Clean、Digital、Real 三个 track 的 Overall 算术平均值；脚本使用官方 PureDocBench 导出工具的 strict 模式构造评测输入后，再运行固定版本评测器打分。

## 查看和核验结果

终端显示 Overall 和 `scores.json` 的实际路径；每次评分生成独立目录。

| 文件位置 | 内容 |
| --- | --- |
| `predictions/<track>/*.md` | 逐页 Markdown |
| `predictions/<track>/.tasks/` | 任务 ID 与断点续跑状态 |
| `predictions/<track>/.events.jsonl` | 提交、失败与结果哈希记录 |
| `runs/<track>/<时间>/scores.json` | Overall 与分项得分 |
| `runs/<track>/<时间>/` | 本次评分配置和评测产物，应完整保留 |

OmniDocBench 的 track 参数为 `omni`，PureDocBench 为 `clean`、`digital`、`real`。

OmniDocBench 的 Overall 由文本、表格、公式三项计算，阅读顺序单独报告；PureDocBench 使用官方工具导出评分输入后运行固定版本评测器。

对同一批 Markdown 重跑 `python run.py score` 可核验评分过程；重新调用服务会产生新的预测，分数可能随模型和服务版本变化。指标定义与核验步骤见 [复现依据](docs/reproducibility.md)。

## 失败与中断后继续

使用原清单、原输出目录重新执行同一条解析命令，请保留 `.tasks/`。

- 已下载且哈希校验通过的页面会跳过。
- 已有任务 ID 的页面继续查询原任务。
- 明确返回 `failed` 的页面默认自动回补最多 2 次；仍失败时报告该页，重跑命令即可继续。
- 轮询超时保留原 ID。任务长期停在处理中时，请提供 ID 给服务提供方排查。

评分要求完整预测文件，先补齐失败页再评分。

自动回补次数通过 `--failed-retries N` 设置（默认 `2`，设为 `0` 关闭）；每页初次任务加回补最多创建 3 个已受理任务，回补沿用并发上限与提交节奏，记录在 `.events.jsonl`。限流、请求超时和下载重试见 [失败处理](docs/troubleshooting.md)。

## 参数与配置

| 参数 | 用法 |
| --- | --- |
| 提交节奏 | `--submit-interval N`，默认至少间隔 `1` 秒；并发与提交频率分别控制 |
| 并发 | `--concurrency N`，默认 `2`；一个名额覆盖提交、轮询、下载 |
| 批量 URL | URL 每行一个存入 `urls.txt`，执行 `python run.py parse urls.txt predictions/custom --concurrency 2` |
| JSONL 清单 | 每行一个 JSON，`image` 为文件名、`file_url` 为公网直链；格式见下方 [自定义文档](#可选解析自定义文档)，`examples/pages.jsonl` 为单页示例 |
| 认证 | 设置环境变量 `UNDERSTANDING_API_KEY`；否则按提示输入 |
| 服务地址 | 默认 `https://api.vikingdb.cn-beijing.volces.com/understanding-api`，可通过 `UNDERSTANDING_BASE` 覆盖 |
| 失败回补 | `--failed-retries N`，默认 `2`，设为 `0` 关闭 |
| 已有 Markdown | 直接执行 `python run.py score {omni,clean,digital,real} <Markdown目录>` |

若服务方给出其他入口，先设置 `UNDERSTANDING_BASE` 再执行命令。无需修改脚本源码。评测输入必须保留官方文件名；URL 末尾不是原始文件名时请使用下方 [JSONL 清单格式](#jsonl-清单格式)。

## 可选：解析自定义文档

如需测试任意 PDF 或图片，将文件上传到对象存储或其他 HTTP 服务取得公网直链，即可直接解析：

```bash
python run.py 'https://example.org/documents/report.pdf'
```

结果保存至 `predictions/report.md`。这一步仅解析文档；计算评测分数需要对应数据集的完整输入与官方标注。

链接必须能让服务端直接下载原文件，无需登录、Cookie 或 VPN。临时签名链接必须保留完整查询参数，并在服务端下载时有效。

### JSONL 清单格式

解析多个文件时可用 JSONL 清单：每行一个 JSON 对象，`image` 是文件名（脚本将扩展名替换为 `.md` 作为输出名），`file_url` 是公网直链。同组内文件名去掉扩展名后必须唯一。

```json
{"image":"report.pdf","file_url":"https://example.org/download/report.pdf"}
{"image":"figure.png","file_url":"https://example.org/download/figure.png"}
```

内置清单即为此格式，可直接使用无需手工修改。
