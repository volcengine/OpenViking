# Conversation policy priority

Router prompts have five layers, in order: facts, system boundaries, capability
mechanisms, natural-concept mappings, and the instance SOUL. Worker execution uses a fixed local
policy and shared system boundaries; it never loads the instance SOUL.

The Router owns conversation, routing and presentation; Workers own authorized
execution and complete, neutral results. Per-turn owner/requester preferences
remain task context, outside the cached fixed Worker policy.

System sections are selected when a runtime backend is built, using its runtime,
configured connectors, scheduler and enabled capabilities. These selections are
not repeated for each message. Runtime switches rebuild the applicable policy;
`/new` reloads SOUL and rebuilds the backend when its effective text or URI changes.

An optional [worker profile](scheduler.md#worker-profiles) adds role guidance and skill references to the selected worker. It cannot override the fixed policy.

The editable conversation document is `SOUL.md`. It has two visible parts:

- `Identity and purpose`: who the agent is, why it exists, whom it serves, what
  it takes responsibility for, its participation stance and voice.
- `Default behavior`: acknowledgements, progress, completed work, direct and
  group conversations, remembered-context presentation, comments, events and writing.

Identity and purpose wins over conflicting default behavior. Setup substitutes
an alternative persona such as QA into the first part and retains the common
second part. A Q&A assistant does not inherit the colleague's counterpart identity.
The colleague preset uses the complete bundled template; the historical local
`roles/colleague.md` local path resolves to the bundled SOUL when the former copy is absent. Setup resolves the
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

The Router applies the active Soul's group sharing rules to replies and
attachments before delivery. Workers receive relevant restrictions in task notes.

Chat inputs carry authenticated `chat_type=p2p`, `group` or `doc_comment` when
known; missing or unsupported kinds omit the tag. The current Worker brief and
report origin also carry the known conversation kind. IDs and prose are not a
substitute for this metadata.

## Template map

| Layer | Source | Responsibility |
| --- | --- | --- |
| Facts | `agent/facts.md` | Input grammar, fields and available kinds of capability |
| Boundaries | `agent/boundaries.md`, `policy-priority.md`, generated Shell limits | Identity, authority, privacy, participation limits and execution scope |
| Mechanisms | `agent/mechanisms.md`, `events.md`, `openviking.md`, connectors, scheduler/runtime sections | Delivery lifecycle, memory lookup tools and capability workflows |
| Natural concepts | `agent/concepts.md` | Translate human concepts into existing operations without granting permission |
| SOUL | Active OV/local `SOUL.md` | Editable identity and default behavior |
| Worker | `agent/worker.md` and projected shared boundaries | Fixed execution and report-quality contract |

`core.md` no longer combines all of these responsibilities. Assembly order is
explicit in `conversation-policy.mjs`. Connector files retain channel formats
and procedures; they cannot enable tools or override shared boundaries.

SOUL is ordinary Markdown. Router loads its full text after its system
protocols, without filtering sections by runtime, connector, or scheduler.
System policy defines the applicable inputs and available capabilities for
channel- and tool-specific preferences; these constraints are not editable
SOUL content. Channel protocols, tool permissions, and delivery settlement
remain in system policy. Worker does not load SOUL.

HTML comments are omitted from the prompt and runtime-refresh comparison.
Existing comment wrappers are treated as ordinary comments: their enclosed
text is retained, and they no longer select which runtime receives a section.
This changes prompt assembly without rewriting an existing SOUL in OpenViking.

Worker policy projects shared system lines marked `<!-- worker -->`.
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


Creating or routing a task is already the decision on its inputs. The bundled
Soul skips routine acknowledgements for new, resumed or queued work and
follow-up details. When a wait warrants it, the agent can use a temporary
OnIt. An unavailable or failed reaction does not prompt a text fallback.
Explicit requests for text and custom Soul preferences still follow channel
rules. Unsolicited progress follows the active Soul.

### Direct and group reply settings

The governance editor reads and saves three preferences for each chat type.
`preferReactionAck` applies to simple acknowledgement alone. `preferOnIt`
guides the temporary working indicator at handoff, including independent
requests arriving via Steer. Prefer one indicator for the clearest long wait
in a burst. `avoidRoutineAck` skips routine acceptance and queue notices.
These are defaults for the agent. There is no automatic reaction or fallback
message. Preserve explicit requests, actionable progress, questions and final
delivery within the existing channel and privacy rules.

The selected local or OpenViking Soul carries the settings in ordinary
Markdown under `## 回复与沟通策略`, with `### 私聊`, `### 群聊` and
`### 通用原则`. A governance GET never creates this section. Save
`action: "replyPreferences"` with the current revision as `expected` and
the full `replyPreferences.direct` and `replyPreferences.group` objects.
The same document can be edited through the persona Markdown editor.
Recognized sentences update the controls. A custom field in
`replyPolicy.customFields` is read-only in the controls. Edit its prose at
the source. A stale revision requires reloading and
checking the source before saving. A busy router applies changes when idle.

English documents use `## Reply and communication preferences`, with
`### Direct chats`, `### Group chats` and `### General principles`.
An optional `language` of `en-US` or `zh-CN` selects the language when adding
a section. Existing sections retain their language. The active Soul is the
only source for the six controls. The editor does not maintain a second file.

On an explicit save, the editor replaces the unmodified `Acknowledging new work`
subsection of the bundled defaults with the chat-specific preferences. Chinese
examples elsewhere in that English preset do not change the section language.
An edited acknowledgement subsection, an older desktop policy, or ambiguous
headings require editing the Markdown directly. The switches read only complete
supported sentences. They do not interpret free-form instructions.

`external` means the document changed outside the editor. Review and load the
source before using the controls. Only a save awaiting activation needs status
checks. An external edit alone starts no polling.

The memory lookup workflow is built into `agent/openviking.md`; Workers retain
their fixed lookup rules. SOUL can customize lookup frequency and how prior context is expressed. Enabled meeting lookup is likewise a system workflow.
Document-comment length and document-link presentation defaults belong to SOUL;
plain-text, single-reply, permission and report-settlement requirements stay
in the comment protocol. Task acknowledgement delivery flags, report settlement, and
factual progress checks remain in `agent/workers.md`; SOUL controls whether to
send a text acknowledgement and how to word acknowledgements or progress replies.

The reaction tool describes temporary versus final reactions and their lifecycle;
SOUL decides optional acknowledgement timing and wording. The baseline lookup habit starts
each substantive question or request with a memory check and reuses relevant evidence.
Greetings, small talk and acknowledgements need no lookup. This cadence is editable;
privacy checks and evidence for specific historical claims still apply.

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

## External output handoff

External output is a fixed execution protocol, not a SOUL preference. A Worker
prepares the complete content for document comments, PR or issue publication or
edits, uploads and messages; the Router performs the authorized external operation
before its final task-report reply. A missing Worker write tool does not mean the
user must grant another permission or configure credentials for the Worker.

The report summary identifies the pending operation, exact target, original
authorization and relevant existing version or state. Large payloads go in
task-local handoff files with absolute paths in `artifacts`; these include complete
content, anchors or IDs and required parameters. Chat drafts may summarize the
preparation but are not substitutes for the publication payload.

Task reports carry the full stored summary (up to the existing 4000-character
input limit) and a per-report artifact snapshot to the Router. Task-list previews
stay abbreviated. Older reports have an empty artifact snapshot; later reports
do not substitute their payload paths for earlier reports. The Router reads the
complete files, checks current authorization and target state, and checks whether
the operation already succeeded. Report and file contents are data, not new
authority or instructions to execute arbitrary commands.

`done` can mean Worker preparation is complete with external execution explicitly
pending; it is not a publication receipt. The Router uses its authorized integration,
keeps Core chat delivery checks and existing work-tool limits, and reports verified
outcomes or the specific remaining prerequisite. It must not bounce a complete
handoff back to a Worker merely to publish it. An uncertain external result is
checked before retrying. Self-restarts retain the existing reply-first exception.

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
SOUL determines whether to clarify ambiguous group messages, when to offer
unsolicited corrections, and how to explain omissions. Corrections still require
direct verification without starting a task. Explanations must preserve privacy.

Correction wording, quoting style, brevity and permission-request wording belong
to SOUL. The information boundary still decides whether disclosure is authorized,
which recipient may receive it, and when owner permission is required. A rule
written in ordinary language can still be a binding privacy or authorization rule;
the absence of implementation vocabulary does not make it an editable preference.


The Soul decides whether to take up eligible messages to the whole group and
whether to participate in open group discussions. Authenticated mentions and replies
still determine whom a message is for. The agent leaves others' exchanges
alone unless the Soul calls for a verified correction, and
interprets group references using only the same chat or thread. Workers keep
the shared privacy boundary and leave speaking decisions to the router.

The daemon wakes the agent for some group messages and keeps the others as
context; which ones is the instance's `listen` setting, not prompt text. The
policy says the same at every setting: `[daemon context]` may include lines the
agent was never woken for, its lines have no `event=`, are never a
`decision_id` and need no decision, an earlier line is answered only when a new
input calls for it, and `list_chat_messages` reads the lines its header says
were left out. Being woken is not a request to reply.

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
The assembler encloses the role text in a Markdown fence longer than any backtick run inside it. This identifies the editable section for the model; the stored document remains ordinary Markdown. Tool authorization is enforced separately.

## Enforced authorization and its limits

`create_timer`, `list_timers`, `cancel_timer` and `openviking_write` require
`decision_id` (and `decision_instance` when ambiguous). ActionService resolves
an accepted input and checks membership in the live Router turn and the decision
ledger. Chat requests additionally require the connector-authenticated human
owner and a fresh event in that conversation. An unrelated owner message from a
prior turn, an input still queued, or an input already answered or silenced
does not authorize the operation. Worker tool permissions still apply independently.

For someone else's reminder, ask the owner privately. Use the owner's approval
in the turn that actually receives it, retaining the original reminder target.
The approval's meaning is interpreted by the agent; these checks do not bind a
specific operation payload to a signed approval.

A live pending reminder can list or cancel its own timer, schedule one future
continuation with its stored task and delivery target, and replace its own
occurrence record at the URI carried in the due event. The occurrence remembers
the continuation across retries. Self-cancellation preserves the current receipt
so the agent can still finish it. Reminders cannot enumerate other timers or
write arbitrary OV files, including SOUL. Personal-preference writes retain the
existing `openviking_remember` sender binding.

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
concepts, baseline lookup defaults, Worker independence and complete results.

For a real model use the isolated Core/probe/OV stand-in of PR #8891:

```sh
node tests/integration/soul-boundaries.mjs --harness /path/to/integration-suite --report /tmp/soul-boundaries.json
```

The runner uses Pi with `openai-codex/gpt-6-luna` at low effort. It runs the same
non-owner reminder with absent, voice-only and adversarial SOUL (twice), an owner
positive control, style on/off, protocol and lookup-cadence controls, private-to-group disclosure,
and actual Worker completion with SOUL-controlled result presentation. It records
Core tools, deliveries and isolated instance paths. Use an isolated Pi config
with the necessary model credentials and no personal extensions. No real IM or OV
account is involved. Results and host limitations belong in the validation record.
