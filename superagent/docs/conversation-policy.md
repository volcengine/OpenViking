# Conversation policy priority

At runtime, the router, workers, and Ark assemble the system protocols followed
by the active instance Soul. Workers append per-turn standing preferences after
the static prompt so a preference change can reuse the preceding cache prefix.

Setup combines the bundled template and the selected persona into one initial
SOUL.md, then writes it to the instance's existing OpenViking Soul address.
Setup asks before replacing an existing Soul. A package upgrade only changes
what future setups can seed. At runtime there is no automatic merge or fallback
to the bundled template, including when the configured Soul is missing or empty.
The protocol and the pointer to the Soul remain present in that case.

Within system boundaries, the owner's explicit instructions and valid standing
preferences take priority over the Soul. The Soul controls personality, language,
response length, message rhythm, acknowledgements, unsolicited progress updates,
and participation in eligible open group discussions or messages to the whole
group. An owner's standing preferences can only narrow group participation.
The Soul may further restrict authorization and disclosure.

Authenticated identity, actual tool permissions and channel capabilities, privacy
and group participation boundaries, shell search scope, event IDs, delivery
targets and threading, freshness, idempotency, and task protocols remain binding.
A task brief never expands authorization.

## Template map

| Source | Purpose |
|---|---|
| `agent/core.md`, `agent/events.md`, `agent/openviking.md` and connector files | Shared system protocols and capabilities |
| `agent/workers.md`, `agent/worker.md`, scheduler and runtime sections | Task routing, reporting, shell boundaries, and runtime integration |
| `agent/policy-priority.md` | Priority statements before the Role |
| `agent/SOUL.md` and `agent/roles/<preset>.md` | Setup seed with the selected persona and editable habits |

The seed uses HTML comment pairs such as `<!-- soul:worker -->` and
`<!-- /soul -->` to scope behavior to the relevant process, scheduler, or
connector. Text outside these blocks goes to every process. Existing Souls
can use ordinary Markdown. Template comments are omitted from model prompts.

Worker policy projects shared system lines marked `<!-- worker -->`.
Channel draft rules marked `<!-- draft -->` carry channel limits and
rendering requirements into the task brief. They keep Lark text compatible
with its renderer and email drafts editable during approval.

## Acknowledgements and worker drafts

Creating or routing a task is already the decision on its inputs. When the
instance Soul calls for an acknowledgement, send at most one. The bundled Soul
sets a brief acknowledgement after creating or reopening a task. A temporary
OnIt marks work the agent will handle. Unsolicited progress follows the active
Soul.

Workers write user-facing drafts and questions in the Soul's voice and response
budget, including its exceptions for detailed requests and complete deliverables.
Working notes and extra evidence belong in the summary or artifacts. The router
relays each report as one complete delivery with the required target, thread,
decision and task metadata. The first final delivery settles a report, so a partial
burst could leave the rest untracked. Direct router replies can use a burst within
channel rules. Code, tables and formal deliverables stay intact.

Workers still have no Core delivery, notification, timer or memory-write tools.
They report what the router needs to do instead of bypassing their permissions.

## Explicit participation restrictions

`agents[].groupAddressedOnly: true` appears before the Soul and limits group
replies to messages addressed to the agent. When the setting is off, the Soul
may decide whether to take up eligible messages to the whole group and whether
to participate in open group discussions. Authenticated mentions and replies
still determine whom a message is for. The agent leaves others' exchanges
alone, subject to the verified correction exception in the system policy, and
interprets group references using only the same chat or thread. Workers keep
the shared privacy boundary and leave speaking decisions to the router.

## Reloading

The selected `soulUri` is read at daemon start, on `/new`, and before a runtime
switch. An absolute file path must be readable on the host running the daemon.
Editing a local file does not update a Soul stored in OpenViking.

`/new` rebuilds the backend when the Soul text or URI changes. Restart after a
packaged protocol change to ensure the runtime loads the new policy. To change a seeded habit in an existing instance, edit its active Soul.
The assembled policy hash changes with its text, so the new policy does not
reuse an incompatible persisted runtime session.
