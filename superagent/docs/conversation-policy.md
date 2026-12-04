# Conversation policy priority

At runtime, the router and Ark assemble system protocols followed by the active
instance Soul. Ark reuses the shared information and group participation
boundaries without gaining Core tools. Workers assemble a fixed execution policy without loading that
Soul. These are separate responsibilities: the router handles conversations,
routing and delivery; workers execute authorized tasks and report outcomes.
This separation preserves the existing execution, draft, retrieval and writing defaults; it changes their
source and customization boundary, not task routing or delivery mechanisms.
Workers keep the fixed policy separate from per-turn task context. Current
preferences are appended to each turn input, so native resume cannot retain
stale preferences in its cached developer prompt.

System sections are selected when a runtime backend is built, using its runtime,
configured connectors, scheduler and enabled capabilities. These selections are
not repeated for each message. Runtime switches rebuild the applicable policy;
`/new` reloads SOUL and rebuilds the backend when its effective text or URI changes.

The bundled `agent/SOUL.md` contains the default colleague persona and editable
conversation preferences, presented as peer `##` topics. `## Replying` begins
the common preferences; there are no extra conversation-habits or defaults
wrappers. Setup uses it directly for the colleague preset; another preset
replaces the persona while reusing those preferences. The templates describe intent in ordinary language, without tool
names, routing metadata, task roles or delivery parameters. Authenticated identity,
authorization and information boundaries live in the system policy rather than
in the editable SOUL. The historical
`roles/colleague.md` path remains readable for existing local `soulUri` settings;
setup does not use that compatibility copy for the default seed. It resolves the selected
assistant name, then writes plain Markdown to
the instance's existing OpenViking Soul address. Template placeholders and
system projection markers are not stored in the seeded Soul.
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

Chat inputs carry authenticated `chat_type=p2p`, `group` or `doc_comment` when
known; missing or unsupported kinds omit the tag. Router and Worker use this field
instead of guessing from chat IDs or routing notes. Group participation rules
apply to group chats, while document comments keep their shared privacy and
comment-delivery protocol. Worker briefs include authenticated request context
for every round, including recovery from older stored request text. Report origin
lines carry the kind too. This does not change connector events, database schemas,
delivery targets or tool permissions.

## Template map

| Source | Purpose |
|---|---|
| `agent/core.md`, `agent/events.md`, `agent/openviking.md` and connector files | Shared system protocols and capabilities |
| `agent/workers.md`, `agent/worker.md`, scheduler and runtime sections | Task routing, reporting, shell boundaries, and runtime integration |
| `agent/policy-priority.md` | Router priority statements before the Role |
| `agent/SOUL.md` | Complete default colleague Soul with its identity, owner relationship, participation and writing habits |
| `agent/roles/<preset>.md` | Alternative persona used at setup with the common habits from SOUL |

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

The `react_to_message` and `openviking_find` tool descriptions retain their
required working-indicator and memory-first instructions. Reaction-versus-text
style remains in SOUL rather than in the reaction tool description. These are explicit
exceptions to consolidation: removing those preferences from SOUL does not
remove the same instructions from the tool descriptions.

Workers write complete drafts and questions under the fixed `agent/worker.md`
execution, memory, shell, draft and writing rules, with channel requirements from the task
brief. Owner and requester preferences retain their existing work and draft priority;
they cannot override fixed policy or tool permissions. Speaking, acknowledgements,
reactions and participation remain the router's responsibility. Working
notes and extra evidence belong in the summary or artifacts.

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
