# Document Understanding Benchmark

[English](README.md) | 简体中文

本目录评测 OpenViking Understanding API 的文档理解能力：将文档图片/PDF 提交到 Understanding API，取回 Markdown，使用固定版本的官方评测代码在 **OmniDocBench** 和 **PureDocBench** 两个公开评测集上计算得分。

仓库已内置两个评测集的完整图片地址清单。准备好 API Key 与运行环境后，直接执行解析与评分命令，即可用服务当次输出计算得分。脚本自动提交图片地址、等待异步解析、下载 Markdown，并获取官方评测代码与标注进行评分。除完整评测集外，也可直接解析任意单个文档，见[解析自定义文档](#可选解析自定义文档)。

- [Understanding API 文档](https://docs.volcengine.com/docs/vector-database-vikingdb/api-description?lang=zh) · [申请 API Key](https://console.volcengine.com/vikingdb/openviking/region:openviking+cn-beijing/content-understanding/preview?screen=console&tab=activation&projectName=default)
- [评测集一览](#评测集一览) · [快速开始](#快速开始) · [典型案例](docs/showcase.md) · [环境准备](#准备环境和-api-key) · [OmniDocBench](#运行-omnidocbench) · [PureDocBench](#运行-puredocbench) · [结果核验](#查看和核验结果) · [参数与配置](#参数与配置)
- [失败处理](docs/troubleshooting.md) · [复现依据](docs/reproducibility.md) · [PureDocBench 指南](docs/puredocbench.md)

## 结果速览

使用本仓库默认配置、于 2026-12-09 调用火山引擎公网 Understanding API 端点跑出的参考结果：

**OmniDocBench v1.6 Full · Overall 98.58**

![OmniDocBench 分数](docs/images/scores/omnidocbench.png)

**PureDocBench · Overall 80.45**

![PureDocBench 分数](docs/images/scores/puredocbench.png)

- 🔍 **典型案例**：并排模型输出对比，展示解析易错细节 → [docs/showcase.md](docs/showcase.md)
- 🧪 **复现步骤**：下方快速开始给出完整解析与打分命令，使用你自己的 API Key 即可重新跑出结果
- 📋 **复现口径**：评测器版本、数据集版本、镜像摘要、评分公式 → [docs/reproducibility.md](docs/reproducibility.md)

> 分数会随模型升级与数据集更新而变化。以上为公开服务在 2026-12-09 按本仓库默认参数跑出的参考结果，请以你自己重新运行的结果为准。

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
│   ├── cases/                   # 典型案例素材（部分为局部裁切）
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
| **典型案例素材** | 7 | [examples/cases/](examples/cases/) · [7 个展示案例](docs/showcase.md)（展示用，非可运行清单） |

直接使用这些清单即可，无需自行下载或上传图片。

## 快速开始

在 OpenViking 仓库根目录：

```bash
cd benchmark/document_understanding
docker info            # 确认 Docker 已安装并运行

# 以 OmniDocBench 为例：解析 1,651 页，再计算分数
python run.py parse examples/omnidocbench.jsonl predictions/omni --concurrency 2
python run.py score omni predictions/omni
```

执行 `python run.py parse` 时按提示输入 API Key（输入不回显）。详细步骤见下方各节。

## 准备环境和 API Key

在 macOS 或 Linux 上运行。完成一次全量评测，需要以下本机工具和服务凭据。

| 项目 | 使用阶段 | 用户需要做什么 |
| --- | --- | --- |
| Python 3.9+ | 解析、评分入口 | 确保 `python3` 可用；脚本使用 Python 标准库 |
| Git | 下载官方评分代码 | 确保 `git` 可用 |
| curl | 下载评分标注 | 确保 `curl` 可用 |
| tar | 解压 PureDocBench 标注 | 确保 `tar` 可用 |
| Docker | 运行评分环境 | 提前安装并启动，当前用户执行 `docker info` 成功 |
| API Key | 调用 Understanding API | 在 [火山引擎控制台](https://console.volcengine.com/vikingdb/openviking/region:openviking+cn-beijing/content-understanding/preview?screen=console&tab=activation&projectName=default) 开通并获取 API Key；账号权限、配额与计费以火山引擎页面为准。接口调用方式见 [Understanding API 文档](https://docs.volcengine.com/docs/vector-database-vikingdb/api-description?lang=zh)；解析时按提示输入 Key |

**脚本自动准备的内容**

| 内容 | 获取方式 |
| --- | --- |
| 测试图片地址 | 仓库内置完整清单；服务端按链接读取图片 |
| 官方评测代码 | 首次评分时从 GitHub 获取固定提交版本 |
| 官方标注 | 首次评分时自动下载并校验 SHA-256 |
| 评分镜像及环境依赖 | 首次评分时通过 Docker 从 `ghcr.io` 下载固定摘要的镜像 |

Docker 软件需要预先安装；评分镜像由 `python run.py score` 自动下载。下载的代码与标注缓存在 `.cache/`，镜像由 Docker 缓存，后续评分复用这些内容。

ModelScope、Hugging Face 和 `ghcr.io` 是下载来源。OmniDocBench 标注来自 ModelScope，PureDocBench 标注来自 Hugging Face。评分机器需要能够访问这些来源及 GitHub，Understanding API 服务端需要能够访问清单中的 ModelScope 图片链接。

交互输入 Key 时终端不回显，自动化方式见[参数与配置](#参数与配置)。

## 运行 OmniDocBench

**1. 解析完整评测集**

仓库已提供 **1,651 页**图片清单，指向 ModelScope 上固定版本的原图，无需手工下载或上传图片。

```bash
python run.py parse examples/omnidocbench.jsonl predictions/omni --concurrency 2
```

按终端提示输入 API Key，输入不会回显。脚本按 `--concurrency` 并发逐页保存 Markdown 至 `predictions/omni/`（默认并发 2，可根据账号配额调整）。

如有失败或中断，使用同一命令继续。脚本会校验并跳过已保存的结果，继续查询已有任务。具体重试边界见[失败处理](docs/troubleshooting.md)。

**2. 计算分数**

全部解析成功后执行以下命令。

```bash
python run.py score omni predictions/omni
```

脚本校验页数和文件名，获取固定版本的评测代码与标注，启动 Docker 评分。缺少图片对应的 Markdown 时会停止，请先补齐解析结果。

## 运行 PureDocBench

仓库内置 Clean、Digital、Real 三组图片清单，每组 **1,475 页**，指向 [ModelScope 非官方镜像](https://modelscope.cn/datasets/sourandspicyhotpot/PureDocBench)的固定版本。无需自行上传图片或整理地址。

分别执行以下三组命令。每组解析完成并补齐全部 Markdown 后，再运行对应评分命令。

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

三组均分为 Clean、Digital、Real 三个 track 的 Overall 算术平均值。数据来源、固定版本与评分过程见 [PureDocBench 指南](docs/puredocbench.md)。

## 查看和核验结果

终端显示 Overall 和 `scores.json` 的实际路径。每次评分生成独立目录。

| 文件位置 | 内容 |
| --- | --- |
| `predictions/<track>/*.md` | 服务返回的逐页 Markdown |
| `predictions/<track>/.tasks/` | 任务 ID 与断点续跑状态 |
| `predictions/<track>/.events.jsonl` | 提交、失败与结果哈希记录 |
| `runs/<track>/<运行时间>/scores.json` | Overall 与分项得分 |
| `runs/<track>/<运行时间>/` | 本次评分配置和评测产物，应完整保留 |

OmniDocBench 的 track 参数为 `omni`，PureDocBench 为 `clean`、`digital`、`real`。

OmniDocBench 的 Overall 由文本、表格和公式三项计算，阅读顺序单独报告。PureDocBench 使用官方工具导出评分输入并运行固定版本的评测器。

使用同一批 Markdown 重跑 `python run.py score` 可核验评分过程。重新调用服务会产生新一轮预测，分数可能随模型输出和服务版本变化。请保留输入清单、逐页 Markdown、完整评分目录，并记录服务地址、版本与测试日期。指标定义与核验步骤见[评测口径与复现依据](docs/reproducibility.md)。

## 失败与中断后继续

使用原清单、原输出目录重新执行同一条解析命令。请保留输出目录中的 `.tasks/`。

- 已下载且哈希校验通过的页面会跳过。
- 已有任务 ID 的页面继续查询原任务。
- 明确返回 `failed` 的页面默认自动回补最多 2 次；仍失败时报告该页，之后可重跑命令继续。
- 轮询超时会保留原 ID。任务长期停在处理中时，请提供 ID 给服务提供方排查。

评分要求完整预测文件，先补齐失败页再评分。限流、请求超时和下载重试的处理见[失败处理](docs/troubleshooting.md)。

自动回补次数通过 `--failed-retries N` 设置（默认 `2`，设为 `0` 关闭）。每页初次任务加回补最多创建 3 个已受理任务，回补可能产生额外调用费用；回补沿用并发上限与提交节奏，并记录在 `.events.jsonl`。轮询超时保留原任务 ID，不会触发自动回补。

## 参数与配置

| 配置 | 用法 |
| --- | --- |
| 提交节奏 | `--submit-interval N`，默认至少间隔 `1` 秒提交；并发处理与提交频率分别控制 |
| 并发 | `--concurrency N`，默认 `2`；一个处理名额覆盖提交、轮询和结果下载 |
| 批量输入 | 将 URL 每行一个存入 `urls.txt`，执行 `python run.py parse urls.txt predictions/custom --concurrency 2` |
| JSONL 清单 | 每行一个 JSON 对象，`image` 为文件名、`file_url` 为公网直链，格式见 [PureDocBench 指南](docs/puredocbench.md#输入清单格式)；`examples/pages.jsonl` 为单页示例 |
| 自动化认证 | 设置环境变量 `UNDERSTANDING_API_KEY`；交互运行可直接按提示输入 |
| 服务地址 | 默认 `https://api.vikingdb.cn-beijing.volces.com/understanding-api`，可通过 `UNDERSTANDING_BASE` 覆盖 |
| 失败回补 | `--failed-retries N`，默认 `2`，设为 `0` 关闭 |
| 已有 Markdown | 执行 `python run.py score {omni,clean,digital,real} <Markdown目录>` |

若服务提供方给出了其他可用入口，先设置 `UNDERSTANDING_BASE` 为其提供的基础地址，再执行相同命令。

无需修改脚本源码。评测输入必须保留官方文件名；当 URL 末尾不是原始文件名时，使用[JSONL 清单格式](docs/puredocbench.md#输入清单格式)。

## 可选：解析自定义文档

如需测试任意 PDF 或图片，可将文件上传到对象存储或其他 HTTP 服务，取得服务端可访问的下载直链后执行以下命令。

```bash
python run.py 'https://example.org/documents/report.pdf'
```

结果保存至 `predictions/report.md`。这一步仅解析文档；计算评测分数需要对应数据集的完整输入与官方标注。

链接必须能让服务端直接下载原文件，无需登录、Cookie 或 VPN。临时签名链接必须保留完整查询参数，并在服务端下载时有效。
