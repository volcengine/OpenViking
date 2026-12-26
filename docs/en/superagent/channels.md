---
description: "Chat channels supported by OpenViking SuperAgent (Feishu/Lark, Slack, WeChat, QQ, OneBot, Telegram, DingTalk groups, email, and external Connectors), including owner binding, primary routing, and media formats."
---

# Chat channels

One SuperAgent instance can connect to multiple chat platforms simultaneously. All channels feed into one shared session and one OpenViking memory: ask it to investigate a build failure in a Feishu group during the day, follow up in a WeChat DM at night, and it picks up immediately without needing context repeated.

![Multi-channel ingestion, shared session, and primary channel routing: isolated Connector subprocesses feed one global session and OpenViking memory; ordinary replies return to the origin chat while proactive notices and approvals route to the owner's primary channel DM](/superagent/14-multichannel-routing.en.svg)

## What each channel supports {#channel-matrix}

| Channel | Direct Chats | Groups | How Owner Is Bound | Capabilities and Notes |
| --- | --- | --- | --- | --- |
| **Feishu / Lark** | Yes | Yes | Feishu account authorized by QR scan | Fullest support: document comments, rich text, interactive cards, choice buttons, meeting notes, and message search as you |
| **Slack** | Yes | Yes (channels) | One-time passphrase sent in DM | Socket Mode (no public callback needed); Slack Connect external channels are treated as external groups |
| **WeChat** | Yes | No | Scanning WeChat account | Only the scanning account can chat; after each scan, send it one message before it can initiate messages to you |
| **QQ (official bot)** | Yes | No | Binding code sent in DM | Official QQ Open Platform bot, not a personal account |
| **QQ (OneBot)** | Yes | Yes | One-time code sent in private chat | Drives a regular QQ account via a OneBot v11 implementation such as NapCat; supports groups and history. Use a disposable account due to third-party client risks |
| **Telegram** | Yes | No | Clicking Start in bot DM | Bot API long polling; machine must reach `api.telegram.org` |
| **DingTalk** | No | Yes (internal groups) | Not bound separately | Secondary channel only, paired with a channel supporting owner DM; responds to group `@mentions` and posts group timer reminders |
| **Email** | — | — | — | Read-only IMAP receive and owner-approved SMTP send; requires a primary chat channel. See [Email](./timers-meetings-email.md#email) |

**The owner** is the person the instance works for, established strictly during channel binding—never by display name or claims in message text. Only the owner can change configuration, role, runtime, group wake levels, or timers (see [Group chats and boundaries](./groups-and-boundaries.md#who-can-change-what)).

## Connect and reauthorize {#connect}

Select channels for a new instance during `ovsa setup`; to add or remove channels later, run `ovsa setup` again and choose edit. When tokens expire or passwords change, reauthorize with:

```bash
ovsa login <channel> [instance]   # e.g. ovsa login lark, ovsa login weixin primary
```

Binding steps per channel:

- **Feishu**: Two QR scans—one to create or select the app and one for user authorization. Existing apps must use long-connection delivery and cannot be shared with another bot service.
- **WeChat**: Scan the terminal QR code and confirm on your phone. One WeChat account binds to one bot at a time; scanning for another instance disconnects the previous one.
- **QQ official bot**: Create a bot on the [QQ Open Platform](https://q.qq.com/#/), enter AppID and AppSecret in setup, and send the terminal's `superagent-bind …` code to the bot in DM within 3 minutes.
- **QQ (OneBot)**: Enable a token-protected WebSocket endpoint in your OneBot implementation reachable only locally or on your private network; enter address and token in setup, then send the one-time code from your own QQ (friended with the account) within 5 minutes.
- **Telegram**: Create a bot with `/newbot` via [@BotFather](https://t.me/BotFather), paste the token in setup, and click **Start** on the generated link within 3 minutes.
- **Slack**: Create the app via the prefilled link printed in the terminal, install it to your workspace, paste `xoxb-` and `xapp-` tokens, and send the one-time passphrase in DM within 5 minutes. Use a dedicated app per instance.
- **DingTalk**: Enable a Stream-mode bot on an internal enterprise app, grant group-send permission, publish it, add it to a trusted internal group, and enter AppKey and AppSecret in setup.

![Owner binding methods and attachment/format adaptation: left compares channel binding flows and re-auth commands; right shows lazy inbound media loading, the 20 MiB workspace outbound file cap, and per-platform formatting capabilities](/superagent/15-channel-auth-and-media.en.svg)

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

## Automatic Feishu reactions {#lark-receipts}

Instances created with `ovsa setup` or the console start with **Automatic reactions** and all four options enabled. Upgrades preserve saved preferences. Older instances without receipt settings keep automatic reactions off.

Open **Channels → Feishu** in the console to configure direct chats and group chats separately. Changes save automatically and apply to the next message.

The Router can use a temporary `OnIt` for work that takes time. When the Router creates a task or routes a follow-up to a worker, SuperAgent handles the receipt automatically. Context-only messages, quiet tasks and tasks that report privately to the owner do not trigger automatic receipts. Group requests must also pass the group rules and mention or reply to the bot.

A receipt indicates that work has started. With automatic removal enabled, the reaction stays while a worker report awaits relay. Text fallback sends one short acknowledgement only when Feishu explicitly denies reaction permission and replies are allowed. Timeouts and uncertain results never trigger a fallback. With automatic reactions off, the assistant can still acknowledge requests according to its Soul.

## Attachments, cards and formatting {#attachments-and-cards}

- **Lazy inbound media**: Incoming images, files, audio, and video arrive as lightweight references rather than bloating context; the model fetches them only when needed.
- **Outbound file limits**: Sent files come from the instance workspace, capped at **20 MiB** each; images send as native images.
- **Per-platform formatting**: Feishu uses plain text for regular replies, rich text when Markdown is present, interactive cards and single-choice buttons, audio as voice messages, and `.mp4`/`.mov` as video; WeChat, Telegram, Slack, QQ, and OneBot support text and files; DingTalk groups support Markdown text only.
- **Feishu document comments**: An `@mention` in a comment, or a reply inside a comment thread it joined, wakes the agent and replies inline in plain text. Share the document with the bot first.

## Other chat apps {#external-connector}

To integrate a chat tool that is not built in, write a standalone Connector executable and register its absolute path under `externalConnectors` in instance config. SuperAgent launches it as an isolated channel subprocess over NDJSON while the Connector manages its own credentials. Protocol fields are documented in `superagent/docs/external-connector.md` in the source repository.
