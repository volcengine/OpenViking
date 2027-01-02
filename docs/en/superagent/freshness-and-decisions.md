---
description: "SuperAgent's group-chat consistency guarantees: double Freshness Fence, per-message decision_id and covers ledger, explicit silence, and loop fuses."
---

# Freshness and Decisions

Concurrent group chats fail in two ways: sending an **outdated reply** after newer messages arrived during inference, or **silently dropping earlier questions** in a multi-person burst. ActionService enforces both guarantees in Core code via **Freshness Fence** and a **per-message decision ledger (`decisions` + `covers`)**.

## Freshness Fence: Pre-Send Staleness Check {#freshness-fence}

![Freshness Fence sequence](/superagent/05-freshness-fence.en.svg)

If a newer routed message enters the same scope (`seq=102`) while Router is reasoning over `decision_id=evt_A`, ActionService rejects the send and feeds the missed messages back so the model can revise, react, or call `stay_silent`.

### How Freshness Is Checked {#fence-internals}

`assertFresh()` in `packages/daemon/src/actions/service.mjs` enforces five rules:
- **Local monotonic `seq`**: compares SQLite `connector_events.seq` rather than platform timestamps to avoid clock skew.
- **Per-`scope_key` isolation**: main group timelines, threads, email threads, and timers never block each other.
- **Routed inputs only**: reactions, edits, and gated `listen='held'` lines never trigger staleness.
- **Double check with zero async gap**: checked once at tool entry (skipping wasted prep) and again synchronously right before `outbox` reservation.
- **Immediate missed-input feedback**: `stale_decision` pushes any queued `inbox_pending` items or quotes up to 5 missed messages verbatim.

### Why Not Poll the IM Server Directly {#why-not-poll-im}

IM API lists include join notices, filtered messages, and dropped events that have no Core `event=`; blocking on them would leave the model unable to obtain a fresh `decision_id` and deadlock delivery. Core therefore fences only against locally routed events (accepting a bounded 2–4 s IM socket window).

## Per-Message Ledger: `decisions`, `covers`, and End-of-Turn Reminders {#per-message-decisions}

Freshness fencing and message settlement are separate so answering one message with the latest `decision_id` never silently marks earlier unanswered messages as handled.

![Per-message decision ledger](/superagent/06-decision-covers.en.svg)

### Roles of the Four Fields {#four-fields}

| Field | Type | Responsibility |
| --- | --- | --- |
| `decision_id` | `event=` | **Freshness fence**: latest input seen in scope; blocks if newer routed input exists |
| `covers` | `event=` list | **Settlement list**: explicit inputs handled (cross-scope, newer than `decision_id`, or empty list rejected) |
| `response_to_id` | `event=` | **Primary target**: settled by default when `covers` is omitted (never settles `decision_id` by accident) |
| `message_id` | Platform ID | **IM render target**: controls quote/thread placement only; never used for accounting |

At turn end, `DecisionPolicy` checks every consumed chat message and replays unsettled items under their **original `seq` and `event=`** with `undecided=1` (never advancing the fence; max 2 reminders before marking `missing`, plus one 60 s timer for previously fenced inputs).

### Explicit Silence and Monotonic Upgrades {#stay-silent}

- **`stay_silent` bypasses the fence**: recording silence on older messages succeeds even during busy bursts while pushing new arrivals for the next decision.
- **Monotonic states (`missing < silent < delivered`)**: dispatching a Worker records `silent` and upgrades to `delivered` when the result is sent; `delivered` is never downgraded.
- **Record before send**: `decisions` writes after `outbox` reservation and before the IM API call, preventing duplicate sends on crash (`UNCERTAIN` outbox + `delivered` decision). Production sample of **7,315** consecutive decisions: 1,472 `delivered`, 5,843 `silent`, **0 `missing`**.

## Companion Mechanisms {#companion-mechanisms}

### 400ms Burst Coalescing and Addressee Context {#burst-and-context}

Group arrivals wait 400 ms to coalesce rapid follow-ups (DMs dispatch immediately) and carry 5–20 `[daemon context]` lines (including own replies and `held` rows) to identify addressee vs. side conversations (factual correction is the sole exception for intervening in another conversation).

### `interim` Progress and Temporary `OnIt` Reactions {#interim-and-onit}

Progress messages (`interim=true`) and temporary reactions (`temporary=true`) never write terminal `decisions`; Core removes temporary reactions automatically upon final delivery or `stay_silent`.

### Owner-Only Tool Verification {#owner-fence}

`create_timer`, `list_timers`, `cancel_timer`, `openviking_write`, and `openviking_forget` require an authenticated owner: pass the latest message as `decision_id` (fence) and the owner's unsettled request as `response_to_id` (ownership), and **call the tool before replying** (replying settles the owner input and causes `inactive_decision`).

### Bot-Reply Fuse and Loop Breaker {#fuses}

- **Bot-reply fuse**: 20 consecutive replies to other bots without a human turn (`OV_SUPERAGENT_BOT_REPLY_FUSE`) trips the fuse and notifies the owner via DM.
- **Loop Breaker**: 3 consecutive no-op repeats on the same input aborts and replays once; a second trip stops with an error.
