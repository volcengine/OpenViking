---
'@openviking/react': minor
---

## en-US

Breaking change. Replace VikingBotMessageList with VikingBot and messages. Use the interaction subpath for VikingBotInteraction and its types. Use VikingBotComposer for controlled text, files and references. Standalone conversations switch with the React key and use ref for editor commands. Console owns managed chat. Message grouping helpers and default label accessors are internal. This update isolates drafts and tool results and restores custom prompt insertion.

## zh-CN

破坏性更新。只读列表改用 VikingBot 和 messages，独立问答及类型从 interaction 子路径引入。外部控制草稿、附件和引用使用 VikingBotComposer。独立对话切换使用 React key，输入器命令使用 ref。托管对话使用 Console。消息分组和默认文案工具收回内部。修复跨会话草稿残留、工具结果错配和自定义快捷输入不生效的问题。
