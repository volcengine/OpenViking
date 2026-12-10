---
description: The chat channels OpenViking SuperAgent supports (Feishu/Lark, Slack, WeChat, QQ, Telegram, DingTalk groups and email), what each can do, and how to connect them.
---

# Chat channels

One instance can serve several channels. They share one session and one OpenViking memory: ask for something in a Feishu group, follow up in WeChat, and it knows which job you mean.

## What each channel supports {#channel-matrix}

| Channel | Direct chats | Groups | How the owner is bound | Notes |
| --- | --- | --- | --- | --- |
| Feishu / Lark | Yes | Yes | The Feishu account that authorized by QR scan | The fullest: document comments, cards, choice buttons, meeting notes, message search as you |
| Slack | Yes | Yes (channels) | A one-time passphrase sent in a direct chat | Socket Mode, no public callback; Slack Connect channels are treated as external |
| WeChat | Yes | No | The WeChat account that scanned | Only the scanning account can chat with it; after each scan, send it a message before it can message you first |
| QQ (official bot) | Yes | No | A binding code sent in a direct chat | A bot on the QQ open platform, not a personal account |
| QQ (OneBot) | Yes | Yes | A one-time code sent in a private chat | Drives an ordinary QQ account through a OneBot v11 implementation such as NapCat; can join groups and read history. QQ may restrict accounts driven by third-party clients, so use one you can afford to lose |
| Telegram | Yes | No | Clicking Start in the bot's direct chat | Bot API long polling; needs access to `api.telegram.org` |
| DingTalk | No | Yes (internal groups) | Not bound separately | Secondary only, next to a channel with an owner direct chat; handles group messages that @mention it and can post timer reminders to the group |
| Email | — | — | — | IMAP read-only, SMTP for replies; needs a chat channel, and every outgoing mail needs the owner's approval. See [Email](./06-timers-meetings-email.md#email) |

**The owner** is the person the instance works for, established by the channel when it is bound, never by a name. Only the owner can change its configuration, role, runtime and timers; see [Group chats and boundaries](./04-groups-and-boundaries.md#who-can-change-what).

## Connect and reauthorize {#connect}

Choose channels for a new instance in `ovsa setup`. For an existing instance, run `ovsa setup` again, choose to edit it, and add or remove channels. When credentials expire or a password changes:

```bash
ovsa login <channel> [instance]   # for example ovsa login lark, ovsa login weixin primary
```

How each channel binds:

- **Feishu**: two scans, one to create or select the app and one for your own authorization. An existing app must use a long connection and must not be watched by another bot service.
- **WeChat**: scan the QR code in the terminal and confirm on your phone. One WeChat account connects to one bot; scanning for another instance disconnects the previous one.
- **QQ official bot**: create a bot on the [QQ open platform](https://q.qq.com/#/), enter its AppID and AppSecret in setup, and send the `superagent-bind …` code shown in the terminal to the bot in a direct chat within three minutes.
- **QQ (OneBot)**: add a token-protected WebSocket server to the OneBot implementation, reachable only from your machine or private network; enter the address and token in setup, then send the one-time code to the account from your own QQ (a friend of the account) within five minutes.
- **Telegram**: create a bot with `/newbot` at [@BotFather](https://t.me/BotFather), paste the token into setup, and click **Start** on the generated link within three minutes.
- **Slack**: create the app from the prefilled configuration the terminal links to, install it to the workspace, paste the `xoxb-` and `xapp-` tokens into setup, and send the one-time passphrase to the bot in a direct chat within five minutes. Use one app per instance.
- **DingTalk**: enable a Stream-mode bot on an internal app, grant it permission to send group messages, publish it, and add it to a trusted internal group; enter the AppKey and AppSecret in setup.

## Primary channel {#primary-channel}

With several chat channels, one is primary: proactive notifications without a clear origin (an important email, for example), email approvals and operational notices go to the owner's direct chat there. A reply always goes back to the channel where the person asked, regardless of the primary.

Send `/primary` in your direct chat on a channel to make it primary; it applies at once. `/primary status` shows the current setting.

## Groups {#groups}

Every channel that supports groups (Feishu, Slack, OneBot, DingTalk) uses the same rules to decide whether a group line wakes it and whether it then answers. Each group can be set separately; see [Group chats and boundaries](./04-groups-and-boundaries.md).

A OneBot account is connected to every group it is in by default, and anyone there can hand it work. To keep it out of a group, set that group to `"off"` under `groups` in `<dataDir>/onebot/config.json`. Safer still: `{"groups": {"*": "off"}}`, then set the groups it should join to `"on"`.

## Attachments, cards and formatting {#attachments-and-cards}

- Incoming images, files, audio and video arrive as resource references; it downloads them when it needs them instead of loading them into context.
- Files it sends come from the workspace, up to 20 MiB each; images are sent as images.
- On Feishu, ordinary replies are plain text, and rich text when they contain Markdown formatting; it can also send cards and single-choice buttons. Audio files are sent as voice messages and `.mp4`/`.mov` as video.
- WeChat, Telegram, Slack, QQ and OneBot support text and files only; DingTalk groups support Markdown text only.
- Feishu document comments: an @mention in a comment, or a reply to a comment it joined, wakes it, and it answers in the comment in plain text. The document must be shared with the bot.

## Other chat apps {#external-connector}

For a chat app that is not built in, write your own connector program: name its absolute path under `externalConnectors` in the instance configuration, and SuperAgent starts it as a channel; the program keeps its own credentials. The protocol and fields are in `superagent/docs/external-connector.md` in the source repository.
