---
description: Have OpenViking SuperAgent remind you and work on a schedule, collect Feishu meeting notes automatically, and receive email and draft replies that go out only with the owner's approval.
---

# Timers, meeting notes and email

Besides chat messages, SuperAgent is woken by timers, meeting notes and email. All of it is stored in OpenViking and can be looked up from any conversation later.

## Timers {#timers}

Just say it in your direct chat, for example:

> Every Thursday at 12:30, collect the unresolved questions from this week in the Q&A group and post them here.

> Remind me to go through the release checklist tomorrow at 10 am.

It creates a timer. When it fires, the agent wakes with the task description written at the time and decides what to do: send a reminder, or look things up and run work first and then send the result. The message can go to the direct chat or group where it was asked for, or privately to the owner.

| Rule | Details |
| --- | --- |
| Schedules | Once, a fixed interval, daily, or on given weekdays. Conditions such as "workdays only" or "except holidays" go in the task description, and it judges them when it wakes |
| Who can create one | The owner directly. When anyone else asks for a reminder, it asks the owner privately and creates it once the owner agrees |
| Listing and cancelling | Ask it in your direct chat ("what timers are there?", "cancel the Thursday one"); the local console has a timers page too |
| Where it is stored | In the instance's OpenViking by default, so it survives a reinstall or a move to another machine |

An occurrence counts as done only once its message is confirmed sent; if sending fails it is not done, and the agent is reminded again. Sending and recording completion are not one transaction, so in rare cases the same reminder can be delivered twice.

In DingTalk groups, reminders are posted to the same group as native DingTalk reminders.

## Meeting notes {#meeting-notes}

When enabled, it collects the smart notes and transcripts of the Feishu meetings you attend into `viking://~/resources/meetings/<meeting-id>/` in OpenViking. Later you can ask "what did we decide in last week's meeting with X?" or "which meeting was this raised in?", and it reads the full text to answer.

- **Turning it on**: switch on meeting notes under **Other settings** in setup. The first Feishu colleague instance has it on by default; Q&A instances have it off.
- **How it collects**: at startup and every 15 minutes it queries recent meetings as you, looking back 30 days the first time. Notes usually appear 1 to 4 minutes after a meeting and are stored about 15 to 20 minutes later; if none appear within two hours, it stops waiting.
- **No interruptions**: collecting does not wake the agent or send messages. Notes you cannot read are not stored; documents linked from them are read on demand, not copied.
- Enable it on only one instance per machine, or meetings are collected twice.

## Email {#email}

Email cannot be a channel on its own; it needs a chat channel beside it (the primary channel).

**Receiving.** It watches IMAP read-only: it never marks mail as read, moves or deletes it. Before the agent sees a message, the whole mail is stored in OpenViking under `viking://~/resources/emails/`: body, addresses, time and attachment list, with PDF, Word, Excel, PowerPoint and similar attachments parsed to text. The agent first gets the addresses, the attachment list and the start of the body, and reads the rest when it needs to. When it judges that a mail needs your attention, it messages you on the primary channel. Mailing-list and subscription mail is marked; auto-replies, most bounces and its own replies are skipped.

**Replying.** It **cannot send email directly**. Whether you asked for a reply or it thinks one is due, it can only draft; the daemon sends the owner the sender account, recipients, subject and body for approval:

- With Feishu as the primary channel, this is a card where you can edit the body and then send or cancel.
- With WeChat, Telegram, Slack, QQ or OneBot, reply with numbered commands: `发送 3` sends draft 3, `不发 3` discards it, `修改 3 <new body>` replaces the body (the edited draft is shown again and still needs to be sent). These are literal Chinese command forms.

Only the owner can approve, once per draft, within three days.

**Configuration.** Add one or more mailboxes to an instance in `ovsa setup`. Gmail, QQ Mail and 163/126/yeah.net have presets; other servers are entered by hand. IMAP and SMTP are tested before saving. The password is the mailbox's app password (QQ and 163 call it an authorization code), with IMAP/SMTP enabled in the mailbox first; OAuth-only providers such as Outlook are not supported. Change a password with `ovsa login email`.

On first start it watches only mail that arrives afterwards and does not import existing mail. It watches the inbox by default and can watch one or more other folders.
