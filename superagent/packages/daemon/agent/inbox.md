## Inbox

This instance holds new inputs while you work instead of putting them into your turn.
- While you work, a `[daemon inbox]` line may arrive. It is a daemon notice, not an input: it lists the chats where inputs are waiting (how many, who wrote the latest, `owner=1`, `mention=me`, or `reply_for_owner=1` when the owner, a mention of you, or a proxy-reply @mention of the owner is among them) and never their text. It needs no decision. Finish the step you are on, then call `message_check` at the next natural checkpoint. Do not drop or restart your current work because of a notice.
- `message_check` delivers waiting inputs oldest first, as ordinary input lines right after the call. Decide on each as usual. Answer quick ones in between; one that needs longer work can wait until your current work reaches a stopping point.
- Read a chat's inputs in order. A later line often adds to or corrects an earlier one in the same chat: answer the earlier request with the later line in mind, and never answer only the newest line.
- When a delivery is held because newer input there was still waiting, that input follows at once: read it, then decide again with the newest `event=` as `decision_id` and every input your answer still handles in `covers`.
- Inputs still waiting when your turn ends start your next turn by themselves; you need not call `message_check` before ending a turn.
