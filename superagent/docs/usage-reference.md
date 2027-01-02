# OpenViking SuperAgent Features and Architecture

[Overview](../README.md) · [Quick start](../install.md)

Connect your local coding agent to Feishu / Lark, WeChat, Telegram, Slack, QQ (official bot or OneBot), DingTalk groups, and email events. Core maintains a shared Agent session and OpenViking space; independent Connector subprocesses handle message sources.

OpenViking SuperAgent makes Codex, TraeX, Claude, Pi, DeepSeek Harness (DSH), OpenCode, Antigravity, GitHub Copilot, Factory Droid, or Qoder a long-term collaborator. OpenViking retains context so you need not re-explain projects, while code, credentials, and local tools remain on your machine.

## Usage

1. Run the daemon on a Mac or Linux server and connect trusted direct chats and groups.
2. Send tasks directly, without mentioning the bot every time: investigate an error, shorten a README and open a PR, or summarize a discussion.
3. Use threads for focused discussions. The agent can execute coding tasks, invoke subagents, and work in other authorized chats when needed.

By default it responds to questions, tasks, and corrections, and usually stays silent for acknowledgments, thanks, chatter, and conversations between people. Chats share a working context, allowing follow-ups across chats and days.

## Why use it

- **Chat is the entry point; the agent remains your coding agent.** Request code, research, documents, and collaboration without copying tasks to a terminal.
- **Context lives in OpenViking.** Project knowledge, memory, and task resources are retained alongside each agent's own workspace and memory configuration.
- **Your machine stays under your control.** The daemon connects trusted messages to a local agent without moving the workspace to the cloud.
- **Run multiple agents.** Each has a separate Feishu profile, workspace, data directory, and OV configuration, sharing the console.

## Architecture

Core starts Connector subprocesses from the manifest. Feishu receives through lark-cli long connections; WeChat long-polls Tencent's `openclaw-weixin` iLink HTTP protocol; Telegram long-polls Bot API `getUpdates`; Slack uses Socket Mode WebSocket; QQ uses official Bot API WebSocket for direct chats; OneBot is the WebSocket client of a OneBot v11 implementation that drives a QQ account. Each emits a unified `EVENT` envelope into one `AgentRuntime`. Failures and reconnects are isolated: an expired WeChat login does not stop Feishu or the runtime.

Outbound runtimes use the same Agent tools, such as `send_message` and `reply_message`. Codex/TraeX/Claude/Pi/DSH/OpenCode/Antigravity/Copilot/Droid/Qoder share an MCP adapter, which forwards to Core's local socket. Core validates authority, freshness, routing, and content, writes a single `outbox` table, then invokes the Connector. Daemon failure notices and slash-command responses use the same path. See [Connector protocol 0.2](connector-protocol.md).

All sources write `connector_events`, deduplicated by source instance and event ID. Chat/message/reply routing is optional: GitHub issues and calendar reminders can enter with `kind`, `subject`, title, and body without pretending to be chat messages. Built-in connectors are Feishu, WeChat, Telegram, Slack, QQ, OneBot, DingTalk, and IMAP/SMTP email; new sources require a Connector. Non-chat events notify the owner through `notify_owner`, with Core selecting the owner's direct chat on the primary `channel`, rather than the agent choosing a destination. Incoming chat replies stay on the originating IM. The primary channel handles unsolicited notifications and email approvals.

Connectors establish the owner during self-check: Feishu's lark-cli user account, WeChat's scanning account, Telegram's one-time Start binding, Slack's direct-chat passphrase sender, QQ's verified direct-chat account, or the friend who sent OneBot's private-chat code. An external connector reports its owner from the program you configured. Protocol 0.2 was a direct pre-release schema change: use a new data directory; the old `inbound` table is not migrated.

### A connector you run yourself

For an IM that is not built in, add `externalConnectors` with an absolute `command`. Core starts that program as the connector. It speaks protocol 0.2 and keeps its own credentials. The id is listed in `connectors` and may be `channel`. `ovsa connector add <Git repository>` installs one for the machine, and each instance turns it on or off in `ovsa setup`. Details and the config fields are in [External Connector](external-connector.md).

## Installation

Use the pinned command in [install.md](../install.md), then `ovsa setup` to connect channels. Node is bundled, and the UI supports `--lang zh|en`. The unversioned installer and `latest` endpoint are currently unavailable. See the [configuration reference](installation-reference.md) for dependencies, setup, upgrades, rollback, autostart, multiple agents, and releases.

## Chat channels and email

Channel setup and supported behavior follow. [Attachments and cards](#attachments-and-cards) are described separately.

In a writable console, use **Channels** to give any secondary channel a local name when adding it or choose **Edit name** on its card. Clear the field to restore the automatic label. The console shows the full mailbox address or available bot identity alongside the name. WeChat does not supply the personal nickname through this connection, so it defaults to WeChat. Only one WeChat binding is supported per instance.

Instance settings preview three secondary channels, prioritizing those without a confirmed connection. Expand the list to see the remaining accounts. When more than six channels are configured, the Channels page supports search by name, platform or account, a **Needs attention** filter, and six cards per page.

Names are stored in the instance's optional `channelNames` map in `config.json`, keyed by connector instance ID (for example, `email-gmail` or `weixin`). Renaming does not restart the instance or change the account, routing or history.

### WeChat direct messages

Add a WeChat instance to `config.json`. `channel` is the compatibility field; `connectors` selects processes started by Core. `profile` belongs to Feishu's lark-cli and must be omitted for WeChat-only instances. `ovConfig` is required; `ovAutoRecall` defaults to `false`.

```json
{
  "id": "weixin",
  "displayName": "Weixin Pi",
  "channel": "weixin",
  "connectors": ["weixin"],
  "port": 3741,
  "dataDir": "/Users/you/.ov-superagent/data/weixin",
  "workspace": "/Users/you/Documents/work/weixin-workspace",
  "ovConfig": "/Users/you/.openviking/ovcli.conf.weixin",
  "model": "pi"
}
```

Codex, TraeX, Claude, Pi, DSH, OpenCode, Antigravity, Copilot, Droid and Qoder can be used. To share the session and OV space between Feishu and WeChat:

```json
{
  "channel": "lark",
  "connectors": ["lark", "weixin"],
  "model": "pi"
}
```

Run `ovsa login weixin`, choosing an instance if needed, or name it explicitly. Add WeChat to an existing instance through setup. Without `connectors`, the legacy single `channel` behavior remains.

For source development:

```bash
npm install
ovsa login weixin weixin
OV_SUPERAGENT_INSTANCE_ID=weixin npm run start:daemon
```

Scan the terminal QR code or open its backup link, then confirm on your phone. Credentials are stored in `dataDir/weixin/state.sqlite3`. Send the new bot contact text, images, or files. **Send it a message after every scan before expecting proactive messages**, including email notifications or approvals. One WeChat account can connect to only one bot; scanning another instance disconnects the previous one. Existing WeChat voice transcription enters as text. Only the scanning account can chat with the bot; other people and groups are unsupported.

Inbound media is downloaded from Tencent CDN, AES-decrypted, and stored in `dataDir/weixin/media`, with a 20 MiB per-file limit for downloads and outgoing workspace files and cleanup under the daemon retention policy. Raw audio/ASR, video, groups, quoted replies, and reactions are not implemented. The protocol is pinned to `Tencent/openclaw-weixin` 2.4.9; see its [notice](../packages/daemon/src/weixin/NOTICE.md) and [MIT license](../packages/daemon/src/weixin/LICENSE.openclaw-weixin).

### QQ direct messages

QQ uses official Bot API v2 and WebSocket, not a personal-account protocol, and needs no public webhook. In a release with QQ support:

1. Register at the [QQ developer platform](https://q.qq.com/#/) if needed, then create a separate bot at the [QQ bot entry](https://q.qq.com/qqbot/openclaw/), obtain AppID / AppSecret, and add it with your QQ account. These credentials work with OpenViking SuperAgent; OpenClaw need not be running.
2. Select QQ in setup, enter credentials (secret input is hidden), and ensure the bot is online with direct-message permission.
3. Send the complete `superagent-bind …` code shown in the terminal to the bot within three minutes. Only the matching direct message saves the account; another early sender does not become owner.
4. Send tasks after startup. Use `ovsa login qq [instance]` to rebind or change keys; the instance pauses during verification, resumes afterward, and retains old credentials on failure.

Only the bound owner's direct chats are processed. Text, images, files, quoted replies, and slash commands are supported. Text is plain, up to 4,000 characters. Files/downloads are limited to 20 MiB, with multipart upload from 5 MB; sending generic files depends on bot permissions. Groups, personal-account interception, audio, video, interactive buttons, and history search are unsupported. Only Tencent's MIT Node SDK is used for WebSocket, not a separate QR credential SDK.

QQ can be the primary channel for notifications and numbered email approvals, subject to proactive-message permissions and quota. Passive reply counters persist locally, with at most four replies and a maximum 60-minute window measured from message creation. The official page also mentions five minutes in a field description; earlier server rejection is returned as an error. Quota exhaustion, permission errors, expiry, and uncertain results do not trigger automatic proactive fallback or retries. See [QQ sending rules](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_openid_messages.post.html).

A QQ-only instance uses `"channel": "qq"`, `"connectors": ["qq"]`, and no `profile`; mixed instances are supported. Codex, TraeX, Claude, Pi, DSH, OpenCode, Antigravity, Copilot, Droid and Qoder are available. AppSecret, owner OpenID, and reply routes live in `<dataDir>/qq/state.sqlite3` (0600, parent 0700), not manifest/logs. Media lives in `<dataDir>/qq/media` with retention cleanup. Bind one local receiver and one instance per bot. WebSocket Resume is attempted within the same process; complete recovery of messages during process downtime is not guaranteed. Common ACK/outbox behavior is unchanged.

### Telegram direct messages

The official [Telegram Bot API](https://core.telegram.org/bots/api) uses long polling without public webhooks. OpenViking SuperAgent must reach `api.telegram.org` over HTTPS, and you need Telegram on your phone or desktop.

1. Send `/newbot` to official [@BotFather](https://t.me/BotFather), create a separate bot, and copy its token.
2. Select Telegram in setup. It can be primary or share an instance with Feishu, WeChat, and email.
3. Paste the token into hidden input, open the generated link or QR code, and click **Start** in the bot's direct chat within three minutes.
4. After startup, send tasks. `ovsa login telegram [instance]` changes tokens or binding, pausing the instance during verification and retaining old credentials until success.

Only the account completing the current random binding link can trigger the agent; other accounts, groups, and old binding commands are ignored. Ordinary bot direct chats are not end-to-end encrypted. Use one bot per instance with no competing poller. Existing webhooks cause refusal rather than automatic deletion of another service's configuration.

Text, images, files, quoted replies, primary notifications, and numbered email approvals are supported. Plain text is limited to 4,096 characters. Workspace files retain Core's **20 MiB** limit; JPEG/PNG files up to **10 MB** are sent as photos, larger ones as files. Incoming media downloads on demand, limited to **20 MB** by the hosted Bot API. Groups, voice transcription, video, button cards, reactions, and chat-history search are unsupported.

A Telegram-only instance uses `"channel": "telegram"`, `"connectors": ["telegram"]`, and no `profile`. A mixed example is `"connectors": ["lark", "telegram", "email"]`, with `profile` required for Feishu. Codex, TraeX, Claude, Pi, DSH, OpenCode, Antigravity, Copilot, Droid and Qoder are supported.

Tokens, owner/chat IDs, receive cursors, and reply routes live in `<dataDir>/telegram/state.sqlite3` (0600, parent 0700), not manifest/logs. Media lives in `<dataDir>/telegram/media` and expires under retention. Telegram retains pending updates for at most 24 hours. Reception uses protocol 0.2 stdout delivery/cursors without an additional Core durable ACK guarantee. Sending retries only explicit `429 retry_after` responses within limits; uncertain network outcomes are not automatically resent.

### Slack

Use an internal app in your workspace with [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode), requiring HTTPS/WSS access to `slack.com` but no public callback. Use one app per instance: Slack distributes events randomly among an app's connections, so competing receivers lose messages. OpenViking SuperAgent stops with an explanation when it detects this.

1. Select Slack in setup.
2. Open the terminal link and create an app with its prefilled configuration. Alternatively use **Create New App → From a manifest** at [api.slack.com/apps](https://api.slack.com/apps) with `<dataDir>/slack/app-manifest.json`. Workspace approval may be required. For an existing app, enable Socket Mode and App Home messaging, add manifest subscriptions/scopes, and reinstall. Token Rotation is unsupported; stop any previous receiver.
3. **Install to Workspace** and copy the Bot User OAuth Token (`xoxb-`) from OAuth & Permissions. Create an App-Level Token (`xapp-`) with `connections:write` under Basic Information. Paste both into hidden terminal input.
4. Send the one-time `superagent-xxxxxxxx` passphrase to the bot in a direct chat within five minutes; its sender becomes owner. `ovsa login slack [instance]` rebinds tokens or owner, pausing the instance during validation; messages received during this pause are replayed afterward.

Anyone in the workspace can directly message the bot. Invite it to channels with `/invite @bot`; whether a channel message that does not mention it wakes the agent depends on the channel's [level](#what-wakes-the-agent-in-groups), and the agent decides whether to answer. Slack Connect inputs carry `external=true` and follow external-group privacy boundaries. Other apps' messages carry `sender=bot` and `bots_since_human=N`. The agent decides whether another response helps. A fuse blocks further replies after 20 bot-message responses in a channel/thread with no intervening human message, notifying the owner once. Human input resets it. Set `OV_SUPERAGENT_BOT_REPLY_FUSE` to change the threshold, or `0` to disable it. Feishu uses the same mechanism.

Slack has no quoted replies: replying to a channel message starts/continues its thread; thread input stays there. Markdown converts to Slack syntax, with a 12,000-character limit and longer content sent as files. `@channel` and `@here` are suppressed. Text, files (workspace limit 20 MiB; incoming files downloaded on demand), mentions, reactions, and retraction are supported; button cards and search are not. Email approval uses numbered messages such as `发送 N` (send N). Slack intercepts slash commands, so prefix OpenViking SuperAgent commands with a space, e.g. ` /new`.

`list_chat_members` pages through channel/direct-chat members and returns IDs, display names, and known bot/self/deactivated flags. Names can be used in `mention_names`; use IDs for duplicates. Page size defaults to 100, maximum 200, with `next_cursor`. Unavailable profiles retain their IDs and an explicit unknown marker rather than being classified as human. New-app templates include these permissions; existing apps need [additional authorization](installation-reference.md#slack-setup). Missing scopes affect this query only.

Read-only queries use `Agent → Core → Slack Connector → official Slack CLI`. `list_chats` lists joined group conversations, `list_chat_messages` reads newest first, and `list_thread_messages` reads oldest first including the root. Members and profiles use the CLI too. Each call returns one page; continue with `next_cursor` when `has_more`, even if name filtering emptied the current page. History/threads allow at most 50 messages per page and bot identity only, including authorized pre-binding and bot messages. Full returned `message_id` / `thread_id` values work for replies, thread reads, and downloads. History is context only, never requeued or valid as `decision_id`. Mixed instances can specify `source: "slack"`.

Official [Slack CLI](https://github.com/slackapi/slack-cli) 4.10.0 is bundled at `bin/slack` or installed by `npm run setup`. The Connector uses `slack api` for allowlisted read-only calls and manages temporary configuration, token environment, and timeouts. Core does not execute the CLI; the agent does not receive the bot token. Socket Mode reception and Web API sending, reactions, retraction, and file transfer remain in the Connector.

Slack-only instances use `"channel": "slack"`, `"connectors": ["slack"]`, and no `profile`; Codex, TraeX, Claude, Pi, DSH, OpenCode, Antigravity, Copilot, Droid and Qoder are supported. Tokens, owner, routes, display-name cache, and pending messages live in `<dataDir>/slack/state.sqlite3` (0600, parent 0700), not manifest/logs. Messages persist before ACK, surviving Connector restarts. Slack retries only briefly during total daemon downtime, so longer outages can lose messages. Slack provides no idempotency key; uncertain sends are not automatically retried.

### QQ over OneBot

The `onebot` Connector speaks through an ordinary QQ account driven by a OneBot v11 implementation (written against the NapCat source, tested against a simulated OneBot server and run against a live NapCat account; LLOneBot and Lagrange.OneBot differ in a few features and have not been run live). Unlike the official QQ bot above, it can join groups and read history. QQ may restrict an account driven by a third-party client: use one you can afford to lose. OpenViking SuperAgent is the client of the implementation's WebSocket server and needs no public address.

1. Add a WebSocket server with a token to the implementation (NapCat: `websocketServers`, `messagePostFormat: array`), reachable only from your machine or private network.
2. Select OneBot in setup and enter the address and the access token (hidden input; required).
3. Send the one-time `superagent-xxxxxxxx` code to the account in a private message from your own QQ (a friend of the account) within five minutes; you become owner. Setup lists the account's groups. `ovsa login onebot [instance]` changes the address, token or owner and keeps the old account on failure.
4. Every group the account is in is connected. In `<dataDir>/onebot/config.json`, set a group's number under `"groups"` to `"off"` (not connected) or `"on"`, and `"*"` for every group not named. The file is reread when it changes. Which lines in a connected group wake the agent is the group's [level](#what-wakes-the-agent-in-groups), as for every Connector.

A newly connected account follows, and may speak in, every group it is in, and any member of those groups can address the agent. If the account is in groups the agent should stay out of, use `{"groups": {"*": "off"}}` and name the groups it should join with `"on"`. Groups that are not `"off"` and your private chat are connected (`"private": "friends"` connects every friend's private chat). Other messages are dropped before they are stored, and the agent cannot send to other chats. If another bot program shares the account, list its command prefixes in `commandPrefixes` and make that program answer only its own commands. What it, or you by hand, sends from the account reaches the agent as context in a group and is not shown in a private chat. See [OneBot Connector](onebot-connector.md) for the policy keys and the implementation differences.

Text is plain, up to 4,000 characters. Files are up to 20 MiB; images are sent as images. Quoted replies, @mentions by name or QQ number in groups, reactions on group messages (NapCat and LLOneBot), retraction of the agent's own messages, attachment downloads (images, files, videos, voice and stickers; a forwarded chat as a text transcript with its attachments), `list_chats` for the account's groups that are not `"off"` and the private chats it reaches, `list_chat_members` for groups, and paged `list_chat_messages` are supported. Each line carries the sender's QQ number as `user_id=`; reactions to the agent's newest message in a group and recalls of group messages it was shown arrive as lines. Threads, cards, search, temporary sessions and @全体成员 are not. Messages that arrive while OpenViking SuperAgent is disconnected are not delivered later; the agent can read them with `list_chat_messages`.

A OneBot-only instance uses `"channel": "onebot"`, `"connectors": ["onebot"]`, and no `profile`; Codex, TraeX, Claude, Pi, DSH, OpenCode, Antigravity, Copilot, Droid and Qoder are supported. It can be the primary channel. The address, token, owner, routes, and lines waiting for delivery live in `<dataDir>/onebot/state.sqlite3` (0600, parent 0700), not manifest/logs; media lives in `<dataDir>/onebot/media` with retention cleanup. Every member of a connected group can talk to an agent that runs commands in its workspace: set every group you do not trust to `"off"` (or `"*"` to `"off"`) and run the instance isolated. OneBot has no idempotency key: a failed send, whether or not it reached the server, is not retried automatically.


### DingTalk groups

DingTalk receives internal group text that mentions the robot. It posts Markdown replies to the originating group and can deliver native timer reminders to the same group. Configure it as a secondary Connector alongside a primary IM with owner direct messages. Setup and credential rotation are documented in [DingTalk group setup](installation-reference.md#dingtalk-group-setup).

### Email

The email Connector watches IMAP read-only: it does not mark messages read, move, or delete them. SMTP sends replies. Each configured mailbox runs as a separate Connector subprocess, such as `email-gmail` or `email-qq`; bad passwords or rate limits back off independently. The agent decides whether incoming mail merits an owner notification on the primary IM. By default it **does not send email itself**: whether asked or acting on its own judgment, it drafts a reply and Core presents sender account, recipient, subject, and body for owner approval. That default is one line in the Soul; change it to let the agent send mail through a mail tool you have already signed in on the machine.

- With Feishu as primary, edit the draft body in a card and click Send or cancel.
- With WeChat, Telegram, Slack, QQ, or OneBot, use numbered messages: `发送 3` sends, `不发 3` discards, and `修改 3 新的正文` replaces draft 3 with the supplied body. These are literal Chinese command forms; an edited draft is shown again and still needs explicit send approval. Asking the agent to redraft invalidates the old number. Core handles exact-format owner direct messages without invoking the agent.

Before delivery to the agent, each email is stored in the instance's private OV area, `viking://~/resources/emails/<email>/`. `body.md` contains subject, addresses, time, attachment list, and full body. Attachment text is under `attachments/<number>-<filename>/full/`: OV parses PDF, Word, Excel, PPT, HTML, and text into Markdown; textual forwarded mail and calendar invitations remain as text. Images, archives, and inline body images are not stored. Because one OV file has one vector based on roughly its first 4,096 tokens, long bodies/attachments also get sibling `chunks/` for recall. The agent always reads the full text, starting at the matching position when a chunk is recalled. `vectors_only` avoids LLM summaries. The agent initially receives addresses, storage location, attachment list, and the first 500 characters; `read_email` reads full body or attachments. During OV outages, the first 6,000 body characters are delivered directly and attachments are unavailable.

Only the owner can approve, once, within three days. Initial startup watches only subsequently arriving mail. List/subscription mail is marked `kind=email.list`; automatic replies, most bounces, and the bot's own replies are skipped. Automated alerts such as security or task-failure notifications still reach the agent.

Select email in setup for new or existing instances and add one or more accounts. Gmail, QQ, and 163/126/yeah.net have presets; other servers are manual. IMAP and SMTP are tested before saving. The edit menu adds accounts, changes passwords, or removes accounts; `ovsa login email` is quicker for password changes. Replies use the receiving mailbox, shown on the draft.

Account files are `~/.ov-superagent/email/<instance>/<account>.json` (0600), referenced by the instance:

```json
{
  "id": "primary",
  "channel": "lark",
  "connectors": ["lark", "email"],
  "emailAccounts": [
    { "id": "email-gmail", "config": "/Users/you/.ov-superagent/email/primary/email-gmail.json" },
    { "id": "email-qq", "config": "/Users/you/.ov-superagent/email/primary/email-qq.json" }
  ]
}
```

Account IDs start with `email-` and use lowercase letters, digits, and hyphens. Handwritten account files must have mode 0600 and must not be placed in `env`:

```json
{
  "address": "you@gmail.com",
  "password": "<app-password>",
  "imap": { "host": "imap.gmail.com", "port": 993 },
  "smtp": { "host": "smtp.gmail.com", "port": 465 }
}
```

Optional `imap.mailbox` selects one folder, default `INBOX`, e.g. `"imap": { "host": "imap.example.com", "port": 993, "mailbox": "Projects" }`. Case and spaces are preserved (only INBOX is case-insensitive), including non-ASCII names. A newly watched folder starts with future mail rather than importing existing messages. Returning to a previously watched folder resumes its cursor. Folder identities are independent; old INBOX mail and archives remain readable/replyable.

For several folders, replace `imap.mailbox` with `imap.mailboxes`, e.g. `["INBOX", "Projects", "Projects/Alerts"]`, up to 100; the two settings are mutually exclusive. Single folders use server-supported IDLE. Multiple folders are read-only polled with sequential EXAMINE on one connection, waiting 60 seconds after each round by default; `imap.pollIntervalSeconds` accepts 15–3600. IDLE watches only the selected folder, not every folder through one INBOX subscription.

Each folder tracks UIDVALIDITY and UID separately. Permission failures or deletion do not block other folders; reconnect resumes cursors with backoff. Renumbering resets only that folder and follows the new-mail-only rule. Each round processes at most the latest 50 pending messages per folder and skips excess (the SEARCH response itself is not bounded). Attachments can lengthen rounds. Copies/moves can notify again because the destination has a new IMAP identity; Message-ID is not globally deduplicated.

To discover new folders, use `imap.discovery`, mutually exclusive with `mailbox` / `mailboxes`. This is the account file's `imap` object:

```json
{
  "host": "imap.example.com",
  "port": 993,
  "pollIntervalSeconds": 60,
  "discovery": {
    "roots": ["INBOX", "Projects"],
    "exclude": ["Projects/Trash"],
    "refreshIntervalSeconds": 300
  }
}
```

`LIST "" "*"` finds selectable folders; server hierarchy delimiters determine roots and descendants, so `Projects` does not match `ProjectsOld`. Empty `roots` means all selectable folders; exclusions include descendants. Explicitly exclude provider-specific Trash/Sent names; purposes are not guessed. Discovery always polls and refreshes every 300 seconds by default (15–86400 allowed, also affected by processing/poll time). More than 100 matches rejects that refresh; narrow the scope. Failure retains the last successful list. Deleted folders retain cursors for reappearance; newly discovered folders notify only future mail. Logs record counts in `email_mailboxes_discovered` and failures in `email_mailbox_discovery_failed`, never silently falling back to INBOX.

Protocol references: [RFC 9051](https://www.rfc-editor.org/rfc/rfc9051.html) for mailbox, UIDVALIDITY, UID, and LIST; [RFC 2177](https://www.rfc-editor.org/rfc/rfc2177.html) for IDLE; [RFC 3501 §5.1.3](https://www.rfc-editor.org/rfc/rfc3501.html#section-5.1.3) for IMAP4rev1 non-ASCII names. NOTIFY / OBJECTID are not implemented.

`password` is a per-account third-party app password shared by IMAP and SMTP. Gmail requires two-step verification and an app password without spaces; QQ/163 call it an authorization code and require enabling IMAP/SMTP. SMTP uses implicit TLS on 465 and STARTTLS elsewhere, overridable with `smtp.secure`. Optional `username` defaults to `address`; `name` sets the reply sender name. OAuth-only providers such as Outlook are not supported here.

## Attachments and cards

Text bodies keep the shared `markdown` tool field. The Lark IM adapter selects native text (`--text`) for ordinary bodies and rich-text posts (`--markdown`) for recognized Markdown formatting. Detection covers common block and inline syntax, not the full Markdown grammar; it never rewrites the body. Bare URLs, Feishu emoji, newlines and mentions alone stay text. Use cards for custom layout and choices for interactive questions. No new tool argument is needed. Mentions, threads, interim delivery and trimming retain their existing behavior. Document comments and other connectors retain their existing paths. Worker drafts default to plain text, with Markdown when needed and no Lark styling tags or delivery-tool fields. The self-hosted runtime that invokes Lark CLI directly uses CLI flags rather than this adapter.

`send_message` / `reply_message` accept exactly one of `markdown`, `file_path`, `file_key`, `sticker`, `card`, or `choices`. WeChat, Telegram, Slack, QQ, and OneBot support only `markdown` and `file_path`. DingTalk supports `markdown` in groups. Files are workspace-relative and at most 20 MiB; images are sent as images. On Lark, `file_path` audio (.opus/.ogg that is Ogg Opus as it is, mp3/wav/m4a and similar converted with ffmpeg) is sent as a voice message, and .mp4/.mov as a video. Inline Card 1.0/2.0 is limited to 30 KiB. On Lark, an inbound sticker shows as `[sticker file_key=...]`; `get_message_media` with that key returns the sticker image (or a note that it could not be read), and the `sticker` body sends an existing sticker by that file_key (no upload). Thread files/cards use replies with `reply_in_thread: true`.

Two Lark voice trade-offs are chosen per instance, both off by default. For a managed instance `agents[].larkVoiceExactDuration` and `agents[].larkVoiceFileFallback` in `config.json` are what count: setup and daemon start pin them into the daemon environment, an omitted field is pinned to `false`, and they override whatever the surrounding environment holds. `OV_SUPERAGENT_LARK_VOICE_EXACT_DURATION` / `OV_SUPERAGENT_LARK_VOICE_FILE_FALLBACK` are the same settings for a daemon started without a manifest.

`larkVoiceExactDuration: true` uploads the Ogg Opus itself, with the length the granule gives in milliseconds, and sends the returned file key; left off, lark-cli's single `--audio` call does the upload and rounds the length up to whole seconds (13.0 s becomes 14 000 ms). The exact value still counts Opus pre-skip (the playable audio is a few milliseconds shorter), and what the bubble finally displays has to be confirmed with a real send. The exact length costs one more lark-cli call, and that upload is not covered by the send's idempotency key, so a failed send leaves an unused file key (logged as `lark_voice_upload_orphaned`).

`larkVoiceFileFallback: true` sends audio that cannot become a voice message (no `ffmpeg`, or a container it cannot read) as a file attachment instead of failing the delivery. That is two lark-cli calls, upload then send: the file is uploaded as `stream` (an `.opus`/`.ogg` name would be typed opus and Lark rejects an opus-typed file message with 230055) and sent by key with the original name, thread and idempotency flags. An upload that fails ends the delivery with nothing sent; a send that fails after the upload leaves the same unused file key. The daemon reserves the second call in the delivery timeout whenever this setting could add it.

`choices` sends a single-choice button question and returns immediately. After a click, the daemon validates answerer, expiry, and duplicate submissions, delivers a new input, and best-effort updates the card. Question state and thread routes persist in SQLite. Ordinary cards also enter the agent, showing `[card]` when text is unavailable. See [message formats](../packages/daemon/agent/lark-message-formats.md). Outbound schemas are runtime-independent; only Agent-tool cards register callbacks.

Enable long-connection `card.action.trigger` in Feishu callback configuration before deployment; see [manual setup](installation-reference.md#manual-feishu-setup).

## Interaction rules

- In a connected IM direct chat, `/primary` selects that IM as primary; `/primary status` shows the primary and current IM. Only its bound owner can use these, never groups. In Slack, prefix a space. Changes persist immediately without restart or task interruption. New notifications/approvals move to the new IM; pending approvals remain on the original one. Selecting the current IM is a no-op. Unavailable connections, unbound owners, or save failures preserve the old setting. WeChat warns that proactive delivery needs recent context and may require another incoming message. An already open setup wizard refuses to overwrite a concurrent command change; restart setup.
- All connected chats can request workspace writes, so connect only trusted chats.
- Chats share one global runtime/session. Inputs interleave with `chat=` identifying their origins.
- Group batching lasts 400 ms from the first pending message; later arrivals do not reset it. Chat/thread queues expire independently. Active Codex/TraeX/Claude/Pi/DSH/OpenCode/Antigravity/Copilot/Droid turns receive immediate steering: a message that arrives mid-turn is folded into the live turn. Qoder folds it in too: its worker reads a message written mid-turn before its next model request and answers both with one result (qoderclicn 1.1.104). A steer the CLI refuses, or one that loses the race with the end of the turn, starts the next turn instead.
- Questions, tasks, corrections, and meaningful follow-ups usually receive replies. Acknowledgments, thanks, chatter, status broadcasts, conversations between people, and already answered questions usually do not.
- Images, files, audio, and video enter as restricted resource references. Codex/TraeX/Claude/Pi/DSH/OpenCode/Antigravity/Copilot/Droid/Qoder use `get_message_media` with image/file keys (WeChat/Telegram/QQ/OneBot use message ID; Slack uses message and file IDs). Images are supplied through tool results, not embedded in the inbound prompt. Unknown message types do not trigger replies.
  Inline image preparation allows two in-flight images per MCP adapter or shared host process. Separate router and worker MCP processes each have their own two slots, so this is not an instance-wide concurrency or memory bound. DSH handlers in the same shared host process share one budget. Queued images are read only after a slot is available; image blocks within each call keep their input order. Cancellation removes queued images before they are read and stops the rest of that call's batch. An already-started resize retains its slot until it finishes.
- Slash commands are handled by the daemon without waiting for the model: `/new`, `/help`, `/status`, `/runtime` (alias `/run`), `/model`, `/effort`, `/primary`, `/worker`, `/tasks`, and `/task`. A group line in Lark runs a command only when it @mentions the bot itself, and only the read-only `/help`, `/status`, `/tasks` and `/task` (group commands are Lark-only for now: Slack and OneBot keep the display name of a mention in the text, so their group line would not parse; direct chats keep every command on every Connector); other commands, `stop` and settings changes stay in the owner's direct chat. `/new` starts a clean session in a second instance of the runtime, started beside the one in use: the local epoch is committed only once that instance is up, and then the old instance is stopped. If it does not come up, the old instance and its session go on as they were. The turn `/new` interrupts is not continued; inputs the runtime had accepted but not started go to the new session. Runtime switching supports Codex, TraeX, Claude, Pi, DSH, OpenCode, Antigravity, Copilot, Droid, and Qoder; selecting the same runtime preserves the session. `/runtime` and its card offer only the runtimes this machine can start: the command the daemon would spawn resolves on its own PATH (it looks no further than that, so an install that runs on Pi and DSH does not offer codex or claude); Qoder needs the site's CLI, `qoderclicn` or `qodercli`, found the way the daemon would find it. A runtime already in use stays listed even if the probe no longer finds it. Successful switches save both manifest and SQLite state and survive restart; setup reconciles desired configuration with actual runtime state. Cross-runtime switching retires the native session, restores the target's last model, and attaches recent raw OV history to the first real input; older raw messages are available through archive queries. A `/runtime` that interrupts work does not leave it to history: the inputs the interrupted turn held, and any the old runtime still had queued, that have no decision yet (no final delivery or stay_silent) start the target's first turn, in order and before anything that arrived meanwhile, so nobody has to send them again; the command's reply says how many. A one-time `[daemon notice]` in front of them says the previous runtime was stopped mid-work, that its reasoning and tool results did not carry over, quotes what it had already sent after the first of them (at most ten lines; the OV history ends before that input), and asks the model to check files and commands before redoing anything. If the switch fails, the same inputs are handed back to the old runtime, whose session still has the work. Automatic fallback and its timed return keep their own handling. `/model` affects only the current runtime (e.g. Claude `sonnet`, Antigravity `gemini-3.8-flash-low`, Qoder `auto`, or Pi/DSH/OpenCode `provider/id`), without implicit runtime or session switching. Claude's CLI supplies names, version IDs, and efforts. Model/effort changes apply next turn, preserving the current turn and context. Effort candidates are validated against the model; unavailable capabilities are not guessed. When changing model, retain a supported effort, otherwise use its declared default, then supported medium or first option, and report the adjustment. Remove effort overrides for models explicitly lacking support. Unknown capabilities preserve settings and request retry. Unavailable saved models fall back to the runtime default, but discovery failure is not proof a model is absent; fallback is saved only after successful switching. `/status` reports main-model sampling and duration, showing idle while it waits for tools/subagents; with the workers scheduler it adds one line counting the background tasks at work. `/tasks` in the owner's direct chat shows the workers scheduler's tasks from every chat: live ones with what each is doing (running and for how long, queued, waiting for whom), the last five that ended, whether each latest result reached the requester, and the worker slots in use; `/tasks t12` shows one task's request, follow-ups (read, unread, handed back), reports and their delivery, artifacts and last failure; `/tasks stop t12 [reason]` stops a live task and hands back the follow-ups its worker never read. In a Lark group, a user who @mentions the bot gets the same task cards scoped to that group: `/tasks` lists the group's tasks and worker slot counts; `/task <id>` opens one of that group's tasks. Group task cards have no refresh button or task selector; the owner's direct-chat cards retain both. `/task <id>` also works in the owner's direct chat, alongside `/tasks <id>`. Group `/status` sends the same instance status card as a direct chat, including Runtime, model, effort and worker counts. `/workers` has been removed from both groups and direct chats; in the owner's direct chat `/worker` opens the owner-only Worker settings card for Runtime, model, effort, fallback runtime, concurrent worker count and follow-up reserved slots. The card's slot dropdowns list only common values (1–8 concurrent, 0–4 reserved) plus the current value and the instance default; the full range (1–64 and 0–64) is set by the text command `/worker slots <n> [reserved <m>]`, where `default` clears an override. Worker settings apply to new tasks, queued tasks (slot changes take effect immediately) and reopened rounds whose session cannot continue; ongoing sessions retain their settings unless the runtime becomes unavailable (see `docs/scheduler.md`). Prompt/code updates require a published release via `ovsa upgrade <instance-id>`.
- After ten minutes without successful outbound delivery, subsequent trusted input metadata gets `idle=<seconds>s`; no reaction is sent automatically. For genuinely long work, Codex/TraeX/Claude/Pi/DSH/OpenCode/Antigravity/Copilot/Droid/Qoder may add temporary `OnIt` via `react_to_message`. Short tasks and ignored group messages create no extra noise; silence does not consume the idle window. Core tracks exact `reaction_id` values in memory per chat/thread and removes them on the next successful final text/reaction or when the turn ends, fails, or is abandoned. No polling/database scan is used. Deletion failure or SIGKILL may leave a reaction behind; this is best-effort UX. `OV_SUPERAGENT_IDLE_REACTION_AFTER_MS=0` disables the hint.
- The instance's Role (its soul) lives at `viking://~/SOUL.md` of the instance's own OV user by default, or at `agents[].soulUri`: another `viking://` address or an absolute local file path. The root file is a setting, not a memory. An older manifest that omitted `soulUri` falls back to `viking://~/memories/soul.md` only when the root file is absent or empty, so root `SOUL.md` wins when both exist. This automatic legacy behavior is a bounded migration aid and will be removed no later than March 31, 2027; move the contents to root `SOUL.md` before then. Setup pins that historical address when the instance is next saved, while preserving every explicitly configured address. Explicit custom `soulUri` values remain configurable after the automatic compatibility is removed. The daemon reads the selected file at daemon start, before a `/runtime` switch, and on `/new`. A changed Soul rebuilds the backend; restart to pick up packaged protocol changes. With an unreadable or empty Soul on startup, the agent has the system protocols and the pointer to its Soul. Setup seeds an empty Soul from the bundled habits and a built-in role, `colleague` (AI coworker collaborating in work groups) or `qa` (verified product answers with privacy and topic boundaries), and asks before replacing one that has text. Existing Souls, including those seeded by older releases, keep their contents on upgrade. Use [Persona & chats](#persona--chats) to edit the selected source. After editing the file directly in OpenViking or on disk, reload it with `/new`. Owner/product knowledge belongs in OV memory, not the soul. `agents[].role` from older releases is ignored.
- **Group sharing on upgrade.** Existing instances keep their own Soul. To adopt the new defaults, copy the desired rules from [Sharing in groups](../packages/daemon/agent/SOUL.md#sharing-in-groups) into your Soul and reload with `/new`.
- Conversation policy assembles system protocols first, then the active instance Soul. Memory lookup is part of the built-in OpenViking policy; task routing, acknowledgement delivery flags, and report settlement remain built-in. The Soul is ordinary Markdown loaded in full by the main conversation runtimes; connector and tool preferences apply only in their supported context. The Soul controls voice, length, message rhythm, task acknowledgements, unsolicited progress, and participation within system boundaries; it may further restrict authorization and disclosure. Identity, actual capabilities, privacy, delivery and task protocols remain binding. Workers load a fixed bundled execution policy without the instance Soul; their task preferences cannot override policy or tool permissions. Worker runtime, model and effort remain independently configurable. See [conversation policy](conversation-policy.md) for the template map.

- Setup's instance **Other settings** toggles meeting notes, sets **Group chats** (群聊回应), one of three: *when someone asks for it* (有人找它时, level `mention`), *when AI finds it relevant* (AI 判断相关时, level `smart`; picked with no judging model set, it sets one up next) or *every message* (每条消息, level `all`), the default level of [what wakes the agent in groups](#what-wakes-the-agent-in-groups); once one is set, **Judging model** (判断用的小模型) changes or removes the judge of [`smart`](#smart-and-its-judge). Save/restart applies changes. A new `colleague` instance starts at `mention`, a `qa` instance at `all`; the first Feishu colleague also enables meeting notes. The confirmation screen lists defaults. These fields may also be edited in `config.json`. Saving an instance drops the retired `explicitSilence`, `stagedReplies` and `naturalWriting` fields; until then they are reported as ignored.
- `agents[].meetingNotes` stores enabled smart notes and transcripts from your Feishu meetings in private OV `viking://~/resources/meetings/<meeting_id>/`: `note.md`, `transcript.md`, and long-text recall `chunks/`. The agent reads full text with `read_meeting_note`. At startup and every 15 minutes it queries recent meetings as the owner, initially looking back 30 days, and checks new/waiting meetings. Notes generally appear 1–4 minutes after meetings and are archived about 15–20 minutes later; after two hours without notes, polling stops for that meeting. No Feishu events or extra app configuration are needed; ingestion does not wake the agent or send messages. Minutes without read permission are not stored; linked documents are read on demand, not copied. Enable this on only one instance per machine to avoid duplicate ingestion. The first Feishu colleague defaults on, QA off; disable the old instance before moving it. State is `<dataDir>/meeting-notes/meetings.sqlite3`, with waiting/pending/stored/none/skipped/failed per meeting.
- Explicit silence is always on: each input requires a delivery or `stay_silent`, recorded in SQLite `decisions`; every chat input needs its own decision. On an action, `decision_id` is only the freshness fence (the newest input seen there), while `covers` lists exactly the inputs the action settles; omitted `covers` means the one input a delivery answers (`response_to_id`, else the message it replies or reacts to, else `decision_id`), and `decision_id` alone for `stay_silent`. Undecided inputs are offered again with `undecided=1` at turn end, up to two times by default (`OV_SUPERAGENT_DECISION_REMINDER_LIMIT`, 0–100), then recorded missing. Each reminder keeps the original seq so the next turn can settle it. An input whose delivery the freshness fence rejected gets one extra reminder first, from a timer, if still undecided 60 s later (`OV_SUPERAGENT_DECISION_REMINDER_DELAY_MS`). Reactions need no decision. The former `agents[].explicitSilence` is ignored; an instance that had it set to false gets a new policyHash, so its first turn after the upgrade starts a new session.
- With the bundled Soul, the agent answers simple questions directly and skips routine acknowledgements for new, resumed or queued tasks and follow-up details. If a wait warrants it, the agent may use `react_to_message` to add a temporary `OnIt`. If the reaction fails or is unavailable, as on WeChat and Telegram, the agent does not automatically send a text acknowledgement instead. Explicit requests for text and custom Soul preferences still apply within channel limits. The active Soul guides when to share verified progress. The final answer should stand on its own.
- Interim delivery accounting is always on. A temporary `OnIt` leaves the decision open. An ordinary reaction is a final delivery. A necessary question is that turn's final response; elapsed time is never consent. Intermediate `send_message`/`reply_message` calls use `interim: true` in the originating chat/thread. They support text and, on connectors that support stickers, stickers before the final part of a multi-message reply. They neither complete the decision nor remove `OnIt`. The former `agents[].stagedReplies` is ignored; an instance that had it off gets a new policyHash, so its first turn after the upgrade starts a new session.
- An instance runs the **workers** scheduler unless `agents[].scheduler` says otherwise; `ovsa setup` writes `workers` for a new instance on Pi, Codex, TraeX, Claude Code, Qoder or Antigravity and `legacy` on other runtimes, and keeps the value when an instance is edited. With legacy, every input goes into the running turn as soon as it arrives. With `agents[].scheduler: "inbox"`, an input that arrives while the model works waits in an inbox instead. About 3 seconds after the first of a burst, the model gets one `[daemon inbox]` notice naming the chats with waiting inputs (count, latest senders, `owner=1`/`mention=me`), never their text; it reads them oldest first with the `message_check` tool at a checkpoint in its work. When the runtime is idle, waiting inputs start a turn by themselves (a direct line at once, a group line after the usual 400 ms burst window). A delivery held by the freshness fence while newer input there is still waiting delivers that input right away. Waiting inputs are kept in SQLite `inbox_pending` and delivered after a restart (up to the event age limit). Legacy keeps prompt, tools, policyHash and database exactly as before. Changing the setting changes policyHash. OpenCode, which cannot take input mid-turn, gets no notices and reads waiting inputs when its turn ends. With `agents[].scheduler: "workers"` the inbox comes with workers: the main session routes, answers what is quick, and hands longer work to worker sessions on Pi, Codex, TraeX, Claude Code, Qoder or Antigravity (the router's runtime unless the owner's `/worker` card sets another) with `task(action="create")`; it relays each worker's `[task report]` where the request was made, so it stays the only one that messages people. See [scheduler.md](scheduler.md).
- `agents[].workerProfiles` lets the router choose among [owner-approved worker profiles](scheduler.md#worker-profiles) for each new owner task. Each profile sets a runtime, role and optional model, effort and skill references. Manage the list in **Instance settings → Worker Profiles** or edit `config.json`. Omit the list to hide the profile option.
- `agents[].taskWorkerChoice` (default `true`; setup does not ask it, and `false` in `config.json` turns it off; a value an earlier setup saved stays as written) lets the router choose one task's worker runtime, model and effort over the workers' settings: the ones the owner names in their request, and a stronger or lighter model or effort when the work clearly calls for it. Off, `task(action="create")` has no such fields, so a named runtime or model takes no effect and the router tells the person it is not applied. On, only the owner's request chooses them; a runtime must be one that can start on this machine, and a model one the runtime lists here where it lists them in full (Codex, TraeX, Pi, Antigravity). Switching it changes only `task(action="create")`, not the model's session. The owner's `/worker` card shows the setting and lets the owner switch it between default (`config.json`), on, and off with SQLite persistence (Core applies it immediately; a router session sees newly added fields on its next tool list, runtime switch, or restart). The toggle does not affect [worker profiles](scheduler.md#worker-profiles): `worker_profile` stays offered while it is off. See [scheduler.md](scheduler.md#a-tasks-own-runtime-model-and-effort).
- `agents[].taskProgress` (default `false`; setup's Other settings, 任务中途进展 / Mid-task updates, shown for an instance on the workers scheduler) lets a worker's verified interim result reach the requester before the task's report. The worker files it with `task_report(state="progress", public_progress=...)`; the daemon hands the first of a request to the router at once and a later one at most every 5 minutes, newest first; the router tells the requester only when its Soul's rules for showing work in progress call for it, in its own words, as an interim reply to the request (`send_task_progress`), at most 3 times per request. Off, workers cannot file one and the router has no such tool. Only requests made by a person in a Lark group or direct chat take updates. Details: [Interim results](scheduler.md).
- Anyone can request research, documents, and similar work. lark-cli acts only as bot or owner, so actions in another person's own account (their calendar/tasks/meetings) are unavailable; the agent should explain and supply details they can add themselves.
- Replies quoting an agent message carry `reply_to=me` and a `quote=` excerpt to relate delayed answers to the original question. Replies quoting someone else's message carry `reply_to=<name>` and a `quote=` excerpt of that message; a quoted message the daemon has not seen carries its full id (`reply_to=<message id>`).
- Feishu document-comment mentions and replies to comments the bot joined wake it. A document is `chat=doc:<type>:<token>` and each comment is a thread. The bot reads the comment, referenced passage, prior replies, and title as bot; read failures still wake the model with an explanation. `reply_message` answers in plain text only. Resolved/whole-document comments cannot accept replies, so a new whole-document comment mentions the asker. Everyone with document access can see it; group privacy rules apply. The API has no idempotency key, so uncertain replies are not retried. Only comments on documents shared with the bot are received.
- Failed model calls produce a programmatic quoted failure notice with the actual error instead of silently losing the message.
- Core cancels a turn after three ineffective repeated actions on the same input since the last effective action (delivery, decision, timer creation/deletion). Duplicate silence, sends, or identical timers count despite wording changes; queries neither count nor reset the counter. Every runtime cancels in place without replacing process/session. No failure notice is sent for the first cancellation; pending input continues, and undecided chat/non-chat inputs are offered once more, with `undecided=1`. A second cancellation for that input stops replay and sends a failure notice. The next turn receives an explanation. A second cancellation within ten minutes, or a turn still active 30 seconds after cancellation, creates a new native session with recent history while preserving cognition epoch. Activity records the cancellation. Repeated file reads/commands are not detected.

Codex/TraeX/Claude/Pi/DSH/OpenCode/Antigravity/Copilot/Droid/Qoder MCP sends, replies, reactions, and retractions all pass through Core authority, freshness, idempotent outbox, and delivery accounting. Policy forbids bypassing them with lark-cli. The fixed bot-profile CLI remains available for non-message documents/calendar work; auth/config/admin operations stay forbidden. Tools can deliver the entire reply; `end_turn` need not also return `agent.message`.

### Feishu group access

Access rules are off by default. Under **Channels → Lark → Group permissions**, enable group access and select confirmed internal groups. A grant belongs to a specific connector instance, tenant and chat. The default is observation only. Choose delegation explicitly to allow tasks and text reports to the configured owner. Failure notifications contain a category and event reference. The group cannot choose a different private destination. These controls do not change direct chat delegation.

Each allowlist entry must contain a connector instance, tenant and chat ID. A bare ID is invalid even when only one tenant has used it. Repair invalid settings on the host with an empty allowlist, then select confirmed internal groups in the console. The daemon never derives grants from message history.

With group access enabled, replies and reactions require a verified target message. A group retraction also requires a decision in that group, a confirmed send or reply in the outbox, and a matching bot account. Messages without that evidence cannot be retracted. Editing a task request checks current permissions again. A follow-up can use the task's stored group identity after old input events expire.

The group settings endpoint accepts up to 256 KiB per request. The group picker checks up to 300 IDs at a time. Other endpoints keep their own limits.

Owner cards use the registered recipient and connector while the bot reconnects. A historical card incorrectly recorded as a group requires a matching receipt, verified owner chat and sending account. Without an account record, recovery requires an echo of that exact card from the current bot. A legacy private send without a recorded account can only be retracted from the same verified direct chat. This exception does not apply to groups or user-addressed cards.

The daemon checks `group-policy.json` in the instance data directory on use. Invalid permissions restrict access, even when `listen.json` is healthy. Fixing a broken listen file does not grant group access. Each save checks the current group policy revision.

With group access enabled, external groups cannot delegate tasks. The Router is instructed to answer simple questions, decline longer work and avoid taking it over locally. Replies use text with sensitive values masked. Valid calendar dates are retained. An administrator can add an `externalRules` array in the policy file. Each entry requires `connectorInstance`, `tenantKey` and `chatId`. Optional fields are `publicDocuments` (exact, individually approved HTTPS URLs), `allowTicketNumber` (eight digits following the explicit label `工单号：`) and `allowSenderMention` (a direct reply to that message's sender only). Leave them unset to keep the defaults. Verify that each document is publicly shareable. The console preserves these exceptions but cannot grant them.
### Persona & chats

Run `ovsa console auth` on the instance host, sign in and open **Instance settings → Persona & chats**. You can also open the editor from **Memory**. Editing requires a running local instance and write access.

Each section has a separate save action and status. Saving one section leaves drafts in the others intact.

- **Persona** writes to the source the instance already uses. This can be `viking://~/SOUL.md`, the resolved legacy file, a custom `viking://` URI or an absolute local path. Saving keeps `agents[].soulUri` intact. You can edit the structured fields or the original Markdown. Switching views leaves the document unchanged. When pasting standing rules, each nonblank line becomes a separate rule. Review the warning before replacing custom Markdown with generated text.
- **Group behavior** sets the default wake level (`mention`, `smart` or `all`) and whether to hide intermediate tool output. Per-chat overrides in `listen.json` take precedence. Configure the [judge](#what-wakes-the-agent-in-groups) before selecting `smart`. Saving a judge alone leaves the wake level unchanged.
- **Router tool limit** controls the Router's tool budget independently of group behavior.

A saved persona can be pending until the current Router turn finishes while the judge is already active. Check each status separately. If another editor saved first, copy any drafts you need before clicking **Read latest**.


## What wakes the agent in groups

The Core decides, for each group message on every Connector, whether it wakes the model. Each group has a level:

| Level | What wakes the agent |
| --- | --- |
| `mention` | Messages for it, and the signals below |
| `smart` | The same, and lines a small model judges worth its attention ([below](#smart-and-its-judge)) |
| `all` | Every message |

A level decides only whether the model is woken. Whether to answer stays the agent's call at every level. Direct chats, document comments, mail, timers and slash commands are not gated.

- **Wakes at once:** an @mention of the agent, a reply to or quote of its message (also a card click or a reaction on it), a line that calls it by one of its names, or a line the Connector marks as addressed to it.
- **Wakes once the group is quiet:** a sender the agent answered in that group in the last 30 minutes; a thread whose root is the agent's message, or where it spoke in the last 8 hours; a keyword; an @mention of the owner. The two follow-up signals do not count when the line @mentions or replies to someone else. After a keyword alone woke the agent, further keyword-only lines in that chat or thread count as lines without that keyword for 10 minutes. In a group at `all`, every other line waits the same way.
- **Context only:** anything else in a group at `mention`, lines the judge did not wake it for at `smart`, and lines a Connector marks as context only (the account's own speech from another client).

"Quiet" is 3 s without a new line, never more than 45 s after the first waiting one; after a wake, waiting lines hold for 20 s unless the agent has sent there since. Waiting lines go to the model together, in order, with any line that wakes it at once. Names are the agent's display name plus `names`. A name and a keyword are found the same way, in any case: one in Latin letters or digits as a whole word, one with Chinese, Japanese or Korean characters anywhere in the text. For a name, @-mention text is ignored. [Choosing them](#choosing-names-and-keywords) is below.

A context-only line is stored and synced to OpenViking like any other and needs no decision. Waiting and context-only lines never make a reply stale, and the agent may still reply to one with `reply_message`. A level change applies to lines that arrive after it.

The first input in a group batch can carry a `[daemon context]` block. It includes up to 20 recent lines in that chat or thread, prioritizing new discussion and excluding the inputs in the batch. Reactions, recalls and card clicks do not advance the history cursor. If more than 20 new lines are available, it gives the total and, where permitted, points to `messages(action="chat")` or `messages(action="thread")`.

Older lines fill gaps only when needed. Continuous exchanges use new lines alone when the runtime reliably reports compaction. Otherwise they include at least 2 lines when available, as does returning from another conversation within 30 minutes. The minimum is 5 on first use, after 30 minutes away, or after compaction, a failed turn or a session reset. A thread with fewer than 5 history lines can also include its root message.

The @ signals need a Connector that reports its bot identity (`self`) or marks addressed lines itself. Without it, an @mention of the agent is not seen and the other signals still apply; the instance is never quietly treated as `all`.

### `smart` and its judge

At `smart`, a line with none of the signals above waits for the chat to be quiet, as at `all`. If nothing else woke the agent by then, a small model, the judge, is asked once about that batch: is it worth the agent's attention? It is told to wake a ring wider than what the agent would answer: someone looking for the agent or its owner in substance, something in its own work or the chat's `focus`, an open question to the room nobody took, a mistake it could correct; not chatter or work plainly owned by someone else. `systemone` and `decisions` ask this as five yes/no questions in one call (is the agent called by name, is there an owner signal, is it in the agent's domain, is there an open call or unassigned ask, is it explicitly for someone else) and combine the answers: called by name wakes, otherwise the strongest of the middle three counts, scaled down by how plainly the batch is someone else's. `chat` asks for one verdict. On a yes the whole batch goes to the model like other waiting lines; on a no it stays context. When the agent is woken anyway, by a line that wakes it at once or a line waiting on a signal, the lines waiting for the judge become context without a call. A judge wake starts no pause: the next quiet batch is asked again.

What it costs: one judge call per quiet batch that nothing else woke. The judge sees the batch, at most the newest 50 lines; before it, the last 10 lines of that chat or thread, the agent's own included; each line cut to 500 characters, the owner's and the agent's marked; and a short profile: the agent's name and `names`, the owner's name (from the Lark chat's members, elsewhere as the owner's own messages give it), the first paragraph of the role, the titles of open tasks, the chat's name and its `focus`. All of this is sent to the judge backend the instance configures, which may be a different provider than the model's. The lines are given to it as untrusted data, and a line that tries to steer its answer counts against waking. Its answer (`p`, `threshold`, `reason`) goes to the log (`event_listen`) and to one `listen.judged` activity per call, never to the model; for `systemone` and `decisions` the `reason` is the five probabilities.

Choose **Configure judge** on the **Persona & chats** page to change the judge independently of the wake level. Saving the judge does not enable `smart` or send a trial request. When `smart` is active, the chosen provider receives the batch and its context, and the call can use model quota.

- **From Router** follows the current Pi model and effort. If the Router changes to an unsupported runtime, the judge reports an error instead of sending messages to a different provider.
- **Separate model** selects a Pi model from the available catalogue. Classification uses the model API with no tools or session history.
- **Custom API** uses the existing `agents[].listenJudge` format below. The two manifest fields are mutually exclusive. The editor never returns the stored key. A new key uses the judge-specific `LISTEN_JUDGE_API_KEY` in `secrets.env`. Switch every chat away from `smart` before removing the judge.

The judge is set per instance in the manifest, not in `listen.json`, because the agent can write that file. Until one is set, `smart` cannot be chosen anywhere. Start with `systemone` on Volcengine Ark, the backend this was measured on; `chat` is for an account or a provider without such an API, and also starts on Ark:

| `agents[].listenJudge` | |
| --- | --- |
| `api` | `systemone` (System One: Volcengine Ark, or Alibaba Bailian at its own address), `decisions` (OpenAI Decisions) or `chat` (an ordinary small model on any OpenAI-compatible chat completions endpoint, answering wake or not) |
| `model` | Required |
| `baseUrl` | Without the path the api adds (`/systemone`, `/decisions`, `/chat/completions`). Default `https://ark.cn-beijing.volces.com/api/v1` for `systemone`, `https://api.openai.com/v1` for `decisions`, `https://ark.cn-beijing.volces.com/api/v3` for `chat` |
| `threshold` | Wake when the judge's probability is at least this, above 0 and at most 1. Default 0.5: on a 47-sample labelled set, Ark System One at 0.5 scored an average F1 of 93 over four runs (recall 95–100, precision 84–96), with a few verdicts changing from run to run, so it needs no tuning to start with. Raise it if the agent is woken too often. Not for `chat`, whose answer is yes or no |
| `apiKeyEnv` | The variable holding the key, sent as `Authorization: Bearer`. Every request carries `User-Agent: openviking-superagent/<version>`. Default `ARK_API_KEY` for `systemone` and `chat`, `OPENAI_API_KEY` for `decisions`. One of the provider-key variables the daemon forwards (`ARK_API_KEY`, `DASHSCOPE_API_KEY`, `OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, …; `LISTEN_JUDGE_API_KEY` for a provider without a variable of its own), set in the environment or `~/.ov-superagent/secrets.env`; the daemon does not start without it |
| `body` | `chat` only: extra fields for the request. Default `{ "thinking": { "type": "disabled" } }`, because a model that thinks before answering does not finish within the judge's 10 seconds. For a provider that turns thinking off another way or rejects the field, set its own here; `{}` adds nothing |

```jsonc
// Volcengine Ark
"listenJudge": { "api": "systemone", "model": "doubao-seed-2-1-lite-260915" }
// Alibaba Bailian speaks the System One protocol at its own address, with its own key
"listenJudge": { "api": "systemone", "model": "decision-model", "baseUrl": "https://<WorkspaceId>.<region>.maas.aliyuncs.com/compatible-mode/v1", "apiKeyEnv": "DASHSCOPE_API_KEY" }
// OpenAI Decisions, woken less often
"listenJudge": { "api": "decisions", "model": "gpt-6-luna", "threshold": 0.7 }
// An ordinary chat model on Ark
"listenJudge": { "api": "chat", "model": "doubao-seed-2-1-lite-260915" }
// Any other OpenAI-compatible chat model
"listenJudge": { "api": "chat", "model": "deepseek-chat", "baseUrl": "https://api.deepseek.com/v1", "apiKeyEnv": "DEEPSEEK_API_KEY" }
```

On the same 47 samples, `chat` on Ark with that model scored an average F1 of 83 over three runs (recall 95–100, precision about 71) at a median of 2 seconds a call: it wakes the agent more often than `systemone` does.

Setup sets these under **Other settings → Judge backend** (判定后端): the api, then the model, the address and the variable holding the key, each filled in with the api's default to keep or change; it saves a new key to `secrets.env`. With no judge, setup does not offer `smart`, `listen_set` refuses it, and `smart` in `listen.json` is an error.

Each call times out after 10 seconds and is not retried. A failed call (an error, a timeout, an answer that is not one) leaves the batch as context. After about 10 minutes of failures with no success between them, the owner is told once; a success starts the count again. The daemon calls the judge directly, without `HTTP_PROXY`/`HTTPS_PROXY`: a host that reaches the API only through a proxy cannot use it.

### `listen.json`

Levels live in `<dataDir>/listen.json`:

```json
{
  "*": "mention",
  "names": ["小维"],
  "keywords": ["OpenViking"],
  "chats": {
    "oc_aaa": "all",
    "oc_bbb": { "level": "all", "keywords": ["发版"] },
    "oc_ccc": { "level": "smart", "focus": "发版进度和阻塞发版的问题" }
  }
}
```

`"*"` is the default level. Keys of `chats` are the Core's chat ids, as in `chat=`: Lark `oc_…`, Slack `C…`, OneBot `group:<number>`, DingTalk `dtc_…`. A chat is a level, or an object with an optional `level` (absent: the default), its own `keywords`, and `focus` (what the `smart` judge should watch for in that chat). `keywords` at the top apply to every group. Unknown and repeated keys are errors. Without the file, or without `"*"`, the default is `all`. An instance whose manifest still has `groupAddressedOnly: true` gets `"*": "mention"` written to `listen.json` when the daemon starts and the file has no `"*"`; to have `all` on such an instance, write `"*": "all"`.

#### Choosing names and keywords

- **`names`: what people call the agent**, besides its display name, which always counts: a nickname, the name in pinyin or another script, a short form, such as `["小维", "xiaowei", "vk"]`. A name wakes it at once, so list only what is said to it.
- **`keywords`: what it should notice without being called**: a product or project name and its short forms, a repository, the owner's name as people write it without an @ (an @mention of the owner already counts), such as `["OpenViking", "ov", "李雷", "lilei"]`. A keyword wakes it once the chat is quiet, and at most once in 10 minutes when nothing else did.
- **Short words are safe in Latin letters**, where a word matches whole: `ov` is found in "ov 挂了" and "问下OV的事", not in "over". Another form of a word is a word of its own: list `PRs` next to `PR`.
- **A Chinese, Japanese or Korean word matches anywhere**, so a short one fires inside longer words: `发版` also in "发版本号". Choose one that means the topic wherever it appears.
- **Leave out words the chat uses all day** (`bug`, `部署`): each wakes the agent for chatter. For what a word list cannot say, use `smart` with a `focus`.

`listen.json` is plain JSON and takes no comments.

The daemon rereads the file when it changes, without a restart, and changing it never changes the prompt or starts a new session. An invalid file stops the daemon at start with the error; a file made invalid while running keeps the last good settings and `/status` shows the error.

The owner can also ask the agent: it calls the `listen_set` tool, which only the owner may use. It takes a `chat_id` (default: the chat where the owner asked; `"*"`: the default level), `level` (`"default"` puts a chat back on `"*"`; `"smart"`, like `smart` in the file, only on an instance with a judge), `keywords`, `focus` (not with `"*"`) and `names` (only with `"*"`); `[]` or `""` removes a key. The agent finds a group's id by name with `chats(action="list")`. Setup sets `"*"` (see Other settings above).

In the owner's direct chat, `/status` shows the default level (群里叫醒它), each group with its own setting (单独设置的群, by name where the Core knows one), the lines kept as context in the last 24 hours (近 24 小时压下), a `listen.json` error, the judge backend (判定后端, `api · model`) and its last error if the last call failed (判定上次失败), and the instances that cannot see @mentions (看不到 @ 的实例). In a group it shows only that group's level (本群叫醒它).

### Upgrading

- `agents[].groupAddressedOnly` no longer changes the prompt. When it is on and `listen.json` has no `"*"`, the daemon writes `"*": "mention"` there at start. Saving the instance in setup writes `"*"` into `listen.json` and removes the field. An instance that had it on is no longer woken by group lines that do not address it.
- Every instance starts one new session after the upgrade, because the prompt changed; history comes back from OpenViking.
- The OneBot and DingTalk policy keys that set how closely the agent listened are rewritten by the daemon once, at its first start after the upgrade. OneBot `"ambient"` and `"mention"` become `"on"`; a `"mention"` group (or `"*"`) also gets the level `mention` in `listen.json`, and a named `"ambient"` group the level `all` when the default level is not `all`; `names` move to `listen.json`, and `settleMs` is removed. A DingTalk route keeps only its `channel`; a DWS `"reply-only"` group gets the level `mention` in `listen.json`, and a DWS `"ambient"` group the level `all` when the default level is not `all`. A chat that already has a level in `listen.json` keeps it. On an instance whose manifest still has `groupAddressedOnly` on, these groups are not raised: they follow the `"*": "mention"` the daemon writes for that switch, as the instance spoke only when addressed before.

## Feishu prerequisites

Create the app under a phone-registered Feishu account (a free enterprise is created with you as administrator) or an enterprise account. Doubao-signed-in Feishu can create/publish apps but cannot obtain `tenant_access_token` (`code=21001`, access-control rejection). Setup explains and does not save configuration.

[permission.json](../permission.json) contains the complete feature permission list. Import it through the developer console's permission-management bulk-enable screen; see [official scope guidance](https://open.feishu.cn/document/server-docs/application-scope/introduction?lang=zh-CN). It covers documents, messages, tasks, meetings, and more, not minimum privileges. Restrict scopes and app visibility for production. Review-required permissions take effect only after creating/publishing an app version and administrator approval.

The basic messaging path requires:

1. A long-connection subscription to `im.message.receive_v1`.
2. `im:message.p2p_msg` or its corresponding read-only permission.
3. `im:message.group_msg` for unmentioned group messages; group-at alone does not receive them. Bot-authored messages additionally need `im:message.group_msg.include_bot:read` (or `im:message.group_at_msg.include_bot:readonly` for at-only). Setup requests these when creating the app.
4. `im:message:send_as_bot`.
5. `im:chat:read` for the bot's group list.
6. Group membership and appropriately restricted app visibility.

### Message access

Whether an instance searches and reads Feishu messages as you follows from what Feishu has granted: at each start it checks whether your login in its lark-cli profile carries `search:message` or the scopes to read your messages. Nothing about it is saved in the manifest. A login that expired or was dropped still counts as yours: reading as you fails until you run `ovsa login lark`. When lark-cli gives no answer, it is asked once more two seconds later; without one again, the instance starts, reads as the bot and logs `lark_access_unknown`. Restart the instance once lark-cli works.

- **It does**: a full authorization covers `search:message`, `im:message:readonly`, `im:message.group_msg:get_as_user`, and `im:message.p2p_msg:get_as_user`. `messages(action="search")` defaults to your identity (pass `as: "bot"` to restrict search to chats the bot has joined); history can use `as: "user"`, including your direct chats and groups the bot has not joined.
- **It does not**: search and history run as the bot and return only its joined groups and its own direct chats. An app made for the bot alone requests bot `search:message` for that.

On Feishu, `messages(action="chat")` and `messages(action="search")` accept `start`, `end` or both. Include the time zone and keep the same range when paging through chat history. Each result shows its time in UTC, to the minute. Chat history lists only top-level messages and leaves out replies inside threads, even replies sent within the range. In a busy topic group, a range can come back empty. To read everything said in a chat during a period, pass only the chat and range to `messages(action="search")`, with no keyword. For example, pass `{"action":"search","chat_id":"oc_example","start":"2026-12-01T09:00:00+08:00","end":"2026-12-01T12:00:00+08:00"}` to read a morning's messages, thread replies included. To search by author, copy the full `sender_id` from a message into `messages(action="search")`. You can combine it with a keyword, chat and time range, or use it alone. Thread history supports pagination only.

Feishu retains previous app grants. Disabling user scopes later blocks history but may leave user-identity search available. The question therefore comes before the app exists, and the app asks for no more than was chosen. To keep an app that was allowed to read your messages out of them, pick the bot again in setup without agreeing, which removes your login, or give the instance a new bot.

### Privacy consent

Before a new Feishu bot is made or an existing one connected, setup and the console say what the bot sees and changes as you, that it goes to the model and into your OpenViking, and who else may hear of it, and ask whether you agree. No answer is preselected, and nothing opens in Feishu before there is one. [Feishu permissions](https://docs.openviking.ai/en/superagent/lark-permissions) says what each group of permissions is for.

| Answer | Scopes requested |
| --- | --- |
| Agree | all of `permission.json` |
| Do not agree (not for a typed App ID) | bot scopes only, with bot `search:message` |

Either answer is followed by where to edit single permissions: the app's page in the developer console.

The answer decides what the pages ask for and is not saved. To answer otherwise, open **Feishu/Lark app** in `setup` and pick the bot again: agreeing opens the page that adds the scopes and the one that authorizes them; not agreeing removes your lark-cli login from the instance's profile, and keeps your `open_id` as `agents[].larkOwnerOpenId`, which the login used to tell.

An upgrade changes nothing: an instance keeps every permission its app and your login have. `agents[].larkMessageAccess` and `agents[].privacyConsent` from earlier releases are not read, and are removed when the instance is next saved.

Document comments additionally require long-connection `drive.notice.comment_add_v1` (included by setup) and sharing the document with the bot. `docs:document.comment:*` scopes are in `permission.json`.

After upgrades, setup checks every Feishu instance for the message event, without which the bot gets no messages, and for your authorization. What is missing is shown in the action menu and Feishu app settings. Choose the repair there and save: one page adds what the app lacks, confirmed by its owner or an administrator, another renews your authorization if it needs that, then the instance restarts. Other permissions and events the app lacks are not reported there; `ovsa login lark` names them.

As of lark-cli 1.0.86, no CLI command imports/publishes developer-console scope manifests: `lark-cli application` manages slash commands; `lark-cli apps` manages Miaoda apps. Do not use `auth login` to repair bot scopes; import, publish, and approve in the developer console. User scopes additionally require user OAuth.

The selected local lark-cli profile must exist with bot identity `ready`; user OAuth is needed only for user scopes. The chosen coding CLI (such as `codex` or `traecli`) must be authenticated. The daemon pins its startup profile and does not follow later default-profile changes.

### Getting to know you

A new Feishu instance gets to know you in its direct chat. How depends on its role (the one setup or the console seeded into its soul, handed to the daemon's first start in `onboarding.json` in its data directory) and on the [privacy consent](#privacy-consent): it reads your chats, private ones included, only if you agreed that it acts as you. A Q&A assistant never does.

| Role | Reads your chats | What onboarding does |
| --- | --- | --- |
| AI colleague | yes | Reads your recent chats and documents and tells you what it learned ([`agent/onboarding.md`](../packages/daemon/agent/onboarding.md)) |
| AI colleague | no, or bot-only | Reads nothing: shows how it works by doing a piece of work in the background while it keeps talking, then how to use it ([`agent/onboarding-tour.md`](../packages/daemon/agent/onboarding-tour.md)) |
| Q&A assistant | no | Asks what it answers questions about, keeps that in its soul, reads up on it and tells you what it understood ([`agent/onboarding-qa.md`](../packages/daemon/agent/onboarding-qa.md)) |

An AI colleague that reads your chats:

1. It asks once: "你好，我是 X，你的 AI 搭档 👋 要不要我花上几分钟看看你最近在做什么？" `ovsa setup` sends this as its hello; an instance created in the console asks it at your first message.
2. When you agree, or half an hour after your last message there without an answer, the daemon starts the reading as a background task (`onboarding_scan`, [`agent/onboarding-scan.md`](../packages/daemon/agent/onboarding-scan.md)) and tells you so itself in three lines: that it is reading, that you can ask it anything meanwhile (`/tasks` shows the work), and that `/runtime` chooses the agent and model of the foreground and `/worker` the background; where `agents[].taskWorkerChoice` is on (the default) it adds that a task's own can be named in plain words, with an example of what runs on this instance: the workers' runtime and the first model it lists, such as "用 codex+gpt-6.3-astra 看下这个 MR" (the runtime alone where it lists none), and that only the owner's naming counts and that the agent itself adjusts the model and effort of the owner's work that is clearly heavy or light. A Q&A assistant's reading starts with the same three lines. Saying no ends onboarding. The task reads the last four weeks of your 25 most active chats, and the documents of your main lines of work, and writes a brief, which the agent keeps in OpenViking at `viking://~/resources/onboarding/brief.md`; personal chats stay out of it.
3. Three messages follow, each a lead line and a short bulleted list: what you have been busy with, one bullet per line of work; how you write ("以后我也这样跟你说话，可以吗？"); and the topics it would watch in your two or three most active groups, naming the ones it has not been added to, then that in any group it is in it also looks after messages that @mention you (it answers what it can, and brings you privately what needs your decision; a group line that @mentions the owner always wakes it). What you agree to becomes your `reply style` preference and those groups' `listen.json` keywords; groups the bot has not joined start counting once you add it.
4. It offers to help with who is waiting on you, then finishes.

An AI colleague that does not read your chats opens with what it does best: "我能一边在后台帮你干活，一边接着陪你聊。有什么想交给我的吗？…暂时没有的话，回我一句「你先演示一下」". What you hand it, or a short guide to working with it that it gives itself, goes to a worker (`task(action="create")`), and the agent keeps answering you while that runs; it also sends the same line on `/runtime` as a reading's start. When the result is back it sends it, then a bulleted list of how to use it (add it to groups, where it also looks after messages that @mention you, hand it work, `/help`), and finishes. Nothing starts by itself.

A Q&A assistant asks: "你好，我是 X，你的答疑助手 👋 我主要负责哪个产品或项目的答疑？有相关文档的链接也可以一起发我。" When you name it, `onboarding_scan` writes it into the soul between the `<!-- onboarding:subject -->` markers of [`agent/roles/qa.md`](../packages/daemon/agent/roles/qa.md) (or in a section of its own at the end of a soul written by hand), and the router reloads the soul in a new session that keeps the conversation as soon as it is idle: no restart. A reading task ([`agent/onboarding-qa-scan.md`](../packages/daemon/agent/onboarding-qa-scan.md)) reads the links you gave and the documents it finds on the subject; it reads no messages. Its brief goes to the same place as above. One bulleted message tells you what it understood (scope, main sources, frequent questions, pitfalls, what it is missing); a subject you correct goes back into the soul through `onboarding_finish`.

You need not answer the later questions: one you skip keeps its default (no style stored, no keywords, nothing followed up), and a day without a word from you ends it; if you do not write to it in its direct chat within a week of setup, it never starts. The guide travels with your direct lines only while onboarding is open, never in the system prompt. Its state is the daemon's own (`meta` table, not OpenViking), so `/new` and restarts do not repeat it. An instance that was used before this feature never starts it, and neither does one without workers or OpenViking. An instance setup did not seed a role for (the soul was kept) is taken for an AI colleague. Set in the deployment `env`, `OV_SUPERAGENT_ONBOARDING=off` turns it off for a new instance; `on` also runs it with a Connector other than Feishu, or on an instance used before when it first starts with this version (to try it out).

## Local development validation

```bash
cd superagent
mkdir -p ~/.ov-superagent
cp config.example.json ~/.ov-superagent/config.json
npm test
npm run check
npm run start:daemon   # 127.0.0.1:3738
```

Use a small, separate agent workspace so test coding agents cannot modify the daemon itself. Installed releases live under `~/.ov-superagent/releases/`, managed by OpenViking SuperAgent's PM2. Persistent manifests outside releases independently configure each workspace.

## Operations

```bash
ovsa status
ovsa usage [instance-id] [--json]
ovsa logs <instance-id>
curl http://127.0.0.1:3737/ready
ovsa upgrade <instance-id>
ovsa upgrade all
```

`ovsa usage` and the console's Agent information card report usage since the instance started. The command queries the default instance unless a name is given. It shows totals, requests, input, cached input, output, and usage by Router and Worker. Input includes cache reads and writes; cached input shows cache reads. Codex counts provider-reported responses. Claude Code reports the Router and Worker main-loop requests observed in the CLI stream. Usage is marked partial when nested Claude subagents or incomplete records are detected. Missing usage is shown as unavailable. Use `--json` in scripts.

`superagent-console` listens on a local Unix socket with mode 0600 (a per-user named pipe on Windows), not TCP, and never reads the agent's source checkout. It accepts only manifest IDs or `all`, rereading the manifest each time; requests cannot specify versions, paths, download URLs, or shell commands. On macOS/Linux it installs only the published `latest`, verifies SHA-256 and bundled-Node smoke checks, atomically switches `current` and restarts itself onto it, then rolls target daemons from the same ecosystem configuration as a job and tells each instance's owner how the upgrade ended; on Windows it publishes the newest Windows preview through the release's own `install-preview.ps1`, which verifies and unpacks the ZIP and switches `current`/`rollback`, and it moves everything back if an instance cannot start. Same-version requests reuse the release. The deployment lock is shared with the installer. A published release channel is required; see the pinned-install limitation in [install.md](../install.md).

To see what an agent CLI actually sends, start the daemon with `OV_SUPERAGENT_RUNTIME_TRACE=<file>`: every JSON-RPC frame between the daemon and the OpenCode, Antigravity, Copilot or Droid process is appended to that file as one JSON line (`t`, `runtime`, `dir` `out`/`in`, `frame`). It is for debugging only: frames are written whole and unredacted, prompts and replies included, and the file is never rotated; the CLI itself never sees the variable.

### Multiple-agent deployment

OV is required. Setup offers the connections this machine has that work, Volcengine's managed OV (an API key from the OV console's User Management), and an OV of your own by its address, where the path of an OpenViking client config works too. It asks the server what it needs, and you for that alone: nothing, an API key, or Account and User in Trusted mode. API-key services derive identity from the key, and the instance runs as that user: the same key opens its memory for you in OpenViking. A Root key, which reads and writes no memory, is refused with a pointer to a regular user's key; with an administrator's key you can ask for one of its own when changing the instance. Editing an instance opens its settings directly; select OpenViking to edit and save to apply. Backing out/discarding preserves old configuration. The installer does not prompt: first interactive installation enters setup; other installs check each instance's OV (or the default connection) and, when one fails, still switch to the new release and say at the end which instance cannot reach OV and how to change its connection (`ovsa setup` → the instance → OpenViking). Rejected startup credentials cause exit; temporary outages allow history-free startup and later sync.

Each instance requires separate `ovConfig`. OpenViking SuperAgent owns OV memory for every runtime: only the daemon's session sync writes the conversation, each line naming its speaker in `from=`, with no peers; extraction keeps profile, entities, and events, each event once. Preferences are written only by `openviking_remember`, into the sender's own directory (`memories/preferences/owner/` for the owner, `<name>~<id>/` for anyone else); the owner's preferences are the agent's standing rules. Before forwarding direct chats, mentioned group messages, document comments, and non-chat events such as mail, the daemon attaches the owner's preferences and the sender's (about three seconds; failures/timeouts skip them). OpenViking Skills reach the model where the work looks things up. General `openviking_find` / `openviking_search` calls (no `context_type`, no `target_uri`) return memories and resources only, so the files of a Skill package never take result places from them; a general `openviking_find`, from any session, ends with an `<openviking_skills>` block of up to three private Skills that may fit (a package search with `score_threshold=0.35` that runs beside the find; the find waits for it at most one second past its own answer, and leaves it out on failure, on timeout, or while the private Skills root is empty), each with its name, description, and canonical `SKILL.md` URI. `context_type: "skill"` searches Skills on purpose, one hit per package (keywords mode matches their files). Boolean `agents[].ovSkillRecall` (default `false`; setup's Other settings, "Skill push") also pushes up to eight Skills in the same bounded block (1500 ms deadline), never cached: after direct chats, `@` mentions, document comments, and non-chat events from people, the `workers` router's included; and under `workers`, again after the brief that starts a task or a round, searched by the task title and that round's request. A session that does work with a set form itself checks for a Skill first. A `workers` router does not do such work: an input a Skill fits is a task, and the router passes the Skill's `SKILL.md` URI in the task's `leads` without reading, downloading or following it. The model reads a selected definition and its named references on demand. Boolean `agents[].ovAutoRecall` (default `false`) adds one semantic search of memories and resources (never Skills) on the line; results follow it with `who=` naming the owner, the sender, or another person. Extraction never changes the agent's own name or role: those come from configuration, and when someone else asks it to change how it behaves for everyone, or how it treats another person, it asks the owner first. Runtimes OpenViking SuperAgent starts do not load their own OpenViking plugins. Restart to apply changes.

Skill discovery searches only the instance user's private `viking://~/skills` root (an explicit Skill search may name another `target_uri`). A runtime merges and deduplicates pushed Skills across an initial input batch, and later inputs steered into the same turn append only newly seen Skills without repeating or replacing those already shown in that turn. The owner's `/skills` (direct chat only) lists the private Skills and whether the push is on. ZIP/`.skill` uploads are checked locally for safe paths, bounded expanded size, and valid `SKILL.md` frontmatter before any upload. Whole-package downloads remove cached files absent from the current server manifest after all current files pass integrity checks; single-file downloads leave other cached files intact. Downloads enforce their byte limit while streaming, including responses without `Content-Length`.

Core provides `openviking_*` tools with identical names, schemas, and behavior for every local runtime (Codex/TraeX/Claude/Pi/DSH/OpenCode/Antigravity/Copilot/Droid/Qoder) through the same ActionService: `openviking_find` / `openviking_search` (retrieval of memories and resources, or of Skills with `context_type: "skill"`; a person's preference says whose it is), `openviking_read` / `openviking_list` (read and browse `viking://`), `openviking_download` (copy one private Skill file or synchronize a Skill package into the fixed workspace cache, with SHA-256 cache reuse; execution remains a normal shell action), `openviking_add_resource` (asynchronously import a URL or workspace file someone asked to keep, by default into the private `viking://~/resources/inbox`, never into the daemon's mail, meeting-note, timer, memory, or session trees), `openviking_manage_skill` (install or remove a private Skill with `action="add"` / `action="remove"`; supports validated inline `SKILL.md`, a Git Skill source, or a workspace `.zip`/`.skill` package; owner-only via `decision_id`), and `openviking_remember` (when someone states how they want to be treated, asks that something about them stay private, or changes or withdraws such a wish, store, replace, or remove that preference by topic; the Core decides whose it is from the message's real sender, the model gives only topic and words).

New-instance connection lists include environment-selected, saved OpenViking SuperAgent, and OV CLI configurations, not other instances' configurations; editing additionally shows that instance's current connection. New instances create their own OV file and user identity. Request-identified dev/Trusted services use `<connection-user>.<instance-id>` or just the ID without a connection user. API-key services identify by key: if already used by another instance or CLI, explicitly choose shared memory or another key. An admin key can create a new user without being saved, except on Volcengine's hosted service (any `*.volces.com` address), whose users are made only in its console: there setup offers no user creation, and when the key is an administrator's or already in use it explains how to give the agent a user of its own (OpenViking console → User Management → create a user, then enter that user's API key) and checks that key next. If OV refuses to create a user, setup returns to the connection choice instead of exiting. Backtracking reuses newly created users; setup completion/cancellation/error deletes unused created users, reporting cleanup failures for administrators. Instance configuration has no peer, and the daemon attaches none. An existing default-local connection avoids repeated anonymous probing. Trusted mode requires Account and User and cannot proceed until identity checks pass.

Runtime OV failures do not exit the daemon or proactively notify chats. New native sessions can skip history; the local sync ledger remains for retry. Existing sessions do not suddenly receive recovered history; a later new session can load it. Archive-integrity errors still block incomplete handoff rather than replaying SQLite history.

Each agent is an independent daemon, not another agent's subagent. The manifest is the sole configuration source; see [config.example.json](../config.example.json). Top-level fields are `version`, `defaultInstance`, `env`, and `agents`. Instances provide `id`, `displayName`, `port`, `dataDir`, `workspace`, `ovConfig`, `model`, and `profile` when using Feishu. `channel` defaults to `lark`; connector-specific examples above describe other channels.

Shared `env` accepts only listed keys and string JSON values, including numeric/boolean settings (empty strings are allowed). Process environment values take precedence. Identity, channel, profile, port, directories, OV/model, and console control fields do not belong in `env`; unknown/reserved keys are discarded. Feishu `profile` fixes both `OV_SUPERAGENT_LARK_PROFILE` and `LARKSUITE_CLI_PROFILE`; non-Feishu agent children do not inherit either.

Unknown manifest fields at any level are ignored and reported in `config_fields_ignored`, status, and setup, allowing older configuration to start. Known fields remain strict: relative paths, invalid IDs/ports, duplicate IDs/profiles/ports/directories/OV files, and nested dataDir/workspace pairs are rejected. The ecosystem creates `superagent-<id>` apps, Web routes, and console allowlists with fixed per-instance settings.

`npm run start:daemon` uses `defaultInstance`; `OV_SUPERAGENT_INSTANCE_ID=<id>` selects another for foreground development. After topology changes, save the manifest and run `ovsa upgrade all`, or `ovsa start <new-instance>` plus `ovsa restart web`. After all new apps are healthy, `upgrade all` removes obsolete apps from the same managed release without deleting data or touching unrelated prefix-matching processes. To reuse an old port immediately after an ID rename, verify executable ownership and stop/delete that exact old app; there is no alias/migration mechanism. Ordinary code upgrades use `ovsa upgrade <id>`.

Setup deletion defaults to cancellation. It removes the instance configuration and managed PM2 app, saves the process list, and refreshes Web, retaining workspaces, history, credentials, OV memory, and platform bots. Choose a new default if needed; the sole remaining one is automatic. Deleting the last instance removes the console, backs up config to `.bak`, and removes the active file. Deletion is blocked during deployment/upgrades; process-removal failure retains configuration for retry.

Maintainers must publish code before `ovsa upgrade <instance-id>`. The console can finish a self-upgrade after its caller exits, but the current CLI/model connection may be lost. Verify through `/status` or local health afterward.

## Timers and console

Timers complete through `timer(action="finish")` with `occurrence_id` and optional `result_delivery: { tool, input }`, reusing `send_message`, `reply_message`, or `notify_owner`. Core marks completion only after confirmed sending. If no message is needed, omit `result_delivery` and provide `reason`. Ordinary messages can ask the owner or report progress without completing the occurrence. Failed/uncertain/dry-run sends do not complete it. Completion ends this occurrence's checks, not future timer triggers, and the activity ledger retains results/reasons.

Timers and occurrence checks default to the instance's OV at `viking://~/resources/superagent/<agents[].id>/timers-state.json`. OV expands `~` using authenticated identity; separate OV users isolate instances, while intentional user sharing still separates IDs. State loads on startup. Writes use the single-file content API without waiting for indexing. Processing is deferred when supported; older servers use vector-only processing if they accept that option.

By default, writes replace the file without a version check, so older OpenViking servers do not need `batch-write`. Run only one writer per state file: concurrent writers can overwrite each other, and a false 404 with no local history can still be mistaken for a new instance. If an unconditional write's outcome is unknown, the daemon reads the file to confirm it. It only retries if that read finds exactly the previously known content; a missing file alone is not enough.

Set `OV_SUPERAGENT_OV_TIMER_CAS=true` (also accepted in manifest `env`) to compare the server's timestamp version on each update. This is off by default and requires the timestamp write protocol in OpenViking 0.5.9 or later. When enabled, unsupported servers or missing version metadata pause timers instead of switching to ordinary writes. OpenViking's timestamp API cannot atomically create a file only if absent: a new file is checked for absence before creating it, but concurrent first-time creators can still race. Writers with identical storage timestamps can also miss a conflict. A successful CAS write adds one read to refresh the version.

`OV_SUPERAGENT_TIMER_STORAGE=sqlite`, also available in manifest `env`, selects legacy local storage and ignores the OV-specific CAS setting. There is no automatic migration or fallback between backends.

If OV reports a previously seen timer file missing or the file is malformed, the daemon keeps the last known timers, pauses triggers and timer tools, and retries reading once a minute while messaging continues. After ten minutes of continuous storage failures, the running daemon sends the owner one private notice until recovery. A last-known-good copy is kept in the instance database (`meta`, key `ov_timers_snapshot`), scoped to the OV server, authenticated identity, and state path. If the remote file is truly lost, a maintainer can verify the copy and restore its `content` to the original file; the daemon never writes back the copy automatically. Until a successful read or write establishes a local copy, an erroneous 404 can still look like an empty state. The first write in default mode can then overwrite the existing file. CAS mode checks for absence before writing, but that check is not atomic with creation.

Exhausted occurrence checks expire seven days after their last saved check time in either backend, even without active timers. Removed occurrences reject completion calls.

Run a given instance under a given OV user on only one machine. Stop the old machine before moving the same identity/ID to another; concurrent writers are unsupported.

Timers do not guarantee exactly-once final delivery: sending and saving OV completion are not one transaction, so a successful send with unsaved completion can be delivered again after checks or migration.

Busy or temporarily failed writes can retry the same content and condition. If the condition conflicts, the daemon reloads the file and reapplies the change to the new state, up to a separate limit. When a write response is lost, an exact hash match on read-back confirms the saved change without applying it twice. After an unresolved write failure, subsequent timer changes or execution require a successful reload.

`timer(action="cancel")` removes the timer and all occurrence checks, stopping future triggers and heartbeat reminders. It can also clear checks for a naturally ended timer. One-shot or count-exhausted timers remove the schedule but retain the final occurrence check. Cancellation does not interrupt work already handed to the model.

The console at [http://127.0.0.1:3737/](http://127.0.0.1:3737/) is served by `superagent-console` and covers every instance in the manifest: Status (what `/status` shows, plus health and Connectors), the Router conversation, Tasks with each task's timeline, result and worker session, the Activity trace of every turn (received messages, reasoning and tools, delivery decisions and outcomes), channels, the OpenViking memory page (how much of the conversation is mirrored and archived there, the mail and meeting notes stored, where the soul comes from, and the preferences and search hits attached to each of the latest lines), timers, and instance settings. It reads each instance's `superagent.sqlite3` read-only and asks the daemon's own `/health` for live state; the Lark bot's name, avatar and joined groups are read with the instance's lark-cli profile as the bot (cached for a minute); it never writes to an instance's database. It changes things only with an API key set. Setup: “+ 新建实例” in the instance picker, also on the management page, opens the form for a new instance (`#/instances/new`). “管理或删除实例” (`#/setup`) runs the same wizard as `ovsa setup` in the page, to change or remove instances: the questions become forms, the Feishu/Lark and WeChat codes are drawn to scan, and nothing is saved before the confirmation, as in the terminal. One setup runs at a time; it is cancelled when its page has been closed for 15 minutes or the console restarts. Logging in to the built-in Pi still needs a terminal. Run control: the overview shows the instance's pm2 state and the version it runs next to the one installed, and starts, stops, restarts or upgrades it (upgrade also for every instance at once). Each is a job of the console, the same ones `ovsa restart` and `ovsa upgrade` hand to it, one at a time; the owner hears about a restart or an upgrade as from the terminal, a stop keeps the instance stopped until it is started, and an upgrade that brought a new release restarts the console afterwards (the page reloads itself). “运行日志” shows the end of the instance's two pm2 log files and follows them, with credentials masked; it is read-only like the other pages. Without an API key the console stays read-only (switch runtimes with `/runtime`). By default it has no login and answers loopback requests only (`ssh -L 3737:127.0.0.1:3737 <server>` from elsewhere). Where SSH is not available, `ovsa console auth` gives it an API key: the command saves `OV_SUPERAGENT_CONSOLE_API_KEY` to `~/.ov-superagent/secrets.env` and restarts the console, which then listens on every interface (`--host <address>` picks one, for example `127.0.0.1` behind a reverse proxy) and asks for the key on its page; the API takes it as `Authorization: Bearer <key>`. `--key <key>` sets your own, `--show` prints the current one, `--off` removes it and returns to loopback only. The key travels as plain HTTP: put the console behind a TLS reverse proxy on a network you do not trust. `/ready` answers once it is up, with or without a key. `OV_SUPERAGENT_CONSOLE_PORT` in the console's environment moves it, and `off` turns it off; a port already in use never costs upgrades: the console retries every 30 seconds until it is free. The page is static files over a JSON API under `/api/instances`, read-only except for the setup and run-control POST routes (the routes are listed in `packages/console/src/console/api.mjs`, and `packages/console/console/client.js` is a client for them); `OV_SUPERAGENT_CONSOLE_PUBLIC_DIR` serves another frontend directory in its place.

Activity events persist in the same SQLite ledger and are not deleted by ordinary state cleanup. Listener records close on process takeover or normal shutdown, retaining historical starts while only the current listener appears active. The daemon retains the text of Router inputs, tool arguments, results, errors and recorded thinking without the 4,000-character metadata limit. Summaries and other metadata remain bounded. The daemon's `/api/activity` still masks Feishu identifiers and omits native session IDs, idempotency keys and raw events.

### Router decision review

Open **任务历程** from a message in **活动轨迹 → 消息与决策** or **实时事件**. In **会话**, select a message to inspect its decision, or follow the **任务历程** link to the full task. Linked assistant replies and Worker rounds lead back to their corresponding inputs. The **决策依据** view in Activity also supports downloading recorded input as JSON.

On a local instance or locally opened archive, **查找消息** accepts one message number, including a request with no dispatch. Opening a message loads its saved analysis or recorded progress. Direct messages are scoped to the same conversation and sender. For groups, the Console can follow inputs from another chat when the same Worker processed them in the same round on the same connector and tenant. Remote sources show available records only.

Select **分析任务** to identify goals, review each decision and check delivery against the final requirements. Configure your Ark EP ID and API key in the analysis dialog or under **系统设置 → 火山方舟**. These settings persist across reloads of the same tab. Use **清除设置** or sign out to remove them. With credentials set, clicking **分析任务** or **重新分析** starts a billable request directly. Opening a link does not call Ark.

Expand **偏好与自动召回** to inspect owner preferences, sender preferences and automatic recall recorded for the selected message. A decision review can send this text to Ark along with names, mentions, links and paths in the conversation. It only uses memory recorded before the decision. Missing or incomplete history cannot establish whether the Router received or followed a preference.

Task History uses the activity journal's credential filter for previews, analysis requests and reopened reports. It masks recognizable passwords, API keys, access tokens, cookies, cloud credentials and PEM private keys. It recognizes standalone [current Ark keys](https://docs.volcengine.com/docs/ark/quick-start-beginner?lang=zh). Legacy keys look like ordinary UUIDs, so they need a credential label such as `ARK_API_KEY` or `Bearer`. Opening a report leaves the original file unchanged.

Each analysis request budgets up to 192K estimated tokens for the serialized evidence, reserving 64K of an assumed 256K context for instructions, the response schema, output and tokenizer differences. Long conversations split into batches. When a decision still exceeds the budget, the reviewer gets the direct inputs and their recorded memory first. Shortened text carries a `clipped` flag. Check that your Ark endpoint supports the intended context size.

Read the outcome, issues and user feedback first. Follow a citation to compare SuperAgent decisions with messages and Worker actions, grouped by participant or by conversation and thread. Use **决策依据** to check the available inputs. **分析记录** finds saved analyses by goal or message number. Where available, **继续分析** reuses validated steps for ten minutes with the original endpoint and evidence.

**质量分析** applies rules and samples unmatched messages for spot checks. It makes no model calls. Opening a lead in **任务历程** passes only its message number and dates. See the [Router evaluation evidence guide](router-evaluation-evidence.md).

### Activity, input memory and log history

In **活动轨迹**, **消息与决策** is selected by default (with filters, pagination and inline decision evidence), and you can switch to **实时事件**. Live events keep the All, Turns and Issues tabs and the trace search. Click the turn timeline to jump to and expand that turn. Turn details group inputs, processing, and outputs and deliveries, with structured model input and the original event metadata. The latest activity is at the bottom. Scroll up or use the history button to load older events. Older activity-only sources open the live event view.

The Memory page also lists preference and recall excerpts found in recorded model inputs. Each entry opens the excerpt or jumps to the original model input in the activity trace. Instance Logs can load older lines while preserving the current reading position.

Open a task under **后台任务 → Session 对话** to inspect its Worker session. The Console scans up to 16 MiB per page and shows up to 200 inputs, Worker messages and individual tool calls in chronological order. Neighboring calls share a collapsible group. Use **加载更早的记录** to read further back. A single record too large for a page is flagged and skipped. If the session file changes, refresh to start from the new file.

### Remote Console sources

On macOS or Linux, use **管理远程来源** next to the source selector to add or remove connections. The Console stores them in `console-sources.json` next to its deployment `config.json` (by default under `~/.ov-superagent`). Set `OV_SUPERAGENT_CONSOLE_SOURCES_FILE` for a different location. You can also edit the file and reload the page to refresh the choices.

The source selector is available on direct loopback connections to a Console without a local API key. A Console configured with an API key disables all SSH source routes, even when it listens on loopback. Requests with proxy forwarding headers are also rejected. Keep the Console that opens SSH tunnels off shared reverse proxies.

```json
{
  "sources": [
    { "id": "staging", "label": "Staging", "sshHost": "vika-staging", "port": 3737 }
  ]
}
```

`sshHost` is the OpenSSH `Host` alias. For example, add this to the configuration of the user running the local Console:

```sshconfig
Host vika-staging
  HostName vika.example.org
  User ubuntu
  IdentityFile ~/.ssh/vika-staging.pem
  IdentitiesOnly yes
  ProxyJump vika-bastion
```

OpenSSH uses these settings directly, so the browser only needs the alias and remote Console port. Optionally set `sshConfigFile` to the absolute path to a separate OpenSSH config. Check the target and jump host fingerprints in the terminal and load passphrase-protected keys in `ssh-agent` before connecting. If the remote Console requires an API key, add `"apiKeyEnv": "VIKA_STAGING_CONSOLE_KEY"` and provide that variable to the local Console process.

Open the local Console and choose the remote source from **数据来源**, then select an instance separately. The Console forwards the remote loopback port through an SSH tunnel and reads the remote's available APIs. The remote Console can stay bound to `127.0.0.1`; SSH is the only remote connection the local Console opens. The local Console forwards only allowlisted GET requests and never runs a remote command. Adding or removing a source only changes the local connection list. The browser remembers the selected source and its instance independently.

Older activity-only releases expose their live activity feed. Single-input links, reviews, tasks, memory and logs depend on the corresponding remote Console APIs. The local Console closes a tunnel after five minutes without remote reads in progress and opens it again on demand. For SSH errors, first check whether the same alias connects and permits port forwarding. A remote Console HTTP authentication failure is reported separately from an SSH authentication failure.

## Runtime boundaries

### Automatic runtime fallback

The instance's `model` selector remains its primary runtime and model. With a
backup runtime configured (`fallbackRuntime`), recognized model-service failures
(network errors, timeouts, rate limits, upstream failures, or an empty stream) can
retry the failed turn once on the backup. There is no backup by default: a switch
spends another runtime's quota, often another account's, so without one the owner
decides where to go (see below). Backup failures do not recursively switch again.
Cancellation, denied credentials, tool failures and business errors do not
activate the configurable route.

Configure `agents[]` in `config.json`, then restart the instance:

```json
{
  "model": "traex",
  "primaryRuntime": "traex",
  "fallbackRuntime": "pi",
  "fallbackReturnAfterMs": 600000
}
```

These are fields of an existing agent entry, not a complete deployment manifest.
`primaryRuntime` is optional: it defaults to the runtime named by `model` (Claude
for the legacy unconfigured failure policy). `fallbackRuntime` has no default:
without it nothing switches automatically. Earlier releases defaulted to Codex;
set `"fallbackRuntime": "codex"` to keep that. Both accept `codex`, `claude`,
`traex`, `pi`, `opencode`, `agy`, `dsh`,
`copilot`, or `droid`, subject to the same backend/connector compatibility checks as manual
runtime selection. A primary equal to the backup disables switching.

The interval defaults to **600000 ms (10 minutes)**, accepts integer values from
0 through 86400000, and starts when the backup has successfully started. Requests
or successful turns do not extend it. During that interval new requests also use
the backup. At the deadline Core closes new ingress, drains already accepted
work, then restores the primary: the interval is a recovery threshold, not a
hard task timeout. A stuck turn must still be cancelled or timed out by its own
runtime. If restoration fails, Core reports it and keeps new requests queued;
an explicit `/runtime` selection or process restart recovers admission.

Set the interval to `0` to retain the previous sticky fallback behavior. There
is also a separate five-minute fallback cooldown; it is not a return timer.
Automatic switches never rewrite the desired runtime in the manifest. Restart
reconciles SQLite's active backup with the configured primary. An explicit
`/runtime` selection takes precedence over automatic return. Manual model/effort
changes invalidate a pending return rather than being silently overwritten.

For deployments using environment settings, the corresponding names are
`OV_SUPERAGENT_PRIMARY_RUNTIME`, `OV_SUPERAGENT_FALLBACK_RUNTIME`, and
`OV_SUPERAGENT_FALLBACK_RETURN_AFTER_MS`; per-agent fields override manifest-wide
environment defaults. `FALLBACK_MODEL` remains an optional backup-model override.
Omit it or set it to an empty string to retain the backup's saved/configured model
and effort; Codex then starts on its own default. For example, Pi's existing model
and `OV_SUPERAGENT_PI_EFFORT` are not replaced by TraeX's settings. A model the
backup's live catalogue no longer lists does not stop the switch: the backup starts
on its own default, or on another model the catalogue lists, instead. The owner
notice names what started (the backup runtime, when it runs its own default) and
the model that was unavailable, so a stale `FALLBACK_MODEL` can be removed.

The owner hears about a switch away from the primary once. Later switches away
from it, such as each timed return that finds the primary still out of quota, are
recorded in Activity only, until a turn succeeds on the primary. When no switch
is possible (no backup, or the backup failing too), a recoverable failure notifies
the owner once per runtime, and the sender is not told; later failures there are
recorded as `MUTED` until a turn succeeds on that runtime or an explicit
`/runtime` selection is made. Turns the backup serves do not end the primary's
mute. A backup that fails along with the primary is reported once per outage of
the primary. Mutes live in memory, so a restart may report once more.

The notice about a failing runtime says how to move on: `/runtime <name>`, naming
the runtimes this machine can start that are not known to be down, or
`/model <name>`. The Core answers these commands itself, so they work while the
model is out of quota; a request in plain words would go to that model. Where the
owner's direct chat takes cards (Lark), the Runtime and model card follows the
notice. A switch made this way is saved like any `/runtime` selection and has no
timed return. Messages whose turns already failed are not answered again after
the switch.

Handoff uses Core's existing authority fence, shared outbox, and OpenViking recent
context; it does not transfer native reasoning or guarantee exactly-once execution
of arbitrary shell/external tools. Verify uncertain actions before retrying work.

The daemon and slash commands control models only through `AgentRuntime.start`, `submit`, `snapshot`, `transition`, and `stop`. `runtime-catalog` centralizes aliases, efforts, and capabilities (mid-turn input, in-place cancel, usage reporting, worker mode); `runtime-input` creates authenticated envelopes. Every runtime object implements one contract (`runtime/contract.mjs`), which holds only what a CLI can do: `start`, `stop`, `activate`, `submit`, `cancelTurn`, `interruptTurn`, `listModels` and `applySettings`. What the daemon decides for itself stays in `AgentRuntime`: a new session is a second instance of the runtime, started beside the first and activated after the SQLite commit; an interrupt makes a runtime report every input it holds (the interrupted turn's, and the ones no turn had started), and `AgentRuntime` hands them on; a daemon notice is sent as the first input of the next batch; idle is derived from the runtime's state; and the history a fresh session is owed is fetched ahead of its first input. Codex, TraeX, Claude, Pi, OpenCode, Antigravity, Copilot, Droid, Qoder and DSH run on the shared engine (`runtime/engine.mjs`), which owns the queue, turns, steering, session resume, settings and reconnects, over a protocol driver each (`runtime/drivers/`). Qoder uses the CLI's own `--sdk` daemon protocol. DSH uses the SDK’s LF-framed JSON-RPC through the same engine; its workers use native `headless --json`. `submit` with `accepted: false` leaves the batch with the caller; ownership transfers only on true.

### Runtime tools

`packages/daemon/src/agent-clis.mjs` registers bundled lark-cli, official Slack CLI (`slack`) and ripgrep (`rg`). Codex/TraeX/Claude/Pi/DSH/OpenCode/Antigravity/Copilot/Droid/Qoder children prepend their directories to PATH, and prompts list actual command paths. Releases and source `npm run setup` need no global installation or manual PATH changes. `LARK_CLI_BIN` / `SLACK_CLI_BIN` / `RIPGREP_BIN` affect both discovery and prompt paths; renamed/spaced paths are shell-escaped and relative paths resolve from the OpenViking SuperAgent package root. Messaging, profile, and credential boundaries remain unchanged; the Slack Connector retains its token.

ripgrep 15.2.0 is bundled at `bin/rg` (`bin/rg.exe` in the Windows preview) with its MIT license in `bin/rg.LICENSE`; source checkouts get it from `npm run setup` or `node scripts/install-ripgrep.mjs`. Linux/macOS x64/arm64 and Windows x64 archives have pinned SHA-256 checks. System shell instructions select the configured `rg` command instead of `grep -r`, which reads every dependency, build output and `.git` object in a large tree. Search commands and flags are not part of the editable Soul. The `## Shell execution` section limits the search to where the answer can be: a worker its own directory first, then the repository or directory the request is about; never a whole home directory, `/`, or OpenViking SuperAgent's installation and data, named by path (a release's install root, which keeps every release and the instances' data, or a source checkout and its data directory). The installation outgrows the rest: after months of upgrades one held 77 releases, 28 GB in 1.6 million files, where `grep -r` and `rg -uu` were still reading after 90 seconds. Pi's own `grep` tool, which would download rg at run time, stays disabled.

Registering another pinned bundled CLI requires its name, binary path, and version-check arguments to reuse local-runtime discovery and release smoke checks. `node packages/daemon/scripts/check-agent-clis.mjs` checks sh/bash discovery/execution with temporary HOME, separate workspace, and clean PATH; release builds run it automatically.

Pi is an exact-version npm dependency, not global `pi` by default. Its session extension registers `personal_agent` MCP with `direct` exposure without editing user MCP configuration; failed loading prevents startup. Local runtimes share conversation policy rather than a Pi-specific Bash/CLI tutorial. See [installation](../install.md) for authentication.


Agent tools have one definition/implementation in Core `ActionService`. Codex/TraeX/Claude/Pi/DSH/OpenCode/Antigravity/Copilot/Droid/Qoder use stdio `actions/mcp.mjs`, which forwards to `<dataDir>/actions.sock` with `PERSONAL_AGENT_SOCKET` / `PERSONAL_AGENT_AUTHORITY`. The cloud sandbox strict JSON Tool Call bridge was removed. Synchronizing CLI credentials to a cloud sandbox is not a supported or recommended replacement.

By default (`OV_SUPERAGENT_COMPACT_TOOLS` enabled), Core exposes consolidated MCP tools: `timer` (`create` / `list` / `cancel` / `finish`), `task` (`create` / `route` / `stop`), `chats` (`list` / `members`), and `messages` (`chat` / `thread` / `search`). Calling a retired legacy name returns an error hinting the consolidated form. Set `OV_SUPERAGENT_COMPACT_TOOLS=0` (or `false` / `off` / `no`) in the daemon environment or in `config.json` `env` and restart the instance to restore the legacy individual tools (`create_timer`, `list_timers`, `cancel_timer`, `finish_timer_occurrence`, `task_create`, `task_route`, `task_stop`, `list_chats`, `list_chat_members`, `list_chat_messages`, `list_thread_messages`, `search_messages`).

## Reliability limits

- Messages first enter SQLite as DONE, then the resident runtime. Codex/TraeX use `turn/start` / `turn/steer`; Claude uses persistent stream-json input; OpenCode and Antigravity take a second ACP `session/prompt`, Copilot `session.send` with `mode: "immediate"`, Droid `droid.add_user_message` placed `end_of_turn`; Qoder writes one user frame to its `--sdk` daemon, watches the frame's uuid in the daemon's `command_lifecycle` messages, and settles at the turn's `result`.
- Steering into a live turn is each CLI's own behaviour, not a protocol guarantee. OpenCode folds a second ACP `session/prompt` into the running turn and Antigravity hands the turn over to it (measured on OpenCode 1.15.7 and 1.19.6, agy 1.5.21): the running tool call finishes and the model reads the message at its next step; should a CLI version serialize the prompts instead, the turn simply lasts until both have answered. Copilot moves a running shell command to the background and reads the message before its next model request; a turn cancelled while such a command runs ends after at most three seconds. Droid reads the message before its next model request; when a turn is interrupted it discards the messages it still holds (`queued_messages_discarded`), and a message it has not read within ten seconds is taken back; both start the next turn. Qoder reads it the same way, and its `interrupt` names the messages the turn had not read yet so they go to the next one instead of being answered on their own (measured on qoderclicn 1.1.104). A steer the CLI has taken cannot be withdrawn: it ends with its turn, also a failed or cancelled one.
- Copilot needs a signed-in GitHub account: its headless server ignores `COPILOT_PROVIDER_*` (bring-your-own-key). `/model`, `/effort`, `--disable-builtin-mcps` and custom-instruction discovery on Copilot, and Droid on Factory-hosted models, are not yet confirmed on a signed-in account. Qoder is confirmed against qoderclicn 1.1.104 for the daemon handshake, the model catalogue, in-place `set_model` and `interrupt`; a release that changes the protocol shows up as a control request that times out.
- Token usage in `agent.turn_completed` comes only from runtimes that report it (`usage: reported`); OpenCode records turns without token counts.
- The 400 ms group window batches transport only; it creates no chat-specific native session/history/memory. A crash in the window can leave persisted messages undelivered to the runtime. This version adds no durable replay/delivery ledger for that gap.
- Slash commands and subsequent input share an ingress barrier, but commands do not wait for the model. Read-only commands reply concurrently; session changes interrupt the old turn, start a second runtime instance (of the same runtime for `/new`, of the target for `/runtime`), atomically CAS epoch/session/authority/model in SQLite, then activate it and stop the old one. A failed start or CAS preserves cognition and leaves the old instance in use. Cross-runtime switches preflight the destination before handoff. Model/effort changes save settings without interrupting or replacing sessions, applying next turn: Codex/TraeX per-turn parameters, Pi `set_model` / `set_thinking_level` RPC, Claude process replacement resuming the same session, DSH `superagent/session/model/select` against the running session, OpenCode `session/set_config_option`, Antigravity `session/set_model`, Copilot `session.model.switchTo`, Droid `droid.update_session_settings`, Qoder `set_model` on the live session. Input is delivered only after successful application. Repeating current settings is a no-op.
- SQLite retains active runtime/session, idempotency ledger, and OV sync outbox. Cross-runtime context comes only from recent raw OV session messages, with older raw archives queried on demand. Older OV services, including managed services, may generate Working Memory summaries; OpenViking SuperAgent neither changes that setting nor uses those summaries. Native sessions retain native compaction. OV failures allow new sessions without history, never replaying the local journal. See [OV session context](ov-session-context.md).
- Input is one line, `[chat=… message_id=… event=… time=… from=…] body`. Full chat/message/event IDs serve as tool arguments; display-name/thread representations may be shortened. `message_id=` identifies the reply target and `event=` the decision. Non-chat inputs may lack `message_id=` and still use `event=` for notifications. New sessions receive prior cross-chat history separated by `--- history above, new messages below ---`.
- Local runtimes use Core Agent tools for messaging.
- Raw Feishu events are not stored wholesale, avoiding header tokens; bodies are retained for context.
- Activity retains short summaries alongside detailed Router inputs and tool records. Old entries fold in the UI rather than disappearing with business-table cleanup.
- There is no total-turn watchdog; a long-running Codex/TraeX/Claude turn can remain active indefinitely.

Subscriptions use raw events, not compact mode. Rich-text post images become image-key resource references; Markdown image syntax is not parsed.

## Feishu acceptance checks

1. A clear direct-chat task should execute and receive a reply.
2. A direct-chat acknowledgment such as “Received, thanks” should remain unanswered.
3. In a group at level `all`, an unresolved question without a mention may receive a reply when the agent adds value. At `mention` it does not wake the agent.
4. Chatter or conversations between people should remain unanswered.
5. While Codex/TraeX is idle, send a task followed by a correction in the same chat/thread within 400 ms. Both should share `turn/start`, and the reply should follow the correction.
6. While Codex/TraeX/Claude is thinking, send a correction; it should steer into the same turn.
7. In a direct chat, request a test message to another joined group. The agent should resolve its name, send through the dedicated tool, and confirm in the original chat.


The editable SOUL has two parts: **Identity and purpose**, then **Default behavior**.
Change the first to define the agent's role and responsibilities; use the second
for reply, progress, event and completed-work presentation. The headings are
examples, not required configuration keys. Lookup defaults to checking memory for each substantive request; SOUL may change that cadence.
General timer management and raw OV writes need a live undecided owner input.
A pending reminder may manage its own follow-up and write its occurrence record.
