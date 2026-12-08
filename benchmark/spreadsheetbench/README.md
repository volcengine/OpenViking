# SpreadsheetBench Benchmark

Run [SpreadsheetBench](https://github.com/RUCKBReasoning/SpreadsheetBench) Verified-400 with
VikingBot and train OpenViking experiences on it, using the same session/train pipeline as
[tau2](../tau2/train/README.md).

In each task the agent gets a workbook and an instruction, writes a `solution.py` and runs it to
produce the output workbook. The score is 1 if every cell of the answer region matches the golden
workbook, and 0 otherwise.

`split_tasks.json` fixes 66 train and 40 test tasks out of the 400.

```text
benchmark/spreadsheetbench/
  setup_env.sh                 check dependencies, download the dataset
  split_tasks.json             train/test task ids
  common/                      dataset, prompts, scoring
  train/                       rollout service and train/eval launchers
```

## 1. Setup

You need:

- Python 3.11+, and Rust, CMake and a C++17 compiler to build OpenViking from source
  ([versions](../../CONTRIBUTING.md#prerequisites));
- LibreOffice, which recalculates formulas before scoring;
- a working `~/.openviking/ov.conf` with `embedding`, `vlm` and, for the agent, `bot.agents`
  ([VikingBot configuration](../../docs/en/guides/17-vikingbot.md)).

Docker is not needed.

```bash
apt-get install libreoffice-calc        # macOS: brew install --cask libreoffice
uv pip install -e '.[bot]'              # from the repository root, in an activated venv
bash benchmark/spreadsheetbench/setup_env.sh
```

The model, temperature and thinking mode change the score. Set them explicitly to keep runs
comparable. `vlm` learns experiences from the train rollouts (keep thinking off), and `bot.agents`
solves the tasks. Merge these into your provider settings:

```json
"vlm": {
  "provider": "volcengine",
  "model": "doubao-seed-2-0-pro-260215",
  "temperature": 0.0,
  "thinking": false
},
"bot": {
  "agents": {
    "provider": "volcengine",
    "model": "doubao-seed-2-0-pro-260215",
    "temperature": 0.7,
    "thinking": true
  }
}
```

> The agent's shell commands run directly on this machine, not in a container. Use a machine where
> that is acceptable.

## 2. Run

Start with a small run to check the setup. It trains on three tasks for one epoch and evaluates two
test tasks before and after:

```bash
bash benchmark/spreadsheetbench/train/restart_vikingbot_train_eval.sh \
  --epochs 1 --train-index 0,1,2 --eval-index 0,1 --trials 1 --skip-final-eval
```

Then run the full benchmark. Without arguments this is 5 epochs over the 66 train tasks, with the
40 test tasks evaluated 8 times before training and after each epoch:

```bash
bash benchmark/spreadsheetbench/train/restart_vikingbot_train_eval.sh
```

See [train/README.md](train/README.md) for options, results and how to plug in another recall
scheme.

## Acknowledgements

The task prompts are adapted from [SkillOpt](https://github.com/microsoft/SkillOpt), under the
[MIT License](common/SKILLOPT_LICENSE.txt).
