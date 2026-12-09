# PureDocBench Guide

[简体中文版](puredocbench.md)

Complete the environment setup in the README and obtain an API key first. PureDocBench ships three tracks — Clean, Digital, Real — of 1,475 pages each. Parse and score each track separately.

## Input data

The repository includes three ready-to-use manifests pointing at public image URLs; you do not need to download images or configure object storage yourself.

| Track | Pages | Manifest |
| --- | ---: | --- |
| Clean | 1,475 | [clean.jsonl](../examples/puredocbench/clean.jsonl) |
| Digital | 1,475 | [digital.jsonl](../examples/puredocbench/digital.jsonl) |
| Real | 1,475 | [real.jsonl](../examples/puredocbench/real.jsonl) |

Thanks to the [PureDocBench authors](https://huggingface.co/datasets/zhihengli-casia/puredocbench) for releasing the dataset under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The manifests point at an [unofficial ModelScope mirror](https://modelscope.cn/datasets/sourandspicyhotpot/PureDocBench) synced for personal evaluation use; the mirror is not endorsed by the original authors and does not alter the original license.

- Original annotation version: `a062ddb8ac38909b9817ac9df735572b6da454f1`.
- Pinned ModelScope image revision: `b5bb2a04f7e2232e75658812d658c8deaab7dfb1`.
- Images are extracted from the original archives with file names and directory structure preserved; no scaling or content modification.
- Scoring annotations are still fetched by the script from the original Hugging Face release and verified by SHA-256; only the image input source changes while the evaluator and scoring methodology remain identical.

## Parsing and scoring

From this directory (`benchmark/document_understanding/`), run the following for the Clean track:

```bash
TRACK=clean
python run.py parse "examples/puredocbench/$TRACK.jsonl" "predictions/$TRACK" --concurrency 2
python run.py score "$TRACK" "predictions/$TRACK"
```

For Digital and Real, set `TRACK=digital` and `TRACK=real` respectively. Enter your API key when prompted; adjust concurrency to match your account quota. See the [README](../README.md#options-and-configuration) for endpoint configuration.

On failure, re-run the same command against the same output directory to resume. See [Troubleshooting](troubleshooting.md) for resume behavior. All 1,475 Markdown files must be present before scoring. The script uses the official PureDocBench export tool in strict mode to build evaluator inputs, then runs a pinned version of the OmniDocBench evaluator.

Per-track results are stored under `runs/<track>/<timestamp>/scores.json`. The three-track average is the arithmetic mean of the Clean, Digital, and Real Overalls; only report the average after all three tracks have scored successfully.

Keep the manifests, per-page Markdown, and the full scoring directories. Each track must use its own output directory. Task state saved against old URLs cannot be reused when the manifest changes; when prompted about an input change, start with a fresh output directory.

## Manifest format

Each line is a JSON object. `image` is the original file name, `file_url` is a publicly downloadable URL for that image. The script replaces the extension of `image` with `.md` for the output file. File stems must be unique within a track.

```json
{"image":"original-file-name.png","file_url":"https://example.org/download/file-id"}
```

The bundled manifests can be used as-is; no manual editing is required. URLs in the manifests are pinned to a specific revision and do not use expiring pre-signed links.
