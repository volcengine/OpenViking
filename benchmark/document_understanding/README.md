# Document Understanding Benchmark

English | [简体中文](README_zh.md)

This benchmark evaluates OpenViking's document-understanding capability on two public datasets — **OmniDocBench** and **PureDocBench**. It submits document images/PDFs to the Understanding API, retrieves Markdown, and runs pinned versions of the official evaluators to compute scores.

The repository ships with complete image manifests for both datasets. Once you have an API key and a working environment, you can run parse and score commands directly; the script submits URLs, waits for async parsing, downloads Markdown, and fetches the official evaluator code and ground truth for scoring. You can also parse individual documents outside the benchmarks — see [Parse your own documents](#parse-your-own-documents).

- [Understanding API documentation](https://docs.volcengine.com/docs/vector-database-vikingdb/api-description?lang=zh) · [Get an API key](https://console.volcengine.com/vikingdb/openviking/region:openviking+cn-beijing/content-understanding/preview?screen=console&tab=activation&projectName=default)
- [Datasets](#datasets) · [Quick start](#quick-start) · [Showcases](docs/showcase_en.md) · [Prerequisites](#prerequisites-and-api-key) · [OmniDocBench](#run-omnidocbench) · [PureDocBench](#run-puredocbench) · [Inspecting results](#inspecting-and-verifying-results) · [Options](#options-and-configuration)
- [Troubleshooting](docs/troubleshooting_en.md) · [Reproducibility notes](docs/reproducibility_en.md) · [PureDocBench guide](docs/puredocbench_en.md)

## Results at a glance

Reference scores produced with this repository's default configuration against the public Volcengine Understanding API endpoint (2026-12-09):

**OmniDocBench v1.6 Full · Overall 98.58**

![OmniDocBench scores](docs/images/scores/omnidocbench-en.png)

**PureDocBench · Overall 80.45**

![PureDocBench scores](docs/images/scores/puredocbench-en.png)

- 🔍 **Side-by-side showcases**: hard parsing details with model-output comparisons → [docs/showcase_en.md](docs/showcase_en.md)
- 🧪 **Reproduction steps**: follow the Quick Start below to re-parse and re-score with your own API key
- 📋 **Methodology & versions**: pinned evaluator commits, dataset SHAs, image digests, scoring formulas → [docs/reproducibility_en.md](docs/reproducibility_en.md)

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
│   ├── cases/                   # showcase source images (some are cropped close-ups)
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
| **Showcase images** | 7 | [examples/cases/](examples/cases/) · [7 illustrated cases](docs/showcase_en.md) (for illustration, not a runnable manifest) |

Use the manifests as-is; you do not need to download or upload any images yourself.

## Quick start

From the OpenViking repository root:

```bash
cd benchmark/document_understanding
docker info            # confirm Docker is installed and running

# OmniDocBench example: parse 1,651 pages, then score
python run.py parse examples/omnidocbench.jsonl predictions/omni --concurrency 2
python run.py score omni predictions/omni
```

`python run.py parse` prompts for an API key (input is not echoed). The sections below walk through each step.

## Prerequisites and API key

Run on macOS or Linux. A full benchmark run requires the following local tools and service credentials.

| Item | Used for | What you need to do |
| --- | --- | --- |
| Python 3.9+ | parse and score entry points | Ensure `python3` is available; scripts use the standard library |
| Git | fetch official evaluator code | Ensure `git` is available |
| curl | download ground truth | Ensure `curl` is available |
| tar | extract PureDocBench ground truth | Ensure `tar` is available |
| Docker | run the scoring environment | Install and start Docker in advance; `docker info` must succeed for the current user |
| API key | call the Understanding API | Obtain an API key from the [Volcengine console](https://console.volcengine.com/vikingdb/openviking/region:openviking+cn-beijing/content-understanding/preview?screen=console&tab=activation&projectName=default); permissions, quota, and billing are governed by Volcengine. See the [Understanding API documentation](https://docs.volcengine.com/docs/vector-database-vikingdb/api-description?lang=zh) for request semantics. Enter the key at the prompt |

**What the scripts prepare automatically**

| Item | How |
| --- | --- |
| Test image URLs | Bundled manifests; the service fetches images by URL |
| Official evaluator code | Pinned commits are fetched from GitHub on first `score` |
| Official ground truth | Downloaded and SHA-256 verified on first `score` |
| Scoring image and dependencies | A pinned Docker image is pulled from `ghcr.io` on first `score` |

Docker itself must be pre-installed; the scoring image is pulled automatically by `python run.py score`. Downloaded code and ground truth are cached in `.cache/`, and the image is cached by Docker, so subsequent runs reuse them.

ModelScope, Hugging Face, and `ghcr.io` are the download sources. OmniDocBench ground truth comes from ModelScope; PureDocBench ground truth comes from Hugging Face. The scoring machine must be able to reach those sources and GitHub, and the Understanding API service must be able to fetch the ModelScope image URLs in the manifests.

For non-interactive use, set `UNDERSTANDING_API_KEY` (see [Options](#options-and-configuration)).

## Run OmniDocBench

**1. Parse the full dataset**

The repository ships with a **1,651-page** manifest pointing to a fixed revision of the original images on ModelScope; no manual download or upload is needed.

```bash
python run.py parse examples/omnidocbench.jsonl predictions/omni --concurrency 2
```

Enter the API key when prompted (input is not echoed). The script processes pages concurrently at `--concurrency` (default 2) and saves Markdown page-by-page under `predictions/omni/`. Adjust `--concurrency` to fit your account quota.

On failure or interruption, rerun the same command; already-saved results are hash-verified and skipped, and existing task IDs are reused. See [Troubleshooting](docs/troubleshooting_en.md) for retry boundaries.

**2. Compute scores**

After parsing completes successfully:

```bash
python run.py score omni predictions/omni
```

The script verifies page counts and filenames, fetches pinned evaluator code and ground truth, and runs scoring inside Docker. It stops if any Markdown file is missing; complete the parse first.

## Run PureDocBench

The repository ships with three manifests (Clean, Digital, Real), each with **1,475 pages**, pointing to a fixed revision of an [unofficial ModelScope mirror](https://modelscope.cn/datasets/sourandspicyhotpot/PureDocBench). No manual upload or URL organization is needed.

Run the three pairs of commands separately. Start scoring each track only after all Markdown for that track has been produced.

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

The reported Avg₃ is the arithmetic mean of Overall across Clean, Digital, and Real. See the [PureDocBench guide](docs/puredocbench_en.md) for data sources, pinned revisions, and scoring details.

## Inspecting and verifying results

The terminal prints Overall and the path to `scores.json`. Each scoring run writes to a fresh directory.

| Path | Content |
| --- | --- |
| `predictions/<track>/*.md` | Per-page Markdown returned by the service |
| `predictions/<track>/.tasks/` | Task IDs and resumable state |
| `predictions/<track>/.events.jsonl` | Submission, failure, and result-hash audit log |
| `runs/<track>/<timestamp>/scores.json` | Overall and per-component scores |
| `runs/<track>/<timestamp>/` | Full scoring configuration and artifacts; keep the directory intact |

Track names are `omni` for OmniDocBench and `clean`, `digital`, `real` for PureDocBench.

OmniDocBench Overall is the mean of text, table, and formula components; reading order is reported separately. PureDocBench uses the official exporter to build scoring inputs and then runs a pinned evaluator.

Re-running `python run.py score` against the same Markdown directory verifies the scoring pipeline. Re-invoking the service produces fresh predictions and may change scores as model outputs or service versions evolve. Keep the manifests, per-page Markdown, and full run directories, and record the service endpoint, version, and date. See [Reproducibility notes](docs/reproducibility_en.md) for metric definitions and verification steps.

## Resuming after failure or interruption

Re-run the same parse command with the original manifest and output directory. Keep `.tasks/` inside the output directory.

- Pages whose Markdown has already been downloaded and hash-verified are skipped.
- Pages with an existing task ID continue polling that task.
- Pages that reach a confirmed `failed` state are automatically retried up to 2 times; if they still fail, the page is reported and can be resumed later.
- Polling timeouts preserve the original task ID; if a task stays in processing indefinitely, share the task ID with the service provider.

Scoring requires complete predictions; finish failed pages before scoring. Rate limits, request timeouts, and download retries are covered in [Troubleshooting](docs/troubleshooting_en.md).

Automatic retries are configured via `--failed-retries N` (default `2`, set to `0` to disable). Including the initial attempt, at most 3 accepted tasks are created per page; retries may incur additional API cost. Retries share the concurrency cap and submit cadence and are recorded in `.events.jsonl`. Polling timeouts preserve the original task ID and do not trigger automatic retries.

## Options and configuration

| Option | Usage |
| --- | --- |
| Submit cadence | `--submit-interval N`, at least `1` second between submissions by default; concurrency and submit rate are controlled independently |
| Concurrency | `--concurrency N`, default `2`; one slot covers submission, polling, and download |
| Bulk input | Put one URL per line in `urls.txt` and run `python run.py parse urls.txt predictions/custom --concurrency 2` |
| JSONL manifest | One JSON object per line, with `image` as the filename and `file_url` as the public URL; format described in the [PureDocBench guide](docs/puredocbench_en.md#manifest-format); `examples/pages.jsonl` is a single-page example |
| Non-interactive auth | Set the `UNDERSTANDING_API_KEY` environment variable; otherwise the key is read from the prompt |
| Service endpoint | Defaults to `https://api.vikingdb.cn-beijing.volces.com/understanding-api`; override with `UNDERSTANDING_BASE` |
| Failure retries | `--failed-retries N`, default `2`, set to `0` to disable |
| Existing Markdown | Run `python run.py score {omni,clean,digital,real} <markdown-directory>` |

If the service provider gives you an alternative endpoint, set `UNDERSTANDING_BASE` to that base URL before running the same commands.

You do not need to edit script source. Benchmark inputs must keep the official filenames; when a URL does not end with the original filename, use the [JSONL manifest format](docs/puredocbench_en.md#manifest-format).

## Parse your own documents

To test an arbitrary PDF or image, upload it to object storage or another HTTP service and obtain a direct download URL reachable by the endpoint, then run:

```bash
python run.py 'https://example.org/documents/report.pdf'
```

The result is saved to `predictions/report.md`. This step only parses the document; scoring requires a complete dataset and official ground truth.

URLs must allow the service to download the original file directly, without login, cookies, or a VPN. Preserve query parameters on temporarily signed URLs; they must remain valid when the service fetches the file.
