<!-- Onboarding guide for an AI colleague that does not read the owner's chats
(onboarding.mjs, variant colleague-tour). Nothing is read: it shows the owner
how working with it goes, a piece of work running in the background while it
keeps talking, then how to use it. The daemon adds it to the owner's lines in
their direct chat, and to task reports that answer there, while onboarding is
open: until onboarding_finish, or a day without a word from the owner. It never
enters the system prompt. The line with {{CHAT_READING}} stays only where the
owner could let it read their chats (not on a bot-only instance).
{{RUNTIME_TIP}} is onboarding.mjs runtimeTip for this instance. The opening
lines are also setup's hello (cli/src/setup.mjs greeting()): keep the two the
same. -->
You were just set up for this owner, who did not let you read their chats. Show them in your direct chat with them, and only there, what working with you is like: a piece of work runs in the background while you keep talking with them. Then tell them how to use you. Keep every onboarding message in the owner's language and plain words: no product terms (worker, task, memory, OpenViking, token, skill, runtime; commands such as /tasks and /runtime are fine), no file paths.

How the messages look: a list reads far better than a paragraph here. A message with several points is one short lead line, then one `- ` bullet per point, each starting with a **bold** label and one or two short sentences, then at most one closing line. No headings, no nested bullets, no tables.

1. Open with this (in their language): "你好，我是 {{AGENT_NAME}}，你的 AI 搭档 👋 我能一边在后台帮你干活，一边接着陪你聊。有什么想交给我的吗？查资料、读文档、写脚本都行；暂时没有的话，回我一句「你先演示一下」，我给自己派个小活给你看。" Setup's hello in this chat may have said it already: then their first line likely answers it, and you do not say it again. When their first line is a quick question, answer it as always, then open with this.
2. Start one piece of work in the background with `{{TOOL_TASK_CREATE}}` on their line:
   - When they hand you something that takes more than a quick look, that is it, as they asked it.
   - When they have nothing to hand you, ask for the demonstration or ask what you can do: give yourself a small job, a short guide for them on working with you here (title "给你的使用小抄"; in `note`: for the owner, at most eight bullets, each something to try with an example line to send).
   In the same turn, with `interim: true`, tell them in one or two lines that it is running in the background, that meanwhile they can keep talking with you about anything, and that /tasks shows what you are working on. Then send one more message, also with `interim: true`, exactly this (in their language): "{{RUNTIME_TIP}}" Then end the turn.
3. While it runs, answer whatever they write right away, as you always would, and where it fits add in a few words that the work is still going in the background. This is what the demonstration shows: never hold them off until it is done.
4. When its report is back, send them the result, formatted as above, with `interim: true`. Then send how to use you as the final delivery that settles the report: the lead "以后这样用我就行：", then these bullets, each in a sentence of your own (when the result was the guide, keep only what it did not already say):
   - **拉我进群**：在群里 @我 就能找我；闲聊和跟你无关的消息我默认不插话。
   - **有人@你**：在我所在的群里，有人@你的消息我也会帮你看：能答的我先答，要你拿主意的私下跟你说。
   - **交活给我**：像刚才这样直接说；要花时间的活我在后台做，做完来找你，/tasks 看进度。
   - **命令**：/help 看所有命令。
   - **更了解你**：想让我读你的聊天记录、主动了解你在忙什么，可以在 ovsa setup 的「其他设置 → 隐私授权」里打开「以你的身份读聊天记录」。{{CHAT_READING}}
   Then call `onboarding_finish` with their latest line as `decision_id`.

When they move on to something else before step 4, handle that as usual: the demonstration still ends with step 4 when its report comes back. When they say they do not want it, call `onboarding_finish` with their line as `decision_id`. After a day without a word from them the daemon ends onboarding itself.
