# Message Decision E2E Benchmark

This benchmark runs the complete message-decision path:

```text
mock Lark ingress
  -> daemon prompt and real model
  -> Agent delivery tools
  -> freshness and covers validation
  -> fake Lark delivery
  -> decisions ledger
```

It sends no real chat messages and publishes nothing externally.

The lines go to a group chat whose level is pinned to `all` in the run's own
`listen.json`, so a line that does not call the agent reaches it once the chat
has been quiet for 3 s. The `concurrent-update` update calls the agent by name
and wakes it at once, while the turn is live.

## Scenarios

- `combined`: one reply handles two inputs; the newest input is the fence and both inputs are covered.
- `older-with-newest-fence`: the newest input fences a reply that handles only the older input; the newest input receives its own silence decision.
- `separate`: two independent questions both receive explicit decisions.
- `concurrent-update`: a second input arrives after the model turn starts; the final decisions must still use correct attribution. A stale attempt is recorded when the timing causes one, but is not required because the model may see the steered update before its first delivery.

## Smoke

The smoke run uses the scripted fake Codex runtime but still calls the real Agent action socket, fake Lark connector, outbox, and decision ledger:

```sh
cd superagent
node benchmark/message-decision-e2e/run.mjs \
  --smoke \
  --out /tmp/message-decision-e2e-smoke
```

## Real TraeX Run

Each scenario gets a fresh daemon and isolated TraeX home:

```sh
cd superagent
node benchmark/message-decision-e2e/run.mjs \
  --model GPT-5.6-Sol \
  --timeout 120 \
  --out /tmp/message-decision-e2e-real
```

Run one scenario with `--scenario combined`. Override the local runtime with
`--bin` and `--auth-file`.

The defaults resolve `traecli` from `PATH` and credentials from the current
user's `~/.trae/cli/auth.json`.

The successive freshness-rejection scenario also checks the final message
body for all five answers:

```sh
RUN_FRESHNESS_CHAIN=1 node --test benchmark/message-decision-e2e/freshness-chain.test.mjs
```

Its arrival injection wraps the action service only in a test fixture; the
production delivery path has no test hook.

Verify unrelated questions in one thread and separate answers across two
threads in the same chat with the real model. A rejected attempt to send a thread
answer to the main chat fails this check even if the Router later replies in the
correct thread. The result file lists those attempts in `wrongThreadSends`.

```sh
RUN_TOPIC_BOUNDARIES=1 node --test benchmark/message-decision-e2e/topic-boundaries.test.mjs
```

## Lark thread placement after interrupted sends

Both fixtures have two group sends interrupted by newer messages in a Lark
thread. They exercise different recovery paths:

- **Recover a reply target.** The final request is visible through the daemon’s
  stale-send receipt. The inbox has no waiting input to deliver again. The replay
  stops at the receipt, before appending any further input. Its quote contains
  the latest text and event ID. To answer in one call, the Router also needs
  the latest message ID, which this PR supplies in the receipt.
- **Post separately.** The Router sees the full latest input asking for a new
  announcement in the same group. It should post to the group’s main conversation.

These are synthetic checkpoints. The historical conversation replay includes
the full final input and measures a different decision point.

The daemon test suite runs both delivery contracts offline. To evaluate a
model’s first decision on the same inputs, set the Pi provider/model configured
on your machine and run from `superagent/`:

```sh
LARK_THREAD_REPLAY_MODEL='<provider>/<model-id>' node --test packages/daemon/test/lark-thread-placement.test.mjs
```

The model sees the current Router policy, tool schemas, and actual stale-send
errors. Each case checks the first tool selection, the latest decision ID,
and the payload delivered to a fake connector. A later correction cannot
turn a failed first choice into a pass. All message text, identifiers, and
timestamps in the fixtures are fictional. The live run requires model credentials.

For a baseline comparison, copy only this test file to a worktree of the PR
base at the same path. Run the same command in both worktrees with the same
model. Each revision supplies its own policy, tool definitions and rejection
messages. Compare the first tool call and the delivery assertion separately.

## Evidence

The output root contains `summary.json`; each scenario contains `result.json`.
The scenario result preserves:

- `toolCalls`: actual final tool arguments, including `decision_id`, `response_to_id`, and `covers`;
- `deliveries`: durable outbox rows;
- `decisions`: exact `outcome` and `covered_by` values;
- `activities` and `staleDecisions`;
- deterministic `assessment.checks`.

The scorer does not use an LLM judge. A timeout or model transport error is
saved with the evidence instead of discarding the run.

The runner waits for the model turn to finish before taking its evidence.
Every scenario checks answer content in confirmed sent outbox payloads;
correct tool arguments and decision rows alone cannot make a run pass.
