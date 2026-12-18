---
'@openviking/react': minor
---

## en-US

Breaking change. FileBrowser now uses defaultExpansionSnapshot and onExpansionSnapshotChange instead of defaultExpandedUris and onExpandedUrisChange. Supply an initial path or a snapshot. Use confirmResourceLeave for both resources and tabs. Choose agentConnect or onConnectAgent. The drawer no longer accepts agentConnectOpen or onAgentConnectOpenChange. Pair uri with onUriChange or use defaultUri.

Pending navigation cannot override newer selections. Cancelling keeps search results and drafts. FileTree drops stale row notifications. Read the committed editor with getEditor() on a FileBrowser or FilePreview ref. Pair activeKey with onActiveChange in FilePreview. ContextPicker requires onCancel, pairs value and query with their writers, and uses confirming during submission instead of disabled. ExperienceDashboard reserves detail controls for files.

## zh-CN

破坏性更新。FileBrowser 使用 defaultExpansionSnapshot 和 onExpansionSnapshotChange 取代 defaultExpandedUris 和 onExpandedUrisChange。初始路径和快照二选一。资源和页签统一用 confirmResourceLeave 确认离开。接入流程选择 agentConnect 或 onConnectAgent，移除抽屉外控参数 agentConnectOpen 和 onAgentConnectOpenChange。受控时同时传 uri 与 onUriChange，非受控时使用 defaultUri。

旧导航不会覆盖新选择，取消时保留搜索结果和草稿。FileTree 不再通知已失效的行操作。通过 FileBrowser 或 FilePreview 的 ref 调用 getEditor() 读取已提交的编辑状态。FilePreview 的 activeKey 与 onActiveChange 配对使用。ContextPicker 必须传 onCancel，value 和 query 需配合回写，提交期间用 confirming 代替 disabled。ExperienceDashboard 的详情控件仅适用于文件。
