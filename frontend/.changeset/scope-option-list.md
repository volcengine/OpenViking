---
'@openviking/react': minor
---

## en-US

Use `ScopeOptionList` from the scope-switcher entry to embed a controlled list in an existing panel. Arrow keys in the scope search field now move focus to enabled options.

Pass the final `baseUrl` to AgentConnect. Use `slots.treeFooter`, `searchModeHints` and `labels.commandConsole` for the tree footer, search help and terminal text. Supply your own loading state and guide media. Read directory help and steps at render time. Omit the selector identity key and set the locale on ScopeSwitcher.

## zh-CN

可从 scope-switcher 子路径引入 `ScopeOptionList`，在已有面板中嵌入受控选项列表。作用域搜索框支持通过方向键聚焦可选项。

AgentConnect 直接接收最终的 `baseUrl`。目录底栏、搜索提示和终端文案分别使用 `slots.treeFooter`、`searchModeHints` 和 `labels.commandConsole`。宿主提供加载态及引导媒体，渲染时读取目录文案和步骤。省去选择器的身份键，语言由 ScopeSwitcher 设置。
