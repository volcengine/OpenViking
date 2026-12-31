---
description: "Which Feishu/Lark permissions OpenViking SuperAgent asks for, what each group of them is for, where the content it reads goes, and how to change them later."
---

# Feishu permissions

When you connect Feishu, `ovsa setup` asks whether you let it read and write Feishu as you:

- **Agree**: it can read everything you can and change it for you, and those changes count as yours. It cannot send messages as you.
- **Do not agree**: it can read only what the bot itself has access to: the groups it is in, messages sent to it, and documents shared with it. Meeting notes are not stored.

| Your answer | Permissions of the bot itself | Permissions to act as you |
| --- | --- | --- |
| Agree | 110 | 133 |
| Agree, for a Q&A assistant | 111 | 114, without chats and mail, because anyone in its groups can ask it |
| Do not agree | 111 | None |

The extra one is the bot's own `search:message`: where it may not search messages as you, it searches only the chats it can see itself.

Feishu counts reading a document, reading a sheet and looking at a view as one permission each, which is why its authorization page is so long. The tables below say what each group is for; the [full list](#full-list) names every one.

## Acting as you {#as-you}

Asked for only if you agree.

| Group | What it sees, and why | What it can change |
| --- | --- | --- |
| **Chats** | Your direct and group chats, those without the bot included. It searches them and looks back before it answers, and goes through the recent ones once at the start to learn what you are working on | Group details, group members, pinned messages, reactions. It cannot send messages as you |
| **Mail** | Messages and mail contacts, when it is asked to look something up | Mail contacts. It cannot send mail |
| **Calendar** | Events and free or busy times, to look up plans and find a slot | Create, edit and delete events and calendars |
| **Meetings** | The AI notes and transcripts of meetings you attended. They are stored in OpenViking after the meeting and looked up when asked about | Read-only |
| **Contacts** | The colleagues you can see, to find people by name and to name those in the meeting notes | Read-only |
| **Docs and Drive** | Documents and files you can open, to search and read them | Create, edit, comment, move, delete, give others access, transfer ownership, change the security label |
| **Wiki** | Wikis you can open, to find material | Create, edit and move pages, manage members |
| **Sheets** | Sheets you can open, to look up data | Create, edit |
| **Base** | Bases you can open, to look up data | Add, change and delete tables, fields, records, views, dashboards, forms, roles and workflows |
| **Slides** | Slides you can open, to read them | Create, edit |
| **Boards** | Boards in documents, to read them | Add and delete what is on them |
| **Tasks** | Your tasks and task lists, to see where they stand | Create, edit, delete, comment |
| **Continued access** | No content. It renews your authorization so that you need not sign in again and again | You authorize it again after [365 days](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/authentication-management/access-token/refresh-user-access-token) |

It looks things up in chats by itself, to answer questions. It touches documents, the calendar or tasks only when someone in the conversation asks for it, and asks before it deletes anything. These are rules written for it; Feishu does not enforce them for you.

## The bot itself {#bot}

Asked for with either answer.

| Group | What it is for | Without it |
| --- | --- | --- |
| **Messages and groups** | Receive and send messages, images and files, react, and see the names, members and history of the groups it is in. Creating a group, adding people and renaming one need it too | It gets no messages and cannot answer. Keep this group |
| **Contacts** | See the names of the people who write to it | It may not know what they are called |
| **Docs and Drive, Wiki, Sheets, Base, Boards** | Read and edit what is shared with the bot, and answer comments that mention it | It cannot open what is shared with it, and misses mentions in comments |
| **Tasks** | Create and follow up tasks in the bot's name | It can manage tasks only as you |
| **Meetings** | Join a meeting it is invited to and follow what is said | It cannot join |
| **The app itself** | Read its own name and check which permissions the app lacks. Those for the bot's menu and slash commands are not used yet | Setup cannot tell which permissions are missing |
| **Cards** | Not used yet; today's cards go through messages | Nothing changes |

It also subscribes to events for messages, recalls, reactions, document comments and meeting invitations, and to the callback of card buttons, all over a long connection that needs no public address.

## Where the content goes {#data}

- To the model service behind the runtime, such as the provider of Codex or Claude Code.
- Conversations, the gist of what it read and the summaries it wrote are stored in your OpenViking, and are searched and quoted later. Meeting notes and transcripts are stored whole, including what others said. You can switch that off under Other settings in `ovsa setup`; a Q&A assistant does not store them by default.
- Everyone in a group sees its answers there, and can ask it too. Its rule is to give what it read as you only to the person who asked. This, again, is a rule written for the model: an answer may still give away what only you can see.

## Changing it later {#change}

| To do this | Go here |
| --- | --- |
| Add or remove single permissions | The Feishu developer console: `https://open.feishu.cn/app/<App ID>/auth`, or `open.larksuite.com` for Lark. Setup prints your link at the end |
| Make an added permission work | One your organization reviews works after [a version is published and an administrator approves it](https://open.feishu.cn/document/server-docs/application-scope/introduction). For one that acts as you, run `ovsa login lark` once more |
| Go from Agree to Do not agree | `ovsa setup`, the instance, Privacy consent under Other settings. Saving removes your Feishu login from this machine |
| Go from Do not agree to Agree | The same place. Saving opens the Feishu pages that add the permissions and have you authorize them |
| Keep it out of your chats for good | Go to Do not agree, or give the instance a new bot in `ovsa setup` |

- Setup does not ask again for a permission you removed in the developer console.
- Removing the chat permissions in the developer console is not enough. Feishu keeps the authorization you gave: history stops, but searching messages by keyword may go on.
- You can add permissions that are not listed here. The bot can use its own right away; `ovsa login lark` does not ask for those that act as you.

## When a permission is missing {#missing}

An app connected by its App ID was not made by setup, so it probably lacks some permissions. You can add them later; the instance can be created first. You need to own or administer the app:

1. Open the [Feishu developer console](https://open.feishu.cn/app) ([open.larksuite.com](https://open.larksuite.com/app) for Lark) and enter the app.
2. Go to **Permissions & Scopes → Batch Actions → Batch import/export scopes** and replace what is in the editor with the JSON below. Permissions the app already has are not affected.
3. If the next step is greyed out, some lines are marked red: your organization has disabled those permissions or does not have them. Delete the marked lines and go on.
4. When asked which data they may reach, keep the defaults, save, and confirm.
5. Under **Events and callbacks → Event Configuration**, choose the **long connection** and add the events in the table below that are missing. Choose the long connection under **Callback Configuration** too, and add `card.action.trigger` (card buttons).
6. **Create Version** and publish it. Permissions that need no review work right after the import; the rest work once the version is published, or once an administrator approves it if your organization reviews it.
7. Run `ovsa login lark` and authorize again, which is what makes the permissions that act as you work. It also names what is still missing.

To grant less, keep only the lines you need; [the bot's own](#bot) and [those that act as you](#as-you) say what each block is for. Keep "Messages and groups", or the bot can neither get messages nor answer.

<details>
<summary><b>The permissions to import, as JSON</b></summary>

```json
{
  "scopes": {
    "tenant": [
      "application:app_slash_command:read",
      "application:app_slash_command:write",
      "application:application:self_manage",
      "application:bot.basic_info:read",
      "application:bot.menu:write",
      "base:app:copy",
      "base:app:create",
      "base:app:read",
      "base:app:update",
      "base:dashboard:create",
      "base:dashboard:delete",
      "base:dashboard:read",
      "base:dashboard:update",
      "base:field:create",
      "base:field:delete",
      "base:field:read",
      "base:field:update",
      "base:form:create",
      "base:form:delete",
      "base:form:read",
      "base:form:update",
      "base:record:create",
      "base:record:delete",
      "base:record:read",
      "base:record:update",
      "base:role:create",
      "base:role:delete",
      "base:role:read",
      "base:role:update",
      "base:table:create",
      "base:table:delete",
      "base:table:read",
      "base:table:update",
      "base:view:read",
      "base:view:write_only",
      "base:workflow:create",
      "base:workflow:delete",
      "base:workflow:read",
      "base:workflow:update",
      "base:workspace:list",
      "board:whiteboard:node:create",
      "board:whiteboard:node:delete",
      "board:whiteboard:node:read",
      "cardkit:card:read",
      "cardkit:card:write",
      "contact:contact.base:readonly",
      "contact:user.base:readonly",
      "docs:document.comment:create",
      "docs:document.comment:delete",
      "docs:document.comment:read",
      "docs:document.comment:update",
      "docs:document.comment:write_only",
      "docs:document.media:download",
      "docs:document.media:upload",
      "docs:document:copy",
      "docs:document:export",
      "docs:event:subscribe",
      "docs:permission.member:auth",
      "docs:permission.member:create",
      "docs:permission.member:transfer",
      "docx:document.block:convert",
      "docx:document:create",
      "docx:document:readonly",
      "docx:document:write_only",
      "drive:drive.metadata:readonly",
      "drive:file:download",
      "drive:file:upload",
      "im:chat.members:bot_access",
      "im:chat.members:read",
      "im:chat.members:write_only",
      "im:chat:create",
      "im:chat:read",
      "im:chat:update",
      "im:message",
      "im:message.group_at_msg.include_bot:readonly",
      "im:message.group_at_msg:readonly",
      "im:message.group_msg",
      "im:message.group_msg.include_bot:read",
      "im:message.p2p_msg:readonly",
      "im:message.pins:read",
      "im:message.pins:write_only",
      "im:message.reactions:read",
      "im:message.reactions:write_only",
      "im:message:readonly",
      "im:message:send_as_bot",
      "im:message:send_multi_users",
      "im:message:send_sys_msg",
      "im:message:update",
      "im:resource",
      "sheets:spreadsheet.meta:read",
      "sheets:spreadsheet.meta:write_only",
      "sheets:spreadsheet:create",
      "sheets:spreadsheet:read",
      "sheets:spreadsheet:write_only",
      "task:comment:write",
      "task:task:read",
      "task:task:write",
      "task:tasklist:read",
      "task:tasklist:write",
      "vc:meeting.bot.join:write",
      "vc:meeting.meetingevent:read",
      "vc:meeting.message:write",
      "wiki:node:copy",
      "wiki:node:create",
      "wiki:node:read",
      "wiki:node:retrieve",
      "wiki:node:update",
      "wiki:space:read",
      "wiki:space:retrieve",
      "wiki:wiki:readonly"
    ],
    "user": [
      "base:app:copy",
      "base:app:create",
      "base:app:read",
      "base:app:update",
      "base:dashboard:create",
      "base:dashboard:delete",
      "base:dashboard:read",
      "base:dashboard:update",
      "base:field:create",
      "base:field:delete",
      "base:field:read",
      "base:field:update",
      "base:form:create",
      "base:form:delete",
      "base:form:read",
      "base:form:update",
      "base:history:read",
      "base:record:create",
      "base:record:delete",
      "base:record:read",
      "base:record:update",
      "base:role:create",
      "base:role:delete",
      "base:role:read",
      "base:role:update",
      "base:table:create",
      "base:table:delete",
      "base:table:read",
      "base:table:update",
      "base:view:read",
      "base:view:write_only",
      "base:workflow:create",
      "base:workflow:delete",
      "base:workflow:read",
      "base:workflow:update",
      "base:workspace:list",
      "board:whiteboard:node:create",
      "board:whiteboard:node:delete",
      "board:whiteboard:node:read",
      "calendar:calendar.event:create",
      "calendar:calendar.event:delete",
      "calendar:calendar.event:read",
      "calendar:calendar.event:update",
      "calendar:calendar.free_busy:read",
      "calendar:calendar:create",
      "calendar:calendar:delete",
      "calendar:calendar:read",
      "calendar:calendar:update",
      "contact:user.base:readonly",
      "contact:user.basic_profile:readonly",
      "contact:user:search",
      "docs:document.comment:create",
      "docs:document.comment:delete",
      "docs:document.comment:read",
      "docs:document.comment:update",
      "docs:document.comment:write_only",
      "docs:document.content:read",
      "docs:document.media:download",
      "docs:document.media:upload",
      "docs:document:copy",
      "docs:document:export",
      "docs:document:import",
      "docs:event:subscribe",
      "docs:permission.member:apply",
      "docs:permission.member:auth",
      "docs:permission.member:create",
      "docs:permission.member:transfer",
      "docs:permission.setting:read",
      "docs:permission.setting:write_only",
      "docs:secure_label:write_only",
      "docx:document:create",
      "docx:document:readonly",
      "docx:document:write_only",
      "drive:drive.metadata:readonly",
      "drive:file:download",
      "drive:file:upload",
      "drive:file:view_record:readonly",
      "drive:quota_detail:read_one",
      "im:chat.members:read",
      "im:chat.members:write_only",
      "im:chat:read",
      "im:chat:update",
      "im:message.group_msg:get_as_user",
      "im:message.p2p_msg:get_as_user",
      "im:message.pins:read",
      "im:message.pins:write_only",
      "im:message.reactions:read",
      "im:message.reactions:write_only",
      "im:message:readonly",
      "mail:event",
      "mail:user_mailbox.mail_contact:read",
      "mail:user_mailbox.mail_contact:write",
      "mail:user_mailbox.message.address:read",
      "mail:user_mailbox.message.body:read",
      "mail:user_mailbox.message.subject:read",
      "mail:user_mailbox:readonly",
      "offline_access",
      "search:docs:read",
      "search:message",
      "sheets:spreadsheet.meta:read",
      "sheets:spreadsheet.meta:write_only",
      "sheets:spreadsheet:create",
      "sheets:spreadsheet:read",
      "sheets:spreadsheet:write_only",
      "slides:presentation:create",
      "slides:presentation:read",
      "slides:presentation:update",
      "slides:presentation:write_only",
      "space:document:delete",
      "space:document:move",
      "space:document:shortcut",
      "space:folder:create",
      "task:comment:write",
      "task:task:read",
      "task:task:write",
      "task:tasklist:read",
      "task:tasklist:write",
      "vc:meeting.meetingevent:read",
      "vc:meeting.search:read",
      "vc:note:read",
      "wiki:member:create",
      "wiki:member:retrieve",
      "wiki:member:update",
      "wiki:node:copy",
      "wiki:node:create",
      "wiki:node:move",
      "wiki:node:read",
      "wiki:node:retrieve",
      "wiki:node:update",
      "wiki:space:read",
      "wiki:space:retrieve",
      "wiki:space:write_only",
      "wiki:wiki:readonly"
    ]
  }
}
```

</details>

| Event | Used when |
| --- | --- |
| `im.message.receive_v1` | a message arrives; required |
| `im.message.recalled_v1` | a message is recalled |
| `im.message.reaction.created_v1` | a reaction is added |
| `im.message.reaction.deleted_v1` | a reaction is removed |
| `drive.notice.comment_add_v1` | it is @mentioned in a document comment |
| `vc.bot.meeting_invited_v1` | it is invited to a meeting |
| `vc.bot.meeting_activity_v1` | something happens in the meeting |
| `vc.bot.meeting_ended_v1` | the meeting ends |

Setup may name missing permissions for an app it made, too: Feishu's page silently leaves out what your organization does not allow or Feishu does not offer, and authorizing again does not add it. Whatever does not need them works. If you do need one, ask an administrator to allow it, then run `ovsa login lark` again.

## Full list {#full-list}

The names are Feishu's own, with the number of permissions in brackets.

<details>
<summary><b>133 permissions to act as you</b></summary>

- **Chats** (12): `im:chat.members:read` View group members; `im:chat.members:write_only` Add and remove group member; `im:chat:read` View group information; `im:chat:update` Update group information; `im:message.group_msg:get_as_user` Get group chat messages as user; `im:message.p2p_msg:get_as_user` Get direct messages as user; `im:message.pins:read` View pinned message; `im:message.pins:write_only` Pin and unpin message; `im:message.reactions:read` View message reaction; `im:message.reactions:write_only` Send and delete message reaction; `im:message:readonly` Read direct messages and group chat messages; `search:message` Search for messages by keyword
- **Mail** (7): `mail:event` Subscribe to email-related events; `mail:user_mailbox.mail_contact:read` View email contact; `mail:user_mailbox.mail_contact:write` View, create, update, and delete email contact; `mail:user_mailbox.message.address:read` Retrieve address-related fields from email content; `mail:user_mailbox.message.body:read` Retrieve email body; `mail:user_mailbox.message.subject:read` Retrieve email subject; `mail:user_mailbox:readonly` Retrieve user's business email
- **Calendar** (9): `calendar:calendar.event:create` Create event; `calendar:calendar.event:delete` Delete event; `calendar:calendar.event:read` Read event; `calendar:calendar.event:update` Update event; `calendar:calendar.free_busy:read` View availability in calendar; `calendar:calendar:create` Create calendar; `calendar:calendar:delete` Delete calendar; `calendar:calendar:read` View calendar; `calendar:calendar:update` Update calendar
- **Meetings** (3): `vc:meeting.meetingevent:read` Get meeting info; `vc:meeting.search:read` Search meetings; `vc:note:read` Get AI Notes
- **Contacts** (3): `contact:user.base:readonly` Obtain user's basic information; `contact:user.basic_profile:readonly` Get user's basic info; `contact:user:search` Search users
- **Docs and Drive** (32): `docs:document.comment:create` Add and reply to comment in document; `docs:document.comment:delete` Delete comment in document; `docs:document.comment:read` Get comments in document; `docs:document.comment:update` Modify comment in document; `docs:document.comment:write_only` Reply, edit, delete comment in document; `docs:document.content:read` View document content; `docs:document.media:download` Download image and file in document; `docs:document.media:upload` Upload image and file to document; `docs:document:copy` Duplicate document; `docs:document:export` Export document; `docs:document:import` View and create document import task; `docs:event:subscribe` Subscribe to document-related events; `docs:permission.member:apply` Request docs permission; `docs:permission.member:auth` Verify user's access to document; `docs:permission.member:create` Add document collaborator; `docs:permission.member:transfer` Transfer ownership of document; `docs:permission.setting:read` Query permission settings of document; `docs:permission.setting:write_only` Modify permission settings of document; `docs:secure_label:write_only` Change document classification levels; `docx:document:create` Create upgraded Docs; `docx:document:readonly` View upgraded Docs; `docx:document:write_only` Edit upgraded Docs; `drive:drive.metadata:readonly` View the metadata of files in My Space; `drive:file:download` Download file in My Space; `drive:file:upload` Upload file; `drive:file:view_record:readonly` Get document's view history; `drive:quota_detail:read_one` View own storage and usage information; `search:docs:read` Search document; `space:document:delete` Delete folder and document in My Space; `space:document:move` Move folder and document in My Space; `space:document:shortcut` Create document shortcut; `space:folder:create` Create folder in My Space
- **Wiki** (13): `wiki:member:create` Add wiki space member; `wiki:member:retrieve` View wiki space member list; `wiki:member:update` Update wiki space member; `wiki:node:copy` Create wiki space node copy; `wiki:node:create` Create wiki space node; `wiki:node:move` Move wiki space node; `wiki:node:read` View wiki space node information; `wiki:node:retrieve` View wiki space node list; `wiki:node:update` Update wiki space node information; `wiki:space:read` View wiki space information; `wiki:space:retrieve` View wiki space list; `wiki:space:write_only` Create and update wiki space; `wiki:wiki:readonly` View all Wiki
- **Sheets** (5): `sheets:spreadsheet.meta:read` Query metadata of spreadsheet; `sheets:spreadsheet.meta:write_only` Modify metadata of spreadsheet; `sheets:spreadsheet:create` Create spreadsheet; `sheets:spreadsheet:read` View spreadsheet; `sheets:spreadsheet:write_only` Edit spreadsheet
- **Base** (36): `base:app:copy` Duplicate base; `base:app:create` Create base; `base:app:read` Get base information; `base:app:update` Update base; `base:dashboard:create` Create dashboard; `base:dashboard:delete` Delete dashboard; `base:dashboard:read` Get dashboard information; `base:dashboard:update` Update dashboard; `base:field:create` Add field; `base:field:delete` Delete field; `base:field:read` Get field information; `base:field:update` Update field; `base:form:create` Create form; `base:form:delete` Delete form; `base:form:read` Get form data; `base:form:update` Update form data; `base:history:read` Read base's edit history; `base:record:create` Add record; `base:record:delete` Delete record; `base:record:read` Get specified record; `base:record:update` Update record; `base:role:create` Add custom role; `base:role:delete` Delete custom role; `base:role:read` Read custom role; `base:role:update` Update custom role; `base:table:create` Add table; `base:table:delete` Delete table; `base:table:read` Get table information; `base:table:update` Update table; `base:view:read` Get views; `base:view:write_only` Add, update, delete view; `base:workflow:create` Create automation/workflow; `base:workflow:delete` Delete automation/workflow; `base:workflow:read` View automation/workflow; `base:workflow:update` Update automation/workflow; `base:workspace:list` List base spaces
- **Slides** (4): `slides:presentation:create` Create slides; `slides:presentation:read` View slides; `slides:presentation:update` Edit slides; `slides:presentation:write_only` Create and edit slides
- **Boards** (3): `board:whiteboard:node:create` Create board node; `board:whiteboard:node:delete` Delete board node; `board:whiteboard:node:read` View board node
- **Tasks** (5): `task:comment:write` View, create, update, and delete task comment; `task:task:read` View task details; `task:task:write` View, create, update, and delete task; `task:tasklist:read` View Task List; `task:tasklist:write` View, create, update, and delete Task List
- **Continued access** (1): `offline_access` Get continued access to authorized data

</details>

<details>
<summary><b>110 permissions of the bot itself</b></summary>

- **Messages and groups** (22): `im:chat.members:bot_access` Subscribe to events of bot joining and leaving group; `im:chat.members:read` View group members; `im:chat.members:write_only` Add and remove group member; `im:chat:create` Create group; `im:chat:read` View group information; `im:chat:update` Update group information; `im:message` Read and send direct messages and group chat messages; `im:message.group_at_msg.include_bot:readonly` Receive mentions from other bots and users; `im:message.group_at_msg:readonly` Receive users' mentions; `im:message.group_msg` Read all messages in associated group chat (sensitive scope); `im:message.group_msg.include_bot:read` Receive group messages from users and bots; `im:message.p2p_msg:readonly` Get direct messages sent to bot; `im:message.pins:read` View pinned message; `im:message.pins:write_only` Pin and unpin message; `im:message.reactions:read` View message reaction; `im:message.reactions:write_only` Send and delete message reaction; `im:message:readonly` Read direct messages and group chat messages; `im:message:send_as_bot` Send messages as an app; `im:message:send_multi_users` Send batch messages to multiple users; `im:message:send_sys_msg` Send specified template system message; `im:message:update` Update message; `im:resource` Read and upload images or other files
- **Meetings** (3): `vc:meeting.bot.join:write` Join and leave meetings; `vc:meeting.meetingevent:read` Get meeting info; `vc:meeting.message:write` Send in-meeting messages and emoji reactions
- **Contacts** (2): `contact:contact.base:readonly` Get basic information in contacts; `contact:user.base:readonly` Obtain user's basic information
- **Docs and Drive** (20): `docs:document.comment:create` Add and reply to comment in document; `docs:document.comment:delete` Delete comment in document; `docs:document.comment:read` Get comments in document; `docs:document.comment:update` Modify comment in document; `docs:document.comment:write_only` Reply, edit, delete comment in document; `docs:document.media:download` Download image and file in document; `docs:document.media:upload` Upload image and file to document; `docs:document:copy` Duplicate document; `docs:document:export` Export document; `docs:event:subscribe` Subscribe to document-related events; `docs:permission.member:auth` Verify user's access to document; `docs:permission.member:create` Add document collaborator; `docs:permission.member:transfer` Transfer ownership of document; `docx:document.block:convert` Convert text to cloud document block; `docx:document:create` Create upgraded Docs; `docx:document:readonly` View upgraded Docs; `docx:document:write_only` Edit upgraded Docs; `drive:drive.metadata:readonly` View the metadata of files in My Space; `drive:file:download` Download file in My Space; `drive:file:upload` Upload file
- **Wiki** (8): `wiki:node:copy` Create wiki space node copy; `wiki:node:create` Create wiki space node; `wiki:node:read` View wiki space node information; `wiki:node:retrieve` View wiki space node list; `wiki:node:update` Update wiki space node information; `wiki:space:read` View wiki space information; `wiki:space:retrieve` View wiki space list; `wiki:wiki:readonly` View all Wiki
- **Sheets** (5): `sheets:spreadsheet.meta:read` Query metadata of spreadsheet; `sheets:spreadsheet.meta:write_only` Modify metadata of spreadsheet; `sheets:spreadsheet:create` Create spreadsheet; `sheets:spreadsheet:read` View spreadsheet; `sheets:spreadsheet:write_only` Edit spreadsheet
- **Base** (35): `base:app:copy` Duplicate base; `base:app:create` Create base; `base:app:read` Get base information; `base:app:update` Update base; `base:dashboard:create` Create dashboard; `base:dashboard:delete` Delete dashboard; `base:dashboard:read` Get dashboard information; `base:dashboard:update` Update dashboard; `base:field:create` Add field; `base:field:delete` Delete field; `base:field:read` Get field information; `base:field:update` Update field; `base:form:create` Create form; `base:form:delete` Delete form; `base:form:read` Get form data; `base:form:update` Update form data; `base:record:create` Add record; `base:record:delete` Delete record; `base:record:read` Get specified record; `base:record:update` Update record; `base:role:create` Add custom role; `base:role:delete` Delete custom role; `base:role:read` Read custom role; `base:role:update` Update custom role; `base:table:create` Add table; `base:table:delete` Delete table; `base:table:read` Get table information; `base:table:update` Update table; `base:view:read` Get views; `base:view:write_only` Add, update, delete view; `base:workflow:create` Create automation/workflow; `base:workflow:delete` Delete automation/workflow; `base:workflow:read` View automation/workflow; `base:workflow:update` Update automation/workflow; `base:workspace:list` List base spaces
- **Boards** (3): `board:whiteboard:node:create` Create board node; `board:whiteboard:node:delete` Delete board node; `board:whiteboard:node:read` View board node
- **Tasks** (5): `task:comment:write` View, create, update, and delete task comment; `task:task:read` View task details; `task:task:write` View, create, update, and delete task; `task:tasklist:read` View Task List; `task:tasklist:write` View, create, update, and delete Task List
- **The app itself** (5): `application:app_slash_command:read` View Slash Commands; `application:app_slash_command:write` Manage Slash Commands; `application:application:self_manage` Manage app's own resources; `application:bot.basic_info:read` View bot information; `application:bot.menu:write` Create, update, delete bot menu
- **Cards** (2): `cardkit:card:read` Get card information; `cardkit:card:write` Create and update card

</details>
