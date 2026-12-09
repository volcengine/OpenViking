# Document Understanding Benchmark

English | [简体中文](README_zh.md)

Evaluates OpenViking's Understanding API on two public document datasets — **OmniDocBench** and **PureDocBench**. The script submits document images/PDFs to the API, retrieves Markdown, and runs pinned versions of the official evaluators to score results. The repository ships with complete image manifests for both datasets and also supports parsing arbitrary single documents.

**Links**: [API documentation](https://docs.volcengine.com/docs/vector-database-vikingdb/api-description?lang=zh) · [Request access](https://openviking.ai/understanding-api) · [Showcases](docs/showcase_en.md) · [Methodology](docs/reproducibility_en.md) · [Troubleshooting](docs/troubleshooting_en.md)

## Results at a glance

Current scores on the public Understanding API endpoint:

**OmniDocBench v1.6 Full · Overall 98.58**

![OmniDocBench scores](docs/images/scores/omnidocbench-en.png)

**PureDocBench · Overall 80.45**

![PureDocBench scores](docs/images/scores/puredocbench-en.png)

- Want side-by-side model comparisons on hard parsing details? Open the [showcases](docs/showcase_en.md).
- Ready to run it yourself? Jump to [Quick Start](#quick-start).
- Curious about versions, image digests, or scoring formulas? See the [methodology notes](docs/reproducibility_en.md).

> Scores drift as models and datasets evolve; the numbers above are a reference from the public endpoint on 2026-12-09 with default parameters. Treat your own fresh run as ground truth.

## Layout

```
benchmark/document_understanding/
├── run.py                       # dispatcher (parse / score)
├── scripts/
│   ├── parse.py                 # submit documents, poll, download Markdown
│   ├── score.py                 # fetch pinned evaluators and run scoring
│   ├── evaluate.py              # single-run wrapper over all four OmniDocBench metrics
│   ├── fetch_results.py         # bulk-download completed tasks (internal)
│   └── cdm_preflight.py         # TeX Live self-check for formula scoring
├── examples/                    # bundled image manifests
│   ├── omnidocbench.jsonl
│   ├── pages.jsonl              # single-page smoke example
│   ├── cases/                   # showcase originals
│   └── puredocbench/{clean,digital,real}.jsonl
├── docs/                        # detailed guides
```

## Datasets

| Dataset | Pages | Manifest |
| --- | ---: | --- |
| OmniDocBench | 1,651 | [omnidocbench.jsonl](examples/omnidocbench.jsonl) |
| PureDocBench Clean | 1,475 | [clean.jsonl](examples/puredocbench/clean.jsonl) |
| PureDocBench Digital | 1,475 | [digital.jsonl](examples/puredocbench/digital.jsonl) |
| PureDocBench Real | 1,475 | [real.jsonl](examples/puredocbench/real.jsonl) |
| Single-page example | 1 | [pages.jsonl](examples/pages.jsonl) |
| Showcase originals | 7 | [examples/cases/](examples/cases/) · paired with the [showcases page](docs/showcase_en.md) |

## Quick start

```bash
cd benchmark/document_understanding
docker info            # confirm Docker is installed and running

# OmniDocBench: parse 1,651 pages, then score
python run.py parse examples/omnidocbench.jsonl predictions/omni --concurrency 2
python run.py score omni predictions/omni
```

Enter the API key at the prompt (input is not echoed). Sections below walk through each step.

## Prerequisites and API key

Run on macOS or Linux. A full benchmark run requires the following local tools and service credentials.

| Item | Purpose | Notes |
| --- | --- | --- |
| Python 3.9+ | entry scripts | standard library only; ensure `python3` is available |
| Git | fetch evaluator code | ensure `git` is available |
| curl / tar | download & extract ground truth | ensure both commands are available |
| Docker | run the scoring container | install and start Docker in advance; `docker info` must succeed for the current user |
| API key | call the Understanding API | request access at the [product page](https://openviking.ai/understanding-api); permissions, quota, and billing are governed by Volcengine. See the [API docs](https://docs.volcengine.com/docs/vector-database-vikingdb/api-description?lang=zh) for request semantics |

**What the scripts prepare automatically**

| Item | How |
| --- | --- |
| Test image URLs | bundled manifests; the service fetches images by URL |
| Official evaluator code | pinned commits fetched from GitHub on first `score` |
| Official ground truth | downloaded and SHA-256 verified on first `score` |
| Scoring image | pinned Docker image pulled from `ghcr.io` on first `score` |

Docker itself must be pre-installed; everything else is pulled and cached automatically on first run (code/ground truth in `.cache/`, image by Docker).

OmniDocBench ground truth comes from ModelScope, PureDocBench from Hugging Face, and the scoring image is hosted on `ghcr.io`. The scoring machine must reach these sources and GitHub; the API service must be able to fetch ModelScope image URLs in the manifests.

Set `UNDERSTANDING_API_KEY` for non-interactive use; otherwise enter the key at the prompt (input is not echoed).

## Run OmniDocBench

**1. Parse**

```bash
python run.py parse examples/omnidocbench.jsonl predictions/omni --concurrency 2
```

Enter the API key when prompted. The script saves Markdown page-by-page under `predictions/omni/` (default concurrency 2; adjust to fit your quota).

On failure or interruption, rerun the same command to resume: saved pages are skipped and existing task IDs continue polling. See [Troubleshooting](docs/troubleshooting_en.md) for retry boundaries.

**2. Score**

```bash
python run.py score omni predictions/omni
```

The script verifies page counts and filenames, pulls pinned evaluator code and ground truth, and runs scoring inside Docker. It stops if any Markdown is missing; complete the parse first.

## Run PureDocBench

The repository ships with three manifests (Clean, Digital, Real), each with 1,475 pages. Thanks to the [PureDocBench authors](https://huggingface.co/datasets/zhihengli-casia/puredocbench) for releasing the dataset under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/); the bundled manifests point to a [ModelScope mirror](https://modelscope.cn/datasets/sourandspicyhotpot/PureDocBench) synced for evaluation, while scoring annotations are still pulled from the original Hugging Face release and SHA-256 verified. Pinned revisions are listed in the [methodology notes](docs/reproducibility_en.md).

Run the three pairs of commands separately; start scoring a track only after all its Markdown has been produced.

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

The reported Avg₃ is the arithmetic mean of Overall across the three tracks. The script uses the official PureDocBench exporter in strict mode to build evaluator inputs, then runs a pinned evaluator.

## Inspecting and verifying results

The terminal prints Overall and the path to `scores.json`. Each scoring run writes to a fresh directory.

| Path | Content |
| --- | --- |
| `predictions/<track>/*.md` | per-page Markdown |
| `predictions/<track>/.tasks/` | task IDs and resumable state |
| `predictions/<track>/.events.jsonl` | submission, failure, and result-hash audit log |
| `runs/<track>/<timestamp>/scores.json` | Overall and per-component scores |
| `runs/<track>/<timestamp>/` | full scoring configuration and artifacts; keep intact |

Track names are `omni` for OmniDocBench and `clean`, `digital`, `real` for PureDocBench.

OmniDocBench Overall is the mean of text, table, and formula; reading order is reported separately. PureDocBench uses the official exporter to build scoring inputs, then runs a pinned evaluator.

Re-running `python run.py score` against the same Markdown directory verifies the scoring pipeline. Re-invoking the service produces fresh predictions and may change scores as model outputs or service versions evolve. See [Methodology notes](docs/reproducibility_en.md) for metric definitions and verification steps.

## Resuming after failure or interruption

Re-run the same parse command with the original manifest and output directory; keep `.tasks/` inside the output directory.

- Pages whose Markdown is already downloaded and hash-verified are skipped.
- Pages with an existing task ID continue polling that task.
- Pages that reach a confirmed `failed` state are automatically retried up to 2 times; if they still fail, the page is reported and can be resumed later.
- Polling timeouts preserve the original task ID; if a task stays in processing indefinitely, share the task ID with the service provider.

Scoring requires complete predictions; finish failed pages before scoring.

Automatic retries are configured via `--failed-retries N` (default `2`, set to `0` to disable). Including the initial attempt, at most 3 accepted tasks are created per page; retries share the concurrency cap and submit cadence and are recorded in `.events.jsonl`. Rate limits, request timeouts, and download retries are covered in [Troubleshooting](docs/troubleshooting_en.md).

## Options and configuration

| Option | Usage |
| --- | --- |
| Submit cadence | `--submit-interval N`; at least 1 second between submissions by default (concurrency and submit rate controlled independently) |
| Concurrency | `--concurrency N`; default `2`, one slot covers submission, polling, and download |
| Bulk URLs | put one URL per line in `urls.txt` and run `python run.py parse urls.txt predictions/custom --concurrency 2` |
| JSONL manifest | one JSON object per line with `image` (filename) and `file_url` (public URL); see [Custom documents](#parse-your-own-documents) below; `examples/pages.jsonl` is a single-page example |
| Auth | set `UNDERSTANDING_API_KEY`; otherwise the key is read from the prompt |
| Service endpoint | defaults to `https://api.vikingdb.cn-beijing.volces.com/understanding-api`; override with `UNDERSTANDING_BASE` |
| Failure retries | `--failed-retries N`; default `2`, set to `0` to disable |
| Existing Markdown | run `python run.py score {omni,clean,digital,real} <markdown-dir>` |

If the service gives you an alternative endpoint, set `UNDERSTANDING_BASE` before running commands. You do not need to edit script source. Benchmark inputs must keep the official filenames; when a URL does not end with the original filename, use the [JSONL manifest format](#jsonl-manifest-format) below.

## Parse your own documents

To test an arbitrary PDF or image, upload it to object storage or another HTTP service to get a direct download URL, then run:

```bash
python run.py 'https://example.org/documents/report.pdf'
```

The result is saved to `predictions/report.md`. This step only parses the document; scoring requires a complete dataset and official ground truth.

URLs must let the service download the original file directly without login, cookies, or a VPN. Preserve query parameters on temporarily signed URLs; they must remain valid when the service fetches the file.

### JSONL manifest format

To parse multiple files, use a JSONL manifest: one JSON object per line, where `image` is the filename (the script replaces the extension with `.md` for the output) and `file_url` is the public URL. File stems must be unique within a manifest.

```json
{"image":"report.pdf","file_url":"https://example.org/download/report.pdf"}
{"image":"figure.png","file_url":"https://example.org/download/figure.png"}
```

The bundled manifests already follow this format and can be used as-is.
