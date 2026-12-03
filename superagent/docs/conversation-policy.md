# Conversation policy priority

The router and workers assemble system protocols first, the instance's Soul
next, and behavioral defaults after it. Each default section defers to SOUL.md.
The priority statements define which rules may override which others. Workers
append per-turn standing preferences after the static prompt so a preference
change can reuse the preceding cache prefix.

The project ships the shared protocols and defaults. Each instance loads its own
Role from the existing `soulUri` mechanism. An instance with no Soul text, or
whose Soul does not specify a behavior, uses the project defaults for it. A
personal Soul affects only the instance that loads it.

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

| System protocols | Behavioral defaults after the Soul |
|---|---|
| `agent/core.md` | `agent/core-behavior.md` |
| `agent/events.md` | `agent/events-behavior.md` |
| `agent/openviking.md` | `agent/openviking-behavior.md` |
| `agent/meeting-notes.md`, when configured | `agent/meeting-notes-behavior.md` |
| `agent/connectors/<connector>.md` | Optional `agent/connectors/<connector>-behavior.md` |
| `agent/workers.md`, for a workers router | `agent/workers-behavior.md` |
| `agent/worker.md`, for a worker | `agent/worker-behavior.md` |
| Shell search scope and execution limits | Shell tool choice |
| Explicit silence, inbox and TraeX internal completion | `agent/natural-writing.md` |

`agent/policy-priority.md` closes the system section before the Role containing
the Soul. Worker policy projects shared lines marked `<!-- worker -->` from both
system and behavior files; projected behavior gets the same Soul-first preamble.
Channel draft rules marked `<!-- draft -->` carry channel limits and rendering
requirements into the task brief. These rules keep Lark text compatible with
its renderer and email drafts editable during approval.

## Acknowledgements and worker drafts

Creating or routing a task is already the decision on its inputs. When the
instance Soul specifies an acknowledgement preference, use it. Otherwise keep
the existing default of one brief acknowledgement after creating or reopening a
task. A temporary OnIt marks work the agent will handle. Unsolicited progress
follows the same Soul-first rule.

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

`/new` rebuilds the backend when the Soul text or URI changes. A protocol or
behavior-template edit alone does not trigger that comparison; restart to
guarantee a changed assembled policy is loaded, then verify the running policy.
The assembled policy hash changes with its text, so the new policy does not
reuse an incompatible persisted runtime session.
