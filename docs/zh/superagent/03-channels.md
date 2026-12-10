---
description: OpenViking SuperAgent 支持的聊天渠道：飞书、Slack、微信、QQ、Telegram、钉钉群和邮件，各自能做什么、怎么接入。
---

# 聊天渠道

一个实例可以同时接多个渠道。它们共用同一个会话和同一份 OpenViking 记忆：在飞书群里交代的事，转到微信私聊问进度，它也知道是哪件事。

## 各渠道能做什么 {#channel-matrix}

| 渠道 | 私聊 | 群聊 | 怎么绑定主人 | 说明 |
| --- | --- | --- | --- | --- |
| 飞书 / Lark | 支持 | 支持 | 扫码授权的飞书账号 | 功能最全：文档评论、卡片、按钮选择、会议纪要、以你的身份搜索消息 |
| Slack | 支持 | 支持（频道） | 私聊发一次性口令 | Socket Mode，不需要公网回调；Slack Connect 的外部频道按外部群处理 |
| 微信 | 支持 | 不支持 | 扫码的微信号 | 只有扫码的人能和它聊；每次扫码后要先给它发一条消息，它才能主动发消息给你 |
| QQ（官方机器人） | 支持 | 不支持 | 私聊发绑定码 | 用 QQ 开放平台的机器人，不是个人号 |
| QQ（OneBot） | 支持 | 支持 | 私聊发一次性口令 | 通过 NapCat 等 OneBot v11 实现驱动一个普通 QQ 号，能进群、能读历史；QQ 可能限制第三方客户端，用一个丢了也不心疼的号 |
| Telegram | 支持 | 不支持 | 在机器人私聊里点 Start | Bot API 长轮询，需要能访问 `api.telegram.org` |
| 钉钉 | 不支持 | 支持（企业内部群） | 不单独绑定 | 只能作为副渠道，搭配一个能私聊主人的渠道；处理群里 @ 它的消息，能在群里发定时提醒 |
| 邮件 | — | — | — | IMAP 只读收信，SMTP 回信；必须搭配一个聊天渠道，所有外发邮件都要主人批准，见[邮件](./06-timers-meetings-email.md#email) |

**主人（owner）**是这个实例为之工作的人，由渠道在绑定时认定，不看名字。只有主人能改它的配置、角色、runtime 和定时器，详见[群聊行为与边界](./04-groups-and-boundaries.md#who-can-change-what)。

## 接入和重新授权 {#connect}

新实例在 `ovsa setup` 里选渠道；已有的实例再跑一次 `ovsa setup`，选“编辑”，在渠道里增减。凭证过期或改了密码，用：

```bash
ovsa login <渠道> [实例]   # 例如 ovsa login lark、ovsa login weixin primary
```

各渠道的绑定方式：

- **飞书**：两次扫码，一次创建或选择应用，一次你本人授权。已有应用必须用长连接，不能同时被别的机器人服务监听。
- **微信**：扫终端里的二维码，在手机上确认。一个微信号只能连一个机器人，用另一个实例扫码会断开前一个。
- **QQ 官方机器人**：在 [QQ 开放平台](https://q.qq.com/#/)创建机器人，拿到 AppID 和 AppSecret 填进 setup，三分钟内把终端显示的 `superagent-bind …` 绑定码私聊发给机器人。
- **QQ（OneBot）**：在 OneBot 实现里开一个带 token 的 WebSocket 服务，只让本机或内网访问；setup 里填地址和 token，五分钟内用你自己的 QQ（要是这个号的好友）私聊发一次性口令。
- **Telegram**：找 [@BotFather](https://t.me/BotFather) 用 `/newbot` 建一个机器人，把 token 填进 setup，三分钟内打开生成的链接点 **Start**。
- **Slack**：按终端里的链接用预填的配置创建应用，装到工作区，把 `xoxb-` 和 `xapp-` 两个 token 填进 setup，五分钟内私聊机器人发一次性口令。每个实例用一个单独的应用。
- **钉钉**：在企业内部应用上开一个 Stream 模式的机器人，授予群发消息权限并发布，拉进一个可信的内部群；setup 里填 AppKey、AppSecret。

## 主渠道 {#primary-channel}

接了多个聊天渠道时，有一个是主渠道：没有明确来源的主动通知（例如重要邮件提醒）、邮件审批和运维通知都发到主人在这个渠道的私聊。别人在哪个渠道问，回复就回到哪个渠道，和主渠道无关。

在某个渠道和它的私聊里发 `/primary`，就把这个渠道设为主渠道，立即生效；`/primary status` 查看当前设置。

## 群聊 {#groups}

能进群的渠道（飞书、Slack、OneBot、钉钉）都用同一套规则决定一条群消息要不要叫醒它，以及醒来以后回不回。每个群可以单独设置，见[群聊行为与边界](./04-groups-and-boundaries.md)。

OneBot 接入的号默认连上它所在的所有群，群里任何人都能找它干活。不想让它进的群，在 `<dataDir>/onebot/config.json` 的 `groups` 里设成 `"off"`；更稳妥的做法是 `{"groups": {"*": "off"}}`，再把要接的群单独设成 `"on"`。

## 附件、卡片和格式 {#attachments-and-cards}

- 图片、文件、语音和视频进来时是资源引用，它需要时再下载查看，不会默认塞进上下文。
- 它发出的文件放在工作区里，单个不超过 20 MiB，图片按图片发送。
- 飞书上普通回复用文本，有 Markdown 格式时用富文本；也能发卡片和单选按钮。在飞书上，音频文件会作为语音消息发出，`.mp4`/`.mov` 作为视频。
- 微信、Telegram、Slack、QQ 和 OneBot 只支持文本和文件，钉钉群只支持 Markdown 文本。
- 飞书文档评论：在文档评论里 @ 它，或回复它参与的评论，都会叫醒它，它在评论里用纯文本回复。文档需要分享给机器人。

## 接入其他聊天工具 {#external-connector}

内置渠道之外的聊天工具，可以写一个自己的 Connector 程序：在实例配置的 `externalConnectors` 里给出它的绝对路径，SuperAgent 会把它当作一个渠道启动，凭证由这个程序自己保管。协议和字段见源码仓库 `superagent/docs/external-connector.md`。
