---
description: "OpenViking SuperAgent 向飞书申请哪些权限，每一块用来做什么，读到的内容去了哪里，以后怎么改。"
---

# 飞书权限

接飞书时，`ovsa setup` 会问你同不同意它用你的身份读写飞书：

- **同意**：它能读你能访问的所有数据，也能替你改，改动都算你做的。它不能用你的名义发消息。
- **不同意**：它只能读机器人自己有权访问的数据，也就是它所在的群、发给它的消息和分享给它的文档。会议纪要入库用不了。

| 你的选择 | 机器人自己的权限 | 用你身份的权限 |
| --- | --- | --- |
| 同意 | 110 项 | 133 项 |
| 同意，角色是答疑助手 | 111 项 | 114 项，不含聊天和邮箱，因为群里谁都能问它 |
| 不同意 | 111 项 | 不申请 |

多出来的一项是机器人自己的 `search:message`：不能用你的身份搜消息时，它只搜自己看得到的聊天。

读文档、读表格、看视图在飞书里各算一项，所以授权页上的条目很多。下面按块说明用途，每一项的名字见[完整清单](#full-list)。

## 用你身份的权限 {#as-you}

选了同意才会申请。

| 块 | 看什么，用来做什么 | 能改什么 |
| --- | --- | --- |
| **聊天** | 你的私聊和群聊，包括机器人不在的。回答之前搜消息、翻历史，刚上手时看一遍最近的，了解你在忙什么 | 群信息、群成员、置顶消息、表情。不能用你的名义发消息 |
| **邮箱** | 信件和邮箱联系人。要它查信的时候用 | 邮箱联系人。不能发信 |
| **日历** | 日程和忙闲。看安排、找空档 | 新建、修改、删除日程和日历 |
| **会议** | 你参加的会议的智能纪要和文字记录。会后自动存进 OpenViking，问起时查 | 只读 |
| **通讯录** | 你看得到的同事。按名字找人，给纪要里的参会人对上名字 | 只读 |
| **云文档和云空间** | 你能打开的文档和文件。搜资料、读内容 | 新建、修改、评论、移动、删除，给别人开权限，转让所有者，改密级 |
| **知识库** | 你能打开的知识库。找资料 | 新建、修改、移动页面，管理成员 |
| **电子表格** | 你能打开的表格。查数据 | 新建、修改 |
| **多维表格** | 你能打开的多维表格。查数据 | 增删改数据表、字段、记录、视图、仪表盘、表单、角色和自动化流程 |
| **幻灯片** | 你能打开的幻灯片。读内容 | 新建、修改 |
| **画板** | 文档里的画板。读内容 | 新建、删除画板里的内容 |
| **任务** | 你的任务和清单。看进度 | 新建、修改、删除、评论 |
| **持续访问** | 不读内容，只让授权自动续期，不用反复登录 | 满 [365 天](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/authentication-management/access-token/refresh-user-access-token)要再授权一次 |

聊天它会自己去查，用来回答问题。文档、日历、任务这些，要对话里有人叫它做才会动，删除之前先问。这是写给它的规则，飞书不会替你拦。

## 机器人自己的权限 {#bot}

同意和不同意都会申请。

| 块 | 用来做什么 | 关掉以后 |
| --- | --- | --- |
| **消息和群** | 收发消息、图片和文件，点表情，看它所在群的名字、成员和历史消息。要它建群、加人、改群名也靠这一块 | 收不到消息，也回不了话。这一块要留着 |
| **通讯录** | 看给它发消息的人叫什么 | 可能叫不出对方的名字 |
| **云文档和云空间、知识库、电子表格、多维表格、画板** | 读写分享给机器人的内容，回答文档评论里 @ 它的问题 | 打不开分享给它的内容，在评论里也叫不动它 |
| **任务** | 用机器人的名义建任务、跟进任务 | 只能用你的身份管任务 |
| **会议** | 被邀请时入会，听会上的发言 | 邀请了也进不去 |
| **应用信息** | 读自己的名字，核对应用缺哪些权限。机器人菜单和 Slash Command 这几项还没用到 | setup 查不出缺什么权限 |
| **卡片** | 还没用到，现在的卡片走消息那一块 | 没有影响 |

另外订阅收到消息、消息撤回、表情、文档评论和会议邀请这几类事件，以及卡片按钮的回调，都走长连接，不需要公网地址。

## 读到的内容去了哪里 {#data}

- 发给 Runtime 背后的模型服务，例如 Codex 或 Claude Code 各自的服务商。
- 对话、读到的要点和做的总结存进你的 OpenViking，以后会检索和引用。会议的智能纪要和文字记录存的是全文，会上别人说的也在里面；在 `ovsa setup` 的“其他设置”里可以关掉，答疑助手默认不存。
- 它在群里的回复大家都看得到，群里的人也能问它。它的规则是，用你身份读到的内容只回给提问的人。这同样是写给模型的规则，回答里仍可能带出只有你看得到的内容。

## 以后怎么改 {#change}

| 想做什么 | 怎么做 |
| --- | --- |
| 加减某几项权限 | 在飞书开放平台编辑：`https://open.feishu.cn/app/<App ID>/auth`，Lark 国际版是 `open.larksuite.com`。setup 结束时会列出你的链接 |
| 让新加的权限生效 | 企业要审核的，[发布版本并由管理员通过](https://open.feishu.cn/document/server-docs/application-scope/introduction)后生效。加的是用你身份的，再运行一次 `ovsa login lark` |
| 从同意改成不同意 | `ovsa setup` 选这个实例，改“其他设置”里的“隐私授权”。保存时删掉这台机器上你的飞书登录 |
| 从不同意改成同意 | 同一个地方。保存时打开飞书页面，加上权限，再由你授权 |
| 不让它再碰你的聊天 | 改成不同意，或者在 `ovsa setup` 里给它换一个新的机器人 |

- 在开放平台上去掉的权限，setup 不会再来要。
- 聊天权限只在开放平台上去掉还不够。飞书会保留你已经给过的授权，历史翻不了，按关键词搜消息可能还能用。
- 清单以外的权限也可以加。机器人自己的能直接用，用你身份的 `ovsa login lark` 不会申请。

## 提示缺少权限 {#missing}

用 App ID 接入的应用不是 setup 建的，权限多半没开全。缺的可以晚点再补，不影响先把实例建好。补的时候需要你是应用的所有者或管理员：

1. 打开[飞书开放平台](https://open.feishu.cn/app)（国际版是 [open.larksuite.com](https://open.larksuite.com/app)），进入这个应用。
2. **权限管理 → 批量处理 → 批量导入/导出权限**，把编辑框里的内容换成下面的 JSON。已经开通的权限不受影响。
3. 下一步是灰的，说明有几行被标红：你的企业禁用了这几项，或者没有提供。删掉标红的行再继续。
4. 问到可访问的数据范围时，保持默认并保存，再点**确定开通**。
5. **事件与回调 → 事件配置**，订阅方式选**长连接**，补上下面表里缺的事件。**回调配置**也选长连接，加上 `card.action.trigger`（卡片按钮）。
6. **创建版本**并发布。免审核的权限导入后就生效，其余的发布后生效；企业要审核的，等管理员通过。
7. 运行 `ovsa login lark`，再授权一次，用你身份的权限才会生效。它也会列出还缺哪些。

不想全开，就只留用得到的行，每块的用途见[机器人自己的权限](#bot)和[用你身份的权限](#as-you)。“消息和群”要留着，否则收不到消息，也回不了话。

<details>
<summary><b>要导入的权限 JSON</b></summary>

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

| 事件 | 什么时候用到 |
| --- | --- |
| `im.message.receive_v1` | 收到消息，必须有 |
| `im.message.recalled_v1` | 消息被撤回 |
| `im.message.reaction.created_v1` | 有人点表情 |
| `im.message.reaction.deleted_v1` | 有人取消表情 |
| `drive.notice.comment_add_v1` | 文档评论里 @ 它 |
| `vc.bot.meeting_invited_v1` | 邀请它入会 |
| `vc.bot.meeting_activity_v1` | 会上的动态 |
| `vc.bot.meeting_ended_v1` | 会议结束 |

setup 建的应用也可能提示缺权限：企业不允许的，或者飞书没有开放的，授权页会直接略过，重新授权也补不上。没用到它们的功能都正常；确实需要，请企业管理员放开之后再运行 `ovsa login lark`。

## 完整清单 {#full-list}

名字是飞书开放平台上的原文，括号里是项数。

<details>
<summary><b>用你身份的 133 项</b></summary>

- **聊天**（12）：`im:chat.members:read` 查看群成员；`im:chat.members:write_only` 添加、移除群成员；`im:chat:read` 查看群信息；`im:chat:update` 更新群信息；`im:message.group_msg:get_as_user` 以用户身份获取群聊消息；`im:message.p2p_msg:get_as_user` 以用户身份获取单聊群消息；`im:message.pins:read` 查看 Pin 消息；`im:message.pins:write_only` 添加、取消 Pin 消息；`im:message.reactions:read` 查看消息表情回复；`im:message.reactions:write_only` 发送、删除消息表情回复；`im:message:readonly` 获取单聊、群组消息；`search:message` 获取消息搜索结果
- **邮箱**（7）：`mail:event` 订阅邮箱相关事件；`mail:user_mailbox.mail_contact:read` 查看邮箱联系人；`mail:user_mailbox.mail_contact:write` 查看、创建、更新、删除邮箱联系人；`mail:user_mailbox.message.address:read` 获取邮件内容中地址相关字段；`mail:user_mailbox.message.body:read` 获取邮件正文；`mail:user_mailbox.message.subject:read` 获取邮件主题；`mail:user_mailbox:readonly` 查询用户的企业邮箱
- **日历**（9）：`calendar:calendar.event:create` 创建日程；`calendar:calendar.event:delete` 删除日程；`calendar:calendar.event:read` 读取日程信息；`calendar:calendar.event:update` 更新日程；`calendar:calendar.free_busy:read` 读取日历忙闲信息；`calendar:calendar:create` 创建日历；`calendar:calendar:delete` 删除日历；`calendar:calendar:read` 读取日历信息；`calendar:calendar:update` 更新日历
- **会议**（3）：`vc:meeting.meetingevent:read` 获取会议信息；`vc:meeting.search:read` 搜索视频会议；`vc:note:read` 获取智能纪要
- **通讯录**（3）：`contact:user.base:readonly` 获取用户基本信息；`contact:user.basic_profile:readonly` 获取用户的基本信息；`contact:user:search` 搜索用户
- **云文档和云空间**（32）：`docs:document.comment:create` 添加、回复云文档中的评论；`docs:document.comment:delete` 删除云文档中的评论；`docs:document.comment:read` 获取云文档中的评论；`docs:document.comment:update` 修改云文档中的评论；`docs:document.comment:write_only` 回复、修改、删除云文档中的评论；`docs:document.content:read` 查看云文档内容；`docs:document.media:download` 下载云文档中的图片和附件；`docs:document.media:upload` 上传图片和附件到云文档中；`docs:document:copy` 复制云文档；`docs:document:export` 导出云文档；`docs:document:import` 查看、创建云文档导入任务；`docs:event:subscribe` 订阅云文档事件；`docs:permission.member:apply` 申请云文档权限；`docs:permission.member:auth` 判断当前用户是否有云文档权限；`docs:permission.member:create` 添加云文档协作者；`docs:permission.member:transfer` 转移云文档的所有权；`docs:permission.setting:read` 查询云文档权限设置；`docs:permission.setting:write_only` 修改云文档权限设置；`docs:secure_label:write_only` 修改文档密级；`docx:document:create` 创建新版文档；`docx:document:readonly` 查看新版文档；`docx:document:write_only` 编辑新版文档；`drive:drive.metadata:readonly` 查看云空间中文件元数据；`drive:file:download` 下载云空间下的文件；`drive:file:upload` 上传文件；`drive:file:view_record:readonly` 获取文档访问记录；`drive:quota_detail:read_one` 查看自身容量信息；`search:docs:read` 搜索云文档；`space:document:delete` 删除云空间文件夹和云文档；`space:document:move` 移动云空间文件夹和云文档；`space:document:shortcut` 创建云文档的快捷方式；`space:folder:create` 创建云空间文件夹
- **知识库**（13）：`wiki:member:create` 新增知识空间成员；`wiki:member:retrieve` 查看知识空间成员列表；`wiki:member:update` 更新知识空间成员；`wiki:node:copy` 创建知识空间节点副本；`wiki:node:create` 创建知识空间节点；`wiki:node:move` 移动知识空间节点；`wiki:node:read` 查看知识空间节点信息；`wiki:node:retrieve` 查看知识空间节点列表；`wiki:node:update` 更新知识空间节点信息；`wiki:space:read` 查看知识空间信息；`wiki:space:retrieve` 查看知识空间列表；`wiki:space:write_only` 创建、更新知识空间；`wiki:wiki:readonly` 查看知识库
- **电子表格**（5）：`sheets:spreadsheet.meta:read` 查询电子表格元信息；`sheets:spreadsheet.meta:write_only` 修改电子表格元信息；`sheets:spreadsheet:create` 创建电子表格；`sheets:spreadsheet:read` 查看电子表格；`sheets:spreadsheet:write_only` 编辑电子表格
- **多维表格**（36）：`base:app:copy` 复制多维表格；`base:app:create` 创建多维表格；`base:app:read` 获取多维表格信息；`base:app:update` 更新多维表格；`base:dashboard:create` 创建仪表盘；`base:dashboard:delete` 删除仪表盘；`base:dashboard:read` 获取仪表盘信息；`base:dashboard:update` 更新仪表盘；`base:field:create` 新增字段；`base:field:delete` 删除字段；`base:field:read` 获取字段信息；`base:field:update` 更新字段；`base:form:create` 创建表单问卷；`base:form:delete` 删除表单问卷；`base:form:read` 获取表单数据；`base:form:update` 更新表单数据；`base:history:read` 读取多维表格历史记录；`base:record:create` 新增记录；`base:record:delete` 删除记录；`base:record:read` 检索特定记录；`base:record:update` 更新记录；`base:role:create` 新增自定义角色；`base:role:delete` 删除自定义角色；`base:role:read` 查询自定义角色；`base:role:update` 更新自定义角色；`base:table:create` 新增数据表；`base:table:delete` 删除数据表；`base:table:read` 获取数据表信息；`base:table:update` 更新数据表；`base:view:read` 检索视图；`base:view:write_only` 新增、更新、删除视图；`base:workflow:create` 创建自动化流程/工作流；`base:workflow:delete` 删除自动化流程/工作流；`base:workflow:read` 查看自动化流程/工作流；`base:workflow:update` 更新自动化流程/工作流；`base:workspace:list` 列出多维表格空间
- **幻灯片**（4）：`slides:presentation:create` 创建幻灯片；`slides:presentation:read` 查看幻灯片；`slides:presentation:update` 编辑幻灯片；`slides:presentation:write_only` 创建及编辑幻灯片
- **画板**（3）：`board:whiteboard:node:create` 创建画板节点；`board:whiteboard:node:delete` 删除画板节点；`board:whiteboard:node:read` 查看画板节点
- **任务**（5）：`task:comment:write` 查看、创建、更新、删除任务评论；`task:task:read` 查看任务信息；`task:task:write` 查看、创建、更新、删除任务；`task:tasklist:read` 查看任务清单；`task:tasklist:write` 查看、创建、更新、删除任务清单
- **持续访问**（1）：`offline_access` 持续访问已授权的数据

</details>

<details>
<summary><b>机器人自己的 110 项</b></summary>

- **消息和群**（22）：`im:chat.members:bot_access` 订阅机器人进、出群事件；`im:chat.members:read` 查看群成员；`im:chat.members:write_only` 添加、移除群成员；`im:chat:create` 创建群；`im:chat:read` 查看群信息；`im:chat:update` 更新群信息；`im:message` 获取与发送单聊、群组消息；`im:message.group_at_msg.include_bot:readonly` 获取群组中其他机器人和用户@当前机器人的消息；`im:message.group_at_msg:readonly` 获取群组中用户@机器人消息；`im:message.group_msg` 获取群组中所有消息（敏感权限）；`im:message.group_msg.include_bot:read` 获取群组中用户和机器人发送的消息；`im:message.p2p_msg:readonly` 读取用户发给机器人的单聊消息；`im:message.pins:read` 查看 Pin 消息；`im:message.pins:write_only` 添加、取消 Pin 消息；`im:message.reactions:read` 查看消息表情回复；`im:message.reactions:write_only` 发送、删除消息表情回复；`im:message:readonly` 获取单聊、群组消息；`im:message:send_as_bot` 以应用的身份发消息；`im:message:send_multi_users` 给多个用户批量发消息；`im:message:send_sys_msg` 发送特定模板系统消息；`im:message:update` 更新消息；`im:resource` 获取与上传图片或文件资源
- **会议**（3）：`vc:meeting.bot.join:write` 加入、离开会议；`vc:meeting.meetingevent:read` 获取会议信息；`vc:meeting.message:write` 发送会中消息和表情
- **通讯录**（2）：`contact:contact.base:readonly` 获取通讯录基本信息；`contact:user.base:readonly` 获取用户基本信息
- **云文档和云空间**（20）：`docs:document.comment:create` 添加、回复云文档中的评论；`docs:document.comment:delete` 删除云文档中的评论；`docs:document.comment:read` 获取云文档中的评论；`docs:document.comment:update` 修改云文档中的评论；`docs:document.comment:write_only` 回复、修改、删除云文档中的评论；`docs:document.media:download` 下载云文档中的图片和附件；`docs:document.media:upload` 上传图片和附件到云文档中；`docs:document:copy` 复制云文档；`docs:document:export` 导出云文档；`docs:event:subscribe` 订阅云文档事件；`docs:permission.member:auth` 判断当前用户是否有云文档权限；`docs:permission.member:create` 添加云文档协作者；`docs:permission.member:transfer` 转移云文档的所有权；`docx:document.block:convert` 转换文本为云文档块；`docx:document:create` 创建新版文档；`docx:document:readonly` 查看新版文档；`docx:document:write_only` 编辑新版文档；`drive:drive.metadata:readonly` 查看云空间中文件元数据；`drive:file:download` 下载云空间下的文件；`drive:file:upload` 上传文件
- **知识库**（8）：`wiki:node:copy` 创建知识空间节点副本；`wiki:node:create` 创建知识空间节点；`wiki:node:read` 查看知识空间节点信息；`wiki:node:retrieve` 查看知识空间节点列表；`wiki:node:update` 更新知识空间节点信息；`wiki:space:read` 查看知识空间信息；`wiki:space:retrieve` 查看知识空间列表；`wiki:wiki:readonly` 查看知识库
- **电子表格**（5）：`sheets:spreadsheet.meta:read` 查询电子表格元信息；`sheets:spreadsheet.meta:write_only` 修改电子表格元信息；`sheets:spreadsheet:create` 创建电子表格；`sheets:spreadsheet:read` 查看电子表格；`sheets:spreadsheet:write_only` 编辑电子表格
- **多维表格**（35）：`base:app:copy` 复制多维表格；`base:app:create` 创建多维表格；`base:app:read` 获取多维表格信息；`base:app:update` 更新多维表格；`base:dashboard:create` 创建仪表盘；`base:dashboard:delete` 删除仪表盘；`base:dashboard:read` 获取仪表盘信息；`base:dashboard:update` 更新仪表盘；`base:field:create` 新增字段；`base:field:delete` 删除字段；`base:field:read` 获取字段信息；`base:field:update` 更新字段；`base:form:create` 创建表单问卷；`base:form:delete` 删除表单问卷；`base:form:read` 获取表单数据；`base:form:update` 更新表单数据；`base:record:create` 新增记录；`base:record:delete` 删除记录；`base:record:read` 检索特定记录；`base:record:update` 更新记录；`base:role:create` 新增自定义角色；`base:role:delete` 删除自定义角色；`base:role:read` 查询自定义角色；`base:role:update` 更新自定义角色；`base:table:create` 新增数据表；`base:table:delete` 删除数据表；`base:table:read` 获取数据表信息；`base:table:update` 更新数据表；`base:view:read` 检索视图；`base:view:write_only` 新增、更新、删除视图；`base:workflow:create` 创建自动化流程/工作流；`base:workflow:delete` 删除自动化流程/工作流；`base:workflow:read` 查看自动化流程/工作流；`base:workflow:update` 更新自动化流程/工作流；`base:workspace:list` 列出多维表格空间
- **画板**（3）：`board:whiteboard:node:create` 创建画板节点；`board:whiteboard:node:delete` 删除画板节点；`board:whiteboard:node:read` 查看画板节点
- **任务**（5）：`task:comment:write` 查看、创建、更新、删除任务评论；`task:task:read` 查看任务信息；`task:task:write` 查看、创建、更新、删除任务；`task:tasklist:read` 查看任务清单；`task:tasklist:write` 查看、创建、更新、删除任务清单
- **应用信息**（5）：`application:app_slash_command:read` 查看 Slash Command 列表；`application:app_slash_command:write` 管理 Slash Command；`application:application:self_manage` 管理应用自身资源；`application:bot.basic_info:read` 查看机器人基本信息；`application:bot.menu:write` 创建、更新、删除机器人菜单
- **卡片**（2）：`cardkit:card:read` 获取卡片信息；`cardkit:card:write` 创建与更新卡片

</details>
