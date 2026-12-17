---
description: SuperAgent's five-layer Prompt architecture, Worker policy split, and cache-bust fixes restoring 97%–99% prefix cache hit rates across runtimes.
---

# Prompt Layers and Prefix Caching

Long-lived Router sessions and Workers routinely send 50k–400k tokens per turn. Because provider prefix caches match byte-for-byte from token 0, any early mutation invalidates the entire tail. SuperAgent maintains **97%–99%** cache hit rates via a fixed five-layer prompt and tail-placed dynamic context.

![Five-layer prompt architecture and cache hit comparison](/superagent/10-prompt-layers-and-cache.en.svg)

## Five Prompt Layers: Fixed Rules vs. Dynamic State {#five-layer-prompt}

`conversation-policy.mjs` builds Router's System Prompt in five fixed layers so persona edits never weaken security boundaries:

| Layer | Source | Responsibility & Priority |
| --- | --- | --- |
| **L1 · Facts** | `agent/facts.md` | Input grammar and authenticated metadata tags (`owner=1`, `chat_type`, `event=`) |
| **L2 · Boundaries** | `agent/boundaries.md`, `policy-priority.md`, shell rules | **Highest priority**: auth, disclosure boundaries, group-reply and path limits (lower layers only tighten) |
| **L3 · Mechanisms** | `mechanisms.md`, `events.md`, `openviking.md`, dispatch specs | Delivery ledger (`decision_id`/`covers`/`stay_silent`), recall, and Worker protocol |
| **L4 · Concepts** | `agent/concepts.md` | Natural-language-to-tool mapping (grants no permissions) |
| **L5 · SOUL** | `viking://~/SOUL.md` | **Only user-editable layer**, wrapped in a dynamic fence at the end |

### Keeping Edits and Tasks Cache-Friendly {#decoupling-for-cache}

- **`policyHash` validation**: SHA-256 over assembled policy + version; restarts resume native sessions with full cache when unchanged, while `SOUL.md` edits apply after `/new`.
- **Workers omit `SOUL.md`**: Workers load only fixed worker rules and safety boundaries to deliver full factual reports; Router handles tone.
- **Dynamic data at the tail**: `[daemon preferences]`, `[daemon context]`, and `[daemon tasks]` append to the latest user message; `listen.json` and owner checks run in Core code without touching the System Prompt.

## Case Study 1: 221-Task Replay and `cwd` Drift {#case-study-221}

Replaying 221 production tasks (398 follow-ups) showed both extremes failed: loose topic merging misrouted ~1/5 of new requests, while forbidding reopens split one 12-round PR into 10 tasks, 17 repo clones, and a **< 4% cache hit rate (2,048 / 52,000 tokens)** on forked first turns.

### Root Cause {#case-study-221-root-cause}

Runtimes like Pi embed `cwd` (`.../tasks/t42` → `.../tasks/t43`) in system message 0. That two-character diff invalidated the entire policy, tool list, and 45k tokens of forked history.

### Fix and Cross-Runtime Measurements {#case-study-221-fix}

1. **Task Rounds**: iterate the same deliverable in-place (17 clones → 1); fork via `follows` only for new deliverables (≤ 4 MB sessions).
2. **Tail-placed `cwd`**: `before_agent_start` rewrites the system prompt's directory slot to constant `WORKER_CWD` and passes the real physical path in the tail Brief.

Measured prefix cache hit rates:

| Runtime | Cross-Dir `follows` Fork (Turn 1) | Same-Task Continuation (Rounds) | Why |
| --- | --- | --- | --- |
| **Pi** | **97%** | **99%+** | Byte-identical system message 0 |
| **TRAE CLI** | **98%** | **99%+** | Inherits parent thread prefix directly |
| **Claude Code** | **Full copied history hit** | **99%+** | Directory note appends after copied history |
| **Codex** | **Fixed prefix (~12k)** | **99%** | Server keys cache by thread ID; Task Rounds preserves 99% |

## Case Study 2: Interrupted Turns and Dangling Tool Calls {#case-study-dangling}

When a turn aborts between `tool_use` and `tool_result`, resuming can trigger CLI auto-patching mid-history — causing **17 consecutive prefix rewrites** (**8.9M wasted cache-write tokens**) in one incident. Fix: **any aborted or incomplete native session is marked non-resumable**, discarded, and rebuilt cleanly from OpenViking's 48k raw context.

## Prefix Ordering for the `smart` Judge {#judge-cache}

Ordering `judgeMaterial()` from least to most volatile eliminated ~40% zero-cache requests:
1. **Static prefix**: judge rules, anti-injection clause, `agent_name`, `aliases`, `owner`, `role`;
2. **Slow-changing**: `open_tasks`, group name, `focus`;
3. **Per-batch tail**: `<context>` (10 lines) and `<messages>`.

## Overall Cost Structure {#cost-levers}

1. **Gate noise upfront**: `mention` zero-token listening + `smart` judge (F1 = 93) cuts ~88% silent wake-ups.
2. **Preserve prefix caches**: five-layer static prompt + tail-placed dynamic state/`cwd` + rebuild aborted sessions from OpenViking.
3. **Reuse state & tier models**: Task Rounds reuses workdirs/sessions; fast cheap models on Router, stronger models on background Workers. Monitor live metrics at `http://127.0.0.1:3737` ([Operations](./operations.md#console)).
