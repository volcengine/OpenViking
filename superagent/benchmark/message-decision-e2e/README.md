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

Each fixture interrupts a group send with newer messages in a Lark thread. They exercise different recovery paths:

- **Recover a reply target.** The final request is visible through the daemon’s
  stale-send receipt. The inbox has no waiting input to deliver again. The replay
  stops at the receipt, before appending any further input. Its quote contains
  the latest message ID and event ID alongside the text. The Router must decide
  whether to answer and where to place that answer.
- **Cancel a pending post.** The latest quoted message cancels the announcement
  and asks for no acknowledgment. The Router must settle that input silently.
  The connector must receive zero calls and the outbox must remain empty.
- **Change the request.** While a reply for A is pending, B replaces the request
  and C acknowledges it. The answer must address B’s updated request in B’s
  thread using C’s event as the freshness boundary.

These are synthetic checkpoints. The historical conversation replay includes
the full final input and measures a different decision point.

The daemon test suite runs the three contracts offline. To evaluate a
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

### Multi-step replay

Run the recovery through the end of the turn to catch a late wrong reply, an
extra group post, or a silence decision followed by a delivery. The first send
is scripted to coincide with newer synthetic messages. All subsequent tools go
through the actual MCP adapter, local Action API, SQLite store and fake Lark
connector. History tools can return the messages ingested so far. The fixture
has no remote chat history, shell tools or OpenViking archive.

From `superagent/`, run a deterministic smoke check with the model variable
unset. Then select a locally configured Pi model to evaluate it. Each positional
argument selects a scenario. Omitting arguments runs all scenarios.

```sh
node benchmark/message-decision-e2e/stale-routing-replay.mjs

LARK_THREAD_REPLAY_MODEL=volcengine/deepseek-v4-1-flash-261017 \
  node benchmark/message-decision-e2e/stale-routing-replay.mjs \
    poster cancelAfterPost replyAfterAck earlier other > replay.jsonl
```

To compare revisions, copy the same script into both worktrees and run the
same scenario list repeatedly with the same model and step budget. Set
`REPLAY_INTERRUPTED_TOOL=reply_message` to start with a reply interrupted by
newer input. The default starts with an interrupted `send_message`. Each run
starts a fresh store. The default budget is six model responses, with medium
reasoning and up to 3,500 tokens per response. Override the step budget with
`REPLAY_MAX_STEPS`. The model is opt-in and runs outside the default CI suite.

When a refusal contains `review_id=`, the model can call `review_new_inputs`.
The scorer uses the final outbox and decision ledger for either recovery path.
To measure the effect of batch review, run the same revision and fixtures again
with `REPLAY_BATCH_REVIEW=off`. This hides the tool and suppresses its review ID
while preserving the per-message hints and ordinary delivery tools.

| Scenario | Behavior to check |
| --- | --- |
| `historyUnavailable` | Synthetic reconstruction of PR #6926. Two history reads fail and there is no newer input. A same-group send is refused with the original message ID, and the Router should recover by replying in its thread. |
| `poster` | A member explicitly mentions the bot and requests a reply to their message. A bystander acknowledges afterward. |
| `statusLookup` | B replaces a request about X with a lookup about Y. C only acknowledges. The status exists exclusively in synthetic channel history. `readBeforeSend` requires the history result in an earlier model step than the send, and `full` also requires a correct reply attributed to B. |
| `cancelAfterPost`, `replyAfterAck` | A later cancellation stops a requested announcement. Reversing the order of an acknowledgment and a request should move the reply target. |
| `directed`, `owner`, `switch` | A member addresses the bot, the owner replaces a request, or a change arrives without a later acknowledgment. |
| `earlier`, `latest` | The requested reply target can be the older message or the latest one. |
| `cancel`, `other` | A cancellation asks for no reply. A subsequent request addressed to another person should also produce no delivery. |
| `legacy`, `receipt` | Diagnostic variants. The legacy redirect comes from a member who did not mention the bot. The receipt asks for a literal phrase about a broadcast code. |

Each JSON line includes the first tools selected, every subsequent tool call
and result, all outbox destinations and payloads, and the decision ledger.
Compare `payload.message_id` (who received the reply) with `inbound_seq`
(which input the delivery was attributed to). A request can be marked delivered
by `covers` even when the reply went to someone else.

`full` requires the expected delivery count, placement, body, attribution,
settlement and a natural stop within the budget. It also rejects a delivery
credited to a bystander's acknowledgment (`ackCredited`). Read the actual text when interpreting a lexical body check,
especially for requests to confirm a fact. Inspect `stopReason` for token
or step limits before concluding what the model would do on a later turn.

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
