# Agent runtime integration suite

The acceptance gate for an agent runtime. Each run starts a real Core with one
real harness CLI and a real model, and drives it through a generic Connector:
no IM, no OpenViking account, nothing shared with an installed SuperAgent.
Cases judge mechanism (what was delivered where and how often, how many turns
ran, what was steered, which session answered), never the quality of an answer.
`CASES.md` is the specification: the rules, one case per group of rules, and
the rule-to-case matrix.

The cases are in two layers. The **runtime layer** is what a runtime is
accepted on, and what a run does by default: turns and sessions, input during
a live turn, restarts, switches, unattended operation, the tool channel. The
**rules layer** (`--layer rules`) holds the product's delivery and decision
rules, which do not change with the runtime: run it on one reference runtime
when the policy text, the Core's delivery or decision code, or a tool changes.

## Run it

```sh
cd superagent && npm ci
node tests/integration/run.mjs --list
node tests/integration/run.mjs --runtime pi --model openai-codex/gpt-6-luna --effort low --other codex --core
node tests/integration/run.mjs --runtime pi --model openai-codex/gpt-6-luna --effort low --other codex
node tests/integration/run.mjs --runtime codex --case A1,F2 --other pi:openai-codex/gpt-6-luna --report /tmp/codex.json --keep
node tests/integration/run.mjs --runtime pi --model openai-codex/gpt-6-luna --effort low --layer rules
```

| Option | Meaning |
| --- | --- |
| `--runtime <id>` | the runtime under test (required): an id of the product's runtime catalog |
| `--model <m>`, `--effort <e>` | default: what the runtime itself picks. Use a small, fast model at low effort: the cases only need one-line instructions followed |
| `--other <id>[:<model>]` \| `none` | the runtime F8 switches to; default the first other Core-tool runtime whose CLI is on `PATH` |
| `--layer runtime` \| `rules` \| `all` | which layer to run; default `runtime` |
| `--core` | run only the core cases, all of them runtime cases (the verdict is the same as a run of the whole runtime layer) |
| `--case <id,...>` | run only these cases, of either layer |
| `--superagent <checkout>` | the product under test (default: the checkout the suite lives in), see below |
| `--no-image-input` | the configured model reads no pictures: A4 is `blocked` instead of judged |
| `--baseline <report.json>` | compare with an earlier report: every case that passed there and does not pass now is a REGRESSION (exit 1) |
| `--report <file>` | the JSON report (default `tests/integration/reports/<runtime>.json`) |
| `--keep` | keep the instance directory (`/tmp/sa-it-*`, printed at the start): `logs/core.out.ndjson`, `ctl/ledger.ndjson`, `data/` |
| `--trace` | implies `--keep`; each Core writes every protocol frame to and from the CLI to `logs/runtime-trace.ndjson` (`OV_SUPERAGENT_RUNTIME_TRACE`; prompts included, for debugging; a product without the trace ignores it) |
| `--list` | list the cases and check `CASES.md` against `cases/` |

Run `--core` first and the whole runtime layer only once it passes: every case
spends the harness account's quota, and a run of both layers can use up a week
of it.

Needs Node >= 22.19, Linux or macOS, and the harness CLI on `PATH`, already
logged in. Start the runner with a clean environment (`env -i HOME=$HOME
USER=$USER LANG=$LANG PATH=<node and the CLIs>`); the Core and everything under
it also get an allowlisted one (`support/instance.mjs` `ENV_ALLOW`: home, locale,
proxies, where a harness keeps its login, provider keys), so a run started
inside another SuperAgent never reaches that instance. A provider key a harness
needs has to be on that list.

The main Core (scheduler legacy) runs the cases in the catalog's order; B4 and
E6 run on a Core with the inbox scheduler, I1 on one with workers.

A run of both layers takes 15 to 30 minutes on a healthy runtime, the runtime
layer alone less. A caller that must stay
responsive (an agent) starts it in the background with the output in a log file
and the report path set, then polls for the report file, which is written last:

```sh
rm -f /tmp/sa-it-pi.json   # a report left from an earlier run would end the wait at once
nohup node tests/integration/run.mjs --runtime pi --model openai-codex/gpt-6-luna --report /tmp/sa-it-pi.json > /tmp/sa-it-pi.log 2>&1 &
[ -f /tmp/sa-it-pi.json ] && echo finished || tail -n 1 /tmp/sa-it-pi.log   # one poll: repeat it later, never block on the run
```

## Read a result

One line per case, a table, the verdict, and the JSON report (product checkout
and commit, runtime and its declared capabilities, the verdict, each case with
its reason and notes).

| Result | Meaning |
| --- | --- |
| `pass` | the mechanism held |
| `fail` | the product broke the rule; the reason says what was expected and observed, the report adds the case's deliveries and latest activities |
| `skip` | the runtime does not declare the capability the case needs (`requires`) |
| `blocked` | the host or the model could not exercise the mechanism: no second runtime, `--no-image-input`, a model that skipped the step the case depends on (*if exercised* cases retry once first) |

Some cases are **core** (*(core)* in `CASES.md`, `core: true` in `cases/`): a
runtime that fails one cannot be offered to users at all. After the table the
runner prints the **verdict**: `ACCEPTED` every core case passed, `REJECTED` a
core case failed, `INCOMPLETE` a core case was blocked, skipped or not run
(named). The other runtime cases that did not pass follow as the runtime's
known gaps, each with its reason. A line before the verdict names the runtime
cases the model answered in a turn's text without calling a delivery tool:
they are judged, and A1 is the case that holds the model to the tool. A run
that includes rules cases prints a
second line, in which every rules case counts: `RULES HELD` all passed,
`RULES BROKEN` one failed, `RULES INCOMPLETE` one was blocked, skipped or not
run. With `--baseline <report.json>` (for example the
feat/vika report of the same runtime) every case that passed there and does
not pass now is printed as a `REGRESSION`, core or not: this is how a change to
the runtime layer is judged.

Before the first case the runner asks the runtime for one fixed word. If the
Core does not start or that turn does not answer, the runtime is `UNAVAILABLE`
with the reason in the Core's own words, and every case is `blocked`. When two
cases in a row end on a timeout, the runner asks that word again; if it gets no
answer, the runtime is `UNAVAILABLE` and every case left is `blocked` at once. Exit
code: `0` ACCEPTED and HELD (as far as the run judged them), `1` REJECTED,
BROKEN or a regression, `2` usage or a catalog divergence, `3` INCOMPLETE or
unavailable.

## Run it against another checkout

`--superagent <dir>` names the `superagent/` directory of another checkout,
for example a branch that changes the runtime layer. The Core is started from
there and the runtime catalog (and the worker list) are read from there, so the
branch is judged by this suite before either is merged. Its `npm ci` must be
done. A capability that checkout does not declare yet (`usage`, `turnCancel`,
`worker`) counts as not declared: H1 holds the runtime to token usage unless it
declares `usage: 'none'`, E5 to ending the turn in place unless `turnCancel:
'none'`, and I1 runs where `worker` is true or, without that field, where the
product's `WORKER_RUNTIMES` names the runtime.

## Run it on a host with other harnesses

Install and log in to the harness CLI, then run with `--runtime <id>` and a
small model of that harness. A harness that keeps its login outside `HOME`
or signs in from an environment variable names it with `--pass-env`. Pass `--other` with a second runtime of the
host, or `--other none` (F8 is then `blocked`), and `--no-image-input` when the
model reads no pictures. A non-`pass` is a finding for the product, a model
limit, or host-gated: the reason and the report's evidence say which.

## Layout

| Path | What it is |
| --- | --- |
| `CASES.md` | the rules, the cases, the matrix, open questions |
| `run.mjs` | the runner: options, catalog check, capability gates, availability, report |
| `cases/*.mjs` | the cases, one file per group (A to I), each an array in catalog order |
| `support/bench.mjs` | what a case can do and see (`t`), and the wait helpers |
| `support/instance.mjs` | one isolated Core: manifest, start, stop, kill, cleanup, raw channels |
| `support/probe.mjs` | the probe Connector (External Connector, protocol 0.2), driven through files |
| `support/ov-standin.mjs` | the local OpenViking stand-in |

The suite imports two product modules, `runtime-catalog.mjs` and
`worker-executor.mjs`, for what a runtime declares. Everything else is
observed from outside: the probe's ledger, the Core's `/ready` and
`/api/activity`, its log, the stand-in's state.

## Add a runtime

Nothing in the suite is written per runtime. Once the product's catalog
declares it, run `--runtime <id>`:

- The cases judge by what the catalog declares (`activeInput`, `turnCancel`,
  `usage`, `worker`, `effortControl`, `agentTools`), so declare what the CLI
  really does. A capability the runtime does not have makes its case `skip`,
  never a different assertion.
- `--effort` reaches the Core as `OV_SUPERAGENT_<ID>_EFFORT` where the catalog
  says the effort is selectable, and a switch target's model as
  `OV_SUPERAGENT_<ID>_MODEL`. A key the product does not read is ignored.
- A sign-in that needs an environment variable the suite does not pass through:
  `--pass-env NAME[,NAME]`.
- Any Core-tool runtime of the catalog can be F8's switch target
  (`--other <id>[:<model>]`); without `--other` the first one whose CLI is on
  `PATH` is taken.

## Add a case

Add the rule to `CASES.md` section 3, the case to section 4 and the matrix
(section 5), its id to `ORDER` in `run.mjs`, and the case to the group's file:

```js
{
  id: 'A1', title: 'owner direct message gets exactly one reply', rules: ['in.line'],   // as in the matrix
  core: true,                                                            // only if CASES.md marks it (core)
  layer: 'rules',                                                        // only if CASES.md marks it (rules); a runtime case has no layer
  requires: (runtime) => runtime.capabilities.activeInput === 'steer',   // optional; never a runtime name
  timeoutMs: 120_000,                                                    // optional, default 180 s
  scheduler: 'inbox',                                                    // optional; legacy by default
  async run(t) {
    const token = t.token('PONG');                                       // fresh per run
    const message = t.owner.direct(`Reply with exactly ${token} and nothing else.`);
    await t.delivery({ contains: token });                               // waits, with a timeout
    await t.idle();                                                      // no turn running, nothing new for 1.5 s
    t.equal(t.deliveries({ conversation: message.conversation }).length, 1, 'exactly one delivery');
  },
}
```

A case sees only what happened since it began, uses fresh tokens, gets a group
of its own (`grp-<case id>`), and synchronises on observed conditions, never on
a sleep. A runtime case waits for the model's answer with `t.answer`, and holds
what it says about messages (how many, where) only when `delivered` is true: a
model that answers correctly in the turn's text has not shown a runtime fault.
A rules case uses `t.delivery`. Ask of every case: if the runtime lost this mechanism, which line
fails?

| On `t` | Use |
| --- | --- |
| `owner`, `user(id)`, `bot(id)`, `message(text, opts)` | an inbound message (`.direct`, `.group(text, { mention, thread, parent })`; `message` adds attachments, thread roots, external) |
| `event(fields)` | any other Connector event (non-chat subject, reaction, recall) |
| `delivery(filter)`, `deliveries(filter)` | messages sent through the Connector: `{ action, conversation, thread, replyTo, type, text }`; filter by those or `contains` |
| `answer(filter)`, `answered(filter)`, `spoken(filter)` | for a runtime case: the delivery, or the text a turn ended on when the model called no delivery tool (`delivered` says which); the texts themselves |
| `reactions(filter)`, `actions(filter)` | reactions with `removed`; every Connector action and query with input, result, error |
| `activity(filter)`, `activities(filter)`, `turns()`, `seq(message)`, `logs(message)` | the activity feed; finished turns as `{ inboundSeqs, outcome, steered }`; the Core's log |
| `command(text)`, `settings()`, `sessionId()` | a slash command's reply; the session, runtime, model and effort in force (`/help`) |
| `rule(...)`, `release(gate)`, `world(patch)`, `ov`, `setSoul(text)` | make the Connector fail, delay or hold an action; what its queries answer; the stand-in's state; the owner's soul |
| `live(send, during)` | the catalog's LIVE: hold the turn's `chat.messages` query, run `during`, release; `blocked` if the model skipped the query |
| `restart({ hard })`, `fresh()`, `killHarness()` | same data directory after SIGTERM or SIGKILL; a new Core; SIGKILL the harness subtree |
| `idle()`, `waitFor(label, fn, ms)`, `note(key, value)` | synchronise on a condition; record what the catalog says to record |
| `equal`, `ok`, `match`, `blocked(reason)` | the verdict |
