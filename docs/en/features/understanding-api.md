---
description: Parse PDFs, Office docs, 3D STEP/STP, CAD DWG, audio/video into Markdown + JSON through the hosted Understanding API, billed by usage.
---

# Multimodal Content Understanding

OpenViking ships with lightweight parsers for Markdown, text, and code. For PDFs, Office documents, images, audio/video, and especially **3D models and CAD drawings**, the recommended path is the [Understanding API](https://openviking.ai/understanding-api) — a hosted multimodal parsing service that outputs Markdown + JSON artifacts directly into OpenViking's retrieval and Agent consumption pipeline.

## What it parses

| Category | Size Limit | Supported Formats | Output |
| --- | --- | --- | --- |
| Plain text | 10 MB | txt, markdown, html | Markdown, JSON |
| Documents | 350 MB | doc, docx, ppt, pptx, xlsx, csv | Markdown, JSON |
| Documents | 1 GB | pdf, epub | Markdown, JSON |
| Images | 200 MB | jpg, jpeg, png, webp, bmp, tiff | Markdown, JSON |
| Audio | 1 GB | mp3, flac, aac, wav, ogg, ac3, opus, m4a | Transcript JSON |
| Video | 2 GB | mp4, mov, avi, flv, mkv, webm | Sliced MP4, frame PNGs, video script Markdown, transcript JSON |
| **CAD drawings** | **20 MB** | **dwg** | Source DWG, view PNGs, view detail Markdown, drawing detail JSON |
| **3D models** | **50 MB** | **step, stp, sldprt, sldasm** | Source STEP, **14-view PNGs**, info summary Markdown, model detail JSON |

## 3D models and CAD drawings

This is where OpenViking stands apart from generic document parsers.

When you import a STEP or STP file, the Understanding API produces **6 orthogonal views** (front, back, left, right, top, bottom) and **8 axonometric views**, plus an info summary and a model-detail JSON. All geometry, PMI (dimensions, tolerances, datums), assembly hierarchy, and process notes are preserved — and the service distinguishes design annotations from system-calculated bounding envelopes.

Agents can then query naturally:

- "Find an L-shaped mount with a horizontal 4-hole (Φ11, 160×160mm) base and vertical connection holes"
- "Generate a BOM for Part X and estimate cost using historical procurement quotes"
- "List all products using this M3×8 hex socket screw, with quantities"

CAD drawings (DWG) keep the full layout, break down by view, and output structured title block, BOM, and technical requirements. Import both STEP and DWG for the same assembly — they align later by drawing or part number.

## Parsing quality

Benchmark scores on two public document-understanding datasets:

- **OmniDocBench v1.6 Full**: **98.58** (PaddleOCR-VL-1.8 in second place at 97.43)
- **PureDocBench**: **80.45** (second place at 79.69)

Reproducible scripts are in [`benchmark/document_understanding/`](https://github.com/volcengine/OpenViking/tree/main/benchmark/document_understanding).

## Three parsing paths

OpenViking supports three paths for non-text content. Pick whichever fits:

| Path | What it handles | How to wire up | Best for |
| --- | --- | --- | --- |
| **Built-in parsers** | Markdown, txt, code | Enabled by default | Code repos and plain-text material |
| **Understanding API** | Everything above (including 3D/CAD) | Enable `parser_api` in `ov.conf` | High-quality multimodal parsing |
| **Custom bridge** | PDF, Office, images (not 3D/CAD) | Build a small service implementing three endpoints: `POST /api/v3/files`, `POST /api/v3/responses`, `GET /api/v3/responses/{id}` | You already have a LlamaParse / Azure AI Document Intelligence / Amazon Textract subscription and want to reuse it |

A working example is [`examples/llamaparse-understanding-bridge/`](https://github.com/volcengine/OpenViking/blob/main/examples/llamaparse-understanding-bridge/README.md) — about 100 lines of Python that translate OpenViking requests into LlamaParse v2 calls.

## 5-minute setup

1. **Get an API key** from the [Understanding API product page](https://openviking.ai/understanding-api).

2. **Edit `ov.conf`** to add a `parser_api` section:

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

The `extensions` whitelist controls which file types go through the Understanding API. Everything else stays on the built-in parsers.

3. **Restart the server** and verify connectivity:

```bash
openviking-server doctor
```

4. **Import a STEP file to try it**:

```bash
ov add-resource demo.step --to viking://resources/try-understanding --wait
ov tree viking://resources/try-understanding
# You should see 14-view PNGs, an info summary Markdown, and a model-detail JSON
```

## Billing

Billed on `usage.total_tokens` returned with each completed task, at **¥4.8 / million tokens**. A typical PDF runs a few thousand tokens (a few cents). Tokens are a unified metering unit from the service — not file bytes, not raw words, not the input/output tokens of a single LLM call.

Activate and manage usage in the [Volcano Engine console](https://console.volcengine.com/vikingdb/openviking/region:openviking+cn-beijing/content-understanding/preview?screen=console&tab=activation&projectName=default).
