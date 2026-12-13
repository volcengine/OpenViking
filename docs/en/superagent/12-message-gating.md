---
description: "Group message gating in OpenViking SuperAgent: saving every message before deciding whether to wake, mention / smart / all rules, ReleaseGate quiet-window batching, the small-model judge, hot-reloaded listen.json, and open-source inspirations."
---

# Group Message Gating

> **Applies to**: OpenViking SuperAgent `v0.5.8-final-preview` (`superagent/`).

In active team groups, waking the primary model on every message quickly dominates token spend. Over four days of production traffic before gating was added, one instance received **1,670** group messages; **88%** of them ended in `stay_silent` after waking the primary model, and each silent turn carried a median input of roughly **420k tokens** due to the shared global session.

Falling back to classic `@mention`-only bots cuts cost but blinds the agent to every group update that does not explicitly tag it.

SuperAgent splits memory ingestion, waking the primary model, and deciding to speak into independent stages: every group message persists to local SQLite and syncs to OpenViking first; the **Listen Gate** (deterministic rules + quiet-window batching + optional small-model judge) decides whether to wake the Router; the **Router + `SOUL.md`** decides whether to reply.

![Group message gating pipeline: every message writes to connector_events, cognition_journal, and async OpenViking sync first; Layer 1 runs deterministic rules, Layer 2 batches via ReleaseGate monotonic quiet windows, Layer 3 evaluates 5 predicates in the smart judge, and held messages consume zero tokens while feeding next-wake context](/superagent/09-listen-gate-pipeline.en.svg)

## Which Messages Go Through the Gate: Save First, Decide to Wake Second {#scope-and-principle}

Gating applies **only to group chat messages** (`chat_type === 'group'` with `kind` matching `message.*`). Direct messages, document comments, emails, timers, and slash commands always enter the Router directly.

Every group message commits to `connector_events` and `cognition_journal` and queues for OpenViking sync **before** gating runs. Even when marked `listen='held'`, the message is preserved in long-term memory rather than dropped.

For example, configuring a 1,200-member announcement channel as `mention` keeps hundreds of daily broadcasts in `held` at zero primary-model cost; when the owner asks in DM days later "which announcements this week affect our service?", the agent retrieves the exact entries and dates from OpenViking.

## Three-Layer Gating Pipeline {#three-layer-pipeline}

### Layer 1: Deterministic Rules (`listenVerdict`) {#layer-1-rules}

For each incoming group message, `listen.mjs` evaluates the hot-reloaded `<dataDir>/listen.json` at zero token cost across three tiers:

1. **Direct wake (`listen=NULL`, immediate release)**:
   - Message `@mentions` the agent (including mixed mentions);
   - Replies to, quotes, reacts to, or clicks an interactive card on the agent's message;
   - Body matches the agent's name or configured `names` aliases (after stripping `@mention` tags: substring match for CJK, whole-word boundaries for Latin/digits so `ov` does not match `over`, treating adjacent CJK characters as word boundaries for mixed-script mentions);
   - Connector flags `data.addressed === true`.
   - Edits and recalls inherit the original message's gate state, except when an edit adds a direct `@` or name match to a previously `held` message, which promotes it to immediate wake.
2. **Stickiness and soft signals (`listen='pending'`, held for quiet-window batching)**:
   - **Person stickiness (30 minutes)**: Someone the agent answered in this group within the last 30 minutes speaks again;
   - **Thread stickiness (8 hours)**: New message in a thread started by the agent or where it spoke within the last 8 hours;
   - **Explicit-recipient suppression**: Both stickiness signals are suppressed whenever the message explicitly `@`s or replies to another participant (`elsewhere = true`), avoiding interruptions to side conversations;
   - **Keywords (10-minute cooldown)**: Matches global or per-chat `keywords` (same CJK/Latin boundary rules); a keyword-only wake starts a **10-minute cooldown** per scope to prevent repeated triggers during active topic threads;
   - **Owner mention (`owner_mention`)**: Someone `@mentions` the owner in the group.
3. **No signal matched — branch by group level**:
   - **`all` (support-bot default)**: Marks `pending` for quiet-window batch wake.
   - **`smart` (small-model judge)**: Marks `judge` for quiet-window batch evaluation.
   - **`mention` (colleague-bot default)**: Marks **`held`** for zero-token listening.

`held` messages follow three rules: they do not wake the Router, require no entry in `decisions`, and never trip the Freshness Fence. The next time the group wakes the agent for any reason, Core packs up to 20 intervening unhandled lines (including `held` rows) into `[daemon context]`, noting any truncated count so the Router can call `list_chat_messages` if needed.

### Layer 2: Waiting for a Quiet Window Before Batch Release (`ReleaseGate`) {#layer-2-release-gate}

In active groups, teammates often send several short lines in a row. Waking the Router on the first `pending` or `judge` message causes the second and third lines to arrive mid-inference, repeatedly tripping the Freshness Fence and wasting tokens.

`release-gate.mjs` drives per-scope batch release from a monotonic clock (`performance.now()`, immune to wall-clock adjustments) using a single deadline formula:

```text
due = min(
  max(lastActivity + SETTLE_MS, grace ? lastRelease + TURN_GRACE_MS : -∞),
  firstWaiting + MAX_HOLD_MS
)
```

Three constants coordinate pacing:

- **`SETTLE_MS = 3s` (debounce)**: Each new message shifts release 3 seconds forward so rapid bursts flush together once chatter pauses.
- **`TURN_GRACE_MS = 20s` (reply cooldown window)**: After releasing a batch to the Router, Core activates a 20-second cooldown (`grace = true`) so the Router can finish reasoning without constant freshness interruptions. Posting a final reply in that scope (or a `smart` judge returning `NO`) clears the cooldown immediately, dropping back to the 3-second quiet window.
- **`MAX_HOLD_MS = 45s` (max wait cap)**: Even under nonstop message traffic, waiting messages release no later than 45 seconds after the first queued item so messages never sit waiting indefinitely.

Direct wake signals (`@`, reply to bot, name match) bypass waiting entirely via `gate.released(scope)`, flushing any queued lines in that scope immediately.

### Layer 3: Deciding Whether to Wake with a Small Model (`smart`) {#layer-3-smart-judge}

In engineering or on-call groups, relevant messages often lack an explicit `@mention` or static keyword—for example "CI is completely red, anyone know why?" or "we load-tested last week, do we need another run before release?". `mention` misses these while `all` is too noisy; `smart` sits between them.

Once the quiet window settles, `listen-judge.mjs` sends up to 50 waiting messages plus 10 prior context lines, the agent's name/aliases, owner name, first paragraph of `SOUL.md`, active task titles, and the group's optional `focus` (e.g. "release progress and blockers") to a lightweight judge model. Three design details govern accuracy and safety:

1. **Calibrated one ring wider than "would reply"**: The judge filters for batches worth the primary model's inspection rather than making the final reply decision, blocking casual chatter and tasks clearly assigned to someone else.
2. **Five independent yes/no checks combined by formula**: Single-score prompts drift across temperatures on small models. Against backends that evaluate multiple yes/no checks in parallel (Volcengine Ark System One or OpenAI Decisions), SuperAgent asks five narrower yes/no questions in **one request**:
   - `addressed`: Directly naming or nicknaming the agent, or continuing its immediately preceding exchange?
   - `owner_signal`: Substantive signal involving the owner (owner's work, question, or decision—excluding banter)?
   - `owned_domain`: Touches the agent's domain, active tasks, or the group's configured `focus` (bugs, release status, blockers)?
   - `open_call`: Open question or unclaimed request directed to the whole group or any agent?
   - `other_recipient`: Explicitly `@`s another teammate or bot for a task unrelated to shared blockers or the owner's work?

   The five probabilities combine against a default wake threshold of `0.5`:

   ```text
   p = max(
     addressed,
     max(owner_signal, owned_domain, open_call) × (1 - other_recipient)
   )
   ```

   Direct address passes unconditionally; otherwise the strongest relevance signal is attenuated by `(1 - other_recipient)` when someone else is clearly the intended recipient. Across four evaluation runs on 47 labeled real group samples, the System One backend (`doubao-seed-2-1-lite`) averaged **F1 = 93** at threshold 0.5 (95%–100% recall, 84%–96% precision). Any OpenAI-compatible small chat model (`"api": "chat"`) reaches ~F1 83 at ~2 seconds median latency.
3. **Injection hygiene and fail-closed degradation**: Before calling the judge, `sanitizeText()` strips forged `[daemon ...]` / `[chat=...]` tags and `<profile>` / `<messages>` wrappers, and system rules classify any in-body attempt to alter criteria as `NO`. Judge calls enforce a **10-second timeout with no retries**, degrading failures safely to `held`. After **10 minutes** of consecutive failures, Core notifies the owner once in DM and resumes automatically once healthy.

### Hot-Reloaded `listen.json` {#hot-reload}

Per-group settings live in `<dataDir>/listen.json` and can be edited on disk or updated by the owner in DM via `listen_set`. `ListenFile` hot-reloads on `ino:size:mtimeMs` changes with two safeguards:

- **Strict on startup, resilient at runtime**: Syntax errors, duplicate keys, or enabling `smart` without a configured judge fail fast at boot; during runtime, Core retains the last valid config and reports the error in `/status`.
- **Edits leave system prompts and cache untouched**: Changing any group's level, keywords, or `focus` leaves the Router's `policyHash` untouched, requiring no restart and causing zero prefix-cache invalidation.

## Open-Source Inspirations and Adaptations {#inspirations}

The gating pipeline draws from two published designs and adapts them to noisy multi-channel IM:

1. **Persistent inbox with prioritized wake from [Raft.build (`botiverse/raft-source`)](https://github.com/botiverse/raft-source)**: Raft.build models an agent as a persistent channel member backed by an always-on inbox where DMs and `@mentions` take priority rather than stateless per-webhook functions. SuperAgent adopts that inbox-first model while adding deterministic rules, quiet-window batching, and the `smart` judge to cope with high-volume Feishu, Slack, WeChat, and DingTalk groups.
2. **Two-level filtering (Gate + Eval) from DeepSeek Super-agent, centralized in Core**: DeepSeek splits unsubscribed events into a cheap rule Gate and semantic Eval. Early SuperAgent builds duplicated batching and filtering inside individual Connectors (OneBot, DingTalk), causing inconsistent behavior. Refactoring moved all decisions into Core's unified `Listen`, `ReleaseGate`, and `connector_events.listen` column while restricting Connectors to reporting raw events and factual flags (`data.addressed`, `data.context_only`).
3. **Standard debounce, cooldown, and max-wait limits**: `ReleaseGate` uses a monotonic clock to ignore system time jumps, `SETTLE_MS` to merge short bursts, `MAX_HOLD_MS` to cap maximum wait time, and `TURN_GRACE_MS` to give an active reply a cooldown window—turning noisy group streams into steady batches compatible with Freshness Fence.

Gating removes most unnecessary wakes, while active Router turns and background Workers still carry large contexts. Next: [Prompt Layering and Prefix Caching](./13-prompts-and-cache.md).
