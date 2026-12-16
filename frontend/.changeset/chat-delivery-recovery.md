---
'@openviking/react': patch
---

## en-US

Prevent Console from automatically resending earlier messages, attachments and references when delivery of a combined message is uncertain. Inputs that never reached the stream remain available for recovery. Keep the conversation mounted when the session link receives keyboard focus.

## zh-CN

修复 Console 合并发送后送达状态未知时，后续消息会重复携带历史输入、附件和引用的问题。尚未提交的输入仍可在下一次发送时恢复。修复键盘聚焦会话链接时提示框定位失败导致对话区不可用的问题。
