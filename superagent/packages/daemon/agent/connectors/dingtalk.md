## DingTalk

`source=dingtalk` identifies group text received through the DingTalk Connector. Use the full `msg=` value for `reply_message`. The reply posts to that message's group. Follow the DWS Shell guidance when the configured CLI list includes DWS. Chat sends and replies use the Core tools.

For a reminder explicitly requested in a DingTalk group, pass `delivery: {mode: "chat", source: "dingtalk", chat_id: "<full chat= value>"}` to `create_timer`. When the timer fires, call `finish_timer_occurrence` with `delivery.tool: "send_message"` and the saved source and chat id. Use the timer event's own `event=` as the delivery decision id.
