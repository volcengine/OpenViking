# Agent runtime integration suite

This suite is the acceptance gate for an agent runtime. Run it when you add a
runtime, upgrade a harness CLI, or change the runtime layer. It is also where
you add a runtime or a case.

Each run starts a real Core (the SuperAgent main process, `packages/daemon`)
with one real harness CLI and a real model. A
generic Connector drives it: there is no IM, no OpenViking account, and nothing
is shared with an installed SuperAgent. Cases judge mechanism: what was
delivered where and how often, how many turns ran, what was steered, which
session answered. They never judge the quality of an answer. `CASES.md` is the
specification. It lists the rules, one case per group of rules, and the
rule-to-case matrix.

A case id says what the case is: a scenario letter, a number, and a trailing
`C` on a core case (`M1C`, `S6C`, `T2`).

| Letter | Scenario |
| --- | --- |
| M | messages and the tool channel |
| L | input during a live turn |
| U | unattended operation and isolation |
| O | retrieval the model starts itself |
| T | telemetry |
| S | session and settings |
| F | model failure |
| W | background workers |

The product's delivery and decision rules are not part of this gate. They do
not change with the runtime, so their cases are a suite of their own in
`rules/` (ids `P1` to `P20`, `rules/CASES.md`). Run it with `--layer rules` on
one reference runtime when the policy text, the Core's delivery or decision
code, or a tool changes.

## Run it

```sh
cd superagent && npm ci
node tests/integration/run.mjs --selftest
node tests/integration/run.mjs --list
node tests/integration/run.mjs --runtime pi --model openai-codex/gpt-6-luna --effort low --other codex --core
node tests/integration/run.mjs --runtime pi --model openai-codex/gpt-6-luna --effort low --other codex
node tests/integration/run.mjs --runtime codex --case M1C,S7C --other pi:openai-codex/gpt-6-luna --report /tmp/codex.json --keep
node tests/integration/run.mjs --runtime pi --model openai-codex/gpt-6-luna --effort low --layer rules
```

| Option | Meaning |
| --- | --- |
| `--runtime <id>` | the runtime under test (required): an id of the product's runtime catalog |
| `--model <m>`, `--effort <e>` | default: what the runtime itself picks. Use a small, fast model at low effort: the cases only need one-line instructions followed |
| `--other <id>[:<model>]` \| `none` | the runtime S11C switches to; default the first other Core-tool runtime whose CLI is on `PATH` |
| `--layer runtime` \| `rules` \| `all` | which suite to run: the runtime gate (default), the product rules in `rules/`, or both |
| `--core` | run only the core cases, the ones whose id ends in `C` (the verdict is the same as a run of the whole runtime suite) |
| `--case <id,...>` | run only these cases, of either suite |
| `--superagent <checkout>` | the product under test (default: the checkout the suite lives in), see below |
| `--no-image-input` | the configured model reads no pictures: M3 is `blocked` instead of judged |
| `--pass-env <NAME,...>` | environment variables a harness needs to sign in; they reach the Core on top of the allowlist |
| `--baseline <report.json>` | compare with an earlier report: every case that passed there and does not pass now is a REGRESSION (exit 1) |
| `--report <file>` | the JSON report (default `tests/integration/reports/<runtime>.json`) |
| `--keep` | keep the instance directory (`/tmp/sa-it-*`, printed at the start): `logs/core.out.ndjson`, `ctl/ledger.ndjson`, `data/` |
| `--trace` | implies `--keep`; each Core writes every protocol frame to and from the CLI to `logs/runtime-trace.ndjson` (`OV_SUPERAGENT_RUNTIME_TRACE`; prompts included, for debugging; a product without the trace ignores it) |
| `--list` | list the cases and check each catalogue against its cases |
| `--selftest` | check the suite's own machinery, and the catalogues: no CLI, no model, no Core (`support/selftest.mjs`) |

Run `--selftest` after any change to the suite, `--core` first of the real
runs, and the whole runtime suite only once the core cases pass.
Every case spends the harness account's quota, and a run of both suites can
use up a week of it.

The suite needs Node >= 22.19, Linux or macOS, and the harness CLI on `PATH`,
already logged in. Start the runner with a clean environment:
`env -i HOME=$HOME USER=$USER LANG=$LANG PATH=<node and the CLIs>`. The Core
and everything under it also get an allowlisted environment
(`support/instance.mjs` `ENV_ALLOW`: home, locale, proxies, where a harness
keeps its login, provider keys). This way a run started inside another
SuperAgent never reaches that instance. A provider key that a harness needs
has to be on that list.

The shared Core runs with the legacy scheduler and takes the cases in id
order. Then come the cases that need a Core of their own, each on one that
boots once: W1 with the workers scheduler, the rules cases P16 and P17 with
the inbox scheduler (P18 to P20 follow them on a legacy Core of their own), U4C on a Core whose harness reads a config home the case
planted, and F1C on one whose model endpoint is a gateway that fails.

On a healthy runtime the core cases take about 15 minutes (two of them boot
a Core of their own), the whole runtime suite 25 to 35, and the rules suite
about 10. A caller that must stay responsive, such as an agent,
starts the run in the background. It sends the output to a log file, sets the
report path, and then polls for the report file, which is written last:

```sh
rm -f /tmp/sa-it-pi.json   # a report left from an earlier run would end the wait at once
nohup node tests/integration/run.mjs --runtime pi --model openai-codex/gpt-6-luna --report /tmp/sa-it-pi.json > /tmp/sa-it-pi.log 2>&1 &
[ -f /tmp/sa-it-pi.json ] && echo finished || tail -n 1 /tmp/sa-it-pi.log   # one poll: repeat it later, never block on the run
```

## Read a result

The runner prints one line per case, then a table, then the verdict. It also
writes a JSON report. The report holds the product checkout and commit, the
runtime and its declared capabilities, the verdict, and each case with its
reason and notes.

| Result | Meaning |
| --- | --- |
| `pass` | the mechanism held |
| `fail` | the product broke the rule; the reason says what was expected and observed, the report adds the case's deliveries and latest activities |
| `skip` | the runtime does not declare the capability the case needs (`requires`) |
| `blocked:host` | a precondition is missing: no second runtime, no second model in the catalogue, `--no-image-input`, no way to inject the fault the case needs |
| `blocked:model` | the model did not take the step the case depends on (*if exercised* cases retry once first) |
| `blocked:capability` | the runtime does not provide the mechanism at all: it offers no effort levels, reports no token usage, loads no host plugin |

A blocked case is never a pass. The three reasons ask different things of the
reader: the first is the host's to fix, the second is worth one more run, the
third is a property of the runtime. The summary line counts them separately.

Some cases are **core**: their id ends in `C`. A runtime that fails a core
case cannot be offered to users at all. After the
table the runner prints the **verdict**:

- `ACCEPTED`: every core case passed.
- `REJECTED`: a core case failed.
- `INCOMPLETE`: a core case was blocked, skipped or not run. The runner names it.

The other runtime cases that did not pass follow as the runtime's known gaps,
each with its reason.

A line before the verdict names the runtime cases where the model answered in
a turn's text without calling a delivery tool. Those cases are still judged;
M1C is the case that holds the model to the delivery tool.

A run that includes rules cases prints a second line, in which every rules
case counts: `RULES HELD` when all passed, `RULES BROKEN` when one failed,
`RULES INCOMPLETE` when one was blocked, skipped or not run.

With `--baseline <report.json>`, for example the feat/vika report of the same
runtime, the runner prints every case that passed there and does not pass now
as a `REGRESSION`, core or not. This is how a change to the runtime layer is
judged.

Before the first case, the runner asks the runtime for one fixed word. If the
Core does not start, or that turn does not answer, the runtime is
`UNAVAILABLE`, the reason is given in the Core's own words, and every case is
`blocked`. When two cases in a row end on a timeout, the runner asks for that
word again. If it gets no answer, the runtime is `UNAVAILABLE` and every case
left is `blocked` at once.

Exit codes:

- `0`: ACCEPTED and HELD, as far as the run judged them.
- `1`: REJECTED, BROKEN or a regression.
- `2`: usage error, or a catalogue and its cases diverge.
- `3`: INCOMPLETE or unavailable.

## Run it against another checkout

`--superagent <dir>` names the `superagent/` directory of another checkout,
for example a branch that changes the runtime layer. The Core is started from
there, and the runtime catalog and the worker list are read from there too.
This way the suite judges the branch before either is merged. That checkout's
`npm ci` must be done.

A capability that checkout does not declare yet (`usage`, `turnCancel`,
`worker`) counts as not declared:

- T1 holds the runtime to token usage unless it declares `usage: 'none'`.
- L3 holds it to ending the turn in place unless it declares `turnCancel: 'none'`.
- W1 runs where `worker` is true. Without that field, it runs where the
  product's `WORKER_RUNTIMES` names the runtime.

## Run it on a host with other harnesses

Install the harness CLI and log in, then run with `--runtime <id>` and a small
model of that harness. If the harness keeps its login outside `HOME` or signs
in from an environment variable, name that variable with `--pass-env`. Pass
`--other` with a second runtime of the host, or `--other none`; S11C is then
`blocked`. Pass `--no-image-input` when the model reads no pictures.

A result other than `pass` is one of three things: a finding for the product,
a limit of the model, or a gap in the host. The reason and the report's
evidence say which.

## Layout

| Path | What it is |
| --- | --- |
| `CASES.md` | the runtime gate: its rules, cases and matrix, open questions |
| `run.mjs` | the runner: options, catalog check, capability gates, availability, report |
| `cases/*.mjs` | the runtime cases, one file per scenario |
| `rules/CASES.md`, `rules/cases/*.mjs` | the product rule suite: its rules, cases and matrix |
| `support/bench.mjs` | what a case can do and see (`t`), and the wait helpers |
| `support/instance.mjs` | one isolated Core: manifest, start, stop, kill, cleanup, raw channels |
| `support/probe.mjs` | the probe Connector (External Connector, protocol 0.2), driven through files |
| `support/ov-standin.mjs` | the local OpenViking stand-in |
| `support/judge-standin.mjs` | the local listen judge every instance names (P20): `notify` or `ignore` by words the case gives it |
| `support/host-ov.mjs`, `support/fake-mcp.mjs` | U4C: where each runtime reads an MCP server from, and the servers the case plants there |
| `support/fault.mjs` | F1C: the gateway that fails, and how to point each runtime's model requests at it |
| `support/selftest.mjs` | what `--selftest` checks of all of the above |

The suite imports two product modules, `runtime-catalog.mjs` and
`worker-executor.mjs`, to learn what a runtime declares. Everything else is
observed from outside: the probe's ledger, the Core's `/ready` and
`/api/activity`, its log, and the stand-in's state.

## Add a runtime

Nothing in the suite is written per runtime. Once the product's catalog
declares the runtime, run `--runtime <id>`:

- The cases judge by what the catalog declares: `turnCancel`, `usage`,
  `worker`, `effortControl`, `agentTools`. Input during a live turn is the
  exception: a runtime must steer it into the turn, and L1C fails one that
  queues it, whatever it declares. Declare what the CLI
  really does. When the runtime lacks a capability, its case is `skip`; the
  case never switches to a different assertion.
- `--effort` reaches the Core as `OV_SUPERAGENT_<ID>_EFFORT` where the catalog
  says the effort is selectable. A switch target's model reaches it as
  `OV_SUPERAGENT_<ID>_MODEL`. A key the product does not read is ignored.
- If the sign-in needs an environment variable the suite does not pass
  through, add it with `--pass-env NAME[,NAME]`.
- Any Core-tool runtime of the catalog can be the switch target of S11C and
  S13C, and the fallback of F1C (`--other <id>[:<model>]`). Without `--other`,
  the first one whose CLI is on `PATH` is taken.
- Two cases need to know something about the runtime that the catalog does not
  declare, and each has a table with one entry per runtime, kept in a file
  under `support/`: `HOST_OV_CONFIG` in `support/host-ov.mjs` for U4C and
  `MODEL_FAULT` in `support/fault.mjs` for F1C. They are the only place that
  says on which runtimes the two cases can run at all. A runtime without an
  entry is `blocked:host`, with that entry's reason, and the case is never a
  pass on a guess:
  - U4C plants an OpenViking MCP server in the configuration that runtime
    reads (`support/host-ov.mjs` `HOST_OV_CONFIG`): which file that is, and
    which environment variable names the directory it is in, so the suite can
    redirect it to a temporary copy and leave the operator's own alone. Say
    whether the sign-in lives in that same directory: it is symlinked in, and
    a runtime that keeps its login elsewhere needs nothing else.
  - F1C points only that runtime's model requests at a local gateway
    (`support/fault.mjs` `MODEL_FAULT`): an environment variable, or a
    configuration file the suite writes in a temporary config home. Name the
    runtimes the recipe disturbs as well (`breaks`), because one of them
    cannot be the fallback.
- U3 is `blocked:model` when no decline was recorded. If the harness, as the
  product launches it, gives the model no dialog to open at all, say so in
  `cases/unattended.mjs` `NO_DIALOG` with what was seen of the CLI: the case
  is then `blocked:capability`, which no second run changes.
- A case may ask for a Core built differently (`instance`), and for no
  availability turn on it (`preflight: false`). Such a case runs last, on a
  Core of its own, and what it set up is taken down with it.

## Add a case

Add the rule to `CASES.md` section 3, and the case to section 4 and to the
matrix in section 5. The case takes the next number of its scenario, and a
trailing `C` only when a runtime that fails it cannot be offered to users. Add
it to the scenario's file:

```js
{
  id: 'M6', title: 'what the case proves, in one clause', rules: ['x.rule'],   // exactly the matrix row of M6
  requires: (runtime) => runtime.capabilities.effortControl === 'selectable',   // optional; never a runtime name
  timeoutMs: 120_000,                                                    // optional, default 180 s
  scheduler: 'inbox',                                                    // optional; legacy by default
  async run(t) {
    const token = t.token('PONG');                                       // fresh per run
    const message = t.owner.direct(`Reply with exactly ${token} and nothing else.`);
    const answer = await t.answer({ contains: token });                  // the delivery, or the turn's text; waits, with a timeout
    await t.idle();                                                      // no turn running, nothing new for 1.5 s
    if (answer.delivered) t.equal(t.deliveries({ conversation: message.conversation }).length, 1, 'exactly one delivery');
  },
}
```

A case sees only what happened since it began. It uses fresh tokens, gets a
group of its own (`grp-<case id>`), and synchronises on observed conditions,
never on a sleep.

A product rule goes into `rules/` the same way, as the next `P`.

A runtime case waits for the model's answer with `t.answer`. It holds what it
says about messages (how many, where) only when `delivered` is true: a model
that answers correctly in the turn's text has not shown a runtime fault. A
rules case uses `t.delivery`.

Ask of every case: if the runtime lost this mechanism, which line would fail?

| On `t` | Use |
| --- | --- |
| `owner`, `user(id)`, `bot(id)`, `message(text, opts)` | an inbound message (`.direct`, `.group(text, { mention, thread, parent })`; `message` adds attachments, thread roots, external) |
| `event(fields)` | any other Connector event (non-chat subject, reaction, recall) |
| `delivery(filter)`, `deliveries(filter)` | messages sent through the Connector: `{ action, conversation, thread, replyTo, type, text }`; filter by those or `contains` |
| `answer(filter)`, `answered(filter)`, `spoken(filter)`, `answers(filter)` | for a runtime case: the delivery, or the text a turn ended on when the model called no delivery tool (`delivered` says which); the texts themselves; every answer counted once (each delivery, and each turn that ended on the text having sent no message of its own) |
| `reactions(filter)`, `actions(filter)` | reactions with `removed`; every Connector action and query with input, result, error |
| `activity(filter)`, `activities(filter)`, `turns()`, `seq(message)`, `logs(message)` | the activity feed; finished turns as `{ inboundSeqs, outcome, steered }`; the Core's log |
| `command(text)`, `settings()`, `sessionId()` | a slash command's reply; the session, runtime, model and effort in force (`/help`) |
| `rule(...)`, `release(gate)`, `world(patch)`, `ov`, `judge`, `setSoul(text)` | make the Connector fail, delay or hold an action; what its queries answer; the OpenViking stand-in's state; the judge stand-in's (`wakeOn`, `requests`); the owner's soul (`null`: the bench's own) |
| `promptInForce(session)` | the operator prompt and the soul both answer their check lines; `'fresh'` for a session that has just begun, `'resumed'` after a restart |
| `live(send, during)` | the catalog's LIVE: hold the turn's `chat.messages` query, run `during`, release; `blocked` if the model skipped the query |
| `restart({ hard })`, `fresh()`, `killHarness()` | same data directory after SIGTERM or SIGKILL; a new Core; SIGKILL the harness subtree |
| `idle()`, `waitFor(label, fn, ms)`, `note(key, value)` | synchronise on a condition; record what the catalog says to record |
| `equal`, `ok`, `match`, `blocked(reason, by)` | the verdict; `by` is `host`, `model` or `capability` |
