# Local Lark card handlers

Use `card: {"fast_card":"attendance"}` with an authorized send or reply. Each
message has its own participant set. Only the count is displayed. Clicks update
the shared card without a model turn. The stored set contains operator IDs and
has the lifetime of its card registration.

Register trusted code in the registry in `packages/daemon/src/fast-cards.mjs`.
Each plugin has a stable ID, a synchronous initial state factory, an action map
and a renderer returning a shared card. Render controls with callback values
`{handler: id, action: key}`. An optional authorize(context, state) runs before
each action. Context supplies the authenticated actor and owner flag. Treat
option and value as untrusted. Verify permissions for every operation.

Actions mutate JSON state in memory. Keep them free of external side effects.
The delivery ledger binds the handler during send, independently of callback
values. After ingress filtering and deduplication, updates serialize per message.
An edit failure leaves the previous state intact. State persistence and Lark
delivery cannot be atomic across a process crash. Design actions to tolerate
retries. Unknown registered handlers fail closed.
