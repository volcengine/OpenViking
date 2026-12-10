# DSH shared host constraints

Router and Worker sessions continue to share one DSH process. The manager,
channel transport and Core orchestration are unchanged by the Router policy.

In the `workers` scheduler, the Router uses the existing Core
`/v1/router-tool-check` admission endpoint before executing native work tools.
Core remains the authority for the six-call budget and its normal turn reset.
The adapter maps `pwsh`, image reads and background-job queries to the existing
work categories. Core replies, task creation, skill loading and job cancellation
are not charged. Native `write` and `edit` are available to both roles.

The asynchronous `tools/pre-execute` hook requests admission; a final
`tools.guard` denies missing or rejected admission even if a later policy
listener would allow it. An unknown admission response is denied without retry:
it may have already spent one slot. A channel reconnect does not reset the Core
counter. The decision cache lives only until the SDK's final result event.
Worker sessions and legacy/inbox Router operation do not install this policy.

The Router shell plugin subclasses the SDK's public platform sandbox executor.
It forces `onExpiry: kill` and caps the resolved deadline at 30 seconds, including
commands explicitly sent to the background. A shorter requested timeout is
preserved. Worker shell defaults and background promotion remain unchanged.
Common `sleep`, `Start-Sleep` and `Wait-*` commands are rejected before execution,
using the same pattern as Pi. This is a work-allocation policy, not an OS sandbox
or a guarantee against arbitrarily encoded waiting commands.

The process deadline uses the SDK executor's process cleanup contract. A blocked
shared event loop or a broken OS cleanup facility is not a strict wall-clock
guarantee. A whole-host failure still affects all sessions; do not kill the
shared host to enforce an individual command's timeout.

No Core API, scheduler, role authorization or budget implementation is changed.
Worker-only user MCP mounting remains separate from Core bridge permissions.
Team mode remains default-off; this change does not introduce a conversation or
console control for session-level Team selection.

Supported release policy is unchanged: this PR currently accepts DSH 0.2.2-rc.5
only. Alpha versions remain rejected by the existing version gate.
