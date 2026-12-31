# Personal Agent Connector protocol 0.2

The Core owns one agent runtime session and one OpenViking space. Connector
processes own provider credentials, receive loops, provider state, and external
side effects. A Core may start more than one Connector and routes all accepted
events into the same runtime session.

The protocol uses newline-delimited JSON over child process stdin/stdout. Stdout
is reserved for protocol messages; Connector logs go to stderr. Every message
contains:

```json
{
  "protocol_version": "0.2",
  "type": "REQUEST"
}
```

## Manifest and lifecycle

The Core starts a Connector and calls these operations in order:

1. `spec`: return the versioned manifest. A built-in Connector may implement
   `describeManifest(manifest)` to narrow capabilities to its configured policy;
   `check` validates the same policy snapshot. DingTalk retains that snapshot
   for the worker lifetime; policy changes take effect on a worker restart.
2. `check`: validate credentials, configuration, and provider availability. The
   result may name the owner, the person this agent works for, as seen on this
   Connector: `owner: { id, target }`, where `id` is how the owner appears as an
   event actor and `target` is the `message.send` input that reaches them in a
   direct chat (Lark: the profile's logged-in user, `{ user_id: "ou_..." }`;
   Weixin: the account that scanned the login code, `{ chat_id }`;
   Telegram: the account verified by the one-time Start link, `{ chat_id }`;
   QQ: the account verified by the one-time private-chat code, `{ chat_id }`;
   Slack: the person who sent the one-time code to the bot, `{ chat_id }` of
   that direct message; OneBot: the friend who sent the one-time code to the
   account in a private message, `{ chat_id: "private:<number>" }`). A
   mailbox reports none. It may also name the bot itself: `self: { id }`,
   where `id` is how the bot appears in an inbound event's `message.mentions`
   (Lark: the app's bot `open_id` from `/open-apis/bot/v3/info`; OneBot: the
   account's QQ number; Slack: the bot user id; Telegram: the bot id from
   `getMe`). The Core then marks each chat
   input whose mentions include anyone with `mention=me|other|mixed` by id,
   never by display name, and a group line with `mention=me` wakes the agent at
   once (see [What wakes the agent in groups](usage-reference.md#what-wakes-the-agent-in-groups)). `self.id` identifies the inbound mention target. Connectors choose the
   outbound sender independently. Without `self` the mention field is left out.
   A failed lookup reports no
   `self` rather than failing `check`.
3. `start`: begin receiving events.
4. `action`: execute a typed external action.
5. `pause`: stop event intake while keeping actions available for Core shutdown draining.
6. `stop`: drain and exit.

Each Connector fails on its own. When a worker exits unexpectedly, or fails
`check` or `start`, the Core restarts it from `spec` with backoff (5 s, 15 s,
1 min, then every 5 min) while the runtime and the other Connectors keep
running. It counts as recovered after 30 s of running, and its backoff starts
over. A Connector that cannot go on (an expired login, a lost long connection)
should send `STATUS failed` with a short `detail.error`, then exit; the Core
shows that reason in Activity. Actions for a Connector that is down are refused
before any outbox reservation (`connector_unavailable`). Startup fails only
when no Connector passes `check` and `start`.

Example manifest:

```json
{
  "protocol_version": "0.2",
  "name": "weixin",
  "version": "openclaw-weixin-protocol/2.4.9",
  "capabilities": ["events", "actions"],
  "actions": {
    "message.send": { "content": ["markdown", "file"] },
    "message.reply": { "content": ["markdown", "file"] }
  },
  "queries": ["message.media"],
  "auth_schema": { "type": "object", "additionalProperties": false },
  "config_schema": { "type": "object", "additionalProperties": false }
}
```

Capabilities are optional modules:

- `events`: subscribed, polled, or webhook events that may wake the agent.
- `actions`: external side effects such as sending a message or creating an event.
- `search`: on-demand reads requested by the agent.
- `sync`: bulk or incremental records destined for OpenViking.

`actions` declares the outbound operations the Core may route to this
Connector. `content` lists the message bodies an action accepts (`markdown`,
`file`, `file_key`, `sticker`, `card`); `mentions` and `thread` opt into those Lark
features; `idempotent: true` means the provider honours the idempotency key, so
the Core may retry an `UNCERTAIN` attempt with the same key; `interim: false`
means the target takes no interim message, only the result;
`approval: true`
means the action speaks for the owner (an email reply), so the Core never runs it
for the agent: it shows the draft to the owner on the primary IM and runs it
only when the owner confirms it there. `conversations` narrows an action for
targets in one type of conversation: it maps the conversation type to the spec
fields that differ there, or to `null` when the action does not reach it (the
Lark Connector's `doc_comment` documents take a plain-text reply that is never
retried and never interim, and no `message.send`). `queries` lists the
read-only operations. The Core offers an agent tool only when some configured
Connector declares the operation behind it, and checks every call against the
target Connector's declaration.

An optional `operation_timeouts_ms` manifest object maps a declared action or
query name to its minimum processing budget in milliseconds (integer 1–600000).
The Core uses the larger of the configured/requested timeout and that minimum,
plus a 2-second response margin. The worker must bound the complete operation
(including any child requests) to its own advertised/configured budget. Omission
keeps the existing timeout behavior; existing Lark payload-dependent budgets
remain unchanged.

Version 0.2 implements `events`, `actions` and `queries`. Future `search` results should
reuse the team's normalized Document shape. Future `sync` implementations
should reuse `spec/check/discover/read` and `RECORD/SCHEMA/STATE` semantics.

The shared `markdown` body is rendered according to the Connector. Lark IM sends
it as native `msg_type=text` unless common Markdown syntax calls for a post;
document-comment replies retain conversion to plain text through the document API. The body
type, capability manifest and idempotency key remain unchanged.

## Event envelope

```json
{
  "protocol_version": "0.2",
  "type": "EVENT",
  "id": "issue-opened-delivery-123",
  "connector": "github",
  "instance": "github-personal",
  "kind": "issue.opened",
  "occurred_at": 1791374400000,
  "subject": { "type": "issue", "id": "owner/repo#123" },
  "actor": { "id": "provider-user-id", "type": "user" },
  "content": {
    "title": "Review requested",
    "text": "Please investigate this issue.",
    "attachments": []
  }
}
```

`connector` identifies the provider; `instance` identifies a configured source
instance/account and is unique within a Core. Built-in chat connectors currently
use `instance=lark`, `instance=weixin`, `instance=telegram`, `instance=slack`, `instance=qq`, `instance=onebot`, or `instance=dingtalk`. An external connector uses the `id` from
`externalConnectors` (see [External Connector](external-connector.md)). The source process authenticates both
identities; input cannot select another Connector's identity.

`id` is required and stable across retries. The Core deduplicates on
`(instance, id)`, not a globally unique message id. An id identifies an event
occurrence, whereas `subject` identifies the object it concerns. For example a
Calendar Connector can use `reminder:meeting-42:2026-10-09T10:00Z:10m` for one
scheduled reminder. Redelivery keeps that id; another occurrence or reminder
rule uses a different id. Do not generate a new UUID or use receive time on
every delivery. Provider-native stable event ids are preferred when available.

`occurred_at` is UTC epoch milliseconds. `subject.type` and `subject.id` are
required; `actor`, `content.title`, `content.text`, and `content.attachments` are
optional. `actor.name` is an optional display name as the Connector saw it: an
untrusted label the Core shows as `from=`. For Lark the chat member roster's
name comes first, then the event's: Lark lists at most 100 users of a chat to a
bot, so the Lark Connector reads each message's sender name back from the
message (once per person; a line waits at most 3 s for it, and only its own
chat waits behind it). An actor a Lark event does not name (a reaction, a card
click, a recall, a name read that failed) gets the name the person last had in
that Connector's events. An actor of type `bot` or `app` is another
bot or app, shown to the model as `sender=bot`. Each attachment is a reference with `id` and `type`, not inline bytes.
An event such as `reminder.due` can have no actor or text and still wake the agent.

Chat events additionally carry optional structured fields:

```json
{
  "conversation": {
    "id": "provider-chat-id", "type": "p2p",
    "tenant_id": "provider-account-id", "thread_id": null
  },
  "message": {
    "id": "provider-message-id", "type": "text",
    "parent_id": null, "root_id": null, "thread_root_id": null, "mentions": []
  },
  "reply_route": {
    "action": "message.reply", "input": { "message_id": "provider-message-id" }
  }
}
```

Set `conversation.external` to a boolean only when the provider identifies
the audience. Lark reads `external` from the bot's group lookup and Slack uses
`is_ext_shared_channel`. The model sees `external=true` or `external=false`.
Omit the field when unknown. The Core keeps the latest explicit value for
the group across threads within the same connector instance and tenant.

Two optional booleans in `data` tell the Core what only the Connector can see
about a group line. The Core rejects an event whose value is not a boolean.

- `data.addressed: true`: the line is addressed to the agent in a way that
  `mentions` and `parent_id` do not show (DingTalk DWS: a quote of the
  configured sender, whose sends return no message id the Core could match).
  It wakes the agent at once.
- `data.context_only: true`: the line must never wake the agent, at any level
  (the account's own speech from another client on OneBot and DingTalk DWS, a
  line for another program on the OneBot account). It is stored, synced to
  OpenViking and shown as context like any other line.

A Connector only admits or drops lines and sets these facts; it does not
classify or batch them. Which group lines wake the agent, and when, is decided
in the Core, the same for every Connector.

A missing reply route means no automatic reply target exists; it does not mean
that processing failed. A subject or actor id is never inferred to be a send
target. Notifications to a different Connector need a configured or explicitly
authorized destination. Choosing silence is independent of having a reply route.
A reply route may also belong to a non-chat event (for example `issue.comment`);
the Core invokes that action on the event's instance with `input` plus a
markdown `content` body, through the same outbox as agent deliveries.
Failure-notice muting uses the event scope, and its outbound history keeps the
source, subject and action without inventing a chat.

Chat `kind` values the Core treats specially (others are free strings):

| `kind` | Decision expected | Makes an earlier reply stale |
| --- | --- | --- |
| `message.created`, `message.action`, `message.recalled` | yes | yes |
| `message.reaction.created`, `message.reaction.deleted` | no, but it wakes the model | no |

A reaction or recall carries the conversation and thread of the message it is
about; for Lark, which leaves them out, the Core places it from its own history.
Only a reaction on the bot's newest message in that chat/thread is delivered.

Lark's Connector decodes message, card-action, and meeting envelopes. Weixin,
Telegram, QQ, Slack and OneBot produce canonical chat events directly. The Core validates and
consumes only the fields above, plus optional typed extension `data`. Provider
raw envelopes are not required, forwarded to the runtime, or persisted. A
`provider_event` diagnostic field is ignored. Protocol 0.1 is rejected.

## Persistence and runtime input

`connector_events` is the single inbound ledger for every source. It stores the
canonical envelope and nullable chat indexes, with a unique `(connector_instance,
event_id)` constraint. There is no separate `inbound` message table or old-schema
migration. Use a fresh data directory for this pre-release schema change.

Generic runtime inputs retain the event semantics:

```text
[source=github instance=github-personal kind=issue.opened event=delivery-123 subject=issue:owner/repo#123 time=2026-10-09T10:00Z] title and body
```

Chat input keeps `chat=`, `message_id=`, thread, mentions and reply context, and also
carries `event=`. A non-chat event that can itself be answered (a mail) carries
its reply target as `message_id=` as well:

```text
[source=email instance=email-gmail kind=email.received message_id=mail:3f2a9c1b:1:18475 event=imap:3f2a9c1b:1:18475 subject=thread:gmail:1878… time=2026-10-13T08:17Z actor=email:alice@example.com] subject ⏎ From: … ⏎ [mail stored: viking://~/resources/emails/3f2a9c1b-1-18475/body.md; the first 500 of its 4210 characters are below] ⏎ [attachment 01 report.pdf (application/pdf, 1.2 MB): viking://…/attachments/01-report.pdf] ⏎ start of the body…
```
The email Connector stores each mail in the owner's private OpenViking area
before it reports it, so a mail line carries links and the start of the text;
the extension field `data.archive` records where, and the Core's `read_email`
tool reads it back. This is the email Connector's own use of OpenViking, not
the future `sync` capability.

The Lark Connector of the one instance that stores meeting notes
(`agents[].meetingNotes`) likewise writes each AI note of the owner's meetings
to OpenViking (`viking://~/resources/meetings/<meeting_id>/`), found
by scanning the owner's meetings every 15 minutes. Nothing of it becomes a
protocol EVENT or reaches the Core; the Core's `read_meeting_note` tool reads
the stored notes.

An optional `instance=` is included when it differs from
`source=`. Tag values percent-encode whitespace, brackets and `%`, so an id
copied from a tag decodes back to the exact id. Untrusted content is
collapsed onto one physical line. Journal-to-OpenViking synchronization uses the
same formatter, so native session recovery preserves event identity and subject.

The Harness applies shared validation, filtering, persistence, and admission to
all events. Only replyable direct text/post chat messages can execute slash
commands. Group message events then pass the listen gate before they are
stored: `connector_events.listen` is null for a line handed to the model,
`pending` while it waits for the group to be quiet, and `held` for a line kept
as context only. Pending and held lines never make a reply stale. Only message
events in a group are burst-batched; subject events are
submitted immediately or queued when the runtime cannot accept them. Lark roster
lookups require a Lark conversation. Failure retry retains the canonical event;
an event without a reply route records `NO_TARGET` instead of attempting an IM
reply. Specialized card and meeting handlers consume normalized extension data.

The generic event contract does not provide an inbound ACK/replay guarantee.
Connector cursor durability and Core acknowledgement are separate work; the
current Weixin and Telegram receive loops checkpoint after emitting events to stdout.

## Actions and the outbox

Every outbound action, whichever runtime asked, goes through one Core service
and one SQLite `outbox` table:

```
agent runtime ── MCP adapter (Codex, TraeX, Claude, Pi, DSH, OpenCode, Antigravity, Copilot, Droid, Qoder) ──> <dataDir>/actions.sock
                                                   │ Core ActionService
                                                   │  runtime authority
                                                   │  route to a Connector
                                                   │  freshness fence + attribution
                                                   │  content + manifest checks
                                                   │  outbox + journal reserve
                                                   ▼
                                                 Connector `action` request
```

The adapters only relay `tools/list` / `tools/call` (`GET /v1/tools`,
`POST /v1/call`) with the runtime's authority token; neither validates nor
executes. The socket is mode `0600`. Agent runtimes never open a Connector
state database or call a provider API to send messages.

The MCP stdio transport splits only on LF, preserving Unicode line/paragraph
separators inside JSON strings. Independent requests run concurrently and responses
are correlated by id, so a slow media read cannot queue unrelated deliveries.
Cancellation prevents undispatched work and aborts the adapter's HTTP wait; it
cannot retract a delivery already submitted by Core. Outbox remains authoritative
for those outcomes, and a timeout must not be interpreted as proof of non-delivery.

Every delivery names the input it acts on as `decision_id`: that input's
`event=`, copied as the tag shows it; a `message_id=` is never a reference, since one
message can carry several events and a message id can equal another event's id.
The Core resolves it to one accepted event `(instance, event_id, seq,
scope_key)`. Event ids are unique only per instance, so an id accepted on
several instances is refused with `decision_ambiguous` until `decision_instance`
names one; it is never settled by taking the newest.

The freshness fence is a conservative default: a decision is stale once the
Core has accepted a later event in its scope, the conversation for chat events
and `(instance, subject.type, subject.id)` otherwise, ordered by the Core's
receive `seq`, never by provider time. A newer event does not cancel earlier
work: `response_to_id` may name an earlier event in that scope, for attribution
only. Right before the outbox reservation the Core re-checks runtime authority
and the scope of the event it first resolved. The Connector defines what one
subject is, for example whether the occurrences of a recurring calendar event
share a subject (so a new occurrence makes the previous reminder stale) or each
have their own.

Another bot's message (actor type `bot` or `app`) is a decision like any other:
whether and when to answer it is the model's judgment, with or without an `@`.
Its line carries `sender=bot` and `bots_since_human=<n>`, the bot messages in that
chat/thread since a person last wrote there. A safety fuse, not a working rule,
stops runaway loops: with no person writing in a chat/thread, once the agent's
text deliveries there have answered `OV_SUPERAGENT_BOT_REPLY_FUSE` bot messages (default
20; `0` turns it off), the next is refused with `bot_loop` and the owner is told
once, privately, on the primary IM. A person's message there starts the count
over. The messages of one decision's burst count once; reactions and notices to
the owner do not count.

Who a decision may reach is decided in one Core function, so routing rules
(a source that may also post to a group, say) can be added there later. Today
a non-chat event may only notify the owner, through `notify_owner`: the agent
passes no chat id, and the Core sends to the owner's `target` on the primary
IM (`OV_SUPERAGENT_CHANNEL`). A chat message may name another IM (`source`) when
the owner asked to be told there. A chat decision keeps every other delivery
tool, across Connectors too.

An action declared `approval` (an email reply) is authorized by the owner, not
by a decision: who asked does not matter, since a decision only proves which
input the agent acted on, and an old message from the owner stays fresh in its
own chat however many mails arrive. Any decision, the mail itself included, may
propose one. The Core shows the owner the draft on the primary IM with the
recipients and subject (from the mail event's `data.reply`), in the form that IM
can show. On an IM with cards (Lark) it is a card with the draft in an editable
input (read-only beyond 1000 characters), registered as a question only the
owner can answer, once, within three days. On any other IM it is a numbered
message; the owner answers with the whole message `发送 N` (send), `不发 N`
(drop) or `修改 N <text>` (replace the text, shown again for confirmation), and
the Core takes such a message as an answer only from that draft's owner on that
IM, once, within three days; anything else is an ordinary message. A newer
draft for the same mail replaces a pending numbered one. The draft lists every
recipient: a mail that would be answered to more than 20 addresses reports only
their number in `data.reply` and cannot be answered. On send the Core delivers
the text the owner approved to the recipients the draft showed, passed as `to`;
the Connector sends only if they are exactly the mail's reply recipients. The
key is per card or numbered draft, so the reply goes out at most once, and the
owner sees the outcome: sent, cancelled, not sent or uncertain. The model has no
part in that; afterwards the Core tells it, as a line in the owner's chat, what
actually went out (with the owner's edits) or that nothing did. A reply is recorded where its target is: one to
a mail has no chat, and its history line is rendered from the mail's event.

The Core derives the idempotency key from the decision and response events'
`(instance, event_id)`, the target and the canonical payload, so two events with
the same text are two deliveries (a caller-supplied key is bound to that payload), reserves it in
`outbox` together with a `PENDING` outbound journal row, and only then sends the
Connector `action` request. It records `SENT` only after the Connector replies
successfully; any failure, or a process exit between remote acceptance and the
reply, leaves the row `UNCERTAIN`. A repeated identical request returns the
earlier result instead of sending again. An `UNCERTAIN` row is retried with the
same key only when the action is declared `idempotent`; otherwise it stays
blocked. Daemon-authored replies (slash command results, failure notices) use
the same path with a key per event and purpose.

```json
{
  "protocol_version": "0.2",
  "type": "REQUEST",
  "id": "request-id",
  "operation": "action",
  "payload": {
    "name": "message.reply",
    "input": {
      "message_id": "provider-message-id",
      "content": { "type": "markdown", "text": "hello" },
      "idempotency_key": "ld_..."
    }
  }
}
```

A `file` body arrives as `{ "type": "file", "path": "<absolute snapshot path>",
"name": "report.pdf" }`: the Core has already validated the workspace file and
frozen it in a private directory, which it removes after the attempt. Markdown
mentions arrive as `mentions: [{ id, name? }]` already resolved by the Core.
Results report the delivered `message_id` and, where known, `chat_id`,
`thread_id` and `root_id`.

## Current actions

| Operation | Lark | Weixin | Telegram | Slack | QQ | OneBot | Email |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `message.send` | markdown, file, file key, card; mentions; idempotent; to a chat or the owner | markdown (plain text), file | markdown (plain text), file; verified owner or a connected group | markdown (as mrkdwn), file; mentions; to a channel the bot is in, or a DM | plain text, file; verified owner, proactive quota | markdown (plain text), file; mentions by name or QQ number in groups; to a connected group or private chat | — |
| `message.reply` | as `message.send`, plus threads; to a document comment: plain text, not retried | markdown (plain text), file | as `message.send`, with quoted reply, into the target's forum topic | as `message.send`, into the target's thread | plain text, file; passive quota, quote when indexed | as `message.send`, with quoted reply | markdown (plain text); owner approval on the primary IM |
| `message.react`, `message.retract` | yes | — | — | yes | — | group reactions where the implementation has them; retract own messages | — |
| `message.media` (query) | download by image/file key | downloaded inbound media | lazy download by message ID | lazy download by message ID and file ID | lazy download by message ID | lazy download by message ID, partial results with a notice; forwarded chats as text plus their attachments | — |
| `chat.list`, `chat.messages`, `thread.messages` (queries) | yes | — | — | bot identity, cursor pagination | — | connected groups and reachable private chats; history with cursor; no threads | — |
| `chat.members.list` (query) | — | — | — | member IDs and optional profiles | — | group members, local cursor | — |
| `message.search` (query) | yes | — | — | — | — | — | — |

The Email Connector watches one mailbox's `INBOX` over IMAP, opened read-only
(`EXAMINE`, `BODY.PEEK[]`): it never marks, moves or deletes mail. It starts
from the mail that arrives after its first start, keeps a UID cursor, and after
a stop reports at most the newest 50 mails it missed. Auto-replies, bounces and
its own replies are skipped; mailing-list and bulk mail arrive as `email.list`.
Replies go over SMTP to Reply-To (else From) with `Re:`, `In-Reply-To` and
`References`, as plain text. SMTP has no idempotency key, so an uncertain reply
is never resent.

The Lark Connector also serves Core-internal operations that are not agent
tools: `message.reaction.delete` (temporary working reactions), `card.update`,
`chat.members.list`, `chat.get` and the meeting operations.

## QQ provider contract

QQ uses [Tencent's Bot API v2](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_openid_messages.post.html)
at `https://api.bot.qq.com` and the pinned MIT `@tencent-connect/qqbot-nodejs`
gateway transport (Identify/heartbeat/Resume/reconnect, intent `1 << 25`). HTTP
requests use bounded, cancellable fetches with no raw provider diagnostics.
Only `C2C_MESSAGE_CREATE` from the verified owner's OpenID is admitted; group,
guild and stranger messages are ignored. The independent QR credential SDK is
not bundled. Setup takes AppID/AppSecret, then a fresh random `superagent-bind` C2C
proof within three minutes. Reauthorization keeps old credentials until proof,
stages the old owner's events during the handshake, and holds a local PID lease.

The private `<dataDir>/qq/state.sqlite3` stores credentials, owner, reply routes,
reference indices, passive reply counters and pairing's staged events. An
account/owner change clears old routes/counters/staged events. Both event and
message IDs are `qq:<appId>:<sha256(nativeId + NUL + msgIdx)>`; signed attachment
URLs and scene `auth_token` stay out of canonical events, logs and tool output.
Quote parents resolve only against locally known reference indices. `msg_id`
is the inbound native ID; visual `message_reference.message_id` is `msg_idx`
or the send response's `ext_info.ref_idx`, not the native ID.

Each native inbound ID allows four attempts. `msg_seq` is reserved durably
before POST, including uncertain attempts; duplicate events do not reset it.
The local expiry is occurrence time plus 60 minutes. Tencent's current docs
also retain a contradictory five-minute field description: earlier provider
expiry errors are respected without switching to proactive sends. Explicit
`message.send` and owner notifications omit `msg_id` and require proactive
permission/quota. Sends are paced, are never automatically retried, and do not
declare `idempotent`. HTTP-200 business errors and HTTP-201/202 pending review
responses are not reported as successful delivery.

Text is literal plain text (4000 characters); files/downloads are capped at
20 MiB. Uploads below 5 MB use base64, larger files use prepare/PUT/part-finish/
complete, always `srv_send_msg=false`; only the final Core action sends a
message. Part acknowledgement retries only explicit transient code 40093001,
within the action's deadline. No Bot authorization is sent to CDN/COS hosts;
redirects are forbidden and hosts/stream sizes are checked. Files are private
and pruned by retention. Voice, video, groups, buttons and history are outside
this version. Resume is in-process only; this connector adds no shared durable
ACK, cross-process replay guarantee or outbox reliability changes.

## Telegram provider contract

Telegram uses the official hosted [Bot API](https://core.telegram.org/bots/api),
with a dedicated BotFather token per instance and `getUpdates` long polling.
`getMe` verifies the bot, not the owner. Pairing requires a fresh private
`/start <nonce>` from a random, three-minute deep link. Both the sender ID and
private chat ID are pinned; other private chats, groups that are not connected
and all Start commands are excluded from runtime input. `check` also refuses existing webhooks without
deleting them. A local SQLite PID lease prevents setup and the worker from
polling the same instance simultaneously; Telegram 409 conflicts fail the worker.

Tokens, identity, update cursor and reply/media routes live in the connector's
private SQLite database, never the manifest. IDs are validated safe integers
and represented as strings. Event IDs are `<botId>:<updateId>`; message IDs are
`tg:<botId>:<chatId>:<messageId>`, so bot changes and separate chats cannot collide.
Media captions retain their media message type and cannot become slash commands.

The next `getUpdates` call confirms updates below its offset. The worker writes
its cursor after emitting a batch, including skipped update kinds. During
reauthorization, the old owner's canonical events are staged in a private
pending table before the login poll can confirm them; cancellation preserves
the old credentials and staged events. On restart those events are emitted
with stable IDs for Core deduplication. This staging is specific to pairing;
it does not add a Core durable ACK or exactly-once guarantee. Telegram retains
unreceived updates for at most 24 hours.

`<dataDir>/telegram/config.json` names the connected groups:
`{ "groups": { "-1001234567890": "on" } }`. It is read again when it changes; a
changed file that does not parse keeps the last good policy. A missing file, a
group that is not named and one that is `"off"` are not connected: their lines
are dropped, and sends, replies and media downloads there are refused. A group
line carries the real sender as `actor` (the owner only by their user ID), so
`owner=1` never comes from the group. Lines of other bots are dropped. An
anonymous admin or linked channel is the `sender_chat`, not the placeholder
account in `from`. Mentions come from `mention`, `text_mention` and
`bot_command` entities, never from a text search. Telegram gives no user ID for
`@username`, so another person's mention has the ID `@<username>`. A quote of the
bot's own message also sets `data.addressed`. A forum topic is
`conversation.thread_id`, and a reply passes it as `message_thread_id`. When a
group becomes a supergroup its ID changes; the worker logs both IDs, and the
owner connects the new one.

Text is literal plain text, at most 4096 characters. JPEG/PNG files up to 10 MB
use `sendPhoto`; larger images use `sendDocument`. The provider document limit
is 50 MB, but the existing Core workspace-file limit remains 20 MiB. Downloads
use `getFile`, preserve names/MIME from the inbound message, and enforce the
hosted API's 20 MB limit on both metadata and streamed bytes. File paths cannot
change the API host or traverse directories, redirects are disabled, and errors
discard URLs/provider descriptions because Bot API URLs contain the token.

Sends are serialized and paced; only explicit 429 responses with `retry_after`
are retried, at most twice within the action deadline. Network failures, 5xx
and invalid responses have uncertain outcomes and are not retried. The manifest
does not declare idempotency, so the existing Core outbox also blocks uncertain
resends. `pause` aborts only receiving so shutdown deliveries can finish; `stop`
also cancels actions and releases the lease. The primary-channel notification
and numbered mail approval paths use the existing Core authorization rules.

## Slack provider contract

Slack uses one workspace-internal app per instance, created from the manifest
`ovsa setup` prefills (Socket Mode on, token rotation off, bot scopes
`chat:write reactions:write files:read files:write users:read
channels:read groups:read im:read mpim:read
channels:history groups:history im:history mpim:history`, bot events
`message.channels message.groups message.im message.mpim`). An internal app keeps
the Web API's ordinary rate limits; Slack throttles history reads for apps
distributed outside the Marketplace. `app_mention` is not subscribed: the same
message would arrive twice under different event ids. The bot token (`xoxb-`)
calls the Web API; the app-level token (`xapp-`, `connections:write`) only opens
Socket Mode connections. Both live in `<dataDir>/slack/state.sqlite3` (0600,
directory 0700) with the owner, reply routes, display names and the receive
queue, never in the manifest.

Pairing checks that both tokens belong to one app (`auth.test` + `bots.info`
against the Socket Mode hello) and binds the owner: whoever sends the one-time
code to the bot in a direct message within five minutes. Everyone in the
workspace may still talk to the bot, as on Lark.

Socket Mode hands each envelope to one of the app's open connections, chosen at
random, and reports no conflict. The first connection of a worker therefore
checks `hello.num_connections`: another receiver (counted again after 15 s, for
a connection of a crashed worker that Slack has not dropped yet) fails the
worker. A local PID lease keeps setup and the worker apart. Connections are
refreshed before Slack closes them (`disconnect` warning or refresh), and every
30 minutes, new one first; `link_disabled` and authorization errors fail the
worker.

A relevant envelope is staged in the private queue and only then
acknowledged; name lookups (`users.info`, cached for a day) and the Core
delivery follow from the queue, so a slow lookup never delays the
acknowledgement and a worker restart loses nothing it acknowledged. Slack's
retries cover only a few minutes of downtime; there is no catch-up read yet.

Only new messages are events: the bot's own posts (they come back as events),
edits, deletions, joins and other subtypes are dropped before staging, so they
can neither wake the model nor make a pending decision stale. Messages from
other apps are kept as actor type `bot`. The event id is the message identity
`<team>:<channel>:<ts>`, so redeliveries and overlapping connections deduplicate
in the Core; the message id is `sl:<team>:<channel>:<ts>`. A thread reply carries
`conversation.thread_id = thread_ts`, a scope of its own; a top-level message
keeps the channel's. `im` is a `p2p` conversation, everything else `group`.
Slack markup is rendered to text: mentions by display name (the bot itself as
the agent's name), channel links and URLs; text a person typed stays literal.

Basic queries run in the connector through the bundled official Slack CLI
4.10.0 (`slack api --data`): `users.conversations`, `conversations.members`,
`users.info`, `conversations.history`, and `conversations.replies`. CLI calls
use an isolated temporary configuration and working directory, a filtered
environment with only this instance's bot token, bounded output and a deadline;
the worker registry tracks and terminates the child. CLI diagnostics never
escape as raw error text. Binaries for Linux/macOS x64/arm64 are pinned by
SHA-256 and bundled with their license. There is no personal user-token fallback.

Each query returns one page with `has_more` and `next_cursor`. An empty filtered
conversation page can still have a continuation. History is newest first;
threads are oldest first and include the root on the first page. History
keeps old/self posts and attachment references, but never stages new events
or supplies decision authority. It caches reply/file routes in the connector.
Message results include canonical `conversation` scope and a full `thread_id`
(`sl:<team>:<channel>:<root-ts>`); the Core remembers bounded query routing
context separately from its inbound ledger. Query errors leave reception and
delivery running. Search and user-identity reads remain unsupported on Slack.

Outbound Markdown is escaped and converted to mrkdwn, so model text cannot
produce `<!channel>` or other control tokens; mentions the Core passed (ids, or
names the connector resolves against the people it showed the model in that
chat) become `<@U…>`. Text is at most 12,000 characters, link unfurling is off,
and sends are serialized at about one per second per channel. Files go through
`files.getUploadURLExternal` and `files.completeUploadExternal`; sharing is
asynchronous, so the delivered message id may be unknown. Downloads and uploads
accept only `slack.com` hosts and never follow redirects. Only explicit
`ratelimited` responses with `Retry-After` are retried, at most twice; Slack has
no idempotency key, so uncertain sends stay blocked in the outbox. A reaction
maps the model's Lark emoji names to Slack's (`OnIt` → `eyes`).

## OneBot provider contract

OneBot drives a personal QQ account through a [OneBot v11](https://github.com/botuniverse/onebot-11)
implementation (NapCat, LLOneBot or Lagrange.OneBot) over a forward WebSocket:
the Connector is the client of the implementation's WebSocket server, and one
connection carries events and `echo`-correlated action calls. The token goes in
an `Authorization: Bearer` header; an address carrying `access_token` is
refused. A rejected token (retcode 1403, close 1008) fails the worker; other
disconnects reconnect after 1, 2, 5, 10, then every 30 s, and a connection
silent for twice the announced heartbeat interval plus 10 s is replaced. Each
connection asks `get_login_info` before events or actions pass through it;
another account there fails the worker ("OneBot account changed"), and one
that does not answer within 10 s is replaced, its events dropped. The
socket opens at `check` and stays open until `stop`, so `pause` keeps actions
available. Setup, the policy file and the implementation differences are in
[OneBot Connector](onebot-connector.md).

`<dataDir>/onebot/state.sqlite3` (0600, directory 0700) holds the address,
token, account, owner and binding time, reply routes, the people shown to the
model per chat, the ids of messages the Connector sent and the lines waiting
for delivery. Binding a different account clears all but the account row.
Pairing reads `get_login_info`, then binds whoever sends the one-time code
`superagent-xxxxxxxx` to the account in a private friend message after the login
started; a failed login keeps the old account. Messages older than the first
binding are dropped. OneBot implementations give every connection every event
and split nothing, so there is no receiver lease; another client may share the
account.

Only connected chats exist: every group the account is in that the
hand-edited `<dataDir>/onebot/config.json` does not set to `"off"` (the
group's own entry, else `"*"`, else `"on"`), and the owner's private chat, or
every friend's under `"private": "friends"`. Other messages are dropped before
anything is looked up or stored, and actions to other chats are refused. The
policy is read from the current file on every decision. Each admitted message
is written to the state database and handed to the Core at once, in order;
lines that arrive while the Connector is paused go at the next start, and those
of a chat the policy has disconnected meanwhile are deleted. The Connector's
own echoes are dropped: the echo of a send is recognised by the message id the
send returned, once the send on the socket is answered, since the echo may
arrive first. A group message sent from the same account by another client,
and a group line that starts with a `commandPrefixes` entry, carry
`data.context_only: true`; the former has actor type `bot` and the account's
name. In a private chat a message from the account is dropped, since it would
cost a model turn of its own, and so is a command line. A private `/` line from
anyone but the owner is dropped, because the Core runs a leading `/` in any
direct chat as a daemon command without an owner check.

Group recalls (`group_recall`) of a message the Connector has a route for become
`message.recalled`, which the Core places as it placed the recalled line; reactions to the newest
message the Connector sent in that group (one on an older message is dropped, as
on Lark; `group_msg_emoji_like` on NapCat and LLOneBot, `reaction` on
Lagrange) become `message.reaction.created` / `.deleted` with the face as
`data.emoji_type: face_<id>`. Both target the message acted on; what the account
itself did, private recalls and every other notice are dropped.

Ids are strings: a chat is `group:<number>` or `private:<number>`, a message
`ob:<chat>:<message_id>` (NapCat's ids are signed 32-bit hashes; the sign is
kept), an event `<self>:<chat>:<message_id>:<time in seconds>` so that a reused
hash is a new event, and `conversation.tenant_id` is the account. `time` is
read as seconds, or as milliseconds above 10^11. Segments are rendered to text:
@mentions by group card or nickname (`get_group_member_info` for at most 5
people within 2 s per line, looked up as lines arrive with at most 5 lookups
at once, failures remembered for 10 minutes; at most 100
`mentions`, the account's own kept), a quote as `parent_id`,
images, files, videos, voice messages and forwarded chats as attachment
references with their name and size (at most 10), stickers as their text marker
plus an image attachment, faces as `[face id=<id>]`, share cards as short
markers; text is cut at 16,000 characters, and media addresses, which carry download keys, never appear
in text, logs or errors.

Outbound Markdown becomes plain text of 1–4000 characters, sent as `text`
segments that are never parsed as CQ codes, so model text cannot produce
@全体成员. Mentions are names the Connector resolves against the people it
showed the model in that chat or listed in `chat.members.list`, as stored or in
their `from=` spelling (`sanitizeMemberName`), or QQ numbers it confirms with
`get_group_member_info`, and become `at` segments, in groups only. A reply
prepends a `reply` segment. Files of at most 20 MiB travel in the message as
`base64://` `image` (sniffed PNG, JPEG, GIF, WebP) or `file` segments, rather
than `upload_group_file`, which returns no message id. The manifest declares
`max_text_chars: 4000`, so the Core refuses longer text before it reserves the
outbox. Sends are serialized, and each chat's are paced 1.2 s apart without
delaying other chats. The error of a failed send says whether it was written:
written but not answered is uncertain, never written says it was not sent.
The Core cannot tell them apart and records every failed attempt UNCERTAIN;
OneBot has no idempotency key, so the identical retry stays blocked either
way. Reactions use `set_msg_emoji_like` on group messages, mapping the model's
names to QQ face ids (`OnIt` → 128064) or taking `face_<id>`; the temporary
`OnIt` is removed with `set: false`. `delete_msg` retracts only the Connector's
own messages. Private sends reach the owner and, under `"private": "friends"`,
the accounts in `get_friend_list` (else those who have written). `message.media`
has its own 120 s budget (`operation_timeouts_ms`) and fetches each attachment on
its own: images by `get_image`, files by the segment's `url`,
`get_group_file_url` / `get_private_file_url` and `get_file` by file id (never
by file name), videos by `url` and `get_file`, voice by `get_record` (mp3) and
`url`; when all fail it asks `get_msg` once for fresh fields and tries again.
Downloads are at most 20 MiB, without redirects, and never from `localhost` or a
loopback, link-local, private, shared or unspecified address literal; a
forwarded chat is fetched with `get_forward_msg` and saved as a transcript of
at most 200 messages and 64 KiB, and its numbered attachments by the address it
gives. `chat.list` lists the groups from `get_group_list` (asked at most once a
minute) that the current policy does not set to `off`, then the reachable
private chats as `chat_type: p2p`; `chat.members.list` pages
`get_group_member_list` locally; `chat.messages` returns 1–50 messages from
`get_group_msg_history` / `get_friend_msg_history`, newest first, with a cursor
to the page before, as context only; private history leaves out what the Connector drops
there live (command prefixes, the account's lines the Connector did not send,
a stranger's `/`). There is no catch-up read after downtime.

### DingTalk

DingTalk Stream receives internal group text that mentions the bot. The group
policy can select DWS for ordinary group text and structured quotes, or turn a
group off; a route has only a `channel`. DWS hands every admitted line to the
Core at once. A quote of the configured sender in that group carries
`data.addressed: true`, and a line the configured user sent from another client
carries `data.context_only: true`. The current DWS event format omits
structured mentions. The [installation reference](installation-reference.md#dingtalk-group-setup)
describes the scope of opt-in `allGroups`.

`message.send` and `message.reply` accept Markdown from Core. Robot sends and
replies create new group messages. Opt-in DWS user delivery sends Markdown on
`message.send` and uses a plain-text quoted reply on `message.reply`.
With DWS CLI 1.0.70, DWS groups with `sendAs: "user"` also accept Core
file attachments. Both actions deliver a separate file message to the
target group and require a confirmed DWS delivery receipt.
`message_id=dtm_<group>.<message>` carries both base64url DingTalk IDs. Owner notices and
email approvals go to the primary IM.

The optional, experimental [bound private chat](installation-reference.md#bound-dingtalk-private-chat)
uses DWS user transport and emits `conversation.type=p2p`, a
`chat_id=dtd_<conversation>` and a `message_id=dtp_<conversation>.<message>`
with canonical, unpadded base64url components. The [DWS 1.0.70 event
schema](https://pkg.go.dev/github.com/DingTalk-Real-AI/dingtalk-workspace-cli@v1.0.70/internal/event/personal#MessageEventOutput)
supplies the private sender and conversation identifiers separately, and
`event_time` and `timestamp` in milliseconds. The connector accepts only
nonempty text up to 16 KiB in UTF-8 and rejects events more than five minutes
old or more than one minute in the future.
Its configuration, owner address and receipt rules may change incompatibly
in a later release.

A private reply must refer to a receipt for that exact binding and message ID.
If owner delivery is explicitly enabled, the connector reports a
binding-specific `user_id` address for owner notices. Regular
`message.send` can take the same binding's exact `dtd_…` `chat_id`; both send
paths require owner opt-in and a verified inbound receipt in that binding
within seven days. A group-originated send permitted by Core can address
the bound owner through the exact `chat_id`; this is an outbound address,
not a grant of owner permissions or private read access to the requester.
Private sends accept Markdown only and cannot fall back to a group or
send to an arbitrary user. Group file support is unchanged.
Owner recognition is confined to that private conversation; group actors keep
their existing IDs. A peer ignored by raw sender ID is dropped before a
private receipt is written.

The private receiver holds at most 64 early lines and 512 KiB until DWS
reports its subscription ready; this covers stdout arriving before the
stderr readiness notice without an unbounded queue. It forwards those early
lines in order only after readiness and drops the queue on overflow by
failing the subscription instead of admitting unverified events. If the private
subscription is not ready, or a proactive send has no verified inbound receipt
in that binding within seven days, the connector rejects the send before
contacting DingTalk. The outbound message is not buffered. Once Core has
invoked the connector, it records the error as `UNCERTAIN` and does not
automatically retry the same delivery after readiness recovers. This can leave
a restart completion notice undelivered when DingTalk is the primary IM. The
connector logs rejection reasons for matching private events at most once
per reason per minute, without account identifiers or message contents.
If the send receipt omits the conversation, the connector checks the same
message through DWS `chat message list-by-ids` using its remaining timeout
budget and requires one matching message, conversation and sender. It does
not resend to obtain a receipt.

Stream commits each event to `<dataDir>/dingtalk/state.sqlite3` before
acknowledging its callback and removes it after writing it to Core's pipe.
DWS writes each admitted line to Core's pipe as it arrives. Transport recovery follows the existing Connector lifecycle.
DWS reconnection provides no missed-event replay guarantee.

With DWS CLI 1.0.70, the Connector also exposes `chat.list`,
`chat.messages`, `message.search`, `chat.members.list`, and `message.media`. Reads use the
configured DWS user and the DWS group policy, including its `allGroups`
fallback and explicit group overrides. Message and member reads require a
specific group ID. History always uses the configured DWS user, independent of `as`. History and search show file
descriptors alongside text and report partial pages without a Core cursor.
For `message.media`, pass the full message ID. The configured DWS user
downloads files on demand after the Connector confirms the message's group.
Historical reads leave the ingest log and memory unchanged.
