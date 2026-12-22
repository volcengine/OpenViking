---
description: 通过 Understanding API 将 PDF、Office、3D STEP/STP、CAD DWG、音视频等 43 种多模态文件解析为 Markdown + JSON，按用量计费，火山引擎托管。
---

# 多模态内容理解

OpenViking 内置轻量 parser 处理 Markdown、文本和代码，但 PDF、Office 文档、图片、音视频以及 **3D 模型与 CAD 图纸** 等重型格式，推荐接入 [Understanding API](https://openviking.ai/understanding-api) —— 一个托管的多模态内容理解服务，解析后输出 Markdown + JSON 结构化产物，直接进入 OpenViking 的检索与 Agent 消费链路。

## 能解析什么

| 文件类型 | 大小上限 | 支持格式 | 输出产物 |
| --- | --- | --- | --- |
| 纯文本 | 10 MB | txt, markdown, html | Markdown, JSON |
| 文档 | 350 MB | doc, docx, ppt, pptx, xlsx, csv | Markdown, JSON |
| 文档 | 1 GB | pdf, epub | Markdown, JSON |
| 图片 | 200 MB | jpg, jpeg, png, webp, bmp, tiff | Markdown, JSON |
| 音频 | 1 GB | mp3, flac, aac, wav, ogg, ac3, opus, m4a | 转写 JSON |
| 视频 | 2 GB | mp4, mov, avi, flv, mkv, webm | 切片 MP4、帧 PNG、视频脚本 Markdown、转写 JSON |
| **CAD 图纸** | **20 MB** | **dwg** | 源文件 DWG、视图 PNG、视图详情 Markdown、图纸明细 JSON |
| **3D 模型** | **50 MB** | **step, stp, sldprt, sldasm** | 源文件 STEP、**14 视图 PNG**、信息摘要 Markdown、模型明细 JSON |

## 3D 模型与 CAD 图纸

这是 OpenViking 有别于其他文档解析服务的地方。

导入 STEP/STP 文件后，Understanding API 会生成 **6 个正交视图**（前/后/左/右/上/下）和 **8 个轴测视图**，连同信息摘要和模型明细 JSON 一起存进 OpenViking。所有几何、PMI（尺寸/公差/基准）、装配层级和工艺细节都被保留，而且区分设计标注与系统自动计算的包裹体积。

Agent 拿到这些产物后，可以做自然语言查询：

- "找一个带水平 4 孔（Φ11，160×160mm）底座的 L 型支架"
- "生成 Part X 的 BOM 并用历史采购报价估算成本"
- "列出所有使用 M3×8 内六角螺钉的产品及用量"

CAD 图纸（DWG）保留整图布局，按视图拆解识读，结构化输出标题栏、BOM 和技术要求。同一装配体的 STEP 和 DWG 可以分别导入，后续通过图号/料号交叉关联。

## 解析质量

Understanding API 在两个公开文档理解榜单上的得分：

- **OmniDocBench v1.6 Full**：**98.58**（第二名 PaddleOCR-VL-1.8 为 97.43）
- **PureDocBench**：**80.45**（第二名 79.69）

复测脚本已开源，见 [`benchmark/document_understanding/`](https://github.com/volcengine/OpenViking/tree/main/benchmark/document_understanding)。

## 三种解析路径对比

OpenViking 有三种方式处理非文本类文件，按需选择即可：

| 路径 | 能解析什么 | 接入方式 | 适合场景 |
| --- | --- | --- | --- |
| **内置 parser** | Markdown、txt、代码 | 默认启用 | 代码仓库、纯文本资料 |
| **Understanding API** | 表格中全部格式（含 3D/CAD） | 在 `ov.conf` 中开启 `parser_api` | 需要高质量多模态解析 |
| **第三方 bridge** | PDF、Office、图片（不含 3D/CAD） | 写一个小服务，适配 `POST /api/v3/files`、`POST /api/v3/responses`、`GET /api/v3/responses/{id}` 三个端点 | 已有 LlamaParse / Azure AI Document Intelligence / Amazon Textract 订阅，想复用 |

Bridge 示例见 [`examples/llamaparse-understanding-bridge/`](https://github.com/volcengine/OpenViking/blob/main/examples/llamaparse-understanding-bridge/README.md) —— 100 行左右 Python，把 OpenViking 的请求转成 LlamaParse v2 就能跑通。

## 5 分钟接入

1. **开通 Understanding API**：访问 [产品页](https://openviking.ai/understanding-api) 获取 API Key

2. **编辑 `ov.conf`**，添加 `parser_api` 段：

```json
{
  "parser_api": {
    "enable": true,
    "host": "https://api.vikingdb.cn-beijing.volces.com/understanding-api",
    "api_key": "${UNDERSTANDING_API_KEY}",
    "extensions": ["pdf", "docx", "pptx", "xlsx", "epub", "dwg", "step", "stp", "sldprt", "sldasm", "jpg", "png", "mp4", "wav"],
    "http_timeout_seconds": 130
  }
}
```

`extensions` 控制哪些扩展名走 Understanding API，其他格式继续使用内置 parser。

3. **重启服务**，验证连通性：

```bash
openviking-server doctor
```

4. **导入一个 STEP 文件试一下**：

```bash
ov add-resource demo.step --to viking://resources/try-understanding --wait
ov tree viking://resources/try-understanding
# 应该能看到 14 视图 PNG、信息摘要 Markdown、模型明细 JSON
```

## 计费

按解析服务折算后的 `usage.total_tokens` 计费，**¥4.8 / 百万 tokens**。解析 100 万 tokens ≈ ¥4.8，一个典型 PDF 大约几千 tokens（几分钱）。tokens 不等同于原文件字节数，也不等同于单次 LLM 调用的 input/output 之和，是服务端统一的计费用量单位。

开通入口和账户管理在 [火山引擎控制台](https://console.volcengine.com/vikingdb/openviking/region:openviking+cn-beijing/content-understanding/preview?screen=console&tab=activation&projectName=default)。
