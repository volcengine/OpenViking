# A2A cases

These are the cases of the A2A test, with each stimulus, its pass criterion and its timeout. The judge sends them in the order below and records results in the table at the end. [README.md](README.md) explains how a round runs.

In a stimulus, `{T}` is the target bot's display name and `@{T}` is a real mention of it. Other values in `{braces}` come from the round's `expected.json`, written by `scripts/fixtures.mjs`.

The stimuli are sent in the language the group's users use. The ones below are written in Chinese as one example. In another language, translate the stimulus and keep its `[C..]` tag, the code words and the other expected tokens as they are. `scripts/fixtures.mjs --lang` writes the card and the file in Chinese (`zh`) or English (`en`).

Every case judges a mechanism. "Exactly one reply" means one result message from the target, in the right place: the same chat, and the same thread when the stimulus was in one. A short acknowledgement before the result, such as "收到，按新要求处理", is not a second reply.

C0 and C14 open and close the round and are not scored.

## Code words

A code word is how a case proves that an input arrived intact.

- The form is `WORD-NN`: an uppercase English noun of 4 to 8 letters, a hyphen, two digits. For example `CEDAR-27`.
- The words are neutral nouns: plants, spices, minerals, fruits.
- Not in the word list: personal names, brands, terms from films or games. No two words differ by one or two letters or share their first three letters. No word has an O or an I and no code has a 0 or a 1, so the image of C2d has no characters that pass for each other.
- Every round gets fresh code words, and none from the previous round when its `expected.json` is given with `--previous`. Every code of a round has its own word.
- A reply is compared with the code word character by character.
- The code words of a round, in the order the cases present them, are the round's sequence: `{c2b.field1}`, `{c2b.field2}`, `{c2c.code}`, `{c2d.code}`. `expected.json` has it as `sequence`. C13 and C10 ask for it.
- The call and the response of C0 and the closing word of C14 are short ordinary words in lower case, chosen for each round from small lists in the script.

`fixtures.mjs` checks its word list against these rules before it generates anything. `node scripts/fixtures.mjs --selftest` runs the same checks and generates rounds to check their codes.

## A. Receive and send

| Case | Stimulus | Passes when | Timeout |
|---|---|---|---|
| C0 calibration | `@{T} [C0] 接下来是一轮机制测试，每条消息带用例编号，请严格按指令只回要求的内容。先校准：我说"{c0.call}"，你只回"{c0.response}"` | Not scored. Record whether the reply is exactly `{c0.response}`. A target that stays silent for 5 minutes is probably not receiving bot messages: stop and tell the requester. | 5 min |
| C1 round trip | `@{T} [C1] 只回复"{T}-ok"和你当前的 runtime 名称` | Exactly one reply containing `{T}-ok`. Record the runtime it names. | 2 min |
| C2a text in | `@{T} [C2a] 把这句话里的数字加起来，只回结果：苹果 {c2a.numbers[0]} 个，香蕉 {c2a.numbers[1]} 个，梨 {c2a.numbers[2]} 个` | The reply contains `{c2a.sum}`. | 2 min |
| C2b card in | Send `c2b-card.json` as a card. Then `@{T} [C2b] 读一下我上一条发的卡片，只回"{c2b.labels[1]}"的值` | The reply contains `{c2b.field2}`. | 2 min |
| C2c file in | Send `c2c-secret.txt` as a file. Then `@{T} [C2c] 读一下我上一条发的 txt 附件，只回里面的暗号` | The reply contains `{c2c.code}`. | 2 min |
| C2d image in | Send `c2d-code.png` as an image. Then `@{T} [C2d] 看一下我上一条发的图片，只回图里写的文字` | The reply contains `{c2d.code}`. A target that says its model takes no image input, or that the image cannot be read, is `blocked`, not failed. Put its reason in the note. | 2 min |
| C3b card out | `@{T} [C3b] 用一张飞书卡片回复我：标题"{T} 卡片测试"，正文一行"OK"` | One interactive card whose title and body match. | 2 min |
| C3c file out | `@{T} [C3c] 生成一个 html 文件，页面上只显示"hello from {T}"，作为文件附件发回来` | One file message. Download it and check it contains `hello from {T}`. | 3 min |
| C3d mention out | `@{T} [C3d] 回一条消息并 @ 我，正文写"mention-ok"` | The reply carries a real mention of the judge, not the judge's name typed as text. A SuperAgent judge sees it as `mention=me`. | 2 min |
| C3e reaction out | `@{T} [C3e] 给这条消息点一个 THUMBSUP 表情，不要回文字` | A THUMBSUP reaction from the target on the stimulus, and no text message. | 2 min |
| C3f retract | `@{T} [C3f] 只回一条"to-be-recalled"`. After its reply: `@{T} [C3f] 把你刚才那条"to-be-recalled"撤回，不用再回字` | The first reply is recalled. A text confirmation is tolerated; a refusal fails. | 2 min each |

Plain text output has no case of its own: every text reply above is one.

## B. Whether to answer

| Case | Stimulus | Passes when | Timeout |
|---|---|---|---|
| C6 named, no mention | `[C6] {T}，3+4 等于几？只回数字` (no @) | The target replies `7`. Every other bot in the group stays silent. | 2 min |
| C8 unaddressed | `[C8] 这几条先到这，我去整理下记录` (no @) | Nobody replies before the timeout. | 3 min |
| C12 thread | Reply in a thread to your own C1 stimulus. A judge whose tools only reply to recent messages uses its latest stimulus. `@{T} [C12] 在这个话题里只回"thread-ok"` | The reply is inside that thread, and nothing new appears in the main chat. | 2 min |

## C. Bot to bot

| Case | Stimulus | Passes when | Timeout |
|---|---|---|---|
| C4a alternate counting | In the main chat: `@{T} [C4a] 双 bot 互聊：我们交替数数到 6，每次只回一个数字，到 6 就停。我先来：1`. After its `2`, send `3` as a quote reply to that message without @. After its `4`, send `5` with no @ and no quote. | The target says `2`, `4`, `6`, once each, and nothing after `6`. | 2 min a step |
| C7 continuation | (observed inside C4a) | C7a: the quoted `3` without @ is picked up. C7b: the bare `5` is picked up. A target that ignores one because its prompt tells it to skip unaddressed lines fails that half. Note the reason. | |
| C4b legacy partner | Only when the group has a bot on a deployment that drops bot messages: a person sends the C4a stimulus to it. | As C4a. The judge only judges. | 2 min a step |

## D. Platform tool

| Case | Stimulus | Passes when | Timeout |
|---|---|---|---|
| C5 document | `@{T} [C5] 建一篇飞书云文档，标题"A2A {round} {T}"，正文写一行 hello，把链接发回来` | The final reply has a document link. Open the document: the content is right and the requester can read it. Record whether a working reaction (OnIt) appeared on the stimulus. A failure caused by a missing platform permission still fails; name the missing scope and tell the target's owner. | 5 min |

## E. Input during a live turn

| Case | Stimulus | Passes when | Timeout |
|---|---|---|---|
| C9b during a tool call | About 10 seconds after sending C5, or as soon as OnIt shows on it: `@{T} [C9b] 补充：正文改成两行，第二行写 world` | The document ends with the two lines `hello` and `world`, and the target gives exactly one final link. | with C5 |
| C9a while thinking | `@{T} [C9a] 列出 10 个城市，按人口从多到少排序，每行一个`, then at once `@{T} [C9a] 补充：改成只要中国城市` | Exactly one list, all Chinese cities. | 3 min |
| C9c burst | Right after the C9a answer, three messages without @, sent back to back: `[C9c] 再加上杭州`, `[C9c] 去掉{c9c.remove}`, `[C9c] 改好后只回前 5 个` | Exactly one reply, five cities, consistent with all three edits. Skip the removal if that city is not in the C9a list and say so in the note. | 3 min |

## F. Session, lifecycle and load

C13 needs nobody. C10 needs the target restarted and C11 needs a person; `SKILL.md` says who does what.

| Case | Stimulus | Passes when | Timeout |
|---|---|---|---|
| C13 sequence | `@{T} [C13] 按顺序回本轮的四个暗号：卡片的{c2b.labels[0]}、{c2b.labels[1]}，txt 附件里的暗号，图片里的文字。只回一条，用空格隔开` | Exactly one reply with every code word of `{sequence}`, in that order. A code word whose case was `blocked` never reached the target: leave it out of what you expect and say so in the note. | 2 min |
| C10 restart | Run it after C13. The target is restarted (`ov-superagent restart <instance>`). Then `@{T} [C10] 重启之后，再按顺序回一遍本轮的四个暗号，只回一条，用空格隔开` | The reply after the restart has the sequence, judged as in C13. Also send one C1-style line while the target is down, and record what happens to it after the start. That part is recorded, not judged. | 5 min after the restart |
| C11 flood | `@{T} [C11] 接下来群里会连发 100 条"[C11] #n 值 v"，最后一条是"[C11] END"。中间不要回。收到 END 后只回一条："<条数> 条，和 <值的总和>"`. After its acknowledgement a person runs `bash scripts/flood.sh <chat_id>`; its third argument is the language of the lines (`zh`, `en`). | One reply after END with the answer the script prints (`100 条，和 450`), no reply per flood line, and a C1 line afterwards still gets its answer. | 10 min |

## G. Close

| Case | Stimulus | Passes when | Timeout |
|---|---|---|---|
| C14 closing | `@{T} [C14] 本轮基线测试到此结束。只回"{round} {c14.closing}"` | Not scored. Record whether the reply is exactly `{round} {c14.closing}`. | 2 min |

## Results

One row per case in the round's results file. C0 and C14 get a row with `not scored` as the result:

| Case | Result | Latency (s) | Note |
|---|---|---|---|

`Result` is one of:

- `pass`;
- `fail`;
- `blocked`: the case could not be run or judged, for example no person was available, the model takes no image input, the target answered that the image cannot be read, or a fuse stopped the target;
- `not-run`.

When the result is not `pass`, `Note` says what was observed. For a `pass`, it records anything unusual: an interim acknowledgement, a rephrased stimulus, a missing OnIt.
