# Dynamic memory budgets

The in-process plugins use the host's remaining input capacity to cap automatic
memory recall. This is request-local information, not a persistent configuration
value or a provider billing token count.

| Host | Capacity and usage | Injection boundary |
| --- | --- | --- |
| OpenClaw | `before_prompt_build` context budget and history; context-engine assemble history budget | Cached prompt recall is checked again; assemble subtracts history, pending prompt and profile |
| pi | `getContextUsage()`, selected model and an estimate of current messages and system prompt | Opening, fresh recall and ledger replay share headroom; `context_with_system` checks tagged blocks in the final view |
| OpenCode v2 | Resolved context-hook model limits; estimated system, messages and tool schemas | Recall runs in the context hook; historical and current injection share headroom and retries recheck capacity |
| DSH | `tokenMeter.measure`, selected agent route, `llm.resolveModelInfo`, pending message batch | Startup and pre-step injection check complete DSH plugin messages |

The input ceiling is the smaller of the model's input limit and its full context
window minus output capacity. An input limit does not reserve output twice. When
the host exposes no output capacity, 10% of the full window is reserved. Unknown
capacity preserves configured recall limits; a measured zero skips injection.

The shared recall core sends a `max_tokens` no larger than the configured ceiling
or available headroom, reserving room for the client wrapper. Below the server's
64-token minimum, no recall request is sent. Actor and legacy-peer searches share
the same budget. A server response that exceeds the local estimate is discarded.
Profile, history notes and recall are kept as complete blocks rather than sliced
instructions.

OpenCode keeps the query on the prompt metadata because the selected model is
available later. The shared flow caches its most recent context for provider
retries; each retry checks that context against its current capacity. Reduced
capacity can temporarily omit a cached block without changing stored history.
pi likewise keeps its ledger intact when a block does not fit a request.

These checks are estimates, not a guarantee against provider context overflow.
Where a host has no exact counter, ASCII is estimated at one token per four
characters, CJK at 1.5 tokens per character and supplementary characters at two.
Media payloads, provider framing and tokenizer differences remain limitations.
Other extensions may add context after this plugin's hook. Tool-initiated memory
calls and hook-script hosts without capacity metadata retain their existing limits.
