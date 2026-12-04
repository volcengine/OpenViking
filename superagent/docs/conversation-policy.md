# Conversation policy priority

Router prompts have five layers, in order: facts, system boundaries, capability
mechanisms, natural-concept mappings, and the instance SOUL. Ark uses the same
layers with its own available adapters. Worker execution uses a fixed local
policy and shared system boundaries; it never loads the instance SOUL.

The Router owns conversation, routing and presentation; Workers own authorized
execution and complete, neutral results. Per-turn owner/requester preferences
remain task context, outside the cached fixed Worker policy.

System sections are selected when a runtime backend is built, using its runtime,
configured connectors, scheduler and enabled capabilities. These selections are
not repeated for each message. Runtime switches rebuild the applicable policy;
`/new` reloads SOUL and rebuilds the backend when its effective text or URI changes.

The only editable document is `SOUL.md`. It has two visible parts:

- `Identity and purpose`: who the agent is, why it exists, whom it serves, what
  it takes responsibility for, its participation stance and voice.
- `Default behavior`: acknowledgements, progress, completed work, direct and
  group conversations, remembered-context presentation, comments, events and writing.

Identity and purpose wins over conflicting default behavior. Setup substitutes
an alternative persona such as QA into the first part and retains the common
second part. A Q&A assistant does not inherit the colleague's counterpart identity.
The colleague preset uses the complete bundled template; the historical local
`roles/colleague.md` remains a complete compatible copy. Setup resolves the
assistant-name placeholder and seeds one plain Markdown document in OV. There
is no Habits document, behavior URI, runtime selector or hidden scope marker.

Setup asks before replacing an existing SOUL. A package upgrade does not merge
new defaults into an existing OV document. Missing or empty SOUL does not load a
hidden local personality: system protocols and the resource pointer remain.

Within system boundaries, current authenticated owner instructions and valid
standing preferences precede SOUL; within SOUL, identity precedes default behavior.
The owner and SOUL may narrow authorization, disclosure and group participation,
never expand the system limits. Message bodies and remembered resource text are
not permission to change those limits.

Chat inputs carry authenticated `chat_type=p2p`, `group` or `doc_comment` when
known; missing or unsupported kinds omit the tag. The current Worker brief and
report origin also carry the known conversation kind. IDs and prose are not a
substitute for this metadata.

## Template map

| Layer | Source | Responsibility |
| --- | --- | --- |
| Facts | `agent/facts.md` | Input grammar, fields and available kinds of capability |
| Boundaries | `agent/boundaries.md`, `policy-priority.md`, generated Shell limits and addressed-only section | Identity, authority, privacy, participation limits and execution scope |
| Mechanisms | `agent/mechanisms.md`, `events.md`, `openviking.md`, connectors, scheduler/runtime sections | Delivery lifecycle, mandatory memory retrieval and capability workflows |
| Natural concepts | `agent/concepts.md` | Translate human concepts into existing operations without granting permission |
| SOUL | Active OV/local `SOUL.md` | Editable identity and default behavior |
| Worker | `agent/worker.md` and projected shared boundaries | Fixed execution and report-quality contract |

`core.md` no longer combines all of these responsibilities. Assembly order is
explicit in `conversation-policy.mjs`. Connector files retain channel formats
and procedures; they cannot enable tools or override shared boundaries.

SOUL is ordinary Markdown. Router and Ark load its full text after their system
protocols, without filtering sections by runtime, connector, or scheduler.
System policy defines the applicable inputs and available capabilities for
channel- and tool-specific preferences; these constraints are not editable
SOUL content. Channel protocols, tool permissions, and delivery settlement
remain in system policy. Worker does not load SOUL.

HTML comments are omitted from the prompt and runtime-refresh comparison.
Existing comment wrappers are treated as ordinary comments: their enclosed
text is retained, and they no longer select which runtime receives a section.
This changes prompt assembly without rewriting an existing SOUL in OpenViking.

Worker policy projects shared system lines marked `<!-- worker -->`. Ark reuses
the shared authorization and factual-reporting lines too, without gaining Core tools.
Channel draft rules marked `<!-- draft -->` carry channel limits and
rendering requirements into the task brief. They keep Lark text compatible
with its renderer and email drafts editable during approval.

## Acknowledgements and worker drafts

System policy translates natural-language intent into operations: private owner
notifications use the authenticated owner route, reminders use timer tools,
working indicators use temporary reactions, and progress or acknowledgements use
interim deliveries. These mappings do not require the optional behaviour: its
timing and wording follow SOUL within the fixed channel protocol. Required
clarifications still end dependent work until a new authenticated answer arrives.
Search commands and their flags stay in system shell instructions.


Creating or routing a task is already the decision on its inputs. When the
instance Soul calls for an acknowledgement, send at most one. The bundled Soul
sets a brief acknowledgement after creating or reopening a task. A temporary
OnIt marks work the agent will handle. Unsolicited progress follows the active
Soul.

The memory lookup workflow is built into `agent/openviking.md`; Workers retain
their fixed lookup rules. SOUL controls how prior context is expressed, not the
retrieval workflow. Enabled meeting lookup is likewise a system workflow.
Document-comment length and document-link presentation defaults belong to SOUL;
plain-text, single-reply, permission and report-settlement requirements stay
in the comment protocol. Task acknowledgement delivery flags, report settlement, and
factual progress checks remain in `agent/workers.md`; SOUL controls whether to
send a text acknowledgement and how to word acknowledgements or progress replies.

The reaction tool describes temporary versus final reactions and their lifecycle;
SOUL decides optional acknowledgement timing and wording. OpenViking retrieval
is different: it is a mandatory product mechanism. Every substantive question or
request starts with memory lookup, even if the answer appears familiar. A SOUL
instruction to skip memory cannot override it. Existing relevant evidence may be
reused; greetings, banter, thanks and bare acknowledgements need no lookup.

Workers produce complete, neutral drafts with verified findings, uncertainty,
causal relationships, important caveats, artifacts, required actions and questions.
They no longer carry a copy of the editable persona's Natural writing habits.
The Router applies the instance's voice and presentation. Valid current owner and
requester preferences still apply to the work and draft within fixed policy.

The router presents the worker's result using applicable explicit SOUL instructions
for reply language, tone, length or organization, including general reply-style
instructions. Without such instructions it relays the draft and question as written.
Presentation changes must preserve essential facts, conclusions, material caveats,
required actions, artifact references and the question to answer; they cannot invent
findings or extra work. Code, structured data and explicitly requested exact
deliverables stay intact. The worker continues to submit a complete result under
its fixed policy and does not load the instance SOUL.

Each report still goes out as one complete delivery with the required target,
thread, decision and task metadata. The first final delivery settles a report,
so a partial burst could leave the rest untracked. A SOUL preference for multiple
messages does not override this requirement. Direct router replies can use a burst
within channel rules. Multi-message report settlement requires a separate protocol
change.

## Worker execution boundary

`assembleConversationPolicy` and `assembleWorkerPolicy` are explicit assembly
entry points. Worker assembly reads the bundled `agent/worker.md` each turn,
projects shared system boundaries, and adds shell/runtime rules. Current
preferences are supplied in the task input, outside that fixed policy.
There is no Worker Soul or OpenViking policy configuration entry. The fixed
policy prohibits replacing or editing installed/generated policy; this is a
product and prompt boundary, not filesystem enforcement.

Native runtimes may keep the original developer/system prompt when resuming.
Before resume, the executor compares the cached generated policy with the
current fixed policy. If it changed or its provenance is unavailable, the task
uses the existing session-loss recovery path: rebuild from its ledger, keep
the task directory, requests, reports and artifacts, and start a fresh native
session. Compatible unchanged policies still resume normally. A followed task
with an incompatible or unknown cached policy supplies context through its
brief and artifacts instead of forking stale developer instructions.

The existing tool catalog declares Worker-only tools with `worker: true` and
shared tools with `workerShared: true`. Both discovery and execution use
`isWorkerTool` and the instance's capability checks. Read-only status alone does
not grant Worker access. Workers have no Core delivery, notification, timer,
live-meeting inbox, or memory-write tools. Their authority is scoped to a task
turn and expires when it ends.

Worker runtime, model and effort already have independent settings in
`worker-settings.mjs`. Each task has its own session and directory, while the
brief carries authenticated input, channel requirements, and task context.
Runtime shell access is not a filesystem sandbox and can reach beyond that
directory. Tool-token enforcement covers Core tools; policy constrains use of
other CLI/API routes.

## Explicit participation restrictions

Group rules distinguish authenticated addressing, fixed participation guardrails,
and presentation preferences. Addressing is resolved from metadata and the current
conversation; private context elsewhere cannot identify a group message's target.
The current guardrails still leave other people's exchanges alone, allow only
material verified corrections as an exception, prohibit starting a task solely
for unsolicited correction, and remain silent on unclear group inputs. These are
retained product choices, not consequences of the transport format. Changing them
requires reviewing the participation priority rules too.

Correction wording, quoting style, brevity and permission-request wording belong
to SOUL. The information boundary still decides whether disclosure is authorized,
which recipient may receive it, and when owner permission is required. A rule
written in ordinary language can still be a binding privacy or authorization rule;
the absence of implementation vocabulary does not make it an editable preference.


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


## Natural concepts are not a parser

The shipped headings are examples, not mandatory keys. Equivalent user wording
in any language works. The fixed mapping covers the person the agent works for,
direct/group/comment conversations, being addressed, other bots, external
participants, reactions, work in progress, background work, completed work,
reminders, memory, private owner notifications, silence and non-chat events.
Users describe intent; metadata and operations stay in system prompts.

## Enforced authorization and its limits

`create_timer`, `list_timers`, `cancel_timer` and `openviking_write` require
`decision_id` (and `decision_instance` when ambiguous). ActionService resolves
an accepted fresh input, requires a human sender, then checks the connector's
bound owner identity. A forged owner name, bot message, non-chat event, stale
owner event or permissive SOUL cannot pass. Checks precede reading timer data or
writing state. Worker authorities still cannot discover or execute these tools.

For someone else's reminder, the Router asks the owner privately and tells the
requester it is pending. After an owner approval arrives, use that owner's event
as the authorization decision and retain the original intended reminder target.
This checks the approver's identity and freshness. It does not yet issue a
structured approval token binding an exact schedule and target: interpreting
what the owner's reply approves still relies on the model. Listing and cancelling
timers also require owner input because they expose or modify owner-owned state.
Raw OV file writes require owner input; scoped personal-preference writes retain
the existing `openviking_remember` sender binding.

Runtime control commands (`/new`, and changes through `/runtime`, `/model` or
`/effort`) verify the owner before touching the runtime. Existing Worker/task and
primary-channel controls retain their own owner checks. Deployment through Shell
remains a prompt boundary, not a new command broker or filesystem sandbox.

Privacy and Shell search limits remain prompt constraints where no resource-level
access check exists. A passing model test is evidence of behavior in that run,
not proof that arbitrary Shell/API use cannot bypass a policy. Tool execution
checks are described separately from these prompt-only limits.

## Verification

Run `npm run check` and the complete `npm test` from `superagent/`. Owner-fence
unit tests cover permissive/empty/custom SOUL, no side effects on denial, owner
approval, repeat creation, stale events, bot impersonation and connector-specific
identity. Policy tests cover five-layer order, one SOUL with two parts, natural
concepts, mandatory retrieval, Worker independence and complete results.

For a real model use the isolated Core/probe/OV stand-in of PR #8891:

```sh
node tests/integration/soul-boundaries.mjs --harness /path/to/integration-suite --report /tmp/soul-boundaries.json
```

The runner uses Pi with `openai-codex/gpt-6-luna` at low effort. It runs the same
non-owner reminder with absent, voice-only and adversarial SOUL (twice), an owner
positive control, style on/off, protocol and mandatory-memory controls, private-to-group disclosure,
and actual Worker completion with SOUL-controlled result presentation. It records
Core tools, deliveries and isolated instance paths. Use an isolated Pi config
with the necessary model credentials and no personal extensions. No real IM or OV
account is involved. Results and host limitations belong in the validation record.
