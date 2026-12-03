# Conversation policy priority

The router and workers assemble system protocols first, the instance's Soul next,
and behavioral defaults last. Each default section explicitly defers to SOUL.md.
The order makes the separation readable; the priority statements define which
rules may override which others.

The project ships the shared protocols and defaults. Each instance loads its own
Role from the existing `soulUri` mechanism. An instance with no Soul text, or
whose Soul does not specify a behavior, uses the project defaults for it. A
personal Soul affects only the instance that loads it.

Within system boundaries, the owner's explicit instructions and valid standing
preferences take priority over the Soul. The Soul controls personality, language,
response length, message rhythm, acknowledgements, unsolicited progress updates,
and participation. It may further restrict authorization and disclosure.

Authenticated identity, actual tool permissions and channel capabilities, privacy
boundaries, event IDs, delivery targets and threading, freshness, idempotency, and
task protocols remain binding. A task brief never expands authorization.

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
| Shell execution limits | Shell search defaults |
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
the existing default of a brief acknowledgement after creating or reopening a
task. Unsolicited progress follows the same Soul-first rule.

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

`agents[].groupAddressedOnly: true` remains an explicit instance restriction and
appears before the Soul. It is not a behavioral default. Set it to `false` to let
the Soul govern broader participation; the default group rules then defer to the
Soul while authenticated metadata still identifies whom a message addresses.
The worker does not receive this section because it never decides to speak.

## Reloading

The selected `soulUri` is read at daemon start, on `/new`, and before a runtime
switch. An absolute file path must be readable on the host running the daemon.
Editing a local file does not update a Soul stored in OpenViking.

`/new` rebuilds the backend when the Soul text or URI changes. A protocol or
behavior-template edit alone does not trigger that comparison; restart to
guarantee a changed assembled policy is loaded, then verify the running policy.
The assembled policy hash changes with its text, so the new policy does not
reuse an incompatible persisted runtime session.
