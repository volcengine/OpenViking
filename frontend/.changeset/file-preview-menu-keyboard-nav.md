---
'@openviking/react': patch
---

## en-US

Fix keyboard navigation in `FilePreviewMenu` so pressing `ArrowDown` or `ArrowUp` when the menu is already open focuses the first or last enabled menu item directly, and clear stale focus intent on close or when all items are disabled.

## zh-CN

修复 `FilePreviewMenu` 键盘导航行为：菜单已展开时按 `ArrowDown` 或 `ArrowUp` 可直接聚焦首个或最后一个可用菜单项，并在关闭或所有项均禁用时清理残留的聚焦意图。
