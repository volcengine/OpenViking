# PureDocBench 评测指南

[English version](puredocbench_en.md)

先完成 README 中的环境准备并取得 API Key。PureDocBench 分为 Clean、Digital、Real，每组 1,475 页，分别解析、分别评分。

## 输入数据

仓库已内置三组公网图片地址清单，无需下载原图或配置对象存储。

| 组别 | 图片数 | 输入清单 |
| --- | ---: | --- |
| Clean | 1,475 | [clean.jsonl](../examples/puredocbench/clean.jsonl) |
| Digital | 1,475 | [digital.jsonl](../examples/puredocbench/digital.jsonl) |
| Real | 1,475 | [real.jsonl](../examples/puredocbench/real.jsonl) |

感谢 [PureDocBench 原作者](https://huggingface.co/datasets/zhihengli-casia/puredocbench)开放数据。清单使用 [ModelScope 非官方镜像](https://modelscope.cn/datasets/sourandspicyhotpot/PureDocBench)，该镜像为个人评测用途同步，不代表原作者背书，不修改原始 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 许可。

- 原始数据版本：`a062ddb8ac38909b9817ac9df735572b6da454f1`。
- ModelScope 图片固定提交：`b5bb2a04f7e2232e75658812d658c8deaab7dfb1`。
- 图片由原始压缩包解压，保留文件名和目录结构，未缩放或修改图片内容。
- 评分标注仍由脚本从 Hugging Face 的上述原始版本自动下载并校验 SHA-256；本次只更新图片输入来源，评分代码和口径不变。

## 解析与评分

在本目录（`benchmark/document_understanding/`）执行以下命令运行 Clean：

```bash
TRACK=clean
python run.py parse "examples/puredocbench/$TRACK.jsonl" "predictions/$TRACK" --concurrency 2
python run.py score "$TRACK" "predictions/$TRACK"
```

运行 Digital 和 Real 时，分别改为 `TRACK=digital` 和 `TRACK=real`。按终端提示输入你自己的 API Key；并发可根据账号配额调整。服务地址配置见 [README](../README_zh.md#参数与配置)。

如有失败，使用原命令和原目录继续，具体行为见[失败处理](troubleshooting.md)。评分前应补齐全部 1,475 份 Markdown。脚本使用官方 PureDocBench 导出工具的 strict 模式构造评测输入，再运行固定版本的 OmniDocBench 评测器。

各组结果保存在 `runs/<组名>/<运行时间>/scores.json`。三组均分为 Clean、Digital、Real 的 Overall 算术平均值；只有三组均完整评分后才能报告三组均分。

请保留原图清单、逐页 Markdown 和整个评分目录。各组必须使用独立目录。已有旧 URL 的任务状态不能直接复用到新清单；遇到输入变化提示时请使用新的输出目录。

## 输入清单格式

每行一个 JSON 对象，`image` 是官方原图文件名，`file_url` 是对应图片的公网下载直链。脚本将 `image` 的扩展名替换为 `.md` 作为输出文件名。同一组内文件名去掉扩展名后必须唯一。

```json
{"image":"官方原图文件名.png","file_url":"https://example.org/download/file-id"}
```

上述为自定义输入格式示例，内置清单可直接使用，不需要手工修改。清单中的图片地址固定到提交版本，不使用会过期的临时签名地址。
