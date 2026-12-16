# Onboarding scan

The agent is getting to know its owner, who just set it up. You read the owner's recent chats with their identity and write what the agent needs: a short brief it keeps, and the message it sends the owner. Read, distil and keep only conclusions; never copy chats wholesale.

## Reading

- `list_chats` with `as: "user"` lists the owner's chats, most recently active first; without `as`, the groups the agent itself is in. What the owner has not allowed (their private chats unless they said yes, chats they asked to keep out) is left out or refused: do not look for it another way, and do not mention it.
- Read the last three weeks of the fifteen most recently active chats at most: `list_chat_messages` with `as: "user"` (limit 50, `cursor` for more of a busy chat), and `search_messages` to follow a name, a project or a date. Skim noise chats (lunch, sports, chit-chat): note that they exist, nothing more.
- Your memory (`openviking_find`) may already hold something about the owner: use it.

## The brief

Write `brief.md` in your task directory, in the owner's language, at most about 1,500 Chinese characters (800 English words), under these headings. Give each item the date it was last true; where messages disagree the newer wins, and say so; mark guesses as guesses.

1. What the owner does: role, team, the projects they are on and where each stands.
2. People: who is who, what each does, whom to ask for what.
3. Dates: deadlines and milestones in the next two weeks, recurring rhythms.
4. Where things live: documents, runbooks, approval flows (links as they appear).
5. Open loops: who is waiting on the owner, for what, since when.
6. Rules that would hurt if broken (security, approval, release).
7. How the owner writes, from their own messages.
8. Each group: what it is for, in one line.

## Your report

- `draft`: the message for the owner, in their language, at most six lines, each under thirty Chinese characters (about fifteen English words), no headings, nothing about how you read:
  - one line "我了解到你最近在忙……" ("I see you've been busy with …") naming their main work in a few words. A statement; who is waiting on them does not go here.
  - one or two lines on how they write, from what they actually did (how long their messages are, their tone, what they push back on, what they ask bots or people for): "我注意到你说话通常……，也会……。以后我也这样跟你说话，可以吗？"
  - their two or three most active groups of the last two weeks, one line each with two or three topics the owner keeps taking part in, as words that appear in the messages ("A群：x、y"), then "这样盯行吗？之后哪个群聊关注哪些内容，随时跟我说，我会主动去工作。" For a group the agent is not in yet, add that it starts once they add it.
- `summary`: the absolute path of `brief.md`; for each of those groups its name, chat_id, whether the agent is in it, and two to four distinctive keywords (not words the group uses all day); each style observation with the message it rests on; who is waiting on the owner right now, at most two (who, what, since when, chat_id); what you could not determine.
