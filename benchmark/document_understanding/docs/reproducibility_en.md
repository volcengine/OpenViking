# Reproducibility Notes

[简体中文版](reproducibility.md)

Reproducing a score requires pinning inputs, parsed outputs, and scoring conditions. Re-requesting the remote service can yield different results; re-scoring from the same saved Markdown only validates the scoring pipeline. Record the two operations separately.

## Pinned versions

The values below are sourced from `scripts/score.py`. Update this document whenever they change.

| Item | Pinned version |
| --- | --- |
| OmniDocBench evaluator code | `f133a71e9e91c3621c7ce8994200a7b394a06eb3` |
| OmniDocBench ModelScope data | `297ee5063d6ecc36fe14f3eb4f456607cc895f4a` |
| PureDocBench export code | `83b9782066e4e837b4cc1d93dd37b685f477b3bf` |
| PureDocBench ModelScope images | `b5bb2a04f7e2232e75658812d658c8deaab7dfb1` |
| PureDocBench Hugging Face annotations | `a062ddb8ac38909b9817ac9df735572b6da454f1` |
| Scoring image | `ghcr.io/zeng-weijun/omnidocbench-eval@sha256:6116ad72172e763b5c43e963d5efebf2093f2362b975f58156ce4f6c9142e617` |

Downloaded annotations are verified with SHA-256. Code entry points are `scripts/score.py` and `scripts/evaluate.py`. Pinning URLs alone does not prove the bytes the server received are identical; strict audits also require per-image hashes matched against server-side intake logs.

## Scoring inputs and alignment

The parse script downloads Markdown returned by the service page-by-page and does not perform client-side content revision, bbox mapping, or JSON-to-Markdown conversion. The evaluator is responsible for matching Markdown content against the official annotations.

OmniDocBench uses `quick_match`. Match-timeout and fallback parameters are written into this run's `eval.yaml`; using "the official evaluator" does not by itself make a configuration identical to another report. PureDocBench uses the official export tool to generate its configuration; the effective config lives under each track's run directory.

## OmniDocBench metrics

| Output field | Meaning | Direction |
| --- | --- | --- |
| `text_edit` | Normalized text edit distance | lower is better |
| `table_teds` | Table TEDS, multiplied by 100 | higher is better |
| `table_teds_s` | Table structure TEDS, multiplied by 100 | higher is better |
| `formula_cdm` | Formula CDM, multiplied by 100 | higher is better |
| `reading_order_edit` | Reading-order edit distance | lower is better |

The Overall formula in this repository is:

```text
Overall = ((1 - text_edit) × 100 + table_teds + formula_cdm) / 3
```

Reading order and structure TEDS are reported separately and are not included in Overall above. The script cross-checks Overall against the value in the official run summary. PureDocBench uses the metrics and Overall from the official run summary; the Avg₃ across the three tracks is the arithmetic mean of the three full-track Overalls.

## How to verify a run

1. Verify input track, versions, and page count; confirm no failed pages were excluded.
2. Keep per-page Markdown; cross-check filenames against the official images.
3. Keep the full scoring directory; inspect the actual configuration and evaluator version.
4. For OmniDocBench, confirm `manifest.json` has `status: complete`, and check hashes for annotations, predictions, and scoring code.
5. Re-run `python run.py score` on the same Markdown and compare Overall, per-metric values, and the raw evaluator output.

PureDocBench currently lacks a scoring audit checklist fully equivalent to OmniDocBench. The `.events.jsonl` from the parse stage records per-page task IDs and result hashes; when publishing results also save the service version, input manifest, and full scoring artifacts.

## What to provide when publishing scores

| Record | Must include |
| --- | --- |
| Identity | Date, commit of this repository used, endpoint URL, traceable service version |
| Input | Data version, full manifest, track, page count, file hashes |
| Invocation | Request parameters, concurrency, success count, failed pages, retry counts and which task IDs were finally used |
| Artifacts | Per-page Markdown, raw scoring output, configuration and version records |
| Metrics | Overall, per-metric values, full sample count; for multi-run reports list each run and the average |

## Reference result (2026-12-09)

The two charts below show a run against the default configuration of this repository using the Volcengine public Understanding API endpoint. The pinned commits and versions are listed in the table at the top of this page. Re-run to get your own numbers.

| OmniDocBench v1.6 Full · Overall 98.58 | PureDocBench · Overall 80.45 |
| :-: | :-: |
| ![OmniDocBench scores](images/scores/omnidocbench.png) | ![PureDocBench scores](images/scores/puredocbench.png) |

When publishing results follow the checklist above (identity, inputs, invocation, artifacts, metrics) and keep the full scoring directory for audit. Do not include API keys, authorization headers, or still-valid pre-signed URLs in reports.
