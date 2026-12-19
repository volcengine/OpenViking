---
description: Overview of OpenViking SuperAgent's architecture, three-layer state split, and side-by-side tradeoffs against the DeepSeek Super-agent prototype.
---

# Comparison with DeepSeek Super-agent Prototype

OpenViking SuperAgent (`ovsa`) uses the same **Router / Worker** event-driven split as [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype), adapted for multi-channel team chats, local multi-runtime execution, and long-term OpenViking memory.

![OpenViking SuperAgent overall architecture](/superagent/01-overall-architecture.en.svg)

## Overall Architecture {#architecture-overview}

Lifecycle of a single group message:

1. **Connector ingress**: each chat platform runs as an isolated Connector subprocess speaking NDJSON. Core deduplicates, assigns a monotonic `seq`, and writes `connector_events` and `cognition_journal` in one SQLite transaction.
2. **Gating & async archive**: the `listen` gate decides whether to wake the main model. Held messages (`held`) spend zero tokens while still syncing asynchronously to OpenViking.
3. **Inbox & dynamic context**: while Router is busy, arrivals queue in `inbox_pending` (count notice after 3 s). Core appends `[daemon preferences]`, `[daemon tasks]`, and `[daemon context]` to each delivered input.
4. **Dispatch & isolated execution**: long tasks go to background Workers in `<workspace>/tasks/tN` via `task_create`. Workers have no outbound messaging tools and report back via `task_report`.
5. **Single egress gate**: Router sends replies via `reply_message` with `decision_id`, `covers`, and `task_ids`. ActionService runs permission checks, double Freshness Fence, and `outbox` reservation before handing off to the Connector.

## Three-Layer State Separation {#state-separation}

| Store | Contents | Role & Recovery |
| --- | --- | --- |
| **Local SQLite** | Inbound `seq`, decision ledger, `outbox`, task/workdir state, `cognition_journal` | Tracks what happened locally: idempotency, freshness checks, restart recovery |
| **OpenViking** | Raw transcripts & archives, entities/events, per-person hashed preferences, `SOUL.md`, email & meeting notes | Long-term memory shared across chats, channels, and Runtime switches |
| **Runtime native session** | CLI-native session files (Claude Code, Codex, etc.) | Hot cache only; discarded and rebuilt from OpenViking on Runtime switch, policy change, or crash |

## Side-by-Side Comparison {#comparison}

![Architecture comparison: DeepSeek Super-agent prototype vs OpenViking SuperAgent](/superagent/02-deepseek-topology.en.svg)

| Mechanism | DeepSeek Prototype | OpenViking SuperAgent | Tradeoff |
| --- | --- | --- | --- |
| **Router / Worker** | Router dispatches per-ticket Worker; structured Report back | Full split plus **Task Rounds**, **3+1 slots**, per-task model selection, and quota-exhaustion handover | Reusing session/workdir per deliverable avoids re-cloning and cache busts ([Scheduler](./router-and-workers.md)) |
| **Deployment & Runtime** | Cloud ReAct + edge daemon; prototype tied to DSH | **Local BYOM**: Core runs locally across Claude Code, Codex, TRAE, Pi, DSH, Antigravity, Qoder | Keeps code, internal tools, and CLI credentials on the machine without vendor lock-in |
| **Long-term memory** | Inline & Spill chained recall | **OpenViking backend**: no intermediate summaries; 24k rolling commits, 48k raw loads, per-sender preference dirs | Prevents summary drift and preserves exact numbers across Runtime switches ([Memory](./memory-continuity.md)) |
| **Two-stage filtering** | Rule Gate + model Eval | Unified Core hot-reload gate (`mention`/`smart`/`all`) + `ReleaseGate` + 5-question judge (F1 = 93) | Cuts ~88% silent wake-ups while archiving every message ([Gating](./message-gating.md)) |
| **Thread bypass** | Subscribed threads bypass Router straight to Worker | **No auto-bypass**: Core scores `[daemon tasks]` candidates for Router; misroutes return via `task_handback` | 221-task replay showed thread bypass misrouted ~1/5 of new requests into old tasks |
| **Inline & Spill** | Summary + ID first, expand on demand | Emails push 500-char preview (`read_email` for full), memories/meetings load on demand, inbox pushes counts | No standalone single-message-ID reader yet (paged by chat/thread) |
| **Speculative execution** | Static admission table + observe mode | Supported under `smart`/`all` without `@`; silent `dropped`/`stay_silent` if no action needed | Boundaries governed by `SOUL.md` rather than a static admission table |
| **Watchdog** | Separate semantic monitor session | Deterministic guards: 3-repeat Loop Breaker, 30-min quota cooldown handover, hard shell timeouts | Zero extra tokens and predictable behavior |
| **Egress consistency** | SQLite Effects queue | ActionService enforces double Freshness Fence, `decisions`+`covers`, `outbox`, and 20-turn bot fuse in code | High-concurrency group safety enforced in code ([Freshness Fence](./freshness-and-decisions.md)) |

## Key Engineering Tradeoffs {#key-tradeoffs}

- **Safety checks in Core code**: freshness validation, per-message settlement, outbox dedup, and owner checks run in ActionService rather than relying on prompt compliance.
- **Shared reasoning vs. disclosure boundaries**: one global session preserves cross-channel continuity, while per-person hashed preference dirs and hard boundaries keep DMs, email, and meetings out of groups.
- **Prefix-cache-first layout**: five-layer fixed System Prompt (`SOUL.md` last) with dynamic preferences, context, and task directories appended to the message tail ([Prompts & Cache](./prompts-and-cache.md)).

## Deep Dives {#next-articles}

- [Memory & Continuity](./memory-continuity.md) · [Freshness Fence & Decisions](./freshness-and-decisions.md) · [Router & Worker Scheduler](./router-and-workers.md) · [Group Message Gating](./message-gating.md) · [Prompt Layers & Prefix Cache](./prompts-and-cache.md)
