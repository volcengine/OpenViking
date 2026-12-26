---
description: "SuperAgent's group message gating: archive-first ingress, three hot-reloadable tiers, ReleaseGate quiet-window batching, 5-question probabilistic judge (F1=93), and design origins."
---

# Group Message Gating

Before gating, **88%** of **1,670** group messages over 4 days woke a ~420k-token Router only to call `stay_silent`. SuperAgent decouples archiving, wake-up gating (**Listen Gate**), and reply decisions (**Router + `SOUL.md`**): every message persists to OpenViking first, while low-cost gating filters noise.

![Listen Gate pipeline](/superagent/09-listen-gate-pipeline.en.svg)

## Scope and Archive-First Principle {#scope-and-principle}

- Applies **only to group messages** (`chat_type === 'group'`, `kind` = `message.*`); DMs, doc comments, email, timers, and slash commands always pass straight through.
- Every group message writes to SQLite and queues for OpenViking sync before gating. Held messages (`listen='held'`) spend zero tokens while staying fully searchable in long-term memory.

## Three-Layer Gating Pipeline {#three-layer-pipeline}

### Layer 1: Deterministic Rules (`listenVerdict`) {#layer-1-rules}

Zero-token rules loaded from `<dataDir>/listen.json` in priority order:

| Priority | Signals | Verdict |
| --- | --- | --- |
| **1. Direct address** | `@bot`, reply/quote/card/reaction, name/`names` match (CJK + ASCII word boundary), `data.addressed === true` | `listen=NULL` (immediate wake) |
| **2. Stickiness & weak signals** | 30-min person stickiness, 8-hr thread stickiness (cleared when addressing someone else), `keywords` (10-min cooldown), `@` owner | `listen='pending'` (quiet window) |
| **3. Group tier** | No signal above: `all` → `pending`; `smart` → `judge`; `mention` → **`held`** | Only `pending`/`judge` continue |

- `held` rows never wake the model, need no `decisions` row, and never trip Freshness Fence; on the next wake, up to 20 unhandled rows (including `held`) attach in `[daemon context]`.
- Continuous exchanges use only new lines. If the runtime cannot reliably report compaction, or the agent returns from another conversation within 30 minutes, older lines fill the history up to 2 lines. The minimum is 5 on first use, after 30 minutes away, or after compaction, a failed turn or a session reset. Only the first input in a batch carries history, excluding the batch itself. A thread with fewer than 5 history lines can also include its root message.

### Layer 2: Quiet-Window Batching (`ReleaseGate`) {#layer-2-release-gate}

In active groups, immediate wake-ups repeatedly trip Freshness Fence. `release-gate.mjs` schedules one batch release per group using a monotonic clock (`performance.now()`):

```text
due = min(
  max(lastActivity + SETTLE_MS, grace ? lastRelease + TURN_GRACE_MS : -∞),
  firstWaiting + MAX_HOLD_MS
)
```

- `SETTLE_MS = 3s`: debounce sliding 3 s per arrival.
- `TURN_GRACE_MS = 20s`: post-release grace window so an active turn can finish (cleared immediately on reply or judge rejection).
- `MAX_HOLD_MS = 45s`: hard cap under continuous chatter; direct address bypasses the gate and flushes pending rows immediately.

### Layer 3: Lightweight Judge (`smart` Tier) {#layer-3-smart-judge}

When the window settles, `listen-judge.mjs` sends up to 50 waiting messages, 10 context lines, agent profile, open tasks, and group `focus` to evaluate 5 parallel yes/no questions:

- `addressed`, `owner_signal`, `owned_domain`, `open_call`, and `other_recipient`:

```text
p = max(
  addressed,
  max(owner_signal, owned_domain, open_call) × (1 - other_recipient)
)
```

- Default threshold `0.5`. Across 47 labeled real group batches (4 runs), System One (`doubao-seed-2-1-lite`) averaged **F1 = 93** (95%–100% recall, 84%–96% precision); generic chat models averaged F1 ≈ 83.
- **Injection defense & fallback**: strips forged `[daemon ...]`/`<profile>` tags; hard **10 s timeout with no retry**, failing safe to `held` (DMs owner if failing continuously > 10 min).

### Hot-Reloading `listen.json` {#hot-reload}

Watches `ino:size:mtimeMs`: invalid configs fail startup fast, while runtime edits keep the last valid config and report errors in `/status`. Changing tiers, keywords, or `focus` never alters `policyHash` or busts Router's prefix cache.

## Open-Source Inspirations and Tradeoffs {#inspirations}

- **Persistent inbox**: inspired by [Raft.build](https://github.com/botiverse/raft-source), extended with three-tier gating and quiet-window batching for noisy team channels.
- **Unified in Core**: adapts DeepSeek's Gate + Eval split into Core (`Listen` + `ReleaseGate`) rather than per-connector filters for consistent cross-platform behavior.
