# OneBot Connector

[Overview](../README.md) · [Features](usage-reference.md#qq-over-onebot) · [Connector protocol](connector-protocol.md#onebot-provider-contract)

The `onebot` Connector lets an instance speak through an ordinary QQ account. It is a protocol-neutral
[OneBot v11](https://github.com/botuniverse/onebot-11) client: a OneBot implementation logs in to QQ and
serves a WebSocket, and OpenViking SuperAgent connects to it. It is written against the source of
[NapCat](https://github.com/NapNeko/NapCatQQ), tested against a simulated OneBot server, and has run against a
live NapCat account. LLOneBot and Lagrange.OneBot speak the same protocol with the differences listed under
[Implementations](#implementations); neither has been run live. The code is in `packages/daemon/src/onebot/`.
What the model is told about it is in `packages/daemon/agent/connectors/onebot.md`.

It is a different Connector from `qq`. The `qq` Connector uses Tencent's official Bot API: a registered bot, the
owner's direct chat only, no groups. `onebot` drives a personal account through a third-party client. It can sit in
the groups that account is in and read history, and it carries that account's risks.

## Before you start: account risk

Tencent does not support third-party QQ clients. An account driven by NapCat, LLOneBot or Lagrange may be asked to
verify itself, logged out, or restricted by the platform, and no setting on the OpenViking SuperAgent side can prevent that. OpenViking SuperAgent keeps its
side conservative: it sends one message at a time, at most one every 1.2 s per chat; it never sends @全体成员; it
never answers private chats you have not connected. This lowers the risk but does not remove it. Use an account you
can afford to lose, not your main one.

A newly connected account follows every group it is in, and may speak in any of them. Any member of a followed group
can address the agent, which runs commands and changes files in its workspace (see [Security](#security)). If the
account sits in groups you do not want the agent to take part in, set `{"groups": {"*": "off"}}` (no group unless
you name it) in the [policy file](#the-policy-file). A change applies without a restart; to have it apply from the
first message, write the file before you bind the account, since setup keeps a policy file that already exists. To
keep the agent in every group but wake it only when addressed, set the level `"mention"` in the instance's
`listen.json` instead (see [Which messages reach the agent](#which-messages-reach-the-agent)).

## How it connects

OpenViking SuperAgent is the client of the implementation's WebSocket server (forward WebSocket; "WebSocket 服务器" in NapCat).
Events and action calls share that one connection, and each call is matched to its answer by `echo`. OpenViking SuperAgent needs no
listening port and no public address.

- The access token goes in an `Authorization: Bearer` header, never in the address, so the address can be logged.
  An address with `access_token=` in its query, a user name or a password is rejected.
- A dropped connection is reopened after 1, 2, 5, 10, then every 30 s. When the server announces a heartbeat
  interval, a connection that stays silent for twice that interval plus 10 s is closed and reopened.
- A rejected token (retcode 1403, or close code 1008) stops the worker with "OneBot rejected the access token; run
  ovsa login onebot <instance>". The Core shows that in Activity and retries with its usual backoff.
- Every connection, a reconnect too, asks `get_login_info` before any event is taken or action sent on it. If
  another QQ account is logged in there, the worker stops with "OneBot account changed; authorize again" and does not
  reconnect. A connection that does not answer within 10 s is closed and reopened, and the events it carried are
  dropped; an action waiting for the check fails at its own timeout as not sent.
- The socket opens at the Connector's `check` and stays open until `stop`. `pause` stops delivering events, but
  sends still work while the Core drains on shutdown.

OneBot does not replay what a client missed. Messages that arrive while the worker is not connected never reach the
agent (see [Limits](#limits-and-known-gaps)).

## Set up the OneBot side

Run the implementation on the same machine as OpenViking SuperAgent, or on a network only you can reach. Plain `ws://` sends the
token and every message in clear text, so use it only over loopback or a private network.

### NapCat

In NapCat's WebUI, under network configuration, add a **WebSocket server** (`websocketServers` in
`onebot11_<QQ number>.json`):

| Field | Value |
| --- | --- |
| `host`, `port` | Where OpenViking SuperAgent can reach it; the defaults are `127.0.0.1` and `3001` |
| `token` | A long random string. OpenViking SuperAgent requires one: any program that reaches the server can act as the account |
| `messagePostFormat` | `array` (the default). OpenViking SuperAgent also reads `string` (CQ codes), and logs a hint to switch |
| `reportSelfMessage` | Optional. Turn it on to let the agent see what other programs, or you, send from this account (see [Sharing the account](#sharing-the-account-with-another-program)) |
| `heartInterval` | Leave the default (30000 ms). OpenViking SuperAgent's watchdog then fires after 70 s of silence |

`reportSelfMessage` applies to this connection only, so another program connected to the same NapCat keeps its own
setting.

For received videos, also turn on NapCat's top-level `enableLocalFile2Url`. NapCat then returns their bytes when
OpenViking SuperAgent asks for them (`get_file`). Without it, NapCat offers only a path on its own machine, which
OpenViking SuperAgent never reads: the fetch fails with an error that says so and names `enableLocalFile2Url`. A
received file (not an image or a video) is also fetched through `get_group_file_url` / `get_private_file_url`, which
give QQ's own download address, so files do not depend on the switch unless that fails too. NapCat's file-url actions,
and the file address in its events, need a working `packetBackend`; without one, a file comes only through `get_file`
with `enableLocalFile2Url`.

### LLOneBot

Add a connection of type `ws` with `host`, `port` and `token`. Set `messageFormat` to `array` (the default).
`reportSelfMessage` works as on NapCat.

### Lagrange.OneBot

Add an entry to `Implementations` with `"Type": "ForwardWebSocket"`, `Host`, `Port` and `AccessToken`. Keep
`Message.StringPost` at `false`. `Message.IgnoreSelf` applies to every connection: with the default (`true`), no
connection sees the account's own messages.

## Connect OpenViking SuperAgent

Select OneBot in `ovsa setup`, or run `ovsa login onebot [instance]` to change the address, the token or the owner
later. Setup asks for the WebSocket address (`ws://` or `wss://`) and the access token (hidden input; required, so
set one on the server). It connects, asks the implementation which account is logged in (`get_login_info`), and
shows a one-time code `superagent-xxxxxxxx`.

Send that code to the account from your own QQ, as a private message. Your QQ must be a friend of the account:
temporary sessions and group messages do not count. The sender of the exact code becomes the owner. Messages from
before the login started, other text and other chats do not bind anyone. Setup then lists the account's groups with
their numbers, which the [policy file](#the-policy-file) uses to change a group, and writes a starter policy file
(`{"groups": {"*": "on"}}`) if there is none. A file that is already there is kept, and setup says, before and
after binding, whether it connects the groups it does not name. The login gives up after
five minutes. Nothing is saved until the owner is bound; a failed or cancelled login keeps the previous account.

The address, token, account, owner and the time of the first binding live in `<dataDir>/onebot/state.sqlite3`
(mode 0600, directory 0700), never in `config.json`. So do reply routes, the names the agent has been shown, the ids
of messages it sent and the lines not yet handed to the Core. Messages sent before the first binding are never delivered.
Rebinding the same account keeps that time. Binding a different account clears the old account's routes, names,
sent ids and waiting lines.

A OneBot-only instance uses `"channel": "onebot"`, `"connectors": ["onebot"]` and no `profile`. It can also share
an instance with Feishu, WeChat, Telegram, Slack, QQ and email. Codex, TraeX, Claude, Pi, DSH, OpenCode, Antigravity, Copilot, Droid and Qoder are
supported. The owner's private chat can be the primary channel: `notify_owner`, numbered email
approvals (`发送 N`) and `/primary` work there. `/primary status` shows it as `QQ（onebot）`.

## The policy file

Which groups and private chats the account is connected to is set by hand in `<dataDir>/onebot/config.json`. By
default every group the account is in is connected, including groups it joins later. Without the file, every group is
connected, and of the private chats only the owner's.

```json
{
  "groups": { "*": "on", "987654321": "off" },
  "private": "owner",
  "commandPrefixes": ["#", "/rss"]
}
```

An entry under `groups` names a group by its number and sets it `"on"` or `"off"`. A group that is `"off"` is not
connected: its messages are dropped before anything is stored or looked up, the agent cannot send, reply, react or
retract there or read its history, and `list_chats` does not show it. The key `"*"` sets every group that is not
named, and is `"on"` when absent; `{"*": "off"}` connects only the groups you name `"on"`.

**Before connecting an account that is in groups you do not trust,** set `"*"` to `"off"`. With the default, a new
account follows every group it is in and may speak in any of them, and any member of those groups can address the
agent.

| Key | Meaning | Default |
| --- | --- | --- |
| `groups` | Group number, or `"*"` for every group not named → `"on"` or `"off"` | `{}`: every group `"on"` |
| `private` | `"owner"`: only the owner's private chat is connected. `"friends"`: every friend's private chat is connected (never temporary sessions or strangers) | `"owner"` |
| `commandPrefixes` | Text that starts with one of these is addressed to another program on the same account. The check is an exact, case-sensitive "starts with" on what was typed, after a leading quote, @account and whitespace. At most 50 entries of 1–32 characters of one-line text that does not start with a space | `[]` |

How closely the agent listens in a connected group is not set here: the Core decides which group lines wake the agent,
by the level of each chat in the instance's `listen.json`, the same for every Connector (see
[Features](usage-reference.md#what-wakes-the-agent-in-groups)). Earlier versions set it in this file; the daemon
rewrites such a file once at its first start after the upgrade: `"ambient"` becomes `"on"` (a named group also gets
the level `"all"` when the default level is not `"all"`), `"mention"` becomes `"on"` with the level `"mention"` on the chat `"group:<number>"` (or on `"*"`)
in `listen.json`, `names` move to `names` in `listen.json`, and `settleMs` goes (the Core waits 3 s of quiet).

Unknown keys, repeated keys and invalid values are errors, so a typo cannot quietly change a group. The file is at
most 256 KiB. The Connector reads it again whenever it changes, with no restart, whenever a message arrives or the
agent acts. A changed file that does not parse keeps the last good policy and logs `onebot_policy_invalid`. An invalid
file at startup fails the Connector's `check` with an error that names the file.

## Which messages reach the agent

The Connector admits a message only from a connected chat: a group that is not `"off"` (`sub_type: normal`) or a
connected private chat (`sub_type: friend`). It then drops it, hands it to the Core as context, or hands it to the
Core as an event:

| Message | Becomes |
| --- | --- |
| Any message in a group set to `"off"`, or in a private chat that is not connected | dropped, before anything is stored or looked up |
| The echo of a message this Connector sent | dropped |
| Private, sent from this account by another program or by hand | dropped |
| Private, starts with a command prefix | dropped |
| Private, from someone other than the owner, starts with `/` | dropped |
| Group, sent from this account by another program or by hand | context, shown as `sender=bot` |
| Group, starts with a command prefix | context |
| Any other message | event |
| Group recall (`group_recall`) of a message the Connector has a route for, not by the account itself | event, `message.recalled`: the Core gives it the verdict of the line it withdraws |
| Group reaction to the agent's newest message in that group, not by the account itself | event, `message.reaction.created` / `.deleted` |
| Any other notice, a private recall (`friend_recall`), a request | dropped |

A recall reads `[recalled a message]`, or `[recalled a message by QQ <author>]` when an admin recalled someone
else's message; its actor is whoever recalled it, and `target=` is the recalled message, whose earlier line stays as it
was. As on Lark, the Core treats a recall as it treated the line it withdraws: the agent is told of the recall of a
line it was given, and the recall of a line held as context stays unseen (the `[daemon context]` block leaves recalls out).
A reaction reads `[reaction face id=<id>]` or `[removed reaction face id=<id>]`, with `target=` the agent's message;
NapCat and LLOneBot send it as `group_msg_emoji_like`, Lagrange as `reaction`. Recalls and reactions in private chats
are not delivered.

A context line is an event marked `data.context_only`: the Core stores it, syncs it to OpenViking and shows it in the
context of the agent's next wake in that chat, but it never wakes the agent. An event goes to the Core as any line
does, and the Core decides whether it wakes the agent: in a private chat it always does; in a group by the chat's
level in `listen.json`. The Connector neither classifies addressing nor batches lines: an @account, a quote-reply to
the agent and its names are the Core's to see.

The echo of the agent's own message is dropped because, as an event, it would show the model its own words as
someone else's. A message counts as the agent's own only if its id is one this Connector got back from a
send. The echo can arrive before the send's answer, so the Connector waits for the send on the socket to be answered
before it decides. Sends still waiting their turn are not waited for.

In a private chat, an exchange with the other program on the account is not shown to the agent, in either
direction: a command line, since anything typed there, a password included, must not reach the model, and whatever
the account itself sends there from another client. The Core submits every private line on its own, so each such line
would cost the model a turn that ends in silence and delays the real answer. A private `/` line from anyone but the
owner is dropped as well. The Core runs a leading `/` in every direct chat as a daemon command for
whoever sent it, with no owner check (`commandCandidate` in `commands.mjs`, `handleSlashCommand` in `daemon.mjs`). A
friend's `/new` or `/model` would then reset or reconfigure the session every chat shares. Only `/primary` checks the
owner. The owner's `/` lines, typed from the owner's own QQ, still reach the Core, unless a command prefix matches
first. In a group the Core runs no commands, so a `/` line sent from the account is context like any other.

Each admitted line is written to `pending` in `state.sqlite3` and handed to the Core at once, in arrival order. Lines
that arrive while the Connector is paused wait there, and go to the Core at the next start, after a restart too. The
lines of a chat the policy has disconnected in the meantime are deleted instead. The Core still drops a line older
than `OV_SUPERAGENT_MAX_EVENT_AGE_MS` (24 h by default).

## Sharing the account with another program

NapCat and LLOneBot send every event to every connection, so OpenViking SuperAgent can share the account with a plugin host or
another bot framework connected to the same implementation. Both then see every message, and both may answer it.
To keep them from talking over each other:

1. **On OpenViking SuperAgent's side**, put the other program's command prefixes in `commandPrefixes`. In a group, its commands become
   context: the agent sees that the command was given, but is not woken by it. In a private chat they are dropped.
2. **On the other program's side**, make it answer only its own commands. Turn off whatever answers every message,
   an @mention of the account, a keyword or a private chat: AI chat, auto-replies, keyword replies, poke
   responses. Otherwise one @account wakes both programs. Also make it ignore the account's own messages, which most
   frameworks do by default. Otherwise it may react to what the agent sends.
3. **Optionally**, turn on `reportSelfMessage` for OpenViking SuperAgent's connection. What the other program sends in a group then
   reaches the agent as `sender=bot` lines from the account's own name, as context. People see those messages as
   coming from the agent. The model is told not to answer, repeat or contradict them as if someone else had said
   them, and to leave commands to the program that owns them. Messages you send by hand from the account's own QQ in
   a group show up the same way. In a private chat, what the account sends from another client is dropped either
   way (see [Which messages reach the agent](#which-messages-reach-the-agent)).

Choose prefixes the other program really requires: an entry like `gs` also catches ordinary text that begins with
those letters, which the agent then sees only as context. Do not connect two OpenViking SuperAgent instances to one account: both
would answer.

## What the agent can do

| Tool | On OneBot |
| --- | --- |
| `send_message` | To a group that is not `"off"`, the owner, or under `"private": "friends"` any friend of the account (`get_friend_list`, kept for a minute; someone the kept list does not name is looked for in one read now). Where the friend list cannot be read within 5 s, or the implementation has none, a friend is someone who has written to the account in a private chat. Never to a QQ number that is not a friend: QQ would reach it only through a temporary session, which this Connector never opens |
| `reply_message` | Quote-reply (a `reply` segment): QQ shows the quoted message above the reply. QQ has no threads. A file other than an image goes out unquoted, as its own message |
| Text | Plain text, 1–4000 characters; the Core refuses longer text before anything is sent. Markdown markers are removed: emphasis, heading `#`s, backticks and code fences go (the code stays), and `[label](url)` becomes `label (url)`. Longer output should be split or sent as a file |
| Files | Workspace files up to 20 MiB. PNG, JPEG, GIF and WebP (detected from the file's bytes) are sent as images; anything else as a file. The bytes travel in the message (`base64://`), so the implementation never opens a path or an address the model chose |
| `mention_names` | Groups only. A name must match exactly one person this Connector has shown the model in that chat (as a sender, an @mention, a history entry or a `list_chat_members` entry), as stored or as the model sees it in `from=` (brackets and `=` become spaces, spaces become `_`, at most 40 characters). A name that matches several people fails and lists up to 10 of them as `Name (user_id=<QQ number>)`. `@Name` in the text, in either spelling, becomes the @ at that point; otherwise the @ goes in front. In a private chat the name stays text, and @全体成员 is never sent |
| `mention_user_ids` | Groups only. QQ numbers (5–16 digits; the Core refuses another shape before anything is sent). Each is confirmed a member of the group with `get_group_member_info` before the send: Lagrange's refusal (retcode -1) fails the send as "not a member"; another refusal (NapCat and LLOneBot answer every failure with 1200) or an answer about someone else as "did not confirm", no answer as "could not confirm", and nothing is sent either way. `@Name` in the text with the member's group card (else nickname) becomes the @ at that point; otherwise it goes in front. In a private chat nothing is looked up and no @ is sent |
| `react_to_message` | Group messages only, on NapCat and LLOneBot (`set_msg_emoji_like`). Names: `OK`, `THUMBSUP`, `LGTM`, `THANKS`, `OnIt`, `SMILE`, `HEART`, `CLAP`, `MUSCLE`, `FIRE`, `PARTY`, `SOB`, or `face_<id>` with any QQ face id (up to 6 digits), the id an inbound `[face id=<id>]` shows. Other names, `DONE` and `THINKING` among them, are refused with the list. The temporary `OnIt` is removed after the final answer |
| `retract_message` | Only messages this Connector sent (`delete_msg`). QQ allows a recall for about two minutes |
| `get_message_media` | Every attachment of a message, by its `message_id=` id: images, stickers, files, videos and voice messages, up to 20 MiB each, each fetched on its own (see [Fetching attachments](#fetching-attachments)). What could be fetched is returned; the rest are listed under "Not fetched" with the reason for each. A forwarded chat comes back as a text transcript plus the attachments it numbers |
| `list_chats` | The groups the account is in that are not `"off"`, then the private chats it reaches: the owner's, and under `"private": "friends"` every friend (by remark, else nickname; where the implementation has no friend list, those who have written). Filtered by name. The group and friend lists are asked for at most once a minute; a policy change shows at once. A listed private chat is a `send_message` target |
| `list_chat_members` | One page (1–200, default 100) of a connected group's members from `get_group_member_list`: QQ number, group card (else nickname), whether it is a QQ official bot account where the implementation says (NapCat, LLOneBot; the account itself always), else unknown, and whether it is the account. The list is asked for at most once a minute per group, at most 5,000 members, and paged locally with `next_cursor`. Each listed person can then be named in `mention_names`. A private chat has no member list |
| `list_chat_messages` | 1–50 messages (default 20) of a connected chat, newest first, including the account's own as `sender.type: bot`. `next_cursor` (the oldest message read, with its time) passed back as `cursor` reads the page before it; `has_more` is true whenever the page read a message: an implementation may return fewer than asked for before the history ends, which shows as an empty page. An implementation that ignores the anchor and answers with newer messages fails the call with "Older history is not available on this OneBot implementation". A private chat's history leaves out what its live messages leave out, attachments included: lines that start with a `commandPrefixes` entry, what the account sent there other than through this Connector, and a `/` line from anyone but the owner. Such a page can hold fewer messages than asked for. History is context only and never a decision |

Inbound messages are rendered as text. Every line from a person carries `user_id=<QQ number>`, the sender the
implementation reported on the checked connection, beside `from=`, the group card or nickname anyone can change; a
quote of someone's message carries `reply_to_user_id=`, and the @s of a line `mentioned_user_ids=` (the account's own
left out). The same `user_id=` appears in `[daemon context]` lines, `list_chat_messages` results and the lines synced
to OpenViking, so a renamed card stays one person. A QQ number is visible to everyone in a group, so the model is told
it may say and write one. Lines the account sent (`sender=bot`) carry none. An @ shows the person's group card or nickname; an unknown name is looked
up with `get_group_member_info`, for at most 5 people and within 2 s per line, and the rest stay QQ numbers. Lines
are looked up side by side as they arrive, with at most 5 lookups under way at once, so lookups that go unanswered
hold the lines after them back by 2 s, not by 2 s each. A failed lookup is not repeated for 10 minutes. At most 100 @mentions of a message reach the Core, the agent's own
among them; the text still shows every one. A quote becomes `parent_id`, so a reply to the agent carries `reply_to=me` and a reply to a message the Core has seen carries its sender and a `quote=` excerpt. A quoted message the Core has not seen (older than its history) shows only its full id, `reply_to=<message id>`. Images, files, videos, voice messages and forwarded chats
become attachment references, at most 10 per message: `[attachment type=image|file|video|audio id=<n> name=<name>
size=<bytes>]`, the name percent-encoded as the sender gave it, and the size where the implementation reports one. A
sticker keeps its text marker (`[动画表情]`, `[sticker]`) and is also listed as an image attachment named `sticker`,
after the real attachments; a message of stickers alone is still a text message. A QQ face becomes `[face id=<id>]`,
with the face's text where NapCat gives it (`[face id=14 /微笑]`). Dice and rock-paper-scissors show their result
where the implementation gives one (`[dice 3]`; Lagrange gives none: `[dice]`, `[rps]`), a location its title, address
and coordinates, a markdown segment its text, and a share card `[card] <title> <link>`; a card's JSON is never shown.
A `contact` segment would show its type and number and a `music` segment its title and link, but NapCat, LLOneBot and
Lagrange send neither inbound: QQ's contact and music shares arrive as `[card] <title> <link>`.
Text is cut at 16,000 characters. Media addresses carry download keys and never appear in text, logs or errors.

Not available: threads, cards and `choices`, message search, editing, sending voice or video as such, reactions in
private chats, temporary sessions, and reading chats that are not connected.

Ids: a chat is `group:<number>` or `private:<number>`. A message is `ob:<chat>:<message_id>`, keeping the sign of
NapCat's signed message ids. An actor is a QQ number.

### Fetching attachments

Each kind is fetched in order, and the first way that gives bytes wins:

| Kind | Ways, in order |
| --- | --- |
| Image, sticker | `get_image`, then the event's address |
| File | The event's address, then `get_group_file_url` (group) or `get_private_file_url` (private, with the file hash where the implementation gave one) and its address, then `get_file` by file id. Never by the file's name, which the sender chooses |
| Video | The event's address, then `get_file` |
| Voice | The event's address (QQ's original, often SILK); after `get_msg` only, then `get_record` converted to mp3 (saved as `voice.mp3`) |

A video's and a voice message's `file` is QQ's file name, which NapCat and LLOneBot resolve across the whole account
(the newest file of that name, or a search), not within the message. An answer to `get_file` or `get_record` by that
name must therefore have the size the message gave, where both give one, or it is refused as another file. A voice
message is asked for by name only after `get_msg`, which on NapCat binds the name to this message again.

When every way fails, the message is asked for again once (`get_msg`), since QQ's download keys expire, and every way
is tried once more with its fresh fields. The error then lists each way and why it failed, without addresses or
paths, and says when the implementation offered only a file on its own machine. A call has 120 s on the Connector's
side for all of a message's attachments; files larger than 20 MiB are not fetched.

A forwarded chat is read with `get_forward_msg` and saved as a transcript: one `Name (QQ <id>): text` line per message,
at most 200 messages and 64 KiB, with each attachment where it stands (`[image #n]`, `[file #n "<name>"]`,
`[video #n]`, `[voice]`, `[forwarded chat]`). The numbered images, files and videos that carry a download address are
then fetched by that address alone, named `#<n> <name>`, within 10 files per call. Names and QQ numbers inside a
forwarded chat are what the forwarding client wrote; QQ does not check them, and neither does the Connector.

## Implementations

| | NapCat | LLOneBot | Lagrange.OneBot |
| --- | --- | --- | --- |
| Wrong token | Rejected with retcode 1403: the worker stops | Retcode 1403 or close 1008: the worker stops | HTTP 403 at the handshake, which looks like an unreachable server: the worker keeps retrying |
| Own messages | `message_sent`, per connection (`reportSelfMessage`) | `message_sent`, per connection | `message` from the account itself, for all connections (`IgnoreSelf: false`) |
| Sending files other than images | Yes | Yes | No: its `file` segment only forwards a file it already knows |
| Reactions (group messages) | Yes | Yes | No (`Reactions are not available on this OneBot implementation`) |
| Reaction notices | `group_msg_emoji_like` | `group_msg_emoji_like` | `reaction` |
| Face text in `[face id=…]` | Yes | No | No |
| Received images | `get_image`, else the event's address | `get_image`, else the event's address | The event's address only |
| Received files | The file-url actions, with `packetBackend`; `get_file` gives the bytes only with `enableLocalFile2Url` | The file-url actions; `get_file` gives neither bytes nor an address, and the event's file address is a local `file://` path or empty | The file-url actions (with the file hash the event carries) |
| Received videos | `get_file`, the bytes only with `enableLocalFile2Url` | `get_file` | The event's address only |
| Received voice | The event's address, then `get_record` as mp3 | The event's address (`get_record`'s mp3 is refused when the message gives a size, since its size is the mp3's) | The event's address only |
| Bot flag in member lists | QQ official bots only | QQ official bots only | No (shown as unknown) |
| Friend list, member lists, forwarded chats, history and its cursor, member names | Yes | Yes | Yes |

Only NapCat has run live (4.18.42). The file-url actions, the history cursor and the notices follow each
implementation's source and the simulated server; the direction NapCat pages history in has not been checked live, and
an implementation that pages the wrong way fails the call rather than returning the newest page as older history.

Event addresses carry a key that expires, so an old attachment may no longer download. NapCat forgets which file
belongs to which message when it restarts. The address is the segment's `url`, never its file name, which the sender
chooses. Downloads never follow redirects, and never go to `localhost` or to an address literal in a loopback,
link-local, private, shared (`100.64.0.0/10`) or unspecified range; host names are not resolved for this check.

## Security

- **Connect only chats you trust.** Every member of a connected group, and under `"private": "friends"` every friend,
  can talk to an agent that runs commands and changes files in its workspace. The agent's prompt is not a security
  boundary: anyone who can write to it can try to talk it into something. Every group the account is in is connected
  unless the policy file sets it to `"off"`: use `{"groups": {"*": "off"}}` and name the groups you trust, or put the
  agent on an account that is only in those groups.
- **Run the instance isolated.** Use its own OS user, container or VM, with a workspace and credentials that are
  scoped to what this agent should touch. Do not give it your personal SSH keys, cloud credentials or other chat
  accounts.
- **Protect the OneBot server.** Whoever reaches its port with the token controls the QQ account. Keep it on
  loopback or a private network, set a token, and use `wss://` across machines.
- The token is never written to logs, errors or the manifest. Implementation errors reach the model as one line with
  addresses removed.

## Limits and known gaps

- **No catch-up.** Messages that arrive while the worker is down or disconnected are not delivered later; OneBot has
  no replay. The agent can read what it missed with `list_chat_messages`.
- **Private chats.** Under `"private": "owner"`, every private chat but the owner's is ignored. Temporary sessions,
  strangers and anonymous group messages are always ignored. Of the notices only group recalls and reactions to the
  agent's newest message in a group are delivered; joins, pokes and private recalls are not. A recall does not remove
  the recalled message's own line from the agent's context. What you or another program send from the account itself in a
  private chat is never shown to the agent, so it does not know what was said there on the account's behalf.
- **One account per instance**, and one OneBot Connector per instance.
- **Failed sends are not resent.** A send whose request went out but got no answer within `OV_SUPERAGENT_SEND_TIMEOUT_MS`
  (30 s by default) is reported as uncertain; one that never reached the socket, for example while it reconnects,
  says it was not sent. The Core cannot tell the two apart: it records every failed send as uncertain, and because
  OneBot has no idempotency key, its outbox blocks the identical retry either way. If an uncertain message did go out,
  its echo is not recognised as the agent's own: in a group it arrives as a `sender=bot` context line, in a private
  chat it is dropped.
- **Pacing.** Sends go out one at a time, at most one every 1.2 s per chat. A burst to one chat queues behind that
  chat's pace; sends to other chats do not wait for it.
- **Reactions.** The face ids of the named reactions exist in the QQ face table NapCat and LLOneBot ship. Whether QQ
  accepts every one of them, or every `face_<id>`, as a reaction has not been tested. `DONE` and `THINKING` have no face
  there and are refused. A reaction to the agent's newest message in a group wakes it, as a reply would; one to an older message is dropped.
- **History** pages go back as far as the implementation still knows the anchor message: an old cursor can end in the
  implementation's own error. The last page that holds messages still says `has_more`, and the page after it is empty.
- **Attachment time.** `get_message_media` has 120 s on the Connector's side, but the runtimes cap one tool call at the
  send timeout plus 5 s (35 s by default), so a slow download can finish after the agent has stopped waiting.
- Routes, names, sent ids and downloaded media are pruned after `OV_SUPERAGENT_RETENTION_MS` (90 days by default). Media lives in
  `<dataDir>/onebot/media`.
