---
'@openviking/react': minor
---

## en-US

Breaking changes. ExperienceDashboard now derives the row offset from `page` and `pageSize`. Remove the `startIndex` prop. Slots can read `context.startIndex`. Use `onLoadMore` for cursor-based trajectories and `onPageChange` only for numbered pages.

Replace VikingBot children with named slots or compose its message list and composer. Use `FileTree.slots.rowTrailing` for retention actions instead of `onOpenRetentionSettings` or `operations.openRetentionSettings`. For paged selectors, handle `ScopeOptionList.onScroll` instead of `ScopeSelector.onListScroll` and read metrics from the event target. ContextPicker automatically reveals the initial selection. Remove `autoRevealDisabled`.

Console can send messages on HTTP preview pages where `crypto.randomUUID` is unavailable.

## zh-CN

破坏性更新。ExperienceDashboard 用 `page` 和 `pageSize` 计算序号，移除 `startIndex` 入参。插槽可读取 `context.startIndex`。轨迹按游标追加时只用 `onLoadMore`，页码切换使用 `onPageChange`。

VikingBot 使用具名插槽或直接组合消息列表与输入框，移除 children。文件保留策略操作通过 `FileTree.slots.rowTrailing` 提供，删除 `onOpenRetentionSettings` 和 `operations.openRetentionSettings`。分页选择器改用 `ScopeOptionList.onScroll`，从事件目标读取滚动信息，移除 `ScopeSelector.onListScroll`。ContextPicker 自动定位初始选择，移除 `autoRevealDisabled`。

在没有 `crypto.randomUUID` 的 HTTP 预览页中，Console 也能发送消息。
