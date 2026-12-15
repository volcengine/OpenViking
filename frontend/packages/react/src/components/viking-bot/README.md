# VikingBot

English / [中文](README_CN.md)

Shows the conversation messages your app provides, with a composer and a pending-interaction area: sending, stopping and opening resources are reported through callbacks, and the component sends no requests.

`VikingBotConfirmation.onCancel` shows the shared header close control and reports cancellation to the host; submission keeps the close control disabled until it finishes.

- Public entries: `@openviking/react/components/viking-bot` and `@openviking/react/components/viking-bot/interaction`, styles `@openviking/react/components/viking-bot/style.css`
- The component entry retains `DEFAULT_LABELS` for compatibility and provides `getDefaultLabels()` for the current language.
- Documentation: [Component docs](../../../../../docs/docs/en/components/viking-bot.mdx)
