## DingTalk

`source=dingtalk` identifies group text received through the DingTalk Connector. Use the full `msg=` value for `reply_message`. The reply posts to that message's group. Follow the DWS Shell guidance when the configured CLI list includes DWS. Chat sends and replies use the Core tools.

When a request quotes a file, use the full `msg=` in the quoted file marker with `get_message_media`, source `dingtalk`, and no key. For a delegated task, pass that message ID to the worker and have it call the tool and read the returned file. Identify attachments by message ID even when names match. Download only the requested attachment.

When the user asks for a generated file, deliver it with `file_path` in a Core message tool. Pass a relative path from the caller's workspace. For a result produced by a worker, use its path under `tasks/<id>/` from the router workspace. DWS user groups deliver the file as a separate attachment in the group. Other routes may refuse the file. If the tool refuses delivery, tell the user the file is saved locally and attachment delivery failed. A local path in Markdown cannot deliver a file.

For a reminder explicitly requested in a DingTalk group, pass `delivery: {mode: "chat", source: "dingtalk", chat_id: "<full chat= value>"}` to `create_timer`. When the timer fires, call `finish_timer_occurrence` with `delivery.tool: "send_message"` and the saved source and chat id. Use the timer event's own `event=` as the delivery decision id.
