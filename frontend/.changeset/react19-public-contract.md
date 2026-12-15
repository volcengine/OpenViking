---
'@openviking/react': minor
---

## en-US

Use React and React DOM 19. Pass `ref` directly. Keep the same FileTree, FilePreview, FileBrowser and composer handles. Standalone interaction forms now include their control styles. Import `@openviking/react/modules/console/activation-card/style.css` for the activation panel alone.

Use `getDefaultLabels()` for current chat text and `VikingBotInteractionLabels` for overrides. Removed `DEFAULT_LABELS`, `DEFAULT_INTERACTION_LABELS` and `InteractionLabels`. The tree owns `splitVikingUri`, `resolveFileTreeInfoKey`, `showsInlineDescription` and `resolveInfoCopy`. The selector owns `SCOPE_SWITCHER_SEARCH_THRESHOLD`. For Wiki content use `joinWikiBodyAndFooter` instead of `markWikiBodyEnd`. Read `readVikingBotMemoryWriteResult(input).written` instead of `isVikingBotMemoryWriteResult`.

The message log and editor now have accessible names. The log exposes streaming as busy. Standalone styles share dependencies within each entry and optional viewer engines stay outside the default preview.

## zh-CN

使用 React 和 React DOM 19，直接传入 `ref`。文件树、预览、文件浏览和输入框的句柄用法保持一致。独立交互表单已包含所需控件样式。单独使用激活面板时引入 `@openviking/react/modules/console/activation-card/style.css`。

对话默认文案改用 `getDefaultLabels()`，交互文案覆盖使用 `VikingBotInteractionLabels`。移除 `DEFAULT_LABELS`、`DEFAULT_INTERACTION_LABELS` 与 `InteractionLabels`。文件树内部管理 `splitVikingUri`、`resolveFileTreeInfoKey`、`showsInlineDescription` 和 `resolveInfoCopy`，选择器自行判断搜索阈值，不再导出 `SCOPE_SWITCHER_SEARCH_THRESHOLD`。Wiki 正文拼接改用 `joinWikiBodyAndFooter`，不再导出 `markWikiBodyEnd`。写入结果改读 `readVikingBotMemoryWriteResult(input).written`，移除 `isVikingBotMemoryWriteResult`。

消息日志与输入框提供可访问名称，消息流式更新时标记忙碌。独立样式按入口合并依赖，默认预览不再携带可选格式的引擎样式。
