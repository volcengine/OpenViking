---
description: "Chat channels supported by OpenViking SuperAgent (Feishu/Lark, Slack, WeChat, QQ, OneBot, Telegram, DingTalk groups, email, and external Connectors), including owner binding, primary routing, and media formats."
---

# Chat channels

One SuperAgent instance can connect to multiple chat platforms simultaneously. All channels feed into one shared session and one OpenViking memory: ask it to investigate a build failure in a Feishu group during the day, follow up in a WeChat DM at night, and it picks up immediately without needing context repeated.

![Multi-channel ingestion, shared session, and primary channel routing: isolated Connector subprocesses feed one global session and OpenViking memory; ordinary replies return to the origin chat while proactive notices and approvals route to the owner's primary channel DM](/superagent/14-multichannel-routing.en.svg)

## What each channel supports {#channel-matrix}

| Channel | Direct Chats | Groups | How Owner Is Bound | Capabilities and Notes |
| --- | --- | --- | --- | --- |
| **Feishu / Lark** | Yes | Yes | Feishu account that authorizes it in the browser | Fullest support: document comments, rich text, interactive cards, choice buttons, meeting notes, and message search as you |
| **Slack** | Yes | Yes (channels) | One-time passphrase sent in DM | Socket Mode (no public callback needed); Slack Connect external channels are treated as external groups |
| **WeChat** | Yes | No | Scanning WeChat account | Only the scanning account can chat; after each scan, send it one message before it can initiate messages to you |
| **QQ (official bot)** | Yes | No | Binding code sent in DM | Official QQ Open Platform bot, not a personal account |
| **QQ (OneBot)** | Yes | Yes | One-time code sent in private chat | Drives a regular QQ account via a OneBot v11 implementation such as NapCat; supports groups and history. Use a disposable account due to third-party client risks |
| **Telegram** | Yes | No | Clicking Start in bot DM | Bot API long polling; machine must reach `api.telegram.org` |
| **DingTalk** | No | Yes (internal groups) | Not bound separately | Secondary channel only, paired with a channel supporting owner DM; responds to group `@mentions` and posts group timer reminders |
| **Email** | — | — | — | Read-only IMAP receive and owner-approved SMTP send; requires a primary chat channel. See [Email](./timers-meetings-email.md#email) |

**The owner** is the person the instance works for, established strictly during channel binding—never by display name or claims in message text. Only the owner can change configuration, role, runtime, group wake levels, or timers (see [Group chats and boundaries](./groups-and-boundaries.md#who-can-change-what)).

## Connect and reauthorize {#connect}

A new instance starts with one channel, picked in `ovsa setup`. To add another channel or a mailbox, or to remove one, run `ovsa setup` again and choose the instance. When tokens expire or passwords change, reauthorize with:

```bash
ovsa login <channel> [instance]   # e.g. ovsa login lark, ovsa login weixin bob
```

Binding steps per channel:

- **Feishu**: Choose how much to allow, see [Feishu access](#lark-access); two pages then open in your browser, the first creates the bot, the second is your authorization. To use a bot that exists, press `m` while the first page waits and enter its App ID (`cli_…`) and App Secret, or change the bot in `ovsa setup` once the instance is there. It must use long-connection delivery and cannot be shared with another bot service.
- **WeChat**: Scan the terminal QR code and confirm on your phone. One WeChat account binds to one bot at a time; scanning for another instance disconnects the previous one.
- **QQ official bot**: Create a bot on the [QQ Open Platform](https://q.qq.com/#/), enter AppID and AppSecret in setup, and send the terminal's `superagent-bind …` code to the bot in DM within 3 minutes.
- **QQ (OneBot)**: Enable a token-protected WebSocket endpoint in your OneBot implementation reachable only locally or on your private network; enter address and token in setup, then send the one-time code from your own QQ (friended with the account) within 5 minutes.
- **Telegram**: Create a bot with `/newbot` via [@BotFather](https://t.me/BotFather), paste the token in setup, and click **Start** on the generated link within 3 minutes.
- **Slack**: Create the app via the prefilled link printed in the terminal, install it to your workspace, paste `xoxb-` and `xapp-` tokens, and send the one-time passphrase in DM within 5 minutes. Use a dedicated app per instance.
- **DingTalk**: Enable a Stream-mode bot on an internal enterprise app, grant group-send permission, publish it, add it to a trusted internal group, and enter AppKey and AppSecret in setup.

![Owner binding methods and attachment/format adaptation: left compares channel binding flows and re-auth commands; right shows lazy inbound media loading, the 20 MiB workspace outbound file cap, and per-platform formatting capabilities](/superagent/15-channel-auth-and-media.en.svg)

## Feishu access {#lark-access}

When you connect Feishu, setup first lists what the assistant sees, what it can change and where that goes, and then asks how much to allow. No choice is made for you: Enter alone agrees to nothing.

| Choice | What it asks Feishu for |
| --- | --- |
| **Agree, all of it** | Everything in the table below |
| **Agree, but not chats and mail** | The table below without chats and mail. It sees only the groups and direct chats the bot is in |
| **Do not agree, bot identity only** | No authorization of yours: it sees only the groups it is in and what is sent to it or shared with it, and no meeting notes |

It asks for the permissions of that choice and no more. A Q&A assistant answers other people on your behalf, so the first choice is not offered for one. The third is not offered for a bot entered by its App ID, where your authorization is what tells whose it is.

| What | Sees | Can change (all of it counts as done by you) |
| --- | --- | --- |
| Chats | Your direct and group chats, those without the bot included | Add and remove group members, edit group details, pin messages, react. It cannot send messages as you |
| Feishu mail | Mail and mail contacts | Mail contacts. It cannot send mail |
| Documents, wiki, sheets, Bases, slides, boards | Those you can see | Create, edit, move, delete, comment, share with others, transfer ownership |
| Calendar and contacts | Events, free/busy times, contacts | Create, edit and delete calendars and events |
| Tasks | Tasks and task lists | Create, edit, comment |
| Meeting notes | AI notes and transcripts of the meetings you attended | Nothing |

Feishu's page lists far more items than this table, because reading a document, a sheet and a view are each a permission of their own there.

**Where it goes**

- To the model service behind the runtime, such as the provider of Codex or Claude Code.
- Conversations, the points it took from what it read, and its summaries are stored in your OpenViking, and are found and quoted in later conversations. An AI colleague also stores the AI notes and transcripts of your meetings by default; "Meeting notes" under Other settings in `ovsa setup` switches that off.
- Everyone in a group sees its replies there, and others can ask it too. What it reads as you goes back only to the person who asked, it changes nothing beyond what you asked for, and it asks you before deleting. These three are rules given to the model, not a technical barrier, so an answer may still give away what only you can see.

**Adding and removing access later**

In `ovsa setup`, choose the instance, then "Privacy consent" under Other settings, and switch each part:

- Without chats and mail, history and search run as the bot, which sees only its own groups and direct chats. The program enforces this.
- Without documents, or without calendar and contacts, it is told not to read them as you, and works with what is shared with the bot. The same goes for mail.
- Switching on chats and mail that were left out before opens a Feishu page to confirm when you save.
- Making it a Q&A assistant switches chats and mail off. If it should go on reading them, switch them on again here after that.
- "Share documents with a group on posting a link" is off by default. Switched on, a document link it posts gives the whole group read access.

Feishu keeps what this bot was once granted; a switch only stops it from being used. To take it back in full, give the instance a new Feishu bot in `ovsa setup` and choose less. When in doubt, start with less and add later.

**When permissions are missing**

What your organization's security policy blocks, or Feishu does not offer to such apps, is dropped by its page without a word, and authorizing again does not add it. Setup says once which kinds are missing, and `ovsa login lark` names them. Everything that does not need them works. If you do need one, ask an administrator to allow it, then run `ovsa login lark` again.

## Primary channel {#primary-channel}

When multiple chat channels are connected, one acts as the **primary channel**, separating outbound routing into two clean paths:

- **Normal replies**: Always return to the exact channel, group, or thread where the question came from, regardless of which channel is primary.
- **Proactive notices and approvals**: Important email alerts, outgoing email approval cards, owner confirmations for timers requested by others, and restart/upgrade notices go to the owner's DM on the primary channel.

Send `/primary` in your DM on any connected channel to make it primary immediately; send `/primary status` to check the current primary channel.

## Groups {#groups}

Every group-capable channel (Feishu, Slack, OneBot, DingTalk) shares the same per-group wake and participation rules (see [Group chats and boundaries](./groups-and-boundaries.md)).

Note that a OneBot account connects to every group it belongs to by default, allowing any group member to assign tasks. Turn unwanted groups off under `groups` in `<dataDir>/onebot/config.json`, or use an allowlist:

```json
{
  "groups": {
    "*": "off",
    "123456789": "on"
  }
}
```

## Attachments, cards and formatting {#attachments-and-cards}

- **Lazy inbound media**: Incoming images, files, audio, and video arrive as lightweight references rather than bloating context; the model fetches them only when needed.
- **Outbound file limits**: Sent files come from the instance workspace, capped at **20 MiB** each; images send as native images.
- **Per-platform formatting**: Feishu uses plain text for regular replies, rich text when Markdown is present, interactive cards and single-choice buttons, audio as voice messages, and `.mp4`/`.mov` as video; WeChat, Telegram, Slack, QQ, and OneBot support text and files; DingTalk groups support Markdown text only.
- **Feishu document comments**: An `@mention` in a comment, or a reply inside a comment thread it joined, wakes the agent and replies inline in plain text. Share the document with the bot first.

## Other chat apps {#external-connector}

To integrate a chat tool that is not built in, write a standalone Connector executable and register its absolute path under `externalConnectors` in instance config. SuperAgent launches it as an isolated channel subprocess over NDJSON while the Connector manages its own credentials. Protocol fields are documented in `superagent/docs/external-connector.md` in the source repository.
