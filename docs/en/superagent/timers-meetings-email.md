---
description: "Non-chat triggers in OpenViking SuperAgent: scheduled timers persisted in OpenViking, silent Feishu meeting note archival, and read-only email receive with owner-approved replies."
---

# Timers, meeting notes and email

Beyond live chat messages, SuperAgent handles scheduled timers, automatic Feishu meeting note collection, and email ingestion with owner-approved replies. All three store their records in OpenViking so any later conversation can look them up.

![Timer execution flow and automatic Feishu meeting notes collection: top lane shows timer creation/approval, OpenViking persistence, scheduled wake/execution, and delivery confirmation; bottom lane shows 15-minute Feishu polling, wait window, silent archival, and on-demand recall](/superagent/19-timers-and-meetings-flow.en.svg)

## Timers {#timers}

Create timers in natural language inside your owner DM, for example:

> Every Thursday at 12:30, collect the unresolved questions from this week in the Q&A group and post them here.

> Remind me to go through the release checklist tomorrow at 10 am.

When a timer fires, SuperAgent wakes with the saved task description and decides what to do—sending a simple reminder directly, or searching memory and dispatching a Worker before posting the result back to the originating chat or owner DM.

| Rule | Details |
| --- | --- |
| **Schedules** | One-shot, fixed interval, daily, or specific weekdays. Conditions such as "workdays only" or "skip holidays" live in the task description and are evaluated on wake |
| **Who can create** | Owner directly; requests from others trigger a private confirmation with the owner before creation. On a shared instance, `agents[].memberTimerLimit` in `config.json` (for example `3`) lets each chat member keep up to that many active timers of their own without asking, delivered only to the chat they asked in and repeating at most hourly |
| **View and cancel** | Ask in owner DM ("what timers are active?", "cancel the Thursday one") or manage them on the local console's Timers page |
| **Persistence** | Stored in the instance's OpenViking (`timers-state.json`) by default, surviving reinstalls and machine moves |

An occurrence is marked complete only after its delivery succeeds; failed sends are retried later. Because sending and recording completion are separate steps, a rare crash right between them can deliver a reminder twice.

In DingTalk groups, scheduled reminders post to the same group as native DingTalk reminders.

## Meeting notes {#meeting-notes}

Once enabled, SuperAgent archives smart notes and full transcripts from Feishu meetings you attend under `viking://~/resources/meetings/<meeting-id>/`. Later in owner DM, you can ask "what did we decide in last week's review?" or "which meeting mentioned the cache fix?", and it reads the full text to answer.

- **How to enable**: Toggle meeting notes under **Other settings** in `ovsa setup`. Enabled by default on the first Feishu colleague instance and disabled on Q&A instances.
- **Collection cadence**: Polls recent meetings as you on startup and every 15 minutes, looking back 30 days on the first run. Notes normally appear 1 to 4 minutes after a meeting and archive about 15 to 20 minutes later; if none appear within two hours, polling stops waiting.
- **Silent background capture**: Collection never wakes the chat model or sends messages. Unreadable notes are skipped; external links inside notes are read on demand rather than copied wholesale.
- **Single-instance rule**: Enable meeting notes on only one instance per machine to avoid duplicate captures.

Per the information boundary rules, personal meeting notes are referenced only in owner DM and never shared in groups.

## Email {#email}

Email cannot run standalone and must pair with a primary chat channel. Two rules govern the email pipeline: **receiving stays strictly read-only, and outgoing mail never bypasses owner approval.**

![Read-only email receive and owner-approved reply flow: top shows IMAP read-only watching, full-text and attachment archival to OpenViking, summary preview to Router, and primary-DM alerts; bottom shows reply drafting, Feishu interactive card or numbered command approval (single-use, 3-day TTL), and SMTP send](/superagent/20-email-approval-flow.en.svg)

### Receiving: Read-Only IMAP, Full Archive First {#email-receive}

- **Never modifies your mailbox**: IMAP runs read-only—never marking messages read, moving folders, or deleting mail. First launch watches only newly arriving mail without importing old history; watches the inbox by default and can monitor additional folders.
- **Archives full body and parsed attachments**: Before the agent sees an email, its body, addresses, timestamp, and attachment list save to `viking://~/resources/emails/`, with PDF, Word, Excel, and PowerPoint attachments parsed into searchable text.
- **On-demand detail and noise filtering**: The Router sees sender, subject, attachment list, and an opening preview first, calling `read_email` only when full detail is needed. When an email deserves attention, it notifies the owner on the primary channel. Mailing lists and newsletters are labeled; auto-replies, most bounces, and its own replies are skipped.

### Replying: Draft Only, Approved One by One {#email-reply}

SuperAgent **has no direct SMTP send tool**. Whether you ask for a reply or it proposes one, it creates a draft and sends sender account, recipients, subject, and body to the owner for approval:

- **Feishu primary channel**: Delivers an interactive approval card where you can edit the body inline and click Send or Cancel.
- **WeChat, Telegram, Slack, QQ, or OneBot primary channel**: Reply with numbered commands—`发送 3` sends draft 3, `不发 3` discards it, and `修改 3 <new body>` replaces the body (the updated draft is displayed again and still requires final confirmation). These are literal Chinese command forms.

Only the owner can approve, once per draft, within a 3-day window.

### Mailbox Configuration {#email-config}

Add one or more mailboxes during `ovsa setup`. Gmail, QQ Mail, and 163/126/yeah.net ship with presets; other servers can be entered manually, with IMAP and SMTP connectivity tested before saving.

Use an **app password** (called an authorization code on QQ Mail and 163) with IMAP/SMTP enabled in mailbox settings. OAuth-only mailboxes such as Outlook are not supported yet. Update credentials after a password change with `ovsa login email`.
