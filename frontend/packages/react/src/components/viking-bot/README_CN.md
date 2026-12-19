# VikingBot

[English](README.md) / 中文

展示宿主提供的会话消息，并提供输入区和待确认交互区：发送、停止、打开资源等操作通过回调交给宿主，组件不发起请求。

`VikingBotConfirmation.onCancel` 显示共用标题栏的关闭控件，点击后向宿主上报取消；提交期间关闭控件保持禁用。

- 公开入口：`@openviking/react/components/viking-bot` 和 `@openviking/react/components/viking-bot/interaction`，样式 `@openviking/react/components/viking-bot/style.css`
- 组件入口保留 `DEFAULT_LABELS` 兼容旧接入；调用 `getDefaultLabels()` 读取当前语言的默认文案。
- 文档：[组件文档](../../../../../docs/docs/zh/components/viking-bot.mdx)
