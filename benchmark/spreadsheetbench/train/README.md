# SpreadsheetBench Train/Eval Pipeline

SpreadsheetBench training/evaluation uses the generic OpenViking session/train batch pipeline. Use
`restart_vikingbot_train_eval.sh` as the main entrypoint: it starts the required services, waits for
health checks and launches the batch runner. For installation, see [../README.md](../README.md).

## 1. Main entrypoint

```bash
bash benchmark/spreadsheetbench/train/restart_vikingbot_train_eval.sh
```

What the launcher does:

1. writes the slot's OpenViking config: models and keys come from `$OPENVIKING_CONFIG_FILE` (default
   `~/.openviking/ov.conf`), storage and server settings are replaced by the slot's own;
2. moves the slot's old OpenViking data to `data.<timestamp>`, so training starts from an empty
   library;
3. starts OpenViking and the SpreadsheetBench rollout service;
4. runs `run_batch_train_eval.sh` against them.

Default train/eval arguments are:

```bash
--epochs 5 --trials 8 --train-trials 1 --skip-final-eval
```

If you pass any train/eval arguments, they replace this default list.

Train only, without evaluation:

```bash
bash benchmark/spreadsheetbench/train/restart_vikingbot_train_eval.sh \
  --epochs 5 --eval-split none
```

Evaluate the library of the previous run against the no-memory baseline:

```bash
bash benchmark/spreadsheetbench/train/restart_vikingbot_train_eval.sh \
  --keep-data --epochs 0 --trials 8
```

Evaluate without memory:

```bash
bash benchmark/spreadsheetbench/train/restart_vikingbot_train_eval.sh \
  --epochs 0 --trials 8 --skip-final-eval
```

The services keep running after the batch run. To stop them:

```bash
kill $(cat ~/.openviking_ssb_0/*.pid)
```

## 2. How memory is used

Each train rollout is committed as an OpenViking session, which updates the `cases`, `trajectories`
and `experiences` memories. The committed evaluation says which cell is wrong but withholds the
golden value.

Train and test rollouts recall advice from OpenViking advice search (`search` with
`mode="advice"`) as tau2 does, at three points:

| Trigger | When |
|---------|------|
| `user_message` | Once, before the agent's first model call |
| `before_action` | Before executing a proposed `write_file` or `exec` call |
| `before_reply` | Before the agent's final reply |

Each recall sends the whole conversation so far, including workbook reads and command output,
truncated to the newest 128K characters as in tau2. The server finds up to 3 matching experiences,
loads each from the snapshot pinned at its first use in the rollout and decides all its conditions
again, so a condition judged false at the start (for example "output saved") is judged again
later. Applicable instructions are inserted as an `[Experience Reminder]` message; a proposal that
triggered new advice is dropped and the agent decides again. Identical advice is delivered once per
rollout. The pre-training baseline gets none.

Each rollout records `advice_recalls` (trigger, status, delivered action names and exp_oid per
recall) and `dag_runtime` (snapshot OIDs and delivery events), which the learner uses to credit each
experience.

With advice enabled, an empty model reply no longer ends the rollout: VikingBot only asks for advice
before a final reply when a plain-text hook is set, and with the hook it answers an empty reply
with a request to continue.

A failed search or decision is retried without limit, never run without memory: exponential
backoff from 2 seconds with random jitter, each wait capped at 5 minutes. Each retry logs the error
type, retry number and wait in `service_logs/ssb-service.log`; the rollout records
`advice_retry_count` and `advice_retry_wait_seconds`. Unrecoverable errors, such as a rejected API
key, are retried too, so a run that keeps logging the same error needs to be stopped by hand.

The agent cannot search OpenViking or the web itself: it sees VikingBot's default tools, but only the
file, `exec`, `message` and `render_spreadsheet_values` tools work. The definitions of the other
tools are kept because hiding them lowers the score by several points.

To try another scheme, change `SsbAdviceRuntime` in `experience_recall.py`. Everything around it
(the agent, scoring and committing) stays the same, so results remain comparable. To change how
experiences are learned instead, edit `openviking/session/train` or the memory templates; the
launcher runs the server from this checkout.

## 3. Multiple isolated slots

| Slot value | OpenViking port | SSB service port | OpenViking root | Result directory |
|------------|-----------------|------------------|-----------------|------------------|
| `0` | `2033` | `1964` | `~/.openviking_ssb_0` | `result/spreadsheetbench/train_0` |
| `N` | `2033 + N` | `1964 + N` | `~/.openviking_ssb_N` | `result/spreadsheetbench/train_N` |

Unlike tau2, slot `0` is isolated too and never uses `~/.openviking`.

## 4. Options

### Launcher options

| Option | Default | Description |
|--------|---------|-------------|
| `--slot N` | `0` | Run an isolated experiment slot |
| `--keep-data` | off | Keep the slot's OpenViking data from the previous run |
| `--experience-mode` | `push` | `push` as described above; `none` never shows experiences, also in training |
| `--concurrency` | `40` | Max concurrent rollouts |

### Common train/eval options

| Option | Default | Description |
|--------|---------|-------------|
| `--epochs` | `1`; launcher default `5` | Number of training epochs. Use `0` for eval-only. |
| `--trials` | `8` | Run each eval case N times and aggregate scores |
| `--train-trials` | `1` | Run each train case N times per epoch |
| `--train-index` | all | Train sample(s) at 0-based split index, e.g. `7` or `1,5,6` |
| `--eval-split` | `test` | Split used for evaluation: `test`, `train` or `none` |
| `--eval-index` | all | Eval sample(s) at 0-based index within `--eval-split` |
| `--max-iterations` | `30` | Max model calls per rollout |
| `--skip-baseline-eval` | off | Skip the pre-training baseline eval |
| `--force-baseline-recompute` | off | Recompute the cached baseline |
| `--skip-final-eval` | off; launcher default on | Skip the extra final eval pass |
| `--commit-concurrency` | `40` | Max concurrent `session.commit` submissions |

The baseline is cached under `result/spreadsheetbench/train_N/cache/baseline/`. The cache does not
know about the agent model, so pass `--force-baseline-recompute` after changing it.

See the [tau2 README](../../tau2/train/README.md#4-options) for the remaining runner options.

## 5. Manual service mode

Use this only when you want to manage services yourself. Start OpenViking with
`server.agent_evolution.enabled` set to `true`, then:

```bash
bash benchmark/spreadsheetbench/train/run_service.sh --config /path/to/ov.conf
bash benchmark/spreadsheetbench/train/run_batch_train_eval.sh --config /path/to/ov.conf --epochs 5
```

## 6. Results

```text
result/spreadsheetbench/train_N/
  run_verified_400_<timestamp>/
    report.json                  scores
    events.jsonl                 streaming events
    rollouts/                    prompts, tool calls, evaluation and recalled memory per rollout
  service_logs/                  OpenViking and SpreadsheetBench service logs
  work/                          the agent's solution.py and output workbook per rollout
```

Notes for reading the scores:

- One test pass is 40 tasks, so scores move by several points between passes. Use at least 8 trials,
  and train several libraries before comparing two schemes.
- A rollout that fails on a model error or times out (10 minutes) is retried up to 4 times. Model
  errors are never scored; a rollout that times out every time is scored on what it produced.
- Train task `283-32` (index 17) always scores 0: its answer position covers whole columns, which
  the official evaluator does not support.
