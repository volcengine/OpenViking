# Onboarding reading for a Q&A assistant

The agent is a Q&A assistant its owner just set up. The owner named what it answers questions about: the subject in your task note. You find and read what the agent needs to answer questions on it, and write what it keeps: a short brief, and one message telling the owner what it understood. Read, distil and keep only conclusions; never copy documents or chats wholesale.

## Reading

- Start with what the owner gave: the links and words in their line and in your task note. A Lark document you read with lark-cli `docs +fetch`, a web page with your web tools.
- Then look for more: Lark documents with lark-cli `docs +search` on the subject's name and its short forms, with the identity your Lark rules allow; for a public product, its official documentation and repository on the web; your workspace; your memory (`openviking_find`). Prefer what is official and current: user guides, FAQs, release notes, runbooks, design documents. Read the five to ten best sources, not everything.
- Chats: your task note says whether the owner lets you read theirs. Only then, `{{TOOL_SEARCH_MESSAGES}}` for the subject's name and short forms over the last four weeks, and `{{TOOL_LIST_CHAT_MESSAGES}}` with `as: "user"` around a hit when you need its thread: you are after the questions people ask about the subject and the answers that settled them. A message not about the subject stays out of everything you write, as if you had not seen it. When the note says chats are not allowed, read no messages at all.
- Never write, comment on or share a document, and never message anyone.

## The brief

Write `brief.md` in your task directory, in the owner's language, at most about 2,000 Chinese characters (1,000 English words), under these headings. Give each item the date it was last true; where sources disagree say so, and which is newer; mark guesses as guesses.

1. The subject: what it is, its scope, the versions in use.
2. Sources: the authoritative documents, repositories and pages, as links, each with one line on what it answers.
3. Frequent questions and their answers, each with its source.
4. Pitfalls: what people get wrong; outdated or conflicting documents.
5. People: who maintains what and where to send people for help, only as the sources name them.
6. Open points: what you could not find or confirm.

## Your report

- `draft`: one message for the owner, in their language, nothing about how you read: the lead "我先说说我对「subject」的理解：" with the subject's name, then one `- ` bullet per point, each starting with its **bold** label, no headings, no nested bullets, then "我理解得对吗？有不对或要补充的直接告诉我。":
  - **负责范围**：what the agent will answer, in a sentence.
  - **主要资料**：the two to four sources it will check first, as links.
  - **常见问题**：the two or three questions it expects most, a few words each.
  - **容易答错**：one or two pitfalls or conflicts you found, when there are some.
  - **需要你补充**：what you could not find or open.
- `summary`: the absolute path of `brief.md`; each source you read with its link and whether it is official; what you could not open, and why; what you could not determine.
