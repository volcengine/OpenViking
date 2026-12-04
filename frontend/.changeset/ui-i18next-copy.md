---
'@openviking/react': minor
---

## en-US

Components and modules use their own i18next instance with the `openviking-ui` namespace and default to Chinese. Import `initI18n` and `getI18n` from `@openviking/react/i18n`. Use `labels` for individual copy overrides. Existing `locale` props affect formatting and layout only. Open views update when new translations arrive.


Load an Arco Design stylesheet at the application entry. React 19 hosts must also load the Arco React 19 adapter. See the package README for the migration steps.

## zh-CN

组件与区块使用独立的 i18next 实例和 `openviking-ui` 命名空间，默认中文。从 `@openviking/react/i18n` 导入 `initI18n` 和 `getI18n`。通过 `labels` 覆盖单条文案。现有 `locale` 仅用于格式和布局。已打开的视图会在收到新词条后更新。

宿主需在应用入口加载 Arco Design 样式，React 19 宿主还需加载 Arco React 19 适配器。接入步骤见包 README。
