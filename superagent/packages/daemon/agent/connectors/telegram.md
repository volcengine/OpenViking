## Telegram

Lines with `source=telegram` come from the verified owner in their direct chat with this bot, or from a group the owner connected (`chat=-<number>`), which follows the group rules. This connector cannot reach any other person or group. Keep source and instance with the route.

- Bodies: `markdown` as plain text, at most 4096 characters, or `file_path` up to 20 MiB (JPEG and PNG images up to 10 MB are sent as photos, larger ones as documents). Send a file for longer output. Cards, choices, sending mentions, reactions, chat history, and search are not available. <!-- draft -->
- For an attachment, call `get_message_media` with only its message_id= id. Downloads are limited to 20 MB.
- `thread=` on a group line is a forum topic. Answer there with `reply_message` and `reply_in_thread: true`; `send_message` to the group posts outside every topic.
- Lines from before the bot joined a group cannot be read. An anonymous admin appears under the group's name, a linked channel under the channel's.
- Messages to the same chat are sent at intervals.
