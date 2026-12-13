---
description: "Overview of OpenViking SuperAgent's system architecture and a feature-by-feature comparison with DeepSeek's Super-agent prototype, covering key design trade-offs and links to the five deep-dive articles."
---

# Comparison with DeepSeek's Super-agent Prototype

> **Applies to**: OpenViking SuperAgent `v0.5.8-final-preview` (`superagent/`).

In late October 2026, the DeepSeek Harness team published [Super-agent Design Exploration](https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg) alongside the research prototype [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype). The post starts from a practical limit in multi-session collaboration: a human can actively track roughly 3 to 5 concurrent agent sessions at once. To keep an agent responsive across multiple chats while driving long-running tasks in parallel, the system splits a single conversational **Router** from isolated **Workers** driven by an event stream.

OpenViking SuperAgent (`ovsa`) uses the same Router/Worker split, but adjusts deployment topology, long-term memory, group gating, egress consistency, and prefix-cache management for multi-channel team chats. This page outlines the overall architecture, state boundaries, and a side-by-side comparison with the DeepSeek prototype; each subsystem is detailed in the five articles that follow.

![OpenViking SuperAgent system architecture: multi-channel Connector subprocesses feed the local Core daemon (inbound ledger, message gate, inbox, global Router, and ActionService single egress), backed by OpenViking long-term memory and an isolated background Worker pool](/superagent/01-overall-architecture.en.svg)

## System Architecture {#architecture-overview}

Take a concrete message in an engineering group: Alice sends `@bot can you check whether this PR is safe to merge?`. It moves through seven steps:

1. **Connector ingestion**: Each chat platform runs in its own subprocess and translates platform events into a uniform NDJSON stream. Core deduplicates the event, assigns a monotonically increasing local sequence number `seq`, and commits it to `connector_events` and `cognition_journal` in one SQLite transaction.
2. **Gating and async archival**: The `listen` gate sees the `@` mention and wakes the Router immediately. A group message that fails the wake rules is marked `held` (zero primary-model tokens) while still syncing asynchronously to OpenViking.
3. **Inbox queueing**: If the Router is busy with an active turn, arriving events enter `inbox_pending`. Roughly 3 seconds after the first waiting item arrives, Core injects a body-free summary hint so the Router can pull pending inputs in order via `message_check`.
4. **Live context attachment**: Before passing the line to the Router, Core appends three dynamic blocks to the message tail: owner and sender preferences (`[daemon preferences]`), indexed candidate tasks (`[daemon tasks]`), and recent context since the last wake in that chat (`[daemon context]`).
5. **Router decision and dispatch**: Checking out a branch and running tests exceeds foreground responsiveness. The Router calls `task_create` to create task `t42`, sends a short acknowledgment, and moves on to other chats.
6. **Isolated Worker execution**: A background Worker runs in `<workspace>/tasks/t42` with its own CLI session. Workers have no outbound messaging tools; once done, the Worker returns a structured summary, draft, and artifact paths via `task_report`.
7. **Single-egress verification and delivery**: The Router relays the outcome via `reply_message`, supplying `decision_id` (the latest event seen in that scope), `covers` (the inputs settled by this reply), and `task_ids`. ActionService enforces authorization, runs a double Freshness Fence check, writes a deduplication placeholder to the local `outbox` table, and hands the payload to the Connector.

## State Separation Across Three Stores {#state-separation}

Runtime state is separated by lifecycle across three storage layers:

| Store | Contents | Role and Recovery |
| --- | --- | --- |
| **Local SQLite** | Inbound `seq` ledger, per-message `decisions`, outbound `outbox`, task/round records, workdir states, `cognition_journal` | Tracks what happened locally; guarantees delivery idempotency, freshness checks, and restart recovery |
| **OpenViking** | Raw conversation history and archives, extracted entities and events, per-person preference directories, `SOUL.md`, emails, meeting notes, timers | Holds durable memory shared across chats, platforms, and runtime switches |
| **Runtime native session** | External CLI session files (such as a Claude Code session or Codex thread) | Treated strictly as a hot working cache; discarded and rebuilt from OpenViking on runtime switch, policy change, or interrupted turns |

## Feature-by-Feature Comparison with DeepSeek's Prototype {#comparison}

The DeepSeek post and prototype cover Router/Worker separation, two-level filtering, thread-to-ticket direct routing, Inline & Spill chained recall, speculative execution, cloud-brain / local-hand deployment, and an independent semantic Watchdog. Compared against `v0.5.8-final-preview`:

![Architecture comparison: DeepSeek's cloud brain/local hand, DSH-bound prototype, and direct thread routing on the left versus OpenViking SuperAgent's local BYOM multi-runtime daemon, hot-reloaded three-level gate, OpenViking memory store, and Core delivery checks on the right](/superagent/02-deepseek-topology.en.svg)

| Mechanism / Dimension | DeepSeek Prototype | OpenViking SuperAgent | Design Rationale |
| --- | --- | --- | --- |
| **Router / Worker split** | Global Router delegates each Ticket to an isolated Worker session and directory; Workers return structured Reports | Implemented, plus **Task Rounds**, **3 regular + 1 reserved follow-up slot**, per-task runtime/model override, and cross-runtime quota handover | Reusing the same directory and session across iterations on one deliverable (such as a PR) avoids repeated clones and prefix-cache breaks. See [Router and Worker Scheduling](./11-router-and-workers.md) |
| **Deployment & runtime coupling** | Paper proposes cloud ReAct loop + local daemon; open-source prototype is a DSH plugin bound to DSH sessions and presets | **Local BYOM, runtime-agnostic**: Core runs locally and drives Claude Code, Codex, TRAE CLI, Pi, DSH, Antigravity, Qoder, and other CLIs through a unified adapter | Source repos, intranet tools, and CLI logins already live on the user's machine; running Core locally keeps credentials on-device without locking into one vendor or CLI |
| **Long-term memory & context** | Inline & Spill truncation plus Trigger/Thread/Ticket/Session ID chained recall; paper notes multi-week/month memory remains an open scaling bottleneck | Backed natively by **OpenViking**: single global Router session with zero daemon-side summaries, 24k rolling commit / 48k raw load, per-sender hash-isolated preferences, and full-text email/meeting ingestion | Stacked summaries drop exact numbers and provenance; delegating storage, archival, and recall to a dedicated context database preserves raw transcripts across runtime switches and `/new`. See [Memory and Context Continuity](./09-memory-continuity.md) |
| **Two-level filtering (Gate + Eval)** | Unsubscribed events pass a rule Gate, then a model Eval before reaching the Router | Unified in Core as hot-reloaded `mention` / `smart` / `all` gating: deterministic rules, monotonic-clock `ReleaseGate` batching, and a 5-predicate judge (F1 = 93 on evaluation data) | Most group messages do not warrant waking the primary model yet still belong in OpenViking; separating wake from speak cuts idle turns without dropping memory. See [Group Message Gating](./12-message-gating.md) |
| **Direct thread-to-Worker routing** | Many-to-many Ticket/Thread subscriptions route subscribed thread updates directly to Workers (cutting ~30% of Router turns in prototype benchmarks) | **Not bypassed programmatically**: thread follow-ups still enter the Router with indexed `[daemon tasks]` candidates; active Workers pull follow-ups via runtime hooks, and misroutes return via `task_handback` | Real team threads mix revisions to an existing task with brand-new asks and side chatter. Replaying 221 production tasks showed blind thread merging misroutes ~1/5 of new asks into closed tasks; a lightweight Router check avoids cross-contaminating tasks. See [Router and Worker Scheduling](./11-router-and-workers.md) |
| **Inline & Spill (chained recall)** | Large payloads expose summaries and IDs first, expanding full content on demand | Largely implemented: emails push header + 500-char preview (`read_email` for full text), meetings and OpenViking memories search abstracts before full read, busy Router receives `[daemon inbox]` counts before `message_check` | No standalone single-message-by-ID lookup tool yet (existing tools paginate by chat or thread) |
| **Speculative execution** | Static admission table triggers background investigation without `@mention`, with an observe-only mode | Pipeline supported: in `smart` or `all` groups, the Router can silently spawn a Worker on errors or open questions and settle as `dropped` / `stay_silent` if already resolved | No separate static admission table or observe-only mode yet; participation boundaries are currently defined in `SOUL.md` |
| **Semantic Watchdog** | Independent monitor session periodically checks whether Workers have stalled or drifted | Not implemented; covered by deterministic guards: 3-repeat Loop Breaker, 30-minute runtime cooldown with cross-runtime handover on quota exhaustion, and hard shell timeouts | Deterministic guards cost zero tokens and fail predictably; semantic monitoring is deferred to longer-horizon tasks |
| **Delivery reliability & group consistency** | SQLite Effects queue for dispatch, delivery, and restart recovery | Single-egress ActionService enforces double Freshness Fence checks, per-message `decisions` + `covers` settlement, `outbox` deduplication, a 20-turn bot-reply fuse, and code-level owner checks | Concurrent group chats change state while a model is thinking; freshness and settlement checks must be enforced in Core code rather than prompts. See [Freshness Fence and Per-Message Decisions](./10-freshness-and-decisions.md) |

## Key Engineering Trade-offs {#key-tradeoffs}

Beyond the prototype comparison, three design choices run across the entire daemon:

- **Enforcing delivery rules in Core code**: Freshness checks, undecided-message reminders, duplicate-send protection, and owner-only authorization all run in ActionService code. Models judge semantics; Core prevents duplicate sends, dropped requests, and privilege escalation.
- **Separating shared memory from disclosure boundaries**: Funneling every channel into one global session and one instance-owned OpenViking namespace gives cross-platform continuity; sender-hash preference directories and hard boundary rules prevent private chats, emails, and meetings from leaking into groups or external chats.
- **Designing prompts and sessions around prefix caching**: Splitting the Router prompt into five ordered layers with `SOUL.md` last, moving preferences, context, and task directories to the message tail, and keeping `SOUL.md` out of Workers maintain high prefix-cache hit rates across long-lived sessions and forked tasks. See [Prompt Layering and Prefix Caching](./13-prompts-and-cache.md).

## Next Articles {#next-articles}

The remaining five articles follow the data and control path through each layer:

1. [Memory and Context Continuity](./09-memory-continuity.md): Global Router session, 24k/48k rolling archival, per-person preference isolation, email and meeting ingestion, and information boundaries.
2. [Freshness Fence and Per-Message Decisions](./10-freshness-and-decisions.md): Double `decision_id` checks, `covers` and `decisions` ledger, explicit silence, and deciding who is being addressed.
3. [Router and Worker Scheduling](./11-router-and-workers.md): Why not native Subagents, which tools Router and Worker can call, the 8-state machine, candidate recall scoring, and three-stage directory cleanup.
4. [Group Message Gating](./12-message-gating.md): Deterministic `mention` / `smart` / `all` rules, `ReleaseGate` quiet-window batching, the small-model judge, and open-source inspirations.
5. [Prompt Layering and Prefix Caching](./13-prompts-and-cache.md): Five-layer prompt layout, keeping `SOUL.md` out of Workers, the 221-task cache replay, and the fixes that restored 97%–99% hit rates.
