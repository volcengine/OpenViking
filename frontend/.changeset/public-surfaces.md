---
'@openviking/react': minor
---

## en-US

Breaking changes. Use the Wiki view inside `FileBrowser` instead of importing `WikiDashboard` or its stylesheet. Import standalone `ExperienceDashboard` and its styles from `@openviking/react/modules/experience-dashboard` and `@openviking/react/modules/experience-dashboard/style.css`. Use `VikingBot.sessions` and `slots.headerActions` instead of `VikingBotSessionActions`.

Configure the UI language once with `initI18n` or `getI18n().changeLanguage`. Remove component, Provider and nested chat `locale` options. Use only `@openviking/react/modules/scope-cascade` and its stylesheet. Replace standalone scope selectors and lists with `ScopeCascade` using `levels`. Set `inline: true` for an existing panel. Use your design system's avatar, the confirmation flow in Console and the file-type helpers under `icons`. Remove the locale argument from `getVikingBotMemoryCommitLabel`.

## zh-CN

破坏性更新。Wiki 看板内置于 `FileBrowser`，移除 `WikiDashboard` 及独立样式入口。独立经验看板改从 `@openviking/react/modules/experience-dashboard` 和 `@openviking/react/modules/experience-dashboard/style.css` 引入区块与样式。使用 `VikingBot.sessions` 和 `slots.headerActions` 配置会话操作，移除 `VikingBotSessionActions`。

通过 `initI18n` 或 `getI18n().changeLanguage` 统一设置语言，删除组件、Provider 和对话嵌套配置的 `locale`。作用域只保留 `@openviking/react/modules/scope-cascade` 和对应样式入口。单选或自管层级改用 `ScopeCascade` 的 `levels`，已有面板为单个层级设置 `inline: true`。移除独立的 `ScopeSwitcher`、`UserAvatar`、`VikingBotConfirmation` 和 `FileTreeFileTypeIcon`。头像使用宿主设计系统，确认流程由 Console 处理，文件类型使用 `icons` 的映射工具。`getVikingBotMemoryCommitLabel` 不再接收语言参数。
