---
description: "Group chat consistency in OpenViking SuperAgent: double Freshness Fence checks, the per-message decisions and covers ledger, explicit silence, figuring out who is being addressed, and loop fuses."
---

# Freshness Fence and Per-Message Decisions

> **Applies to**: OpenViking SuperAgent `v0.5.8-final-preview` (`superagent/`).

Picture a few friends deciding where to eat on Saturday. Someone asks "Where should we go for dinner?". You are just about to say "Let's go to the BBQ place by the West Gate" when Friend A jumps in first: "Just checked, the West Gate BBQ is closed for renovations—let's do hotpot by the South Gate instead." You do not still blurt out "Let's go to the West Gate BBQ." You hold that line back and adapt to what Friend A just said—maybe saying "Works for me, South Gate is closer anyway," or simply nodding and staying quiet.

That is the problem **Freshness Fence** solves. In an asynchronous group chat, model inference and lookup take several seconds, during which another teammate may already answer the question or the requester may amend or cancel it. Sending a reply drafted against stale state puts outdated information directly into the group.

Concurrent groups also expose a second failure mode: when several messages arrive in quick succession, a model often answers only the final message and silently drops earlier ones. SuperAgent enforces both rules directly in Core's delivery code through **Freshness Fence** and a **per-message decision ledger (`decisions` + `covers`)**, rather than relying on prompt instructions alone.

## Freshness Fence: Pre-Delivery State Verification {#freshness-fence}

Walk through a concrete sequence in an engineering group:

1. `10:00:00` Alice sends `@bot is the 0.6.0 release date locked?`. Core records `seq=101` (`event=evt_A`) and routes it to the Router.
2. The Router spends 12 seconds checking release notes.
3. `10:00:08` Bob replies in the group: "Yes, December 16." Core records `seq=102` (`event=evt_B`).
4. `10:00:12` The Router calls `reply_message` with `decision_id=evt_A` to post an outdated answer.

ActionService intercepts the send as follows:

![Freshness Fence sequence: Alice's question gets seq=101; while the Router thinks, Bob answers with seq=102; ActionService rejects the stale decision_id=evt_A, surfaces Bob's message verbatim, and the Router switches to a reaction plus stay_silent covering both events](/superagent/05-freshness-fence.en.svg)

### How Freshness Is Checked Before Sending {#fence-internals}

Freshness verification lives in `assertFresh()` inside `packages/daemon/src/actions/service.mjs` and rests on five rules:

- **Comparison uses local monotonic `seq`**: Every inbound event receives a strictly increasing integer `seq` when persisted to `connector_events`. Ordering relies solely on local `seq`, never platform timestamps, eliminating clock-skew and backfill ordering bugs.
- **Scoped by `scope_key`**: `scope_key` identifies a single independent conversation stream—a group's main timeline, each thread within it, or an email thread or timer. Activity in another group or thread never blocks the current reply.
- **Counts only routed inputs**: Reactions, message edits, and gate-held (`listen='held'`) lines do not advance the freshness fence.
- **Double check with zero `await` before reserving `outbox`**: `assertFresh()` runs once at tool entry to fail fast before fetching rosters or uploading attachments. Because preparation steps may `await`, ActionService runs a second `assertFresh()` immediately before writing a placeholder row to the SQLite `outbox` table—with zero `await` statements between the second check and the database write.
- **Immediate feedback on rejection**: When `stale_decision` fires, Core flushes any pending `inbox_pending` items for that scope directly into the current turn, or quotes up to 5 missed messages verbatim in the error payload. The model can then abandon the reply, react or call `stay_silent`, or re-draft against the latest `decision_id`.

### Why Core Does Not Poll the IM Server {#why-not-poll-im}

IM long-polling/WebSocket connections typically trail platform servers by 2 to 4 seconds. An earlier version queried the IM server's latest-message API right before sending, but was reverted after two days. Platform listings include system join banners, deterministically filtered lines, and dropped WebSocket frames that never become a valid Core `event=`. Blocking sends on events the model can never receive permanently wedged delivery for that chat.

Core therefore anchors the fence exclusively to locally persisted, routed events. Because IM platforms offer no CAS-style conditional send API, a brief race window remains equal to transport latency (2–4 seconds), which is a bounded and deliberate trade-off.

## Per-Message Decision Ledger: `decisions`, `covers`, and End-of-Turn Reminders {#per-message-decisions}

In earlier builds, acting on the newest message in a group implicitly marked every older message in that scope as handled. Under rapid bursts, earlier requests were silently dropped. Suppose three messages arrive within 400 ms:

- `evt_A` (Alice): "Does it support DingTalk?"
- `evt_B` (Alice): "Does it install on Windows?"
- `evt_C` (Bob): "Recall keeps timing out, logs attached."

If the Router answers Alice using the latest fence `decision_id=evt_C`, the old rule falsely marked Bob's `evt_C` as settled and never reminded the model.

SuperAgent decouples the **freshness fence** from the **settlement list**:

![Per-message decision ledger: three messages arrive in a 400ms burst; Action 1 uses decision_id=evt_C as the fence while covers=[evt_A, evt_B] settles only the first two; at turn end DecisionPolicy detects evt_C is unsettled and re-delivers it with original seq and undecided=1](/superagent/06-decision-covers.en.svg)

### Separation of Four Identifiers {#four-fields}

Every inbound line carries two distinct identifiers: `event=` (Core's internal event ID) and `message_id=` (the IM platform's message ID, e.g. `om_...`). Outbound and silence tools keep four fields separate:

| Field | Value Type | Responsibility |
| --- | --- | --- |
| `decision_id` | `event=` | **Freshness fence**: must name the newest routed input seen in the scope; any newer routed input rejects the call |
| `covers` | list of `event=` | **Settlement list**: explicitly declares which inputs this reply or silence resolves. Any cross-scope ID, ID newer than `decision_id`, or empty list rejects the entire call |
| `response_to_id` | `event=` | **Primary target**: when `covers` is omitted, defaults settlement to this field (or the message being replied/reacted to) rather than settling the fence `decision_id` |
| `message_id` | Platform ID | **IM rendering target**: controls quote/thread placement in the chat client only; ignored by decision accounting |

Returning to the three-message burst:

1. The Router answers both of Alice's questions in one reply with `message_id=om_A`, `decision_id=evt_C`, and `covers=[evt_A, evt_B]`. Only `evt_A` and `evt_B` become `delivered`; `evt_C` remains unsettled.
2. The Router dispatches Bob's log investigation with `task_create(trigger_ids=[evt_C])`. Core records `evt_C` as `silent` while the Worker runs and upgrades it to `delivered` once the Router relays the result.
3. If the Router ends its turn without touching `evt_C`, `DecisionPolicy` inspects all chat events consumed during the turn and re-delivers `evt_C` with `undecided=1` using its **original `seq` and `event=`**. Reusing the original `seq` avoids advancing the freshness fence or counting as a new message. By default Core reminds up to 2 times before recording `missing`; inputs previously blocked by a freshness rejection also schedule one additional 60-second reminder (counters live in memory).

### Explicit Silence and One-Way Status Upgrades {#stay-silent}

Every routed chat message must reach an explicit terminal state: delivery, task dispatch, or `stay_silent` (which accepts a private reason logged locally and never sent to chat). Three rules keep accounting consistent:

- **`stay_silent` bypasses the freshness fence**: Recording silence on an older event succeeds even if newer messages arrived in the same scope, returning the newer events alongside so the model can settle continuously during busy threads.
- **Status only upgrades (`missing < silent < delivered`)**: A `delivered` event cannot be downgraded by a stray `stay_silent`; task dispatch marks `silent` first and upgrades to `delivered` when the final reply goes out.
- **Record decision before Connector call, paired with `outbox`**: Decisions write after reserving an `outbox` placeholder and before invoking the platform API. If the daemon crashes after the platform accepts a send but before the response returns, the `outbox` row recovers as `UNCERTAIN` while `decisions` already shows `delivered`, preventing reminder-triggered double sends.

In one long-running deployment, 7,315 consecutive message decisions recorded 1,472 `delivered` and 5,843 `silent` (including 143 settled in batch via `covers`), with 0 `missing`.

## Companion Mechanisms {#companion-mechanisms}

### 400ms Coalescing and Figuring Out Who Is Being Addressed {#burst-and-context}

When a group message arrives, Core waits 400 ms to coalesce rapid follow-up lines into one Router turn (DMs enter immediately).

Because lines from multiple groups interleave in the global session, Core appends `[daemon context]` containing the last 5 to 20 lines from `cognition_journal` for that group or thread since the previous wake (each truncated to 200 chars, including the agent's own replies and gate-`held` lines). The model uses this slice to determine whom the message addresses: reply when addressed, stay silent when a message `@`s or continues a conversation with someone else, and follow `SOUL.md` on open group questions. The sole exception for interjecting into another conversation is correcting a verified factual error.

### `interim` Replies and Temporary `OnIt` Reactions {#interim-and-onit}

Progress updates (`interim=true`) and temporary working indicators (`react_to_message` with `temporary=true`) do not settle `decisions`. Core removes temporary `OnIt` reactions automatically once the final reply or `stay_silent` completes.

### Verification Rules for Owner-Only Tools {#owner-fence}

`create_timer`, `list_timers`, `cancel_timer`, and `openviking_write` require an authenticated owner trigger. If the owner asks to set a timer in a group and a teammate chimes in immediately after, the model passes the teammate's newest message as `decision_id` (satisfying the freshness fence) and the owner's still-open request as `response_to_id` (satisfying owner authorization and active-turn checks). Because replying settles the owner's input, the tool call must precede the reply; calling it afterward fails with `inactive_decision`.

### Bot-Reply Fuse and Loop Breaker {#fuses}

To prevent two bots from replying to each other indefinitely, Core counts consecutive replies to other bots since the last human message in a chat. At 20 consecutive replies (`OV_SUPERAGENT_BOT_REPLY_FUSE`), Core trips the fuse and notifies the owner in DM; any human message resets the counter.

If the model repeats the same ineffective tool call 3 times on an input (such as duplicate `stay_silent`, identical reply text, or duplicate timer creation), the Loop Breaker aborts the turn and replays unsettled inputs once; a second trip halts replay and returns an error.

Next: [Router and Worker Scheduling](./11-router-and-workers.md).
