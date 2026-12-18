---
'@openviking/react': minor
---

## en-US

Component hovers now include TSX examples. Each public stylesheet resolves with strict side-effect import checks. For managed Console chat, keep ConsoleChatService stable and leave message, request state and cancellation to the service. For host-owned chat, pass conversation.messages or conversation.onSend and omit the service. Root DOM props are limited to layout, identity, accessibility, focus and keyboard attributes. Move other native listeners to a wrapper. Use onDraftChange for VikingBot text and CommandConsole.onSubmit for commands.

## zh-CN

组件悬浮提示包含 TSX 示例，公开样式路径可通过严格副作用导入检查。Console 托管对话时保持 ConsoleChatService 引用稳定，由服务管理消息、请求状态和取消。宿主自行收发时传 conversation.messages 或 conversation.onSend 并省略服务。根元素属性收窄至布局、标识、无障碍、焦点和键盘相关字段。其他原生监听放在外层容器。VikingBot 草稿变化使用 onDraftChange，提交命令使用 CommandConsole.onSubmit。
