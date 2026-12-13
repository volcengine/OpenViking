---
description: "Five-layer prompt layout, keeping SOUL.md out of Workers, and prefix-cache engineering in OpenViking SuperAgent—covering the 221-task replay that diagnosed a 4% cache hit rate and restored 97%–99% across runtimes."
---

# Prompt Layering and Prefix Caching

> **Applies to**: OpenViking SuperAgent `v0.5.8-final-preview` (`superagent/`).

A global Router session serving dozens of work groups and long-running background Workers regularly sends 50k to 400k input tokens per turn. Model providers price **Prompt Prefix Cache** on exact byte-for-byte prefix matching from the start of the request: matching prefixes bill at a fraction of standard input cost, while mutating a single byte near the front invalidates the entire tail and forces full recomputation.

Operating cost therefore depends on two factors: filtering out unnecessary wakes (gating) and keeping prefix-cache hit rates consistently high on every active turn. This article details SuperAgent's five-layer prompt layout and two production cache-invalidation postmortems.

![Five-layer prompt stack and prefix-cache comparison: top left shows ordered Router layers (Facts, Boundaries, Mechanisms, Concepts, SOUL.md) hashed into policyHash; top right shows Worker fixed policy without SOUL and dynamic context appended at the message tail; bottom compares the broken 4% cache hit from cwd changes against the fixed 97%–99% cache hit strip](/superagent/10-prompt-layers-and-cache.en.svg)

## Five-Layer Prompt: Separating Fixed Rules from Dynamic Context {#five-layer-prompt}

Earlier builds combined safety rules, protocol specs, and persona into two large blocks. Two issues appeared in practice: editing tone frequently weakened security or disclosure rules by accident, and background Workers inherited the group-chat persona ("keep replies to 1–5 sentences"), causing them to strip logs, line numbers, and caveats from internal reports handed back to the Router.

`conversation-policy.mjs` now assembles the Router's system prompt in five strictly ordered layers:

| Layer | Source Templates | Role and Precedence |
| --- | --- | --- |
| **L1 · Facts** | `agent/facts.md` | Objective input grammar and authenticated metadata (`owner=1`, `chat_type=p2p\|group\|doc_comment`, `external=true`, `event=`) |
| **L2 · Boundaries** | `agent/boundaries.md`, `policy-priority.md`, generated shell scope rules | **Highest priority**: authorization, information boundaries, group non-interjection rules, and forbidden scan paths. Lower layers can only tighten, never relax |
| **L3 · Mechanisms** | `agent/mechanisms.md`, `events.md`, `openviking.md`, Connector contracts, inbox and Worker protocols | Delivery lifecycle (`decision_id` / `covers` / `stay_silent`), memory lookup workflow, meeting and email formats |
| **L4 · Concepts** | `agent/concepts.md` | Natural-language mapping ("remind me", "tell me privately", "stay quiet") to tools; translates intent without granting permissions |
| **L5 · SOUL** | `viking://~/SOUL.md` in OpenViking | **Sole user-editable Markdown file**, limited to identity/purpose and default behavior, wrapped in a dynamic code fence longer than any backtick run inside its body and placed last |

### Keeping Config Edits and Task Switches from Breaking Cache {#decoupling-for-cache}

1. **`policyHash` guards session reuse**: Core computes a `SHA-256` hash over the assembled policy text, workspace path, and policy version. Across daemon restarts with unchanged templates and `SOUL.md`, Core resumes the native session with its prefix cache intact. Editing `SOUL.md` and running `/new` changes `policyHash`, cleanly starting a fresh session under the updated rules.
2. **Workers omit `SOUL.md` completely**: `assembleWorkerPolicy()` builds a separate fixed Worker prompt from `agent/worker.md`, safety rules projected via `<!-- worker -->` markers, and runtime shell limits. Workers never load `SOUL.md` and focus purely on complete, verifiable results; the Router applies `SOUL.md` when presenting the outcome, keeping voice consistent regardless of which CLI ran in the background.
3. **Volatile data stays out of the system prompt**:
   - Per-message preferences (`[daemon preferences]`), recent group context (`[daemon context]`), and candidate task hints (`[daemon tasks]`) attach to the **tail of the newest user message** rather than mutating system instructions;
   - `listen.json` hot-reloads in Core code without touching the system prompt;
   - Owner-only checks on `create_timer`, `cancel_timer`, `openviking_write`, and `listen_set` run in `ActionService` code rather than defensive prompt prose.

## Cache Investigation 1: The 221-Task Replay and `cwd` Mutation {#case-study-221}

With the Router prefix stabilized, background Workers still showed sharp drops in cache hit rate across multi-round tasks. Replaying one week of production traffic (**221 tasks, 398 follow-ups**) compared two task-reuse policies:

1. **Over-broad reuse**: Routing same-thread follow-ups back into closed tasks reopened ended tasks on **307 of 398** follow-ups, about one-fifth of which were independent new asks, bloating single sessions over time.
2. **Strict no-reopen**: Locking closed tasks and always spawning a new task that forked the parent session turned one real 12-round PR review/fix/CI cycle into **10 chained tasks** and **17 full repository clones**, copying **1.7 MB** of intermediate session files to produce a 265 KB final session. Worse, even though each forked task copied its parent's history intact, only **2,048 of 52,000 input tokens** hit cache on the first turn—under **4%**.

### Root Cause {#case-study-221-root-cause}

Byte-level request inspection isolated the difference to message 0: **the working directory string changed from `.../tasks/t42` to `.../tasks/t43`**.

On runtimes such as Pi, the system prompt includes the active `cwd` near the end. When task `t43` forked `t42`'s session in a new directory, the CLI emitted a system update for the directory change; for model APIs that disallow mid-conversation system messages (such as standard `openai-completions`), the runtime folded that update back into message 0. Changing two characters in message 0 invalidated the entire system policy, tool schema, and ~45,000 tokens of copied parent history.

### Fix and Cross-Runtime Measurements {#case-study-221-fix}

The fix addressed both task modeling and prompt protocol:

1. **Task Rounds + `follows`**: Iterations on the same deliverable (one PR or one document) reopen Round N+1 in the same task, reusing the directory, clone, and native session—cutting 17 clones down to 1. Only a distinct deliverable creates a new task with `follows` (capped at 4 MB session copy).
2. **Move `cwd` out of the system prompt**: In `pi-mcp-extension.mjs` (`before_agent_start`), every Worker replaces the dynamic working directory inside the system prompt with a fixed constant:

```javascript
export const WORKER_CWD =
  'the task directory your brief names ("Your directory: …"); your shell and file tools start there';
```

The actual task-specific path (`Your directory: /workspace/tasks/t43`) is passed in the appended Brief at the message tail, while shell and file tools still launch in the real directory.

Testing first-turn cache hit rates through the daemon runner across four major Worker runtimes after forking a `follows` task into a new directory showed:

| Runtime | `follows` Cross-Dir Fork First-Turn Hit Rate | Same-Task Continuation (Resume / New Round) | Reason |
| --- | --- | --- | --- |
| **Pi** | **97%** | **99%+** | `WORKER_CWD` keeps message 0 byte-identical; copied history prefix hits in full |
| **TRAE CLI** | **98%** | **99%+** | Reuses exec fork thread file and inherits parent prefix cache on turn 1 |
| **Claude Code** | **Full copied history cached** | **99%+** | Appends directory changes after the copied history without mutating the prefix |
| **Codex** | **Fixed prefix only (~12k tokens)** | **99%** | Server derives `prompt_cache_key` per thread ID (`exec fork` assigns a new thread ID); continuing the same task via Task Rounds stays on the same thread at **99%** |

These measurements confirm why Task Rounds matter: even on Codex where cache keys are thread-scoped, continuing the same deliverable on its existing task preserves a 99% cache hit rate.

## Cache Investigation 2: Interrupted Turns and Dangling Tool Calls {#case-study-dangling}

A second failure mode came from turns aborted mid-flight by a daemon restart or timeout.

Earlier versions attempted to `resume` the native session on the next turn. If the abort occurred after the model emitted a `tool_use` call but before the corresponding `tool_result` was recorded, the CLI automatically patched the dangling call on resume to satisfy API schemas—rewriting the middle of the message array.

Mutating history invalidates every cached token downstream of the patch. In one production incident, a single session triggered **17 consecutive prefix rewrites**, burning **8.9 million cache-write tokens**.

The fix is strict: **any native session interrupted mid-turn, disconnected abnormally, or left without a clean write is marked non-resumable.** On the next wake, Core discards the damaged cache, opens a clean native session, and reloads the raw 48k window from OpenViking—far cheaper than repeatedly rewriting broken prefixes.

## Prefix Ordering for the Small-Model Judge {#judge-cache}

The same layout discipline applies to the `smart` message-gating judge. Early `<profile>` assembly mixed per-group fields between static identity fields, leaving roughly 40% of judge calls at zero `cached_tokens`.

`judgeMaterial()` in `listen-judge.mjs` now orders blocks strictly from least volatile to most volatile:

1. **Instance-constant prefix**: Judge rules, anti-injection clauses, `agent_name`, `aliases`, `owner`, and `role` (first paragraph of `SOUL.md`).
2. **Slow-changing middle**: `open_tasks`, chat name, and `focus`.
3. **Per-batch tail**: `<context>` (10 prior lines) and `<messages>` (waiting batch).

Even for 1.3k–1.5k token judge prompts, continuous group traffic now reuses the cached prefix consistently.

## Putting Cost Controls Together {#cost-levers}

Always-on group operating cost is governed by three mechanisms working together:

1. **Gate unnecessary wakes**: Set high-volume broadcast groups to `mention` (zero-token listening) and active team groups to `smart` (System One F1 = 93), removing ~88% of turns that previously loaded full context only to call `stay_silent`.
2. **Preserve prefix cache on active turns**: Lock the five-layer system prompt, place preferences, context, task hints, and task paths at the message tail, hot-reload `listen.json` outside prompts, normalize `WORKER_CWD`, and rebuild interrupted sessions cleanly from OpenViking.
3. **Reuse task state and separate models by tier**: Keep iterations on the same deliverable inside Task Rounds, and use `/runtime` to pair a fast, lower-cost foreground Router with heavier coding models reserved for background Workers or per-task overrides.

That completes the six-part Design and Implementation series. To run SuperAgent locally, start with [Install and Setup](./02-install.md); to inspect live decision ledgers, gating stats, and OpenViking recall hits, open the local console at `http://127.0.0.1:3737` (see [Operate](./07-operations.md#console)).
