# Tau2 Train/Eval Pipeline

Tau2 training/evaluation uses the generic OpenViking session/train batch
pipeline. In day-to-day runs, use
`benchmark/tau2/train/restart_vikingbot_train_eval.sh` as the main entrypoint:
it restarts the required services, points them at the same slot/config, waits for
health checks, and then launches the batch runner.

`benchmark/tau2/train/run_batch_train_eval.sh` is only the lower-level Tau2
wrapper. Use it when you have already started OpenViking and the Tau2 rollout
service yourself.

## 1. Main entrypoint: restart VikingBot train/eval

```bash
bash benchmark/tau2/train/restart_vikingbot_train_eval.sh
```

For a single isolated DAG-experience smoke run (training + same-task evaluation), use:

```bash
bash benchmark/tau2/train/run_dag_experience_smoke.sh
```

It defaults to slot `7` and task index `0`; override them with `--slot` and
`--task-index`. The wrapper keeps the run isolated, bounds rollout concurrency,
and enables Agent Evolution through the normal launcher.

What the launcher does:

1. prepares the OpenViking config/data directory for the selected slot;
2. restarts OpenViking and the VikingBot API;
3. waits for `http://127.0.0.1:<ov-port>/bot/v1/health`;
4. restarts the Tau2 rollout service with `--rollout-backend vikingbot`;
5. waits for `http://127.0.0.1:<tau2-port>/health`;
6. runs `benchmark/tau2/train/run_batch_train_eval.sh` with the matching
   `--config`, `--server-url`, `--benchmark-service-url`, and result directory.

### Python memory writes

The default is overwrite only. Omit `--python-edit-mode` to follow the server configuration,
or explicitly select `overwrite`, `sed`, or `edit`. Existing explicit overrides remain supported.
The override follows Session `memory_policy.python_edit_mode` and the Experience learning
request's `python_edit_mode`; it controls source extraction and dedicated Experience learning
without rewriting configuration. Ordinary-memory streaming merge (including Case merge) uses
the server's `memory.python_edit_mode` and does not split groups by source editor overrides.
The override does not change thinking or the JSON protocol.

```bash
bash benchmark/tau2/train/restart_vikingbot_train_eval.sh \
  --enable-agent-evolution --python-edit-mode overwrite \
  --epochs 6 --trials 8 --train-trials 8 --skip-final-eval
```

`field.overwrite(...)` takes the complete new string. Counters and other fields retain their
existing update operations. The default change does not add any launcher validation or restart step.

### Per-run Trajectory / Experience thinking

Pass `--trajectory-experience-thinking` to enable thinking for Trajectory extraction and
Experience learning, or `--no-trajectory-experience-thinking` to disable it. Omit both to
use `memory.trajectory_experience_thinking` from the server's `ov.conf`.

```bash
bash benchmark/tau2/train/restart_vikingbot_train_eval.sh \
  --enable-agent-evolution --trajectory-experience-thinking \
  --epochs 6 --trials 8 --train-trials 8 --skip-final-eval
```

The override travels with each Session's `memory_policy.trajectory_experience_thinking`
and the Experience learning request's `thinking` field; it does not rewrite configuration.
Case/ordinary-memory extraction, rollout Agent/User, DAG evaluation, and Edit repair keep
their existing settings. Completed commits return canonical `case_names`; the learner sends
those names and consumes their inboxes, including older eligible work. Trajectory URIs remain
output artifacts, not a learning-request selector. No Case notifications means no learning request.

### Optional code checkpoint and run metadata

Pass `--auto-commit` to checkpoint the checkout before either service is restarted:

```bash
bash benchmark/tau2/train/restart_vikingbot_train_eval.sh --auto-commit
```

The flag is **off by default**. When enabled, the launcher runs `git add -A` and commits
pending changes; a clean checkout does not get an empty commit. This includes all staged,
unstaged, untracked and deleted files visible to Git, not only training code. Git ignore rules
still apply, so review unrelated changes and ensure private configuration/generated output
are ignored before enabling it. Git hooks run normally. A Git or commit-hook failure aborts
before services start; staged changes may remain after a failed commit. The launcher never
pushes and does not forward this launcher-only flag to the batch CLI. It exports the checkpoint
commit and a credential-redacted launch command so the batch runner can append local Git notes.

Every batch run records `run_metadata.json` in its run directory, whether or not automatic
commit is enabled. `report.json` and the `run_start` / `run_result` events include the same
`git` metadata and the metadata-file path. The record contains a safe allowlist of training
parameters plus commit, branch, dirty status, changed paths and a working-tree fingerprint.
Credentials, server URLs and configuration-file contents are not included.

The fingerprint combines HEAD, the tracked working diff and Git-visible untracked file
contents; ignored files are excluded and symlinks are hashed without following their targets.
It identifies the **launcher checkout at capture time**, not a restorable or atomic code
snapshot, loaded remote-service code, external dependencies, model configuration or Experience
data. It does not identify the code that originally produced reused rollout caches or change
cache keys. When Git/files cannot be inspected, the record reports an error with unknown fields
rather than pretending the checkout is clean.

### Local Git notes for automatic checkpoints

With `--auto-commit`, the batch runner appends run-start, baseline/train/evaluation, final-summary
and failure records to the checkpoint commit's **local** Git note. Entries include run identity,
accuracy/pass counts, duration, error counts and result/event paths. Cached baseline entries are
marked as cache hits and do not reuse the original evaluation duration. A later HEAD change does
not move the note target. Clean checkouts also get notes on their existing commit.

```bash
git notes show HEAD
# If HEAD has moved, replace HEAD with the checkpoint SHA printed by the launcher.
```

Neither code branches nor notes are pushed. Concurrent note writers share a lock in Git's common
directory, including across worktrees. A note-write failure emits a warning without failing the
training run. Exception messages are not copied into failure notes; only their exception type is
recorded. Credential-bearing options and service URL values are redacted from the launch command.

Without `--auto-commit`, the launcher clears inherited `OPENVIKING_TRAIN_GIT_NOTES_COMMIT` and
`OPENVIKING_TRAIN_LAUNCH_COMMAND` values, so ordinary launcher runs do not write notes. The generic
batch CLI consumes these environment variables; it never makes the code commit itself.

### Per-rollout service logs

The Tau2 service writes a separate log for each hosted rollout (both `vikingbot`
and `native`). `--rollout-log-dir` or `TAU2_ROLLOUT_LOG_DIR` can override its staging
directory; by default logs live in its temporary, per-process rollout spool.
The batch runner downloads each closed log into
`run_<domain>_<timestamp>/logs/rollouts/` (or beside the custom `--output` report),
then acknowledges deletion of the server copy. This works across hosts and does
not let a client select a server filesystem path. Service-wide logs and pid files
remain in `service_logs/`; the restart launcher no longer stages rollout logs there.

Filenames contain sanitized stage/epoch/case labels and a server-generated execution
ID. Successful rollout metadata, `status.json` and `rollouts_index.json` refer to
the collected **client-side** path. Failed executions and timeouts also attempt to
collect a closed log and include `archived_rollout_log_path` in the error. If a
cancelled worker has not stopped within the bounded collection wait, or downloading
fails, its server copy is left intact and a warning is emitted; diagnostic collection
never changes the rollout outcome. The server's temporary spool is removed on normal
process exit, not guaranteed after SIGKILL or a machine crash.

Deleting/pruning a run now also deletes its collected logs. Cached outcomes do not
own execution logs: cache writes/reads omit `rollout_log_path`, and cache hits do not
create logs or retain paths into older runs. Legacy flat `service_logs/rollouts`
files are not migrated or deleted automatically. External clients not configured
with a local `RemoteRolloutExecutor.rollout_log_dir` see only the server staging path.

Routing copies emitted Python logs (including configured non-propagating loggers)
and Loguru DEBUG-and-above messages. Existing Python logger levels, aggregate
outputs, traces, and structured artifacts are preserved. Context follows async tasks,
the hosted worker pool, and `asyncio.to_thread`; unrelated processes and SDK-owned
threads that do not propagate context are not captured. Files close on completion,
failure, timeout, or cancellation; late logs from cancelled synchronous work are
dropped rather than assigned to the next rollout.

Per-rollout copies redact known credential patterns and disable Loguru variable dumps;
this is **not** general PII anonymization, and aggregate outputs keep their existing
redaction behavior. New files are owner-only (`0600`). Logging is best-effort: I/O
errors do not fail a rollout, so a reported destination may be missing or incomplete.
These logs persist with the slot's service logs; no automatic retention, rotation,
download API, or remote-log copying is added. Archive/remove them with the slot's
other service logs when no longer needed.

### Evaluation task selection

An explicit `--eval-index` always takes precedence. With `--eval-split train`, omitting
`--eval-index` reuses `--train-index`: for example, `--train-index 5,6 --eval-split train`
trains and evaluates only train tasks 5 and 6. This applies to baseline, per-epoch and final
evaluation. Omitting both index options still evaluates the whole selected split.
`--eval-split test` never inherits train indices; without `--eval-index`, it evaluates the
whole test split.

The baseline cache key/payload and `report.json` use the effective evaluation indices.
`run_start` retains the requested `eval_index` and also records `effective_eval_index`;
`run_metadata.json` likewise keeps the original parameters and a separate effective selection.
Existing all-train caches are not reused for an inherited subset and are not deleted.
No random-seed, first-user-message cache or train-rollout-cache behavior changes are involved.

Fresh Tau2 rollouts enable thinking for both the rollout agent and the user simulator.
The VikingBot executor and standalone runner set `bot.agents.thinking=True` in memory only;
other Bot uses, memory learning and `ov.conf` are unchanged. Native agent/user calls and the
Gym user simulator send `extra_body.thinking.type=enabled` through Tau2's OpenAI-compatible Doubao route,
preserving unrelated LLM arguments. Restart the Tau2 rollout service to load this change.
Use `--no-reuse-train-rollout-cache --force-baseline-recompute` when comparing against older
runs: existing cached rollouts and scores are not regenerated or deleted automatically.

The VikingBot Gym adapter requires the compatible deferred-STOP Tau checkout documented in
[`../vikingbot/README.md`](../vikingbot/README.md#install--config). It enables
`defer_user_stop=True`: user `###STOP###`, including one attached to a confirmation,
closes customer dialogue without terminating the task. Further communication is rejected
as an environment notice, not a new customer reply. The agent may complete only actions
already authorized under the policy, then call `done`. The existing premature-`done` guard
now checks Tau's `user_dialogue_closed` state rather than waiting for task termination.
`###TRANSFER###` and `###OUT-OF-SCOPE###` still terminate immediately under Tau's user protocol.

OpenViking no longer overrides `UserSimulator.is_stop`. It retains exact control-marker
matching for assistant-side `GymAgent` messages so merely quoting STOP does not terminate
the agent. Ordinary native `LLMAgent` behavior is unchanged. Control-only opening replies
still retry once; reasoning-only, rate-limit and simulator execution-error handling remain.
`TAU2_USER_LLM_ARGS` may supply a JSON object to override the simulator arguments explicitly;
when absent, the local thinking-enabled defaults remain in effect.

Both VikingBot entrypoints close the provider before evaluation, including reset/setup
failure, model error, cancellation and iteration exhaustion. Closing may still wait for an
in-flight Gym step to release its lock; this is not a hard cancellation of a blocked network call.
Agent tool records are exported
as `role=assistant`; rejected communication remains a structured tool record, not fabricated
customer dialogue. Outcome evaluation stays outside the business conversation.

This changes the evaluation protocol. Record Tau's commit with the experiment and use
`--no-reuse-train-rollout-cache --force-baseline-recompute` for a fresh comparison.
No existing cached rollout, score or configuration is rewritten automatically; restart the
rollout service when deliberately activating the new implementation.

Every fresh VikingBot rollout (baseline, train, per-epoch evaluation, and final evaluation)
uses exactly the tools from `Tau2BenchToolProvider.list_openai_tools()`. The setup removes
all inherited VikingBot tools before registering that allowlist, so removed tools are neither
shown to the model nor executable through its registry. Tau2 business tools, `calculate`,
`communicate_with_user`, and `done` remain available when supplied by the environment; generic
web/file/shell/messaging/subagent/image tools do not. Other VikingBot uses are unchanged.
The existing `keep_default_tools` option controls automatic advice in this executor, not whether
to retain generic tools. Both values use the same Tau2-only tool boundary.

When comparing this boundary with older runs, start a fresh Tau2 rollout service and use
`--no-reuse-train-rollout-cache --force-baseline-recompute`. Existing cached rollouts and baseline
scores do not retroactively adopt the new tool list. No cache is deleted by this change.

With advice enabled (`keep_default_tools=true`), train and test automatically recall advice
once for the initial user request and each subsequent real user reply, before the next model
decision. No Skills are loaded and no `ask_for_advice` tool is exposed to the agent. Internal
clock/reflection prompts, other tool results, injected advice, and simulator termination/error
markers do not trigger recall. Before a proposed tool batch containing a write operation,
`transfer_to_human_agents`, or `done`, it checks advice again using the latest state and proposed
calls. If new advice is inserted, the entire batch is left unexecuted and the model replans.
Without new advice, execution proceeds normally. Read-only batches do not make this extra request.

The runtime uses the latest user message, preceding customer-facing assistant message, and
original request as query context (bounded to 16,384 characters); it makes no query-rewriting
LLM call. Both splits use semantic lookup, not fixed Case-name targeting. The real conversation
and tool messages are sent as one `state` list for DAG decisions, without a duplicate
`context`/`evidence` pair. Message roles, order, tool names, arguments and results are retained;
policy and historical advice are retained; internal reflection prompts and private reasoning are excluded.
Historical advice is not authoritative policy or evidence that a condition/action has completed.
The state has a serialized-character budget rather than a 256-evidence-record cap. Only nonempty advice is injected;
empty results or unavailable retrieval do not block the rollout. After actual insertion, the
client persists delivery facts in its existing SessionManager JSONL metadata before processing
the next queued user turn. There is no server delivery ACK or `delivery_id`.

The server reevaluates only the current request's retrieved templates. It neither stores nor
accepts advice-deduplication state, and it does not retain historical active candidates. Client
advice identity uses `(experience_uri, slot_name, instruction)` rather than a mutable numeric
node ID; reordering a DAG does not repeat advice, while changed advice remains eligible.
Each rollout uses an independent client conversation key, preventing delivery facts from one
experiment or trial from suppressing another. `dag_runtime.client_session_key` locates that
local session. Runtime events retain server condition evaluations separately from client
`delivered_advice` records. Inserting an Ask or Call suggestion never marks the underlying
information request or tool step as completed. These delivery facts and evaluated slots flow
through Trajectory metadata into Experience learning without a client-side shadow DAG state.


The former ACK endpoint is removed. Restart OpenViking and Tau2 together before new rollouts;
old server `.experience_instances` files are no longer read or written. Old server-side delivery
history is not migrated to client sessions.

Experience recall defaults to `score_threshold=0.15` and `limit=3`. This only relaxes candidate
retrieval: DAG applicability checks and delivered-advice deduplication still apply. Explicit
threshold overrides and other search interfaces are unchanged.
Context selection uses graded Score questions, normalized to [0, 1]. Its cutoff is
`agent_evolution.dag_decider.relevance_threshold` (default `0.7`), independent of both the vector
cutoff and DAG node truth thresholds. Fractional priorities are retained; true ties preserve
vector order. Changing the cutoff cannot rescue an Experience ranked below the final Top3.

`rollout.json` records each automatic attempt in `metadata.advice_recalls` (user-message index,
trigger (`user_message` or `before_action`), query, status, matched experiences, advice count,
and duration). Actual injected reminders are
preserved in the trajectory and `memory_context.md`. Reports count automatic recalls separately
from model tool calls. With advice disabled, neither automatic recall nor Skill loading runs.

Each executed Experience is pinned by `exp_oid`, an immutable OV snapshot **commit** OID
(not the account branch name or a blob OID). On first use, the runtime snapshots the file and
reads it back from that OID; follow-up advice requests pass `experience_oids` to reuse it.
`dag_runtime.events` and `dag_runtime.experience_oids` preserve these identities in VikingBot
rollouts, while native rollouts store them in `experience_execution`. Snapshot support and
permission to snapshot the selected Experience paths are required; snapshot failures do not
fall back to unversioned live content. A failed historical read is never treated as an empty baseline.

Session commit preserves the OID in each Trajectory's `experience_execution`. Before learning,
Trajectories are grouped by canonical Case and OID, then split by the existing batch-size limit;
historical success comparisons use that same OID. The extraction SDK reads the resolved
snapshot, not a moving current file. If a Trajectory has no recorded OID (absent, null, or empty),
learning captures the current Experience snapshot once per Case before grouping and splitting.
The inferred baseline is stored separately as `experience_baseline={exp_oid, source: current_fallback}`;
original `experience_execution` facts are not rewritten. Inbox claims persist this baseline so
retries keep the same version. If the current Experience does not exist, the resolved baseline
is explicitly empty, and later file creation does not change that batch's baseline.
A nonempty invalid OID or an unavailable explicitly recorded snapshot still fails instead of
silently switching versions. Old unversioned trajectories can therefore be learned from, but
the inferred baseline is not proof of which Experience their original rollout used.
If the live target has changed since execution, the existing patch merger reconciles the
historical proposal with the live target before the existing locked version/content checks.

Each newly executed VikingBot rollout records `initial_llm_request.json`: a credential-redacted
snapshot of the first `messages` and `tools` passed from the Agent to its model provider, after
context assembly and tool filtering. It includes any initial automatic advice and the visible tool descriptions;
it is not an HTTP request dump and contains no provider configuration or authentication headers.
Later model calls do not overwrite it. `prompt_for_llm.md` remains the analysis guide. Old cached
rollouts without a captured request do not get a reconstructed snapshot.

When comparing this automatic path with older runs, use `--no-reuse-train-rollout-cache` and
`--force-baseline-recompute` so rollouts from an older advice/Skill setup are not reused.

Default train/eval arguments, when no custom train/eval args are passed, are:

```bash
--commit-concurrency 200 --epochs 2 --trials 8 --train-trials 1 --skip-final-eval
```

If you pass any train/eval arguments to `restart_vikingbot_train_eval.sh`, that
custom argument list replaces the launcher's default list, so include the options
you still want, such as `--skip-final-eval`.

Example: train one task and evaluate the same train task for 8 trials after each
epoch, without pre-training baseline or extra final eval:

```bash
bash benchmark/tau2/train/restart_vikingbot_train_eval.sh \
  --epochs 2 \
  --train-index 14 \
  --eval-split train \
  --eval-index 14 \
  --trials 8 \
  --train-trials 1 \
  --skip-baseline-eval \
  --skip-final-eval
```

Example: reuse the cached epoch-0/no-memory train rollout if it already exists;
on cache miss, run the rollout normally and write the cache:

```bash
bash benchmark/tau2/train/restart_vikingbot_train_eval.sh \
  --epochs 3 \
  --train-index 5 \
  --eval-split train \
  --eval-index 5 \
  --trials 8 \
  --train-trials 4 \
  --skip-baseline-eval \
  --skip-final-eval \
  --reuse-train-rollout-cache
```

Train rollout cache reuse is enabled by default and only affects training
rollouts for epoch `0`, before memory training has changed the policy. Use
`--no-reuse-train-rollout-cache` to disable cache reads and writes and recompute
the epoch-0 train rollouts. The explicit `--reuse-train-rollout-cache` flag is
still supported. Later training epochs and eval rollouts are always executed normally.

## 2. Evaluation modes from the restart launcher

The restart launcher always runs the full VikingBot path. Evaluation behavior is
controlled by the train/eval args passed after any launcher-only options.

### Eval-only score

Use `--epochs 0` to restart services and run evaluation without training:

```bash
bash benchmark/tau2/train/restart_vikingbot_train_eval.sh \
  --epochs 0 \
  --eval-index 24 \
  --trials 8
```

By default, eval uses the `test` split. Use `--eval-split train` to evaluate on
train tasks, or `--eval-split none` to disable eval.

### Training with baseline and per-epoch eval

The Tau2 wrapper enables `--eval-each-epoch`, so a normal training run evaluates
after every epoch using `--eval-split` and `--eval-index`.

Before training, the runner also computes a baseline eval unless
`--skip-baseline-eval` is set. For the same dataset/domain, eval indices, trials,
and rollout options, the baseline is cached under
`result/tau2/<result-dir-name>/cache/baseline/` and reused by later runs. Use
`--force-baseline-recompute` only when you intentionally want to refresh it.

For quick train-split iteration, the common pattern is:

```bash
bash benchmark/tau2/train/restart_vikingbot_train_eval.sh \
  --epochs 3 \
  --train-index 5 \
  --eval-split train \
  --eval-index 5 \
  --trials 8 \
  --train-trials 4 \
  --skip-baseline-eval \
  --skip-final-eval \
  --reuse-train-rollout-cache
```

Use `--skip-final-eval` to avoid the extra final eval pass. This is common with
Tau2 because per-epoch eval is already enabled.

## 3. Multiple isolated slots

The restart launcher accepts a launcher-only `--slot N` before the normal
train/eval arguments. Slot `0` is the default legacy setup. Slot `N > 0` uses
independent ports, OpenViking config/data, logs, and result directory so multiple
experiments can run at the same time:

| Slot value | OpenViking port | VikingBot port | Tau2 service port | OpenViking root | Result directory |
|------------|-----------------|----------------|-------------------|-----------------|------------------|
| `0` | `1933` | `18790` | `1944` | `~/.openviking` | `result/tau2/train` |
| `1` | `1934` | `18791` | `1945` | `~/.openviking_1` | `result/tau2/train_1` |
| `N` | `1933 + N` | `18790 + N` | `1944 + N` | `~/.openviking_N` | `result/tau2/train_N` |

Example: run slot 1 without touching slot 0 services or data:

```bash
bash benchmark/tau2/train/restart_vikingbot_train_eval.sh \
  --slot 1 \
  --epochs 2 \
  --train-index 14 \
  --eval-split train \
  --eval-index 14 \
  --trials 8 \
  --train-trials 1 \
  --skip-baseline-eval \
  --skip-final-eval
```

Environment variables such as `OPENVIKING_PORT`, `OPENVIKING_BOT_PORT`,
`TAU2_SERVICE_PORT`, `OPENVIKING_CONFIG_FILE`, `OPENVIKING_DATA_DIR`,
`RESULT_DIR_NAME`, and `LOG_DIR` can still override the slot-derived defaults.
For non-zero slots, the launcher copies base `~/.openviking/*.conf*` config files
when needed and rewrites the slot config's `storage.workspace`, `server.port`,
`server.bot_api_url`, and `bot.ov_server.server_url`.

The launcher writes service logs and pid files under:

```text
result/tau2/<result-dir-name>/service_logs/
```

## 4. Options

### Launcher-only options

| Option | Default | Description |
|--------|---------|-------------|
| `--slot N` | `0` | Run an isolated experiment slot. Must appear before train/eval args. |
| `--enable-agent-evolution` | off | Enable Case, Trajectory, and Experience learning for the selected account. |

Tau2 does not add a forced response language; the task policy and conversation determine
how the agent communicates. OpenViking's `output_language_override` still controls memory
extraction output and does not impose Chinese on rollout replies.

### Common train/eval options

| Option | Default | Description |
|--------|---------|-------------|
| `--domain` | `airline` | Benchmark domain to run |
| `--epochs` | `1`; restart default `2` | Number of training epochs. Use `0` for eval-only. |
| `--batch-size` | whole split | Train/eval batch size (cases per batch) |
| `--concurrency` | `100` in Tau2 wrapper | Max concurrent rollout executions |
| `--commit-concurrency` | `200` in Tau2 wrapper | Max concurrent `session.commit` submissions during training |
| `--trials` | `8` | Run each eval case N times and aggregate scores |
| `--train-trials` | `1` | Run each train case N times per epoch |
| `--train-index` | all | Run train sample(s) at 0-based split index/indices, e.g. `7` or `1,5,6` |
| `--eval-split` | `test` | Split used for baseline/per-epoch/final eval: `test`, `train`, or `none` |
| `--eval-index` | all | Run eval sample(s) at 0-based split index/indices within `--eval-split`, e.g. `14` or `1,5,6` |
| `--max-iterations` | `30` | Max steps per rollout |
| `--force-baseline-recompute` | off | Recompute cached pre-training baseline instead of reusing it |
| `--skip-baseline-eval` | off | Skip pre-training baseline eval/cache entirely |
| `--eval-each-epoch` | on in Tau2 wrapper | Run eval after every training epoch using `--eval-split` |
| `--skip-final-eval` | off; restart default on | Skip the extra final eval pass |
| `--reuse-train-rollout-cache` / `--no-reuse-train-rollout-cache` | on | Reuse cached epoch-0/no-memory train rollouts when present; write cache on miss; disable to recompute |
| `--clean-result` / `--no-clean-result` | clean | Whether to prune previous result artifacts |
| `--keep-recent-results` | `5` | Number of recent default `run_` directories to keep when cleaning; cache and non-`run_` directories are preserved |
| `--output` | auto | JSON report output path |
| `--events-output` | auto | Streaming JSONL event output path |
| `--result-dir-name` | `train`; slots use `train_N` | Result subdirectory under `result/<dataset>/` |
| `--benchmark-service-url` | set by restart launcher | Benchmark runtime service URL |
| `--config` | set by restart launcher | ov.conf path |
| `--server-url` | set by restart launcher | OpenViking server URL |
| `--api-key` | from config | OpenViking API key |
| `--account-id` | `default` | OpenViking trusted account id |
| `--user-id` | `default` | OpenViking trusted user id |

## 5. Manual service mode

Use this only when you want to manage services yourself instead of using
`restart_vikingbot_train_eval.sh`.

Start the Tau2 service manually:

```bash
bash benchmark/tau2/train/run_service.sh --host 127.0.0.1 --port 1944
```

Service options:

| Option | Default | Description |
|--------|---------|-------------|
| `--host` | `127.0.0.1` | Service listen address |
| `--port` | `1944` | Service listen port |
| `--data-root` | auto-detect / `$TAU2_DATA_ROOT` | Path to `tau2-bench/data/tau2` |
| `--config` | `~/.openviking/ov.conf` | ov.conf for VikingBot / OpenViking access |
| `--rollout-backend` | `vikingbot` | Rollout implementation backend. `native` for fast Python executor, `vikingbot` for full VikingBot AgentLoop. |
| `--native-thread-workers` | `128` | Thread pool size for native rollout executor. |
| `--rollout-thread-workers` | `100` | Maximum workers in each of the separate outer and shared inner rollout pools. Use `0` to disable threaded hosting. |
| `--max-rollout-concurrency` | `100` | Maximum concurrent rollout executions accepted by the service. |

With threaded hosting enabled, each service owns two separate bounded executors: the outer
pool hosts rollout event loops, and one shared inner pool runs their `asyncio.to_thread()`
work (such as reset, synchronous tools and reward calculation). Each pool uses the configured
`--rollout-thread-workers` limit; this is not a limit on the process's total thread count.
The pools must remain separate so occupied outer workers can wait for inner jobs without
starving those jobs. Non-threaded hosting keeps the ASGI loop's existing default executor.

Existing execution deadlines and cancellation remain in effect. Service shutdown first
cancels active rollout coroutines and waits for their cleanup, then closes both pools and
cancels queued jobs. This does not forcibly stop synchronous I/O that is already running.
Cleanup queued behind running inner I/O must wait for that I/O to release a worker; the
execution is not reported terminal before its coroutine cleanup finishes.
Sharing the inner pool bounds resources but can introduce queueing; it is not a model-latency
or blocking-I/O timeout fix.
| `--no-kill-existing` | off | Don't kill existing process on the same port. |

Then run the lower-level Tau2 wrapper:

```bash
bash benchmark/tau2/train/run_batch_train_eval.sh \
  --epochs 4 \
  --trials 8
```

The wrapper expands to the generic runner with Tau2 defaults:

```bash
bash openviking/session/train/run_batch_train_eval.sh \
  --dataset tau2 \
  --domain airline \
  --eval-each-epoch \
  --concurrency 100 \
  --commit-concurrency 200 \
  --benchmark-service-url http://127.0.0.1:1944
```

The batch runner does **not** send a backend choice — it always uses whatever the
Tau2 service is configured with.

## 6. Result and rollout artifacts

By default each run writes artifacts under the repository-level result directory:

```text
result/tau2/<result-dir-name>/run_<domain>_<timestamp>/
  report.json
  rollouts_index.json
  rollouts/
```

`result/tau2/<result-dir-name>/latest_rollouts` points to the most recent
rollouts directory. Each rollout artifact group is one original task; each
rollout has its own subdirectory with `memory_context.md`, `messages.json`,
`tool_calls.json`, `evaluation.json`, and `commit_messages.json`. These files,
plus `rollouts_index.json`, are written as soon as each remote rollout finishes.
Train rollouts are enriched later with `commit_result.json` and
`memory_diff.json` as commit progress becomes available.

Communication-tool calls stay compact in exported dialogue: assistant text starts with
`[via communicate_with_user]`, followed by the original text and a separate user reply.
VikingBot's automatic plain-text forwarding uses `[auto-forwarded via communicate_with_user]`
instead; plain assistant replies are not labeled as tool calls. These code-derived markers
survive Session commits into trajectory extraction input without adding duplicate tool steps
or full argument/result JSON. They identify the call source, not success or advice usefulness.

Streaming JSONL events are written to
`result/tau2/<result-dir-name>/run_<domain>_<timestamp>/events.jsonl`; train
commit events include `trace_id` for live `tail -f` debugging. Use
`--events-output` to override the path.

### Resume an interrupted run

After each completed stage the runner writes a state-only checkpoint (no data is copied):

```text
run_<domain>_<timestamp>/checkpoints/<seq>_<epoch>_<stage>.json
  001_-1_baseline.json  002_0_train.json  003_0_eval.json  004_1_train.json ...
```

Stages are `baseline`, then per epoch `train` (rollouts + Session commits + Experience learning)
and `eval` (the `--eval-each-epoch` pass). The final eval is not checkpointed. Each checkpoint
holds the stage report, a `parent` link, a fingerprint of the live Experience content (files
under `memories/experiences`, hidden `.abstract`/`.overview` files and memory metadata
excluded), an Experience snapshot `experience_oid`, git commit/dirty/worktree fingerprint at
write time and the run-identity config (`train/eval index`, `eval_split`, `trials`,
`train_trials`, `max_iterations`, `eval_each_epoch`).

Resume in place, on the live OpenViking data:

```bash
# Services already running (data untouched):
bash benchmark/tau2/train/run_batch_train_eval.sh \
  --server-url http://127.0.0.1:1933 \
  --resume-from result/tau2/train/run_airline_<timestamp>

# Or restart services after code fixes; with --resume-from the data dir is kept, not wiped:
bash benchmark/tau2/train/restart_vikingbot_train_eval.sh \
  --resume-from result/tau2/train/run_airline_<timestamp>
```

The restart launcher has no separate keep-data flag: `--resume-from` alone makes it skip the
data-dir wipe (Step 0b of `bot/scripts/restart_openviking_server.sh`); every other launch still
wipes the data dir as before.

- The original `run_metadata.json` parameters are the defaults; explicit flags override them
  (note `run_batch_train_eval.sh` always passes `--concurrency 100 --commit-concurrency 200`;
  append e.g. `--commit-concurrency 20` to keep the original value).
- Completed stages are skipped; the interrupted stage reruns from its start. `events.jsonl` is
  appended with a `run_resume` event; `report.json` merges prior checkpoint reports with the new
  stages and records the resume under `resume`. `run_metadata.json` is kept.
- The runner refuses to start when the live Experience fingerprint or run identity differs from
  the checkpoint. `--force-resume` continues anyway.
- Runs started before checkpoints existed: with no `checkpoints/`, the completed stages are
  derived from `events.jsonl` (`baseline_cache_hit`/`baseline_*_rollout`, `train_result`,
  `epoch_*_rollout`). These carry no Experience fingerprint, so the live state is reported as
  unverified rather than checked; derived train reports have commit trace/task ids instead of
  `commit_results`.
- `--checkpoint <file>` resumes after an older checkpoint. Data is not rolled back: the run starts
  only if the live Experience content still matches that checkpoint (e.g. rerunning an epoch eval
  after a later failed stage). Restoring Experience content from the recorded `experience_oid`
  (snapshot restore of `memories/experiences`) is manual, and Trajectory inbox/archive, Cases and
  Sessions from later stages cannot be restored, so treat such a resume as a new experiment.
- An interrupted `train` stage reruns rollouts and Session commits. If it died after some commits,
  their Trajectories are already in the Case inbox and the rerun adds a second set. If it died
  inside Experience learning, the inbox may be partially consumed; the rerun's learn step
  processes what remains.

### Stateless advice search

Automatic advice uses `POST /api/v1/search/search` with `mode: "advice"`, `query`, and the native
conversation `state`. It does not create or load an OpenViking session. The client-local
`dag_runtime.runtime_id` is used only for rollout isolation/correlation; delivered-advice
deduplication remains in the local bot session. `tau2_train_*` commits for trajectory learning
are unaffected. Reload OpenViking and the Tau2 service together; old session-scoped advice
endpoints are removed. Previously cached rollouts and existing empty sessions are left intact.


## Native user simulation and rollout deadlines

The `vikingbot` rollout executor uses Tau2's native `UserSimulator` and its original
LiteLLM generation path for the user role. Only the customer-service agent uses
VikingBot. The experimental VikingBot-backed user provider and its 60/180-second
request/reply budgets have been removed; native user model selection and retry
behavior are restored.

The independent generic rollout deadline/cancellation changes remain:
`POST /v1/rollouts/execute` accepts `execution_timeout_seconds` (default 3600),
including queue time. Client timeout/cancellation also sends
`POST /v1/rollouts/executions/{execution_id}/cancel`. The service targets the actual
inline or worker event-loop coroutine, and records `failed` with `TimeoutError` or
`CancelledError` after coroutine cleanup. Cancelling terminal executions is idempotent.

Important: cancelling a coroutine cannot forcibly stop a synchronous native-user
SDK call already running in another thread. Restoring the native simulator also
restores that limitation and its original request timeout/retry behavior; do not
interpret a failed execution record as proof that native model I/O was interrupted.

Reload the Tau2 rollout service for the rollback to take effect. Existing running
processes and cached rollouts are not modified. For a comparison run, pass
`--no-reuse-train-rollout-cache --force-baseline-recompute` to avoid reusing results
produced by the experimental user provider.


### Agent token usage

The rollout service returns per-attempt Agent model usage in
`rollout.metadata.token_usage` (`prompt_tokens`, `completion_tokens`, `total_tokens`).
VikingBot already collects this in its agent loop; the native backend sums only assistant
message usage. User-simulator usage is excluded. External advice/DAG judge, grading, and
training/extraction model calls are not included in this Agent-loop metric.

The train pipeline aggregates this field in `report.token_usage` and displays
`avg_tokens` alongside rollout accuracy, including epoch summaries. The same reports
are written to `events.jsonl` and the final report JSON. `average_tokens_per_rollout` means
one problem's complete attempt (all Agent model turns), averaged across attempts; it is not
an average per conversation turn or a sum over all problems sharing a trial index. Each
`trials[]` report also contains its own usage summary.

`reported_rollout_count / rollout_count` records usage coverage. Missing or invalid totals
are excluded from the mean and shown as `n/a` when none are available, not filled with zero;
an explicitly reported zero is valid. Cached rollouts retain the original attempt's usage,
so these are comparable rollout-cost metrics, **not newly billed tokens for this run**.
Old cache records without usage remain unknown; no history is rewritten or recomputed.
