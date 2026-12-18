---
'@openviking/react': minor
---

## en-US

VikingBot can manage its own draft when given messages and onSend. ContextPicker can stage selections until confirmation. A custom Console service needs only createSession and stream for a conversation without history. List, read and delete methods are optional. Check capabilities before calling these optional methods directly.

CommandConsole and VikingBotComposer support local drafts. Convert static trees with toFileTreeRows. Pass onSelectionChange for selectable scopes. Omit onActiveChange only when sessions have no items. Use FileBrowser for ACL and ConsoleActivationPanel for activation. FileTreeSpinner, AclModal, ConsoleActivationCard and ConsoleActivationStatus are no longer exported. FileBrowser reads its initial directory once. Keep chatOptions.service separate from controlled messages and onSend. Both notification styles display extra notices.

## zh-CN

VikingBot 传入 messages 和 onSend 即可在本地管理草稿。ContextPicker 可暂存未确认的选择。无历史记录的 Console 自定义服务只需提供 createSession 和 stream。列表、读取和删除方法改为可选，直接调用前需确认能力。

命令面板与独立输入框可托管草稿。静态树可用 toFileTreeRows 转换。可切换作用域需传 onSelectionChange，无历史列表时可省略 onActiveChange。权限管理通过 FileBrowser 接入，激活使用 ConsoleActivationPanel。移除 FileTreeSpinner、AclModal、ConsoleActivationCard 和 ConsoleActivationStatus 的独立导出。初始展开路径仅在挂载时读取。自定义服务与受控消息或发送互斥。两种通知样式均展示额外通知。
